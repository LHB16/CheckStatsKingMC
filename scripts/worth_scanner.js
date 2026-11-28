/**
 * scripts/worth_scanner.js - Công cụ tự động vào cụm KingSMP (KingMC.vn),
 * mở GUI /worth, duyệt toàn bộ các trang, bóc tách giá bán vật phẩm và ghi vào MongoDB.
 *
 * Cách sử dụng:
 *   node scripts/worth_scanner.js
 *   node scripts/worth_scanner.js --delay 1500
 *   node scripts/worth_scanner.js --max-pages 50
 *   node scripts/worth_scanner.js --user <username> --pass <password>
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const mineflayer = require('mineflayer');
const mongoose = require('mongoose');
const { connectMongo, bulkUpsertItemWorths, getItemWorthModel } = require('../helpers/mongoHelper');
const { getVietnameseName, mcData } = require('../helpers/itemHelper');

const CRED_FILE = path.join(__dirname, '../data/test_bot_credentials.json');
const OUTPUT_JSON_FILE = path.join(__dirname, '../data/worth_items.json');

// --- Phân tích tham số CLI ---
const args = process.argv.slice(2);
let delayBetweenPages = 1400; // ms nghỉ trước mỗi lần bấm chuyển trang
let maxPagesLimit = 100;
let cliUser = '';
let cliPass = '';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--delay' && args[i + 1]) {
    delayBetweenPages = Math.max(500, parseInt(args[i + 1], 10) || 1400);
    i++;
  } else if (args[i] === '--max-pages' && args[i + 1]) {
    maxPagesLimit = Math.max(1, parseInt(args[i + 1], 10) || 100);
    i++;
  } else if (args[i] === '--user' && args[i + 1]) {
    cliUser = args[i + 1].trim();
    i++;
  } else if (args[i] === '--pass' && args[i + 1]) {
    cliPass = args[i + 1].trim();
    i++;
  }
}

const MC_SERVER_HOSTS = (process.env.MC_SERVER_HOSTS || 'kingmc.vn,sgp.kingmc.vn')
  .split(',')
  .map(h => h.trim())
  .filter(Boolean);
const MC_SERVER_PORT = parseInt(process.env.MC_SERVER_PORT, 10) || 25565;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Tải thông tin tài khoản bot (ưu tiên CLI -> .env -> data/test_bot_credentials.json)
function loadCredentials() {
  if (cliUser && cliPass) {
    return { username: cliUser, password: cliPass, authType: 'offline' };
  }
  if (process.env.MC_USERNAME && process.env.MC_PASSWORD && process.env.MC_USERNAME !== 'your_minecraft_username') {
    return {
      username: process.env.MC_USERNAME.trim(),
      password: process.env.MC_PASSWORD.trim(),
      authType: process.env.MC_AUTH_TYPE || 'offline'
    };
  }
  if (fs.existsSync(CRED_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
      if (data && data.username && data.password) {
        return {
          username: data.username,
          password: data.password,
          authType: data.authType || 'offline'
        };
      }
    } catch (err) {
      console.warn('[WorthScanner] Lỗi đọc file credentials:', err.message);
    }
  }
  throw new Error('Không tìm thấy thông tin tài khoản MC (kiểm tra .env hoặc data/test_bot_credentials.json).');
}

// --- Các hàm tiện ích chuẩn hóa Text & NBT Minecraft ---
function cleanMinecraftText(text) {
  if (!text) return '';
  return String(text)
    .replace(/§x(§[0-9a-f]){6}/gi, '')
    .replace(/&x(&[0-9a-f]){6}/gi, '')
    .replace(/&#[0-9a-f]{6}/gi, '')
    .replace(/§#[0-9a-f]{6}/gi, '')
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/&[0-9a-fk-or]/gi, '')
    .replace(/§./g, '')
    .replace(/[\u00A0\u200B\uFEFF]/g, ' ')
    .normalize('NFC')
    .trim();
}

const SMALL_CAPS_MAP = {
  'đ': 'd', 'Đ': 'd',
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ғ': 'f', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h',
  'ɪ': 'i', 'Ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o',
  'ᴘ': 'p', 'ǫ': 'q', 'ʀ': 'r', 'Ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v',
  'ᴡ': 'w', 'x': 'x', 'ʏ': 'y', 'ᴢ': 'z'
};
const SMALL_CAPS_REGEX = /[đĐᴀʙᴄᴅᴇғꜰɢʜɪꞮᴊᴋʟᴍɴᴏᴘǫʀƦꜱᴛᴜᴠᴡxʏᴢ]/gu;

function normalizeSmallCaps(str) {
  if (!str) return '';
  return String(str)
    .replace(SMALL_CAPS_REGEX, ch => SMALL_CAPS_MAP[ch] || ch)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function parseMinecraftJSON(input) {
  if (!input) return '';

  if (typeof input === 'string') {
    const str = input.trim();
    if (str.startsWith('{') || str.startsWith('[')) {
      try {
        return parseMinecraftJSON(JSON.parse(str));
      } catch (_) {}
    }
    const firstBrace = str.indexOf('{');
    const lastBrace = str.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const prefix = str.slice(0, firstBrace).trim();
      const candidate = str.slice(firstBrace, lastBrace + 1);
      try {
        const inner = parseMinecraftJSON(JSON.parse(candidate));
        if (inner) return (prefix ? `${prefix} ` : '') + inner;
      } catch (_) {}
    }
    return str;
  }

  if (Array.isArray(input)) {
    return input.map(part => parseMinecraftJSON(part)).join('');
  }

  if (typeof input === 'object') {
    let result = '';
    if (input.value !== undefined && typeof input.value === 'string') {
      try {
        return parseMinecraftJSON(JSON.parse(input.value));
      } catch (_) {
        result += input.value;
      }
    }
    if (input[''] !== undefined) {
      if (typeof input[''] === 'string') result += input[''];
      else if (input[''] && typeof input[''] === 'object' && input[''].value !== undefined) result += String(input[''].value);
    }
    if (input.text !== undefined) {
      if (typeof input.text === 'string') result += input.text;
      else if (input.text && typeof input.text === 'object' && input.text.value !== undefined) result += String(input.text.value);
    }
    if (Array.isArray(input.extra)) {
      result += parseMinecraftJSON(input.extra);
    }
    return result;
  }

  return String(input);
}

function extractLoreLines(item) {
  if (!item) return [];

  // 1. customLore từ prismarine-item
  if (Array.isArray(item.customLore) && item.customLore.length > 0) {
    return item.customLore
      .map(line => cleanMinecraftText(parseMinecraftJSON(line)))
      .filter(Boolean);
  }

  // 2. components (1.20.5+ nếu có)
  if (Array.isArray(item.components)) {
    const loreComp = item.components.find(c => c && (c.type === 'lore' || c.type === 'minecraft:lore'));
    if (loreComp && Array.isArray(loreComp.data)) {
      return loreComp.data
        .map(line => cleanMinecraftText(parseMinecraftJSON(line)))
        .filter(Boolean);
    }
  }

  // 3. NBT (1.20.1 chuẩn)
  if (!item.nbt) return [];
  const root = item.nbt.value || item.nbt;
  let rawLore = null;

  if (root.display) {
    const disp = root.display.value || root.display;
    if (disp) rawLore = disp.Lore || disp.lore;
  }
  if (!rawLore && root['minecraft:lore']) rawLore = root['minecraft:lore'];
  if (!rawLore && root.lore) rawLore = root.lore;
  if (!rawLore) return [];

  let lines = rawLore.value !== undefined ? rawLore.value : rawLore;
  if (lines && lines.value !== undefined) lines = lines.value;
  if (typeof lines === 'string') lines = [lines];
  if (!Array.isArray(lines)) return [];

  return lines
    .map(line => {
      const content = line && typeof line === 'object' && line.value !== undefined ? line.value : line;
      return cleanMinecraftText(parseMinecraftJSON(content));
    })
    .filter(Boolean);
}

function isEmptySlot(item) {
  if (!item) return true;
  const nameLower = (item.name || '').toLowerCase();
  return !nameLower || nameLower === 'air';
}

function isEmptyOrDecorNavSlot(item) {
  if (isEmptySlot(item)) return true;
  const nameLower = (item.name || '').toLowerCase();
  return nameLower.includes('glass_pane') || nameLower === 'barrier';
}

function parseGuiPageInfo(rawTitle) {
  const clean = cleanMinecraftText(parseMinecraftJSON(rawTitle || ''));
  const match = clean.match(/\((\d+)\s*\/\s*(\d+)\)/);
  if (!match) return null;
  const current = parseInt(match[1], 10);
  const total = parseInt(match[2], 10);
  if (isNaN(current) || isNaN(total) || total <= 0) return null;
  return { current, total };
}

function buildPageSignature(win) {
  if (!win || !win.slots) return '';
  const title = cleanMinecraftText(parseMinecraftJSON(win.title || ''));
  const maxSlots = Math.min(45, win.inventoryStart || 45);
  const parts = [];
  for (let i = 0; i < maxSlots; i++) {
    const it = win.slots[i];
    if (!it) continue;
    const dn = cleanMinecraftText(parseMinecraftJSON(it.customName || it.displayName || ''));
    const lore = extractLoreLines(it).join('~');
    parts.push(`${i}:${it.name}:${dn}:${lore}`);
  }
  return `${title}||${parts.join('|')}`;
}

/**
 * Chuyển chuỗi tiền tệ KingMC ($30K, $1.5M, $2.2B, $500, $0.75...) thành số thực
 */
