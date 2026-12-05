/**
 * helpers/proxy5starsHelper.js - Tích hợp API Proxy5Stars v3.0 & Sticky DM Panel cho Admin
 * @description Hỗ trợ:
 * - Kiểm tra số dư, tồn kho, giá, danh sách proxy đang thuê
 * - Gia hạn, đổi proxy mới, mua proxy mới, đổi thời gian xoay / xoay IP
 * - Tự động đối chiếu proxy đang lỗi trong ProxyManager với đơn hàng trên Proxy5Stars
 * - Gửi & duy trì tin nhắn Sticky DM (xóa bảng cũ, gửi bảng mới ở cuối DM) kèm nút thao tác
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { isMongoAvailable, getSystemConfig, setSystemConfig } = require('./mongoHelper');

const API_BASE_URL = 'https://app.proxy5stars.vn/api/proxyv3.php';
const PANEL_BASE_URL = 'https://app.proxy5stars.vn/';
const CONFIG_KEY = 'proxy5stars_config';

const ERROR_CODE_MESSAGES = {
  0: 'Thành công',
  100: 'Thiếu thông số bắt buộc',
  101: 'Thất bại không xác định',
  103: 'Số dư tài khoản không đủ',
  404: 'Thông số không hợp lệ',
  405: 'Sai mã API Key'
};

const DEFAULT_CONFIG = {
  apiKey: '',
  defaultLoaiProxy: 'VIETTEL_PRO',
  defaultGiaoThuc: 'SOCKS5',
  lastAlertMessageId: '',
  topupUrl: PANEL_BASE_URL,
  selectedProxyIds: [],
  autoRenewEnabled: false,
  autoRenewThresholdHours: 6,
  lastAutoRenewAt: {}
};

let cachedConfig = { ...DEFAULT_CONFIG };
let configLoaded = false;

async function loadConfig() {
  if (configLoaded) return cachedConfig;
  if (isMongoAvailable()) {
    try {
      const saved = await getSystemConfig(CONFIG_KEY, null);
      if (saved && typeof saved === 'object') {
        cachedConfig = { ...DEFAULT_CONFIG, ...saved };
      }
    } catch (e) {
      console.warn('[Proxy5Stars] Không thể tải cấu hình từ MongoDB:', e.message);
    }
  }
  configLoaded = true;
  return cachedConfig;
}

async function saveConfig(updates = {}) {
  await loadConfig();
  cachedConfig = { ...cachedConfig, ...updates };
  if (isMongoAvailable()) {
    try {
      await setSystemConfig(CONFIG_KEY, cachedConfig, 'Cấu hình API Proxy5Stars & Sticky DM');
    } catch (e) {
      console.warn('[Proxy5Stars] Không thể lưu cấu hình vào MongoDB:', e.message);
    }
  }
  return cachedConfig;
}

async function getApiKey() {
  await loadConfig();
  return (cachedConfig.apiKey || process.env.PROXY5STARS_API_KEY || '').trim();
}

function formatVnd(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return 'N/A';
  return `${num.toLocaleString('vi-VN')} đ`;
}

/**
 * Gọi GET API Proxy5Stars v3.0
 */
