/**
 * queue-dispatcher.js - Quản lý Hàng Đợi (Task Queue) và Điều Phối Công Việc Nhiều Worker
 * @description Hỗ trợ phân phối tải (Round-Robin), thử lại hàng đợi, batch parallel,
 * và quản lý Worker động lưu trữ trong MongoDB.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { getWorkerModel, isMongoAvailable, getSystemConfig, setSystemConfig } = require('./helpers/mongoHelper');
const proxyManager = require('./helpers/proxyManager');
const { getProxySignature } = require('./helpers/proxyHelper');

class QueueDispatcher {
  constructor() {
    this.queue = [];
    this.workerSecret = process.env.WORKER_SECRET || '';

    // Node Worker địa phương (nếu ở chế độ standalone)
    this.localBot = null;

    // Quản lý trạng thái bận nội bộ để tránh xung đột
    this.busyWorkers = new Set(); // Chứa 'local', baseUrl của remote worker hoặc satellite://<id>
    this.lastWorkerIndex = 0;      // Con trỏ Round-Robin (giữ tương thích)
    this.dispatchCounter = 0;      // Bộ đếm thứ tự phân phối tăng đơn điệu
    this.workerLastDispatchSeq = new Map(); // workerKey -> số thứ tự lần nhận lệnh gần nhất
    this.retryTimer = null;       // Timer kiểm tra lại hàng đợi định kỳ
    this.isProcessingQueue = false;

    // Danh sách dự phòng từ file .env (nếu chưa kết nối MongoDB)
    this.envWorkerUrls = (process.env.WORKER_URLS || '')
      .split(',')
      .map(u => u.trim())
      .filter(u => u.length > 0);

    // Bộ nhớ đệm danh sách Worker
    this.cachedWorkers = [];
    this.isInitialized = false;

    // Quản lý các Worker Vệ tinh (Satellite Workers - Wispbyte kết nối chiều đi về Master)
    this.satelliteWorkers = new Map();       // workerId -> thông tin vệ tinh
    this.satellitePollWaiters = new Map();   // workerId -> { resolve, timer } (Long-Polling)
    this.satellitePendingTasks = new Map();  // taskId -> { workerId, action, player, timeoutMs, resolve, reject, timer, delivered }

    // Theo dõi trạng thái Proxy báo cáo về từ các Remote Worker (/health)
    this.remoteWorkerReportedProxy = new Map(); // workerId -> proxyInfo

    // Danh sách khóa Worker Local / Satellite đang tạm tắt kết nối Minecraft Bot (lưu đồng bộ MongoDB)
    this.disabledWorkerKeys = new Set();

    // Khởi chạy vòng lặp kiểm tra sức khỏe Worker định kỳ
    this.healthMonitorTimer = null;
    this.isLeaderCheck = null;
  }

  setLeadershipCheck(checkFn) {
    this.isLeaderCheck = typeof checkFn === 'function' ? checkFn : null;
  }

  isActiveCoordinator() {
    if (typeof this.isLeaderCheck === 'function') {
      return Boolean(this.isLeaderCheck());
    }
    return true;
  }

  setLocalBot(bot) {
    this.localBot = bot;
    if (this.localBot && this.disabledWorkerKeys.has('local')) {
      this.localBot.setBotEnabled(false, 'Khôi phục trạng thái Tạm tắt từ Master');
    }
  }

  async loadDisabledWorkerKeys() {
    if (!isMongoAvailable()) return;
    try {
      const saved = await getSystemConfig('disabled_worker_keys', []);
      if (Array.isArray(saved)) {
        this.disabledWorkerKeys = new Set(saved.map(k => String(k || '').trim()).filter(Boolean));
      }
      if (this.localBot) {
        const localEnabled = !this.disabledWorkerKeys.has('local');
        if (!localEnabled) {
          this.localBot.setBotEnabled(false, 'Khôi phục trạng thái Tạm tắt từ MongoDB');
        }
      }
      for (const [workerId, sat] of this.satelliteWorkers.entries()) {
        const satKey = `sat_${workerId}`;
        if (this.disabledWorkerKeys.has(satKey)) {
          sat.isActive = false;
        }
      }
    } catch (err) {
      console.warn('[QueueDispatcher] Không thể đọc disabled_worker_keys từ MongoDB:', err.message);
    }
  }

  async saveDisabledWorkerKeys() {
    if (!isMongoAvailable()) return;
    try {
      await setSystemConfig(
        'disabled_worker_keys',
        Array.from(this.disabledWorkerKeys),
        'Danh sách Local / Satellite Worker đang tạm tắt kết nối Minecraft Bot'
      );
    } catch (err) {
      console.warn('[QueueDispatcher] Không thể lưu disabled_worker_keys xuống MongoDB:', err.message);
    }
  }

  isWorkerEnabled(workerKey, workerDoc = null) {
    const key = String(workerKey || '').trim();
    if (!key) return true;
    if (key === 'local') {
      return !this.disabledWorkerKeys.has('local') && !(this.localBot && this.localBot.isPaused);
    }
    if (key.startsWith('sat_')) {
      const cleanId = key.replace(/^sat_/, '');
      const sat = this.satelliteWorkers.get(cleanId);
      if (this.disabledWorkerKeys.has(key)) return false;
      if (sat && sat.isActive === false) return false;
      return true;
    }
    if (workerDoc) {
      return workerDoc.isActive !== false;
    }
    const found = this.cachedWorkers.find(w => String(w._id) === key);
    return found ? found.isActive !== false : true;
  }

  /**
   * Khởi tạo danh sách Worker từ MongoDB
   * Tự động di chuyển (migrate) WORKER_URLS từ .env vào MongoDB nếu DB chưa có
   */
  async initWorkers() {
    try {
      if (isMongoAvailable()) {
        const Worker = getWorkerModel();
        const count = await Worker.countDocuments();

        // Nếu DB chưa có worker nào mà .env có, tự động nạp từ .env vào DB
        if (count === 0 && this.envWorkerUrls.length > 0) {
          console.log('[QueueDispatcher] 📦 Đang tự động lưu danh sách Worker từ .env vào MongoDB...');
          for (let i = 0; i < this.envWorkerUrls.length; i++) {
            const rawUrl = this.envWorkerUrls[i];
            try {
              const parsed = new URL(rawUrl);
              const cleanUrl = `${parsed.protocol}//${parsed.host}`;
              await Worker.create({
                name: `Worker-${i + 1}`,
                url: cleanUrl,
                secret: this.workerSecret,
                isActive: true,
                status: 'unknown'
              });
            } catch (err) {
              console.warn(`[QueueDispatcher] URL không hợp lệ từ .env: ${rawUrl}`);
            }
          }
        }

        // Tải danh sách từ DB
        const dbWorkers = await Worker.find().sort({ createdAt: 1 }).lean();
        this.cachedWorkers = dbWorkers;
        console.log(`[QueueDispatcher] ✅ Đã nạp ${dbWorkers.length} Worker từ MongoDB.`);
      } else {
        // Fallback: Sử dụng danh sách từ .env
        this.cachedWorkers = this.envWorkerUrls.map((url, idx) => ({
          _id: `env_${idx}`,
          name: `Env-Worker-${idx + 1}`,
          url,
          secret: this.workerSecret,
          isActive: true,
          status: 'unknown',
          latency: -1,
          botUsername: 'N/A'
        }));
        console.log(`[QueueDispatcher] ℹ️ Sử dụng ${this.cachedWorkers.length} Worker từ biến môi trường .env.`);
      }
    } catch (e) {
      console.warn('[QueueDispatcher] Lỗi khi nạp Worker từ MongoDB:', e.message);
    } finally {
      this.isInitialized = true;
      await this.loadDisabledWorkerKeys().catch(() => {});
      await proxyManager.init().catch(err => console.warn('[QueueDispatcher] Lỗi khởi tạo ProxyManager:', err.message));
      if (this.isActiveCoordinator()) {
        this.syncAllWorkersProxy('Khởi động hệ thống').catch(() => {});
        this.startHealthMonitor();
      } else {
        console.log('[QueueDispatcher] 🛡️ Master đang ở chế độ STANDBY, tạm hoãn HealthCheck & đồng bộ Proxy cho tới khi trở thành Leader.');
      }
    }
  }

  /**
   * Khởi động tiến trình kiểm tra ping và sức khỏe Worker định kỳ (30s)
   */
  startHealthMonitor() {
    if (!this.isActiveCoordinator()) return;
    if (this.healthMonitorTimer) return;

    // Ping kiểm tra ngay lần đầu
    this.refreshAllWorkersHealth().catch(() => {});

    // Lặp lại mỗi 30 giây
    this.healthMonitorTimer = setInterval(() => {
      this.refreshAllWorkersHealth().catch(() => {});
    }, 30000);
  }

  stopHealthMonitor() {
    if (this.healthMonitorTimer) {
      clearInterval(this.healthMonitorTimer);
      this.healthMonitorTimer = null;
    }
  }

  /**
   * Cập nhật trạng thái và độ trễ của tất cả Worker (kể cả Worker đang tạm tắt Bot để giữ tiến trình sống & đồng bộ trạng thái)
   */
  async refreshAllWorkersHealth() {
    if (!this.isActiveCoordinator()) return;
    const workers = await this.getAllWorkers();
    for (const w of workers) {
      await this.pingWorker(w._id).catch(() => {});
    }
  }

  /**
   * Lấy danh sách toàn bộ Worker (từ MongoDB hoặc Cache)
   */
  async getAllWorkers() {
    try {
      if (isMongoAvailable()) {
        const Worker = getWorkerModel();
        const dbWorkers = await Worker.find().sort({ createdAt: 1 }).lean();
        this.cachedWorkers = dbWorkers;
        return dbWorkers;
      }
    } catch (e) {
      console.warn('[QueueDispatcher] Lỗi đọc Worker từ MongoDB:', e.message);
    }
    return this.cachedWorkers;
  }

  /**
   * Thêm Worker mới vào MongoDB
   */
  async addWorker({ name, url, secret }) {
    if (!url) throw new Error('Vui lòng nhập URL của Worker.');

    // Chuẩn hóa URL
    let parsedUrl;
    try {
      parsedUrl = new URL(url.trim());
    } catch (e) {
      throw new Error('URL không hợp lệ. Vui lòng nhập đúng định dạng (vd: https://kingmc-worker.onrender.com).');
    }
    const cleanUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
    const cleanName = (name || '').trim() || `Worker-${Date.now().toString().slice(-4)}`;
    const cleanSecret = (secret || '').trim() || this.workerSecret;

    if (isMongoAvailable()) {
      const Worker = getWorkerModel();
      const existing = await Worker.findOne({ url: cleanUrl });
      if (existing) {
        throw new Error(`Worker với URL "${cleanUrl}" đã tồn tại trên hệ thống.`);
      }

      const newWorker = await Worker.create({
        name: cleanName,
        url: cleanUrl,
        secret: cleanSecret,
        isActive: true,
        status: 'unknown',
        latency: -1
      });

      // Ping ngay lập tức để lấy thông tin ban đầu
      this.pingWorker(newWorker._id).catch(() => {});
      await this.getAllWorkers();
      return newWorker;
    } else {
      const newWorker = {
        _id: `mem_${Date.now()}`,
        name: cleanName,
        url: cleanUrl,
        secret: cleanSecret,
        isActive: true,
        status: 'unknown',
        latency: -1
      };
      this.cachedWorkers.push(newWorker);
      return newWorker;
    }
  }

  /**
   * Cập nhật thông tin Worker
   */
  async updateWorker(id, updates) {
    if (isMongoAvailable()) {
      const Worker = getWorkerModel();
      const updated = await Worker.findByIdAndUpdate(id, updates, { returnDocument: 'after' }).lean();
      await this.getAllWorkers();
      return updated;
    } else {
      const idx = this.cachedWorkers.findIndex(w => String(w._id) === String(id));
      if (idx !== -1) {
        this.cachedWorkers[idx] = { ...this.cachedWorkers[idx], ...updates };
        return this.cachedWorkers[idx];
      }
      return null;
    }
  }

  /**
   * Đẩy lệnh Bật / Tắt kết nối Minecraft Bot tới Remote Worker qua POST /api/bot-power
   */
  pushBotPowerToRemoteWorker(worker, enabled, reason = '') {
    return new Promise((resolve, reject) => {
      try {
        const url = new URL('/api/bot-power', worker.url);
        const transport = url.protocol === 'https:' ? https : http;
        const postData = JSON.stringify({
          enabled: Boolean(enabled),
          reason: reason || (enabled ? 'Master bật lại kết nối Bot' : 'Master tạm tắt kết nối Bot')
        });

        const options = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
            'x-worker-secret': worker.secret || this.workerSecret
          },
          timeout: 7000
        };

        const req = transport.request(url.href, options, (res) => {
          let rawData = '';
          res.on('data', chunk => rawData += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(rawData || '{}');
              if (res.statusCode === 200 && parsed.success) {
                resolve(parsed);
              } else {
                reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
              }
            } catch (e) {
              reject(new Error(`Lỗi parse phản hồi /api/bot-power: ${e.message}`));
            }
          });
        });

        req.on('error', (err) => reject(new Error(`Lỗi kết nối tới Worker ${worker.url}: ${err.message}`)));
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`Timeout gửi lệnh Bật/Tắt tới ${worker.url}`));
        });

        req.write(postData);
        req.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Đặt trạng thái Bật / Tắt kết nối Minecraft Bot cho 1 Worker cụ thể (Local / Satellite / Remote)
   * Tiến trình Worker vẫn tiếp tục chạy bình thường.
   */
  async setWorkerActive(id, enabled, reason = '') {
    const targetEnabled = Boolean(enabled);
    const actionReason = reason || (targetEnabled
      ? 'Master bật lại kết nối Bot vào server'
      : 'Master tạm tắt kết nối Bot khỏi server');

    // 1. Local Worker
    if (String(id) === 'local') {
      if (!this.localBot) {
        throw new Error('Hệ thống hiện không chạy Local Worker.');
      }
      if (targetEnabled) {
        this.disabledWorkerKeys.delete('local');
      } else {
        this.disabledWorkerKeys.add('local');
      }
      await this.saveDisabledWorkerKeys();

      const res = this.localBot.setBotEnabled(targetEnabled, actionReason);
      if (targetEnabled && this.queue.length > 0) {
        setImmediate(() => this.processQueue());
      }
      return {
        id: 'local',
        workerKey: 'local',
        name: 'Local Worker',
        type: 'local',
        isActive: targetEnabled,
        paused: Boolean(res.paused),
        username: res.username || this.localBot.credentials?.username || 'N/A',
        pushed: true
      };
    }

    // 2. Satellite Worker (Wispbyte / Bot-Hosting)
    if (String(id).startsWith('sat_') || this.satelliteWorkers.has(String(id))) {
      const cleanId = String(id).replace(/^sat_/, '');
      const satKey = `sat_${cleanId}`;
      const sat = this.satelliteWorkers.get(cleanId) || this.satelliteWorkers.get(String(id));
      if (!sat) throw new Error('Không tìm thấy Satellite Worker.');

      sat.isActive = targetEnabled;
      sat.paused = !targetEnabled;
      if (!targetEnabled) {
        sat.online = false;
        sat.ready = false;
        sat.busy = false;
        this.disabledWorkerKeys.add(satKey);
      } else {
        this.disabledWorkerKeys.delete(satKey);
      }
      await this.saveDisabledWorkerKeys();

      const waiter = this.satellitePollWaiters.get(sat.workerId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.satellitePollWaiters.delete(sat.workerId);
        delete sat.pendingPowerCommand;
        waiter.resolve({
          success: true,
          command: 'set_bot_power',
          enabled: targetEnabled,
          botEnabled: targetEnabled,
          reason: actionReason
        });
      } else {
        sat.pendingPowerCommand = {
          command: 'set_bot_power',
          enabled: targetEnabled,
          botEnabled: targetEnabled,
          reason: actionReason
        };
      }

      return {
        id: satKey,
        workerKey: satKey,
        name: sat.name || `Wispbyte-${sat.workerId}`,
        type: 'satellite',
        isActive: targetEnabled,
        paused: !targetEnabled,
        username: sat.username || 'N/A',
        pushed: true,
        pushedImmediate: Boolean(waiter)
      };
    }

    // 3. Remote Worker (Render / HTTP)
    const workers = await this.getAllWorkers();
    const worker = workers.find(w => String(w._id) === String(id));
    if (!worker) throw new Error('Không tìm thấy Worker.');

    const nextStatus = targetEnabled ? (worker.status === 'paused' ? 'busy' : worker.status) : 'paused';
    await this.updateWorker(worker._id, {
      isActive: targetEnabled,
      status: nextStatus
    });

    let pushed = false;
    let pushError = '';
    try {
      const powerRes = await this.pushBotPowerToRemoteWorker(worker, targetEnabled, actionReason);
      pushed = true;
      await this.updateWorker(worker._id, {
        isActive: targetEnabled,
        processOnline: true,
        status: targetEnabled ? 'busy' : 'paused',
        botUsername: powerRes.username || worker.botUsername || '',
        lastHeartbeat: new Date(),
        lastError: ''
      });
    } catch (err) {
      pushError = err.message;
      console.warn(`[QueueDispatcher] ⚠️ Đã lưu trạng thái ${targetEnabled ? 'BẬT' : 'TẮT'} cho Worker [${worker.name || worker.url}], sẽ đồng bộ ngay khi Worker phản hồi (${err.message}).`);
    }

    if (targetEnabled && this.queue.length > 0) {
      setImmediate(() => this.processQueue());
    }

    return {
      id: String(worker._id),
      workerKey: String(worker._id),
      name: worker.name || worker.url,
      type: 'remote',
      isActive: targetEnabled,
      paused: !targetEnabled,
      username: worker.botUsername || 'N/A',
      pushed,
      pushError
    };
  }

  /**
   * Đảo trạng thái Bật / Tắt kết nối Minecraft Bot của 1 Worker
   */
  async toggleWorkerActive(id) {
    if (String(id) === 'local') {
      const currentlyActive = this.isWorkerEnabled('local');
      return await this.setWorkerActive('local', !currentlyActive);
    }

    if (String(id).startsWith('sat_') || this.satelliteWorkers.has(String(id))) {
      const cleanId = String(id).replace(/^sat_/, '');
      const satKey = `sat_${cleanId}`;
      const sat = this.satelliteWorkers.get(cleanId) || this.satelliteWorkers.get(String(id));
      if (!sat) throw new Error('Không tìm thấy Satellite Worker.');
      const currentlyActive = sat.isActive !== false && !this.disabledWorkerKeys.has(satKey);
      return await this.setWorkerActive(satKey, !currentlyActive);
    }

    const workers = await this.getAllWorkers();
    const worker = workers.find(w => String(w._id) === String(id));
    if (!worker) throw new Error('Không tìm thấy Worker.');
    const currentlyActive = worker.isActive !== false;
    return await this.setWorkerActive(String(worker._id), !currentlyActive);
  }

  /**
   * Bật hoặc Tắt kết nối Minecraft Bot cho TẤT CẢ các Worker cùng lúc
   */
  async setAllWorkersActive(enabled, reason = '') {
    const targetEnabled = Boolean(enabled);
    const targets = [];

    if (this.localBot) {
      targets.push({ id: 'local', name: 'Local Worker', type: 'local' });
    }

    const workers = await this.getAllWorkers();
    for (const w of workers) {
      targets.push({ id: String(w._id), name: w.name || w.url, type: 'remote' });
    }

    for (const [workerId, sat] of this.satelliteWorkers.entries()) {
      targets.push({ id: `sat_${workerId}`, name: sat.name || `Wispbyte-${workerId}`, type: 'satellite' });
    }

    const results = await Promise.all(
      targets.map(async (t) => {
        try {
          const res = await this.setWorkerActive(t.id, targetEnabled, reason);
          return { ...res, success: true };
        } catch (err) {
          return {
            id: t.id,
            name: t.name,
            type: t.type,
            isActive: targetEnabled,
            success: false,
            error: err.message
          };
        }
      })
    );

    return {
      enabled: targetEnabled,
      total: results.length,
      successCount: results.filter(r => r.success).length,
      results
    };
  }

  /**
   * Xóa Worker khỏi hệ thống
   */
  async removeWorker(id) {
    if (String(id).startsWith('sat_') || this.satelliteWorkers.has(String(id))) {
      const satKey = String(id).replace(/^sat_/, '');
      const sat = this.satelliteWorkers.get(satKey) || this.satelliteWorkers.get(String(id));
      if (!sat) throw new Error('Không tìm thấy Satellite Worker để xóa.');
      this.satelliteWorkers.delete(sat.workerId);
      this.disabledWorkerKeys.delete(`sat_${sat.workerId}`);
      await this.saveDisabledWorkerKeys();
      proxyManager.removeWorkerAssignment(`sat_${sat.workerId}`);
      return sat;
    }

    if (isMongoAvailable()) {
      const Worker = getWorkerModel();
      const deleted = await Worker.findByIdAndDelete(id);
      if (!deleted) throw new Error('Không tìm thấy Worker để xóa.');
      this.remoteWorkerReportedProxy.delete(String(deleted._id));
      proxyManager.removeWorkerAssignment(String(deleted._id));
      await this.getAllWorkers();
      return deleted;
    } else {
      const idx = this.cachedWorkers.findIndex(w => String(w._id) === String(id));
      if (idx === -1) throw new Error('Không tìm thấy Worker để xóa.');
      const removed = this.cachedWorkers.splice(idx, 1);
      this.remoteWorkerReportedProxy.delete(String(id));
      proxyManager.removeWorkerAssignment(String(id));
      return removed[0];
    }
  }

  /**
   * Ping và kiểm tra sức khỏe của một Worker cụ thể
   */
  async pingWorker(id) {
    if (String(id) === 'local' && this.localBot) {
      const isPaused = Boolean(this.localBot.isPaused) || this.disabledWorkerKeys.has('local');
      return {
        success: true,
        processOnline: true,
        paused: isPaused,
        status: isPaused ? 'paused' : (this.localBot.isBotOnline && this.localBot.isReady ? 'online' : 'busy'),
        latency: 0,
        botUsername: this.localBot.credentials?.username || ''
      };
    }

    if (String(id).startsWith('sat_') || this.satelliteWorkers.has(String(id))) {
      const satKey = String(id).replace(/^sat_/, '');
      const sat = this.satelliteWorkers.get(satKey) || this.satelliteWorkers.get(String(id));
      if (!sat) throw new Error('Không tìm thấy Satellite Worker.');
      const ageMs = Date.now() - (sat.lastHeartbeat ? new Date(sat.lastHeartbeat).getTime() : 0);
      const isProcessAlive = ageMs < 45000;
      const isPaused = sat.isActive === false || Boolean(sat.paused) || this.disabledWorkerKeys.has(`sat_${sat.workerId}`);
      return {
        success: isProcessAlive,
        processOnline: isProcessAlive,
        paused: isPaused,
        status: !isProcessAlive
          ? 'offline'
          : (isPaused ? 'paused' : (sat.busy ? 'busy' : (sat.online && sat.ready ? 'online' : 'busy'))),
        latency: isProcessAlive ? (sat.latency || 15) : -1,
        botUsername: sat.username || '',
        lastHeartbeat: sat.lastHeartbeat,
        lastError: !isProcessAlive ? 'Mất kết nối vệ tinh (>45s)' : ''
      };
    }

    const workers = await this.getAllWorkers();
    const worker = workers.find(w => String(w._id) === String(id));
    if (!worker) throw new Error('Không tìm thấy Worker.');

    const startTime = Date.now();
    try {
      const health = await this.checkRemoteWorkerHealth(worker.url);
      const latency = Date.now() - startTime;

      let status = 'offline';
      let processOnline = false;
      let botUsername = '';
      let lastError = '';
      const expectedEnabled = worker.isActive !== false;

      if (health && health.status === 'OK') {
        processOnline = true;
        const reportedPaused = Boolean(health.paused);

        if (!expectedEnabled || reportedPaused) {
          status = 'paused';
        } else if (health.busy) {
          status = 'busy';
        } else if (health.online && health.ready) {
          status = 'online';
        } else {
          status = 'busy';
        }
        botUsername = health.username || '';

        const workerKey = String(worker._id);
        this.remoteWorkerReportedProxy.set(workerKey, health.proxy || null);
        if (this.isActiveCoordinator()) {
          // Tự đồng bộ trạng thái Bật / Tắt nếu Remote Worker lệch với Master (ví dụ Worker vừa khởi động lại)
          if (reportedPaused !== !expectedEnabled) {
            this.pushBotPowerToRemoteWorker(
              worker,
              expectedEnabled,
              'Tự đồng bộ trạng thái Bật/Tắt từ Master qua HealthCheck'
            ).catch(() => {});
          }

          // Tự đồng bộ Proxy nếu lệch với cấu hình phân phối của Master
          const expectedCfg = proxyManager.getProxyForWorker(workerKey, { name: worker.name || worker.url, type: 'remote' });
          if (expectedCfg.managed && this.isReportedProxyOutOfSync(health.proxy, expectedCfg.proxy)) {
            this.pushProxyToRemoteWorker(worker, expectedCfg, 'Tự đồng bộ Proxy qua HealthCheck').catch(() => {});
          }
        }
      } else {
        lastError = 'Không phản hồi đúng cấu trúc /health';
      }

      const updates = {
        processOnline,
        status,
        latency: processOnline ? latency : -1,
        botUsername,
        lastHeartbeat: new Date(),
        lastError
      };

      await this.updateWorker(id, updates);
      return { success: processOnline, paused: !expectedEnabled, ...updates };
    } catch (err) {
      const updates = {
        processOnline: false,
        status: worker.isActive === false ? 'paused' : 'offline',
        latency: -1,
        lastHeartbeat: new Date(),
        lastError: err.message
      };
      await this.updateWorker(id, updates);
      return { success: false, paused: worker.isActive === false, ...updates };
    }
  }

  // Thêm công việc vào hàng đợi
  enqueueTask(action, player, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const task = {
        id: Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        action, // 'stats', 'bal', 'order', 'ah', 'online'
        player,
        timeoutMs,
        createdAt: Date.now(),
        resolve,
        reject
      };

      console.log(`[QueueDispatcher] 📥 Đã thêm tác vụ #${task.id} (${action} cho ${player}) vào hàng đợi. Vị trí hàng đợi: ${this.queue.length + 1}`);
      this.queue.push(task);

      // Thời gian chờ tối đa trong hàng đợi
      task.timer = setTimeout(() => {
        const index = this.queue.findIndex(t => t.id === task.id);
        if (index !== -1) {
          this.queue.splice(index, 1);
          console.warn(`[QueueDispatcher] ⚠️ Tác vụ #${task.id} (${action} ${player}) bị Timeout trong Hàng đợi!`);
          reject(new Error(`Yêu cầu bị quá thời gian chờ (${timeoutMs / 1000}s) trong hàng đợi do tất cả các Bot đều đang bận hoặc đang kết nối lại.`));
        }
      }, timeoutMs + 10000);

      this.processQueue();
    });
  }

  // Đảm bảo có vòng lặp retry nếu hàng đợi còn tác vụ nhưng chưa có worker rảnh
  scheduleQueueRetry() {
    if (this.queue.length === 0) {
      if (this.retryTimer) {
        clearInterval(this.retryTimer);
        this.retryTimer = null;
      }
      return;
    }

    if (!this.retryTimer) {
      this.retryTimer = setInterval(() => {
        if (this.queue.length > 0) {
          this.processQueue();
        } else {
          clearInterval(this.retryTimer);
          this.retryTimer = null;
        }
      }, 1500);
    }
  }

  // Xử lý hàng đợi với cơ chế phân phối song song cho các worker rảnh
  async processQueue() {
    if (this.isProcessingQueue || this.queue.length === 0) {
      this.scheduleQueueRetry();
      return;
    }

    this.isProcessingQueue = true;

    try {
      while (this.queue.length > 0) {
        // Tìm worker đang rảnh và sẵn sàng theo Round-Robin
        const availableWorker = await this.findAvailableWorker();
        if (!availableWorker) {
          // Không còn worker nào rảnh tại thời điểm này
          break;
        }

        const task = this.queue.shift();
        if (!task) break;

        clearTimeout(task.timer);
        const workerKey = this.getWorkerKey(availableWorker);
        this.busyWorkers.add(workerKey);

        console.log(`[QueueDispatcher] 🚀 Phân phối tác vụ #${task.id} (${task.action} ${task.player}) tới Worker [${availableWorker.name}]...`);

        // Thực thi tác vụ bất đồng bộ (không chặn vòng lặp để worker khác cùng nhận việc)
        this.executeTaskOnWorker(availableWorker, task.action, task.player, task.timeoutMs)
          .then((result) => {
            task.resolve(result);
          })
          .catch((err) => {
            console.error(`[QueueDispatcher] ❌ Thất bại tác vụ #${task.id} trên Worker [${availableWorker.name}]:`, err.message);
            task.reject(err);
          })
          .finally(() => {
            this.busyWorkers.delete(workerKey);
            // Kích hoạt lại xử lý hàng đợi ngay khi worker này rảnh
            setImmediate(() => this.processQueue());
          });
      }
    } finally {
      this.isProcessingQueue = false;
      this.scheduleQueueRetry();
    }
  }

  // Thực thi tác vụ trực tiếp trên 1 worker cụ thể (Local hoặc Remote)
  async executeTaskOnWorker(worker, action, player, timeoutMs = 15000) {
    const workerKey = this.getWorkerKey(worker);
    this.busyWorkers.add(workerKey);
    this.markWorkerDispatched(worker);

    try {
      if (worker.type === 'local') {
        if (!this.localBot || !this.localBot.isBotOnline || !this.localBot.isReady) {
          throw new Error('Local Worker Minecraft Bot chưa sẵn sàng hoặc đang kết nối lại.');
        }

        if (action === 'stats') {
          return await this.localBot.getStats(player, timeoutMs);
        } else if (action === 'bal') {
          return await this.localBot.getBalance(player, timeoutMs);
        } else if (action === 'order') {
          return await this.localBot.getOrder(player, timeoutMs);
        } else if (action === 'ah') {
          return await this.localBot.getAh(player, timeoutMs);
        } else if (action === 'online') {
          return await this.localBot.getOnline(player, timeoutMs);
        } else if (action === 'leaderboard' || action === 'lb') {
          return await this.localBot.getLeaderboard(player, timeoutMs);
        } else if (action === 'bounty') {
          return await this.localBot.getBounty(player, timeoutMs);
        } else {
          throw new Error(`Hành động không hợp lệ: ${action}`);
        }
      } else if (worker.type === 'satellite') {
        return await this.executeSatelliteWorker(worker.workerId, action, player, timeoutMs);
      } else {
        const secret = worker.secret || this.workerSecret;
        return await this.executeRemoteWorker(worker.url, action, player, timeoutMs, secret);
      }
    } finally {
      this.busyWorkers.delete(workerKey);
    }
  }

  // Lấy danh sách toàn bộ Worker đang rảnh & sẵn sàng nhận lệnh (Tối ưu độ trễ siêu tốc < 1ms)
  async getAvailableWorkers() {
    const available = [];

    // 1. Kiểm tra Local Worker
    if (this.localBot && !this.localBot.isPaused && !this.disabledWorkerKeys.has('local') && !this.busyWorkers.has('local')) {
      if (this.localBot.isBotOnline && this.localBot.isReady && !this.localBot.targetPlayer) {
        available.push({ type: 'local', name: 'Local-Worker', url: 'local' });
      }
    }

    // 2. Lấy danh sách Worker Render từ xa đang kích hoạt (isActive === true)
    const workers = await this.getAllWorkers();
    const activeWorkers = workers.filter(w => w.isActive !== false);

    // Ưu tiên Worker không nằm trong busyWorkers và không bị đánh dấu 'offline' / 'busy' / 'paused'
    for (const w of activeWorkers) {
      if (this.busyWorkers.has(w.url)) continue;

      if (w.status !== 'offline' && w.status !== 'busy' && w.status !== 'paused') {
        available.push({ 
          type: 'remote', 
          id: w._id,
          name: w.name || w.url, 
          url: w.url,
          secret: w.secret || this.workerSecret 
        });
      }
    }

    // 3. Lấy danh sách Satellite Workers (Wispbyte Vệ tinh) đang trực tuyến & rảnh
    const now = Date.now();
    for (const [workerId, sat] of this.satelliteWorkers.entries()) {
      const satUrl = sat.url || `satellite://${workerId}`;
      const satKey = `sat_${workerId}`;
      if (sat.isActive === false || sat.paused || this.disabledWorkerKeys.has(satKey)) continue;
      if (this.busyWorkers.has(satUrl)) continue;
      const lastSeenMs = sat.lastHeartbeat ? now - new Date(sat.lastHeartbeat).getTime() : Infinity;
      if (lastSeenMs < 45000 && sat.online && sat.ready && !sat.busy) {
        available.push({
          type: 'satellite',
          id: satKey,
          workerId,
          name: sat.name || `Wispbyte-${workerId}`,
          url: satUrl
        });
      }
    }

    // Fallback: Nếu không tìm thấy worker nào từ cache nhưng có active worker, kiểm tra trực tiếp nhanh
    if (available.length === 0 && activeWorkers.length > 0) {
      for (const w of activeWorkers) {
        if (this.busyWorkers.has(w.url)) continue;
        try {
          const status = await this.checkRemoteWorkerHealth(w.url);
          if (status && status.online && status.ready && !status.busy) {
            available.push({ 
              type: 'remote', 
              id: w._id,
              name: w.name || w.url, 
              url: w.url,
              secret: w.secret || this.workerSecret 
            });
            break;
          }
        } catch (e) {
          console.warn(`[QueueDispatcher] Không thể kết nối tới Remote Worker ${w.url}: ${e.message}`);
        }
      }
    }

    return available;
  }

  // Chuẩn hóa khóa định danh duy nhất cho mỗi Worker (Local / Remote / Satellite)
  getWorkerKey(worker) {
    if (!worker) return '';
    if (worker.type === 'local' || worker.url === 'local') return 'local';
    if (worker.type === 'satellite' || worker.workerId) {
      return worker.url || `satellite://${worker.workerId}`;
    }
    return worker.url || String(worker.id || worker._id || worker.name || '');
  }

  // Ghi nhận thứ tự nhận lệnh gần nhất của Worker để chia tải luân phiên công bằng
  markWorkerDispatched(worker) {
    const key = this.getWorkerKey(worker);
    if (!key) return;
    this.dispatchCounter += 1;
    this.workerLastDispatchSeq.set(key, this.dispatchCounter);
  }

  // Sắp xếp danh sách Worker rảnh theo thứ tự ưu tiên: chưa chạy hoặc lâu chưa nhận lệnh nhất lên trước
  sortWorkersByFairness(workers) {
    if (!Array.isArray(workers) || workers.length <= 1) return workers || [];
    return workers
      .map((worker, idx) => ({
        worker,
        idx,
        lastSeq: this.workerLastDispatchSeq.get(this.getWorkerKey(worker)) || 0
      }))
      .sort((a, b) => {
        if (a.lastSeq !== b.lastSeq) return a.lastSeq - b.lastSeq;
        return a.idx - b.idx;
      })
      .map(item => item.worker);
  }

  // Tìm 1 Worker rảnh sử dụng cơ chế luân phiên công bằng (Least-Recently-Dispatched Round-Robin)
  async findAvailableWorker() {
    const available = await this.getAvailableWorkers();
    if (available.length === 0) return null;

    const ordered = this.sortWorkersByFairness(available);
    const selected = ordered[0];
    this.markWorkerDispatched(selected);
    this.lastWorkerIndex = (this.lastWorkerIndex + 1) % available.length;
    return selected;
  }

  // Kiểm tra Health của Remote Worker
  checkRemoteWorkerHealth(baseUrl) {
    return new Promise((resolve) => {
      try {
        const url = new URL('/health', baseUrl);
        const transport = url.protocol === 'https:' ? https : http;

        const req = transport.get(url.href, { timeout: 6000 }, (res) => {
          let rawData = '';
          res.on('data', chunk => rawData += chunk);
          res.on('end', () => {
            try {
              const data = JSON.parse(rawData);
              resolve(data);
            } catch (e) {
              resolve(null);
            }
          });
        });

        req.on('error', () => resolve(null));
        req.on('timeout', () => {
          req.destroy();
          resolve(null);
        });
      } catch (err) {
        resolve(null);
      }
    });
  }

  // Gửi lệnh thực thi tới Remote Worker qua HTTP POST /api/execute
  executeRemoteWorker(baseUrl, action, player, timeoutMs, secretOverride = null) {
    return new Promise((resolve, reject) => {
      try {
        const url = new URL('/api/execute', baseUrl);
        const transport = url.protocol === 'https:' ? https : http;

        const postData = JSON.stringify({
          action,
          player,
          timeoutMs
        });

        const options = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
            'x-worker-secret': secretOverride || this.workerSecret
          },
          timeout: timeoutMs + 4000
        };

        const req = transport.request(url.href, options, (res) => {
          let rawData = '';
          res.on('data', chunk => rawData += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(rawData);
              if (res.statusCode === 200 && parsed.success) {
                resolve(parsed.result);
              } else {
                reject(new Error(parsed.error || `Remote Worker trả về mã lỗi HTTP ${res.statusCode}`));
              }
            } catch (e) {
              reject(new Error(`Lỗi parse dữ liệu từ Remote Worker: ${e.message}`));
            }
          });
        });

        req.on('error', (err) => reject(new Error(`Lỗi kết nối tới Worker ${baseUrl}: ${err.message}`)));
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`Remote Worker ${baseUrl} bị Timeout!`));
        });

        req.write(postData);
        req.end();
      } catch (err) {
        reject(new Error(`Không thể khởi tạo request tới ${baseUrl}: ${err.message}`));
      }
    });
  }

  /**
   * Phân bổ danh sách người chơi (hoặc items) TRẢI ĐỀU cho toàn bộ Workers đang rảnh và sẵn sàng
   */
  async dispatchBatchTasks(action, players, timeoutMs = 15000, delayBetweenCommandsMs = 3000, onPlayerResult = null) {
    if (!players || players.length === 0) {
      return { total: 0, successCount: 0, failCount: 0, workerCount: 0, details: [] };
    }

    const uniquePlayers = Array.from(new Set(players.map(p => p.trim()).filter(p => p.length > 0)));

    // 1. Quét tìm tất cả các Worker đang Online & Sẵn sàng
    let activeWorkers = await this.getAvailableWorkers();

    if (activeWorkers.length === 0) {
      console.log('[QueueDispatcher] ⏳ Chưa có Worker nào rảnh, đang đợi 2 giây để quét lại...');
      await new Promise(r => setTimeout(r, 2000));
      activeWorkers = await this.getAvailableWorkers();
    }

    if (activeWorkers.length === 0) {
      if (this.localBot && !this.localBot.isPaused && !this.disabledWorkerKeys.has('local')) {
        activeWorkers.push({ type: 'local', name: 'Local-Worker', url: 'local' });
      } else {
        const workers = await this.getAllWorkers();
        const firstActive = workers.find(w => w.isActive !== false);
        if (firstActive) {
          activeWorkers.push({ 
            type: 'remote', 
            name: firstActive.name || firstActive.url, 
            url: firstActive.url,
            secret: firstActive.secret || this.workerSecret 
          });
        } else {
          throw new Error('Không tìm thấy bất kỳ Worker nào đang bật và sẵn sàng nhận lệnh (các Worker có thể đang tạm tắt Bot).');
        }
      }
    }

    // Xoay vòng thứ tự Worker theo lịch sử nhận lệnh để batch nhỏ cũng chia đều luân phiên
    activeWorkers = this.sortWorkersByFairness(activeWorkers);

    console.log(`[QueueDispatcher] ⚖️ Phân phối trải đều ${uniquePlayers.length} người chơi cho ${activeWorkers.length} Worker: [${activeWorkers.map(w => w.name).join(', ')}]`);

    // 2. Chia đều người chơi thành các nhóm (Buckets) cho từng Worker
    const buckets = activeWorkers.map(w => ({
      worker: w,
      players: []
    }));

    uniquePlayers.forEach((player, index) => {
      const bucketIdx = index % buckets.length;
      buckets[bucketIdx].players.push(player);
    });

    const allResults = [];
    let successCount = 0;
    let failCount = 0;

    // 3. Khởi chạy từng Worker xử lý danh sách của mình SONG SONG (Parallel)
    const workerPromises = buckets.map(async (bucket) => {
      const { worker, players: workerPlayers } = bucket;

      for (let i = 0; i < workerPlayers.length; i++) {
        const player = workerPlayers[i];
        console.log(`[QueueDispatcher] ⏳ [${worker.name}] Bắt đầu kiểm tra "${player}" (${i + 1}/${workerPlayers.length})...`);

        try {
          const result = await this.executeTaskOnWorker(worker, action, player, timeoutMs);
          successCount++;
          const record = { player, worker: worker.name, success: true, result };
          allResults.push(record);

          if (onPlayerResult) {
            try { await onPlayerResult(record); } catch (e) {}
          }
        } catch (err) {
          failCount++;
          console.warn(`[QueueDispatcher] ⚠️ [${worker.name}] Lỗi kiểm tra "${player}": ${err.message}`);
          const record = { player, worker: worker.name, success: false, error: err.message };
          allResults.push(record);

          if (onPlayerResult) {
            try { await onPlayerResult(record); } catch (e) {}
          }
        }

        if (i < workerPlayers.length - 1 && delayBetweenCommandsMs > 0) {
          await new Promise(r => setTimeout(r, delayBetweenCommandsMs));
        }
      }
    });

    await Promise.allSettled(workerPromises);

    return {
      total: uniquePlayers.length,
      successCount,
      failCount,
      workerCount: activeWorkers.length,
      workers: activeWorkers.map(w => w.name),
      details: allResults
    };
  }

  // Lấy trạng thái của toàn bộ Workers (Local + Remote + Satellite)
  async getAllWorkersStatus() {
    const list = [];

    // 1. Quét Local Worker (nếu có)
    if (this.localBot) {
      const isLocalActive = !this.localBot.isPaused && !this.disabledWorkerKeys.has('local');
      const isLocalOnline = isLocalActive && Boolean(this.localBot.isBotOnline);
      const isLocalReady = isLocalActive && Boolean(this.localBot.isReady);
      const isLocalBusy = isLocalActive && (!this.localBot.isReady || !!this.localBot.targetPlayer || this.busyWorkers.has('local'));
      const localAssign = proxyManager.getWorkerAssignmentInfo('local', { name: 'Local Worker', type: 'local' });
      list.push({
        id: 'local',
        workerKey: 'local',
        type: 'local',
        name: 'Local Worker',
        url: 'local',
        username: this.localBot.credentials?.username || 'N/A',
        online: isLocalOnline,
        ready: isLocalReady,
        busy: isLocalBusy,
        paused: !isLocalActive,
        processOnline: true,
        status: !isLocalActive ? 'paused' : (isLocalBusy ? 'busy' : (isLocalOnline ? 'online' : 'offline')),
        isActive: isLocalActive,
        latency: 0,
        targetPlayer: this.localBot.targetPlayer || null,
        proxy: this.localBot.getProxyInfo ? this.localBot.getProxyInfo() : null,
        proxyAssignment: localAssign
      });
    }

    // 2. Quét Remote Workers từ danh sách đã nạp (Render)
    const workers = await this.getAllWorkers();
    for (const w of workers) {
      const wKey = String(w._id);
      const isRemoteActive = w.isActive !== false;
      const isProcessOnline = w.processOnline !== undefined
        ? Boolean(w.processOnline)
        : (w.status !== 'offline' && w.status !== 'unknown');
      const isRemoteOnline = isRemoteActive && w.status === 'online';
      const isRemoteBusy = isRemoteActive && (w.status === 'busy' || this.busyWorkers.has(w.url));
      const remoteAssign = proxyManager.getWorkerAssignmentInfo(wKey, { name: w.name || w.url, type: 'remote' });
      list.push({
        id: wKey,
        workerKey: wKey,
        type: 'remote',
        name: w.name || w.url,
        url: w.url,
        username: w.botUsername || 'N/A',
        online: isRemoteOnline,
        ready: isRemoteOnline,
        busy: isRemoteBusy,
        paused: !isRemoteActive || w.status === 'paused',
        processOnline: isProcessOnline,
        status: !isRemoteActive ? 'paused' : (w.status || 'unknown'),
        isActive: isRemoteActive,
        latency: w.latency >= 0 ? w.latency : -1,
        lastHeartbeat: w.lastHeartbeat,
        lastError: w.lastError || '',
        proxy: this.remoteWorkerReportedProxy.get(wKey) || null,
        proxyAssignment: remoteAssign
      });
    }

    // 3. Quét Satellite Workers (Wispbyte Vệ tinh)
    const now = Date.now();
    for (const [workerId, sat] of this.satelliteWorkers.entries()) {
      const satUrl = sat.url || `satellite://${workerId}`;
      const satKey = `sat_${workerId}`;
      const lastSeenMs = sat.lastHeartbeat ? now - new Date(sat.lastHeartbeat).getTime() : Infinity;
      const isHeartbeatFresh = lastSeenMs < 45000;
      const isSatActive = sat.isActive !== false && !this.disabledWorkerKeys.has(satKey);
      const isSatPaused = !isSatActive || Boolean(sat.paused);
      const isAlive = isHeartbeatFresh && !isSatPaused && sat.online;
      const isBusy = isHeartbeatFresh && !isSatPaused && (!sat.ready || sat.busy || this.busyWorkers.has(satUrl));
      const satAssign = proxyManager.getWorkerAssignmentInfo(satKey, { name: sat.name || `Wispbyte-${workerId}`, type: 'satellite' });

      let lastErrorStr = '';
      if (!isHeartbeatFresh) {
        lastErrorStr = 'Mất kết nối vệ tinh (>45s)';
      } else if (isSatPaused) {
        lastErrorStr = 'Đã tắt Bot trên server (Worker vẫn chạy)';
      } else if (!sat.online) {
        lastErrorStr = 'Đang kết nối vào server Minecraft...';
      }

      list.push({
        id: satKey,
        workerKey: satKey,
        workerId,
        type: 'satellite',
        name: sat.name || `Wispbyte-${workerId}`,
        url: satUrl,
        username: sat.username || 'N/A',
        online: isAlive,
        ready: isAlive && sat.ready,
        busy: isAlive && isBusy,
        paused: isSatPaused,
        processOnline: isHeartbeatFresh,
        status: !isHeartbeatFresh ? 'offline' : (isSatPaused ? 'paused' : (!sat.online ? 'busy' : (isBusy ? 'busy' : 'online'))),
        isActive: isSatActive,
        latency: isHeartbeatFresh ? (sat.latency || 15) : -1,
        targetPlayer: sat.targetPlayer || null,
        lastHeartbeat: sat.lastHeartbeat,
        lastError: lastErrorStr,
        proxy: sat.proxy || null,
        proxyAssignment: satAssign
      });
    }

    return list;
  }

  /**
   * Xử lý yêu cầu Poll / Heartbeat từ Satellite Worker (Wispbyte)
   * Hỗ trợ Long-Polling: Nếu vệ tinh rảnh, giữ kết nối tối đa 12s để nhận tác vụ với độ trễ 0ms
   */
  handleSatellitePoll(payload, waitMs = 12000) {
    const workerId = String(payload.workerId || '').trim();
    if (!workerId) {
      return Promise.resolve({ success: false, error: 'Thiếu workerId' });
    }

    const existing = this.satelliteWorkers.get(workerId) || {};
    const satUrl = `satellite://${workerId}`;
    const satKey = `sat_${workerId}`;
    const defaultActive = !this.disabledWorkerKeys.has(satKey);
    const isActive = existing.isActive !== undefined ? existing.isActive : defaultActive;
    const reportedPaused = Boolean(payload.paused);

    const updatedSat = {
      ...existing,
      workerId,
      name: payload.name || existing.name || `Wispbyte-${workerId}`,
      url: satUrl,
      username: payload.username || existing.username || 'N/A',
      online: Boolean(payload.online),
      ready: Boolean(payload.ready),
      busy: Boolean(payload.busy),
      paused: reportedPaused,
      targetPlayer: payload.targetPlayer || null,
      proxy: payload.proxy !== undefined ? payload.proxy : (existing.proxy || null),
      isActive,
      lastHeartbeat: new Date(),
      latency: payload.latency || 15
    };
    this.satelliteWorkers.set(workerId, updatedSat);

    // Lấy cấu hình Proxy được phân phối cho Satellite Worker này
    const proxyConfig = proxyManager.getProxyForWorker(satKey, {
      name: updatedSat.name,
      type: 'satellite'
    });

    // 0. Nếu có lệnh Bật / Tắt Bot đang chờ đẩy xuống hoặc trạng thái Bot lệch với Master
    if (updatedSat.pendingPowerCommand) {
      const pendingPower = updatedSat.pendingPowerCommand;
      delete updatedSat.pendingPowerCommand;
      return Promise.resolve({
        success: true,
        ...pendingPower,
        botEnabled: isActive,
        proxyConfig
      });
    }

    if (this.isActiveCoordinator() && reportedPaused !== !isActive) {
      return Promise.resolve({
        success: true,
        command: 'set_bot_power',
        enabled: isActive,
        botEnabled: isActive,
        reason: isActive ? 'Đồng bộ trạng thái BẬT từ Master' : 'Đồng bộ trạng thái TẠM TẮT từ Master',
        proxyConfig
      });
    }

    // 1. Nếu có lệnh cập nhật Proxy đang chờ đẩy xuống ngay
    if (updatedSat.pendingProxyConfig) {
      const pendingProxy = updatedSat.pendingProxyConfig;
      delete updatedSat.pendingProxyConfig;
      return Promise.resolve({
        success: true,
        command: 'update_proxy',
        botEnabled: isActive,
        proxyConfig: pendingProxy
      });
    }

    // 1b. Tự phát hiện Satellite đang chạy sai Proxy so với phân phối của Master -> trả lệnh update_proxy ngay (chỉ Active Leader)
    if (this.isActiveCoordinator() && proxyConfig.managed && this.isReportedProxyOutOfSync(payload.proxy, proxyConfig.proxy)) {
      return Promise.resolve({
        success: true,
        command: 'update_proxy',
        botEnabled: isActive,
        proxyConfig: { ...proxyConfig, reason: 'Đồng bộ phân phối Proxy từ Master' }
      });
    }

    // 1c. Nếu có lệnh hệ thống đang chờ (VD: restart từ Admin/Dashboard)
    if (updatedSat.pendingCommand) {
      const pending = updatedSat.pendingCommand;
      delete updatedSat.pendingCommand;
      const cmdPayload = typeof pending === 'string'
        ? { command: pending }
        : { ...pending };
      return Promise.resolve({
        success: true,
        ...cmdPayload,
        botEnabled: isActive,
        proxyConfig
      });
    }

    // Nếu Satellite Worker đang ở chế độ TẠM TẮT Bot: không giao việc, giữ Long-Poll nhẹ để bật lại tức thì (0ms)
    if (!isActive) {
      if (!reportedPaused || waitMs <= 0) {
        return Promise.resolve({ success: true, task: null, botEnabled: false, proxyConfig });
      }
      const prevPausedWaiter = this.satellitePollWaiters.get(workerId);
      if (prevPausedWaiter) {
        clearTimeout(prevPausedWaiter.timer);
        prevPausedWaiter.resolve({ success: true, task: null, botEnabled: false, proxyConfig });
        this.satellitePollWaiters.delete(workerId);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.satellitePollWaiters.delete(workerId);
          resolve({ success: true, task: null, botEnabled: false, proxyConfig });
        }, waitMs);
        this.satellitePollWaiters.set(workerId, { resolve, timer });
      });
    }

    // 2. Nếu có tác vụ đang chờ giao cho workerId này
    for (const [taskId, task] of this.satellitePendingTasks.entries()) {
      if (task.workerId === workerId && !task.delivered) {
        task.delivered = true;
        return Promise.resolve({
          success: true,
          botEnabled: true,
          proxyConfig,
          task: {
            taskId,
            action: task.action,
            player: task.player,
            timeoutMs: task.timeoutMs
          }
        });
      }
    }

    // Nếu hàng đợi chung đang có việc và vệ tinh này vừa sẵn sàng -> kích hoạt processQueue ngay
    if (this.queue.length > 0 && updatedSat.online && updatedSat.ready && !updatedSat.busy) {
      setImmediate(() => this.processQueue());
    }

    // Nếu vệ tinh đang bận hoặc chưa sẵn sàng -> trả về ngay không giữ Long-Poll
    if (!updatedSat.online || !updatedSat.ready || updatedSat.busy || waitMs <= 0) {
      return Promise.resolve({ success: true, task: null, botEnabled: true, proxyConfig });
    }

    // 3. Long-Polling: Giữ kết nối chờ lệnh mới để đạt tốc độ phản hồi 0ms
    const prevWaiter = this.satellitePollWaiters.get(workerId);
    if (prevWaiter) {
      clearTimeout(prevWaiter.timer);
      prevWaiter.resolve({ success: true, task: null, botEnabled: true, proxyConfig });
      this.satellitePollWaiters.delete(workerId);
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.satellitePollWaiters.delete(workerId);
        resolve({ success: true, task: null, botEnabled: true, proxyConfig });
      }, waitMs);

      this.satellitePollWaiters.set(workerId, { resolve, timer });
    });
  }

  /**
   * Giao tác vụ cho một Satellite Worker (Wispbyte) và chờ kết quả trả về
   */
  executeSatelliteWorker(workerId, action, player, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const sat = this.satelliteWorkers.get(workerId);
      if (!sat || !sat.online || !sat.ready) {
        return reject(new Error(`Satellite Worker [${workerId}] chưa sẵn sàng.`));
      }

      const taskId = `sat_task_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const timer = setTimeout(() => {
        this.satellitePendingTasks.delete(taskId);
        reject(new Error(`Satellite Worker [${sat.name || workerId}] bị Timeout sau ${Math.round(timeoutMs / 1000)}s!`));
      }, timeoutMs + 6000);

      const taskObj = {
        taskId,
        workerId,
        action,
        player,
        timeoutMs,
        delivered: false,
        resolve,
        reject,
        timer
      };

      this.satellitePendingTasks.set(taskId, taskObj);

      // Nếu vệ tinh đang mở kết nối Long-Polling -> Đẩy tác vụ xuống ngay lập tức (0ms)!
      const waiter = this.satellitePollWaiters.get(workerId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.satellitePollWaiters.delete(workerId);
        taskObj.delivered = true;
        waiter.resolve({
          success: true,
          task: {
            taskId,
            action,
            player,
            timeoutMs
          }
        });
      }
    });
  }

  /**
   * Nhận kết quả thực thi lệnh từ Satellite Worker gửi về POST /api/satellite/result
   */
  resolveSatelliteTask({ taskId, workerId, success, result, error }) {
    const task = this.satellitePendingTasks.get(taskId);
    if (!task) {
      return { handled: false, error: 'Task không tồn tại hoặc đã quá hạn' };
    }

    clearTimeout(task.timer);
    this.satellitePendingTasks.delete(taskId);

    const sat = this.satelliteWorkers.get(workerId || task.workerId);
    if (sat) {
      sat.busy = false;
      sat.targetPlayer = null;
      sat.lastHeartbeat = new Date();
    }

    if (success) {
      task.resolve(result);
    } else {
      task.reject(new Error(error || 'Lỗi thực thi trên Satellite Worker'));
    }

    return { handled: true };
  }

  /**
   * Gửi lệnh restart tới 1 Satellite Worker
   * @param {string} workerId
   * @param {{ changeName?: boolean }} [options]
   */
  restartSatelliteWorker(workerId, options = {}) {
    const changeName = Boolean(options && options.changeName);
    const cleanId = String(workerId).replace(/^sat_/, '');
    const sat = this.satelliteWorkers.get(cleanId) || this.satelliteWorkers.get(workerId);
    if (!sat) throw new Error('Không tìm thấy Satellite Worker.');

    const previousUsername = sat.username || 'N/A';

    // Nếu đang có Long-Poll mở -> đánh thức ngay để nhận lệnh restart
    const waiter = this.satellitePollWaiters.get(sat.workerId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.satellitePollWaiters.delete(sat.workerId);
      delete sat.pendingCommand;
      waiter.resolve({
        success: true,
        command: 'restart',
        changeName
      });
    } else {
      sat.pendingCommand = { command: 'restart', changeName };
    }

    return {
      success: true,
      changeName,
      previousUsername,
      username: changeName ? 'Đang tạo tên mới...' : previousUsername,
      message: changeName
        ? 'Đã xếp lệnh đổi tên + mật khẩu mới và restart cho Satellite Worker'
        : 'Đã xếp lệnh restart cho Satellite Worker (giữ nguyên tài khoản cũ)'
    };
  }

  // Gửi lệnh restart tới 1 Remote Worker qua API /api/restart
  restartRemoteWorker(baseUrl, secretOverride = null, options = {}) {
    const changeName = Boolean(options && options.changeName);
    return new Promise((resolve, reject) => {
      try {
        const url = new URL('/api/restart', baseUrl);
        const transport = url.protocol === 'https:' ? https : http;
        const postData = JSON.stringify({ changeName });

        const optionsReq = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
            'x-worker-secret': secretOverride || this.workerSecret
          },
          timeout: 6000
        };

        const req = transport.request(url.href, optionsReq, (res) => {
          let rawData = '';
          res.on('data', chunk => rawData += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(rawData);
              if (res.statusCode === 200 && parsed.success) {
                resolve(parsed);
              } else {
                reject(new Error(parsed.error || `Lỗi HTTP ${res.statusCode}`));
              }
            } catch (e) {
              reject(new Error(`Lỗi parse dữ liệu từ Worker: ${e.message}`));
            }
          });
        });

        req.on('error', (err) => reject(new Error(`Lỗi kết nối tới Worker ${baseUrl}: ${err.message}`)));
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`Worker ${baseUrl} bị Timeout!`));
        });

        req.write(postData);
        req.end();
      } catch (err) {
        reject(new Error(`Không thể gửi yêu cầu restart tới ${baseUrl}: ${err.message}`));
      }
    });
  }

  // Restart 1 worker theo ID (tùy chọn giữ nguyên tài khoản cũ hoặc đổi tên + mật khẩu mới)
  async restartWorkerById(id, options = {}) {
    const changeName = Boolean(options && options.changeName);

    if (id === 'local' && this.localBot) {
      const restartRes = this.localBot.restart({
        changeName,
        reason: changeName ? 'Rename & restart request from Master' : 'Restart request from Master Dashboard'
      });
      return {
        success: true,
        changeName: restartRes.changeName,
        previousUsername: restartRes.previousUsername,
        username: restartRes.username || 'LocalBot'
      };
    }

    if (String(id).startsWith('sat_') || this.satelliteWorkers.has(String(id))) {
      return this.restartSatelliteWorker(id, { changeName });
    }

    const workers = await this.getAllWorkers();
    const worker = workers.find(w => String(w._id) === String(id));
    if (!worker) throw new Error('Không tìm thấy Worker.');

    const res = await this.restartRemoteWorker(worker.url, worker.secret, { changeName });
    if (res && res.username) {
      await this.updateWorker(worker._id, { botUsername: res.username });
    }
    return res;
  }

  // Gửi lệnh restart tới toàn bộ Workers đang BẬT (Local + Remote Render + Satellite Wispbyte)
  async restartAllWorkers(options = {}) {
    const changeName = Boolean(options && options.changeName);
    const results = [];
    const workers = await this.getAllWorkers();

    if (this.localBot && (changeName || this.isWorkerEnabled('local'))) {
      try {
        const res = await this.restartWorkerById('local', { changeName });
        results.push({
          type: 'local',
          name: 'Local Worker',
          success: true,
          paused: Boolean(res.paused),
          changeName: Boolean(res.changeName),
          previousUsername: res.previousUsername || res.username,
          username: res.username
        });
      } catch (e) {
        results.push({ type: 'local', name: 'Local Worker', success: false, changeName, error: e.message });
      }
    }

    for (const w of workers) {
      if (w.isActive === false && !changeName) continue;
      try {
        const res = await this.restartRemoteWorker(w.url, w.secret, { changeName });
        if (res && res.username) {
          await this.updateWorker(w._id, { botUsername: res.username });
        }
        results.push({
          type: 'remote',
          name: w.name || w.url,
          success: true,
          paused: w.isActive === false,
          changeName: Boolean(res.changeName),
          previousUsername: res.previousUsername || w.botUsername || 'N/A',
          username: res.username || 'RemoteBot'
        });
      } catch (e) {
        results.push({ type: 'remote', name: w.name || w.url, success: false, changeName, error: e.message });
      }
    }

    for (const [workerId, sat] of this.satelliteWorkers.entries()) {
      const satEnabled = sat.isActive !== false && !this.disabledWorkerKeys.has(`sat_${workerId}`);
      if (!satEnabled && !changeName) continue;
      try {
        const res = this.restartSatelliteWorker(workerId, { changeName });
        results.push({
          type: 'satellite',
          name: sat.name || `Wispbyte-${workerId}`,
          success: true,
          paused: !satEnabled,
          changeName: Boolean(res.changeName),
          previousUsername: res.previousUsername,
          username: res.username
        });
      } catch (e) {
        results.push({ type: 'satellite', name: sat.name || `Wispbyte-${workerId}`, success: false, changeName, error: e.message });
      }
    }

    return results;
  }

  /**
   * Kiểm tra xem Proxy mà Worker báo cáo về (/health hoặc /api/satellite/poll)
   * có bị lệch so với Proxy được Master phân phối hay không
   */
  isReportedProxyOutOfSync(reportedProxy, expectedProxy) {
    if (!expectedProxy) {
      return Boolean(reportedProxy && reportedProxy.enabled);
    }
    if (!reportedProxy || !reportedProxy.enabled) {
      return true;
    }
    if (expectedProxy.id && reportedProxy.id && String(expectedProxy.id) === String(reportedProxy.id)) {
      return false;
    }
    return (
      String(reportedProxy.protocol || '').toLowerCase() !== String(expectedProxy.protocol || '').toLowerCase() ||
      String(reportedProxy.host || '').toLowerCase() !== String(expectedProxy.host || '').toLowerCase() ||
      parseInt(reportedProxy.port, 10) !== parseInt(expectedProxy.port, 10)
    );
  }

  /**
   * Tra cứu Worker theo workerKey / id / workerId / url / tên
   */
  async resolveWorkerTarget(identifier) {
    const raw = String(identifier || '').trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();

    if (lower === 'local' && this.localBot) {
      return {
        workerKey: 'local',
        type: 'local',
        name: 'Local Worker'
      };
    }

    // Kiểm tra Satellite Workers
    const cleanSatId = raw.replace(/^sat_/i, '');
    if (this.satelliteWorkers.has(cleanSatId)) {
      const sat = this.satelliteWorkers.get(cleanSatId);
      return {
        workerKey: `sat_${sat.workerId}`,
        workerId: sat.workerId,
        type: 'satellite',
        name: sat.name || `Wispbyte-${sat.workerId}`,
        sat
      };
    }
    for (const [wId, sat] of this.satelliteWorkers.entries()) {
      if ((sat.name || '').toLowerCase() === lower || `sat_${wId}`.toLowerCase() === lower) {
        return {
          workerKey: `sat_${wId}`,
          workerId: wId,
          type: 'satellite',
          name: sat.name || `Wispbyte-${wId}`,
          sat
        };
      }
    }

    // Kiểm tra Remote Workers
    const workers = await this.getAllWorkers();
    const cleanUrlInput = raw.replace(/\/+$/, '').toLowerCase();
    for (const w of workers) {
      const wId = String(w._id);
      const wUrl = String(w.url || '').replace(/\/+$/, '').toLowerCase();
      if (
        wId === raw ||
        wId.toLowerCase() === lower ||
        wUrl === cleanUrlInput ||
        (w.name || '').toLowerCase() === lower
      ) {
        return {
          workerKey: wId,
          type: 'remote',
          name: w.name || w.url,
          url: w.url,
          secret: w.secret || this.workerSecret,
          worker: w
        };
      }
    }

    return null;
  }

  /**
   * Đẩy cấu hình Proxy tới 1 Remote Worker (Render) qua POST /api/proxy
   */
  pushProxyToRemoteWorker(worker, proxyConfig, reason = 'Đồng bộ Proxy từ Master') {
    return new Promise((resolve, reject) => {
      try {
        const url = new URL('/api/proxy', worker.url);
        const transport = url.protocol === 'https:' ? https : http;
        const postData = JSON.stringify({
          managed: Boolean(proxyConfig?.managed),
          mode: proxyConfig?.mode || 'off',
          proxy: proxyConfig?.proxy || null,
          reason
        });

        const options = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
            'x-worker-secret': worker.secret || this.workerSecret
          },
          timeout: 7000
        };

        const req = transport.request(url.href, options, (res) => {
          let rawData = '';
          res.on('data', chunk => rawData += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(rawData || '{}');
              if (res.statusCode === 200 && parsed.success) {
                if (parsed.proxy) {
                  this.remoteWorkerReportedProxy.set(String(worker._id), parsed.proxy);
                }
                resolve(parsed);
              } else {
                reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
              }
            } catch (e) {
              reject(new Error(`Lỗi parse phản hồi /api/proxy: ${e.message}`));
            }
          });
        });

        req.on('error', (err) => reject(new Error(`Lỗi gửi Proxy tới ${worker.url}: ${err.message}`)));
        req.on('timeout', () => {
          req.destroy();
          reject(new Error(`Timeout gửi Proxy tới ${worker.url}`));
        });

        req.write(postData);
        req.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Đẩy cấu hình Proxy tới 1 Worker bất kỳ (Local / Satellite / Remote)
   */
  async pushProxyToWorker(identifier, proxyConfigOverride = null, reason = 'Đồng bộ Proxy từ Master') {
    const target = await this.resolveWorkerTarget(identifier);
    if (!target) {
      return { success: false, workerKey: String(identifier), error: 'Không tìm thấy Worker' };
    }

    const proxyConfig = proxyConfigOverride || proxyManager.getProxyForWorker(target.workerKey, {
      name: target.name,
      type: target.type
    });

    if (target.type === 'local') {
      if (!this.localBot) {
        return { success: false, workerKey: 'local', error: 'Không có Local Worker' };
      }
      if (proxyConfig.managed || proxyConfig.proxy) {
        const changed = this.localBot.setProxy(proxyConfig.proxy || null, { reconnect: true, reason });
        return { success: true, workerKey: 'local', name: target.name, changed, proxyConfig };
      }
      return { success: true, workerKey: 'local', name: target.name, changed: false, proxyConfig };
    }

    if (target.type === 'satellite') {
      const sat = this.satelliteWorkers.get(target.workerId);
      if (!sat) return { success: false, workerKey: target.workerKey, error: 'Satellite Worker không còn kết nối' };

      const payloadCfg = { ...proxyConfig, reason };
      const waiter = this.satellitePollWaiters.get(target.workerId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.satellitePollWaiters.delete(target.workerId);
        delete sat.pendingProxyConfig;
        waiter.resolve({
          success: true,
          command: 'update_proxy',
          proxyConfig: payloadCfg
        });
      } else {
        sat.pendingProxyConfig = payloadCfg;
      }

      return { success: true, workerKey: target.workerKey, name: target.name, pushedImmediate: Boolean(waiter), proxyConfig };
    }

    // Remote Render Worker
    try {
      const res = await this.pushProxyToRemoteWorker(target.worker, proxyConfig, reason);
      return { success: true, workerKey: target.workerKey, name: target.name, changed: Boolean(res.changed), proxyConfig };
    } catch (err) {
      return { success: false, workerKey: target.workerKey, name: target.name, error: err.message, proxyConfig };
    }
  }

  /**
   * Đồng bộ cấu hình Proxy tới toàn bộ Workers đang hoạt động (Local + Remote + Satellite)
   */
  async syncAllWorkersProxy(reason = 'Đồng bộ cấu hình Proxy') {
    if (!this.isActiveCoordinator()) {
      return { total: 0, syncedCount: 0, failedCount: 0, skippedStandby: true, details: [] };
    }
    const targets = [];

    if (this.localBot) {
      targets.push({ workerKey: 'local', name: 'Local Worker', type: 'local' });
    }

    const remoteWorkers = await this.getAllWorkers();
    for (const w of remoteWorkers) {
      if (w.isActive === false) continue;
      targets.push({ workerKey: String(w._id), name: w.name || w.url, type: 'remote' });
    }

    const now = Date.now();
    for (const [wId, sat] of this.satelliteWorkers.entries()) {
      if (sat.isActive === false) continue;
      const lastSeenMs = sat.lastHeartbeat ? now - new Date(sat.lastHeartbeat).getTime() : Infinity;
      if (lastSeenMs < 120000) {
        targets.push({ workerKey: `sat_${wId}`, name: sat.name || `Wispbyte-${wId}`, type: 'satellite' });
      }
    }

    const settled = await Promise.all(
      targets.map(t => this.pushProxyToWorker(t.workerKey, null, reason).catch(err => ({
        success: false,
        workerKey: t.workerKey,
        name: t.name,
        error: err.message
      })))
    );

    const syncedCount = settled.filter(r => r.success).length;
    return {
      total: targets.length,
      syncedCount,
      failedCount: targets.length - syncedCount,
      details: settled
    };
  }

  /**
   * Phân phối lại đều toàn bộ Proxy trong Pool cho tất cả Workers đang hoạt động rồi đồng bộ ngay
   */
  async rebalanceAllWorkersProxy(reason = 'Phân phối lại Proxy') {
    if (!this.isActiveCoordinator()) {
      return { total: 0, syncedCount: 0, failedCount: 0, skippedStandby: true, details: [] };
    }
    const activeWorkers = [];

    if (this.localBot) {
      activeWorkers.push({ workerKey: 'local', name: 'Local Worker', type: 'local' });
    }

    const remoteWorkers = await this.getAllWorkers();
    for (const w of remoteWorkers) {
      if (w.isActive === false) continue;
      activeWorkers.push({ workerKey: String(w._id), name: w.name || w.url, type: 'remote' });
    }

    const now = Date.now();
    for (const [wId, sat] of this.satelliteWorkers.entries()) {
      if (sat.isActive === false) continue;
      const lastSeenMs = sat.lastHeartbeat ? now - new Date(sat.lastHeartbeat).getTime() : Infinity;
      if (lastSeenMs < 120000) {
        activeWorkers.push({ workerKey: `sat_${wId}`, name: sat.name || `Wispbyte-${wId}`, type: 'satellite' });
      }
    }

    proxyManager.rebalanceAll(activeWorkers);
    return await this.syncAllWorkersProxy(reason);
  }
}

module.exports = QueueDispatcher;
