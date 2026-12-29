/**
 * dashboardHandler.js - Xử lý REST API và Phục vụ Web UI Dashboard cho Master Node
 */

const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const trackerHelper = require('../helpers/trackerHelper');
const {
  getDiscordGuildModel,
  isMongoAvailable,
  getAllRenderAccounts,
  saveRenderAccount,
  deleteRenderAccount,
  getSystemConfig,
  setSystemConfig
} = require('../helpers/mongoHelper');
const renderManager = require('../helpers/renderManager');
const wispbyteManager = require('../helpers/wispbyteManager');
const masterElection = require('../helpers/masterElection');
const configHelper = require('../helpers/configHelper');
const proxyManager = require('../helpers/proxyManager');
const analyticsHelper = require('../helpers/analyticsHelper');
const banHelper = require('../helpers/banHelper');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// Đọc body json từ request
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        const json = JSON.parse(body);
        resolve(json);
      } catch (e) {
        reject(new Error('Dữ liệu JSON không hợp lệ'));
      }
    });
    req.on('error', reject);
  });
}

// Trả về JSON response
function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-worker-secret'
  });
  res.end(JSON.stringify(data));
  return true;
}

// Kiểm tra quyền xác thực qua WORKER_SECRET
function isAuthorized(req) {
  const masterSecret = process.env.WORKER_SECRET || '';
  if (!masterSecret) return true; // Nếu chưa đặt secret thì mở truy cập

  const secretHeader = req.headers['x-worker-secret'] || '';
  const authHeader = req.headers['authorization'] || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';

  return secretHeader === masterSecret || bearerToken === masterSecret;
}

/**
 * Đồng bộ danh sách Guilds từ Discord Client vào MongoDB
 */
async function syncDiscordGuilds(discordClient) {
  if (!discordClient || !discordClient.guilds) return [];

  const guilds = Array.from(discordClient.guilds.cache.values()).map(g => ({
    guildId: g.id,
    name: g.name,
    iconUrl: g.iconURL({ extension: 'png', size: 128 }) || null,
    memberCount: g.memberCount || 0,
    ownerId: g.ownerId || '',
    joinedAt: g.joinedAt || new Date(),
    isActive: true
  }));

  if (isMongoAvailable() && guilds.length > 0) {
    try {
      const GuildModel = getDiscordGuildModel();
      const bulkOps = guilds.map(g => ({
        updateOne: {
          filter: { guildId: g.guildId },
          update: { $set: { ...g, isActive: true } },
          upsert: true
        }
      }));
      await GuildModel.bulkWrite(bulkOps, { ordered: false });
      console.log(`[DashboardHandler] ✅ Đã đồng bộ nhanh ${guilds.length} Guilds vào MongoDB Atlas (bulkWrite).`);
    } catch (e) {
      console.warn('[DashboardHandler] Lỗi đồng bộ Guilds vào MongoDB:', e.message);
    }
  }

  return guilds;
}

/**
 * Xử lý chính các yêu cầu Dashboard API và Static Web UI
 */
