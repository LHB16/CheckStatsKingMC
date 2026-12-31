/**
 * index.js - Main Entrypoint for Discord Bot & Minecraft Worker Nodes
 * @description Hỗ trợ 3 chế độ hoạt động via BOT_ROLE:
 * - 'master': Chỉ chạy Discord Bot & Quản lý Hàng Đợi (Queue Dispatcher)
 * - 'worker': Chỉ chạy Minecraft Bot & Mở HTTP API Server tiếp nhận request từ Master
 * - 'standalone' (Mặc định): Chạy cả Discord Bot lẫn 1 Minecraft Bot local
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

// Tự động khôi phục các file data/bedrock/common/*.json nếu bị thiếu do dọn dẹp/cache hỏng
// minecraft-data bắt buộc phải nạp features.json, protocolVersions.json, versions.json, legacy.json
try {
  const bedrockCommonDir = path.join(__dirname, 'node_modules', 'minecraft-data', 'minecraft-data', 'data', 'bedrock', 'common');
  if (!fs.existsSync(bedrockCommonDir)) {
    fs.mkdirSync(bedrockCommonDir, { recursive: true });
  }
  const requiredBedrockFiles = {
    'features.json': '[]',
    'protocolVersions.json': '[]',
    'versions.json': '[]',
    'legacy.json': '{}'
  };
  for (const [filename, defaultContent] of Object.entries(requiredBedrockFiles)) {
    const filePath = path.join(bedrockCommonDir, filename);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, defaultContent, 'utf8');
    }
  }
} catch (e) {}

const PersistentBot = require('./mc-bot');
const skinHelper = require('./helpers/skinHelper');
const { connectMongo, isMongoAvailable, getSystemConfig, setSystemConfig } = require('./helpers/mongoHelper');
const { parseProxyList, parseProxyString } = require('./helpers/proxyHelper');

// Tự động nhận diện môi trường Wispbyte (/home/container)
const IS_WISPBYTE_CONTAINER = fs.existsSync('/home/container') || process.env.IS_WISPBYTE === 'true';

// Cấu hình từ .env (Mặc định là 'worker' khi chạy trên Wispbyte để tránh quá tải CPU/RAM)
const defaultRole = IS_WISPBYTE_CONTAINER ? 'worker' : 'standalone';
const BOT_ROLE = (process.env.BOT_ROLE || defaultRole).toLowerCase();
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;
const WORKER_SECRET = process.env.WORKER_SECRET || '';
const ADMIN_ID = (process.env.ADMIN_ID || '1056490968343396352').trim(); // Dùng để cấu hình Admin ID chạy lệnh qua DM

// Danh sách các Master URL ứng viên để tự động dò tìm Active Leader qua HTTPS (cổng 443) khi không dùng MongoDB (cổng 27017)
const DEFAULT_MASTER_URLS = [
  'https://checkstatskingmc-master-02.onrender.com',
  'https://checkstatskingmc-master-01.onrender.com'
];
let cachedLeaderMasterUrl = '';
let lastMasterProbeTime = 0;

/**
 * Lấy Master URL hiệu dụng:
 * 1. Nếu có kết nối MongoDB Atlas -> lấy trực tiếp từ system_configs.master_url
 * 2. Nếu chạy trên Wispbyte (chặn cổng 27017) -> Tự động quét /health qua HTTPS (cổng 443)
 *    giữa các Master để tìm đúng Master đang là Active Leader (isLeader: true)
 */