async function callApi(sukien, params = {}) {
  const apiKey = await getApiKey();
  if (!apiKey) {
    const err = new Error('Chưa cấu hình PROXY5STARS_API_KEY (dùng !p5s key <api_key> hoặc đặt trong .env).');
    err.code = 'MISSING_API_KEY';
    throw err;
  }

  const url = new URL(API_BASE_URL);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('sukien', sukien);

  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      url.searchParams.set(k, String(v).trim());
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      throw new Error(`Phản hồi không phải JSON hợp lệ (HTTP ${res.status}): ${rawText.slice(0, 150)}`);
    }

    if (!res.ok) {
      throw new Error(data?.comen || data?.message || `HTTP ${res.status}`);
    }

    const maloi = Number(data?.maloi ?? 0);
    if (maloi !== 0) {
      const meaning = ERROR_CODE_MESSAGES[maloi] || 'Lỗi API không xác định';
      const detail = data?.comen || data?.message || meaning;
      const apiErr = new Error(`[Mã ${maloi}] ${meaning}${detail && detail !== meaning ? ` — ${detail}` : ''}`);
      apiErr.maloi = maloi;
      apiErr.data = data;
      throw apiErr;
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

async function getBalance() {
  return await callApi('so_du');
}

async function getStock(loaiproxy) {
  return await callApi('ton_kho', { loaiproxy });
}

async function getPrice(loai) {
  return await callApi('gia', { loai });
}

async function listProxies(filters = {}) {
  const data = await callApi('danh_sach_proxy', filters);
  return Array.isArray(data?.proxy) ? data.proxy : [];
}

async function buyProxy({ loai, so_luong = 1, ngay = 1, giao_thuc = 'SOCKS5', mat_khau = '', city = '' } = {}) {
  return await callApi('mua', {
    loai,
    so_luong,
    ngay,
    giao_thuc,
    mat_khau,
    city
  });
}

async function renewProxy({ idproxy, ma_don, ngay = 1 } = {}) {
  return await callApi('gia_han', {
    idproxy,
    ma_don,
    ngay
  });
}

async function changeProxy({ idproxy, ma_don, loai_nhan, giao_thuc, tai_khoan, mat_khau } = {}) {
  return await callApi('doi_proxy', {
    idproxy,
    ma_don,
    loai_nhan,
    giao_thuc,
    tai_khoan,
    mat_khau
  });
}

async function rotatePortTime({ idproxy, time_xoay = 1 } = {}) {
  return await callApi('doi_xoay_port', {
    idproxy,
    time_xoay
  });
}

async function rotateKeyXoay(keyXoay) {
  if (!keyXoay) throw new Error('Proxy này không có key_xoay.');
  const url = `https://api.proxyxoay.org/api/available.php?key=${encodeURIComponent(keyXoay)}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Chuyển 1 item proxy từ Proxy5Stars thành chuỗi chuẩn cho ProxyManager
 */
function formatProxyStringFrom5Stars(item) {
  if (!item) return '';
  const raw = String(item.proxy_socks || item.proxy || '').trim();
  if (!raw) return '';
  const parts = raw.split(':');
  const proto = String(item.giao_thuc || (item.proxy_socks ? 'SOCKS5' : 'HTTP')).toLowerCase();
  const normalizedProto = proto.includes('socks') ? 'socks5' : 'http';

  if (parts.length >= 4) {
    const [ip, port, user, ...passParts] = parts;
    const pass = passParts.join(':');
    return `${normalizedProto}://${user}:${pass}@${ip}:${port}`;
  }
  if (parts.length === 2) {
    return `${normalizedProto}://${parts[0]}:${parts[1]}`;
  }
  return raw;
}

/**
 * Tìm đơn proxy trên Proxy5Stars khớp với proxy local (theo host:port)
 */
async function findMatchingProxy5Stars(localProxy) {
  if (!localProxy || !localProxy.host || !localProxy.port) return null;
  const apiKey = await getApiKey();
  if (!apiKey) return null;

  try {
    const list = await listProxies();
    const targetHostPort = `${localProxy.host}:${localProxy.port}`;
    return list.find(item => {
      const p1 = String(item.proxy || '');
      const p2 = String(item.proxy_socks || '');
      return p1.startsWith(targetHostPort) || p2.startsWith(targetHostPort);
    }) || null;
  } catch (e) {
    console.warn('[Proxy5Stars] Không thể đối chiếu proxy:', e.message);
    return null;
  }
}

/**
 * Tạo Embed + ActionRow nút bấm cho cảnh báo Proxy hoặc Bảng điều khiển Proxy5Stars
 */
