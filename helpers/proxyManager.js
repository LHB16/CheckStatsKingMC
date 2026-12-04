/**
 * helpers/proxyManager.js - Quản lý Kho Proxy (Pool), Chế độ Dùng chung / Tự phân phối & Auto-Rotate
 * @description Hỗ trợ:
 * - Chế độ 'off': Kết nối trực tiếp không qua proxy
 * - Chế độ 'shared': Toàn bộ Worker dùng chung 1 proxy mặc định (có auto-failover nếu proxy chết/IP limit)
 * - Chế độ 'distribute': Tự động phân phối nhiều proxy đều cho các Worker (ưu tiên 1-1 không trùng, chia tải khi thiếu)
 * - Gán cố định (pin) proxy cho từng Worker cụ thể
 * - Tự động xoay sang proxy khả dụng khác khi Worker báo lỗi proxy hoặc dính IP Limit
 * - Lưu bền vững trên MongoDB Atlas và hỗ trợ fallback từ .env (MC_PROXY / MC_PROXIES)
 */

const {
  isMongoAvailable,
  getSystemConfig,
  setSystemConfig,
  getAllProxies: dbGetAllProxies,
  upsertProxy: dbUpsertProxy,
  updateProxyById: dbUpdateProxyById,
  deleteProxyById: dbDeleteProxyById
} = require('./mongoHelper');
const {
  parseProxyString,
  parseProxyList,
  maskProxy,
  testProxyConnection
} = require('./proxyHelper');

const SETTINGS_CONFIG_KEY = 'proxy_settings';
const VALID_MODES = new Set(['off', 'shared', 'distribute']);

const DEFAULT_SETTINGS = {
  mode: 'off', // 'off' | 'shared' | 'distribute'
  sharedProxyId: '',
  autoRotateOnError: true,
  maxWorkersPerProxy: 0, // 0 = không giới hạn (nhưng vẫn ưu tiên chia 1-1 trước)
  cooldownMinutes: 15,
  pinnedAssignments: {}, // { [workerKey]: proxyId }
  managed: false // true khi Admin đã từng cấu hình hoặc có proxy từ env trên Master
};

class ProxyManager {
  constructor() {
    this.proxies = [];
    this.settings = { ...DEFAULT_SETTINGS, pinnedAssignments: {} };
    this.workerAssignments = new Map(); // workerKey -> proxyId
    this.workerMeta = new Map(); // workerKey -> { name, type, updatedAt }
    this.workerExcludedProxies = new Map(); // workerKey -> Map<proxyId, expiresAt>
    this.lastAlertSentAt = new Map(); // proxyId -> timestamp (chống spam cảnh báo trùng)
    this.alertCooldownMs = 30 * 60 * 1000;
    this.alertNotifier = null;
    this.healthMonitorTimer = null;
    this.healthMonitorInitialTimer = null;
    this.isMonitoringHealth = false;
    this.isInitialized = false;
    this.memCounter = 1;
  }

  /**
   * Đăng ký hàm gửi cảnh báo tới Admin (VD: Discord DM) khi ping Proxy lỗi hoặc phục hồi
   */
  setAlertNotifier(notifierFn) {
    this.alertNotifier = typeof notifierFn === 'function' ? notifierFn : null;
  }

  async emitProxyAlert({ event = 'ping_failed', proxy = null, error = '', latency = -1, source = 'health_check', prevStatus = '', force = false } = {}) {
    if (!this.alertNotifier || !proxy) return false;
    const proxyId = String(proxy.id || proxy._id || proxy.proxyKey || '');
    const now = Date.now();
    const isTransitionToDead = event === 'ping_failed' && prevStatus !== 'dead';

    if (event === 'ping_failed' && !force && !isTransitionToDead) {
      const lastSent = this.lastAlertSentAt.get(proxyId) || 0;
      if (now - lastSent < this.alertCooldownMs) {
        return false;
      }
    }

    if (event === 'ping_failed') {
      this.lastAlertSentAt.set(proxyId, now);
    } else if (event === 'recovered') {
      this.lastAlertSentAt.delete(proxyId);
    }

    try {
      await this.alertNotifier({
        event,
        proxy: this.serializeProxySafe(proxy),
        mode: this.settings.mode,
        error: error || proxy.lastError || '',
        latency,
        source,
        prevStatus
      });
      return true;
    } catch (err) {
      console.warn('[ProxyManager] Lỗi gửi cảnh báo Proxy tới Admin:', err.message);
      return false;
    }
  }

  /**
   * Chuẩn hóa object proxy nội bộ để luôn có _id dạng string và maskedUrl
   */
  normalizeDoc(doc) {
    if (!doc) return null;
    const parsed = parseProxyString(doc);
    const id = String(doc._id || doc.id || `mem_proxy_${this.memCounter++}`);
    return {
      _id: id,
      id,
      proxyKey: (doc.proxyKey || parsed?.proxyKey || '').toLowerCase(),
      label: doc.label || '',
      protocol: doc.protocol || parsed?.protocol || 'socks5',
      host: doc.host || parsed?.host || '',
      port: parseInt(doc.port || parsed?.port, 10),
      username: doc.username || '',
      password: doc.password || '',
      maskedUrl: parsed ? parsed.maskedUrl : maskProxy(doc),
      isActive: doc.isActive !== false,
      status: doc.status || 'unknown',
      latency: typeof doc.latency === 'number' ? doc.latency : -1,
      failCount: typeof doc.failCount === 'number' ? doc.failCount : 0,
      cooldownUntil: doc.cooldownUntil ? new Date(doc.cooldownUntil) : null,
      lastCheckedAt: doc.lastCheckedAt ? new Date(doc.lastCheckedAt) : null,
      lastUsedAt: doc.lastUsedAt ? new Date(doc.lastUsedAt) : null,
      lastError: doc.lastError || '',
      createdAt: doc.createdAt ? new Date(doc.createdAt) : new Date()
    };
  }