async function getEffectiveMasterUrl() {
  if (isMongoAvailable()) {
    try {
      const dbUrl = await getSystemConfig('master_url', null);
      if (dbUrl && String(dbUrl).startsWith('http')) return String(dbUrl).trim();
    } catch (e) {}
  }

  const now = Date.now();
  if (cachedLeaderMasterUrl && now - lastMasterProbeTime < 25000) {
    return cachedLeaderMasterUrl;
  }

  const rawCandidates = [
    ...(process.env.MASTER_URLS || '').split(','),
    process.env.MASTER_URL || '',
    process.env.RENDER_EXTERNAL_URL || '',
    ...DEFAULT_MASTER_URLS
  ]
    .map(u => u.trim().replace(/\/+$/, ''))
    .filter(u => u.startsWith('http'));

  const candidates = Array.from(new Set(rawCandidates));
  if (candidates.length === 0) return '';

  let fallbackReachable = '';
  for (const baseUrl of candidates) {
    try {
      const res = await fetch(`${baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(4500)
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (!fallbackReachable) fallbackReachable = baseUrl;
        if (data && data.isLeader === true) {
          if (cachedLeaderMasterUrl !== baseUrl) {
            console.log(`🛰️ [Satellite-Worker] Đã xác định Active Master Leader qua HTTPS: ${baseUrl}`);
          }
          cachedLeaderMasterUrl = baseUrl;
          lastMasterProbeTime = now;
          return baseUrl;
        }
      }
    } catch (e) {
      // Thử candidate tiếp theo
    }
  }

  cachedLeaderMasterUrl = fallbackReachable || candidates[0];
  lastMasterProbeTime = fallbackReachable ? (now - 20000) : 0; // Cache ngắn hơn nếu chưa xác nhận được isLeader
  return cachedLeaderMasterUrl;
}

// Chỉ nạp các module nặng của Master / Discord khi không phải là Worker thuần túy
let Client, GatewayIntentBits, Partials, ActivityType, MessageFlags, Status;
let QueueDispatcher, CommandHandler, handleReportButtons, sendBanAlert, configHelper;
let handleAiChatMessage, handleMathMessage, isMathExpression, detectMessageIntent, trackerHelper;
let handleTrackerButtons, buildTrackerOverviewMessage, handlePaginationButtons, handleProxyButtons;
let getCustomEmoji, handleDashboardRequest, syncDiscordGuilds, renderManager, wispbyteManager, botHostingManager, masterElection, itemHelper, proxyManager, proxy5stars, analyticsHelper, banHelper;

if (BOT_ROLE === 'master' || BOT_ROLE === 'standalone') {
  ({ Client, GatewayIntentBits, Partials, ActivityType, MessageFlags, Status } = require('discord.js'));
  QueueDispatcher = require('./queue-dispatcher');
  CommandHandler = require('./handlers/commandHandler');
  ({ handleReportButtons, sendBanAlert } = require('./helpers/reportHelper'));
  configHelper = require('./helpers/configHelper');
  ({ handleAiChatMessage } = require('./handlers/aiChatHandler'));
  ({ handleMathMessage, isMathExpression } = require('./handlers/mathHandler'));
  ({ detectMessageIntent } = require('./helpers/messageIntentHelper'));
  trackerHelper = require('./helpers/trackerHelper');
  ({ handleTrackerButtons, buildTrackerOverviewMessage } = require('./handlers/trackerButtonHandler'));
  ({ handlePaginationButtons } = require('./helpers/paginationHelper'));
  ({ getCustomEmoji } = require('./helpers/utils'));
  ({ handleDashboardRequest, syncDiscordGuilds } = require('./handlers/dashboardHandler'));
  renderManager = require('./helpers/renderManager');
  wispbyteManager = require('./helpers/wispbyteManager');
  botHostingManager = require('./helpers/botHostingManager');
  masterElection = require('./helpers/masterElection');
  itemHelper = require('./helpers/itemHelper');
  proxyManager = require('./helpers/proxyManager');
  proxy5stars = require('./helpers/proxy5starsHelper');
  ({ handleProxyButtons } = require('./handlers/proxyButtonHandler'));
  analyticsHelper = require('./helpers/analyticsHelper');
  banHelper = require('./helpers/banHelper');
}

// Cấu hình định danh Vệ tinh (Satellite Worker cho Wispbyte)
const SATELLITE_MODE =
  process.env.SATELLITE_MODE === 'true' ||
  IS_WISPBYTE_CONTAINER ||
  (BOT_ROLE === 'worker' && !process.env.RENDER_EXTERNAL_URL && !process.env.RENDER_SERVICE_ID);
const RAW_HOST_ID = (process.env.WORKER_ID || process.env.P_SERVER_UUID || os.hostname() || '').replace(/[^a-zA-Z0-9_-]/g, '');
const SATELLITE_WORKER_ID = RAW_HOST_ID ? RAW_HOST_ID.slice(0, 12) : Math.random().toString(36).substring(2, 8);
const SATELLITE_WORKER_NAME = (process.env.WORKER_NAME || `Wispbyte-${SATELLITE_WORKER_ID}`).trim();

const MC_AUTH_TYPE = process.env.MC_AUTH_TYPE || 'offline';
const MC_SERVER_PORT = parseInt(process.env.MC_SERVER_PORT) || 25565;
const BOT_CHECK_TIMEOUT = parseInt(process.env.BOT_CHECK_TIMEOUT) || 15000;

const MC_SERVER_HOSTS = (process.env.MC_SERVER_HOSTS || 'kingmc.vn')
  .split(',')
  .map(h => h.trim())
  .filter(h => h.length > 0);

// Global Variables
const initialMaintenanceState = configHelper
  ? configHelper.getMaintenanceState()
  : { isBotMaintenance: false, maintenanceMessage: '' };
global.isBotMaintenance = initialMaintenanceState.isBotMaintenance;
global.maintenanceMessage = initialMaintenanceState.maintenanceMessage;
global.isAiChatEnabled = false; // Mặc định TẮT tính năng AI Chat
global.aiDisableReason = 'Tính năng trò chuyện AI hiện đang tạm tắt bởi Admin.';
global.globalDiscordClient = null;
global.runTrackerCheckCycle = null;


console.log(`==================================================`);
console.log(`🚀 Bắt đầu khởi động hệ thống với Chế độ: [${BOT_ROLE.toUpperCase()}]`);
console.log(`==================================================`);

// Helper gen chuỗi ngẫu nhiên 10 ký tự (chữ hoa, chữ thường, số)
function generateRandomUsername(length = 10) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

/**
 * Gửi tin nhắn an toàn (tự động chia nhỏ văn bản nếu vượt quá 1900 ký tự)
 */
function withTimeout(promise, ms, label = 'Thao tác') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} quá thời gian chờ (${ms}ms)`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function safeSend(channel, payload, timeoutMs = 20000) {
  if (typeof payload === 'string') {
    if (payload.length <= 1900) {
      return await withTimeout(channel.send(payload), timeoutMs, 'Gửi tin nhắn Discord');
    }
    const chunks = [];
    let remaining = payload;
    while (remaining.length > 0) {
      if (remaining.length <= 1900) {
        chunks.push(remaining);
        break;
      }
      let splitIdx = remaining.lastIndexOf('\n', 1900);
      if (splitIdx === -1 || splitIdx < 500) splitIdx = 1900;
      chunks.push(remaining.substring(0, splitIdx));
      remaining = remaining.substring(splitIdx).trimStart();
    }
    for (const chunk of chunks) {
      await withTimeout(channel.send(chunk), timeoutMs, 'Gửi tin nhắn Discord');
    }
    return;
  }
  return await withTimeout(channel.send(payload), timeoutMs, 'Gửi tin nhắn Discord');
}

const RESTART_KEEP_MODES = new Set(['keep', 'giu', 'giuten', 'same', 'old']);
const RESTART_RENAME_MODES = new Set(['rename', 'changename', 'change', 'new', 'random', 'doiten']);

function parseRestartCommandArgs(rawArgs = []) {
  const tokens = Array.isArray(rawArgs) ? rawArgs.map(t => String(t || '').trim()).filter(Boolean) : [];
  if (tokens.length === 0) {
    return { showHelp: false, changeName: false, target: 'all' };
  }

  const firstLower = tokens[0].toLowerCase();
  if (firstLower === 'help' || firstLower === '?') {
    return { showHelp: true, changeName: false, target: 'all' };
  }

  if (RESTART_RENAME_MODES.has(firstLower) || RESTART_KEEP_MODES.has(firstLower)) {
    const changeName = RESTART_RENAME_MODES.has(firstLower);
    const target = tokens.slice(1).join(' ').trim() || 'all';
    return { showHelp: false, changeName, target };
  }

  if (tokens.length >= 2) {
    const lastLower = tokens[tokens.length - 1].toLowerCase();
    if (RESTART_RENAME_MODES.has(lastLower) || RESTART_KEEP_MODES.has(lastLower)) {
      const changeName = RESTART_RENAME_MODES.has(lastLower);
      const target = tokens.slice(0, -1).join(' ').trim() || 'all';
      return { showHelp: false, changeName, target };
    }
  }

  return {
    showHelp: false,
    changeName: false,
    target: tokens.join(' ').trim() || 'all'
  };
}

function findWorkerBySelector(allWorkers, selector) {
  const targetArg = String(selector || '').trim();
  if (!targetArg || !Array.isArray(allWorkers)) return null;

  if (/^\d+$/.test(targetArg)) {
    const wIdx = parseInt(targetArg, 10) - 1;
    if (wIdx >= 0 && wIdx < allWorkers.length) {
      return allWorkers[wIdx];
    }
    return null;
  }

  const lower = targetArg.toLowerCase();
  return (
    allWorkers.find(w => String(w.workerKey || w.id).toLowerCase() === lower) ||
    allWorkers.find(w => String(w.name || '').toLowerCase() === lower) ||
    allWorkers.find(w => String(w.name || '').toLowerCase().includes(lower)) ||
    null
  );
}

// Đường dẫn file lưu trữ tài khoản & mật khẩu Bot để tái sử dụng qua các lần khởi động lại (tránh bị khóa 100 acc/IP)
const BOT_CREDENTIALS_FILE = path.join(__dirname, 'data', 'bot_credentials.json');
const WORKER_CRED_CONFIG_KEY = 'bot_cred_' + (process.env.RENDER_SERVICE_ID || SATELLITE_WORKER_ID || 'local').replace(/[^a-zA-Z0-9_-]/g, '');

function saveBotCredentials(creds, syncMongo = true) {
  if (!creds || !creds.username || !creds.password) return;
  const payload = {
    username: creds.username,
    password: creds.password,
    authType: creds.authType || MC_AUTH_TYPE,
    updatedAt: new Date().toISOString()
  };
  try {
    const dir = path.dirname(BOT_CREDENTIALS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(BOT_CREDENTIALS_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.warn(`[Worker] ⚠️ Không thể lưu thông tin tài khoản bot xuống file: ${err.message}`);
  }
  if (syncMongo && isMongoAvailable()) {
    setSystemConfig(WORKER_CRED_CONFIG_KEY, payload, `Saved Bot Credentials (${SATELLITE_WORKER_NAME || BOT_ROLE})`).catch(() => {});
  }
}

function loadSavedBotCredentials() {
  if (process.env.MC_USERNAME && process.env.MC_PASSWORD && process.env.MC_USERNAME !== 'your_minecraft_username') {
    return {
      username: process.env.MC_USERNAME.trim(),
      password: process.env.MC_PASSWORD.trim(),
      authType: MC_AUTH_TYPE,
      fromPersistent: true
    };
  }
  try {
    if (fs.existsSync(BOT_CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(BOT_CREDENTIALS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.username && parsed.password) {
        return {
          username: String(parsed.username).trim(),
          password: String(parsed.password).trim(),
          authType: parsed.authType || MC_AUTH_TYPE,
          fromPersistent: true
        };
      }
    }
  } catch (err) {
    console.warn(`[Worker] ⚠️ Lỗi đọc file bot_credentials.json: ${err.message}`);
  }
  return null;
}

// 1. Khởi tạo Local Minecraft Bot (Nếu ở chế độ 'worker' hoặc 'standalone')
let localMcBot = null;
let hasInitialSavedCreds = false;
let isProxyManagedByMaster = false;
const envFallbackProxies = parseProxyList(
  [process.env.MC_PROXY || '', process.env.MC_PROXIES || ''].filter(Boolean).join('\n'),
  process.env.MC_PROXY_PROTOCOL || 'socks5'
).valid;
let envFallbackProxyIndex = 0;

function applyMasterProxyConfig(proxyConfig, reason = '', options = {}) {
  if (!localMcBot || !proxyConfig) return false;
  // Nếu bot chưa từng gọi connect() lần đầu -> chỉ gắn proxyConfig mà không trigger reconnect kép
  const shouldReconnect = options.reconnect !== undefined
    ? (Boolean(options.reconnect) && localMcBot.connectSeq > 0)
    : (localMcBot.connectSeq > 0);

  if (proxyConfig.managed) {
    isProxyManagedByMaster = true;
    return localMcBot.setProxy(proxyConfig.proxy || null, {
      reconnect: shouldReconnect,
      reason: reason || `Chế độ ${String(proxyConfig.mode || 'off').toUpperCase()} từ Master`
    });
  }
  if (!isProxyManagedByMaster && proxyConfig.proxy) {
    return localMcBot.setProxy(proxyConfig.proxy, {
      reconnect: shouldReconnect,
      reason: reason || 'Đồng bộ Proxy từ Master'
    });
  }
  return false;
}

let lastProxyIssueReportAt = 0;
async function reportProxyIssueAndRotate(type, reason) {
  if (!localMcBot) return { rotated: false };

  const now = Date.now();
  if (type === 'proxy_error' && now - lastProxyIssueReportAt < 8000) {
    return { rotated: false, throttled: true };
  }
  lastProxyIssueReportAt = now;

  const currentProxyId = localMcBot.proxyConfig?.id || localMcBot.proxyConfig?.proxyKey || null;

  // A. Chế độ Standalone: Xử lý trực tiếp qua proxyManager nội bộ
  if (BOT_ROLE === 'standalone' && proxyManager) {
    try {
      const res = await proxyManager.reportWorkerProxyIssue('local', {
        proxyId: currentProxyId,
        reason,
        type,
        meta: { name: 'Local Worker', type: 'local' }
      });
      if (res.rotated && res.nextProxy) {
        localMcBot.setProxy(res.nextProxy, {
          reconnect: true,
          reason: `Auto-Rotate (${type})`
        });
        if (proxyManager.getSettings().mode === 'shared' && queueDispatcher) {
          queueDispatcher.syncAllWorkersProxy(`Auto-Rotate Shared (${type})`).catch(() => {});
        }
        localMcBot.emit('notifyAdmin', `🔄 **[Auto-Rotate Proxy]** Local Worker vừa tự động đổi Proxy do \`${type}\` (${reason}):\n• Proxy mới: \`${res.nextProxy.maskedUrl}\``);
        return { rotated: true, nextProxy: res.nextProxy };
      }
      return { rotated: false };
    } catch (err) {
      console.warn(`[Proxy-AutoRotate] Lỗi xoay Proxy Local: ${err.message}`);
      return { rotated: false };
    }
  }

  // B. Chế độ Worker (Satellite hoặc Remote Render): Báo về Master để lấy Proxy mới
  if (BOT_ROLE === 'worker') {
    const masterUrl = await getEffectiveMasterUrl();
    if (masterUrl && masterUrl.startsWith('http')) {
      try {
        const targetUrl = new URL('/api/worker-proxy-issue', masterUrl).href;
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-worker-secret': WORKER_SECRET || ''
          },
          body: JSON.stringify({
            workerId: SATELLITE_MODE ? `sat_${SATELLITE_WORKER_ID}` : (process.env.WORKER_ID || ''),
            workerUrl: process.env.RENDER_EXTERNAL_URL || process.env.WORKER_URL || '',
            name: SATELLITE_MODE ? SATELLITE_WORKER_NAME : (process.env.RENDER_SERVICE_NAME || SATELLITE_WORKER_NAME),
            isSatellite: SATELLITE_MODE,
            proxyId: currentProxyId,
            type,
            reason
          }),
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.proxyConfig) {
            applyMasterProxyConfig(data.proxyConfig, `Auto-Rotate (${type})`);
          }
          if (data.rotated) {
            console.log(`[Worker] 🔄 Master đã tự động cấp Proxy mới: [${data.nextProxy?.maskedUrl || 'N/A'}]`);
            return { rotated: true, nextProxy: data.nextProxy };
          }
        }
      } catch (err) {
        console.warn(`[Worker] ⚠️ Không thể báo lỗi Proxy về Master: ${err.message}`);
      }
    }

    // Fallback: Nếu không do Master quản lý và Worker có sẵn nhiều Proxy trong .env -> tự xoay cục bộ
    if (!isProxyManagedByMaster && envFallbackProxies.length > 1) {
      envFallbackProxyIndex = (envFallbackProxyIndex + 1) % envFallbackProxies.length;
      const nextEnvProxy = envFallbackProxies[envFallbackProxyIndex];
      localMcBot.setProxy(nextEnvProxy, { reconnect: true, reason: `Env Auto-Rotate (${type})` });
      return { rotated: true, nextProxy: nextEnvProxy };
    }
  }

  return { rotated: false };
}

async function pullInitialProxyFromMaster({ reconnect = false, maxAttempts = 2 } = {}) {
  if (BOT_ROLE !== 'worker' || !localMcBot) return false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const masterUrl = await getEffectiveMasterUrl();
      if (!masterUrl || !masterUrl.startsWith('http')) {
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        return false;
      }
      const workerUrl = process.env.RENDER_EXTERNAL_URL || process.env.WORKER_URL || '';
      const workerId = SATELLITE_MODE
        ? `sat_${SATELLITE_WORKER_ID}`
        : (process.env.WORKER_ID || '');
      const q = new URL('/api/worker/proxy-config', masterUrl);
      if (workerUrl) q.searchParams.set('workerUrl', workerUrl);
      if (workerId) q.searchParams.set('workerId', workerId);
      if (SATELLITE_MODE && SATELLITE_WORKER_NAME) {
        q.searchParams.set('workerName', SATELLITE_WORKER_NAME);
        q.searchParams.set('workerType', 'satellite');
      }
      const res = await fetch(q.href, {
        method: 'GET',
        headers: { 'x-worker-secret': WORKER_SECRET || '' },
        signal: AbortSignal.timeout(6000)
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data && typeof data.botEnabled === 'boolean') {
          localMcBot.setBotEnabled(
            data.botEnabled,
            data.botEnabled ? 'Đồng bộ trạng thái BẬT từ Master' : 'Đồng bộ trạng thái TẠM TẮT từ Master'
          );
        }
        if (data && data.proxyConfig) {
          applyMasterProxyConfig(data.proxyConfig, 'Đồng bộ Proxy ban đầu từ Master', { reconnect });
        }
        return true;
      }
    } catch (err) {
      if (attempt >= maxAttempts) {
        console.warn(`[Worker] ⚠️ Không thể đồng bộ Proxy ban đầu từ Master: ${err.message}`);
      }
    }
    if (attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  return false;
}

if (BOT_ROLE === 'worker' || BOT_ROLE === 'standalone') {
  const savedCreds = loadSavedBotCredentials();
  hasInitialSavedCreds = Boolean(savedCreds);

  const credentials = savedCreds ? {
    username: savedCreds.username,
    authType: savedCreds.authType || MC_AUTH_TYPE,
    password: savedCreds.password
  } : {
    username: generateRandomUsername(10),
    authType: MC_AUTH_TYPE,
    password: generateRandomUsername(10)
  };

  if (hasInitialSavedCreds) {
    console.log(`[Worker] ♻️ Khôi phục tài khoản Minecraft Bot đã lưu: Username [${credentials.username}] và Password [${credentials.password}]`);
  } else {
    console.log(`[Worker] 🆕 Khởi tạo tài khoản Minecraft Bot lần đầu: Username [${credentials.username}] và Password [${credentials.password}]`);
    saveBotCredentials(credentials, false);
  }

  const initialEnvProxy = envFallbackProxies.length > 0 ? envFallbackProxies[0] : null;
  if (initialEnvProxy) {
    console.log(`[Worker] 🌐 Khởi tạo Proxy mặc định từ .env: [${initialEnvProxy.maskedUrl}] (Tổng ${envFallbackProxies.length} proxy dự phòng)`);
  }

  localMcBot = new PersistentBot(credentials, MC_SERVER_HOSTS, MC_SERVER_PORT, initialEnvProxy);

  // Tự động xoay Proxy khi kết nối Proxy lỗi liên tiếp (>= 2 lần)
  localMcBot.on('proxyError', async ({ proxy, error, consecutiveErrors }) => {
    if (consecutiveErrors >= 2) {
      console.warn(`[Worker] ⚠️ Proxy [${proxy?.maskedUrl || 'N/A'}] lỗi liên tiếp ${consecutiveErrors} lần (${error}). Đang yêu cầu xoay Proxy mới...`);
      const rotRes = await reportProxyIssueAndRotate('proxy_error', error);
      if (!rotRes || (!rotRes.rotated && !rotRes.throttled)) {
        console.warn(`[Worker] ℹ️ Chưa có Proxy dự phòng khả dụng khác để xoay (hãy thêm Proxy dự phòng vào kho Master nếu lỗi mạng tiếp diễn).`);
      }
    }
  });

  const getLocalWorkerDisplayLabel = () => {
    if (BOT_ROLE === 'standalone') return 'Standalone-Local';
    if (SATELLITE_MODE) return SATELLITE_WORKER_NAME;
    return (process.env.RENDER_SERVICE_NAME || process.env.WORKER_NAME || SATELLITE_WORKER_NAME || 'Worker').trim();
  };

  // Tự động lưu lại tài khoản mới và gửi DM cảnh báo về Admin (qua Master nếu là Worker) khi Bot bị Ban
  localMcBot.on('banDetected', (data = {}) => {
    const oldUsername = data.oldUsername || 'N/A';
    const newUsername = data.newUsername || localMcBot?.credentials?.username || 'N/A';
    const password = data.password || localMcBot?.credentials?.password || '';
    const reasonText = data.reason || data.rawReason || 'Không rõ lý do';
    const source = data.source || '';
    const slot = data.slot;
    const proxyInfo = data.proxy || (localMcBot.getProxyInfo ? localMcBot.getProxyInfo() : null);

    if (localMcBot && localMcBot.credentials) {
      console.log(`[Worker] 💾 Đã lưu tài khoản Bot mới sau khi bị Ban: [${localMcBot.credentials.username}]`);
      saveBotCredentials(localMcBot.credentials, true);
    }

    const contextMap = {
      cluster_slot_kick: `Bị kick lúc chọn cụm slot ${slot ?? 24}`,
      cluster_slot_chat: `Chat lúc chọn cụm slot ${slot ?? 24}`,
      lobby_menu_chat: 'Chat tại sảnh chọn cụm',
      server_kick: 'Bị kick từ server',
      server_chat: 'Phát hiện qua chat server'
    };
    const contextLabel = contextMap[source] || 'Phát hiện bị Ban/Kick';
    const workerLabel = getLocalWorkerDisplayLabel();
    const proxyText = proxyInfo?.maskedUrl || 'Trực tiếp (Direct)';
    const safeReason = String(reasonText).replace(/```/g, "'''").slice(0, 1200);

    console.warn(`[${workerLabel}] 🚨 Phát hiện bot bị BAN (${contextLabel}). Cũ: ${oldUsername}, Mới: ${newUsername}`);

    const banMessage =
      `🚨 **CẢNH BÁO BAN / KICK WORKER** 🚨\n` +
      `• **Worker**: \`${workerLabel}\`\n` +
      `• **Ngữ cảnh**: ${contextLabel}\n` +
      `• **Bot cũ**: \`${oldUsername}\` ➔ **Bot mới**: \`${newUsername}\`\n` +
      `• **Mật khẩu**: ||${password || 'N/A'}||\n` +
      `• **Proxy**: \`${proxyText}\`\n` +
      `• **Nội dung server báo**:\n\`\`\`\n${safeReason}\n\`\`\`\n` +
      `⏳ Hệ thống đã tự đổi tài khoản mới và đang lên lịch kết nối lại.`;

    localMcBot.emit('notifyAdmin', banMessage);
  });

  // Báo về DM Admin khi Worker nhận tin chat từ chối/kick lúc chọn cụm slot 24
  localMcBot.on('clusterRejectDetected', (data = {}) => {
    const username = data.username || localMcBot?.credentials?.username || 'N/A';
    const slot = data.slot ?? 24;
    const reasonText = data.reason || data.rawReason || 'Không rõ lý do';
    const proxyInfo = data.proxy || (localMcBot.getProxyInfo ? localMcBot.getProxyInfo() : null);
    const workerLabel = getLocalWorkerDisplayLabel();
    const proxyText = proxyInfo?.maskedUrl || 'Trực tiếp (Direct)';
    const safeReason = String(reasonText).replace(/```/g, "'''").slice(0, 1200);

    const rejectMessage =
      `⚠️ **CẢNH BÁO CHỌN CỤM SLOT ${slot} THẤT BẠI** ⚠️\n` +
      `• **Worker**: \`${workerLabel}\`\n` +
      `• **Tài khoản Bot**: \`${username}\`\n` +
      `• **Proxy**: \`${proxyText}\`\n` +
      `• **Chat từ server**:\n\`\`\`\n${safeReason}\n\`\`\``;

    localMcBot.emit('notifyAdmin', rejectMessage);
  });

  // Đồng bộ lưu tài khoản khi đổi tên / mật khẩu hoặc yêu cầu đồng bộ trước lúc restart
  localMcBot.on('credentialsUpdated', () => {
    if (localMcBot && localMcBot.credentials) {
      saveBotCredentials(localMcBot.credentials, true);
    }
  });
  localMcBot.on('credentialsSyncRequested', () => {
    if (localMcBot && localMcBot.credentials) {
      saveBotCredentials(localMcBot.credentials, true);
    }
  });
  
  localMcBot.on('notifyAdmin', async (message) => {
    if (!message) return;
    if (BOT_ROLE === 'standalone' && global.globalDiscordClient && ADMIN_ID) {
      try {
        const adminUser = await global.globalDiscordClient.users.fetch(ADMIN_ID);
        if (adminUser) await safeSend(adminUser, message);
      } catch (e) {
        console.error(`[Standalone] Không thể gửi DM notify cho Admin: ${e.message}`);
      }
      return;
    }

    for (let attempt = 1; attempt <= 2; attempt++) {
      const masterUrl = await getEffectiveMasterUrl();
      if (!masterUrl) {
        if (BOT_ROLE === 'worker') {
          console.log(`[Worker-Notify] Cần thông báo nhưng thiếu MASTER_URL: ${message}`);
        }
        return;
      }

      try {
        const targetUrl = new URL('/api/notify', masterUrl).href;
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-worker-secret': WORKER_SECRET || ''
          },
          body: JSON.stringify({ message }),
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) return;

        const errBody = await res.text().catch(() => '');
        console.warn(`[Worker] ⚠️ Gửi notify về Master [${masterUrl}] thất bại (HTTP ${res.status}): ${errBody.slice(0, 200)}`);
        if (attempt === 1 && (res.status === 503 || res.status >= 500)) {
          cachedLeaderMasterUrl = '';
          lastMasterProbeTime = 0;
          continue;
        }
        return;
      } catch (err) {
        console.error(`[Worker] Lỗi gửi notify về Master [${masterUrl}] (lần ${attempt}): ${err.message}`);
        if (attempt === 1) {
          cachedLeaderMasterUrl = '';
          lastMasterProbeTime = 0;
          continue;
        }
      }
    }
  });

  localMcBot.on('ipLimitDetected', async ({ username, reason }) => {
    console.warn(`[Worker] 🚨 Nhận tín hiệu ipLimitDetected: [${username}] - Lý do: [${reason}]`);

    // Ưu tiên tự động xoay sang Proxy dự phòng trong Pool trước khi phải xóa/xoay Render service
    const rotRes = await reportProxyIssueAndRotate('ip_limit', reason);
    if (rotRes && rotRes.rotated) {
      console.log(`[Worker] ✅ Đã tự động xoay sang Proxy mới sau khi dính giới hạn IP. Bỏ qua xoay Render.`);
      return;
    }

    const isRenderWorker = Boolean(
      process.env.RENDER_SERVICE_ID ||
      process.env.RENDER_ACCOUNT_ID ||
      process.env.RENDER_EXTERNAL_URL
    );

    // Nếu là Wispbyte / Satellite Worker (không phải Render), không gọi API xóa service của Render
    if (BOT_ROLE === 'worker' && !isRenderWorker) {
      console.warn(`[Satellite-Worker] 🛡️ Worker vệ tinh [${SATELLITE_WORKER_NAME}] dính giới hạn IP. Sẽ chỉ đổi tên tài khoản mới và kết nối lại (không xoay Render).`);
      return;
    }

    const MASTER_URL = await getEffectiveMasterUrl();
    if (MASTER_URL) {
      try {
        const targetUrl = new URL('/api/worker-ip-limit', MASTER_URL);
        const transport = targetUrl.protocol === 'https:' ? require('https') : require('http');
        const payload = JSON.stringify({
          accountId: process.env.RENDER_ACCOUNT_ID || '',
          serviceId: process.env.RENDER_SERVICE_ID || '',
          serviceName: process.env.RENDER_SERVICE_NAME || '',
          username,
          reason,
          workerUrl: process.env.RENDER_EXTERNAL_URL || process.env.WORKER_URL || ''
        });
        const reqLimit = transport.request(targetUrl.href, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-worker-secret': WORKER_SECRET || ''
          }
        }, (resLimit) => {
          let resBody = '';
          resLimit.on('data', chunk => resBody += chunk);
          resLimit.on('end', () => {
            console.log(`[Worker] 📡 Kết quả gửi ipLimitDetected về Master: HTTP ${resLimit.statusCode} - ${resBody}`);
          });
        });
        reqLimit.on('error', (err) => console.error(`[Worker] Lỗi gửi ipLimitDetected về Master: ${err.message}`));
        reqLimit.write(payload);
        reqLimit.end();
      } catch (err) {
        console.error(`[Worker] Lỗi gửi ipLimitDetected: ${err.message}`);
      }
    } else if (BOT_ROLE === 'standalone') {
      renderManager.rotateWorker({
        workerUrl: process.env.RENDER_EXTERNAL_URL || 'standalone',
        reason,
        username,
        queueDispatcher,
        discordClient: global.globalDiscordClient,
        adminId: ADMIN_ID
      }).catch(e => console.error('[Standalone] Lỗi xoay worker:', e.message));
    }
  });

  if (BOT_ROLE === 'worker') {
    (async () => {
      console.log('[Worker] 🌐 Đang đồng bộ cấu hình Proxy & trạng thái Bật/Tắt từ Master trước khi kết nối Minecraft...');
      await pullInitialProxyFromMaster({ reconnect: false, maxAttempts: 2 }).catch(() => {});
      if (localMcBot && localMcBot.connectSeq === 0 && !localMcBot.isPaused) {
        localMcBot.connect();
      }
    })();
  } else {
    localMcBot.connect();
  }
}

/**
 * Vòng lặp kết nối Vệ tinh (Satellite Worker Loop) dành cho Wispbyte
 * Chủ động kết nối chiều đi (Outbound Long-Polling) tới Master để nhận việc mà không cần mở Port hay Domain
 */
async function startSatelliteClientLoop() {
  if (BOT_ROLE !== 'worker' || !SATELLITE_MODE || !localMcBot) return;

  console.log(`🛰️ [Satellite-Worker] Đã kích hoạt chế độ Vệ tinh cho [${SATELLITE_WORKER_NAME}] (ID: ${SATELLITE_WORKER_ID})`);

  async function executeLocalTask(action, player, timeoutMs) {
    if (!localMcBot || !localMcBot.isBotOnline || !localMcBot.isReady) {
      throw new Error('Satellite Worker Minecraft Bot chưa sẵn sàng');
    }
    if (localMcBot.targetPlayer) {
      throw new Error('Satellite Worker Minecraft Bot đang bận');
    }

    if (action === 'stats') return await localMcBot.getStats(player, timeoutMs || 15000);
    if (action === 'bal') return await localMcBot.getBalance(player, timeoutMs || 15000);
    if (action === 'order') return await localMcBot.getOrder(player, timeoutMs || 15000);
    if (action === 'ah') return await localMcBot.getAh(player, timeoutMs || 15000);
    if (action === 'online') return await localMcBot.getOnline(player, timeoutMs || 15000);
    if (action === 'leaderboard' || action === 'lb') return await localMcBot.getLeaderboard(player, timeoutMs || 20000);
    if (action === 'bounty') return await localMcBot.getBounty(player, timeoutMs || 15000);
    throw new Error(`Hành động không hợp lệ: ${action}`);
  }

  let isRunningTask = false;
  let warnedMissingMasterUrl = false;

  while (true) {
    try {
      const masterUrl = await getEffectiveMasterUrl();
      if (!masterUrl || !masterUrl.startsWith('http')) {
        if (!warnedMissingMasterUrl) {
          warnedMissingMasterUrl = true;
          console.warn('[Satellite-Worker] ⚠️ Chưa lấy được MASTER_URL (do chưa điền MASTER_URL trong .env và chưa kết nối được MongoDB Atlas). Hãy điền MASTER_URL=https://... vào file .env hoặc bật 0.0.0.0/0 trong Network Access của MongoDB Atlas.');
        }
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
      warnedMissingMasterUrl = false;

      const pollUrl = new URL('/api/satellite/poll', masterUrl).href;
      const isPaused = Boolean(localMcBot.isPaused);
      const isOnline = Boolean(!isPaused && localMcBot.isBotOnline);
      const isReady = Boolean(!isPaused && localMcBot.isReady);
      const isBusy = Boolean(!isPaused && (!localMcBot.isReady || localMcBot.targetPlayer || isRunningTask));

      const res = await fetch(pollUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-worker-secret': WORKER_SECRET || ''
        },
        body: JSON.stringify({
          workerId: SATELLITE_WORKER_ID,
          name: SATELLITE_WORKER_NAME,
          username: localMcBot.credentials?.username || 'N/A',
          online: isOnline,
          ready: isReady,
          busy: isBusy,
          paused: isPaused,
          targetPlayer: localMcBot.targetPlayer || null,
          proxy: localMcBot.getProxyInfo ? localMcBot.getProxyInfo() : null
        })
      });

      if (!res.ok) {
        await new Promise(r => setTimeout(r, 4000));
        continue;
      }

      const data = await res.json().catch(() => ({}));

      // 0a. Nếu Master gửi lệnh Bật / Tắt kết nối Minecraft Bot (tiến trình Satellite Worker vẫn giữ nguyên vòng lặp Poll)
      if (data.command === 'set_bot_power') {
        const targetEnabled = Boolean(data.enabled);
        localMcBot.setBotEnabled(
          targetEnabled,
          data.reason || (targetEnabled ? 'Lệnh BẬT Bot từ Master' : 'Lệnh TẮT Bot từ Master')
        );
        await new Promise(r => setTimeout(r, 800));
        continue;
      }

      if (typeof data.botEnabled === 'boolean') {
        if (!data.botEnabled && !localMcBot.isPaused) {
          localMcBot.setBotEnabled(false, 'Đồng bộ trạng thái TẠM TẮT từ Master');
          await new Promise(r => setTimeout(r, 800));
          continue;
        } else if (data.botEnabled && localMcBot.isPaused) {
          localMcBot.setBotEnabled(true, 'Đồng bộ trạng thái BẬT từ Master');
          await new Promise(r => setTimeout(r, 800));
          continue;
        }
      }

      // 0. Nếu Master gửi lệnh cập nhật Proxy hoặc đồng bộ ProxyConfig
      if (data.command === 'update_proxy' && data.proxyConfig) {
        applyMasterProxyConfig(data.proxyConfig, data.proxyConfig.reason || 'Lệnh cập nhật Proxy từ Master');
        await new Promise(r => setTimeout(r, 1500));
        continue;
      } else if (data.proxyConfig) {
        applyMasterProxyConfig(data.proxyConfig, 'Đồng bộ Proxy từ Master');
      }

      // 1. Nếu Master gửi lệnh restart (giữ nguyên tài khoản cũ hoặc đổi tên + mật khẩu ngẫu nhiên mới)
      if (data.command === 'restart') {
        const changeName = Boolean(data.changeName);
        const restartRes = localMcBot.restart({
          changeName,
          reason: changeName ? 'Satellite remote rename & restart request' : 'Satellite remote restart request'
        });
        if (restartRes.changeName) {
          console.log(`[Satellite-Worker] 🔄 Nhận lệnh đổi tên + restart từ Master: [${restartRes.previousUsername}] ➔ [${restartRes.username}]`);
        } else {
          console.log(`[Satellite-Worker] 🔄 Nhận lệnh restart từ Master. Giữ nguyên tài khoản cũ: [${restartRes.username}]`);
        }
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }

      // 2. Nếu Master giao tác vụ
      if (data.task && data.task.taskId) {
        const { taskId, action, player, timeoutMs } = data.task;
        console.log(`[Satellite-Worker] 🚀 Nhận tác vụ #${taskId}: [${action}] cho "${player}" từ Master...`);
        isRunningTask = true;

        (async () => {
          let taskSuccess = false;
          let taskResult = null;
          let taskError = '';

          try {
            taskResult = await executeLocalTask(action, player, timeoutMs);
            taskSuccess = true;
          } catch (err) {
            taskError = err.message;
          } finally {
            isRunningTask = false;
          }

          try {
            const resultUrl = new URL('/api/satellite/result', masterUrl).href;
            await fetch(resultUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-worker-secret': WORKER_SECRET || ''
              },
              body: JSON.stringify({
                taskId,
                workerId: SATELLITE_WORKER_ID,
                success: taskSuccess,
                result: taskResult,
                error: taskError
              })
            });
          } catch (postErr) {
            console.error(`[Satellite-Worker] ❌ Lỗi gửi kết quả tác vụ #${taskId} về Master:`, postErr.message);
          }
        })();

        // Đợi ngắn rồi tiếp tục poll trạng thái bận
        await new Promise(r => setTimeout(r, 500));
        continue;
      }

      // Nhịp nghỉ 2.5s an toàn giữa các chu kỳ Poll khi rảnh hoặc chưa sẵn sàng để giữ CPU luôn ở mức thấp
      await new Promise(r => setTimeout(r, 2500));
    } catch (err) {
      await new Promise(r => setTimeout(r, 4000));
    }
  }
}

// Khởi tạo Queue Dispatcher sớm cho Master / Standalone
let queueDispatcher = null;
if (BOT_ROLE === 'master' || BOT_ROLE === 'standalone') {
  queueDispatcher = new QueueDispatcher();
  if (BOT_ROLE === 'master' && masterElection) {
    queueDispatcher.setLeadershipCheck(() => Boolean(masterElection.isLeader));
  }
  if (localMcBot) {
    queueDispatcher.setLocalBot(localMcBot);
  }
}

// Tự động đồng bộ Master URL tới Google Apps Script Keep-Alive
async function syncMasterKeepalive() {
  if (BOT_ROLE !== 'master' && BOT_ROLE !== 'standalone') return;
  try {
    const masterUrl = (await getSystemConfig('master_url', null)) || process.env.RENDER_EXTERNAL_URL || process.env.MASTER_URL || '';
    if (masterUrl && masterUrl.startsWith('http')) {
      await renderManager.notifyGoogleAppsScript('add', masterUrl, { isMaster: true });
    }
  } catch (err) {
    console.warn('[KeepAlive] Không thể tự động đồng bộ Master URL với Google Apps Script:', err.message);
  }
}

// Kết nối MongoDB tập trung sớm và nạp Worker (Tự động bỏ qua cổng 27017 trên Wispbyte Worker để tránh bị firewall chặn)
const shouldSkipMongoOnWispbyte = IS_WISPBYTE_CONTAINER && BOT_ROLE === 'worker' && process.env.ENABLE_MONGO_ON_WISPBYTE !== 'true';

if (shouldSkipMongoOnWispbyte) {
  console.log('[Satellite-Worker] ℹ️ Đang chạy trên Wispbyte Container: Bỏ qua kết nối cổng 27017 MongoDB, sử dụng kết nối HTTPS (cổng 443) trực tiếp tới Master.');
  skinHelper.initSkinHelper({ skipMongo: true }).catch(() => {});
  startSatelliteClientLoop().catch(err => console.error('[Satellite-Worker] Lỗi vòng lặp:', err.message));
} else {
  connectMongo().then(async (connected) => {
    skinHelper.initSkinHelper().catch(e => console.warn('[SkinHelper] Lỗi khởi tạo:', e.message));
    if (itemHelper) {
      itemHelper.initWorthCache().catch(e => console.warn('[ItemHelper] Lỗi nạp giá /worth:', e.message));
    }
    if (connected) {
      if (localMcBot) {
        if (!hasInitialSavedCreds) {
          const mongoCreds = await getSystemConfig(WORKER_CRED_CONFIG_KEY, null);
          if (mongoCreds && mongoCreds.username && mongoCreds.password) {
            localMcBot.credentials.username = mongoCreds.username;
            localMcBot.credentials.password = mongoCreds.password;
            saveBotCredentials(localMcBot.credentials, false);
            console.log(`[Worker] ♻️ Đã đồng bộ khôi phục tài khoản Bot từ MongoDB: [${mongoCreds.username}]`);
            if (localMcBot.bot) {
              localMcBot.bot.end('Sync credentials from MongoDB');
            }
          } else {
            saveBotCredentials(localMcBot.credentials, true);
          }
        } else {
          saveBotCredentials(localMcBot.credentials, true);
        }
      }
      if (configHelper) {
        await configHelper.syncFromMongo();
        const syncedMaintenance = configHelper.getMaintenanceState();
        global.isBotMaintenance = syncedMaintenance.isBotMaintenance;
        global.maintenanceMessage = syncedMaintenance.maintenanceMessage;
        syncTrackerSchedulerState(queueDispatcher);
      }
      if (banHelper) {
        await banHelper.syncFromMongo();
        banHelper.startAutoSync();
      }
      syncMasterKeepalive().catch(() => {});
    }
    if (banHelper) {
      banHelper.startAutoSync();
    }
    if (queueDispatcher) {
      await queueDispatcher.initWorkers();
    }
    startSatelliteClientLoop().catch(err => console.error('[Satellite-Worker] Lỗi vòng lặp:', err.message));
  }).catch(async (err) => {
    console.warn('[MongoHelper] Lỗi khởi tạo MongoDB ban đầu:', err.message);
    skinHelper.initSkinHelper({ skipMongo: true }).catch(() => {});
    if (queueDispatcher) {
      await queueDispatcher.initWorkers().catch(() => {});
    }
    startSatelliteClientLoop().catch(e => console.error('[Satellite-Worker] Lỗi vòng lặp:', e.message));
  });
}