async function buildProxyAlertPayload({
  event = 'panel',
  proxy = null,
  mode = 'shared',
  error = '',
  latency = -1,
  source = 'health_check'
} = {}) {
  await loadConfig();
  const apiKey = await getApiKey();
  let balanceText = 'Chưa cấu hình API Key';
  let matched5Stars = null;

  if (apiKey) {
    try {
      const balData = await getBalance();
      balanceText = formatVnd(balData?.so_du);
    } catch (e) {
      balanceText = `Lỗi lấy số dư: ${e.message}`;
    }

    if (proxy) {
      matched5Stars = await findMatchingProxy5Stars(proxy);
    }
  }

  const proxyLabel = proxy
    ? (proxy.label ? `${proxy.label} (\`${proxy.maskedUrl}\`)` : `\`${proxy.maskedUrl || 'N/A'}\``)
    : '`Chưa chọn proxy`';
  const modeLabel = String(mode || 'shared').toUpperCase();

  let title = '🛡️ BẢNG ĐIỀU KHIỂN PROXY & PROXY5STARS';
  let color = 0x3b82f6;
  let description = 'Quản lý nhanh tài khoản Proxy5Stars, gia hạn, đổi proxy và đồng bộ xuống Workers.';

  if (event === 'ping_failed') {
    title = '🚨 CẢNH BÁO: PROXY HIỆN TẠI ĐANG LỖI / KHÔNG DÙNG ĐƯỢC';
    color = 0xef4444;
    description = `Bot phát hiện proxy đang gặp sự cố khi kiểm tra (**${source}**). Hãy chọn thao tác bên dưới để xử lý ngay.`;
  } else if (event === 'recovered') {
    title = '🟢 KHÔI PHỤC: PROXY ĐÃ HOẠT ĐỘNG TRỞ LẠI';
    color = 0x22c55e;
    description = `Proxy đã ping thành công trở lại với độ trễ **${latency} ms**.`;
  }

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setDescription(description)
    .addFields(
      { name: '🌐 Proxy hiện tại', value: proxyLabel, inline: false },
      { name: '⚙️ Chế độ Pool', value: `\`${modeLabel}\``, inline: true },
      { name: '💰 Số dư Proxy5Stars', value: `**${balanceText}**`, inline: true }
    )
    .setTimestamp();

  if (event === 'ping_failed') {
    embed.addFields(
      { name: '❌ Chi tiết lỗi', value: `\`${String(error || 'Không thể kết nối').slice(0, 200)}\``, inline: false },
      { name: '🔁 Số lần lỗi liên tiếp', value: `\`${proxy?.failCount || 1}\``, inline: true }
    );
  }

  if (matched5Stars) {
    embed.addFields({
      name: '📦 Thông tin đơn Proxy5Stars',
      value:
        `• **ID Proxy:** \`${matched5Stars.idproxy}\` | **Mã đơn:** \`${matched5Stars.ma_don}\`\n` +
        `• **Loại:** \`${matched5Stars.san_pham || matched5Stars.nhom}\` (${matched5Stars.giao_thuc || 'N/A'})\n` +
        `• **Trạng thái:** \`${matched5Stars.trang_thai}\` | **Còn lại:** \`${matched5Stars.con_lai_ngay} ngày\`\n` +
        `• **Hết hạn:** \`${matched5Stars.het_han || 'N/A'}\``,
      inline: false
    });
  } else if (apiKey && proxy) {
    embed.addFields({
      name: '📦 Thông tin đơn Proxy5Stars',
      value: '*Chưa khớp tự động được IP:Port này với đơn hàng nào trên Proxy5Stars (có thể dùng nút Đồng bộ Pool hoặc nhập tay).*',
      inline: false
    });
  }

  const targetId = matched5Stars?.idproxy
    ? `id_${matched5Stars.idproxy}`
    : (proxy?.id ? `local_${proxy.id}` : 'none');
  const localProxyId = proxy?.id || 'all';

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Nạp tiền')
      .setEmoji('💳')
      .setStyle(ButtonStyle.Link)
      .setURL(cachedConfig.topupUrl || PANEL_BASE_URL),
    new ButtonBuilder()
      .setCustomId(`p5s_renew_1_${targetId}`)
      .setLabel('Gia hạn +1 ngày')
      .setEmoji('⏳')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!apiKey || targetId === 'none'),
    new ButtonBuilder()
      .setCustomId(`p5s_renew_7_${targetId}`)
      .setLabel('Gia hạn +7 ngày')
      .setEmoji('📅')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!apiKey || targetId === 'none'),
    new ButtonBuilder()
      .setCustomId(`p5s_change_${targetId}`)
      .setLabel('Đổi Proxy mới')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!apiKey || targetId === 'none')
  );

  const row2Components = [
    new ButtonBuilder()
      .setCustomId('p5s_status')
      .setLabel('Số dư & Đơn hàng')
      .setEmoji('📊')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!apiKey),
    new ButtonBuilder()
      .setCustomId(`p5s_test_${localProxyId}`)
      .setLabel('Test lại Proxy')
      .setEmoji('🩺')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('p5s_select_menu')
      .setLabel('Chọn Proxy vào Pool')
      .setEmoji('📥')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!apiKey),
    new ButtonBuilder()
      .setCustomId('p5s_autorenew_toggle')
      .setLabel(cachedConfig.autoRenewEnabled ? 'Tự gia hạn: BẬT' : 'Tự gia hạn: TẮT')
      .setEmoji('🔁')
      .setStyle(cachedConfig.autoRenewEnabled ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(!apiKey)
  ];

  if (matched5Stars?.key_xoay) {
    row2Components.push(
      new ButtonBuilder()
        .setCustomId(`p5s_rotateip_${matched5Stars.idproxy}`)
        .setLabel('Xoay IP ngay')
        .setEmoji('⚡')
        .setStyle(ButtonStyle.Primary)
    );
  }

  embed.addFields({
    name: '🔁 Gia hạn tự động (Bot)',
    value: `${cachedConfig.autoRenewEnabled ? '🟢 **ĐANG BẬT**' : '⚪ **ĐANG TẮT**'} (Áp dụng cho \`${(cachedConfig.selectedProxyIds || []).length}\` proxy đã chọn)`,
    inline: false
  });

  const row2 = new ActionRowBuilder().addComponents(...row2Components);
  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('p5s_search_modal')
      .setLabel('Tìm & Đổi Proxy')
      .setEmoji('🔍')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!apiKey)
  );

  return {
    embeds: [embed],
    components: [row1, row2, row3]
  };
}