function parseMoneyValue(rawPrice) {
  if (!rawPrice) return 0;
  const cleaned = String(rawPrice)
    .replace(/[$,\s]/g, '')
    .trim();

  const match = cleaned.match(/^(\d+(?:\.\d+)?)([kKmMbBtTqQ])?$/);
  if (!match) {
    const fallback = cleaned.match(/(\d+(?:\.\d+)?)([kKmMbBtTqQ])?/);
    if (!fallback) return 0;
    const num = parseFloat(fallback[1]);
    const suffix = (fallback[2] || '').toLowerCase();
    return applyMoneySuffix(num, suffix);
  }

  const num = parseFloat(match[1]);
  const suffix = (match[2] || '').toLowerCase();
  return applyMoneySuffix(num, suffix);
}

function applyMoneySuffix(num, suffix) {
  if (!Number.isFinite(num)) return 0;
  const multipliers = {
    '': 1,
    'k': 1e3,
    'm': 1e6,
    'b': 1e9,
    't': 1e12,
    'q': 1e15
  };
  const val = num * (multipliers[suffix] || 1);
  return Math.round(val * 10000) / 10000;
}

/**
 * Bóc tách thông tin giá trị từ 1 slot trong GUI /worth
 * Lore chuẩn trên KingSMP:
 *   ʙáɴ đượᴄ: $30K
 *   ʜệ ꜱố ʜɪệɴ ᴛạɪ: x1.00
 *   ᴘʜâɴ ʟᴏạɪ: armorandtools
 */