// Bộ lắng nghe lệnh trực tiếp từ Console (Hỗ trợ gõ /tatchat, /batchat, /restart trên Wispbyte Console)
if (process.stdin && typeof process.stdin.on === 'function') {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (rawInput) => {
    const input = String(rawInput || '').trim();
    if (!input) return;
    const lower = input.toLowerCase();

    if (lower === '/tatchat' || lower === 'tatchat') {
      if (localMcBot) {
        localMcBot.showChatLog = !localMcBot.showChatLog;
        console.log(`[Console] ${localMcBot.showChatLog ? '🔊 Đã BẬT' : '🔇 Đã TẮT'} hiển thị tin nhắn [MC-Bot Chat] trên Console.`);
      }
      return;
    }

    if (lower === '/batchat' || lower === 'batchat') {
      if (localMcBot) {
        localMcBot.showChatLog = true;
        console.log('[Console] 🔊 Đã BẬT hiển thị tin nhắn [MC-Bot Chat] trên Console.');
      }
      return;
    }

    if (lower === '/restart' || lower === 'restart' || lower === '/restart keep' || lower === 'restart keep') {
      if (localMcBot) {
        const restartRes = localMcBot.restart({ changeName: false, reason: 'Console manual restart' });
        console.log(`[Console] 🔄 Đang khởi động lại kết nối Minecraft Bot (giữ nguyên tài khoản [${restartRes.username}])...`);
      }
      return;
    }

    if (lower === '/resetacc' || lower === 'resetacc' || lower === '/restart rename' || lower === 'restart rename') {
      if (localMcBot) {
        const restartRes = localMcBot.restart({ changeName: true, reason: 'Console manual resetacc' });
        console.log(`[Console] 🆕 Đã tạo tài khoản mới và lưu lại: [${restartRes.previousUsername}] ➔ [${restartRes.username}]...`);
      }
      return;
    }

    if (lower === '/stopbot' || lower === 'stopbot' || lower === '/tatbot' || lower === 'tatbot') {
      if (localMcBot) {
        const stopRes = localMcBot.stopBot('Console manual stopbot');
        console.log(`[Console] ⏸️ Đã TẮT kết nối Minecraft Bot [${stopRes.username}] khỏi server (Worker vẫn đang chạy).`);
      }
      return;
    }

    if (lower === '/startbot' || lower === 'startbot' || lower === '/batbot' || lower === 'batbot') {
      if (localMcBot) {
        const startRes = localMcBot.startBot('Console manual startbot');
        console.log(`[Console] ▶️ Đã BẬT lại kết nối Minecraft Bot [${startRes.username}] vào server.`);
      }
      return;
    }

    if (lower === '/proxy' || lower === 'proxy') {
      if (localMcBot && localMcBot.getProxyInfo) {
        const info = localMcBot.getProxyInfo();
        console.log(`[Console] 🌐 Proxy hiện tại: ${info.enabled ? info.maskedUrl : 'Trực tiếp (Không dùng Proxy)'}${info.lastError ? ` | Lỗi gần nhất: ${info.lastError}` : ''}`);
      }
      return;
    }

    // Cho phép gõ lệnh trực tiếp vào game nếu bắt đầu bằng dấu /
    if (input.startsWith('/') && localMcBot && localMcBot.bot && localMcBot.isBotOnline) {
      console.log(`[Console] 💬 Gửi lệnh vào game: ${input}`);
      localMcBot.bot.chat(input);
    }
  });
}

// 2. Khởi tạo HTTP Server (Health Check cho Render & Worker API endpoints & Dashboard Web UI)
const PORT = parseInt(process.env.SERVER_PORT || process.env.PORT) || 3000;
const HOST = '0.0.0.0';

// Bộ nhớ đệm giới hạn IP (Rate Limiter)
const ipRateLimitMap = new Map();

// Tự động dọn dẹp bộ nhớ đệm IP mỗi 10 giây
setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of ipRateLimitMap.entries()) {
    if (now - data.startTime > 10000) {
      ipRateLimitMap.delete(ip);
    }
  }
}, 10000);

const server = http.createServer(async (req, res) => {

  // --- IP Rate Limiting (Chống Spam/DDoS Lớp 7) ---
  const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  const authSecret = req.headers['x-worker-secret'];
  
  // NẾU CÓ KHÓA BÍ MẬT HỢP LỆ (TỪ MASTER GỬI TỚI) -> BỎ QUA RATE LIMIT
  const isMaster = WORKER_SECRET && authSecret === WORKER_SECRET;

  if (clientIp && !isMaster) {
    const now = Date.now();
    let rateData = ipRateLimitMap.get(clientIp);
    
    if (!rateData) {
      rateData = { count: 1, startTime: now };
      ipRateLimitMap.set(clientIp, rateData);
    } else {
      if (now - rateData.startTime < 10000) { // Khung thời gian: 10 giây
        rateData.count++;
        if (rateData.count > 20) { // Giới hạn: Tối đa 20 requests / 10 giây
          res.writeHead(429, { 'Content-Type': 'text/plain' });
          return res.end('429 Too Many Requests: Bạn đang spam quá nhanh!');
        }
      } else {
        // Hết khung 10s, reset lại bộ đếm
        rateData.count = 1;
        rateData.startTime = now;
      }
    }
  }
  // --- Kết thúc Rate Limiting ---

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Endpoint kiểm tra Health Check
  if (url.pathname === '/health' || (BOT_ROLE === 'worker' && url.pathname === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    const isPaused = localMcBot ? Boolean(localMcBot.isPaused) : false;
    const isOnline = localMcBot ? (!isPaused && localMcBot.isBotOnline) : true;
    const isReady = localMcBot ? (!isPaused && localMcBot.isReady) : true;
    const isBusy = localMcBot ? (!isPaused && (!localMcBot.isReady || !!localMcBot.targetPlayer)) : false;

    const healthStatus = {
      status: 'OK',
      role: BOT_ROLE,
      online: isOnline,
      ready: isReady,
      busy: isBusy,
      paused: isPaused,
      username: localMcBot ? localMcBot.credentials.username : 'NoLocalBot',
      proxy: localMcBot && localMcBot.getProxyInfo ? localMcBot.getProxyInfo() : null,
      isLeader: BOT_ROLE === 'master' ? masterElection.isLeader : (BOT_ROLE === 'standalone' ? true : undefined),
      masterInstanceId: BOT_ROLE === 'master' ? masterElection.instanceId : undefined,
      timestamp: new Date().toISOString()
    };
    return res.end(JSON.stringify(healthStatus));
  }

  // Endpoint API Bật / Tắt kết nối Minecraft Bot cho Remote Worker (Master đẩy xuống)
  if (url.pathname === '/api/bot-power' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }

    if (!localMcBot) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không chạy Local Worker' }));
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const enabled = Boolean(payload.enabled);
        const powerRes = localMcBot.setBotEnabled(
          enabled,
          payload.reason || (enabled ? 'Lệnh BẬT Bot từ Master' : 'Lệnh TẮT Bot từ Master')
        );
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({
          success: true,
          enabled: !powerRes.paused,
          paused: Boolean(powerRes.paused),
          username: powerRes.username || localMcBot.credentials?.username || ''
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint API cập nhật Proxy động cho Worker Node từ xa (Master đẩy xuống)
  if (url.pathname === '/api/proxy' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }

    if (!localMcBot) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không chạy Local Worker' }));
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const changed = applyMasterProxyConfig(payload, payload.reason || 'Cập nhật Proxy từ Master');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: true,
          changed,
          proxy: localMcBot.getProxyInfo()
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint API cho Remote Worker tự kéo cấu hình Proxy từ Master khi mới khởi động
  if (url.pathname === '/api/worker/proxy-config' && req.method === 'GET') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }
    if (!queueDispatcher || !proxyManager) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không quản lý Proxy' }));
    }

    if (BOT_ROLE === 'master' && !masterElection.isLeader) {
      await proxyManager.reloadFromDb().catch(() => {});
      await queueDispatcher.loadDisabledWorkerKeys().catch(() => {});
    }
    const qUrl = url.searchParams.get('workerUrl') || '';
    const qId = url.searchParams.get('workerId') || '';
    const qName = url.searchParams.get('workerName') || '';
    const qType = url.searchParams.get('workerType') || '';
    const target = await queueDispatcher.resolveWorkerTarget(qId || qUrl);
    const workerKey = target ? target.workerKey : (qId || qUrl || 'remote_unknown');
    const botEnabled = queueDispatcher.isWorkerEnabled(workerKey, target?.worker || null);
    const proxyConfig = proxyManager.getProxyForWorker(workerKey, {
      name: target?.name || qName || qUrl || workerKey,
      type: target?.type || qType || 'remote'
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ success: true, workerKey, botEnabled, proxyConfig }));
  }

  // Endpoint API nhận báo cáo lỗi Proxy / IP Limit từ Worker để tự động xoay sang Proxy khác trong Pool
  if (url.pathname === '/api/worker-proxy-issue' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }
    if (!queueDispatcher || !proxyManager) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không quản lý Proxy' }));
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const target = await queueDispatcher.resolveWorkerTarget(payload.workerId || payload.workerUrl || payload.name);
        const workerKey = target
          ? target.workerKey
          : (payload.workerId || payload.workerUrl || 'worker_unknown');
        const workerName = target?.name || payload.name || workerKey;

        const rotRes = await proxyManager.reportWorkerProxyIssue(workerKey, {
          proxyId: payload.proxyId || null,
          reason: payload.reason || '',
          type: payload.type || 'proxy_error',
          meta: { name: workerName, type: target?.type || (payload.isSatellite ? 'satellite' : 'remote') }
        });

        // Nếu đang ở chế độ SHARED và proxy chung vừa đổi -> đồng bộ luôn các worker khác
        if (rotRes.rotated && proxyManager.getSettings().mode === 'shared') {
          queueDispatcher.syncAllWorkersProxy(`Auto-Rotate Shared (${payload.type || 'proxy_error'})`).catch(() => {});
        }

        // Gửi thông báo Admin ngắn gọn nếu xoay thành công
        if (rotRes.rotated && global.globalDiscordClient && ADMIN_ID) {
          try {
            const adminUser = await global.globalDiscordClient.users.fetch(ADMIN_ID);
            if (adminUser) {
              adminUser.send(
                `🔄 **[Auto-Rotate Proxy]** Worker **${workerName}** vừa tự động đổi Proxy do \`${payload.type || 'proxy_error'}\`\n` +
                `• Lý do: \`${payload.reason || 'N/A'}\`\n` +
                `• Proxy cũ: \`${rotRes.previousMaskedUrl || 'N/A'}\`\n` +
                `• Proxy mới: \`${rotRes.nextProxy?.maskedUrl || 'N/A'}\``
              ).catch(() => {});
            }
          } catch (e) {}
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: true,
          rotated: Boolean(rotRes.rotated),
          nextProxy: rotRes.nextProxy ? { id: rotRes.nextProxy.id, maskedUrl: rotRes.nextProxy.maskedUrl } : null,
          proxyConfig: rotRes.proxyConfig
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint API restart dành cho Worker Node từ xa
  if (url.pathname === '/api/restart' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }

    if (!localMcBot) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không chạy Local Worker' }));
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      let payload = {};
      if (body && body.trim()) {
        try {
          payload = JSON.parse(body);
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: 'Dữ liệu JSON không hợp lệ' }));
        }
      }

      const changeName = Boolean(payload && payload.changeName);
      const restartRes = localMcBot.restart({
        changeName,
        reason: changeName ? 'Remote rename & restart request' : 'Remote restart request'
      });

      if (restartRes.changeName) {
        console.log(`[Worker] 🔄 Nhận lệnh đổi tên + restart từ Master: [${restartRes.previousUsername}] ➔ [${restartRes.username}]`);
      } else {
        console.log(`[Worker] 🔄 Nhận lệnh restart từ xa từ Master. Giữ nguyên tài khoản cũ: [${restartRes.username}]`);
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        success: true,
        changeName: restartRes.changeName,
        previousUsername: restartRes.previousUsername,
        username: restartRes.username,
        message: restartRes.changeName
          ? 'Đã đổi tài khoản ngẫu nhiên mới và nhận lệnh restart thành công'
          : 'Đã nhận lệnh restart thành công (giữ nguyên tài khoản cũ)'
      }));
    });
    return;
  }

  // Endpoint API nhận thông báo (từ Worker gửi về Master)
  if (url.pathname === '/api/notify' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { message } = payload;
        if (!message) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Thiếu nội dung message' }));
        }
        if (!global.globalDiscordClient || !global.globalDiscordClient.isReady()) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, standby: true, error: 'Master Discord client chưa sẵn sàng hoặc đang ở chế độ Standby' }));
        }
        if (ADMIN_ID) {
          try {
            const adminUser = await global.globalDiscordClient.users.fetch(ADMIN_ID);
            if (adminUser) await safeSend(adminUser, message);
          } catch (e) {
            console.error('Không thể gửi DM notify:', e.message);
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: e.message }));
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint API nhận báo cáo Worker bị giới hạn IP / Ban IP -> Kích hoạt xoay Worker trên Render
  if (url.pathname === '/api/worker-ip-limit' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { username, reason, workerUrl, accountId, serviceId } = payload;
        console.warn(`[Master API] 🚨 Nhận báo cáo IP Limit từ Worker [${username || 'N/A'}] (Account: ${accountId || 'N/A'}, Service: ${serviceId || 'N/A'}, URL: ${workerUrl || 'N/A'}): ${reason}`);
        
        // Kích hoạt tiến trình Xoay Render Worker bất đồng bộ
        renderManager.rotateWorker({
          accountId,
          serviceId,
          workerUrl,
          reason,
          username,
          queueDispatcher,
          discordClient: global.globalDiscordClient,
          adminId: ADMIN_ID
        }).then(result => {
          console.log('[Master API] Kết quả xoay Render Worker:', result);
        }).catch(err => {
          console.error('[Master API] Lỗi khi xoay Render Worker:', err.message);
        });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: true,
          message: 'Đã nhận báo cáo giới hạn IP và bắt đầu tiến trình xoay Worker.'
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint API dành cho Satellite Worker (Wispbyte): Poll tác vụ & gửi Heartbeat
  if (url.pathname === '/api/satellite/poll' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }

    if (!queueDispatcher) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không chạy QueueDispatcher' }));
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const pollResponse = await queueDispatcher.handleSatellitePoll(payload, 12000);
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(pollResponse));
        }
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      }
    });
    return;
  }

  // Endpoint API dành cho Satellite Worker (Wispbyte): Gửi trả kết quả thực thi tác vụ
  if (url.pathname === '/api/satellite/result' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }

    if (!queueDispatcher) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, error: 'Node này không chạy QueueDispatcher' }));
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const out = queueDispatcher.resolveSatelliteTask(payload);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, ...out }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint API thực thi lệnh dành cho Worker Node
  if (url.pathname === '/api/execute' && req.method === 'POST') {
    if (WORKER_SECRET) {
      const authHeader = req.headers['x-worker-secret'];
      if (authHeader !== WORKER_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Unauthorized: Sai WORKER_SECRET' }));
      }
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const { action, player, timeoutMs } = payload;

        if (localMcBot && localMcBot.isPaused) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: 'Worker đang ở chế độ TẠM TẮT Bot (ngắt kết nối khỏi server)' }));
        }

        if (!localMcBot || !localMcBot.isBotOnline || !localMcBot.isReady) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Worker Minecraft Bot chưa sẵn sàng (đang kết nối hoặc AFK setup)' }));
        }

        if (localMcBot.targetPlayer) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Worker Minecraft Bot đang bận' }));
        }

        let result;
        if (action === 'stats') {
          result = await localMcBot.getStats(player, timeoutMs || 15000);
        } else if (action === 'bal') {
          result = await localMcBot.getBalance(player, timeoutMs || 15000);
        } else if (action === 'order') {
          result = await localMcBot.getOrder(player, timeoutMs || 15000);
        } else if (action === 'ah') {
          result = await localMcBot.getAh(player, timeoutMs || 15000);
        } else if (action === 'online') {
          result = await localMcBot.getOnline(player, timeoutMs || 15000);
        } else if (action === 'leaderboard' || action === 'lb') {
          result = await localMcBot.getLeaderboard(player, timeoutMs || 20000);
        } else if (action === 'bounty') {
          result = await localMcBot.getBounty(player, timeoutMs || 15000);
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Hành động không hợp lệ' }));
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // 2. Phục vụ Web UI Dashboard & Dashboard REST API nếu là Master hoặc Standalone
  if (BOT_ROLE === 'master' || BOT_ROLE === 'standalone') {
    try {
      const handled = await handleDashboardRequest(req, res, {
        queueDispatcher,
        discordClient: global.globalDiscordClient,
        runCheckCycle: () => {
          if (configHelper && !configHelper.isTrackerEnabled()) {
            return Promise.reject(new Error('Tính năng theo dõi số dư hiện đang TẮT'));
          }
          if (typeof global.runTrackerCheckCycle === 'function') {
            return global.runTrackerCheckCycle();
          }
          return Promise.reject(new Error('Tiến trình kiểm tra chưa khởi động'));
        }
      });
      if (handled) return;
    } catch (err) {
      console.error('[DashboardHandler] Lỗi xử lý request:', err.message);
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ success: false, error: 'Endpoint không tồn tại' }));
});

server.listen(PORT, HOST, () => {
  console.log(`[HTTP-Server] Đang lắng nghe trên ${HOST}:${PORT} (${BOT_ROLE.toUpperCase()}).`);
  setTimeout(() => {
    syncMasterKeepalive().catch(() => {});
  }, 3000);
});

let isDiscordClientReady = false;

/**
 * Dừng tiến trình kiểm tra số dư định kỳ nếu đang chạy
 */
function stopTrackerScheduler() {
  if (global.trackerSchedulerInstance && global.trackerSchedulerInstance.timer) {
    clearInterval(global.trackerSchedulerInstance.timer);
    console.log('[TrackerScheduler] ⏹️ Đã dừng tiến trình theo dõi số dư định kỳ.');
  }
  global.trackerSchedulerInstance = null;
  global.runTrackerCheckCycle = null;
}

/**
 * Đồng bộ trạng thái bật/tắt của Tracker Scheduler theo cấu hình hiện tại
 */
function syncTrackerSchedulerState(qd, forceStart = false) {
  if (BOT_ROLE === 'worker') return;
  const isEnabled = configHelper ? configHelper.isTrackerEnabled() : true;
  const isNodeActive = BOT_ROLE === 'standalone'
    ? (isDiscordClientReady || forceStart)
    : (BOT_ROLE === 'master' && Boolean(masterElection && masterElection.isLeader));

  if (!isEnabled) {
    stopTrackerScheduler();
    return;
  }

  if (isNodeActive && !global.trackerSchedulerInstance && qd) {
    global.trackerSchedulerInstance = startTrackerScheduler(qd);
    global.runTrackerCheckCycle = global.trackerSchedulerInstance?.runCheckCycle || null;
  }
}

/**
 * Tiến trình kiểm tra định kỳ số dư toàn bộ người chơi đang được theo dõi
 * Chạy mỗi 1 giờ trên Master Node
 */