async function handleDashboardRequest(req, res, context) {
  const { queueDispatcher, discordClient, runCheckCycle } = context;
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  // Xử lý CORS Preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-worker-secret'
    });
    res.end();
    return true;
  }

  // ==========================================
  // 1. AUTH API ROUTES
  // ==========================================
  if (pathname === '/api/auth/login' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const masterSecret = process.env.WORKER_SECRET || '';
      const providedSecret = (body.secret || '').trim();

      if (!masterSecret) {
        return sendJson(res, 200, {
          success: true,
          message: 'Hệ thống chưa đặt WORKER_SECRET. Đăng nhập mở.',
          token: 'no-secret-configured'
        });
      }

      if (providedSecret === masterSecret) {
        return sendJson(res, 200, {
          success: true,
          message: 'Đăng nhập thành công',
          token: masterSecret
        });
      } else {
        return sendJson(res, 401, {
          success: false,
          error: 'Mật khẩu bảo mật (WORKER_SECRET) không chính xác.'
        });
      }
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/auth/check' && method === 'GET') {
    const authorized = isAuthorized(req);
    return sendJson(res, authorized ? 200 : 401, {
      success: authorized,
      authenticated: authorized
    });
  }

  // ==========================================
  // KIỂM TRA BẢO MẬT CHO TẤT CẢ CÁC API KHÁC
  // ==========================================
  if (pathname.startsWith('/api/')) {
    if (!isAuthorized(req)) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized: Bạn cần đăng nhập bằng WORKER_SECRET để thực hiện thao tác này.'
      });
    }

    // ==========================================
    // 2. OVERVIEW API ROUTE
    // ==========================================
    if (pathname === '/api/overview' && method === 'GET') {
      try {
        const workers = await queueDispatcher.getAllWorkersStatus();
        const activeWorkers = workers.filter(w => w.isActive !== false);
        const pausedWorkers = workers.filter(w => w.isActive === false || w.paused);
        const onlineWorkers = activeWorkers.filter(w => w.online);
        const busyWorkers = activeWorkers.filter(w => w.busy);
        const processOnlineCount = workers.filter(w => w.processOnline).length;

        const players = await trackerHelper.getAllPlayersDetailed();
        const activePlayers = players.filter(p => p.isTracking);
        const totalBalance = activePlayers.reduce((acc, cur) => acc + (cur.currentBalance || 0), 0);

        let guildsCount = 0;
        if (discordClient && discordClient.guilds) {
          guildsCount = discordClient.guilds.cache.size;
        } else if (isMongoAvailable()) {
          const GuildModel = getDiscordGuildModel();
          guildsCount = await GuildModel.countDocuments({ isActive: true });
        }

        return sendJson(res, 200, {
          success: true,
          data: {
            serverTime: new Date().toISOString(),
            uptimeSeconds: Math.floor(process.uptime()),
            botRole: process.env.BOT_ROLE || 'master',
            mongoConnected: isMongoAvailable(),
            queue: {
              length: queueDispatcher.queue.length,
              busyWorkersCount: queueDispatcher.busyWorkers.size,
              isProcessing: queueDispatcher.isProcessingQueue
            },
            workers: {
              total: workers.length,
              active: activeWorkers.length,
              paused: pausedWorkers.length,
              processOnline: processOnlineCount,
              online: onlineWorkers.length,
              busy: busyWorkers.length,
              offline: activeWorkers.length - onlineWorkers.length
            },
            trackers: {
              enabled: configHelper.isTrackerEnabled(),
              total: players.length,
              active: activePlayers.length,
              totalBalance,
              totalBalanceFormatted: `$${totalBalance.toLocaleString()}`
            },
            guilds: {
              total: guildsCount
            },
            bans: {
              total: banHelper.getBannedCount()
            },
            proxies: proxyManager.getSummary(),
            master: await masterElection.getStatus(),
            analytics: await analyticsHelper.getOverview('all', 7).then(a => ({
              totalUses: a.totals?.totalUses || 0,
              uniqueUsers: a.totals?.uniqueUsers || 0,
              topCommand: a.topCommand?.command || '',
              topCommandUses: a.topCommand?.totalUses || 0
            })).catch(() => ({ totalUses: 0, uniqueUsers: 0, topCommand: '', topCommandUses: 0 }))
          }
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // ==========================================
    // 3. WORKERS API ROUTES
    // ==========================================
    if (pathname === '/api/workers' && method === 'GET') {
      try {
        const workers = await queueDispatcher.getAllWorkersStatus();
        return sendJson(res, 200, { success: true, data: workers });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/workers' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const newWorker = await queueDispatcher.addWorker(body);
        return sendJson(res, 201, {
          success: true,
          message: 'Đã thêm Worker thành công',
          data: newWorker
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // Các route /api/workers/:id/...
    const workerSubMatch = pathname.match(/^\/api\/workers\/([^/]+)(?:\/([^/]+))?$/);
    if (workerSubMatch) {
      const workerId = decodeURIComponent(workerSubMatch[1]);
      const action = workerSubMatch[2];

      // DELETE /api/workers/:id
      if (!action && method === 'DELETE') {
        try {
          const removed = await queueDispatcher.removeWorker(workerId);
          return sendJson(res, 200, {
            success: true,
            message: 'Đã xóa Worker thành công',
            data: removed
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // PUT / POST /api/workers/:id/toggle (hoặc /power)
      if ((action === 'toggle' || action === 'power') && (method === 'PUT' || method === 'POST')) {
        try {
          const body = await parseJsonBody(req).catch(() => ({}));
          const updated = typeof body.enabled === 'boolean'
            ? await queueDispatcher.setWorkerActive(workerId, body.enabled, 'Điều khiển Bật/Tắt Bot từ Dashboard')
            : await queueDispatcher.toggleWorkerActive(workerId);
          return sendJson(res, 200, {
            success: true,
            message: updated.isActive
              ? `Đã BẬT lại kết nối Bot vào server cho "${updated.name || workerId}".`
              : `Đã TẮT kết nối Bot khỏi server cho "${updated.name || workerId}" (Worker vẫn đang chạy).`,
            data: updated
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // POST /api/workers/:id/ping
      if (action === 'ping' && method === 'POST') {
        try {
          const pingRes = await queueDispatcher.pingWorker(workerId);
          return sendJson(res, 200, { success: true, data: pingRes });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // POST /api/workers/:id/restart
      if (action === 'restart' && method === 'POST') {
        try {
          const body = await parseJsonBody(req);
          const changeName = Boolean(body && body.changeName);
          const restartRes = await queueDispatcher.restartWorkerById(workerId, { changeName });
          return sendJson(res, 200, {
            success: true,
            message: changeName
              ? 'Đã gửi lệnh đổi tên + mật khẩu mới và restart tới Worker'
              : 'Đã gửi lệnh restart (giữ nguyên tên) tới Worker',
            data: restartRes
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }
    }

    // POST /api/workers-power-all (Bật hoặc Tắt kết nối Bot hàng loạt cho tất cả Workers)
    if (pathname === '/api/workers-power-all' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          return sendJson(res, 400, { success: false, error: 'Thiếu tham số enabled (true/false).' });
        }
        const resData = await queueDispatcher.setAllWorkersActive(
          body.enabled,
          body.enabled ? 'Dashboard bật tất cả Worker Bot' : 'Dashboard tắt tất cả Worker Bot'
        );
        return sendJson(res, 200, {
          success: true,
          enabled: resData.enabled,
          message: resData.enabled
            ? `Đã gửi lệnh BẬT lại Bot vào server cho ${resData.successCount}/${resData.total} Worker.`
            : `Đã gửi lệnh TẮT Bot khỏi server cho ${resData.successCount}/${resData.total} Worker (tiến trình Worker vẫn chạy).`,
          data: resData
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/workers-restart-all
    if (pathname === '/api/workers-restart-all' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const changeName = Boolean(body && body.changeName);
        const results = await queueDispatcher.restartAllWorkers({ changeName });
        return sendJson(res, 200, { success: true, changeName, data: results });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // ==========================================
    // 4. TRACKERS API ROUTES
    // ==========================================
    if (pathname === '/api/trackers' && method === 'GET') {
      try {
        const players = await trackerHelper.getAllPlayersDetailed();
        return sendJson(res, 200, { success: true, data: players });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/trackers' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const { playerName, initialBalance } = body;
        if (!playerName || !playerName.trim()) {
          return sendJson(res, 400, { success: false, error: 'Vui lòng cung cấp tên người chơi Minecraft.' });
        }
        const updated = await trackerHelper.setTracking(playerName.trim(), true, initialBalance);
        return sendJson(res, 201, {
          success: true,
          message: `Đã kích hoạt theo dõi số dư cho ${playerName.trim()}`,
          data: updated
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // POST /api/trackers/check-now
    if (pathname === '/api/trackers/check-now' && method === 'POST') {
      try {
        if (!configHelper.isTrackerEnabled()) {
          return sendJson(res, 400, { success: false, error: 'Tính năng theo dõi số dư hiện đang TẮT. Vui lòng bật lại trước khi quét.' });
        }
        if (typeof runCheckCycle === 'function') {
          // Kích hoạt bất đồng bộ
          runCheckCycle().catch(e => console.error('[Dashboard] Lỗi chạy check cycle thủ công:', e.message));
          return sendJson(res, 200, {
            success: true,
            message: 'Đã bắt đầu chu kỳ quét số dư người chơi trong nền.'
          });
        } else {
          return sendJson(res, 400, { success: false, error: 'Tiến trình kiểm tra chưa sẵn sàng' });
        }
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // Các route /api/trackers/:key/...
    const trackerSubMatch = pathname.match(/^\/api\/trackers\/([^/]+)(?:\/([^/]+))?$/);
    if (trackerSubMatch) {
      const playerKey = decodeURIComponent(trackerSubMatch[1]);
      const action = trackerSubMatch[2];

      // DELETE /api/trackers/:key
      if (!action && method === 'DELETE') {
        try {
          const removed = await trackerHelper.removePlayer(playerKey);
          return sendJson(res, 200, {
            success: true,
            message: `Đã xóa người chơi "${playerKey}" khỏi danh sách theo dõi.`,
            data: removed
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // PUT /api/trackers/:key/toggle
      if (action === 'toggle' && (method === 'PUT' || method === 'POST')) {
        try {
          const updated = await trackerHelper.togglePlayerTracking(playerKey);
          return sendJson(res, 200, {
            success: true,
            message: 'Đã chuyển đổi trạng thái theo dõi người chơi',
            data: updated
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // GET /api/trackers/:key/history
      if (action === 'history' && method === 'GET') {
        try {
          const historyData = await trackerHelper.getPlayerHistory(playerKey);
          if (!historyData) {
            return sendJson(res, 404, { success: false, error: 'Không tìm thấy dữ liệu người chơi này' });
          }
          return sendJson(res, 200, { success: true, data: historyData });
        } catch (err) {
          return sendJson(res, 500, { success: false, error: err.message });
        }
      }
    }

    // ==========================================
    // 5. GUILDS API ROUTES
    // ==========================================
    if (pathname === '/api/guilds' && method === 'GET') {
      try {
        let guilds = [];
        if (discordClient && discordClient.guilds) {
          guilds = await syncDiscordGuilds(discordClient);
        } else if (isMongoAvailable()) {
          const GuildModel = getDiscordGuildModel();
          guilds = await GuildModel.find({ isActive: true }).sort({ memberCount: -1 }).lean();
        }
        return sendJson(res, 200, { success: true, data: guilds });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // GET /api/guilds/config
    if (pathname === '/api/guilds/config' && method === 'GET') {
      try {
        const config = configHelper.getGuildRestrictionConfig();
        return sendJson(res, 200, { success: true, data: config });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/guilds/config (hoặc PUT)
    if (pathname === '/api/guilds/config' && (method === 'POST' || method === 'PUT')) {
      try {
        const body = await parseJsonBody(req);
        const updated = configHelper.updateGuildRestrictionConfig({
          restrictionMode: body.restrictionMode,
          mainGuildId: body.mainGuildId,
          whitelistGuildIds: body.whitelistGuildIds,
          blacklistGuildIds: body.blacklistGuildIds,
          allowedGuildId: body.allowedGuildId,
          channelRestrictionEnabled: body.channelRestrictionEnabled,
          allowedChannelId: body.allowedChannelId,
          roleRestrictionEnabled: body.roleRestrictionEnabled,
          allowedRoleIds: body.allowedRoleIds,
          discordInviteUrl: body.discordInviteUrl,
          serverRestrictionName: body.serverRestrictionName
        });
        return sendJson(res, 200, {
          success: true,
          message: 'Đã cập nhật cấu hình máy chủ Discord (Kênh, Role, Whitelist, Blacklist, Membership) thành công!',
          data: updated
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // GET /api/guilds/main/resources - Lấy danh sách kênh & role của Server chính
    if (pathname === '/api/guilds/main/resources' && method === 'GET') {
      try {
        const guildId = parsedUrl.searchParams.get('guildId') || null;
        const resources = await configHelper.getMainGuildResources(discordClient, guildId);
        return sendJson(res, 200, { success: true, data: resources });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/guilds/channel-permissions/sync - Tự động khóa quyền kênh chỉ cho Role hợp lệ + Bot xem & chat
    if (pathname === '/api/guilds/channel-permissions/sync' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const result = await configHelper.syncMainChannelPermissions(discordClient, {
          guildId: body.guildId,
          channelId: body.channelId,
          roleIds: body.roleIds
        });
        return sendJson(res, 200, {
          success: true,
          message: `Đã khóa kênh #${result.channelName} chỉ cho ${result.appliedRoles.length} Role hợp lệ và Bot xem tin nhắn & chat.`,
          data: result
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // POST /api/guilds/channel-permissions/unlock - Mở khóa quyền @everyone của kênh về mặc định server
    if (pathname === '/api/guilds/channel-permissions/unlock' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const result = await configHelper.unlockMainChannelPermissions(discordClient, {
          guildId: body.guildId,
          channelId: body.channelId
        });
        return sendJson(res, 200, {
          success: true,
          message: `Đã mở khóa quyền @everyone cho kênh #${result.channelName} về mặc định server.`,
          data: result
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // ==========================================
    // 6. RENDER ROTATION API ROUTES
    // ==========================================
    // GET /api/render/accounts
    if (pathname === '/api/render/accounts' && method === 'GET') {
      try {
        const accounts = await getAllRenderAccounts();
        const safeAccounts = accounts.map(a => ({
          ...a,
          apiKeyMasked: a.apiKey ? `${a.apiKey.substring(0, 8)}...${a.apiKey.substring(a.apiKey.length - 4)}` : '',
          hasApiKey: !!a.apiKey
        }));
        return sendJson(res, 200, { success: true, data: safeAccounts });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/render/accounts (Thêm hoặc Sửa)
    if (pathname === '/api/render/accounts' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const accountId = (body.accountId || body.id || '').trim();
        if (!accountId) {
          return sendJson(res, 400, { success: false, error: 'Vui lòng nhập Account ID (ví dụ: render_acc_01).' });
        }

        let apiKey = (body.apiKey || '').trim();
        // Nếu không gửi apiKey mới (chỉnh sửa giữ nguyên key cũ), lấy key cũ trong DB
        if (!apiKey) {
          const list = await getAllRenderAccounts();
          const existing = list.find(a => a.accountId === accountId);
          if (existing && existing.apiKey) {
            apiKey = existing.apiKey;
          } else {
            return sendJson(res, 400, { success: false, error: 'Vui lòng cung cấp API Key của Render.' });
          }
        }

        let ownerId = (body.ownerId || '').trim();
        if (!ownerId && apiKey) {
          try {
            const owners = await renderManager.callRenderApi('/owners', apiKey, { method: 'GET' });
            if (Array.isArray(owners) && owners.length > 0) {
              ownerId = owners[0].owner?.id || owners[0].id || '';
            }
          } catch (e) {
            console.warn('[Dashboard] Không thể tự fetch ownerId:', e.message);
          }
        }

        const allowedRegions = Array.isArray(body.allowedRegions) && body.allowedRegions.length > 0
          ? body.allowedRegions
          : ['singapore', 'oregon', 'ohio', 'frankfurt', 'virginia'];

        const payload = {
          accountId,
          name: (body.name || '').trim() || accountId,
          apiKey,
          ownerId,
          repo: (body.repo || '').trim() || process.env.GITHUB_REPO || 'https://github.com/luuhuubinh/botCheckStatsKingMC',
          branch: (body.branch || 'main').trim(),
          allowedRegions,
          maxServices: parseInt(body.maxServices) || 1,
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : true
        };

        const saved = await saveRenderAccount(payload);
        return sendJson(res, 200, {
          success: true,
          message: `Đã lưu tài khoản [${accountId}] thành công!`,
          data: {
            ...saved,
            apiKeyMasked: `${apiKey.substring(0, 8)}...${apiKey.substring(apiKey.length - 4)}`
          }
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // DELETE /api/render/accounts/:id
    const renderSubMatch = pathname.match(/^\/api\/render\/accounts\/([^/]+)$/);
    if (renderSubMatch && method === 'DELETE') {
      try {
        const targetId = decodeURIComponent(renderSubMatch[1]);
        const ok = await deleteRenderAccount(targetId);
        return sendJson(res, 200, {
          success: ok,
          message: ok ? `Đã xóa tài khoản [${targetId}] khỏi MongoDB.` : `Không tìm thấy tài khoản [${targetId}].`
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // POST /api/render/test-connection
    if (pathname === '/api/render/test-connection' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        let apiKey = (body.apiKey || '').trim();
        if (!apiKey && body.accountId) {
          const list = await getAllRenderAccounts();
          const acc = list.find(a => a.accountId === body.accountId);
          if (acc) apiKey = acc.apiKey;
        }

        if (!apiKey) {
          return sendJson(res, 400, { success: false, error: 'Vui lòng cung cấp API Key để kiểm tra.' });
        }

        const owners = await renderManager.callRenderApi('/owners', apiKey, { method: 'GET' });
        return sendJson(res, 200, {
          success: true,
          message: 'Kết nối Render API THÀNH CÔNG!',
          data: { owners }
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: `Kết nối thất bại: ${err.message}` });
      }
    }

    // GET /api/render/settings
    if (pathname === '/api/render/settings' && method === 'GET') {
      try {
        const gasKeepaliveUrl = await getSystemConfig('gas_keepalive_url', '');
        const autoRotateEnabled = await getSystemConfig('auto_rotate_enabled', true);
        const masterUrl = await getSystemConfig('master_url', process.env.RENDER_EXTERNAL_URL || process.env.MASTER_URL || '');
        return sendJson(res, 200, {
          success: true,
          data: {
            gasKeepaliveUrl,
            autoRotateEnabled,
            masterUrl
          }
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/render/settings
    if (pathname === '/api/render/settings' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        let shouldSyncMaster = false;

        if (body.gasKeepaliveUrl !== undefined) {
          await setSystemConfig('gas_keepalive_url', String(body.gasKeepaliveUrl || '').trim(), 'Webhook Google Apps Script');
          shouldSyncMaster = true;
        }
        if (body.autoRotateEnabled !== undefined) {
          await setSystemConfig('auto_rotate_enabled', Boolean(body.autoRotateEnabled), 'Trạng thái Auto Rotate');
        }
        if (body.masterUrl !== undefined) {
          await setSystemConfig('master_url', String(body.masterUrl || '').trim(), 'Master Node Public URL');
          shouldSyncMaster = true;
        }

        // Tự động đồng bộ Master URL tới Google Apps Script Keep-Alive
        if (shouldSyncMaster) {
          const masterUrl = (await getSystemConfig('master_url', null)) || process.env.RENDER_EXTERNAL_URL || process.env.MASTER_URL || '';
          if (masterUrl && masterUrl.startsWith('http')) {
            renderManager.notifyGoogleAppsScript('add', masterUrl, { isMaster: true }).catch(() => {});
          }
        }

        return sendJson(res, 200, {
          success: true,
          message: 'Đã lưu cấu hình xoay Worker và đồng bộ keep-alive thành công!'
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // POST /api/render/rotate-now (Kích hoạt xoay thủ công từ Web UI)
    if (pathname === '/api/render/rotate-now' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const reason = body.reason || 'Kích hoạt kiểm thử thủ công từ Master Web UI';
        const rotateAll = body.rotateAll ?? (!body.accountId && !body.workerUrl);
        const accountId = body.accountId || null;

        renderManager.rotateWorker({
          workerUrl: body.workerUrl || '',
          reason,
          rotateAll,
          accountId,
          username: body.username || 'WebUITest',
          queueDispatcher,
          discordClient,
          adminId: process.env.ADMIN_ID || ''
        }).then(result => {
          console.log('[Dashboard] Kết quả xoay thủ công:', result);
        }).catch(e => {
          console.error('[Dashboard] Lỗi xoay thủ công:', e.message);
        });

        const msg = rotateAll 
          ? 'Đã kích hoạt tiến trình xoay TẤT CẢ Worker trong nền! Hệ thống đang làm mới toàn bộ các tài khoản.'
          : 'Đã kích hoạt tiến trình xoay Worker trong nền! Hệ thống đang tạo service mới và cập nhật dải IP.';

        return sendJson(res, 200, {
          success: true,
          message: msg
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // GET /api/master/status (Trạng thái bầu chọn Master & High Availability)
    if (pathname === '/api/master/status' && method === 'GET') {
      try {
        const status = await masterElection.getStatus();
        return sendJson(res, 200, { success: true, data: status });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/master/switch (Chuyển đổi Leader sang Standby Node)
    if (pathname === '/api/master/switch' && method === 'POST') {
      try {
        const result = await masterElection.stepDown('Yêu cầu chuyển đổi từ Web UI Dashboard');
        return sendJson(res, result.success ? 200 : 400, result);
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // ==========================================
    // 7. WISPBYTE MULTI-ACCOUNT API ROUTES
    // ==========================================
    if (pathname === '/api/wispbyte/accounts' && method === 'GET') {
      try {
        const accounts = await wispbyteManager.getAllWispbyteAccounts();
        const safeAccounts = accounts.map(a => ({
          ...a,
          cookieMasked: a.cookie ? `${a.cookie.substring(0, 12)}...` : '',
          hasCookie: !!a.cookie
        }));
        return sendJson(res, 200, { success: true, data: safeAccounts });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/wispbyte/accounts' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const accountId = (body.accountId || body.id || '').trim();
        if (!accountId) {
          return sendJson(res, 400, { success: false, error: 'Vui lòng nhập Account ID (VD: wisp_acc_01).' });
        }
        const saved = await wispbyteManager.saveWispbyteAccount({
          accountId,
          name: (body.name || accountId).trim(),
          cookie: (body.cookie || '').trim(),
          panelUrl: (body.panelUrl || 'https://wispbyte.com/client').trim(),
          serverId: (body.serverId || '').trim(),
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : true
        });
        return sendJson(res, 200, {
          success: true,
          message: `Đã lưu tài khoản Wispbyte [${accountId}] thành công!`,
          data: saved
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    const wispSubMatch = pathname.match(/^\/api\/wispbyte\/accounts\/([^/]+)$/);
    if (wispSubMatch && method === 'DELETE') {
      try {
        const targetId = decodeURIComponent(wispSubMatch[1]);
        const ok = await wispbyteManager.deleteWispbyteAccount(targetId);
        return sendJson(res, 200, {
          success: ok,
          message: ok ? `Đã xóa tài khoản Wispbyte [${targetId}].` : `Không tìm thấy tài khoản [${targetId}].`
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/wispbyte/check-now' && method === 'POST') {
      try {
        wispbyteManager.checkAllWispbyteAccounts({
          discordClient,
          adminId: process.env.ADMIN_ID || '',
          manual: true
        }).catch(e => console.error('[Dashboard] Lỗi check Wispbyte thủ công:', e.message));

        return sendJson(res, 200, {
          success: true,
          message: 'Đã bắt đầu truy cập Client Panel cho toàn bộ các tài khoản Wispbyte trong nền.'
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // ==========================================
    // 8. PROXY MANAGEMENT API ROUTES
    // ==========================================
    // GET /api/proxies
    if (pathname === '/api/proxies' && method === 'GET') {
      try {
        const workers = await queueDispatcher.getAllWorkersStatus();
        const proxies = proxyManager.getAllProxiesSafe();
        const settings = proxyManager.getSettings();
        const summary = proxyManager.getSummary();
        return sendJson(res, 200, {
          success: true,
          data: {
            settings,
            summary,
            proxies,
            workers: workers.map(w => ({
              id: w.id,
              workerKey: w.workerKey || w.id,
              name: w.name,
              type: w.type,
              username: w.username,
              online: w.online,
              busy: w.busy,
              isActive: w.isActive,
              proxy: w.proxy || null,
              proxyAssignment: w.proxyAssignment || null
            }))
          }
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/proxies (Thêm 1 hoặc nhiều Proxy - hỗ trợ bulk text)
    if (pathname === '/api/proxies' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const result = await proxyManager.addProxies({
          rawText: body.rawText || body.proxy || '',
          proxies: body.proxies || [],
          defaultProtocol: body.defaultProtocol || 'socks5',
          label: body.label || ''
        });

        let syncResult = null;
        if (proxyManager.getSettings().mode !== 'off') {
          syncResult = await queueDispatcher.syncAllWorkersProxy('Thêm Proxy mới từ Dashboard');
        }

        return sendJson(res, 201, {
          success: true,
          message: `Đã thêm ${result.addedCount} mới, cập nhật ${result.updatedCount} Proxy${result.invalidCount > 0 ? ` (${result.invalidCount} dòng lỗi định dạng)` : ''}.`,
          data: { ...result, syncResult }
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // PUT / POST /api/proxies/settings (Đổi chế độ off/shared/distribute, sharedProxyId, autoRotateOnError...)
    if (pathname === '/api/proxies/settings' && (method === 'PUT' || method === 'POST')) {
      try {
        const body = await parseJsonBody(req);
        const updatedSettings = await proxyManager.updateSettings(body);
        const syncResult = updatedSettings.mode === 'distribute'
          ? await queueDispatcher.rebalanceAllWorkersProxy('Cập nhật chế độ Distribute từ Dashboard')
          : await queueDispatcher.syncAllWorkersProxy(`Cập nhật chế độ ${updatedSettings.mode} từ Dashboard`);

        return sendJson(res, 200, {
          success: true,
          message: `Đã lưu cấu hình Proxy (${updatedSettings.mode.toUpperCase()}) và đồng bộ tới ${syncResult.syncedCount}/${syncResult.total} Worker!`,
          data: { settings: updatedSettings, syncResult }
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // POST /api/proxies/rebalance (Phân phối lại đều toàn bộ Proxy cho tất cả Workers)
    if (pathname === '/api/proxies/rebalance' && method === 'POST') {
      try {
        const syncResult = await queueDispatcher.rebalanceAllWorkersProxy('Phân phối lại từ Dashboard');
        return sendJson(res, 200, {
          success: true,
          message: `Đã phân phối lại và đồng bộ Proxy cho ${syncResult.syncedCount}/${syncResult.total} Worker!`,
          data: syncResult
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/proxies/test-all (Test toàn bộ Proxy đang hoạt động tới KingMC)
    if (pathname === '/api/proxies/test-all' && method === 'POST') {
      try {
        const result = await proxyManager.testAllProxies();
        return sendJson(res, 200, {
          success: true,
          message: `Hoàn tất kiểm tra ${result.total} Proxy: ${result.onlineCount} Online, ${result.deadCount} Lỗi.`,
          data: result
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // POST /api/proxies/assign (Ghim cố định hoặc gỡ ghim Proxy cho 1 Worker)
    if (pathname === '/api/proxies/assign' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const workerKey = String(body.workerKey || body.workerId || '').trim();
        if (!workerKey) {
          return sendJson(res, 400, { success: false, error: 'Vui lòng chọn Worker cần gán Proxy.' });
        }
        const target = await queueDispatcher.resolveWorkerTarget(workerKey);
        const resolvedKey = target ? target.workerKey : workerKey;
        const proxyConfig = await proxyManager.assignProxyToWorker(
          resolvedKey,
          body.proxyId || null,
          { name: target?.name || resolvedKey, type: target?.type || 'unknown' }
        );
        const pushRes = await queueDispatcher.pushProxyToWorker(resolvedKey, proxyConfig, 'Admin gán Proxy từ Dashboard');
        return sendJson(res, 200, {
          success: true,
          message: body.proxyId
            ? `Đã gán cố định Proxy cho ${target?.name || resolvedKey}!`
            : `Đã chuyển ${target?.name || resolvedKey} về chế độ phân phối tự động!`,
          data: { proxyConfig, pushRes }
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // POST /api/proxies/rotate-worker (Xoay sang Proxy dự phòng khác cho 1 Worker)
    if (pathname === '/api/proxies/rotate-worker' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const workerKey = String(body.workerKey || body.workerId || '').trim();
        if (!workerKey) {
          return sendJson(res, 400, { success: false, error: 'Thiếu workerKey để xoay Proxy.' });
        }
        const target = await queueDispatcher.resolveWorkerTarget(workerKey);
        const resolvedKey = target ? target.workerKey : workerKey;
        const rotRes = await proxyManager.rotateWorkerProxy(resolvedKey, 'Xoay Proxy thủ công từ Dashboard', {
          name: target?.name || resolvedKey,
          type: target?.type || 'unknown'
        });
        const pushRes = await queueDispatcher.pushProxyToWorker(resolvedKey, rotRes.proxyConfig, 'Xoay Proxy từ Dashboard');
        if (rotRes.rotated && proxyManager.getSettings().mode === 'shared') {
          queueDispatcher.syncAllWorkersProxy('Xoay Shared Proxy từ Dashboard').catch(() => {});
        }
        return sendJson(res, 200, {
          success: true,
          message: rotRes.rotated
            ? `Đã xoay Proxy cho ${target?.name || resolvedKey} ➔ ${rotRes.nextProxy?.maskedUrl || 'N/A'}`
            : `Không tìm thấy Proxy dự phòng khác khả dụng để xoay cho ${target?.name || resolvedKey}.`,
          data: { ...rotRes, pushRes }
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // Các route /api/proxies/:id/...
    const proxySubMatch = pathname.match(/^\/api\/proxies\/([^/]+)(?:\/([^/]+))?$/);
    if (proxySubMatch) {
      const proxyId = decodeURIComponent(proxySubMatch[1]);
      const action = proxySubMatch[2];

      // DELETE /api/proxies/:id
      if (!action && method === 'DELETE') {
        try {
          const removed = await proxyManager.removeProxy(proxyId);
          const syncResult = await queueDispatcher.syncAllWorkersProxy('Xóa Proxy từ Dashboard');
          return sendJson(res, 200, {
            success: true,
            message: `Đã xóa Proxy ${removed.maskedUrl}.`,
            data: { removed, syncResult }
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // PUT / POST /api/proxies/:id/toggle
      if (action === 'toggle' && (method === 'PUT' || method === 'POST')) {
        try {
          const updated = await proxyManager.toggleProxyActive(proxyId);
          const syncResult = await queueDispatcher.syncAllWorkersProxy('Bật/Tắt Proxy từ Dashboard');
          return sendJson(res, 200, {
            success: true,
            message: `Đã ${updated.isActive ? 'kích hoạt' : 'tạm dừng'} Proxy ${updated.maskedUrl}.`,
            data: { proxy: updated, syncResult }
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // POST /api/proxies/:id/test
      if (action === 'test' && method === 'POST') {
        try {
          const result = await proxyManager.testProxy(proxyId);
          return sendJson(res, 200, {
            success: true,
            message: result.success
              ? `Proxy hoạt động tốt (${result.latency} ms)`
              : `Proxy lỗi: ${result.error}`,
            data: result
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }

      // POST /api/proxies/:id/reset-status
      if (action === 'reset-status' && method === 'POST') {
        try {
          const updated = await proxyManager.resetProxyStatus(proxyId);
          return sendJson(res, 200, {
            success: true,
            message: `Đã đặt lại trạng thái & xóa cooldown cho ${updated.maskedUrl}.`,
            data: updated
          });
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }
    }

    // ==========================================
    // 5.5 ANALYTICS / USAGE STATS API ROUTES
    // ==========================================
    if (pathname === '/api/analytics/overview' && method === 'GET') {
      try {
        const range = parsedUrl.searchParams.get('range') || 'all';
        const days = parseInt(parsedUrl.searchParams.get('days') || '14', 10) || 14;
        const data = await analyticsHelper.getOverview(range, days);
        return sendJson(res, 200, { success: true, data });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/analytics/commands' && method === 'GET') {
      try {
        const range = parsedUrl.searchParams.get('range') || 'all';
        const limit = parseInt(parsedUrl.searchParams.get('limit') || '50', 10) || 50;
        const data = await analyticsHelper.getTopCommands({ range, limit });
        return sendJson(res, 200, { success: true, data });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/analytics/users' && method === 'GET') {
      try {
        const range = parsedUrl.searchParams.get('range') || 'all';
        const page = parseInt(parsedUrl.searchParams.get('page') || '1', 10) || 1;
        const limit = parseInt(parsedUrl.searchParams.get('limit') || '20', 10) || 20;
        const search = parsedUrl.searchParams.get('search') || '';
        const data = await analyticsHelper.getTopUsers({ range, page, limit, search });
        return sendJson(res, 200, { success: true, data });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/analytics/logs' && method === 'GET') {
      try {
        const range = parsedUrl.searchParams.get('range') || 'all';
        const page = parseInt(parsedUrl.searchParams.get('page') || '1', 10) || 1;
        const limit = parseInt(parsedUrl.searchParams.get('limit') || '30', 10) || 30;
        const search = parsedUrl.searchParams.get('search') || '';
        const source = parsedUrl.searchParams.get('source') || 'all';
        const status = parsedUrl.searchParams.get('status') || 'all';
        const data = await analyticsHelper.getCommandLogs({ range, page, limit, search, source, status });
        return sendJson(res, 200, { success: true, data });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    const analyticsUserMatch = pathname.match(/^\/api\/analytics\/users\/([^/]+)$/);
    if (analyticsUserMatch && method === 'GET') {
      try {
        const query = decodeURIComponent(analyticsUserMatch[1]);
        const range = parsedUrl.searchParams.get('range') || 'all';
        const data = await analyticsHelper.getUserStats(query, range);
        return sendJson(res, 200, { success: true, data });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    // ==========================================
    // BANNED USERS API ROUTES
    // ==========================================
    if (pathname === '/api/bans' && method === 'GET') {
      try {
        const items = banHelper.listBannedUsers();
        return sendJson(res, 200, {
          success: true,
          data: {
            items,
            total: items.length,
            adminId: banHelper.getAdminId()
          }
        });
      } catch (err) {
        return sendJson(res, 500, { success: false, error: err.message });
      }
    }

    if (pathname === '/api/bans' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        const rawUserId = body.userId || '';
        const cleanId = banHelper.normalizeUserId(rawUserId);
        let username = String(body.username || '').trim();
        let displayName = String(body.displayName || '').trim();

        if (banHelper.isValidUserId(cleanId) && (!username || !displayName) && discordClient && discordClient.users) {
          try {
            const fetched = await discordClient.users.fetch(cleanId);
            if (fetched) {
              if (!username) username = fetched.username || '';
              if (!displayName) displayName = fetched.globalName || fetched.username || '';
            }
          } catch (_) {}
        }

        const result = await banHelper.banUser({
          userId: cleanId,
          username,
          displayName,
          reason: body.reason || '',
          bannedBy: 'dashboard'
        });

        return sendJson(res, 200, {
          success: true,
          message: result.alreadyBanned
            ? `Đã cập nhật lệnh ban cho người dùng ${result.record.userId}.`
            : `Đã cấm vĩnh viễn người dùng ${result.record.userId} sử dụng bot.`,
          data: result.record,
          alreadyBanned: result.alreadyBanned,
          persistedToMongo: result.persistedToMongo
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    const banUserMatch = pathname.match(/^\/api\/bans\/([^/]+)$/);
    if (banUserMatch && method === 'DELETE') {
      try {
        const userId = decodeURIComponent(banUserMatch[1]);
        const result = await banHelper.unbanUser(userId);
        return sendJson(res, 200, {
          success: true,
          message: result.removed
            ? `Đã gỡ cấm người dùng ${result.userId}.`
            : `Người dùng ${result.userId} không nằm trong danh sách bị cấm.`,
          data: result
        });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    // Không thuộc các route API của Dashboard, nhường quyền cho index.js xử lý tiếp
    return false;
  }

  // ==========================================
  // 6. PHỤC VỤ STATIC WEB UI (DASHBOARD)
  // ==========================================
  const distDir = path.join(__dirname, '../dashboard/dist');
  if (fs.existsSync(distDir)) {
    // Chỉ phục vụ static file cho method GET hoặc HEAD, tuyệt đối không phục vụ cho /api/* hay /health
    if (method !== 'GET' && method !== 'HEAD') {
      return false;
    }
    if (pathname.startsWith('/api/') || pathname === '/health') {
      return false;
    }

    // Chuẩn hóa đường dẫn file tĩnh
    let relativePath = pathname;
    if (relativePath === '/' || relativePath === '/dashboard') {
      relativePath = '/index.html';
    }

    let filePath = path.join(distDir, relativePath);

    // Kiểm tra an toàn chống Directory Traversal
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return true;
    }

    // Nếu file có thật trên đĩa
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, { 'Content-Type': contentType });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }

    // Nếu không phải file trực tiếp (SPA routing như /workers, /tracker, /overview) -> trả về index.html
    const indexPath = path.join(distDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(indexPath).pipe(res);
      return true;
    }
  }

  return false; // Không thuộc dashboard handler, nhường cho index.js xử lý tiếp
}

module.exports = {
  handleDashboardRequest,
  syncDiscordGuilds
};