function parseWorthItem(item, slotIdx, pageNum) {
  // Lưu ý: Không bỏ qua glass_pane hay barrier vì các tấm kính màu (stained_glass_pane) là vật phẩm bán được thật trong /worth!
  // Các ô trang trí không bán được sẽ tự bị loại nhờ kiểm tra sellPriceRaw trong lore.
  if (isEmptySlot(item)) return null;

  const itemId = String(item.name || '').toLowerCase().replace(/^minecraft:/i, '').trim();
  if (!itemId) return null;

  const loreLines = extractLoreLines(item);
  if (loreLines.length === 0) return null;

  let sellPriceRaw = '';
  let multiplierRaw = '';
  let category = '';

  for (const line of loreLines) {
    const cleanLine = cleanMinecraftText(line).trim();
    const normLine = normalizeSmallCaps(cleanLine);

    if (!sellPriceRaw && (normLine.includes('ban duoc') || normLine.includes('gia ban') || normLine.includes('gia:') || normLine.includes('worth'))) {
      if (cleanLine.includes(':')) {
        sellPriceRaw = cleanLine.split(':').slice(1).join(':').trim();
      } else if (cleanLine.includes('$')) {
        sellPriceRaw = cleanLine.slice(cleanLine.indexOf('$')).trim();
      }
    } else if (!multiplierRaw && (normLine.includes('he so hien tai') || normLine.includes('he so') || normLine.includes('multiplier'))) {
      if (cleanLine.includes(':')) {
        multiplierRaw = cleanLine.split(':').slice(1).join(':').trim();
      }
    } else if (!category && (normLine.includes('phan loai') || normLine.includes('danh muc') || normLine.includes('category'))) {
      if (cleanLine.includes(':')) {
        category = cleanLine.split(':').slice(1).join(':').trim();
      }
    }
  }

  // Fallback nếu dòng giá chỉ chứa dấu "$" mà không khớp từ khóa
  if (!sellPriceRaw) {
    for (const line of loreLines) {
      if (line.includes('$')) {
        const idx = line.indexOf('$');
        sellPriceRaw = line.slice(idx).trim();
        break;
      }
    }
  }

  // Bỏ qua item không có giá bán (ví dụ các nút trang trí/điều hướng nếu lọt vào)
  if (!sellPriceRaw) return null;

  // Chuẩn hóa định dạng "$30K" (bỏ khoảng trắng thừa sau "$")
  sellPriceRaw = sellPriceRaw.replace(/\$\s+/g, '$').trim();
  if (!sellPriceRaw.startsWith('$') && /^\d/.test(sellPriceRaw)) {
    sellPriceRaw = `$${sellPriceRaw}`;
  }

  const sellPrice = parseMoneyValue(sellPriceRaw);

  let multiplier = 1;
  if (multiplierRaw) {
    const multMatch = multiplierRaw.match(/(\d+(?:\.\d+)?)/);
    if (multMatch) {
      const parsedMult = parseFloat(multMatch[1]);
      if (Number.isFinite(parsedMult)) multiplier = parsedMult;
    }
  }

  const rawDisplayName = item.customName
    ? cleanMinecraftText(parseMinecraftJSON(item.customName))
    : cleanMinecraftText(item.displayName || itemId);

  const mcItem = mcData.itemsByName[itemId] || mcData.blocksByName[itemId];
  const stackSize = item.stackSize || mcItem?.stackSize || 64;
  const vietnameseName = getVietnameseName(itemId, rawDisplayName);

  const resolvedCategory = category || (itemId === 'enchanted_book' ? 'enchantments' : 'other');

  return {
    itemId,
    displayName: rawDisplayName || mcItem?.displayName || itemId,
    vietnameseName,
    sellPrice,
    sellPriceRaw,
    multiplier,
    multiplierRaw: multiplierRaw || 'x1.00',
    category: resolvedCategory,
    stackSize,
    page: pageNum,
    slot: slotIdx,
    rawLore: loreLines,
    scrapedAt: new Date().toISOString()
  };
}

/**
 * Đợi sự kiện mở window mới (ưu tiên windowId mới) hoặc cập nhật slot ổn định
 */