function startTrackerScheduler(queueDispatcher) {
  if (configHelper && !configHelper.isTrackerEnabled()) {
    console.log('[TrackerScheduler] ⏸️ Tính năng theo dõi số dư đang TẮT. Không khởi tạo lịch kiểm tra định kỳ.');
    return null;
  }

  const ONE_HOUR_MS = 60 * 60 * 1000;
  const intervalMs = parseInt(process.env.TRACKER_INTERVAL_MS) || ONE_HOUR_MS;

  console.log(`[TrackerScheduler] ⏱️ Đã kích hoạt tiến trình theo dõi số dư (Chu kỳ: ${intervalMs / 1000}s/lần)...`);

  let isChecking = false;

  function renderProgressBar(completed, total, barLen = 10) {
    if (total === 0) return '░'.repeat(barLen);
    const ratio = Math.min(1, Math.max(0, completed / total));
    const filled = Math.round(ratio * barLen);
    const empty = Math.max(0, barLen - filled);
    return '▓'.repeat(filled) + '░'.repeat(empty);
  }

  function formatProgressText(completed, total, success, fail, lastRecord = null) {
    const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
    const bar = renderProgressBar(completed, total, 10);
    const barrierEmoji = getCustomEmoji('barrier');
    let text = `🔄 **Đang kiểm tra số dư định kỳ cho các tài khoản theo dõi...**\n` +
      `📊 Tiến độ: \`[ ${bar} ]\` **${completed}/${total}** (${percent}%)\n` +
      `• Thành công: **${success}** ✅ | Thất bại: **${fail}** ${barrierEmoji}`;
    if (lastRecord && lastRecord.player) {
      const statusIcon = lastRecord.success ? '✅' : barrierEmoji;
      text += `\n• Vừa kiểm tra: **${lastRecord.player}** ${statusIcon} *(Worker: ${lastRecord.worker || 'Local'})*`;
    }
    return text;
  }

  async function runCheckCycle(targetContext = null) {
    let targetChannel = null;
    let statusMsg = null;
    let targetInteraction = null;

    if (targetContext) {
      if (typeof targetContext.send === 'function') {
        targetChannel = targetContext;
      } else if (targetContext.isCommand || targetContext.isButton || (targetContext.user && targetContext.editReply)) {
        targetInteraction = targetContext;
        targetChannel = targetContext.channel;
      } else if (typeof targetContext === 'object') {
        targetChannel = targetContext.channel || null;
        statusMsg = targetContext.message || null;
        targetInteraction = targetContext.interaction || null;
      }
    }

    if (configHelper && !configHelper.isTrackerEnabled()) {
      const barrierEmoji = getCustomEmoji('barrier');
      const disabledMsg = `${barrierEmoji} Tính năng theo dõi số dư hiện đang **TẮT**. Vui lòng dùng \`!tracker on\` để bật lại trước khi kiểm tra.`;
      console.log('[TrackerScheduler] ⏸️ Bỏ qua chu kỳ kiểm tra vì tính năng theo dõi đang TẮT.');
      if (targetInteraction) {
        await targetInteraction.editReply({ content: disabledMsg }).catch(() => {});
      } else if (statusMsg) {
        await statusMsg.edit(disabledMsg).catch(() => {});
      } else if (targetChannel) {
        await safeSend(targetChannel, disabledMsg).catch(() => {});
      }
      return;
    }

    if (isChecking) {
      const barrierEmoji = getCustomEmoji('barrier');
      const runningMsg = `${barrierEmoji} Tiến trình kiểm tra số dư hiện đang chạy, vui lòng đợi hoàn tất chu kỳ này.`;
      console.log(`[TrackerScheduler] ${runningMsg}`);
      if (targetInteraction) {
        await targetInteraction.editReply({ content: runningMsg }).catch(() => {});
      } else if (statusMsg) {
        await statusMsg.edit(runningMsg).catch(() => {});
      } else if (targetChannel) {
        await safeSend(targetChannel, runningMsg).catch(() => {});
      }
      return;
    }

    isChecking = true;
    const startTime = Date.now();
    let completedCount = 0;
    let successCount = 0;
    let failCount = 0;

    let lastEditTime = 0;
    let editTimer = null;
    let pendingText = null;

    const updateProgress = async (text, force = false) => {
      pendingText = text;
      const now = Date.now();
      if (force || now - lastEditTime >= 1500) {
        if (editTimer) {
          clearTimeout(editTimer);
          editTimer = null;
        }
        lastEditTime = now;
        const content = pendingText;
        pendingText = null;
        try {
          if (statusMsg) {
            await statusMsg.edit(content).catch(() => {});
          }
          if (targetInteraction) {
            await targetInteraction.editReply({ content }).catch(() => {});
          }
        } catch (e) {
          // ignore
        }
      } else if (!editTimer) {
        editTimer = setTimeout(() => {
          editTimer = null;
          updateProgress(pendingText, true);
        }, 1500 - (now - lastEditTime));
      }
    };

    try {
      const trackedPlayers = await trackerHelper.getAllTrackedPlayers();
      if (!trackedPlayers || trackedPlayers.length === 0) {
        const emptyMsg = 'ℹ️ Hiện chưa có người chơi nào trong danh sách theo dõi.';
        if (targetInteraction) {
          await targetInteraction.editReply({ content: emptyMsg }).catch(() => {});
        } else if (statusMsg) {
          await statusMsg.edit(emptyMsg).catch(() => {});
        } else if (targetChannel) {
          await safeSend(targetChannel, emptyMsg).catch(() => {});
        }
        return;
      }

      console.log(`[TrackerScheduler] 🔄 Bắt đầu chu kỳ kiểm tra số dư định kỳ cho ${trackedPlayers.length} người chơi: [${trackedPlayers.join(', ')}]`);

      // Gửi tin nhắn khởi tạo nếu chưa có
      if (!statusMsg && !targetInteraction && targetChannel) {
        statusMsg = await safeSend(targetChannel, formatProgressText(0, trackedPlayers.length, 0, 0)).catch(() => null);
      } else {
        await updateProgress(formatProgressText(0, trackedPlayers.length, 0, 0), true);
      }

      // Callback lưu số dư và cập nhật tiến trình ngay khi 1 player hoàn thành
      const handlePlayerRecord = async (record) => {
        completedCount++;
        if (record.success && record.result) {
          successCount++;
          const rawBal = record.result;
          const balStr = (rawBal && typeof rawBal === 'object' && rawBal.balance) ? rawBal.balance : String(rawBal || '');
          let cleanVal = balStr;
          if (cleanVal && cleanVal.includes('$')) {
            const dollarIndex = cleanVal.indexOf('$');
            cleanVal = cleanVal.substring(dollarIndex).replace(/balance/gi, '').trim();
          }

          if (cleanVal) {
            await trackerHelper.addBalanceRecord(record.player, cleanVal);
            console.log(`[TrackerScheduler] ✅ [${record.worker}] Đã lưu số dư mới cho "${record.player}": ${cleanVal}`);
          }
        } else {
          failCount++;
        }

        // Cập nhật tiến trình thời gian thực
        updateProgress(formatProgressText(completedCount, trackedPlayers.length, successCount, failCount, record));
      };

      // Phân bổ trải đều người chơi cho các Worker chạy song song
      const batchResult = await queueDispatcher.dispatchBatchTasks(
        'bal',
        trackedPlayers,
        BOT_CHECK_TIMEOUT,
        3000, // delay 3 giây an toàn giữa các lệnh trên cùng 1 worker để tránh spam KingMC
        handlePlayerRecord
      );

      const durationSec = Math.round((Date.now() - startTime) / 1000);
      console.log(`[TrackerScheduler] 🏁 Hoàn thành chu kỳ kiểm tra số dư định kỳ (${successCount} thành công, ${failCount} thất bại qua ${batchResult.workerCount} workers).`);

      const barrierEmoji = getCustomEmoji('barrier');
      const summaryText = `🏁 **Đã hoàn thành chu kỳ kiểm tra số dư định kỳ:**\n` +
        `• Tổng số người chơi: **${batchResult.total}**\n` +
        `• Thành công: **${successCount}** ✅\n` +
        `• Thất bại / Timeout: **${failCount}** ${barrierEmoji}\n` +
        `• Số Worker tham gia: **${batchResult.workerCount}** (${batchResult.workers.join(', ')})\n` +
        `• Thời gian thực hiện: **${durationSec}s**`;

      await updateProgress(summaryText, true);

      // Nếu chỉ có targetChannel thuần túy không gửi được statusMsg từ đầu, gửi tin nhắn tổng kết
      if (!statusMsg && !targetInteraction && targetChannel) {
        await safeSend(targetChannel, summaryText).catch(() => {});
      }
    } catch (cycleErr) {
      console.error('[TrackerScheduler] Lỗi trong chu kỳ kiểm tra:', cycleErr.message);
      const errText = `❌ Đã xảy ra lỗi trong chu kỳ kiểm tra: \`${cycleErr.message}\``;
      await updateProgress(errText, true);
      if (!statusMsg && !targetInteraction && targetChannel) {
        await safeSend(targetChannel, errText).catch(() => {});
      }
    } finally {
      if (editTimer) {
        clearTimeout(editTimer);
        editTimer = null;
      }
      isChecking = false;
    }
  }

  // Khởi chạy vòng lặp setInterval
  const timer = setInterval(runCheckCycle, intervalMs);
  global.runTrackerCheckCycle = runCheckCycle;

  return { runCheckCycle, timer };
}