/**
 * Gửi tin nhắn Sticky vào DM của Admin (xóa tin nhắn Sticky cũ của bot trước khi gửi mới)
 */
async function sendStickyAdminDm(discordClient, adminId, payload) {
  if (!discordClient || !adminId) return null;
  await loadConfig();

  const adminUser = await discordClient.users.fetch(adminId);
  if (!adminUser) return null;

  const dmChannel = await adminUser.createDM();
  if (cachedConfig.lastAlertMessageId) {
    try {
      const oldMsg = await dmChannel.messages.fetch(cachedConfig.lastAlertMessageId);
      if (oldMsg && oldMsg.deletable) {
        await oldMsg.delete();
      }
    } catch (_) {
      // Tin nhắn cũ đã bị xóa hoặc quá cũ -> bỏ qua
    }
  }

  const sentMsg = await dmChannel.send(payload);
  await saveConfig({ lastAlertMessageId: sentMsg.id });
  return sentMsg;
}

async function addSelectedProxyId(idproxy) {
  await loadConfig();
  const idStr = String(idproxy || '').trim();
  if (!idStr) return cachedConfig.selectedProxyIds || [];
  const current = Array.isArray(cachedConfig.selectedProxyIds) ? cachedConfig.selectedProxyIds.map(String) : [];
  if (!current.includes(idStr)) {
    current.push(idStr);
    await saveConfig({ selectedProxyIds: current });
  }
  return current;
}

async function replaceSelectedProxyId(oldIdproxy, newIdproxy) {
  await loadConfig();
  const oldStr = String(oldIdproxy || '').trim();
  const newStr = String(newIdproxy || '').trim();
  const current = Array.isArray(cachedConfig.selectedProxyIds) ? cachedConfig.selectedProxyIds.map(String) : [];
  let changed = false;
  const next = current.filter(id => {
    if (oldStr && id === oldStr) {
      changed = true;
      return false;
    }
    return true;
  });
  if (newStr && !next.includes(newStr) && (changed || current.length === 0)) {
    next.push(newStr);
    changed = true;
  }
  if (changed) {
    await saveConfig({ selectedProxyIds: next });
  }
  return next;
}

/**
 * Parse thời gian het_han dạng "YYYY-MM-DD HH:mm:ss" (giờ VN UTC+7) sang epoch ms
 */
function parseExpireTimeVn(hetHanStr) {
  if (!hetHanStr || typeof hetHanStr !== 'string') return null;
  const trimmed = hetHanStr.trim().replace(' ', 'T');
  const ts = Date.parse(`${trimmed}+07:00`);
  return Number.isFinite(ts) ? ts : null;
}

let autoRenewTimer = null;
let autoRenewInitialTimer = null;

/**
 * Kiểm tra các Proxy đã chọn và tự động gia hạn (+1 ngày) nếu sắp hết hạn
 */