function waitForWindowOrUpdate(bot, prevWindowId = null, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let resolved = false;
    let debounceTimer = null;
    let timeoutTimer = null;
    const oldWin = bot.currentWindow;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      bot.removeListener('windowOpen', onWindowOpen);
      if (oldWin) oldWin.removeListener('updateSlot', onSlotUpdate);
    };

    const done = (win) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(win || bot.currentWindow || null);
    };

    const onWindowOpen = (newWin) => {
      if (prevWindowId !== null && newWin && newWin.id === prevWindowId) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      // Đợi 350ms cho packet window_items nạp đầy các slot
      debounceTimer = setTimeout(() => done(newWin), 350);
    };

    const onSlotUpdate = (slot) => {
      if (slot >= 0 && slot < 45) {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => done(bot.currentWindow), 300);
      }
    };

    timeoutTimer = setTimeout(() => done(bot.currentWindow), timeoutMs);
    bot.on('windowOpen', onWindowOpen);
    if (oldWin) oldWin.on('updateSlot', onSlotUpdate);
  });
}

function safeClickSlot(bot, slot) {
  try {
    const res = bot.clickWindow(slot, 0, 0);
    if (res && typeof res.catch === 'function') {
      res.catch(() => {});
    }
    return true;
  } catch (err) {
    console.warn(`[WorthScanner] Lỗi click slot ${slot}: ${err.message}`);
    return false;
  }
}