// 3. Khởi tạo Discord Client (Nếu ở chế độ 'master' hoặc 'standalone')
if (BOT_ROLE === 'master' || BOT_ROLE === 'standalone') {
  const ENABLE_MESSAGE_CONTENT_INTENT = process.env.ENABLE_MESSAGE_CONTENT_INTENT !== 'false';
  const clientIntents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages
  ];
  if (ENABLE_MESSAGE_CONTENT_INTENT) {
    clientIntents.push(GatewayIntentBits.MessageContent);
  }

  const client = new Client({
    intents: clientIntents,
    partials: [Partials.Channel, Partials.Message, Partials.User],
    rest: {
      timeout: 15000,
      retries: 2,
      // Từ chối ngay nếu Discord yêu cầu chờ rate-limit quá 10 giây để tránh treo hàng đợi
      rejectOnRateLimit: (rateLimitData) => {
        const waitMs = Number(rateLimitData?.retryAfter || rateLimitData?.timeToReset || 0);
        return waitMs > 10000;
      }
    }
  });

  // Cơ chế tự động fallback nếu Discord thu hồi MessageContent Intent (lỗi Gateway 4014)
  const rawLogin = client.login.bind(client);
  let lastLoginToken = DISCORD_TOKEN;
  let recoveryPromise = null;
  let activeLoginCount = 0;

  const isDisallowedIntentError = (err) => {
    if (!err) return false;
    if (err.code === 4014) return true;
    const msg = String(err.message || err);
    return /disallowed intent|4014/i.test(msg);
  };

  const resetClientWebSocketForRelogin = async () => {
    const wsManager = client.ws;
    if (!wsManager) return;
    const oldWs = wsManager._ws;
    await wsManager.destroy().catch(() => {});
    if (oldWs && typeof oldWs.removeAllListeners === 'function') {
      oldWs.removeAllListeners();
      // Ngăn unhandled 'error' event nếu socket cũ còn bắn sự kiện muộn sau khi hủy
      oldWs.on('error', () => {});
    }
    // discord.js WebSocketManager#destroy() không gán _ws = null và giữ destroyed = true,
    // khiến lần login() sau tái sử dụng _ws cũ (vẫn còn bitfield MessageContent) và kẹt isReady() === false.
    wsManager._ws = null;
    wsManager.destroyed = false;
    wsManager.status = Status.Idle;
    wsManager.gateway = null;
    wsManager.totalShards = undefined;
    wsManager.shards?.clear();
    if (Array.isArray(wsManager.packetQueue)) {
      wsManager.packetQueue.length = 0;
    }
    client.readyTimestamp = null;
  };

  const fallbackWithoutMessageContent = async (tokenToUse, source) => {
    if (recoveryPromise) return recoveryPromise;
    if (!client.options.intents?.has(GatewayIntentBits.MessageContent)) return null;

    recoveryPromise = (async () => {
      console.warn(
        `[Discord-Client] ⚠️ Phát hiện lỗi 4014 / Disallowed Intents (${source}). ` +
        'Tự động gỡ MessageContent Intent, reset WebSocketManager và đăng nhập lại (Slash Commands + DM vẫn hoạt động)...'
      );
      client.options.intents = client.options.intents.remove(GatewayIntentBits.MessageContent);
      await resetClientWebSocketForRelogin();
      return await rawLogin(tokenToUse || lastLoginToken || DISCORD_TOKEN);
    })();

    try {
      return await recoveryPromise;
    } finally {
      recoveryPromise = null;
    }
  };

  client.login = async (token = DISCORD_TOKEN) => {
    if (token) lastLoginToken = token;
    activeLoginCount++;
    try {
      return await rawLogin(token);
    } catch (err) {
      if (isDisallowedIntentError(err)) {
        if (recoveryPromise) return await recoveryPromise;
        if (client.options.intents?.has(GatewayIntentBits.MessageContent)) {
          return await fallbackWithoutMessageContent(token, 'login');
        }
      }
      throw err;
    } finally {
      activeLoginCount = Math.max(0, activeLoginCount - 1);
    }
  };

  client.on('shardDisconnect', (event, shardId) => {
    if (event?.code !== 4014) return;
    // Khi đang trong client.login(), để nhánh catch của client.login xử lý fallback
    // nhằm tránh race condition với Client#login -> this.destroy().
    if (activeLoginCount > 0) return;
    if (client.options.intents?.has(GatewayIntentBits.MessageContent)) {
      fallbackWithoutMessageContent(lastLoginToken, `shardDisconnect #${shardId}`).catch((err) => {
        console.error('[Discord-Client] ❌ Lỗi khi tự động đăng nhập lại sau 4014:', err?.message || err);
      });
    }
  });

  client.on('error', (err) => {
    console.error('[Discord-Client] Lỗi kết nối/Gateway:', err?.message || err);
  });

  client.on('warn', (info) => {
    console.warn('[Discord-Client] Cảnh báo:', info);
  });

  client.rest.on('rateLimited', (info) => {
    const waitMs = Number(info?.retryAfter || info?.timeToReset || 0);
    console.warn(
      `[Discord-REST] ⚠️ Bị giới hạn tốc độ (Rate Limit): ${info?.method || 'REQ'} ${info?.route || ''} ` +
      `| Chờ: ${waitMs}ms | Global: ${Boolean(info?.global)} | Scope: ${info?.scope || 'unknown'}`
    );
  });
  
  global.globalDiscordClient = client;

  // Lưu ý: Sự kiện localMcBot.on('banDetected') đã được xử lý thống nhất tại khối khởi tạo localMcBot (đẩy qua notifyAdmin cho cả Worker và Standalone, tránh gửi trùng DM).

  const commandHandler = new CommandHandler(client, queueDispatcher);
  commandHandler.loadCommands();

  // Cấu hình trạng thái hoạt động (Custom Status) cho Bot
  const BOT_PRESENCE_CONFIG = {
    status: 'online',
    activities: [
      {
        name: 'custom',
        type: ActivityType.Custom,
        state: '👑BinhLH/ Làm điều King chưa làm'
      }
    ]
  };

  let isHelpersInitialized = false;
  client.on('clientReady', async () => {
    console.log(`[Discord-Bot] Bot đã trực tuyến với tên: ${client.user.tag}`);

    try {
      client.user.setPresence(BOT_PRESENCE_CONFIG);
    } catch (presenceErr) {
      console.warn('[Discord-Bot] Lỗi thiết lập Custom Status:', presenceErr.message);
    }

    // Đăng ký Slash Commands và đồng bộ Guild trong nền (non-blocking) để bot phản hồi lệnh ngay lập tức
    setImmediate(async () => {
      await commandHandler.registerSlashCommands(DISCORD_TOKEN, CLIENT_ID, GUILD_ID).catch(e => console.warn('[Index] Lỗi đăng ký Slash Commands:', e.message));
      await syncDiscordGuilds(client).catch(e => console.warn('[Index] Lỗi đồng bộ Guild ban đầu:', e.message));
    });

    if (!isHelpersInitialized) {
      isHelpersInitialized = true;
      // Khởi tạo hệ thống lưu trữ theo dõi số dư (MongoDB / JSON)
      trackerHelper.initTracker().catch(() => {});
      // Khởi tạo hệ thống lưu trữ skin (MongoDB / JSON)
      skinHelper.initSkinHelper().catch(() => {});
      // Khởi tạo bộ nhớ đệm giá /worth cho lệnh /item (MongoDB / JSON)
      if (itemHelper) {
        itemHelper.initWorthCache().catch(() => {});
      }
    }

    // Khởi chạy tiến trình kiểm tra số dư định kỳ 1 giờ / lần (chỉ khi tính năng tracker đang BẬT)
    isDiscordClientReady = true;
    syncTrackerSchedulerState(queueDispatcher);

    // Khởi chạy bộ lập lịch tự động truy cập Wispbyte Client Panel 24h / lần cho đa tài khoản
    wispbyteManager.startWispbyteKeepAliveScheduler({
      discordClient: client,
      adminId: ADMIN_ID
    });

    // Khởi chạy bộ lập lịch gửi tin nhắn nhắc nhở gia hạn Bot-Hosting 8h00 sáng mỗi ngày
    botHostingManager.startBotHostingReminderScheduler({
      discordClient: client,
      adminId: ADMIN_ID
    });

    // Đăng ký cảnh báo Sticky DM Admin (kèm nút Nạp tiền, Gia hạn, Đổi Proxy) khi ping Proxy lỗi hoặc phục hồi
    if (proxyManager) {
      proxyManager.setAlertNotifier(async ({ event, proxy, mode, error, latency, source }) => {
        if (!ADMIN_ID || !client || (BOT_ROLE === 'master' && !masterElection.isLeader)) return;
        try {
          const payload = await proxy5stars.buildProxyAlertPayload({
            event,
            proxy,
            mode,
            error,
            latency,
            source
          });
          await proxy5stars.sendStickyAdminDm(client, ADMIN_ID, payload);
        } catch (dmErr) {
          console.warn('[ProxyMonitor] Không thể gửi Sticky DM cảnh báo Proxy cho Admin:', dmErr.message);
        }
      });

      proxyManager.startHealthMonitor({
        shouldRun: () => (BOT_ROLE !== 'master' || masterElection.isLeader) && isDiscordClientReady
      });

      proxy5stars.startAutoRenewMonitor({
        discordClient: client,
        adminId: ADMIN_ID,
        shouldRun: () => (BOT_ROLE !== 'master' || masterElection.isLeader) && isDiscordClientReady
      });
    }
  });

  // Tự động đồng bộ khi Bot tham gia hoặc rời server Discord
  client.on('guildCreate', async () => {
    await syncDiscordGuilds(client).catch(e => console.warn('[Index] Lỗi đồng bộ guildCreate:', e.message));
  });
  client.on('guildDelete', async () => {
    await syncDiscordGuilds(client).catch(e => console.warn('[Index] Lỗi đồng bộ guildDelete:', e.message));
  });

  const buildAccessDeniedPayload = (reason, guildId = null) => {
    if (reason === 'channel') return configHelper.createChannelRestrictionPayload(guildId);
    if (reason === 'role') return configHelper.createRoleRestrictionPayload(guildId);
    if (reason === 'membership') return configHelper.createMemberRestrictionPayload();
    return configHelper.createRestrictionPayload();
  };

  client.on('interactionCreate', async (interaction) => {
    // Chặn nếu là Master Node nhưng không phải Active Leader (Standby)
    if (BOT_ROLE === 'master' && !masterElection.isLeader) {
      return;
    }

    // Chặn im lặng hoàn toàn người dùng bị ban (bất kể mọi trường hợp: slash, button, menu, modal)
    if (banHelper && banHelper.isUserBanned(interaction.user?.id)) {
      return;
    }

    const isAdmin = Boolean(ADMIN_ID && interaction.user.id === ADMIN_ID);

    // Chặn Slash Commands khi bảo trì
    if (global.isBotMaintenance && interaction.isChatInputCommand()) {
       if (!isAdmin) {
          const barrierEmoji = getCustomEmoji('barrier');
          return interaction.reply({ content: `${barrierEmoji} **Bảo trì:** ${global.maintenanceMessage}`, flags: MessageFlags.Ephemeral });
       }
    }

    // Xử lý nút báo lỗi Admin
    const isReportHandled = await handleReportButtons(interaction, client);
    if (isReportHandled) return;

    // Xử lý nút bảng điều khiển Proxy5Stars trong DM Admin
    const isProxyButtonHandled = await handleProxyButtons(interaction, queueDispatcher);
    if (isProxyButtonHandled) return;

    // Kiểm tra giới hạn Kênh / Role / Máy chủ cho các nút tương tác người dùng (Tracker & Phân trang)
    if (!isAdmin && interaction.isButton()) {
      const cid = interaction.customId || '';
      if (cid.startsWith('track_') || cid.startsWith('tracker_') || cid.startsWith('page_')) {
        const access = await configHelper.evaluateAccess(client, {
          userId: interaction.user.id,
          guildId: interaction.guildId || null,
          channelId: interaction.channelId || null,
          member: interaction.member || null
        });
        if (!access.allowed) {
          const payload = buildAccessDeniedPayload(access.reason, interaction.guildId);
          return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
        }
      }
    }

    // Xử lý nút Theo dõi & Xuất biểu đồ số dư
    const isTrackerHandled = await handleTrackerButtons(interaction);
    if (isTrackerHandled) return;

    // Xử lý nút Phân trang (AH & Order) với TTL 20s
    const isPaginationHandled = await handlePaginationButtons(interaction);
    if (isPaginationHandled) return;

    // Kiểm tra giới hạn Kênh, Role & Máy chủ Discord (ngoại trừ Admin)
    if (interaction.isChatInputCommand() && !isAdmin) {
      const access = await configHelper.evaluateAccess(client, {
        userId: interaction.user.id,
        guildId: interaction.guildId || null,
        channelId: interaction.channelId || null,
        member: interaction.member || null
      });
      if (!access.allowed) {
        const payload = buildAccessDeniedPayload(access.reason, interaction.guildId);
        return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      }
    }

    // Xử lý Slash Commands
    await commandHandler.handleInteraction(interaction);
  });

  // Lắng nghe lệnh qua DM hoặc Kênh chat (Admin & User)
  client.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    // Chặn nếu là Master Node nhưng không phải Active Leader (Standby)
    if (BOT_ROLE === 'master' && !masterElection.isLeader) {
      return;
    }

    // Chặn im lặng hoàn toàn người dùng bị ban (bất kể lệnh ?, DM, AI, toán học hay ngữ cảnh nào)
    if (banHelper && banHelper.isUserBanned(message.author?.id)) {
      return;
    }

    // 1. Nhận diện ngữ cảnh & phân tích xem tin nhắn có thực sự gọi lệnh hợp lệ của Bot hay không
    const isDirectMessage = !message.guild;
    const cleanText = (message.content || '').trim();
    const isAdmin = ADMIN_ID && message.author.id === ADMIN_ID;

    const intent = detectMessageIntent(cleanText, {
      isDirectMessage,
      isAiChatEnabled: global.isAiChatEnabled === true,
      isMathExpression
    });

    // Bỏ qua hoàn toàn nếu tin nhắn không gọi lệnh hợp lệ của Bot (VD: '?', '???', '? gì vậy', tag @Bot, hoặc ?ai/?chat khi AI đang tắt trong server)
    if (intent.kind === 'none' || intent.kind === 'ai_disabled_ignored') {
      return;
    }

    // Khi đang bật giới hạn 1 Kênh (Channel ID đã cấu hình): bỏ qua im lặng toàn bộ lệnh tiền tố '?' trong mọi kênh server (kể cả kênh đúng) để tránh gửi tin nhắn công khai; chỉ giữ Slash Command '/' trả lời riêng tư (ephemeral) và lệnh quản trị '!' của Admin
    if (!isDirectMessage && intent.isCallingBot && configHelper.isChannelRestrictionActive()) {
      return;
    }

    // KIỂM TRA GIỚI HẠN KÊNH, ROLE & MÁY CHỦ CHO PHÉP (Chỉ chạy khi tin nhắn thực sự gọi lệnh hợp lệ, ngoại trừ Admin)
    if (!isAdmin) {
      if (intent.kind === 'ai_disabled_dm') {
        // Trong DM khi AI đang tắt: chỉ phản hồi thông báo AI tắt nếu người dùng vượt qua toàn bộ kiểm tra quyền truy cập
        const mode = configHelper.getRestrictionMode();
        if (mode !== 'membership' || configHelper.isChannelRestrictionActive()) return;
        const access = await configHelper.evaluateAccess(client, {
          userId: message.author.id,
          guildId: null,
          channelId: message.channel?.id || null,
          member: null
        });
        if (!access.allowed) return;
      } else if (intent.isCallingBot) {
        const access = await configHelper.evaluateAccess(client, {
          userId: message.author.id,
          guildId: message.guild?.id || null,
          channelId: message.channel?.id || null,
          member: message.member || null
        });

        if (!access.allowed) {
          // Với giới hạn Kênh (Channel ID) hoặc Role (Role ID): Bot im lặng hoàn toàn với lệnh tiền tố / tin nhắn text
          if (access.reason === 'channel' || access.reason === 'role') {
            return;
          }
          if (access.reason === 'membership') {
            return message.reply(configHelper.createMemberRestrictionPayload());
          }
          return message.reply(configHelper.createRestrictionPayload());
        }
      }
    }

    // 2. Xác định lệnh game/người dùng đã phân tích ở trên
    const isGameCommand = intent.kind === 'game';
    const commandName = intent.commandName || '';
    const commandArgs = intent.commandArgs || [];
    const showPrefixTip = Boolean(intent.showPrefixTip);

    // --- XỬ LÝ LỆNH GAME / NGƯỜI DÙNG ---
    if (isGameCommand) {
      const command = client.commands.get(commandName);
      if (!command) return;

      const barrierEmoji = getCustomEmoji('barrier');

      // Chặn nếu đang bảo trì (trừ Admin)
      if (global.isBotMaintenance) {
        if (!ADMIN_ID || message.author.id !== ADMIN_ID) {
          return message.channel.send(`${barrierEmoji} **Bảo trì:** ${global.maintenanceMessage}`);
        }
      }

      const argStr = intent.argStr !== undefined ? intent.argStr : commandArgs.join(' ').trim();
      const noArgRequiredCommands = ['ping', 'help', 'lb', 'donate', 'bounty', 'amethyst'];
      if (!noArgRequiredCommands.includes(commandName) && !argStr) {
        const exampleSyntax = `?${commandName} BinhLH`;
        return message.channel.send(`${barrierEmoji} Lệnh \`${commandName}\` cần có tham số (tên người chơi hoặc vật phẩm). VD: \`${exampleSyntax}\` hoặc \`/${commandName}\``);
      }

      const userId = message.author.id;
      const spamCheck = commandHandler.checkSpam(userId);
      if (spamCheck.isSpam) {
        return message.channel.send(spamCheck.message);
      }

      // Thông báo lưu ý chuyển đổi khi người dùng vẫn đang gõ '?'
      const tipText = `> 💡 **Lưu ý:** *Nếu lệnh tiền tố \`?${commandName}\` không phản hồi, bạn hãy sử dụng Slash Command (\`/${commandName}\`) nhé!*`;

      const sanitizePrefixChannelPayload = (payload) => {
        if (!payload || typeof payload !== 'object') return payload;
        const clean = { ...payload };
        delete clean.ephemeral;
        if (typeof clean.flags === 'number') {
          clean.flags = clean.flags & ~MessageFlags.Ephemeral;
          if (clean.flags === 0) delete clean.flags;
        } else if (Array.isArray(clean.flags)) {
          clean.flags = clean.flags.filter(f => f !== MessageFlags.Ephemeral);
          if (clean.flags.length === 0) delete clean.flags;
        }
        return clean;
      };

      const attachTip = (payload) => {
        const safePayload = sanitizePrefixChannelPayload(payload);
        if (!showPrefixTip) return safePayload;
        if (typeof safePayload === 'string') {
          return `${safePayload}\n${tipText}`;
        }
        const newPayload = { ...safePayload };
        if (newPayload.content) {
          newPayload.content = `${newPayload.content}\n${tipText}`;
        } else {
          newPayload.content = tipText;
        }
        return newPayload;
      };

      // Fake Interaction Object để dùng chung logic với Slash Commands
      const interaction = {
        user: message.author,
        client: client,
        options: {
          getString: () => argStr
        },
        deferReply: async () => {
          interaction._replyMessage = await message.channel.send('⏳ Đang xử lý yêu cầu...');
          return interaction._replyMessage;
        },
        editReply: async (data) => {
          const finalData = attachTip(data);
          if (interaction._replyMessage) {
            const editPayload = typeof finalData === 'string'
              ? { content: finalData }
              : { content: '', ...finalData };
            try {
              interaction._replyMessage = await interaction._replyMessage.edit(editPayload);
              return interaction._replyMessage;
            } catch (editErr) {
              console.warn('[Index] Không thể sửa replyMessage, gửi tin nhắn mới:', editErr.message);
              interaction._replyMessage = await message.channel.send(finalData);
              return interaction._replyMessage;
            }
          } else {
            interaction._replyMessage = await message.channel.send(finalData);
            return interaction._replyMessage;
          }
        },
        reply: async (data) => {
          interaction._replyMessage = await message.channel.send(attachTip(data));
          return interaction._replyMessage;
        },
        fetchReply: async () => interaction._replyMessage || null,
        followUp: async (data) => {
          return await message.channel.send(sanitizePrefixChannelPayload(data));
        }
      };

      let execSuccess = true;
      let execError = '';
      try {
        await command.execute(interaction, queueDispatcher);
        if (interaction._commandFailed) {
          execSuccess = false;
          execError = interaction._commandError || 'Timeout / Lỗi hệ thống';
        }
      } catch (error) {
        execSuccess = false;
        execError = error?.message || 'Lỗi thực thi lệnh';
        console.error(`[Discord] Lỗi lệnh text ${commandName}:`, error);
      } finally {
        analyticsHelper.trackCommandUsage({
          user: message.author,
          command: commandName,
          rawCommand: message.content || '',
          source: isDirectMessage ? 'dm' : 'prefix',
          guild: message.guild || null,
          success: execSuccess,
          errorMessage: execError
        });
        commandHandler.finishUserTask(userId);
      }
      return;
    }

    // 4. Kiểm tra xem có phải lệnh Quản trị (Admin) hay không
    // BẮT BUỘC phải có tiền tố '!': !status, !restart, !mode, !toggle, !ai on/off, !tracker, v.v. (kể cả trong DM lẫn server)
    // Nếu không có '!', Admin sẽ được đối xử như một người dùng bình thường (được hỏi AI, dùng lệnh game, tính toán,...)
    const isAdminCommand = intent.kind === 'admin';
    const command = isAdminCommand ? intent.commandName : '';
    const args = isAdminCommand ? [...(intent.commandArgs || [])] : [];

    // --- XỬ LÝ LỆNH ADMIN ---
    if (isAdminCommand) {
      console.log(`[Admin-Debug] Nhận lệnh Admin: "${command}" từ User ID: ${message.author.id} (Tên: ${message.author.tag}). ADMIN_ID cấu hình: "${ADMIN_ID}"`);

      // Kiểm tra ADMIN_ID nếu đã được cấu hình
      if (ADMIN_ID && message.author.id !== ADMIN_ID) {
        console.warn(`[Admin-Debug] Bỏ qua tin nhắn vì User ID (${message.author.id}) không khớp với ADMIN_ID (${ADMIN_ID}).`);
        return;
      }

    try {
      if (command === 'help') {
         await safeSend(message.channel, '**Danh sách lệnh Admin:**\n- `!master [status/switch]`: Xem hoặc chuyển đổi quyền giữa 2 Master (Active / Standby)\n- `!status` hoặc `!workers`: Xem danh sách và trạng thái toàn bộ Workers (Local, Remote Render & Satellite Wispbyte)\n- `!worker <off|on> <stt|tên_worker|all>`: Tắt/Bật kết nối Minecraft Bot vào server (tiến trình Worker vẫn chạy bình thường)\n- `!proxy [list/mode/add/shared/remove/test/rotate/rebalance/help]`: Quản lý Proxy dùng chung hoặc tự phân phối nhiều Proxy cho Workers\n- `!proxy5stars` / `!p5s` / `!admin`: Mở Sticky DM điều khiển Proxy5Stars (số dư, nạp tiền, gia hạn, đổi proxy, đồng bộ)\n- `!bothost [list/add/deploy/remind/delete]`: Quản lý Worker trên Bot-Hosting.net & tự động gửi link nhắc hạn 8h sáng\n- `!wispbyte [list/add/remove/check]`: Quản lý đa tài khoản Wispbyte & tự động truy cập Client Panel 24h/lần\n- `!restart [keep|rename] [stt|tên_worker|all]`: Khởi động lại Bot (mặc định `keep` giữ nguyên tên; dùng `rename` để random tên + mật khẩu mới cho 1 hoặc tất cả Worker)\n- `!mode` hoặc `!render`: Chuyển đổi chế độ hiển thị danh sách (Text / Image)\n- `!toggle off/on [lời nhắn]`: Bật/tắt việc nhận Slash Commands từ user khác.\n- `!ai off/on [lời nhắn]`: Bật/tắt tính năng trò chuyện AI với người dùng.\n- `!tracker off/on` (hoặc `!track off/on`): Tắt/bật toàn bộ tính năng theo dõi số dư (ẩn nút & dừng lịch)\n- `!tracker [trang]`: Xem danh sách và trạng thái theo dõi số dư định kỳ (phân trang)\n- `!tracker add <tên>`: Bật theo dõi số dư cho một người chơi\n- `!tracker untrack <tên>`: Hủy theo dõi một người chơi\n- `!tracker check`: Kích hoạt vòng lặp check bal cho các người chơi ngay lập tức\n- `!access` / `!channel` / `!role`: Bật/tắt & cấu hình giới hạn 1 kênh server chính, Role hợp lệ và khóa quyền xem/chat trên kênh Discord\n- `!ban <@user|user_id> [lý do]`: Cấm người dùng sử dụng bot vĩnh viễn (im lặng mọi nơi)\n- `!unban <@user|user_id>`: Gỡ cấm người dùng\n- `!banlist [trang]` (hoặc `!bans`): Xem danh sách người dùng đang bị cấm\n- `!thongke [cmd|top|user|today|7d|30d|help]`: Xem thống kê lệnh dùng nhiều nhất, số người dùng & bảng xếp hạng người dùng');
      } else if (command === 'proxy' || command === 'proxies') {
         const sub = (args.shift() || 'list').toLowerCase();
         if (sub === 'help') {
           return await safeSend(
             message.channel,
             '📖 **Hướng dẫn lệnh `!proxy` (Quản lý Proxy cho Workers):**\n' +
             '• `!proxy` hoặc `!proxy list`: Xem chế độ hiện tại, danh sách Proxy & phân phối Worker\n' +
             '• `!proxy mode <off|shared|distribute>`: Đổi chế độ (`off` = trực tiếp, `shared` = dùng chung 1 proxy, `distribute` = tự phân phối nhiều proxy)\n' +
             '• `!proxy add <proxy1> [proxy2...]`: Thêm 1 hoặc nhiều proxy (hỗ trợ dán nhiều dòng: `socks5://user:pass@ip:port`, `http://ip:port`, `ip:port:user:pass`, `ip:port`)\n' +
             '• `!proxy shared <stt_hoặc_id>`: Chọn Proxy làm Proxy dùng chung & bật chế độ `shared`\n' +
             '• `!proxy test [stt_hoặc_id]`: Kiểm tra kết nối & đo ping tới KingMC (để trống để test tất cả)\n' +
             '• `!proxy rotate <stt_hoặc_tên_worker|all>`: Xoay Proxy cho 1 Worker (hoặc `all` để phân phối lại toàn bộ)\n' +
             '• `!proxy rebalance`: Chia đều lại toàn bộ Proxy cho tất cả Workers\n' +
             '• `!proxy reset <stt_hoặc_id>`: Xóa trạng thái lỗi / cooldown của 1 Proxy\n' +
             '• `!proxy remove <stt_hoặc_id>`: Xóa Proxy khỏi hệ thống'
           );
         } else if (sub === 'mode') {
           const targetMode = (args.shift() || '').toLowerCase();
           if (!['off', 'shared', 'distribute'].includes(targetMode)) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!proxy mode <off|shared|distribute>`');
           }
           await proxyManager.updateSettings({ mode: targetMode });
           const syncRes = targetMode === 'distribute'
             ? await queueDispatcher.rebalanceAllWorkersProxy(`Chuyển chế độ ${targetMode}`)
             : await queueDispatcher.syncAllWorkersProxy(`Chuyển chế độ ${targetMode}`);
           const modeLabels = {
             off: '🔴 TẮT (Kết nối trực tiếp)',
             shared: '🔵 DÙNG CHUNG (Shared Proxy)',
             distribute: '🟢 TỰ PHÂN PHỐI (Multi-Proxy Pool)'
           };
           return await safeSend(
             message.channel,
             `✅ Đã chuyển chế độ Proxy sang **${modeLabels[targetMode]}**.\n` +
             `📡 Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker đang hoạt động.`
           );
         } else if (sub === 'add' || sub === 'them') {
           // Lấy toàn bộ phần nội dung sau "!proxy add" (giữ nguyên xuống dòng nếu dán nhiều dòng)
           const rawAfterAdd = cleanText.replace(/^!(?:proxy|proxies)\s+(?:add|them)\s*/i, '').trim();
           if (!rawAfterAdd) {
             return await safeSend(
               message.channel,
               '⚠️ Cú pháp: `!proxy add <proxy>` (có thể dán nhiều dòng)\n' +
               'Ví dụ:\n`!proxy add socks5://user:pass@1.2.3.4:1080`\n`!proxy add http://1.2.3.4:8080`\n`!proxy add 1.2.3.4:1080:user:pass`'
             );
           }
           try {
             const res = await proxyManager.addProxies({ rawText: rawAfterAdd });
             let reply = `✅ **Đã nhập Proxy hoàn tất!**\n` +
               `• Thêm mới: **${res.addedCount}** | Cập nhật: **${res.updatedCount}** | Lỗi định dạng: **${res.invalidCount}**\n` +
               `• Tổng số Proxy trong kho: **${res.total}**`;
             if (res.invalidCount > 0) {
               reply += `\n⚠️ Dòng lỗi đầu tiên: \`${res.invalid[0].line}\``;
             }
             const curMode = proxyManager.getSettings().mode;
             if (curMode !== 'off') {
               const syncRes = await queueDispatcher.syncAllWorkersProxy('Thêm Proxy mới');
               reply += `\n📡 Đã đồng bộ cấu hình tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`;
             } else {
               reply += `\n💡 *Gợi ý:* Dùng \`!proxy mode shared\` (dùng chung) hoặc \`!proxy mode distribute\` (tự phân phối nhiều proxy) để kích hoạt.`;
             }
             return await safeSend(message.channel, reply);
           } catch (err) {
             return await safeSend(message.channel, `❌ **Lỗi thêm Proxy:** ${err.message}`);
           }
         } else if (sub === 'shared' || sub === 'setshared') {
           const target = args.join(' ').trim();
           if (!target) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!proxy shared <stt_hoặc_id>` (dùng `!proxy list` để xem số thứ tự)');
           }
           try {
             const found = proxyManager.findProxy(target);
             if (!found) return await safeSend(message.channel, `⚠️ Không tìm thấy Proxy \`${target}\`.`);
             await proxyManager.updateSettings({ mode: 'shared', sharedProxyId: found.id });
             const syncRes = await queueDispatcher.syncAllWorkersProxy('Chọn Shared Proxy mới');
             return await safeSend(
               message.channel,
               `✅ Đã đặt **\`${found.maskedUrl}\`** làm **Proxy dùng chung (SHARED)**!\n` +
               `📡 Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`
             );
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi: ${err.message}`);
           }
         } else if (sub === 'remove' || sub === 'delete' || sub === 'xoa') {
           const target = args.join(' ').trim();
           if (!target) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!proxy remove <stt_hoặc_id>`');
           }
           try {
             const removed = await proxyManager.removeProxy(target);
             const syncRes = await queueDispatcher.syncAllWorkersProxy('Xóa Proxy');
             return await safeSend(
               message.channel,
               `🗑️ Đã xóa Proxy \`${removed.maskedUrl}\` khỏi kho.\n📡 Đã đồng bộ lại **${syncRes.syncedCount}/${syncRes.total}** Worker.`
             );
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi xóa Proxy: ${err.message}`);
           }
         } else if (sub === 'reset') {
           const target = args.join(' ').trim();
           if (!target) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!proxy reset <stt_hoặc_id>`');
           }
           try {
             const resetP = await proxyManager.resetProxyStatus(target);
             return await safeSend(message.channel, `♻️ Đã đặt lại trạng thái & xóa cooldown cho Proxy \`${resetP.maskedUrl}\`.`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi: ${err.message}`);
           }
         } else if (sub === 'test' || sub === 'check') {
           const target = args.join(' ').trim();
           if (target) {
             const statusMsg = await safeSend(message.channel, `⏳ Đang kiểm tra kết nối Proxy \`${target}\` tới KingMC...`);
             try {
               const res = await proxyManager.testProxy(target, null, null, {
                 notifyOnFail: !isDirectMessage,
                 source: 'admin_command'
               });
               const icon = res.success ? '🟢' : '🔴';
               return await statusMsg.edit(
                 `${icon} **Kết quả Test Proxy:** \`${res.maskedUrl}\`\n` +
                 (res.success ? `• Trạng thái: **Online** | Độ trễ: **${res.latency} ms**` : `• Trạng thái: **Lỗi** | Chi tiết: \`${res.error}\``)
               );
             } catch (err) {
               return await statusMsg.edit(`❌ Lỗi test Proxy: ${err.message}`);
             }
           } else {
             const statusMsg = await safeSend(message.channel, '⏳ Đang kiểm tra toàn bộ Proxy đang bật tới KingMC...');
             const res = await proxyManager.testAllProxies(null, null, 5, {
               notifyOnFail: !isDirectMessage,
               source: 'admin_command'
             });
             if (res.total === 0) {
               return await statusMsg.edit('ℹ️ Chưa có Proxy nào đang bật trong kho. Dùng `!proxy add <proxy>` để thêm.');
             }
             let txt = `🌐 **KẾT QUẢ TEST PROXY (${res.onlineCount}/${res.total} Online):**\n\n`;
             res.results.forEach((r, idx) => {
               const icon = r.success ? '🟢' : '🔴';
               txt += `**${idx + 1}. ${icon}** \`${r.maskedUrl || r.proxy?.maskedUrl || 'N/A'}\` — ${r.success ? `**${r.latency} ms**` : `Lỗi: \`${r.error}\``}\n`;
             });
             return await statusMsg.edit(txt.slice(0, 1950));
           }
         } else if (sub === 'rebalance' || sub === 'sync') {
           const syncRes = await queueDispatcher.rebalanceAllWorkersProxy('Admin !proxy rebalance');
           return await safeSend(
             message.channel,
             `⚖️ **Đã phân phối lại Proxy cho toàn bộ Workers!**\n• Đã đồng bộ: **${syncRes.syncedCount}/${syncRes.total}** Worker.`
           );
         } else if (sub === 'rotate' || sub === 'xoay') {
           const targetArg = args.join(' ').trim();
           if (!targetArg || targetArg.toLowerCase() === 'all') {
             const syncRes = await queueDispatcher.rebalanceAllWorkersProxy('Admin !proxy rotate all');
             return await safeSend(
               message.channel,
               `🔄 **Đã phân phối / xoay lại Proxy cho toàn bộ Workers!** (${syncRes.syncedCount}/${syncRes.total} thành công)`
             );
           }
           const allWorkers = await queueDispatcher.getAllWorkersStatus();
           const matchedWorker = findWorkerBySelector(allWorkers, targetArg);
           if (!matchedWorker) {
             return await safeSend(message.channel, `⚠️ Không tìm thấy Worker \`${targetArg}\`. Dùng \`!status\` để xem số thứ tự Worker.`);
           }
           const rotRes = await proxyManager.rotateWorkerProxy(matchedWorker.workerKey || matchedWorker.id, 'Admin !proxy rotate', {
             name: matchedWorker.name,
             type: matchedWorker.type
           });
           await queueDispatcher.pushProxyToWorker(matchedWorker.workerKey || matchedWorker.id, rotRes.proxyConfig, 'Admin !proxy rotate');
           if (rotRes.rotated && rotRes.nextProxy) {
             return await safeSend(
               message.channel,
               `🔄 Đã xoay Proxy cho Worker **${matchedWorker.name}**:\n` +
               `• Cũ: \`${rotRes.previousMaskedUrl || 'Direct'}\`\n` +
               `• Mới: \`${rotRes.nextProxy.maskedUrl}\``
             );
           }
           return await safeSend(message.channel, `⚠️ Không còn Proxy dự phòng khác khả dụng để xoay cho **${matchedWorker.name}**.`);
         } else {
           // !proxy / !proxy list
           const settings = proxyManager.getSettings();
           const list = proxyManager.getAllProxiesSafe();
           const modeBadge = settings.mode === 'shared'
             ? '🔵 **SHARED** (Dùng chung 1 Proxy)'
             : settings.mode === 'distribute'
               ? '🟢 **DISTRIBUTE** (Tự phân phối nhiều Proxy)'
               : '⚪ **OFF** (Kết nối trực tiếp)';

           let txt = `🌐 **QUẢN LÝ PROXY WORKERS (${list.length} Proxy)**\n` +
             `• Chế độ hiện tại: ${modeBadge}\n` +
             `• Tự động xoay khi lỗi / IP Limit: ${settings.autoRotateOnError ? '🟢 BẬT' : '🔴 TẮT'} *(Cooldown: ${settings.cooldownMinutes} phút)*\n\n`;

           if (list.length === 0) {
             txt += `ℹ️ *Chưa có Proxy nào trong kho.*\nGõ \`!proxy add socks5://user:pass@ip:port\` hoặc \`!proxy help\` để xem hướng dẫn.`;
           } else {
             list.forEach((p, idx) => {
               const stIcon = !p.isActive ? '⏸️' : (p.status === 'online' ? '🟢' : (p.status === 'dead' ? '🔴' : (p.status === 'limited' ? '🟡' : '⚪')));
               const latStr = p.latency >= 0 ? `${p.latency}ms` : 'N/A';
               const sharedTag = (settings.mode === 'shared' && p.isSharedSelected) ? ' ⭐[SHARED]' : '';
               const workersStr = p.assignedWorkers.length > 0
                 ? p.assignedWorkers.map(w => w.name).join(', ')
                 : 'Chưa gán';
               txt += `**${idx + 1}. ${stIcon}** \`${p.maskedUrl}\`${sharedTag}\n` +
                 `   └ Ping: \`${latStr}\` | Lỗi: \`${p.failCount}\` | Workers: **${workersStr}**\n`;
             });
             txt += `\n💡 *Dùng \`!proxy help\` để xem tất cả lệnh quản lý nhanh.*`;
           }
           return await safeSend(message.channel, txt);
         }
      } else if (command === 'proxy5stars' || command === 'p5s' || command === 'admin') {
         const sub = (args.shift() || 'panel').toLowerCase();
         if (sub === 'help') {
           return await safeSend(
             message.channel,
             '📖 **Hướng dẫn lệnh `!proxy5stars` (`!p5s` / `!admin`):**\n' +
             '• `!p5s` hoặc `!admin`: Gửi/cập nhật bảng điều khiển **Sticky DM** (kèm nút Nạp tiền, Gia hạn, Đổi Proxy, Đồng bộ)\n' +
             '• `!p5s key <api_key>`: Lưu API Key Proxy5Stars vào MongoDB\n' +
             '• `!p5s sodu` / `!p5s balance`: Xem số dư tài khoản Proxy5Stars\n' +
             '• `!p5s list`: Xem danh sách đơn proxy đang có trên Proxy5Stars\n' +
             '• `!p5s chon <idproxy>`: Chỉ thêm đúng proxy đã chọn vào Pool (giữ nguyên proxy cũ)\n' +
             '• `!p5s autorenew <on|off>`: Bật/tắt tự động gia hạn (+1 ngày) cho các proxy đã chọn\n' +
             '• `!p5s sync`: Cập nhật lại các proxy đã chọn từ Proxy5Stars vào Pool\n' +
             '• `!p5s giahan <idproxy> [số_ngày]`: Gia hạn proxy\n' +
             '• `!p5s doi <idproxy> [loại_nhận]`: Đổi proxy mới & tự cập nhật Pool\n' +
             '• `!p5s mua <loại_proxy> [số_ngày=1] [SOCKS5|HTTP]`: Mua proxy mới & thêm vào Pool'
           );
         } else if (sub === 'key' || sub === 'setkey') {
           const newKey = (args.shift() || '').trim();
           if (!newKey) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!p5s key <api_key_proxy5stars>`');
           }
           await proxy5stars.saveConfig({ apiKey: newKey });
           try {
             const bal = await proxy5stars.getBalance();
             return await safeSend(message.channel, `✅ Đã lưu API Key Proxy5Stars thành công! Số dư hiện tại: **${proxy5stars.formatVnd(bal?.so_du)}**`);
           } catch (err) {
             return await safeSend(message.channel, `⚠️ Đã lưu API Key nhưng kiểm tra số dư báo lỗi: \`${err.message}\``);
           }
         } else if (sub === 'sodu' || sub === 'balance' || sub === 'bal') {
           try {
             const bal = await proxy5stars.getBalance();
             return await safeSend(message.channel, `💰 Số dư tài khoản Proxy5Stars: **${proxy5stars.formatVnd(bal?.so_du)}**`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi kiểm tra số dư: \`${err.message}\``);
           }
         } else if (sub === 'list') {
           try {
             const list = await proxy5stars.listProxies();
             if (list.length === 0) {
               return await safeSend(message.channel, 'ℹ️ Tài khoản Proxy5Stars hiện chưa có proxy nào.');
             }
             const lines = list.slice(0, 15).map((item, idx) => {
               const raw = item.proxy_socks || item.proxy || 'N/A';
               const ipPort = raw.split(':').slice(0, 2).join(':');
               return `**${idx + 1}.** ID \`${item.idproxy}\` | Đơn \`${item.ma_don}\` | \`${ipPort}\` (${item.giao_thuc || 'N/A'}) — \`${item.trang_thai}\` (còn \`${item.con_lai_ngay}d\`)`;
             });
             return await safeSend(message.channel, `📦 **Danh sách Proxy trên Proxy5Stars (${list.length}):**\n${lines.join('\n')}`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi lấy danh sách: \`${err.message}\``);
           }
         } else if (sub === 'chon' || sub === 'select') {
           const idproxy = (args.shift() || '').trim();
           if (!idproxy) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!p5s chon <idproxy>` (xem ID bằng `!p5s list` hoặc bấm nút **Chọn Proxy vào Pool** trên Sticky DM)');
           }
           try {
             const list = await proxy5stars.listProxies({ idproxy });
             const item = list[0];
             if (!item) {
               return await safeSend(message.channel, `❌ Không tìm thấy Proxy ID \`${idproxy}\` trong tài khoản Proxy5Stars.`);
             }
             const formatted = proxy5stars.formatProxyStringFrom5Stars(item);
             if (!formatted) {
               return await safeSend(message.channel, `❌ Không thể định dạng proxy \`${idproxy}\`.`);
             }
             await proxy5stars.addSelectedProxyId(item.idproxy);
             const addRes = await proxyManager.addProxies({ proxies: [formatted], label: 'Proxy5Stars' });
             const syncRes = await queueDispatcher.syncAllWorkersProxy(`Chọn Proxy ${idproxy} từ Proxy5Stars`);
             return await safeSend(
               message.channel,
               `✅ Đã thêm Proxy \`${item.idproxy}\` (${item.san_pham || item.nhom}) vào Pool (giữ nguyên proxy cũ)!\n` +
               `• Thêm mới: **${addRes.addedCount}** | Cập nhật: **${addRes.updatedCount}**\n` +
               `• Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`
             );
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi chọn proxy: \`${err.message}\``);
           }
         } else if (sub === 'autorenew' || sub === 'tudonggiahan') {
           const stateArg = (args.shift() || '').trim().toLowerCase();
           const cfg = await proxy5stars.loadConfig();
           let nextState = !cfg.autoRenewEnabled;
           if (stateArg === 'on' || stateArg === 'bat' || stateArg === '1') nextState = true;
           else if (stateArg === 'off' || stateArg === 'tat' || stateArg === '0') nextState = false;
           await proxy5stars.saveConfig({ autoRenewEnabled: nextState });
           return await safeSend(
             message.channel,
             nextState
               ? `🟢 Đã **BẬT** tự động gia hạn (+1 ngày) phía Bot cho \`${(cfg.selectedProxyIds || []).length}\` proxy đã chọn.`
               : '⚪ Đã **TẮT** tự động gia hạn phía Bot.'
           );
         } else if (sub === 'sync') {
           try {
             const cfg = await proxy5stars.loadConfig();
             const selectedIds = Array.isArray(cfg.selectedProxyIds) ? cfg.selectedProxyIds.map(String) : [];
             if (selectedIds.length === 0) {
               return await safeSend(message.channel, '⚠️ Chưa có proxy nào được chọn! Hãy dùng `!p5s chon <idproxy>` hoặc bấm nút **Chọn Proxy vào Pool** trên Sticky DM.');
             }
             const list = await proxy5stars.listProxies();
             const matched = list.filter(p => selectedIds.includes(String(p.idproxy)) && (!p.trang_thai || p.trang_thai === 'dang_chay'));
             const proxyStrings = matched.map(p => proxy5stars.formatProxyStringFrom5Stars(p)).filter(Boolean);
             if (proxyStrings.length === 0) {
               return await safeSend(message.channel, '⚠️ Không tìm thấy proxy đã chọn nào đang chạy (`dang_chay`) để đồng bộ.');
             }
             const addRes = await proxyManager.addProxies({ proxies: proxyStrings, label: 'Proxy5Stars' });
             const syncRes = await queueDispatcher.syncAllWorkersProxy('Đồng bộ Proxy đã chọn từ Proxy5Stars');
             return await safeSend(
               message.channel,
               `✅ Đã đồng bộ **${proxyStrings.length}** proxy đã chọn từ Proxy5Stars (Thêm mới: **${addRes.addedCount}**, Cập nhật: **${addRes.updatedCount}**).\n📡 Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`
             );
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi đồng bộ: \`${err.message}\``);
           }
         } else if (sub === 'giahan' || sub === 'renew') {
           const idproxy = (args.shift() || '').trim();
           const ngay = parseInt(args.shift() || '1', 10) || 1;
           if (!idproxy) return await safeSend(message.channel, '⚠️ Cú pháp: `!p5s giahan <idproxy> [số_ngày]`');
           try {
             const res = await proxy5stars.renewProxy({ idproxy, ngay });
             return await safeSend(message.channel, `✅ Đã gia hạn Proxy \`${idproxy}\` thêm **${ngay} ngày**! Phí dự kiến: **${proxy5stars.formatVnd(res.phi_du_kien)}**`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi gia hạn: \`${err.message}\``);
           }
         } else if (sub === 'doi' || sub === 'change') {
           const idproxy = (args.shift() || '').trim();
           const loai_nhan = (args.shift() || '').trim();
           if (!idproxy) return await safeSend(message.channel, '⚠️ Cú pháp: `!p5s doi <idproxy> [loại_nhận]`');
           try {
             const res = await proxy5stars.changeProxy({ idproxy, loai_nhan });
             return await safeSend(message.channel, `✅ Đã gửi lệnh đổi Proxy \`${idproxy}\` (Mã đổi: \`${res.ma_doi || 'N/A'}\`, Phí: **${proxy5stars.formatVnd(res.phi_du_kien)}**). Hãy bấm nút **Đồng bộ Pool 5Stars** sau 5-10 giây.`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi đổi proxy: \`${err.message}\``);
           }
         } else if (sub === 'mua' || sub === 'buy') {
           const loai = (args.shift() || 'VIETTEL_PRO').trim().toUpperCase();
           const ngay = parseInt(args.shift() || '1', 10) || 1;
           const giao_thuc = (args.shift() || 'SOCKS5').trim().toUpperCase();
           try {
             const res = await proxy5stars.buyProxy({ loai, so_luong: 1, ngay, giao_thuc });
             const boughtList = Array.isArray(res?.proxy) ? res.proxy : [];
             const strs = boughtList.map(p => proxy5stars.formatProxyStringFrom5Stars(p)).filter(Boolean);
             if (strs.length > 0) {
               await proxyManager.addProxies({ proxies: strs, label: `5Stars-${loai}` });
               await queueDispatcher.syncAllWorkersProxy('Mua Proxy mới từ Proxy5Stars');
             }
             return await safeSend(message.channel, `✅ Đã mua **${boughtList.length || 1}** proxy loại \`${loai}\` (${ngay} ngày, ${giao_thuc}) và tự động thêm vào Pool!`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi mua proxy: \`${err.message}\``);
           }
         } else {
           // Mặc định ('panel'): Gửi hoặc làm mới bảng Sticky DM cho Admin
           const settings = proxyManager.getSettings();
           const targetProxy = settings.sharedProxyId
             ? proxyManager.findProxy(settings.sharedProxyId)
             : (proxyManager.proxies[0] || null);
           const payload = await proxy5stars.buildProxyAlertPayload({
             event: 'panel',
             proxy: targetProxy ? proxyManager.serializeProxySafe(targetProxy) : null,
             mode: settings.mode
           });
           await proxy5stars.sendStickyAdminDm(client, ADMIN_ID, payload);
           if (message.channel.isDMBased && message.channel.isDMBased()) {
             return;
           }
           return await safeSend(message.channel, '📩 Đã gửi/cập nhật bảng điều khiển **Sticky DM** tới Admin!');
         }
      } else if (command === 'bothost' || command === 'bh') {
         const sub = (args.shift() || 'list').toLowerCase();
         if (sub === 'add' || sub === 'set') {
           const accountId = (args.shift() || '').trim();
           const apiKey = args.join(' ').trim();
           if (!accountId || !apiKey) {
             return await safeSend(message.channel, '📖 **Cú pháp thêm tài khoản Bot-Hosting:**\n`!bothost add <tên_hoặc_id_acc> <api_key>`\n\n*Ví dụ:*\n`!bothost add bh_acc_1 bhk_abcdef123456...`');
           }
           await safeSend(message.channel, `⏳ Đang kiểm tra API Key tài khoản **${accountId}** trên Bot-Hosting.net...`);
           try {
             const deps = await botHostingManager.listDeployments(apiKey);
             await botHostingManager.saveBotHostingAccount({
               accountId,
               name: accountId,
               apiKey,
               isActive: true
             });
             return await safeSend(message.channel, `✅ **Thành công!** Đã lưu tài khoản Bot-Hosting **${accountId}** vào MongoDB Atlas.\n• Số deployments hiện tại trên web: **${deps.length}**\n• Tiến trình tự động nhắc gia hạn vào **8h00 sáng mỗi ngày** đã sẵn sàng.`);
           } catch (err) {
             return await safeSend(message.channel, `❌ **Lỗi kiểm tra API Key:** ${err.message}\nVui lòng kiểm tra lại token và các quyền (\`deployments:read\`, \`deployments:write\`, \`deployments:power\`).`);
           }
         } else if (sub === 'deploy' || sub === 'create' || sub === 'worker') {
           const accountId = (args.shift() || '').trim();
           const accounts = await botHostingManager.getAllBotHostingAccounts();
           const targetAcc = accountId 
             ? accounts.find(a => a.accountId === accountId || a.name === accountId)
             : accounts.find(a => a.isActive && a.apiKey);

           if (!targetAcc) {
             return await safeSend(message.channel, '⚠️ Không tìm thấy tài khoản Bot-Hosting phù hợp. Cú pháp: `!bothost deploy <id_acc>` (hoặc dùng `!bothost add` trước).');
           }

           const statusMsg = await safeSend(message.channel, `🚀 **Đang gửi yêu cầu tạo Worker mới lên Bot-Hosting.net qua tài khoản [${targetAcc.name || targetAcc.accountId}]...**`);
           try {
             const effectiveMasterUrl = await getEffectiveMasterUrl();
             const deployRes = await botHostingManager.createWorkerDeployment(targetAcc, {
               masterUrl: effectiveMasterUrl,
               workerSecret: WORKER_SECRET,
               mcServerHosts: process.env.WORKER_MC_SERVER_HOSTS || 'kingmc.vn',
               mcServerPort: MC_SERVER_PORT
             });
             const dId = deployRes.id || deployRes._id || deployRes.deploymentId || 'N/A';
             const dName = deployRes.name || 'Worker';
             return await statusMsg.edit(
               `✅ **ĐÃ TẠO WORKER THÀNH CÔNG TRÊN BOT-HOSTING!**\n` +
               `• **Tên Worker:** \`${dName}\`\n` +
               `• **Deployment ID:** \`${dId}\`\n` +
               `• **Chế độ:** Satellite Worker (Outbound Long-polling)\n` +
               `• **Kho GitHub:** \`CheckStatsKingMC#worker\` (Nhánh Worker tối ưu < 100MB)\n` +
               `• **Kết nối:** Worker sẽ tự động kết nối HTTPS về Master và sẵn sàng nhận việc check bal/stats sau khi build xong.\n` +
               `💡 *Lưu ý:* Hệ thống sẽ tự động gửi link nhắc bạn gia hạn 4 ngày/lần vào 8:00 AM.`
             );
           } catch (err) {
             return await statusMsg.edit(`❌ **Lỗi tạo Worker trên Bot-Hosting:** ${err.message}`);
           }
         } else if (sub === 'remove' || sub === 'delete-acc') {
           const accountId = (args.shift() || '').trim();
           if (!accountId) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!bothost remove <id_acc>`');
           }
           const ok = await botHostingManager.deleteBotHostingAccount(accountId);
           return await safeSend(message.channel, ok ? `🗑️ Đã xóa tài khoản Bot-Hosting **${accountId}** khỏi database.` : `⚠️ Không tìm thấy tài khoản **${accountId}**.`);
         } else if (sub === 'delete' || sub === 'del' || sub === 'kill') {
           const accountId = (args.shift() || '').trim();
           const deployId = (args.shift() || '').trim();
           if (!accountId || !deployId) {
             return await safeSend(message.channel, '⚠️ Cú pháp xóa Worker: `!bothost delete <id_acc> <deployment_id>`\n*(Dùng `!bothost list` để lấy deployment_id)*');
           }
           const accounts = await botHostingManager.getAllBotHostingAccounts();
           const targetAcc = accounts.find(a => a.accountId === accountId);
           if (!targetAcc) return await safeSend(message.channel, `⚠️ Không tìm thấy tài khoản **${accountId}**.`);

           try {
             await botHostingManager.deleteDeployment(targetAcc.apiKey, deployId, accountId);
             return await safeSend(message.channel, `🗑️ Đã xóa Worker (Deployment ID: \`${deployId}\`) trên Bot-Hosting.net thành công.`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi xóa deployment: ${err.message}`);
           }
         } else if (sub === 'restart' || sub === 'reboot') {
           const accountId = (args.shift() || '').trim();
           const deployId = (args.shift() || '').trim();
           if (!accountId || !deployId) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!bothost restart <id_acc> <deployment_id>`');
           }
           const accounts = await botHostingManager.getAllBotHostingAccounts();
           const targetAcc = accounts.find(a => a.accountId === accountId);
           if (!targetAcc) return await safeSend(message.channel, `⚠️ Không tìm thấy tài khoản **${accountId}**.`);

           try {
             await botHostingManager.restartDeployment(targetAcc.apiKey, deployId);
             return await safeSend(message.channel, `🔄 Đã gửi lệnh khởi động lại Worker \`${deployId}\` trên Bot-Hosting.net.`);
           } catch (err) {
             return await safeSend(message.channel, `❌ Lỗi khởi động lại: ${err.message}`);
           }
         } else if (sub === 'remind' || sub === 'nhac' || sub === 'test') {
           await safeSend(message.channel, '⏳ Đang thử nghiệm gửi tin nhắn nhắc nhở gia hạn Bot-Hosting tới Admin Discord...');
           const remRes = await botHostingManager.sendBotHostingReminder({
             discordClient: client,
             adminId: ADMIN_ID,
             manual: true
           });
           if (remRes.success) {
             return await safeSend(message.channel, `✅ Đã gửi thành công tin nhắn nhắc nhở (${remRes.count} tài khoản) vào tin nhắn riêng (DM) của bạn!`);
           } else {
             return await safeSend(message.channel, `⚠️ Gửi nhắc nhở không thành công: ${remRes.message}`);
           }
         } else {
           const accounts = await botHostingManager.getAllBotHostingAccounts();
           if (accounts.length === 0) {
             return await safeSend(message.channel, 
               'ℹ️ **Chưa có tài khoản Bot-Hosting nào trong hệ thống.**\n\n' +
               '📖 **Hướng dẫn sử dụng:**\n' +
               '• Thêm tài khoản: `!bothost add <id_acc> <api_key>`\n' +
               '• Tạo Worker mới: `!bothost deploy <id_acc>`\n' +
               '• Thử tin nhắn nhắc nhở 8h sáng: `!bothost remind`\n' +
               '• Xóa Worker: `!bothost delete <id_acc> <deploy_id>`\n' +
               '• Xóa tài khoản: `!bothost remove <id_acc>`'
             );
           }
           let txt = `🛰️ **DANH SÁCH TÀI KHOẢN BOT-HOSTING (${accounts.length}):**\n\n`;
           for (let i = 0; i < accounts.length; i++) {
             const acc = accounts[i];
             txt += `**${i + 1}. 🟢 ${acc.name || acc.accountId}** (\`${acc.accountId}\`)\n`;
             try {
               const deps = await botHostingManager.listDeployments(acc.apiKey);
               if (deps.length === 0) {
                 txt += `   └ *Chưa có Worker nào. Dùng \`!bothost deploy ${acc.accountId}\` để tạo!*\n`;
               } else {
                 deps.forEach(d => {
                   const dId = d.id || d.deploymentId || 'N/A';
                   const dName = d.name || 'Worker';
                   const dStatus = d.status || 'unknown';
                   txt += `   • **${dName}** (\`${dId}\`) - Trạng thái: \`${dStatus}\`\n`;
                 });
               }
             } catch (e) {
               txt += `   └ ⚠️ *Lỗi kết nối API: ${e.message}*\n`;
             }
           }
           txt += `\n⏰ *Hệ thống tự động gửi link nhắc nhở gia hạn vào **8h00 sáng mỗi ngày** trên Discord Admin.*`;
           return await safeSend(message.channel, txt);
         }
      } else if (command === 'wispbyte') {
         const sub = (args.shift() || 'list').toLowerCase();
         if (sub === 'add' || sub === 'set') {
           const accountId = (args.shift() || '').trim();
           const cookieStr = args.join(' ').trim();
           if (!accountId || !cookieStr) {
             return await safeSend(message.channel, '📖 **Cú pháp thêm/cập nhật tài khoản Wispbyte:**\n`!wispbyte add <tên_hoặc_id_acc> <chuỗi_cookie>`\n\n*Ví dụ:*\n`!wispbyte add wisp_acc_1 cf_clearance=...; session=...`');
           }
           await wispbyteManager.saveWispbyteAccount({
             accountId,
             name: accountId,
             cookie: cookieStr,
             isActive: true
           });
           await safeSend(message.channel, `✅ Đã lưu tài khoản Wispbyte **${accountId}** vào MongoDB Atlas! Đang kiểm tra kết nối Client Panel...`);
           const testRes = await wispbyteManager.pingSingleWispbyteAccount({
             accountId,
             name: accountId,
             cookie: cookieStr
           });
           const icon = testRes.success ? '🟢' : '🔴';
           return await safeSend(message.channel, `${icon} **Kết quả kiểm tra [${accountId}]:** ${testRes.message}`);
         } else if (sub === 'remove' || sub === 'delete' || sub === 'xoa') {
           const accountId = (args.shift() || '').trim();
           if (!accountId) {
             return await safeSend(message.channel, '⚠️ Cú pháp: `!wispbyte remove <id_acc>`');
           }
           const ok = await wispbyteManager.deleteWispbyteAccount(accountId);
           return await safeSend(message.channel, ok ? `🗑️ Đã xóa tài khoản Wispbyte **${accountId}**.` : `⚠️ Không tìm thấy tài khoản **${accountId}**.`);
         } else if (sub === 'check' || sub === 'renew' || sub === 'ping') {
           const statusMsg = await safeSend(message.channel, '⏳ **Đang truy cập Client Panel cho toàn bộ các tài khoản Wispbyte...**');
           const checkRes = await wispbyteManager.checkAllWispbyteAccounts({
             discordClient: client,
             adminId: ADMIN_ID,
             manual: true
           });
           if (!checkRes.results || checkRes.results.length === 0) {
             return await statusMsg.edit('ℹ️ Chưa có tài khoản Wispbyte nào được cấu hình. Dùng `!wispbyte add <id_acc> <cookie>` để thêm.');
           }
           let txt = `🛰️ **KẾT QUẢ GIA HẠN / TRUY CẬP WISPBYTE (${checkRes.okCount}/${checkRes.total} thành công):**\n\n`;
           checkRes.results.forEach((r, idx) => {
             const icon = r.success ? '🟢' : (r.status === 'expired' ? '🔴' : '🟡');
             txt += `**${idx + 1}. ${icon} ${r.name}** (\`${r.accountId}\`)\n   └ ${r.message} *(Tổng lần giữ hạn: ${r.renewCount})*\n`;
           });
           return await statusMsg.edit(txt);
         } else {
           const accounts = await wispbyteManager.getAllWispbyteAccounts();
           if (accounts.length === 0) {
             return await safeSend(message.channel, 'ℹ️ **Chưa có tài khoản Wispbyte nào trong hệ thống.**\n\n📖 **Hướng dẫn quản lý đa tài khoản Wispbyte (Tự động giữ hạn 14 ngày):**\n• Thêm tài khoản: `!wispbyte add <id_acc> <cookie>`\n• Kiểm tra/Gia hạn ngay tất cả acc: `!wispbyte check`\n• Xóa tài khoản: `!wispbyte remove <id_acc>`');
           }
           let txt = `🛰️ **DANH SÁCH TÀI KHOẢN WISPBYTE (${accounts.length}):**\n\n`;
           accounts.forEach((a, idx) => {
             const icon = a.lastStatus === 'ok' ? '🟢' : (a.lastStatus === 'expired' ? '🔴' : '⚪');
             const lastTime = a.lastPingAt ? new Date(a.lastPingAt).toLocaleString('vi-VN') : 'Chưa chạy';
             txt += `**${idx + 1}. ${icon} ${a.name || a.accountId}** (\`${a.accountId}\`)\n`;
             txt += `   • Lần truy cập cuối: \`${lastTime}\` (Giữ hạn: **${a.renewCount || 0}** lần)\n`;
             if (a.lastMessage) txt += `   • Chi tiết: ${a.lastMessage}\n`;
           });
           txt += `\n💡 *Hệ thống tự động truy cập tất cả tài khoản mỗi 24h. Gõ \`!wispbyte check\` để chạy ngay.*`;
           return await safeSend(message.channel, txt);
         }
      } else if (command === 'tracker' || command === 'track' || command === 'theodoi') {
         const sub = args.shift()?.toLowerCase();
         if (sub === 'help') {
           return await safeSend(
             message.channel,
             '📖 **Cú pháp lệnh !tracker (alias: !track, !theodoi):**\n' +
             '- `!tracker off` / `!tracker on`: Tắt hoặc bật toàn bộ tính năng theo dõi số dư (ẩn nút & dừng/chạy lịch định kỳ)\n' +
             '- `!tracker [trang]`: Xem danh sách người chơi theo dõi (mặc định trang 1, VD: `!tracker 2`)\n' +
             '- `!tracker add <tên>`: Bật theo dõi số dư cho một người chơi\n' +
             '- `!tracker untrack <tên>`: Hủy theo dõi một người chơi\n' +
             '- `!tracker check`: Kích hoạt chu kỳ kiểm tra số dư ngay lập tức'
           );
         } else if (sub === 'off' || sub === 'tat' || sub === 'disable') {
           configHelper.setTrackerEnabled(false);
           stopTrackerScheduler();
           return await safeSend(
             message.channel,
             '🔴 Đã **TẮT** tính năng theo dõi số dư (Balance Tracker).\n' +
             '• Tin nhắn `/bal` và `/stats` sẽ **không kèm nút Theo dõi / Xem biến động**.\n' +
             '• Đã **dừng lịch kiểm tra định kỳ** và không tự động lên lịch mới.\n' +
             '💡 *Dùng `!tracker on` (hoặc `!track on`) để bật lại khi cần.*'
           );
         } else if (sub === 'on' || sub === 'bat' || sub === 'enable') {
           configHelper.setTrackerEnabled(true);
           syncTrackerSchedulerState(queueDispatcher, true);
           return await safeSend(
             message.channel,
             '🟢 Đã **BẬT** lại tính năng theo dõi số dư (Balance Tracker).\n' +
             '• Tin nhắn `/bal` và `/stats` sẽ hiển thị lại nút **Theo dõi số dư / Xem biến động**.\n' +
             '• Đã **kích hoạt lại lịch kiểm tra định kỳ**.'
           );
         } else if (sub === 'untrack' || sub === 'remove' || sub === 'xoa') {
           const target = args.join(' ').trim();
           if (!target) {
             const barrierEmoji = getCustomEmoji('barrier');
             return await safeSend(message.channel, `${barrierEmoji} Cú pháp: \`!tracker untrack <tên_người_chơi>\``);
           }
           await trackerHelper.setTracking(target, false);
           await safeSend(message.channel, `✅ Đã hủy theo dõi số dư của người chơi: **${target}**`);
         } else if (sub === 'add' || sub === 'track' || sub === 'them') {
           const target = args.join(' ').trim();
           if (!target) {
             const barrierEmoji = getCustomEmoji('barrier');
             return await safeSend(message.channel, `${barrierEmoji} Cú pháp: \`!tracker add <tên_người_chơi>\``);
           }
           await trackerHelper.setTracking(target, true);
           await safeSend(message.channel, `✅ Đã thêm người chơi **${target}** vào danh sách theo dõi số dư định kỳ!`);
         } else if (sub === 'check' || sub === 'run') {
           if (!configHelper.isTrackerEnabled()) {
             const barrierEmoji = getCustomEmoji('barrier');
             return await safeSend(
               message.channel,
               `${barrierEmoji} Tính năng theo dõi số dư hiện đang **TẮT**. Vui lòng dùng \`!tracker on\` trước khi chạy kiểm tra định kỳ.`
             );
           }
           const statusMsg = await safeSend(message.channel, '🔄 **Bắt đầu chu kỳ kiểm tra số dư định kỳ cho các người chơi ngay lập tức...**');
           if (!global.trackerSchedulerInstance) {
             syncTrackerSchedulerState(queueDispatcher, true);
           }
           if (global.trackerSchedulerInstance) {
             global.trackerSchedulerInstance.runCheckCycle({
               message: statusMsg,
               channel: message.channel
             });
           }
         } else {
           const page = parseInt(sub) || 1;
           const overview = await trackerHelper.getTrackerOverview();
           const payload = buildTrackerOverviewMessage(overview, page);
           await message.channel.send(payload);
         }
      } else if (command === 'ai') {
         const sub = args.shift()?.toLowerCase();
         if (sub === 'off') {
            global.isAiChatEnabled = false;
            global.aiDisableReason = args.join(' ') || 'Tính năng trò chuyện AI hiện đang tạm tắt.';
            await message.channel.send(`🔴 Đã **TẮT** tính năng trò chuyện AI. Lời nhắn: \`${global.aiDisableReason}\``);
         } else if (sub === 'on') {
            global.isAiChatEnabled = true;
            global.aiDisableReason = '';
            await message.channel.send('🟢 Đã **BẬT** lại tính năng trò chuyện AI.');
         } else {
            const statusStr = global.isAiChatEnabled ? '🟢 Đang **BẬT**' : `🔴 Đang **TẮT** (Lý do: \`${global.aiDisableReason}\`)`;
            await message.channel.send(`🤖 **Trạng thái AI Chat:** ${statusStr}\n\n⚙️ **Cú pháp Admin:** \`!ai on\` hoặc \`!ai off [lời nhắn]\`\n💡 *Ghi chú: Để hỏi đáp AI, vui lòng dùng \`?ai <câu hỏi>\` hoặc Slash Command \`/ai\` (trong tin nhắn riêng DM chỉ cần gõ: \`ai <câu hỏi>\`).*`);
         }
      } else if (command === 'mode' || command === 'render') {
         const targetMode = args.shift()?.toLowerCase();
         let newMode;
         if (targetMode === 'text' || targetMode === 'image') {
           newMode = configHelper.setDisplayMode(targetMode);
         } else {
           newMode = configHelper.toggleDisplayMode();
         }
         const modeDesc = newMode === 'image'
           ? '🖼️ **IMAGE** (Tạo bảng HTML 3D Icon 32x32px đính kèm Embed PNG)'
           : '📝 **TEXT** (Dòng chữ Embed truyền thống + Tên Item)';
         await message.channel.send(`✅ Đã chuyển đổi chế độ hiển thị danh sách sang: **${newMode.toUpperCase()}**\n${modeDesc}`);
      } else if (command === 'status' || command === 'worker' || command === 'workers') {
         const sub = (args[0] || '').toLowerCase();
         const OFF_SUBS = ['off', 'tat', 'stop', 'pause', 'disable'];
         const ON_SUBS = ['on', 'bat', 'start', 'resume', 'enable'];

         if (sub === 'help' || sub === '?') {
           return await safeSend(
             message.channel,
             '📖 **Hướng dẫn lệnh `!worker` / `!workers` (Quản lý Bật/Tắt Bot trên Worker):**\n' +
             '• `!workers` hoặc `!status`: Xem danh sách và trạng thái toàn bộ Workers\n' +
             '• `!worker off <stt|tên_worker>`: Ngắt Minecraft Bot của 1 Worker khỏi server *(tiến trình Worker vẫn chạy)*\n' +
             '• `!worker off all`: Ngắt Minecraft Bot của **tất cả** Workers khỏi server *(các Worker vẫn chạy)*\n' +
             '• `!worker on <stt|tên_worker>`: Cho phép Minecraft Bot của 1 Worker kết nối lại vào server\n' +
             '• `!worker on all`: Cho phép **tất cả** Workers kết nối lại vào server'
           );
         }

         if (OFF_SUBS.includes(sub) || ON_SUBS.includes(sub)) {
           args.shift();
           const enableBot = ON_SUBS.includes(sub);
           const targetArg = args.join(' ').trim();

           if (!targetArg) {
             return await safeSend(
               message.channel,
               `⚠️ Vui lòng chỉ định Worker cần ${enableBot ? 'bật' : 'tắt'}: \`!worker ${enableBot ? 'on' : 'off'} <stt|tên_worker|all>\`\n` +
               `*(Ví dụ: \`!worker ${enableBot ? 'on' : 'off'} 1\` hoặc \`!worker ${enableBot ? 'on' : 'off'} all\`. Dùng \`!status\` để xem số thứ tự).*`
             );
           }

           if (targetArg.toLowerCase() === 'all') {
             const resAll = await queueDispatcher.setAllWorkersActive(
               enableBot,
               enableBot ? 'Admin Discord !worker on all' : 'Admin Discord !worker off all'
             );
             if (resAll.total === 0) {
               const barrierEmoji = getCustomEmoji('barrier');
               return await safeSend(message.channel, `${barrierEmoji} Hiện chưa có Worker nào được cấu hình.`);
             }
             const headerIcon = enableBot ? '🟢' : '⏸️';
             let reply = `${headerIcon} **Đã gửi lệnh ${enableBot ? 'BẬT kết nối Bot vào server' : 'TẮT kết nối Bot khỏi server (Worker vẫn chạy)'} cho ${resAll.successCount}/${resAll.total} Worker:**\n\n`;
             resAll.results.forEach((r, i) => {
               const rowIcon = !r.success ? '❌' : (enableBot ? '▶️' : '⏸️');
               const detail = !r.success
                 ? `Lỗi: \`${r.error}\``
                 : (r.pushError ? `Đã lưu trạng thái (chờ đồng bộ: \`${r.pushError}\`)` : (enableBot ? 'Đang kết nối vào server...' : 'Đã ngắt khỏi server, Worker vẫn sống'));
               reply += `**${i + 1}. [${String(r.type || 'worker').toUpperCase()}] ${r.name}** — ${rowIcon} ${detail}\n`;
             });
             return await safeSend(message.channel, reply);
           }

           const allWorkers = await queueDispatcher.getAllWorkersStatus();
           const matched = findWorkerBySelector(allWorkers, targetArg);
           if (!matched) {
             return await safeSend(
               message.channel,
               `⚠️ Không tìm thấy Worker \`${targetArg}\` (hiện có **${allWorkers.length}** Worker). Dùng \`!status\` để xem số thứ tự.`
             );
           }

           const powerRes = await queueDispatcher.setWorkerActive(
             matched.id,
             enableBot,
             enableBot ? 'Admin Discord !worker on' : 'Admin Discord !worker off'
           );
           if (enableBot) {
             return await safeSend(
               message.channel,
               `▶️ **Đã BẬT lại Worker [${powerRes.name}]!**\n` +
               `• Bot \`${powerRes.username}\` đang kết nối lại vào server KingMC.`
             );
           } else {
             return await safeSend(
               message.channel,
               `⏸️ **Đã TẮT kết nối Bot trên Worker [${powerRes.name}]!**\n` +
               `• Bot \`${powerRes.username}\` đã rời khỏi server KingMC và không tự vào lại.\n` +
               `• Tiến trình Worker vẫn đang chạy bình thường${powerRes.pushError ? ` *(Ghi chú: đang chờ đồng bộ mạng: \`${powerRes.pushError}\`)*` : ''}.\n` +
               `💡 *Dùng \`!worker on ${matched.name}\` để cho Bot vào lại server khi cần.*`
             );
           }
         }

         const tStatusStart = Date.now();
         const workers = await withTimeout(
           queueDispatcher.getAllWorkersStatus(),
           15000,
           'Lấy trạng thái Workers'
         );
         console.log(`[Admin-Debug] Đã lấy ${workers.length} Workers trong ${Date.now() - tStatusStart}ms, đang gửi phản hồi...`);
         if (workers.length === 0) {
           const barrierEmoji = getCustomEmoji('barrier');
           await safeSend(message.channel, `${barrierEmoji} Hiện chưa có Worker nào được cấu hình.`);
           return;
         }

         let text = `📊 **DANH SÁCH WORKERS HỆ THỐNG (${workers.length}):**\n\n`;
         workers.forEach((w, idx) => {
           let statusStr = '';
           if (w.isActive === false || w.paused) {
             statusStr = w.processOnline
               ? '⏸️ **Đã tắt Bot** *(Worker vẫn đang chạy)*'
               : '⏸️ **Đã tắt Bot** *(Worker đang offline)*';
           } else if (!w.online) {
             statusStr = '❌ **Offline**';
           } else if (!w.ready) {
             statusStr = '⏳ **Đang chuẩn bị / Đăng nhập**';
           } else if (w.busy) {
             statusStr = `🟡 **Đang bận** (Check: \`${w.targetPlayer || '?'}\`)`;
           } else {
             statusStr = '🟢 **Rảnh / Sẵn sàng**';
           }

           const proxyDisplay = w.proxy?.enabled
             ? `\`${w.proxy.maskedUrl}\``
             : (w.proxyAssignment?.assignedProxy ? `\`${w.proxyAssignment.assignedProxy.maskedUrl}\` *(đang đồng bộ)*` : '`Trực tiếp`');
           text += `**${idx + 1}. [${w.type.toUpperCase()}] ${w.name}**\n`;
           text += `   - Bot Username: \`${w.username}\`\n`;
           text += `   - Proxy: ${proxyDisplay}\n`;
           text += `   - Trạng thái: ${statusStr}\n`;
           if (w.error) text += `   - Lỗi: \`${w.error}\`\n`;
           text += '\n';
         });
         text += `💡 *Mẹo: Dùng \`!worker off <stt|all>\` để tắt Bot khỏi server (Worker vẫn chạy), hoặc \`!worker on <stt|all>\` để bật lại.*`;

         const tSendStart = Date.now();
         await safeSend(message.channel, text);
         console.log(`[Admin-Debug] Đã gửi xong phản hồi lệnh "${command}" (${Date.now() - tSendStart}ms).`);
      } else if (command === 'restart') {
         const { showHelp, changeName, target } = parseRestartCommandArgs(args);

         if (showHelp) {
           return await safeSend(
             message.channel,
             '📖 **Hướng dẫn lệnh `!restart` (Khởi động lại Worker Bot):**\n' +
             '• `!restart` hoặc `!restart keep [all]`: Khởi động lại **tất cả** Workers và **giữ nguyên tên + mật khẩu cũ** *(mặc định)*\n' +
             '• `!restart rename [all]` (hoặc `changename`): Đổi **tên + mật khẩu ngẫu nhiên mới** và khởi động lại **tất cả** Workers\n' +
             '• `!restart keep <stt|tên_worker>`: Khởi động lại **1 Worker** cụ thể và giữ nguyên tên cũ *(VD: `!restart keep 1`, `!restart 1`)*\n' +
             '• `!restart rename <stt|tên_worker>`: Đổi tên + mật khẩu mới và khởi động lại **1 Worker** cụ thể *(VD: `!restart rename 1`, `!restart rename Wispbyte-1`)*\n' +
             '> 💡 Dùng `!status` để xem số thứ tự (`1`, `2`, ...) và tên các Worker.'
           );
         }

         const modeLabel = changeName ? 'Đổi tên + mật khẩu ngẫu nhiên mới' : 'Giữ nguyên tài khoản cũ';
         const isAllTargets = !target || target.toLowerCase() === 'all';
         let results = [];
         let statusMsg = null;

         if (isAllTargets) {
           statusMsg = await message.channel.send(`🔄 **Đang gửi lệnh restart (${modeLabel}) tới tất cả các Workers...**`);
           results = await queueDispatcher.restartAllWorkers({ changeName });

           if (results.length === 0) {
             const barrierEmoji = getCustomEmoji('barrier');
             await statusMsg.edit(`${barrierEmoji} Hiện không tìm thấy Worker nào (Local hoặc Remote) được cấu hình để restart.`);
             return;
           }
         } else {
           const allWorkers = await queueDispatcher.getAllWorkersStatus();
           const matchedWorker = findWorkerBySelector(allWorkers, target);
           if (!matchedWorker) {
             return await safeSend(
               message.channel,
               `⚠️ Không tìm thấy Worker \`${target}\` (hiện có **${allWorkers.length}** Worker).\n` +
               `Cú pháp: \`!restart [keep|rename] [stt|tên_worker|all]\` (VD: \`!restart\`, \`!restart rename all\`, \`!restart rename 1\`, \`!restart keep 1\`). Dùng \`!status\` để xem danh sách.`
             );
           }

           statusMsg = await message.channel.send(`🔄 **Đang gửi lệnh restart (${modeLabel}) tới Worker \`${matchedWorker.name}\`...**`);
           try {
             const res = await queueDispatcher.restartWorkerById(matchedWorker.id, { changeName });
             results.push({
               type: matchedWorker.type,
               name: matchedWorker.name,
               success: true,
               changeName: Boolean(res.changeName),
               previousUsername: res.previousUsername || matchedWorker.username || 'N/A',
               username: res.username || matchedWorker.username || 'N/A'
             });
           } catch (err) {
             results.push({
               type: matchedWorker.type,
               name: matchedWorker.name,
               success: false,
               changeName,
               error: err.message
             });
           }
         }

         const scopeTitle = isAllTargets ? `TẤT CẢ WORKERS (${results.length})` : `WORKER [${results[0]?.name || target}]`;
         let replyText = `✅ **ĐÃ GỬI LỆNH RESTART TỚI ${scopeTitle}**\n• Chế độ: **${modeLabel}**\n\n`;
         results.forEach((res, idx) => {
           if (res.success) {
             let accountInfo = '';
             if (res.changeName) {
               if (res.type === 'satellite') {
                 accountInfo = `Đã xếp lệnh đổi tài khoản mới (Tên cũ: \`${res.previousUsername || 'N/A'}\` → Đang tạo tên mới)`;
               } else if (res.previousUsername && res.username && res.previousUsername !== res.username) {
                 accountInfo = `Đổi tài khoản: \`${res.previousUsername}\` → \`${res.username}\``;
               } else {
                 accountInfo = `Tên bot: \`${res.username}\``;
               }
             } else {
               accountInfo = `Giữ nguyên tài khoản: \`${res.username}\``;
             }
             replyText += `**${idx + 1}. [${String(res.type || 'worker').toUpperCase()}] ${res.name}**\n   - Trạng thái: 🟢 ${accountInfo}\n`;
           } else {
             replyText += `**${idx + 1}. [${String(res.type || 'worker').toUpperCase()}] ${res.name}**\n   - Trạng thái: ❌ Thất bại (\`${res.error}\`)\n`;
           }
         });

         if (replyText.length <= 1950) {
           await statusMsg.edit(replyText);
         } else {
           await statusMsg.delete().catch(() => {});
           await safeSend(message.channel, replyText);
         }
      } else if (command === 'toggle') {
         const sub = args.shift()?.toLowerCase();
         if (sub === 'off') {
            const msg = args.join(' ') || 'Hệ thống đang bảo trì, vui lòng quay lại sau.';
            global.isBotMaintenance = true;
            global.maintenanceMessage = msg;
            if (configHelper) {
              await configHelper.setMaintenanceState(true, msg);
            }
            await message.channel.send(`✅ Đã TẮT nhận lệnh (đã lưu MongoDB). Lời nhắn: ${global.maintenanceMessage}`);
         } else if (sub === 'on') {
            global.isBotMaintenance = false;
            global.maintenanceMessage = '';
            if (configHelper) {
              await configHelper.setMaintenanceState(false, '');
            }
            await message.channel.send('✅ Đã BẬT nhận lệnh trở lại (đã lưu MongoDB).');
         } else {
            await message.channel.send('Cú pháp: `!toggle on` hoặc `!toggle off [lời nhắn]`');
         }
      } else if (command === 'master' || command === 'failover') {
         const sub = args.shift()?.toLowerCase();
         if (sub === 'switch' || sub === 'handoff' || sub === 'stepdown') {
            const statusMsg = await message.channel.send('🔄 **Đang gửi yêu cầu từ chức Leader... Master dự phòng sẽ tự động tiếp quản!**');
            const res = await masterElection.stepDown('Admin yêu cầu chuyển quyền qua lệnh !master switch');
            if (res.success) {
              await statusMsg.edit('✅ **Đã bàn giao quyền Leader thành công!** Node này đã trở về trạng thái STANDBY.');
            } else {
              await statusMsg.edit(`❌ Chuyển đổi thất bại: ${res.error}`);
            }
         } else {
            const st = await masterElection.getStatus();
            const leaderInfo = st.currentLeader;
            let desc = `👑 **HỆ THỐNG LUÂN PHIÊN 2 MASTER (HIGH AVAILABILITY):**\n\n`;
            desc += `• **Node hiện tại:** \`${st.thisNode.instanceName}\` (\`${st.thisNode.instanceId}\`)\n`;
            desc += `• **Vai trò:** ${st.thisNode.isLeader ? '🟢 **ACTIVE LEADER** (Đang trực tiếp phục vụ)' : '🛡️ **STANDBY BACKUP** (Đang chờ dự phòng)'}\n`;
            desc += `• **URL:** \`${st.thisNode.selfUrl || 'Chưa cấu hình URL'}\`\n\n`;
            if (leaderInfo) {
              desc += `• **Leader đang giữ quyền:** \`${leaderInfo.leaderName}\` (ID: \`${leaderInfo.leaderId}\`)\n`;
              desc += `• **URL Leader:** \`${leaderInfo.leaderUrl || 'N/A'}\`\n`;
              desc += `• **Nhịp tim cuối:** \`${leaderInfo.lastHeartbeatAgoSec}s trước\` (${leaderInfo.isAlive ? '🟢 Sống' : '🔴 Mất tín hiệu'})\n`;
              desc += `• **Nhiệm kỳ (Term):** \`#${leaderInfo.term}\`\n`;
            } else {
              desc += `• **Leader đang giữ quyền:** *Chưa xác định*\n`;
            }
            desc += `• **Thời gian chờ Failover:** \`${st.failoverTimeoutSec}s\`\n\n`;
            desc += `💡 *Để chuyển quyền ngay cho Master dự phòng, gõ:* \`!master switch\``;
            await safeSend(message.channel, desc);
         }
      } else if (command === 'thongke') {
         const reportText = await analyticsHelper.buildDiscordReport(args);
         await safeSend(message.channel, reportText);
      } else if (command === 'access' || command === 'channel' || command === 'role') {
         let targetGroup = command; // 'access' | 'channel' | 'role'
         let subArgs = [...args];

         if (targetGroup === 'access') {
           const first = (subArgs[0] || '').toLowerCase();
           if (first === 'channel' || first === 'kenh' || first === 'role' || first === 'roles') {
             targetGroup = (first === 'role' || first === 'roles') ? 'role' : 'channel';
             subArgs.shift();
           }
         }

         const action = (subArgs[0] || '').toLowerCase();

         const formatAccessOverview = () => {
           const cfg = configHelper.getGuildRestrictionConfig();
           const chStatus = !cfg.channelRestrictionEnabled
             ? '⚪ **TẮT**'
             : (cfg.allowedChannelId ? '🟢 **BẬT (Đang áp dụng)**' : '🟡 **BẬT (Chưa điền Channel ID — chưa chặn)**');
           const roleStatus = !cfg.roleRestrictionEnabled
             ? '⚪ **TẮT**'
             : (cfg.allowedRoleIds.length > 0 ? `🟢 **BẬT (Đang áp dụng • ${cfg.allowedRoleIds.length} role)**` : '🟡 **BẬT (Chưa có Role ID — chưa chặn)**');

           const chDisplay = cfg.allowedChannelId
             ? `<#${cfg.allowedChannelId}> (\`${cfg.allowedChannelId}\`)`
             : '*Để trống*';
           const roleDisplay = cfg.allowedRoleIds.length > 0
             ? cfg.allowedRoleIds.map(id => `<@&${id}> (\`${id}\`)`).join(', ')
             : '*Để trống*';

           return (
             `🛡️ **CẤU HÌNH GIỚI HẠN KÊNH & ROLE (SERVER CHÍNH)**\n\n` +
             `• **Server chính:** **${cfg.serverRestrictionName}** (\`${cfg.mainGuildId}\`)\n` +
             `• **Giới hạn 1 Kênh (Channel ID):** ${chStatus}\n` +
             `   └ Kênh cho phép: ${chDisplay}\n` +
             `• **Giới hạn Role (Role ID):** ${roleStatus}\n` +
             `   └ Role hợp lệ: ${roleDisplay}\n` +
             `• **Chế độ Server dự phòng (khi không khóa kênh):** \`${cfg.restrictionMode}\`\n\n` +
             `💡 *Gõ \`!access help\` để xem các lệnh bật/tắt, gán Channel/Role ID và khóa quyền xem/chat trên kênh Discord.*`
           );
         };

         const helpText =
           `📖 **Hướng dẫn quản lý Giới Hạn Kênh & Role:**\n` +
           `• \`!access\`: Xem cấu hình Kênh & Role hiện tại\n` +
           `• \`!channel on\` / \`!channel off\`: Bật hoặc tắt giới hạn 1 kênh server chính\n` +
           `• \`!channel set <#kênh|channel_id>\` / \`!channel clear\`: Đặt hoặc xóa Channel ID\n` +
           `• \`!role on\` / \`!role off\`: Bật hoặc tắt giới hạn theo Role hợp lệ\n` +
           `• \`!role set <role1,role2...>\`: Đặt lại toàn bộ danh sách Role ID\n` +
           `• \`!role add <@role|role_id>\` / \`!role remove <@role|role_id>\` / \`!role clear\`: Thêm, gỡ hoặc xóa hết Role ID\n` +
           `• \`!access lock\` *(hoặc \`!channel lock\`)*: Tự động khóa quyền kênh trên Discord (ẩn \`@everyone\`, chỉ Role hợp lệ + Bot xem lịch sử và chat được)\n` +
           `• \`!access unlock\` *(hoặc \`!channel unlock\`)*: Mở khóa lại quyền \`@everyone\` của kênh về mặc định server\n\n` +
           `ℹ️ *Khi bật khóa Kênh (đã điền Channel ID): mọi lệnh tiền tố \`?\` (kể cả trong kênh đúng) đều im lặng hoàn toàn; mọi Slash Command \`/\` trả lời riêng tư (\`ephemeral\` — chỉ người gõ thấy).*`;

         if (action === 'help' || action === '?') {
           return await safeSend(message.channel, helpText);
         }

         if (action === 'lock' || action === 'sync') {
           const statusMsg = await safeSend(message.channel, '🔒 Đang đồng bộ khóa quyền kênh trên Discord theo danh sách Role hợp lệ...');
           try {
             const res = await configHelper.syncMainChannelPermissions(client);
             const rolesList = res.appliedRoles.map(r => `<@&${r.id}> (\`${r.name}\`)`).join(', ');
             let reply =
               `✅ **Đã khóa quyền kênh thành công!**\n` +
               `• **Server:** ${res.guildName}\n` +
               `• **Kênh:** <#${res.channelId}> (\`#${res.channelName}\`)\n` +
               `• **\`@everyone\`:** Đã ẩn kênh, chặn đọc lịch sử, chặn chat & dùng lệnh\n` +
               `• **Role được phép xem & chat (${res.appliedRoles.length}):** ${rolesList}`;
             if (res.missingRoleIds.length > 0) {
               reply += `\n⚠️ *Role ID không tồn tại trên server (đã bỏ qua):* \`${res.missingRoleIds.join(', ')}\``;
             }
             return await statusMsg.edit(reply);
           } catch (err) {
             return await statusMsg.edit(`❌ **Không thể khóa quyền kênh:** ${err.message}`);
           }
         }

         if (action === 'unlock') {
           const statusMsg = await safeSend(message.channel, '🔓 Đang khôi phục quyền `@everyone` của kênh về mặc định...');
           try {
             const res = await configHelper.unlockMainChannelPermissions(client);
             return await statusMsg.edit(
               `✅ **Đã mở khóa quyền kênh <#${res.channelId}> (\`#${res.channelName}\`)** tại **${res.guildName}**!\n` +
               `• Quyền của \`@everyone\` đã được trả về mặc định của Server.`
             );
           } catch (err) {
             return await statusMsg.edit(`❌ **Không thể mở khóa quyền kênh:** ${err.message}`);
           }
         }

         if (targetGroup === 'channel') {
           if (!action || action === 'status' || action === 'info') {
             return await safeSend(message.channel, formatAccessOverview());
           }
           if (action === 'on' || action === 'bat' || action === 'enable') {
             const updated = configHelper.updateGuildRestrictionConfig({ channelRestrictionEnabled: true });
             const warn = updated.allowedChannelId
               ? `Bot hiện chỉ trả lời trong kênh <#${updated.allowedChannelId}>.`
               : '⚠️ Hiện Channel ID đang để trống — hãy dùng `!channel set <channel_id>` để bắt đầu áp dụng chặn.';
             return await safeSend(message.channel, `🟢 Đã **BẬT** giới hạn Channel ID.\n${warn}`);
           }
           if (action === 'off' || action === 'tat' || action === 'disable') {
             configHelper.updateGuildRestrictionConfig({ channelRestrictionEnabled: false });
             return await safeSend(message.channel, '⚪ Đã **TẮT** giới hạn Channel ID (Bot quay về áp dụng chế độ giới hạn máy chủ).');
           }
           if (action === 'clear' || action === 'reset' || action === 'xoa') {
             configHelper.updateGuildRestrictionConfig({ allowedChannelId: '' });
             return await safeSend(message.channel, '🗑️ Đã xóa trống **Channel ID** cho phép.');
           }
           if (action === 'set' || /^<#\d+>$/.test(subArgs[0]) || /^\d{15,22}$/.test(subArgs[0])) {
             const rawId = action === 'set' ? (subArgs[1] || '') : subArgs[0];
             const normalizedId = configHelper.normalizeSnowflake(rawId);
             if (!normalizedId || !/^\d{15,22}$/.test(normalizedId)) {
               return await safeSend(message.channel, '⚠️ Channel ID không hợp lệ! Cú pháp: `!channel set <#kênh hoặc channel_id>`');
             }
             const updated = configHelper.updateGuildRestrictionConfig({ allowedChannelId: normalizedId });
             return await safeSend(
               message.channel,
               `✅ Đã đặt **Channel ID** thành <#${updated.allowedChannelId}> (\`${updated.allowedChannelId}\`).\n` +
               `• Trạng thái công tắc Channel ID: ${updated.channelRestrictionEnabled ? '🟢 **Đang BẬT**' : '⚪ **Đang TẮT** *(gõ `!channel on` để kích hoạt)*'}`
             );
           }
           return await safeSend(message.channel, helpText);
         }

         if (targetGroup === 'role') {
           if (!action || action === 'status' || action === 'info' || action === 'list') {
             return await safeSend(message.channel, formatAccessOverview());
           }
           if (action === 'on' || action === 'bat' || action === 'enable') {
             const updated = configHelper.updateGuildRestrictionConfig({ roleRestrictionEnabled: true });
             const warn = updated.allowedRoleIds.length > 0
               ? `Đang áp dụng với **${updated.allowedRoleIds.length}** Role hợp lệ.`
               : '⚠️ Danh sách Role ID hiện đang trống — hãy dùng `!role add <role_id>` hoặc `!role set <id1,id2>` để bắt đầu áp dụng.';
             return await safeSend(message.channel, `🟢 Đã **BẬT** giới hạn Role ID.\n${warn}`);
           }
           if (action === 'off' || action === 'tat' || action === 'disable') {
             configHelper.updateGuildRestrictionConfig({ roleRestrictionEnabled: false });
             return await safeSend(message.channel, '⚪ Đã **TẮT** giới hạn Role ID.');
           }
           if (action === 'clear' || action === 'reset') {
             configHelper.updateGuildRestrictionConfig({ allowedRoleIds: [] });
             return await safeSend(message.channel, '🗑️ Đã xóa toàn bộ danh sách **Role ID** hợp lệ.');
           }
           if (action === 'set') {
             const rawInput = subArgs.slice(1).join(' ').trim();
             const parsed = configHelper.normalizeIds(rawInput).filter(id => /^\d{15,22}$/.test(id));
             if (parsed.length === 0) {
               return await safeSend(message.channel, '⚠️ Vui lòng nhập ít nhất 1 Role ID hợp lệ. VD: `!role set 123456789012345678, 987654321098765432`');
             }
             const updated = configHelper.updateGuildRestrictionConfig({ allowedRoleIds: parsed });
             return await safeSend(
               message.channel,
               `✅ Đã cập nhật danh sách **${updated.allowedRoleIds.length}** Role hợp lệ: ${updated.allowedRoleIds.map(id => `<@&${id}>`).join(', ')}\n` +
               `• Trạng thái công tắc Role ID: ${updated.roleRestrictionEnabled ? '🟢 **Đang BẬT**' : '⚪ **Đang TẮT** *(gõ `!role on` để kích hoạt)*'}`
             );
           }
           if (action === 'add' || action === 'them') {
             const rawInput = subArgs.slice(1).join(' ').trim();
             const toAdd = configHelper.normalizeIds(rawInput).filter(id => /^\d{15,22}$/.test(id));
             if (toAdd.length === 0) {
               return await safeSend(message.channel, '⚠️ Role ID không hợp lệ! Cú pháp: `!role add <@role hoặc role_id>`');
             }
             const existing = configHelper.getAllowedRoleIds();
             const merged = Array.from(new Set([...existing, ...toAdd]));
             const updated = configHelper.updateGuildRestrictionConfig({ allowedRoleIds: merged });
             return await safeSend(
               message.channel,
               `✅ Đã thêm Role hợp lệ! Tổng hiện có **${updated.allowedRoleIds.length}** role: ${updated.allowedRoleIds.map(id => `<@&${id}>`).join(', ')}\n` +
               `• Trạng thái công tắc Role ID: ${updated.roleRestrictionEnabled ? '🟢 **Đang BẬT**' : '⚪ **Đang TẮT** *(gõ `!role on` để kích hoạt)*'}`
             );
           }
           if (action === 'remove' || action === 'del' || action === 'xoa') {
             const rawInput = subArgs.slice(1).join(' ').trim();
             const toRemove = new Set(configHelper.normalizeIds(rawInput));
             if (toRemove.size === 0) {
               return await safeSend(message.channel, '⚠️ Cú pháp: `!role remove <@role hoặc role_id>`');
             }
             const existing = configHelper.getAllowedRoleIds();
             const remaining = existing.filter(id => !toRemove.has(id));
             const updated = configHelper.updateGuildRestrictionConfig({ allowedRoleIds: remaining });
             return await safeSend(
               message.channel,
               `🗑️ Đã gỡ Role khỏi danh sách. Còn lại **${updated.allowedRoleIds.length}** role${updated.allowedRoleIds.length > 0 ? `: ${updated.allowedRoleIds.map(id => `<@&${id}>`).join(', ')}` : ' *(trống)*'}.`
             );
           }
           return await safeSend(message.channel, helpText);
         }

         return await safeSend(message.channel, formatAccessOverview());
      } else if (command === 'ban') {
         const rawTarget = args.shift() || '';
         const reason = args.join(' ').trim();
         if (!rawTarget) {
           return await safeSend(message.channel, '⚠️ Cú pháp: `!ban <@user|user_id> [lý do]`\nVí dụ: `!ban 123456789012345678 Spam lệnh`');
         }
         const targetId = banHelper.normalizeUserId(rawTarget);
         if (!banHelper.isValidUserId(targetId)) {
           return await safeSend(message.channel, `⚠️ User ID \`${rawTarget}\` không hợp lệ! Hãy nhập @mention hoặc ID Discord (15–22 chữ số).`);
         }
         let fetchedUser = null;
         try {
           fetchedUser = await client.users.fetch(targetId);
         } catch (_) {}
         try {
           const result = await banHelper.banUser({
             userId: targetId,
             username: fetchedUser?.username || '',
             displayName: fetchedUser?.globalName || fetchedUser?.username || '',
             reason,
             bannedBy: message.author.id
           });
           const label = result.record.username
             ? `**${result.record.displayName || result.record.username}** (\`@${result.record.username}\` • \`${result.record.userId}\`)`
             : `\`${result.record.userId}\``;
           const mongoNote = result.persistedToMongo
             ? ''
             : '\n⚠️ *MongoDB hiện chưa kết nối — bản ghi đang lưu tạm ở local fallback.*';
           const actionLabel = result.alreadyBanned ? 'Đã cập nhật lệnh ban cho' : 'Đã cấm vĩnh viễn';
           return await safeSend(
             message.channel,
             `🚫 ${actionLabel} ${label} không được sử dụng bot (im lặng hoàn toàn ở mọi nơi).` +
             `${result.record.reason ? `\n• Lý do: ${result.record.reason}` : ''}` +
             mongoNote
           );
         } catch (banErr) {
           return await safeSend(message.channel, `❌ ${banErr.message}`);
         }
      } else if (command === 'unban') {
         const rawTarget = args.shift() || '';
         if (!rawTarget) {
           return await safeSend(message.channel, '⚠️ Cú pháp: `!unban <@user|user_id>`');
         }
         const targetId = banHelper.normalizeUserId(rawTarget);
         if (!banHelper.isValidUserId(targetId)) {
           return await safeSend(message.channel, `⚠️ User ID \`${rawTarget}\` không hợp lệ!`);
         }
         try {
           const result = await banHelper.unbanUser(targetId);
           if (!result.removed) {
             return await safeSend(message.channel, `ℹ️ Người dùng \`${targetId}\` hiện không nằm trong danh sách bị cấm.`);
           }
           const prev = result.previousRecord;
           const label = prev?.username
             ? `**${prev.displayName || prev.username}** (\`@${prev.username}\` • \`${targetId}\`)`
             : `\`${targetId}\``;
           return await safeSend(message.channel, `✅ Đã gỡ cấm cho ${label}. Người dùng có thể sử dụng lại bot bình thường.`);
         } catch (unbanErr) {
           return await safeSend(message.channel, `❌ ${unbanErr.message}`);
         }
      } else if (command === 'banlist' || command === 'bans') {
         const list = banHelper.listBannedUsers();
         if (list.length === 0) {
           return await safeSend(message.channel, '✅ Hiện tại không có người dùng nào bị cấm sử dụng bot.');
         }
         const pageSize = 15;
         const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
         const requestedPage = Math.max(1, Math.min(totalPages, parseInt(args[0], 10) || 1));
         const slice = list.slice((requestedPage - 1) * pageSize, requestedPage * pageSize);
         const lines = slice.map((u, idx) => {
           const stt = (requestedPage - 1) * pageSize + idx + 1;
           const namePart = u.username ? `**${u.displayName || u.username}** (\`@${u.username}\`) • ` : '';
           const reasonPart = u.reason ? ` — Lý do: *${u.reason}*` : '';
           const timePart = u.bannedAt
             ? new Date(u.bannedAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
             : 'Không rõ';
           return `${stt}. ${namePart}\`${u.userId}\`${reasonPart}\n   └─ Ban lúc: ${timePart}`;
         });
         const header = `🚫 **Danh sách người dùng bị cấm (${list.length}):** — Trang ${requestedPage}/${totalPages}`;
         const footer = totalPages > 1 ? `\n\n*Gõ \`!banlist <trang>\` để xem các trang khác.*` : '';
         return await safeSend(message.channel, `${header}\n${lines.join('\n')}${footer}`);
      }
    } catch (cmdErr) {
      console.error('[Admin-Debug] Lỗi gửi tin nhắn trả lời:', cmdErr);
    }
    return;
  }

  // --- LUỒNG 2: TRỢ LÝ AI (ĐỘC LẬP & TÁCH RỜI VỚI LUỒNG LỆNH) ---
  // Kích hoạt khi:
  // 1. Dùng lệnh tiền tố rõ ràng: ?ai <câu hỏi> hoặc ?chat <câu hỏi> (trong guild hoặc DM)
  // 2. Nhắn trong tin nhắn riêng (DM): ai <câu hỏi> hoặc chat <câu hỏi>
  if (intent.kind === 'ai_disabled_dm') {
    await message.reply(`⚠️ **Thông báo:** ${global.aiDisableReason || 'Tính năng AI Chat hiện đang tạm tắt.'}`);
    return;
  }

  if (intent.kind === 'ai') {
    if (global.isAiChatEnabled === false) {
      return;
    }
    const promptText = intent.promptText || '';
    if (!promptText) {
      await message.reply('👋 Bạn đã gọi kênh AI! Vui lòng nhập câu hỏi kèm theo. VD: `?ai Cách chế tạo khiên trong Minecraft?` hoặc dùng Slash Command `/ai`.');
      return;
    }
    await handleAiChatMessage(message, promptText);
    analyticsHelper.trackCommandUsage({
      user: message.author,
      command: intent.commandName || 'ai',
      rawCommand: message.content || '',
      source: isDirectMessage ? 'dm' : 'prefix',
      guild: message.guild || null,
      success: true
    });
    return;
  }

  // --- LUỒNG 3: TÍNH TOÁN TOÁN HỌC THUẦN TÚY (PURE MATH ENGINE) ---
  // 1. Cú pháp tiền tố: ?math <biểu thức>, ?calc <biểu thức>, ?tinh <biểu thức> (hoặc trong DM: math ...)
  // 2. Tự động nhận dạng phép tính toán học (không cần chữ math): ?12*2, ? 12*2, ?(15+5)*2 (hoặc trong DM: 12*2)
  if (intent.kind === 'math_explicit' || intent.kind === 'math_auto') {
    await handleMathMessage(message, intent.expression || '');
    analyticsHelper.trackCommandUsage({
      user: message.author,
      command: 'math',
      rawCommand: message.content || '',
      source: isDirectMessage ? 'dm' : 'prefix',
      guild: message.guild || null,
      success: true
    });
    return;
  }
  });

  if (BOT_ROLE === 'master') {
    // Khởi động cơ chế bầu chọn Master tự động (High Availability Active - Standby)
    console.log('[Index] 🚀 Bắt đầu khởi động cơ chế bầu chọn Master (Leader Election)...');
    masterElection.start({
      discordClient: client,
      queueDispatcher,
      startSchedulerFn: startTrackerScheduler,
      getSelfUrlFn: () => process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || process.env.MASTER_URL || process.env.SELF_URL || ''
    }).catch(err => {
      console.error('[Index] Lỗi khởi động MasterElection:', err.message);
    });
  } else {
    // Chế độ Standalone: Luôn tự đăng nhập Discord bot trực tiếp
    if (DISCORD_TOKEN && DISCORD_TOKEN !== 'your_discord_bot_token_here') {
      client.login(DISCORD_TOKEN);
    } else {
      console.error('[Discord-Bot] Chưa cấu hình DISCORD_TOKEN trong file .env!');
    }
  }
}

// Bắt ngoại lệ để tránh crash process
process.on('uncaughtException', err => {
  console.error('[Process] Lỗi uncaughtException:', err);
});

process.on('unhandledRejection', reason => {
  console.error('[Process] Lỗi unhandledRejection:', reason);
});