async function checkAndAutoRenewProxies({ discordClient = null, adminId = '' } = {}) {
  await loadConfig();
  if (!cachedConfig.autoRenewEnabled) return { checked: 0, renewed: 0 };
  const selectedIds = Array.isArray(cachedConfig.selectedProxyIds) ? cachedConfig.selectedProxyIds.map(String) : [];
  if (selectedIds.length === 0) return { checked: 0, renewed: 0 };

  const apiKey = await getApiKey();
  if (!apiKey) return { checked: 0, renewed: 0 };

  let list = [];
  try {
    list = await listProxies();
  } catch (err) {
    console.warn('[Proxy5Stars-AutoRenew] Không thể lấy danh sách proxy:', err.message);
    return { checked: 0, renewed: 0, error: err.message };
  }

  const thresholdMs = (Number(cachedConfig.autoRenewThresholdHours) || 6) * 3600 * 1000;
  const now = Date.now();
  const lastRenewMap = { ...(cachedConfig.lastAutoRenewAt || {}) };
  let renewedCount = 0;

  for (const item of list) {
    const idStr = String(item.idproxy || '');
    if (!selectedIds.includes(idStr)) continue;

    const expireTs = parseExpireTimeVn(item.het_han);
    const remainingDays = Number(item.con_lai_ngay);
    const isExpiringSoon = expireTs !== null
      ? (expireTs - now <= thresholdMs)
      : (Number.isFinite(remainingDays) && remainingDays <= 0);

    if (!isExpiringSoon) continue;

    // Tránh gia hạn trùng trong vòng 12 giờ
    const lastRenewed = Number(lastRenewMap[idStr] || 0);
    if (now - lastRenewed < 12 * 3600 * 1000) continue;

    try {
      const res = await renewProxy({ idproxy: idStr, ngay: 1 });
      lastRenewMap[idStr] = now;
      await saveConfig({ lastAutoRenewAt: lastRenewMap });
      renewedCount++;

      if (discordClient && adminId) {
        const payload = await buildProxyAlertPayload({ event: 'panel' });
        payload.content = `🔁 **[TỰ ĐỘNG GIA HẠN THÀNH CÔNG]** Proxy ID \`${idStr}\` (Đơn \`${item.ma_don}\`) đã được gia hạn thêm **1 ngày** (Phí dự kiến: **${formatVnd(res.phi_du_kien)}**).`;
        await sendStickyAdminDm(discordClient, adminId, payload).catch(() => {});
      }
    } catch (err) {
      console.warn(`[Proxy5Stars-AutoRenew] Lỗi gia hạn Proxy ${idStr}:`, err.message);
      if (discordClient && adminId) {
        const payload = await buildProxyAlertPayload({ event: 'panel' });
        payload.content = `⚠️ **[TỰ ĐỘNG GIA HẠN THẤT BẠI]** Proxy ID \`${idStr}\`: \`${err.message}\` — Vui lòng kiểm tra số dư hoặc nạp thêm tiền.`;
        await sendStickyAdminDm(discordClient, adminId, payload).catch(() => {});
      }
    }
  }

  return { checked: selectedIds.length, renewed: renewedCount };
}

function startAutoRenewMonitor({ discordClient = null, adminId = '', shouldRun = () => true } = {}) {
  if (autoRenewTimer) clearInterval(autoRenewTimer);
  if (autoRenewInitialTimer) clearTimeout(autoRenewInitialTimer);

  const runCheck = async () => {
    if (!shouldRun()) return;
    await checkAndAutoRenewProxies({ discordClient, adminId }).catch(e => {
      console.warn('[Proxy5Stars-AutoRenew] Lỗi kiểm tra định kỳ:', e.message);
    });
  };

  autoRenewInitialTimer = setTimeout(runCheck, 60 * 1000);
  if (autoRenewInitialTimer.unref) autoRenewInitialTimer.unref();

  autoRenewTimer = setInterval(runCheck, 30 * 60 * 1000);
  if (autoRenewTimer.unref) autoRenewTimer.unref();
}

module.exports = {
  loadConfig,
  saveConfig,
  getApiKey,
  formatVnd,
  callApi,
  getBalance,
  getStock,
  getPrice,
  listProxies,
  buyProxy,
  renewProxy,
  changeProxy,
  rotatePortTime,
  rotateKeyXoay,
  formatProxyStringFrom5Stars,
  findMatchingProxy5Stars,
  buildProxyAlertPayload,
  sendStickyAdminDm,
  addSelectedProxyId,
  replaceSelectedProxyId,
  checkAndAutoRenewProxies,
  startAutoRenewMonitor
};