function slugifyVariant(str) {
  return normalizeSmallCaps(str || '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'variant';
}

/**
 * Chạy toàn bộ quá trình kết nối 1 host -> đăng nhập -> vào KingSMP -> cào /worth
 */
function runBotOnHost(host, credentials) {
  return new Promise((resolve, reject) => {
    console.log(`\n📡 [WorthScanner] Đang kết nối tới ${host}:${MC_SERVER_PORT} bằng tài khoản [${credentials.username}]...`);

    const bot = mineflayer.createBot({
      host,
      port: MC_SERVER_PORT,
      username: credentials.username,
      auth: credentials.authType === 'microsoft' ? 'microsoft' : 'offline',
      version: '1.20.1',
      viewDistance: 'tiny',
      hideErrors: true,
      logErrors: false,
      checkTimeoutInterval: 60000
    });

    let finished = false;
    let hasSpawned = false;
    let isLoggedIn = false;
    let isEnteringSMP = false;
    let isScanningWorth = false;
    let lastAuthTime = 0;

    const finishSuccess = (data) => {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimeout);
      clearTimeout(overallTimeout);
      try {
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
      } catch (_) {}
      try { bot.quit(); } catch (_) {}
      resolve(data);
    };

    const finishError = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimeout);
      clearTimeout(overallTimeout);
      try { bot.end(); } catch (_) {}
      reject(err);
    };

    // Timeout 35s nếu chưa spawn được vào server (để fallback sang host khác)
    const connectTimeout = setTimeout(() => {
      if (!hasSpawned) {
        finishError(new Error(`Timeout 35s chưa spawn được vào ${host}:${MC_SERVER_PORT}`));
      }
    }, 35000);

    // Timeout tổng 4 phút cho toàn bộ phiên quét 26+ trang
    const overallTimeout = setTimeout(() => {
      finishError(new Error('Timeout tổng 4 phút trong quá trình quét /worth'));
    }, 240000);

    bot.on('error', (err) => {
      const msg = err?.message || String(err);
      if (
        msg.includes('bounds of the managed data') ||
        msg.includes('Attempted to read beyond') ||
        msg.includes('chunk failed to load') ||
        msg.includes('Partial packet')
      ) {
        return;
      }
      console.error(`❌ [Bot Error]: ${msg}`);
      if (!hasSpawned) {
        finishError(new Error(`Lỗi kết nối ${host}: ${msg}`));
      }
    });

    bot.on('kicked', (reason) => {
      const raw = typeof reason === 'string' ? reason : JSON.stringify(reason);
      const clean = cleanMinecraftText(parseMinecraftJSON(reason) || raw);
      console.warn(`⚠️ [Bot Kicked]: ${clean}`);
      finishError(new Error(`Bot bị kick khỏi ${host}: ${clean}`));
    });

    bot.on('end', (reason) => {
      if (!finished) {
        finishError(new Error(`Kết nối tới ${host} bị ngắt đột ngột (${reason || 'unknown'})`));
      }
    });

    bot.once('spawn', () => {
      hasSpawned = true;
      clearTimeout(connectTimeout);
      console.log(`✅ [WorthScanner] Đã spawn vào sảnh KingMC (${host})!`);

      // Chủ động gửi /dn sau 1.5s nếu server chỉ hiển thị Title/Subtitle mà không nhắn chat nhắc lệnh
      setTimeout(() => {
        if (!finished && !isLoggedIn && lastAuthTime === 0) {
          lastAuthTime = Date.now();
          console.log('[WorthScanner] 🔑 Chủ động gửi lệnh đăng nhập (/dn)...');
          try { bot.chat(`/dn ${credentials.password}`); } catch (_) {}
        }
      }, 1500);

      // Fallback mở /menu vào cụm KingSMP sau 6.5s nếu chưa được kích hoạt bởi tin nhắn xác nhận đăng nhập
      setTimeout(() => {
        if (!finished && !isEnteringSMP) {
          console.log('[WorthScanner] ⏳ Kích hoạt quy trình vào cụm KingSMP (fallback timer)...');
          enterKingSMPAndScan();
        }
      }, 6500);
    });

    bot.on('message', (jsonMsg) => {
      const cleanMsg = cleanMinecraftText(jsonMsg.toString());
      if (!cleanMsg) return;
      const lower = cleanMsg.toLowerCase();

      // Chỉ in các dòng hệ thống/auth quan trọng (tránh spam chat toàn server)
      const isPlayerChat = cleanMsg.includes('<') && cleanMsg.includes('>');
      if (!isPlayerChat) {
        console.log(`[KingMC Chat] ${cleanMsg}`);
      }

      if (isPlayerChat) return;

      // Xử lý đăng ký / đăng nhập tự động
      const now = Date.now();
      if (!isLoggedIn && now - lastAuthTime > 2500) {
        if (
          lower.includes('/dk') ||
          lower.includes('/register') ||
          lower.includes('đăng ký') ||
          lower.includes('dang ky') ||
          lower.includes('chưa được đăng ký') ||
          lower.includes('chua duoc dang ky')
        ) {
          lastAuthTime = now;
          console.log('[WorthScanner] 📝 Gửi lệnh đăng ký (/dk)...');
          setTimeout(() => {
            if (!finished) bot.chat(`/dk ${credentials.password} ${credentials.password}`);
          }, 800);
          return;
        }
        if (
          lower.includes('/dn') ||
          lower.includes('/login') ||
          lower.includes('đăng nhập bằng lệnh') ||
          lower.includes('vui lòng đăng nhập') ||
          lower.includes('bạn cần đăng nhập') ||
          lower.includes('ban can dang nhap')
        ) {
          lastAuthTime = now;
          console.log('[WorthScanner] 🔑 Gửi lệnh đăng nhập (/dn)...');
          setTimeout(() => {
            if (!finished) bot.chat(`/dn ${credentials.password}`);
          }, 800);
          return;
        }
      }

      // Phát hiện đã đăng nhập thành công -> vào KingSMP
      if (
        lower.includes('đăng nhập thành công') ||
        lower.includes('dang nhap thanh cong') ||
        lower.includes('bạn đã đăng nhập') ||
        lower.includes('ban da dang nhap') ||
        lower.includes('phiên đăng nhập đã được kết nối') ||
        lower.includes('đăng ký thành công') ||
        lower.includes('dang ky thanh cong')
      ) {
        if (!isLoggedIn) {
          isLoggedIn = true;
          console.log('🎉 [WorthScanner] Đăng nhập sảnh thành công! Đợi 2.5s rồi mở /menu vào KingSMP...');
          setTimeout(() => {
            if (!finished && !isEnteringSMP) {
              enterKingSMPAndScan();
            }
          }, 2500);
        }
      }
    });

    async function enterKingSMPAndScan() {
      if (isEnteringSMP || finished) return;
      isEnteringSMP = true;

      try {
        // 1. Mở /menu ở sảnh chính để chọn cụm KingSMP (Slot 24)
        let menuWin = null;
        for (let attempt = 1; attempt <= 5; attempt++) {
          if (finished) return;
          if (bot.currentWindow) {
            try { bot.closeWindow(bot.currentWindow); } catch (_) {}
            await sleep(400);
          }

          console.log(`[Menu] 📤 Gõ /menu (Lần ${attempt}/5)...`);
          const winPromise = waitForWindowOrUpdate(bot, null, 3500);
          bot.chat('/menu');
          menuWin = await winPromise;

          if (menuWin && menuWin.slots) {
            const title = cleanMinecraftText(parseMinecraftJSON(menuWin.title || ''));
            console.log(`[Menu] ✅ Đã mở GUI: "${title}" (${menuWin.slots.length} slots, windowId: ${menuWin.id})`);
            break;
          }
          console.log('[Menu] ⏳ Chưa thấy GUI /menu mở, đợi 2s rồi thử lại...');
          await sleep(2000);
        }

        if (!menuWin) {
          throw new Error('Không thể mở GUI /menu ở sảnh để vào KingSMP.');
        }

        // Tìm slot KingSMP (mặc định slot 24, tự động kiểm tra fallback theo tên nếu đổi vị trí)
        let smpSlot = 24;
        const slot24 = menuWin.slots[24];
        if (slot24) {
          const s24Name = cleanMinecraftText(parseMinecraftJSON(slot24.customName || slot24.displayName || slot24.name));
          console.log(`[Menu] 📌 Slot 24: "${s24Name}" (${slot24.name})`);
        } else {
          for (let i = 0; i < (menuWin.inventoryStart || 54); i++) {
            const it = menuWin.slots[i];
            if (!it) continue;
            const txt = normalizeSmallCaps(cleanMinecraftText(parseMinecraftJSON(it.customName || it.displayName || '')));
            if (txt.includes('kingsmp') || txt.includes('smp')) {
              smpSlot = i;
              console.log(`[Menu] 📌 Tìm thấy KingSMP tại slot ${i}: "${txt}"`);
              break;
            }
          }
        }

        console.log(`[Menu] 👉 Click slot ${smpSlot} để vào cụm KingSMP...`);
        safeClickSlot(bot, smpSlot);

        // Chờ chuyển cụm sang KingSMP
        console.log('[Menu] ⏳ Đang đợi chuyển sang cụm KingSMP (7 giây)...');
        await sleep(7000);

        if (bot.currentWindow) {
          try { bot.closeWindow(bot.currentWindow); } catch (_) {}
          await sleep(500);
        }

        // 2. Bắt đầu quét /worth
        if (!isScanningWorth && !finished) {
          isScanningWorth = true;
          const result = await scanAllWorthPages(bot);
          finishSuccess(result);
        }
      } catch (err) {
        finishError(err);
      }
    }

    async function scanAllWorthPages(botInstance) {
      console.log('\n====================================================');
      console.log('💰 BẮT ĐẦU QUÉT GUI /WORTH TRÊN CỤM KINGSMP');
      console.log('====================================================');

      // 1. Gõ lệnh /worth (thử tối đa 4 lần)
      let currentWin = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        if (botInstance.currentWindow) {
          try { botInstance.closeWindow(botInstance.currentWindow); } catch (_) {}
          await sleep(400);
        }

        console.log(`[Worth] 📤 Gõ /worth (Lần ${attempt}/4)...`);
        const winPromise = waitForWindowOrUpdate(botInstance, null, 5000);
        botInstance.chat('/worth');
        const win = await winPromise;

        if (win && win.slots) {
          const cleanTitle = cleanMinecraftText(parseMinecraftJSON(win.title || ''));
          const normTitle = normalizeSmallCaps(cleanTitle);
          console.log(`[Worth] 📦 Server mở GUI: "${cleanTitle}" (${win.slots.length} slots, windowId: ${win.id})`);

          // Nếu không phải GUI menu sảnh -> chấp nhận
          if (normTitle.includes('gia vat pham') || normTitle.includes('worth') || win.slots.length >= 90) {
            currentWin = win;
            break;
          }
        }
        console.log('[Worth] ⏳ Chưa mở được GUI /worth, đợi 2.5s thử lại...');
        await sleep(2500);
      }

      if (!currentWin) {
        throw new Error('Không thể mở GUI /worth trên KingSMP sau 4 lần thử.');
      }

      // Đợi thêm nếu slot 0 chưa kịp nạp
      if (isEmptySlot(currentWin.slots[0])) {
        await sleep(600);
        if (botInstance.currentWindow) currentWin = botInstance.currentWindow;
      }

      // In thông tin thanh điều hướng hàng cuối (slot 45..53) của trang 1 để kiểm chứng
      const navSummary = [];
      for (let s = 45; s < Math.min(54, currentWin.slots.length); s++) {
        const navItem = currentWin.slots[s];
        if (navItem && !navItem.name.includes('glass_pane')) {
          const dn = cleanMinecraftText(parseMinecraftJSON(navItem.customName || navItem.displayName || navItem.name));
          navSummary.push(`[${s}] ${navItem.name} ("${dn}")`);
        }
      }
      if (navSummary.length > 0) {
        console.log(`[Worth] 🧭 Thanh điều hướng trang 1: ${navSummary.join(' | ')}`);
      }

      const itemsByKey = new Map();
      const seenItemSignatures = new Set();
      const seenPageSignatures = new Set();
      let pageLoopIndex = 0;
      let knownTotalPages = 0;
      let totalRawItemsParsed = 0;

      while (pageLoopIndex < maxPagesLimit) {
        pageLoopIndex++;
        const cleanTitle = cleanMinecraftText(parseMinecraftJSON(currentWin.title || ''));
        const pageInfo = parseGuiPageInfo(currentWin.title);
        const reportedPage = pageInfo ? pageInfo.current : pageLoopIndex;
        const reportedTotal = pageInfo ? pageInfo.total : 0;

        if (reportedTotal > 1) {
          knownTotalPages = Math.max(knownTotalPages, reportedTotal);
        }

        const pageSig = buildPageSignature(currentWin);
        if (pageLoopIndex > 1 && seenPageSignatures.has(pageSig)) {
          console.log(`[Worth] 🔁 Phát hiện nội dung trang trùng lặp tại "${cleanTitle}" -> Đã quét hết danh sách!`);
          break;
        }
        seenPageSignatures.add(pageSig);

        const maxItemSlots = Math.min(45, currentWin.inventoryStart || 45);
        let pageAddedCount = 0;
        let pageParsedCount = 0;

        for (let slotIdx = 0; slotIdx < maxItemSlots; slotIdx++) {
          const slotItem = currentWin.slots[slotIdx];
          const parsed = parseWorthItem(slotItem, slotIdx, reportedPage);
          if (!parsed) continue;

          pageParsedCount++;
          totalRawItemsParsed++;

          // Tránh ghi trùng cùng 1 vật phẩm giống hệt nhau
          const exactSig = `${parsed.itemId}|${parsed.displayName}|${parsed.sellPriceRaw}|${parsed.category}`;
          if (seenItemSignatures.has(exactSig)) continue;
          seenItemSignatures.add(exactSig);

          // Sinh itemKey duy nhất:
          // - Sách phù phép (enchanted_book) luôn gắn tên phù phép để nhất quán (VD: enchanted_book__sharpness_5)
          // - Các vật phẩm thường dùng trực tiếp itemId (VD: elytra); nếu có biến thể trùng ID thì mới gắn hậu tố
          let itemKey = parsed.itemId === 'enchanted_book'
            ? `${parsed.itemId}__${slugifyVariant(parsed.displayName)}`
            : parsed.itemId;
          if (itemsByKey.has(itemKey)) {
            const variantSlug = slugifyVariant(`${parsed.displayName}_${parsed.category}`);
            itemKey = `${parsed.itemId}__${variantSlug}`;
            let suffix = 2;
            while (itemsByKey.has(itemKey)) {
              itemKey = `${parsed.itemId}__${variantSlug}_${suffix++}`;
            }
          }

          parsed.itemKey = itemKey;
          itemsByKey.set(itemKey, parsed);
          pageAddedCount++;
        }

        console.log(
          `📄 [Trang ${reportedPage}${knownTotalPages > 1 ? `/${knownTotalPages}` : (reportedTotal ? `/${reportedTotal}` : '')}] ` +
          `Title: "${cleanTitle}" (windowId: ${currentWin.id}) | Bóc tách: ${pageParsedCount} item (+${pageAddedCount} mới, Tổng: ${itemsByKey.size})`
        );

        // Điều kiện dừng chuẩn: Khi đã biết tổng số trang > 1 và đã quét xong trang cuối (VD: 26/26)
        if (pageInfo && pageInfo.total > 1 && pageInfo.current >= pageInfo.total) {
          console.log(`🏁 [Worth] Đã quét xong trang cuối cùng (${pageInfo.current}/${pageInfo.total})!`);
          break;
        }

        // Lưu ý QUIRK của KingMC: Trang 1 tiêu đề ghi "(1/1)" nhưng click slot 53 vẫn mở ra "(2/26)"!
        // Vì vậy ta LUÔN thử click slot 53 nếu chưa đạt trang cuối thực sự.
        const nextBtn = currentWin.slots[53];
        if (pageLoopIndex > 1 && knownTotalPages === 0 && isEmptyOrDecorNavSlot(nextBtn)) {
          console.log('[Worth] ℹ️ Không thấy nút chuyển trang ở slot 53 -> Dừng quét.');
          break;
        }

        let movedToNextPage = false;
        for (let clickTry = 1; clickTry <= 2; clickTry++) {
          await sleep(clickTry === 1 ? delayBetweenPages : 2000);

          const prevWinId = currentWin.id;
          const prevTitle = cleanTitle;
          const nextWinPromise = waitForWindowOrUpdate(botInstance, prevWinId, 4500);

          console.log(`👉 [Worth] Click slot 53 (windowId: ${prevWinId}${clickTry > 1 ? `, thử lại #${clickTry}` : ''})...`);
          const clicked = safeClickSlot(botInstance, 53);
          if (!clicked) break;

          let nextWin = await nextWinPromise;
          if (!nextWin || !nextWin.slots) {
            console.log('[Worth] ℹ️ GUI đã đóng sau khi click slot 53.');
            break;
          }

          // Nếu packet slot tới hơi chậm, đợi thêm 400ms
          if (isEmptySlot(nextWin.slots[0])) {
            await sleep(400);
            if (botInstance.currentWindow) nextWin = botInstance.currentWindow;
          }

          const nextSig = buildPageSignature(nextWin);
          const nextTitle = cleanMinecraftText(parseMinecraftJSON(nextWin.title || ''));
          if (nextWin.id !== prevWinId || nextSig !== pageSig || nextTitle !== prevTitle) {
            currentWin = nextWin;
            movedToNextPage = true;
            break;
          }

          console.log(`⚠️ [Worth] Trang chưa đổi sau lần click #${clickTry} (vẫn là "${nextTitle}").`);
        }

        if (!movedToNextPage) {
          console.log('🏁 [Worth] Nội dung GUI không đổi sau khi click slot 53 -> Đã tới trang cuối!');
          break;
        }
      }

      return {
        host,
        pagesScanned: pageLoopIndex,
        knownTotalPages: knownTotalPages || pageLoopIndex,
        totalRawItemsParsed,
        items: Array.from(itemsByKey.values())
      };
    }
  });
}