  /**
   * Dữ liệu proxy đầy đủ gửi nội bộ xuống Worker (qua kênh đã xác thực WORKER_SECRET)
   */
  serializeProxyForWorker(doc) {
    if (!doc) return null;
    return {
      id: String(doc._id || doc.id),
      label: doc.label || '',
      protocol: doc.protocol || 'socks5',
      host: doc.host,
      port: doc.port,
      username: doc.username || '',
      password: doc.password || '',
      proxyKey: doc.proxyKey,
      maskedUrl: doc.maskedUrl || maskProxy(doc)
    };
  }

  /**
   * Dữ liệu proxy an toàn (đã che password) trả về Dashboard / Discord
   */
  serializeProxySafe(doc, assignedWorkersMap = null) {
    const now = Date.now();
    const id = String(doc._id || doc.id);
    const cooldownMs = doc.cooldownUntil ? new Date(doc.cooldownUntil).getTime() - now : 0;
    const assigned = assignedWorkersMap ? (assignedWorkersMap.get(id) || []) : this.getWorkersUsingProxy(id);

    return {
      id,
      _id: id,
      proxyKey: doc.proxyKey,
      label: doc.label || '',
      protocol: doc.protocol,
      host: doc.host,
      port: doc.port,
      username: doc.username || '',
      hasAuth: Boolean(doc.username || doc.password),
      maskedUrl: doc.maskedUrl || maskProxy(doc),
      isActive: doc.isActive !== false,
      status: doc.status || 'unknown',
      latency: typeof doc.latency === 'number' ? doc.latency : -1,
      failCount: doc.failCount || 0,
      cooldownUntil: doc.cooldownUntil ? new Date(doc.cooldownUntil).toISOString() : null,
      inCooldown: cooldownMs > 0,
      cooldownRemainingSec: cooldownMs > 0 ? Math.ceil(cooldownMs / 1000) : 0,
      lastCheckedAt: doc.lastCheckedAt ? new Date(doc.lastCheckedAt).toISOString() : null,
      lastUsedAt: doc.lastUsedAt ? new Date(doc.lastUsedAt).toISOString() : null,
      lastError: doc.lastError || '',
      assignedWorkers: assigned,
      assignedCount: assigned.length,
      isSharedSelected: String(this.settings.sharedProxyId || '') === id
    };
  }

  getEnvProxyList() {
    const rawParts = [];
    if (process.env.MC_PROXY) rawParts.push(process.env.MC_PROXY);
    if (process.env.MC_PROXIES) rawParts.push(process.env.MC_PROXIES);
    if (rawParts.length === 0) return [];
    const defaultProto = process.env.MC_PROXY_PROTOCOL || 'socks5';
    return parseProxyList(rawParts.join('\n'), defaultProto).valid;
  }

  /**
   * Khởi tạo ProxyManager: tải dữ liệu từ MongoDB hoặc fallback từ .env
   */
  async init() {
    try {
      const envProxies = this.getEnvProxyList();
      const envMode = (process.env.MC_PROXY_MODE || '').trim().toLowerCase();

      if (isMongoAvailable()) {
        const savedSettings = await getSystemConfig(SETTINGS_CONFIG_KEY, null);
        if (savedSettings && typeof savedSettings === 'object') {
          this.settings = {
            ...DEFAULT_SETTINGS,
            ...savedSettings,
            mode: VALID_MODES.has(savedSettings.mode) ? savedSettings.mode : 'off',
            pinnedAssignments: (savedSettings.pinnedAssignments && typeof savedSettings.pinnedAssignments === 'object')
              ? { ...savedSettings.pinnedAssignments }
              : {},
            managed: savedSettings.managed !== undefined ? Boolean(savedSettings.managed) : true
          };
        }

        let dbList = await dbGetAllProxies();

        // Migrate tự động từ .env nếu MongoDB chưa có proxy nào
        if (dbList.length === 0 && envProxies.length > 0) {
          console.log(`[ProxyManager] 📦 Đang tự động nạp ${envProxies.length} Proxy từ .env vào MongoDB...`);
          for (let i = 0; i < envProxies.length; i++) {
            const p = envProxies[i];
            await dbUpsertProxy({
              ...p,
              label: `Env-Proxy-${i + 1}`,
              isActive: true
            }).catch(() => {});
          }
          dbList = await dbGetAllProxies();

          if (!savedSettings) {
            const initialMode = VALID_MODES.has(envMode)
              ? envMode
              : (dbList.length > 1 ? 'distribute' : 'shared');
            this.settings = {
              ...DEFAULT_SETTINGS,
              mode: initialMode,
              sharedProxyId: dbList[0] ? String(dbList[0]._id) : '',
              managed: true
            };
            await this.persistSettings();
          }
        }

        this.proxies = dbList.map(d => this.normalizeDoc(d)).filter(Boolean);
        console.log(`[ProxyManager] ✅ Đã nạp ${this.proxies.length} Proxy từ MongoDB (Chế độ: ${this.settings.mode.toUpperCase()}).`);
      } else {
        // Fallback bộ nhớ từ .env khi không có MongoDB
        this.proxies = envProxies.map((p, idx) => this.normalizeDoc({
          ...p,
          _id: `env_proxy_${idx + 1}`,
          label: `Env-Proxy-${idx + 1}`,
          isActive: true
        }));

        if (this.proxies.length > 0 || VALID_MODES.has(envMode)) {
          const initialMode = VALID_MODES.has(envMode)
            ? envMode
            : (this.proxies.length > 1 ? 'distribute' : (this.proxies.length === 1 ? 'shared' : 'off'));
          this.settings = {
            ...DEFAULT_SETTINGS,
            mode: initialMode,
            sharedProxyId: this.proxies[0] ? this.proxies[0].id : '',
            managed: this.proxies.length > 0 || VALID_MODES.has(envMode)
          };
        }
        console.log(`[ProxyManager] ℹ️ Khởi tạo ${this.proxies.length} Proxy ở chế độ bộ nhớ/env (Chế độ: ${this.settings.mode.toUpperCase()}).`);
      }
    } catch (err) {
      console.warn('[ProxyManager] ⚠️ Lỗi khởi tạo ProxyManager:', err.message);
    } finally {
      this.isInitialized = true;
    }
  }