async function main() {
  const startTime = Date.now();
  const credentials = loadCredentials();

  console.log('====================================================');
  console.log('🚀 KHỞI ĐỘNG WORTH PRICE SCANNER (KINGMC.VN -> MONGODB)');
  console.log(`🤖 Tài khoản Bot: [${credentials.username}]`);
  console.log(`🌐 Hosts ưu tiên: ${MC_SERVER_HOSTS.join(', ')}`);
  console.log(`⏱️ Độ trễ mỗi trang: ${delayBetweenPages}ms`);
  console.log('====================================================');

  // 1. Kết nối MongoDB trước để chắc chắn DB sẵn sàng
  console.log('\n[1/3] Đang kết nối tới MongoDB Atlas...');
  const mongoOk = await connectMongo();
  if (!mongoOk) {
    throw new Error('Không thể kết nối MongoDB Atlas! Vui lòng kiểm tra MONGODB_URI trong .env.');
  }

  // 2. Kết nối bot vào KingMC (thử lần lượt từng host; tự động reconnect ngay khi gặp bước "XÁC MINH THÀNH CÔNG!")
  console.log('\n[2/3] Đang kết nối Bot Minecraft vào KingSMP để cào /worth...');
  let scanResult = null;
  let lastErr = null;

  for (const host of MC_SERVER_HOSTS) {
    for (let hostAttempt = 1; hostAttempt <= 3; hostAttempt++) {
      try {
        scanResult = await runBotOnHost(host, credentials);
        break;
      } catch (err) {
        lastErr = err;
        const msgLower = String(err.message || '').toLowerCase();
        const isVerifyReconnect =
          msgLower.includes('xác minh thành công') ||
          msgLower.includes('xac minh thanh cong') ||
          msgLower.includes('vào lại server') ||
          msgLower.includes('vao lai server');

        if (isVerifyReconnect && hostAttempt < 3) {
          console.log(`🔄 [WorthScanner] KingMC vừa hoàn tất xác minh kết nối [${host}]! Đợi 3s rồi tự động vào lại...`);
          await sleep(3000);
          continue;
        }
        console.warn(`⚠️ [WorthScanner] Thất bại trên host [${host}] (Lần ${hostAttempt}): ${err.message}`);
        break;
      }
    }
    if (scanResult) break;
  }

  if (!scanResult) {
    throw lastErr || new Error('Không thể quét /worth trên tất cả các host.');
  }

  const { items, pagesScanned, knownTotalPages } = scanResult;
  console.log(`\n✅ Đã bóc tách thành công ${items.length} vật phẩm duy nhất từ ${pagesScanned} trang /worth!`);

  if (items.length === 0) {
    throw new Error('Không bóc tách được vật phẩm nào từ GUI /worth!');
  }

  // 3. Lưu backup JSON cục bộ & ghi toàn bộ vào MongoDB Atlas
  console.log('\n[3/3] Đang ghi dữ liệu vào file backup JSON và MongoDB Atlas...');
  const dataDir = path.dirname(OUTPUT_JSON_FILE);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const jsonPayload = {
    scrapedAt: new Date().toISOString(),
    serverHost: scanResult.host,
    pagesScanned,
    totalPages: knownTotalPages,
    totalItems: items.length,
    items
  };
  fs.writeFileSync(OUTPUT_JSON_FILE, JSON.stringify(jsonPayload, null, 2), 'utf8');
  console.log(`💾 Đã lưu file JSON dự phòng tại: ${OUTPUT_JSON_FILE}`);

  const dbRes = await bulkUpsertItemWorths(items);
  const ItemWorthModel = getItemWorthModel();

  // Nếu đã quét trọn vẹn tất cả các trang, dọn dẹp các khóa cũ không còn tồn tại trong /worth
  let prunedCount = 0;
  if (pagesScanned >= knownTotalPages && items.length >= 500) {
    const validKeys = items.map(i => i.itemKey);
    const delRes = await ItemWorthModel.deleteMany({ itemKey: { $nin: validKeys } });
    prunedCount = delRes.deletedCount || 0;
    if (prunedCount > 0) {
      console.log(`🧹 Đã dọn ${prunedCount} bản ghi cũ không còn tồn tại trong bảng giá /worth.`);
    }
  }

  const totalInDb = await ItemWorthModel.countDocuments({});

  // Thống kê theo phân loại (category)
  const categoryCounts = {};
  for (const it of items) {
    const cat = it.category || 'unknown';
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
  }

  const durationSec = Math.round((Date.now() - startTime) / 1000);
  console.log('\n====================================================');
  console.log('🎉 TỔNG KẾT QUÉT GIÁ /WORTH -> MONGODB');
  console.log(`📄 Số trang đã quét: ${pagesScanned} / ${knownTotalPages}`);
  console.log(`📦 Tổng vật phẩm bóc tách: ${items.length}`);
  console.log(`🗄️ MongoDB Upsert: ${dbRes.upsertedCount} thêm mới | ${dbRes.modifiedCount} cập nhật | ${dbRes.matchedCount} khớp`);
  console.log(`📊 Tổng số bản ghi trong collection [itemworths]: ${totalInDb}`);
  console.log(`🏷️ Phân loại (${Object.keys(categoryCounts).length} nhóm):`, categoryCounts);
  console.log(`⏱️ Thời gian thực thi: ${durationSec} giây`);
  console.log('====================================================');

  // In thử 5 vật phẩm mẫu (ưu tiên có elytra nếu xuất hiện)
  const sampleItems = [];
  const elytraItem = items.find(i => i.itemId === 'elytra');
  if (elytraItem) sampleItems.push(elytraItem);
  for (const it of items) {
    if (sampleItems.length >= 5) break;
    if (!sampleItems.includes(it)) sampleItems.push(it);
  }
  console.log('\n🔎 Mẫu dữ liệu đã lưu:');
  console.table(
    sampleItems.map(i => ({
      itemKey: i.itemKey,
      displayName: i.displayName,
      sellPriceRaw: i.sellPriceRaw,
      sellPrice: i.sellPrice,
      multiplier: i.multiplierRaw,
      category: i.category,
      page: i.page
    }))
  );

  await mongoose.disconnect().catch(() => {});
  process.exit(0);
}

main().catch(async (err) => {
  console.error('\n❌ [WorthScanner] Tiến trình thất bại:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