  async reloadFromDb() {
    if (!isMongoAvailable()) return this.proxies;
    try {
      const dbList = await dbGetAllProxies();
      this.proxies = dbList.map(d => this.normalizeDoc(d)).filter(Boolean);
      const savedSettings = await getSystemConfig(SETTINGS_CONFIG_KEY, null);
      if (savedSettings && typeof savedSettings === 'object') {
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...savedSettings,
          mode: VALID_MODES.has(savedSettings.mode) ? savedSettings.mode : 'off',
          pinnedAssignments: (savedSettings.pinnedAssignments && typeof savedSettings.pinnedAssignments === 'object')
            ? { ...savedSettings.pinnedAssignments }
            : {},
          managed: savedSettings.managed !== undefined ? Boolean(savedSettings.managed) : true
        };
      }
    } catch (e) {
      console.warn('[ProxyManager] Lỗi đồng bộ Proxy từ MongoDB:', e.message);
    }
    return this.proxies;
  }

  async persistSettings() {
    if (isMongoAvailable()) {
      await setSystemConfig(SETTINGS_CONFIG_KEY, this.settings, 'Cấu hình phân phối Proxy cho Workers');
    }
  }

  findProxy(idOrKeyOrIndex) {
    if (idOrKeyOrIndex === null || idOrKeyOrIndex === undefined) return null;
    const raw = String(idOrKeyOrIndex).trim();
    if (!raw) return null;

    // 1. Tìm theo _id / id
    let found = this.proxies.find(p => p.id === raw || String(p._id) === raw);
    if (found) return found;

    // 2. Tìm theo proxyKey hoặc host:port
    const lower = raw.toLowerCase();
    found = this.proxies.find(
      p => p.proxyKey === lower ||
           `${p.host}:${p.port}`.toLowerCase() === lower ||
           p.label.toLowerCase() === lower
    );
    if (found) return found;

    // 3. Tìm theo số thứ tự 1-based (tiện cho lệnh Discord !proxy)
    if (/^\d+$/.test(raw)) {
      const idx = parseInt(raw, 10) - 1;
      if (idx >= 0 && idx < this.proxies.length) {
        return this.proxies[idx];
      }
    }

    return null;
  }

  getSettings() {
    return {
      ...this.settings,
      pinnedAssignments: { ...(this.settings.pinnedAssignments || {}) }
    };
  }

  async updateSettings(updates = {}) {
    const next = {
      ...this.settings,
      pinnedAssignments: { ...(this.settings.pinnedAssignments || {}) },
      managed: true
    };

    if (updates.mode !== undefined) {
      const m = String(updates.mode).trim().toLowerCase();
      if (!VALID_MODES.has(m)) {
        throw new Error(`Chế độ Proxy không hợp lệ: "${updates.mode}". Hỗ trợ: off, shared, distribute.`);
      }
      next.mode = m;
    }

    if (updates.sharedProxyId !== undefined) {
      const targetId = String(updates.sharedProxyId || '').trim();
      if (targetId) {
        const found = this.findProxy(targetId);
        if (!found) throw new Error('Proxy dùng chung được chọn không tồn tại trong kho.');
        next.sharedProxyId = found.id;
      } else {
        next.sharedProxyId = '';
      }
    }

    if (updates.autoRotateOnError !== undefined) {
      next.autoRotateOnError = Boolean(updates.autoRotateOnError);
    }

    if (updates.maxWorkersPerProxy !== undefined) {
      const maxW = parseInt(updates.maxWorkersPerProxy, 10);
      next.maxWorkersPerProxy = Number.isFinite(maxW) && maxW >= 0 ? maxW : 0;
    }

    if (updates.cooldownMinutes !== undefined) {
      const mins = parseInt(updates.cooldownMinutes, 10);
      next.cooldownMinutes = Number.isFinite(mins) && mins >= 1 ? Math.min(mins, 1440) : 15;
    }

    const modeChanged = next.mode !== this.settings.mode;
    this.settings = next;

    // Nếu vừa chuyển sang shared mà chưa chọn proxy cụ thể -> tự chọn proxy khỏe đầu tiên
    if (this.settings.mode === 'shared' && !this.settings.sharedProxyId) {
      const firstActive = this.proxies.find(p => p.isActive && p.status !== 'dead') || this.proxies.find(p => p.isActive);
      if (firstActive) {
        this.settings.sharedProxyId = firstActive.id;
      }
    }

    if (modeChanged || this.settings.mode === 'off') {
      this.workerAssignments.clear();
    }

    await this.persistSettings();
    return this.getSettings();
  }

  /**
   * Thêm 1 hoặc nhiều Proxy vào kho (hỗ trợ dán nhiều dòng)
   */
  async addProxies({ rawText = '', proxies = [], defaultProtocol = 'socks5', label = '' }) {
    const combinedLines = [];
    if (rawText) combinedLines.push(String(rawText));
    if (Array.isArray(proxies)) {
      for (const item of proxies) {
        if (typeof item === 'string') combinedLines.push(item);
        else if (item && typeof item === 'object') {
          const p = parseProxyString(item, defaultProtocol);
          if (p) combinedLines.push(p.url);
        }
      }
    }

    const { valid, invalid } = parseProxyList(combinedLines.join('\n'), defaultProtocol);
    if (valid.length === 0) {
      const errDetail = invalid.length > 0 ? ` (${invalid[0].line})` : '';
      throw new Error(`Không tìm thấy Proxy hợp lệ nào để thêm${errDetail}. Hỗ trợ: socks5://user:pass@ip:port, http://ip:port, ip:port:user:pass hoặc ip:port.`);
    }

    const added = [];
    const updated = [];
    const baseLabel = String(label || '').trim();

    for (let i = 0; i < valid.length; i++) {
      const item = valid[i];
      const existing = this.proxies.find(p => p.proxyKey === item.proxyKey);
      const itemLabel = baseLabel
        ? (valid.length > 1 ? `${baseLabel}-${i + 1}` : baseLabel)
        : (existing?.label || `Proxy-${this.proxies.length + added.length + 1}`);

      if (isMongoAvailable()) {
        const saved = await dbUpsertProxy({
          ...item,
          label: itemLabel,
          isActive: true
        });
        const norm = this.normalizeDoc(saved);
        if (existing) {
          const idx = this.proxies.findIndex(p => p.id === existing.id);
          if (idx !== -1) this.proxies[idx] = norm;
          updated.push(this.serializeProxySafe(norm));
        } else {
          this.proxies.push(norm);
          added.push(this.serializeProxySafe(norm));
        }
      } else {
        if (existing) {
          Object.assign(existing, {
            ...item,
            id: existing.id,
            _id: existing.id,
            label: itemLabel,
            isActive: true
          });
          updated.push(this.serializeProxySafe(existing));
        } else {
          const norm = this.normalizeDoc({
            ...item,
            _id: `mem_proxy_${Date.now()}_${this.memCounter++}`,
            label: itemLabel,
            isActive: true
          });
          this.proxies.push(norm);
          added.push(this.serializeProxySafe(norm));
        }
      }
    }

    // Nếu đang ở chế độ shared mà chưa có sharedProxyId -> tự chọn proxy mới thêm đầu tiên
    if (this.settings.mode === 'shared' && !this.settings.sharedProxyId && this.proxies.length > 0) {
      this.settings.sharedProxyId = this.proxies[0].id;
      await this.persistSettings();
    }

    return {
      added,
      updated,
      invalid,
      addedCount: added.length,
      updatedCount: updated.length,
      invalidCount: invalid.length,
      total: this.proxies.length
    };
  }

  /**
   * Xóa Proxy khỏi kho
   */
  async removeProxy(idOrKey) {
    const target = this.findProxy(idOrKey);
    if (!target) {
      throw new Error('Không tìm thấy Proxy cần xóa.');
    }

    if (isMongoAvailable()) {
      await dbDeleteProxyById(target.id);
    }

    this.proxies = this.proxies.filter(p => p.id !== target.id);

    // Gỡ gán khỏi các worker đang dùng proxy này
    for (const [wKey, pId] of this.workerAssignments.entries()) {
      if (pId === target.id) {
        this.workerAssignments.delete(wKey);
      }
    }

    // Gỡ khỏi pinnedAssignments & sharedProxyId nếu trùng
    let settingsDirty = false;
    if (this.settings.sharedProxyId === target.id) {
      const nextFallback = this.proxies.find(p => p.isActive && p.status !== 'dead') || this.proxies.find(p => p.isActive);
      this.settings.sharedProxyId = nextFallback ? nextFallback.id : '';
      settingsDirty = true;
    }

    for (const [wKey, pId] of Object.entries(this.settings.pinnedAssignments || {})) {
      if (pId === target.id) {
        delete this.settings.pinnedAssignments[wKey];
        settingsDirty = true;
      }
    }

    if (settingsDirty) {
      await this.persistSettings();
    }

    return this.serializeProxySafe(target);
  }

  /**
   * Bật / Tắt 1 Proxy
   */
  async toggleProxyActive(idOrKey) {
    const target = this.findProxy(idOrKey);
    if (!target) {
      throw new Error('Không tìm thấy Proxy.');
    }

    const nextActive = !target.isActive;
    target.isActive = nextActive;

    if (isMongoAvailable()) {
      await dbUpdateProxyById(target.id, { isActive: nextActive });
    }

    if (!nextActive) {
      for (const [wKey, pId] of this.workerAssignments.entries()) {
        if (pId === target.id) {
          this.workerAssignments.delete(wKey);
        }
      }
    }

    return this.serializeProxySafe(target);
  }

  /**
   * Đặt lại trạng thái lỗi / cooldown của 1 Proxy để sử dụng lại
   */
  async resetProxyStatus(idOrKey) {
    const target = this.findProxy(idOrKey);
    if (!target) {
      throw new Error('Không tìm thấy Proxy.');
    }

    target.status = 'unknown';
    target.failCount = 0;
    target.cooldownUntil = null;
    target.lastError = '';

    // Gỡ khỏi danh sách loại trừ tạm thời trên các worker
    for (const exclMap of this.workerExcludedProxies.values()) {
      exclMap.delete(target.id);
    }

    if (isMongoAvailable()) {
      await dbUpdateProxyById(target.id, {
        status: 'unknown',
        failCount: 0,
        cooldownUntil: null,
        lastError: ''
      });
    }

    return this.serializeProxySafe(target);
  }

  /**
   * Kiểm tra kết nối thực tế 1 Proxy tới server KingMC
   */
  async testProxy(idOrKey, targetHost = null, targetPort = null, options = {}) {
    const target = this.findProxy(idOrKey);
    if (!target) {
      throw new Error('Không tìm thấy Proxy để kiểm tra.');
    }

    const mcHost = targetHost || (process.env.MC_SERVER_HOSTS || 'kingmc.vn').split(',')[0].trim() || 'kingmc.vn';
    const mcPort = parseInt(targetPort || process.env.MC_SERVER_PORT, 10) || 25565;
    const prevStatus = target.status || 'unknown';

    const result = await testProxyConnection(target, mcHost, mcPort, 10000);
    const now = new Date();

    const updates = {
      lastCheckedAt: now,
      latency: result.success ? result.latency : -1,
      status: result.success ? 'online' : 'dead',
      lastError: result.success ? '' : (result.error || 'Không thể kết nối'),
      ...(result.success ? { failCount: 0, cooldownUntil: null } : { failCount: (target.failCount || 0) + 1 })
    };

    Object.assign(target, updates);
    if (result.success) {
      for (const exclMap of this.workerExcludedProxies.values()) {
        exclMap.delete(target.id);
      }
    }

    if (isMongoAvailable()) {
      await dbUpdateProxyById(target.id, updates);
    }

    if (!result.success && options.notifyOnFail !== false) {
      await this.emitProxyAlert({
        event: 'ping_failed',
        proxy: target,
        error: updates.lastError,
        source: options.source || 'ping',
        prevStatus,
        force: Boolean(options.forceNotify)
      });
    } else if (result.success && prevStatus === 'dead' && options.notifyOnRecover !== false) {
      await this.emitProxyAlert({
        event: 'recovered',
        proxy: target,
        latency: result.latency,
        source: options.source || 'ping',
        prevStatus
      });
    }

    return {
      ...result,
      proxy: this.serializeProxySafe(target)
    };
  }

  /**
   * Kiểm tra song song toàn bộ Proxy đang hoạt động (giới hạn luồng concurrency)
   */
  async testAllProxies(targetHost = null, targetPort = null, concurrency = 5, options = {}) {
    const targets = this.proxies.filter(p => p.isActive);
    const results = [];
    let cursor = 0;

    const runWorker = async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        const proxy = targets[idx];
        try {
          const r = await this.testProxy(proxy.id, targetHost, targetPort, options);
          results.push(r);
        } catch (err) {
          results.push({ success: false, error: err.message, proxy: this.serializeProxySafe(proxy) });
        }
      }
    };

    const poolSize = Math.min(Math.max(1, concurrency), Math.max(1, targets.length));
    await Promise.all(Array.from({ length: poolSize }, () => runWorker()));

    const onlineCount = results.filter(r => r.success).length;
    return {
      total: targets.length,
      onlineCount,
      deadCount: targets.length - onlineCount,
      results
    };
  }

  /**
   * Khởi động tiến trình ping kiểm tra Proxy định kỳ & cảnh báo Admin nếu ping lỗi
   */
  startHealthMonitor({
    intervalMs = parseInt(process.env.PROXY_PING_INTERVAL_MS, 10) || 5 * 60 * 1000,
    initialDelayMs = 25000,
    shouldRun = null
  } = {}) {
    this.stopHealthMonitor();

    const runCycle = async () => {
      if (this.isMonitoringHealth) return;
      if (typeof shouldRun === 'function' && !shouldRun()) return;
      if (this.settings.mode === 'off') return;
      const activeCount = this.proxies.filter(p => p.isActive).length;
      if (activeCount === 0) return;

      this.isMonitoringHealth = true;
      try {
        await this.testAllProxies(null, null, 3, {
          notifyOnFail: true,
          notifyOnRecover: true,
          source: 'auto_monitor'
        });
      } catch (err) {
        console.warn('[ProxyManager] Lỗi kiểm tra sức khỏe Proxy định kỳ:', err.message);
      } finally {
        this.isMonitoringHealth = false;
      }
    };

    this.healthMonitorInitialTimer = setTimeout(() => {
      runCycle().catch(() => {});
    }, initialDelayMs);

    this.healthMonitorTimer = setInterval(() => {
      runCycle().catch(() => {});
    }, intervalMs);

    console.log(`[ProxyManager] 🩺 Đã bật giám sát ping Proxy định kỳ (${Math.round(intervalMs / 60000)} phút/lần).`);
  }

  stopHealthMonitor() {
    if (this.healthMonitorInitialTimer) {
      clearTimeout(this.healthMonitorInitialTimer);
      this.healthMonitorInitialTimer = null;
    }
    if (this.healthMonitorTimer) {
      clearInterval(this.healthMonitorTimer);
      this.healthMonitorTimer = null;
    }
  }

  /**
   * Kiểm tra 1 proxy có đang bị loại trừ tạm thời đối với 1 worker cụ thể hay không
   */
  isProxyExcludedForWorker(workerKey, proxyId) {
    const exclMap = this.workerExcludedProxies.get(workerKey);
    if (!exclMap) return false;
    const exp = exclMap.get(proxyId);
    if (!exp) return false;
    if (Date.now() >= exp) {
      exclMap.delete(proxyId);
      return false;
    }
    return true;
  }

  excludeProxyForWorker(workerKey, proxyId, durationMs) {
    if (!workerKey || !proxyId) return;
    let exclMap = this.workerExcludedProxies.get(workerKey);
    if (!exclMap) {
      exclMap = new Map();
      this.workerExcludedProxies.set(workerKey, exclMap);
    }
    exclMap.set(String(proxyId), Date.now() + durationMs);
  }

  isProxyHealthy(proxy, workerKey = null) {
    if (!proxy || proxy.isActive === false) return false;
    if (proxy.status === 'dead') return false;
    if (proxy.cooldownUntil && new Date(proxy.cooldownUntil).getTime() > Date.now()) {
      return false;
    }
    if (workerKey && this.isProxyExcludedForWorker(workerKey, proxy.id)) {
      return false;
    }
    return true;
  }

  /**
   * Lấy danh sách Worker đang được phân phối vào 1 Proxy ID
   */
  getWorkersUsingProxy(proxyId) {
    const targetId = String(proxyId);
    const list = [];
    for (const [wKey, assignedId] of this.workerAssignments.entries()) {
      if (String(assignedId) === targetId) {
        const meta = this.workerMeta.get(wKey) || {};
        list.push({
          workerKey: wKey,
          name: meta.name || wKey,
          type: meta.type || 'unknown',
          isPinned: this.settings.pinnedAssignments?.[wKey] === targetId
        });
      }
    }
    return list;
  }

  /**
   * Đếm số lượng worker KHÁC đang sử dụng từng proxy
   */
  buildUsageCounts(excludeWorkerKey = null) {
    const counts = new Map();
    for (const [wKey, pId] of this.workerAssignments.entries()) {
      if (excludeWorkerKey && wKey === excludeWorkerKey) continue;
      counts.set(pId, (counts.get(pId) || 0) + 1);
    }
    return counts;
  }

  /**
   * Chọn ứng viên Proxy tốt nhất cho Worker theo chiến lược tải tối ưu:
   * 1. Ít worker dùng nhất (đảm bảo 1-1 không trùng khi đủ proxy)
   * 2. Trạng thái tốt hơn (online > unknown > limited)
   * 3. Ít failCount nhất
   * 4. Độ trễ (latency) thấp hơn
   * 5. Lâu chưa dùng nhất (Round-Robin công bằng)
   */
  pickBestCandidate(candidates, workerKey, respectMaxPerProxy = true) {
    if (!candidates || candidates.length === 0) return null;

    const usageCounts = this.buildUsageCounts(workerKey);
    let pool = candidates;

    if (respectMaxPerProxy && this.settings.maxWorkersPerProxy > 0) {
      const withinCap = candidates.filter(p => (usageCounts.get(p.id) || 0) < this.settings.maxWorkersPerProxy);
      if (withinCap.length > 0) {
        pool = withinCap;
      }
    }

    const statusScore = (s) => {
      if (s === 'online') return 0;
      if (s === 'unknown') return 1;
      if (s === 'limited') return 2;
      return 3;
    };

    const sorted = [...pool].sort((a, b) => {
      const useA = usageCounts.get(a.id) || 0;
      const useB = usageCounts.get(b.id) || 0;
      if (useA !== useB) return useA - useB;

      const stA = statusScore(a.status);
      const stB = statusScore(b.status);
      if (stA !== stB) return stA - stB;

      const failA = a.failCount || 0;
      const failB = b.failCount || 0;
      if (failA !== failB) return failA - failB;

      const latA = a.latency >= 0 ? a.latency : 99999;
      const latB = b.latency >= 0 ? b.latency : 99999;
      if (latA !== latB) return latA - latB;

      const usedA = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0;
      const usedB = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0;
      return usedA - usedB;
    });

    return sorted[0] || null;
  }

  touchProxyUsed(proxy) {
    if (!proxy) return;
    const now = new Date();
    proxy.lastUsedAt = now;
    if (isMongoAvailable()) {
      dbUpdateProxyById(proxy.id, { lastUsedAt: now }).catch(() => {});
    }
  }

  /**
   * Trả về cấu hình Proxy được phân phối cho 1 Worker cụ thể
   * @param {string} workerKey - 'local' | 'sat_<workerId>' | 'remote_<id>'
   * @param {object} meta - { name, type }
   */
  getProxyForWorker(workerKey, meta = {}) {
    const cleanKey = String(workerKey || '').trim();
    if (!cleanKey) {
      return { managed: Boolean(this.settings.managed), mode: this.settings.mode, proxy: null, isPinned: false };
    }

    if (meta && (meta.name || meta.type)) {
      const prevMeta = this.workerMeta.get(cleanKey) || {};
      this.workerMeta.set(cleanKey, {
        name: meta.name || prevMeta.name || cleanKey,
        type: meta.type || prevMeta.type || 'unknown',
        updatedAt: Date.now()
      });
    }

    // Chế độ TẮT
    if (this.settings.mode === 'off') {
      this.workerAssignments.delete(cleanKey);
      return {
        managed: Boolean(this.settings.managed),
        mode: 'off',
        proxy: null,
        isPinned: false
      };
    }

    const activeProxies = this.proxies.filter(p => p.isActive);
    if (activeProxies.length === 0) {
      this.workerAssignments.delete(cleanKey);
      return {
        managed: Boolean(this.settings.managed),
        mode: this.settings.mode,
        proxy: null,
        isPinned: false
      };
    }

    // 1. Ưu tiên kiểm tra gán cố định (Pin) cho Worker này
    const pinnedId = this.settings.pinnedAssignments?.[cleanKey];
    if (pinnedId) {
      const pinnedProxy = activeProxies.find(p => p.id === String(pinnedId));
      if (pinnedProxy && (!this.settings.autoRotateOnError || this.isProxyHealthy(pinnedProxy, cleanKey))) {
        this.workerAssignments.set(cleanKey, pinnedProxy.id);
        return {
          managed: true,
          mode: this.settings.mode,
          proxy: this.serializeProxyForWorker(pinnedProxy),
          isPinned: true
        };
      }
    }

    // 2. Chế độ DÙNG CHUNG (SHARED)
    if (this.settings.mode === 'shared') {
      let chosen = null;
      if (this.settings.sharedProxyId) {
        const sharedDoc = activeProxies.find(p => p.id === String(this.settings.sharedProxyId));
        if (sharedDoc && (!this.settings.autoRotateOnError || this.isProxyHealthy(sharedDoc, cleanKey))) {
          chosen = sharedDoc;
        }
      }

      // Nếu chưa chọn hoặc proxy dùng chung gặp lỗi và bật autoRotate -> lấy proxy khỏe khác trong pool
      if (!chosen) {
        const healthy = activeProxies.filter(p => this.isProxyHealthy(p, cleanKey));
        chosen = healthy.length > 0
          ? this.pickBestCandidate(healthy, cleanKey, false)
          : (activeProxies.find(p => p.id === String(this.settings.sharedProxyId)) || activeProxies[0]);
      }

      if (chosen) {
        const changed = this.workerAssignments.get(cleanKey) !== chosen.id;
        this.workerAssignments.set(cleanKey, chosen.id);
        if (changed) this.touchProxyUsed(chosen);
        return {
          managed: true,
          mode: 'shared',
          proxy: this.serializeProxyForWorker(chosen),
          isPinned: false
        };
      }

      return { managed: true, mode: 'shared', proxy: null, isPinned: false };
    }

    // 3. Chế độ TỰ PHÂN PHỐI (DISTRIBUTE)
    // Giữ nguyên proxy đã gán nếu vẫn khỏe (sticky assignment tránh ngắt kết nối liên tục)
    const currentId = this.workerAssignments.get(cleanKey);
    if (currentId) {
      const currentProxy = activeProxies.find(p => p.id === String(currentId));
      if (currentProxy && this.isProxyHealthy(currentProxy, cleanKey)) {
        return {
          managed: true,
          mode: 'distribute',
          proxy: this.serializeProxyForWorker(currentProxy),
          isPinned: false
        };
      }
    }

    // Tìm ứng viên khỏe mạnh mới
    let candidates = activeProxies.filter(p => this.isProxyHealthy(p, cleanKey));
    if (candidates.length === 0) {
      // Fallback: không còn proxy hoàn toàn khỏe -> chọn các proxy chưa bị dead
      candidates = activeProxies.filter(p => p.status !== 'dead' && !this.isProxyExcludedForWorker(cleanKey, p.id));
    }
    if (candidates.length === 0) {
      // Fallback cuối cùng: chọn proxy hết cooldown sớm nhất
      candidates = [...activeProxies].sort((a, b) => {
        const cA = a.cooldownUntil ? new Date(a.cooldownUntil).getTime() : 0;
        const cB = b.cooldownUntil ? new Date(b.cooldownUntil).getTime() : 0;
        return cA - cB;
      });
    }

    const picked = this.pickBestCandidate(candidates, cleanKey, true);
    if (picked) {
      this.workerAssignments.set(cleanKey, picked.id);
      this.touchProxyUsed(picked);
      return {
        managed: true,
        mode: 'distribute',
        proxy: this.serializeProxyForWorker(picked),
        isPinned: false
      };
    }

    this.workerAssignments.delete(cleanKey);
    return { managed: true, mode: 'distribute', proxy: null, isPinned: false };
  }

  /**
   * Gán cố định (pin) hoặc hủy gán cố định (unpin) proxy cho 1 Worker
   */
  async assignProxyToWorker(workerKey, proxyIdOrNull, meta = {}) {
    const cleanKey = String(workerKey || '').trim();
    if (!cleanKey) throw new Error('Thiếu workerKey để gán Proxy.');

    if (meta && (meta.name || meta.type)) {
      this.workerMeta.set(cleanKey, {
        name: meta.name || cleanKey,
        type: meta.type || 'unknown',
        updatedAt: Date.now()
      });
    }

    if (!this.settings.pinnedAssignments) {
      this.settings.pinnedAssignments = {};
    }

    if (!proxyIdOrNull || String(proxyIdOrNull).trim() === '' || String(proxyIdOrNull).toLowerCase() === 'auto') {
      delete this.settings.pinnedAssignments[cleanKey];
      this.workerAssignments.delete(cleanKey);
      await this.persistSettings();
      return this.getProxyForWorker(cleanKey, meta);
    }

    const targetProxy = this.findProxy(proxyIdOrNull);
    if (!targetProxy) {
      throw new Error('Không tìm thấy Proxy được chọn.');
    }

    this.settings.pinnedAssignments[cleanKey] = targetProxy.id;
    this.settings.managed = true;
    // Nếu đang ở chế độ off mà admin chủ động gán proxy cho worker -> nhắc hoặc tự chuyển sang distribute nếu cần
    if (this.settings.mode === 'off') {
      this.settings.mode = 'distribute';
    }

    // Xóa exclusion tạm thời nếu admin cố tình gán lại proxy này
    const exclMap = this.workerExcludedProxies.get(cleanKey);
    if (exclMap) exclMap.delete(targetProxy.id);

    this.workerAssignments.set(cleanKey, targetProxy.id);
    this.touchProxyUsed(targetProxy);
    await this.persistSettings();

    return {
      managed: true,
      mode: this.settings.mode,
      proxy: this.serializeProxyForWorker(targetProxy),
      isPinned: true
    };
  }

  /**
   * Ghi nhận sự cố từ Worker (IP Limit / Proxy Error / Manual Rotate) và tự động xoay sang Proxy khác
   */
  async reportWorkerProxyIssue(workerKey, { proxyId = null, reason = '', type = 'proxy_error', meta = {} } = {}) {
    const cleanKey = String(workerKey || '').trim();
    const currentAssignedId = String(proxyId || this.workerAssignments.get(cleanKey) || '');
    const cooldownMs = Math.max(1, this.settings.cooldownMinutes || 15) * 60 * 1000;

    if (this.settings.mode === 'off') {
      return {
        rotated: false,
        reason: 'Chế độ Proxy đang tắt (off)',
        previousProxyId: currentAssignedId || null,
        proxyConfig: { managed: Boolean(this.settings.managed), mode: 'off', proxy: null, isPinned: false }
      };
    }

    const targetProxy = currentAssignedId ? this.findProxy(currentAssignedId) : null;
    const prevTargetStatus = targetProxy ? (targetProxy.status || 'unknown') : 'unknown';

    if (targetProxy) {
      if (type === 'ip_limit') {
        targetProxy.status = 'limited';
        targetProxy.cooldownUntil = new Date(Date.now() + cooldownMs);
        targetProxy.lastError = reason || 'KingMC IP Limit';
        this.excludeProxyForWorker(cleanKey, targetProxy.id, cooldownMs);

        if (isMongoAvailable()) {
          await dbUpdateProxyById(targetProxy.id, {
            status: 'limited',
            cooldownUntil: targetProxy.cooldownUntil,
            lastError: targetProxy.lastError
          });
        }
      } else if (type === 'proxy_error') {
        targetProxy.failCount = (targetProxy.failCount || 0) + 1;
        targetProxy.lastError = reason || 'Lỗi kết nối Proxy';
        this.excludeProxyForWorker(cleanKey, targetProxy.id, Math.min(cooldownMs, 10 * 60 * 1000));

        if (targetProxy.failCount >= 3) {
          targetProxy.status = 'dead';
          targetProxy.cooldownUntil = new Date(Date.now() + cooldownMs);
        }

        if (isMongoAvailable()) {
          await dbUpdateProxyById(targetProxy.id, {
            failCount: targetProxy.failCount,
            status: targetProxy.status,
            cooldownUntil: targetProxy.cooldownUntil,
            lastError: targetProxy.lastError
          });
        }
      } else if (type === 'manual_rotate') {
        // Loại trừ ngắn (5 phút) trên worker này để chắc chắn chuyển sang proxy khác
        this.excludeProxyForWorker(cleanKey, targetProxy.id, 5 * 60 * 1000);
        // Nếu worker đang ghim đúng proxy cũ -> tháo ghim để xoay sang proxy mới
        if (this.settings.pinnedAssignments?.[cleanKey] === targetProxy.id) {
          delete this.settings.pinnedAssignments[cleanKey];
          await this.persistSettings();
        }
      }
    }

    // Nếu tắt autoRotateOnError và đây là lỗi tự động (không phải manual_rotate) -> giữ nguyên
    if (type !== 'manual_rotate' && !this.settings.autoRotateOnError) {
      if (type === 'proxy_error' && targetProxy) {
        await this.emitProxyAlert({
          event: 'ping_failed',
          proxy: targetProxy,
          error: reason || targetProxy.lastError || 'Worker không thể kết nối qua Proxy',
          source: `worker_${meta?.name || cleanKey}`,
          prevStatus: prevTargetStatus
        });
      }
      return {
        rotated: false,
        reason: 'Đã tắt chế độ Tự động xoay Proxy (autoRotateOnError=false)',
        previousProxyId: currentAssignedId || null,
        proxyConfig: this.getProxyForWorker(cleanKey, meta)
      };
    }

    // Nếu đang ở chế độ SHARED và proxy dùng chung vừa hỏng/IP limit -> tự chuyển sharedProxyId sang proxy khỏe khác
    if (this.settings.mode === 'shared' && targetProxy && this.settings.sharedProxyId === targetProxy.id) {
      const otherHealthy = this.proxies.filter(p => p.id !== targetProxy.id && this.isProxyHealthy(p, cleanKey));
      if (otherHealthy.length > 0) {
        const nextShared = this.pickBestCandidate(otherHealthy, cleanKey, false);
        if (nextShared) {
          this.settings.sharedProxyId = nextShared.id;
          await this.persistSettings();
          console.log(`[ProxyManager] 🔄 Chế độ SHARED tự động chuyển sang Proxy dự phòng: [${nextShared.maskedUrl}]`);
        }
      }
    }

    // Xóa gán hiện tại và cấp phát proxy mới
    this.workerAssignments.delete(cleanKey);
    const nextConfig = this.getProxyForWorker(cleanKey, meta);
    const nextId = nextConfig.proxy ? nextConfig.proxy.id : null;
    const rotated = Boolean(nextId && nextId !== currentAssignedId);

    if (type === 'proxy_error' && !rotated && targetProxy) {
      await this.emitProxyAlert({
        event: 'ping_failed',
        proxy: targetProxy,
        error: reason || targetProxy.lastError || 'Worker không thể kết nối qua Proxy',
        source: `worker_${meta?.name || cleanKey}`,
        prevStatus: prevTargetStatus
      });
    }

    return {
      rotated,
      previousProxyId: currentAssignedId || null,
      previousMaskedUrl: targetProxy ? targetProxy.maskedUrl : null,
      nextProxy: nextConfig.proxy,
      proxyConfig: nextConfig
    };
  }

  async rotateWorkerProxy(workerKey, reason = 'Xoay Proxy thủ công', meta = {}) {
    return await this.reportWorkerProxyIssue(workerKey, {
      reason,
      type: 'manual_rotate',
      meta
    });
  }

  /**
   * Phân phối lại toàn bộ các Worker đang hoạt động một cách cân bằng nhất
   */
  rebalanceAll(activeWorkers = []) {
    // Xóa toàn bộ gán tự động (giữ lại pinnedAssignments)
    this.workerAssignments.clear();

    const assignments = [];
    for (const w of activeWorkers) {
      const workerKey = typeof w === 'string' ? w : (w.workerKey || w.id);
      const meta = typeof w === 'object' ? { name: w.name, type: w.type } : {};
      if (!workerKey) continue;
      const cfg = this.getProxyForWorker(workerKey, meta);
      assignments.push({
        workerKey,
        name: meta.name || workerKey,
        type: meta.type || 'unknown',
        proxyConfig: cfg
      });
    }
    return assignments;
  }

  /**
   * Dọn dẹp assignment của worker đã bị xóa
   */
  removeWorkerAssignment(workerKey) {
    const cleanKey = String(workerKey || '').trim();
    this.workerAssignments.delete(cleanKey);
    this.workerMeta.delete(cleanKey);
    this.workerExcludedProxies.delete(cleanKey);
    if (this.settings.pinnedAssignments && this.settings.pinnedAssignments[cleanKey]) {
      delete this.settings.pinnedAssignments[cleanKey];
      this.persistSettings().catch(() => {});
    }
  }

  /**
   * Lấy thông tin proxy đang gán cho 1 Worker (bản an toàn cho UI & Discord)
   */
  getWorkerAssignmentInfo(workerKey, meta = {}) {
    const cleanKey = String(workerKey || '').trim();
    const cfg = this.getProxyForWorker(cleanKey, meta);
    if (!cfg.proxy) {
      return {
        mode: cfg.mode,
        managed: cfg.managed,
        isPinned: false,
        assignedProxy: null
      };
    }

    const doc = this.findProxy(cfg.proxy.id);
    return {
      mode: cfg.mode,
      managed: cfg.managed,
      isPinned: Boolean(cfg.isPinned),
      assignedProxy: doc
        ? {
            id: doc.id,
            label: doc.label,
            protocol: doc.protocol,
            host: doc.host,
            port: doc.port,
            maskedUrl: doc.maskedUrl,
            status: doc.status,
            latency: doc.latency
          }
        : {
            id: cfg.proxy.id,
            label: cfg.proxy.label || '',
            protocol: cfg.proxy.protocol,
            host: cfg.proxy.host,
            port: cfg.proxy.port,
            maskedUrl: cfg.proxy.maskedUrl,
            status: 'unknown',
            latency: -1
          }
    };
  }

  /**
   * Lấy toàn bộ danh sách Proxy an toàn kèm danh sách Worker đang sử dụng
   */
  getAllProxiesSafe() {
    const assignedMap = new Map();
    for (const [wKey, pId] of this.workerAssignments.entries()) {
      const meta = this.workerMeta.get(wKey) || {};
      if (!assignedMap.has(pId)) assignedMap.set(pId, []);
      assignedMap.get(pId).push({
        workerKey: wKey,
        name: meta.name || wKey,
        type: meta.type || 'unknown',
        isPinned: this.settings.pinnedAssignments?.[wKey] === pId
      });
    }

    return this.proxies.map(p => this.serializeProxySafe(p, assignedMap));
  }

  /**
   * Tóm tắt thống kê nhanh cho Overview & Sidebar
   */
  getSummary() {
    const active = this.proxies.filter(p => p.isActive);
    const online = active.filter(p => p.status === 'online').length;
    const dead = active.filter(p => p.status === 'dead').length;
    const limited = active.filter(p => p.status === 'limited').length;
    const unknown = active.filter(p => p.status === 'unknown').length;
    return {
      mode: this.settings.mode,
      managed: Boolean(this.settings.managed),
      autoRotateOnError: Boolean(this.settings.autoRotateOnError),
      sharedProxyId: this.settings.sharedProxyId || '',
      total: this.proxies.length,
      active: active.length,
      online,
      dead,
      limited,
      unknown,
      assignedWorkers: this.workerAssignments.size
    };
  }
}

const proxyManager = new ProxyManager();

module.exports = proxyManager;
module.exports.ProxyManager = ProxyManager;
