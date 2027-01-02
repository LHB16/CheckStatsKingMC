/**
 * mc-bot.js - Persistent Minecraft Bot
 * @description Quản lý một session bot cắm liên tục (AFK) với các tính năng auto-reconnect, chạy macro /menu, lấy stats và lấy order.
 */

const mineflayer = require('mineflayer');
const EventEmitter = require('events');
const dns = require('dns');
const skinHelper = require('./helpers/skinHelper');
const { parseProxyString, getProxySignature, createProxySocket } = require('./helpers/proxyHelper');

// Tọa độ xác nhận khu vực Sảnh KingMC:
// - Tọa độ 1: Phòng Auth (/dn hoặc /dk)
// - Tọa độ 2: Sảnh chính chọn cụm (/menu)
const LOBBY_AUTH_COORD = { x: 4.50, y: 119.00, z: 3.50, tolXZ: 2.0, tolY: 3.0 };
const LOBBY_MENU_COORD = { x: 0.50, y: 41.00, z: 0.80, tolXZ: 2.0, tolY: 3.0 };
const MENU_INITIAL_DELAY_MS = 3500;
const MENU_RETRY_ATTEMPTS = 3;
const MENU_RETRY_INTERVAL_MS = 3500;
const MENU_RETRY_PAUSE_MS = 1500;
const MAX_LOBBY_MENU_CYCLES = 4;

function isNearCoord(pos, target) {
  if (!pos || !target) return false;
  return (
    Math.abs(pos.x - target.x) <= target.tolXZ &&
    Math.abs(pos.y - target.y) <= target.tolY &&
    Math.abs(pos.z - target.z) <= target.tolXZ
  );
}

// Hàm loại bỏ mã màu Minecraft (§a, &a, &#RRGGBB, §x..., v.v.)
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

// Bảng tra cứu chuẩn hóa ký tự Small Caps từ GUI Minecraft sang chữ thường ASCII
const SMALL_CAPS_MAP = {
  'đ': 'd', 'Đ': 'd',
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ғ': 'f', 'ɢ': 'g', 'ʜ': 'h',
  'ɪ': 'i', 'Ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o',
  'ᴘ': 'p', 'ǫ': 'q', 'ʀ': 'r', 'Ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v',
  'ᴡ': 'w', 'x': 'x', 'ʏ': 'y', 'ᴢ': 'z'
};
const SMALL_CAPS_REGEX = /[đĐᴀʙᴄᴅᴇғɢʜɪꞮᴊᴋʟᴍɴᴏᴘǫʀƦꜱᴛᴜᴠᴡxʏᴢ]/gu;

// Chuẩn hóa phông chữ Small Caps độc lạ của Server Minecraft (ví dụ: đơɴ ʜàɴɢ ᴄủᴀ -> don hang cua)
function normalizeSmallCaps(str) {
  if (!str) return '';
  return String(str)
    .replace(SMALL_CAPS_REGEX, ch => SMALL_CAPS_MAP[ch] || ch)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

// Bảng lọc chính xác Minecraft Item ID dùng chung cho cả AH và Order
function getExactItemIdFilter(query) {
  const rawTarget = (query || '').toLowerCase().trim();
  const normalizedTarget = normalizeSmallCaps(rawTarget).replace(/[\s_\-]+/g, '');
  if (!normalizedTarget) return null;

  const exactFilterMap = {
    'bone': 'bone',
    'xuong': 'bone',
    'boneblock': 'bone_block',
    'khoixuong': 'bone_block',
    'kelp': 'kelp',
    'taobe': 'kelp',
    'driedkelp': 'dried_kelp',
    'taobekho': 'dried_kelp',
    'driedkelpblock': 'dried_kelp_block',
    'khoitaobekho': 'dried_kelp_block'
  };

  return exactFilterMap[normalizedTarget] || null;
}

// Kiểm tra xem slot có trống hoặc chỉ là item trang trí/kính/barrier/air hay không
function isEmptyOrDecorSlot(item) {
  if (!item) return true;
  const nameLower = (item.name || '').toLowerCase();
  return !nameLower || nameLower === 'air' || nameLower.includes('pane') || nameLower === 'barrier';
}

// Trích xuất thông tin phân trang dạng "(1/4)" từ tiêu đề GUI
function parseGuiPageInfo(rawTitle) {
  const clean = cleanMinecraftText(parseMinecraftJSON(rawTitle || ''));
  const match = clean.match(/\((\d+)\s*\/\s*(\d+)\)/);
  if (!match) return null;
  const current = parseInt(match[1], 10);
  const total = parseInt(match[2], 10);
  if (isNaN(current) || isNaN(total) || total <= 0) return null;
  return { current, total };
}

// Tạo chữ ký nội dung trang GUI (tiêu đề + 45 ô đầu) để phát hiện khi trang không đổi
function buildGuiPageSignature(win) {
  if (!win || !win.slots) return '';
  const title = cleanMinecraftText(parseMinecraftJSON(win.title || ''));
  const maxSlots = Math.min(45, win.inventoryStart || 45);
  const slotParts = [];
  for (let i = 0; i < maxSlots; i++) {
    const item = win.slots[i];
    if (!item) continue;
    const dn = cleanMinecraftText(parseMinecraftJSON(item.customName || item.displayName || ''));
    slotParts.push(`${i}:${item.name}:${item.count || 1}:${dn}`);
  }
  return `${title}||${slotParts.join('|')}`;
}

// Bóc tách công dụng & hạn sử dụng của công cụ Amethyst dựa vào dòng mốc cố định "ʜạɴ sử ᴅụɴɢ:"
function extractAmethystToolInfo(loreArray) {
  if (!Array.isArray(loreArray) || loreArray.length === 0) {
    return { toolEffect: null, toolDuration: null };
  }

  const cleanLines = loreArray
    .map(line => cleanMinecraftText(line).trim())
    .filter(Boolean);

  const isAhMetaLine = (cleanLine) => {
    const norm = normalizeSmallCaps(cleanLine);
    const lower = cleanLine.toLowerCase();
    return (
      norm.includes('gia:') || lower.includes('giá:') ||
      norm.includes('nguoi ban') || lower.includes('người bán') ||
      norm.includes('het han') || lower.includes('hết hạn') ||
      norm.includes('so luong') || lower.includes('số lượng') ||
      norm.includes('bam vao de') || lower.includes('bấm vào để')
    );
  };

  for (let idx = 0; idx < cleanLines.length; idx++) {
    const line = cleanLines[idx];
    const normLine = normalizeSmallCaps(line);

    if (normLine.includes('han su dung')) {
      let toolEffect = null;
      let toolDuration = null;

      // Dòng ngay phía trên mốc "ʜạɴ sử ᴅụɴɢ:" là công dụng
      if (idx > 0 && !isAhMetaLine(cleanLines[idx - 1])) {
        toolEffect = cleanLines[idx - 1];
      }

      // Kiểm tra xem thời gian có nằm cùng dòng sau dấu ":" không
      if (line.includes(':')) {
        const afterColon = line.split(':').slice(1).join(':').trim();
        if (afterColon) {
          toolDuration = afterColon;
        }
      }

      // Nếu không có sau dấu ":", lấy dòng ngay phía dưới mốc "ʜạɴ sử ᴅụɴɢ:"
      if (!toolDuration && idx + 1 < cleanLines.length && !isAhMetaLine(cleanLines[idx + 1])) {
        toolDuration = cleanLines[idx + 1];
      }

      return { toolEffect, toolDuration };
    }
  }

  return { toolEffect: null, toolDuration: null };
}

// Helper gen chuỗi ngẫu nhiên 10 ký tự (chữ hoa, chữ thường, số)
function generateRandomUsername(length = 10) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

// Hàm làm sạch tên người đặt đơn hàng (loại bỏ mọi tiền tố "Đơn hàng của", "ĐƠN HÀNG CỦA", "đơɴ ʜàɴɢ ᴄủᴀ",...)
function cleanBuyerName(str) {
  if (!str) return 'Ẩn danh';
  let cleanText = cleanMinecraftText(str);
  let normalized = normalizeSmallCaps(cleanText);

  const prefixMatch = normalized.match(/^(?:don\s*hang|order)?(?:\s*(?:cua|of))?[\s:\-#]*/iu);
  if (prefixMatch && prefixMatch[0].length > 0) {
    const prefixLen = prefixMatch[0].length;
    let buyerPart = cleanText.substring(prefixLen).trim();
    buyerPart = buyerPart.replace(/^[:\-\s#]+/, '').trim();
    if (buyerPart) return buyerPart;
  }

  cleanText = cleanText.replace(/^(?:đơn\s*hàng|don\s*hang|order)?(?:\s*(?:của|cua|of))?[\s:\-#]*/iu, '').trim();
  cleanText = cleanText.replace(/^[:\-\s#]+/, '').trim();
  return cleanText || 'Ẩn danh';
}

// Map tên màu Minecraft sang mã §
const MC_COLOR_CODES = {
  'black': '§0', 'dark_blue': '§1', 'dark_green': '§2', 'dark_aqua': '§3',
  'dark_red': '§4', 'dark_purple': '§5', 'gold': '§6', 'gray': '§7',
  'dark_gray': '§8', 'blue': '§9', 'green': '§a', 'aqua': '§b',
  'red': '§c', 'light_purple': '§d', 'yellow': '§e', 'white': '§f'
};

// Hàm parse chuẩn Minecraft JSON Text Component (có đệ quy đọc extra, text và gắn mã màu)
// Tối ưu an toàn tuyệt đối chống ReDoS bằng cắt chuỗi indexOf thay vì Regex lặp nguy hiểm
function parseMinecraftJSON(input) {
  if (!input) return '';

  if (typeof input === 'string') {
    let str = input.trim();
    if (str.startsWith('{') || str.startsWith('[')) {
      try {
        const obj = JSON.parse(str);
        return parseMinecraftJSON(obj);
      } catch (e) {}
    }

    // Nếu chuỗi chứa JSON component lồng bên trong (ví dụ: "Tiền tố {"text":"Nội dung",...}")
    const firstBrace = str.indexOf('{');
    const lastBrace = str.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const prefixText = str.slice(0, firstBrace).trim();
      const jsonCandidate = str.slice(firstBrace, lastBrace + 1);
      try {
        const parsedJson = JSON.parse(jsonCandidate);
        const innerText = parseMinecraftJSON(parsedJson);
        if (innerText) return (prefixText ? prefixText + ' ' : '') + innerText;
      } catch (e) {}
    }

    return str.replace(/\{"color"[^}]*\}/gi, '').trim();
  }

  if (Array.isArray(input)) {
    return input.map(i => parseMinecraftJSON(i)).join('');
  }

  if (typeof input === 'object') {
    let result = '';
    let colorPrefix = '';

    if (input.color && MC_COLOR_CODES[input.color]) {
      colorPrefix = MC_COLOR_CODES[input.color];
    }
    
    if (input.value !== undefined && typeof input.value === 'string') {
      try {
        const obj = JSON.parse(input.value);
        return colorPrefix + parseMinecraftJSON(obj);
      } catch (e) {
        result = String(input.value);
      }
    }

    if (input[''] !== undefined) {
      if (typeof input[''] === 'string') result += input[''];
      else if (typeof input[''] === 'object' && input[''].value) result += String(input[''].value);
    }
    
    if (input.text !== undefined) {
      if (typeof input.text === 'string') result += input.text;
      else if (typeof input.text === 'object' && input.text.value) result += String(input.text.value);
    }
    
    if (input.extra && Array.isArray(input.extra)) {
      result += parseMinecraftJSON(input.extra);
    }
    
    result = result.replace(/\{"color".*?\}/gi, '').trim();
    return result ? (colorPrefix + result) : '';
  }
  
  return String(input).replace(/\{"color".*?\}/gi, '').trim();
}

// Helper giải mã NBT/Component chứa Lore của vật phẩm trong Mineflayer
function extractLoreFromNbt(nbt) {
  if (!nbt) return [];
  
  const root = nbt.value || nbt;
  let rawLore = null;
  
  if (root.display) {
    const displayVal = root.display.value || root.display;
    if (displayVal) {
      rawLore = displayVal.lore || displayVal.Lore;
    }
  }
  
  if (!rawLore && root['minecraft:lore']) {
    rawLore = root['minecraft:lore'];
  }
  if (!rawLore && root.lore) {
    rawLore = root.lore;
  }
  
  if (!rawLore) return [];
  
  let lines = rawLore.value !== undefined ? rawLore.value : rawLore;
  if (lines && lines.value !== undefined) {
    lines = lines.value;
  }
  if (typeof lines === 'string') lines = [lines];
  if (!Array.isArray(lines)) return [];
  
  return lines.map(line => {
    let content = line;
    if (line && typeof line === 'object' && line.value !== undefined) {
      content = line.value;
    }
    return parseMinecraftJSON(content);
  }).filter(Boolean);
}

// Hàm sinh Username ngẫu nhiên
function generateRandomUsername(length = 12) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

// Helper đợi sự kiện GUI trang mới mở ra (windowOpen) hoặc các slot được cập nhật (updateSlot)
function waitForGuiUpdate(bot, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let isResolved = false;
    let debounceTimer = null;
    let timeoutTimer = null;
    let trackedWindow = null;

    const detachWindow = () => {
      if (trackedWindow) {
        trackedWindow.removeListener('updateSlot', onSlotUpdate);
        trackedWindow = null;
      }
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      bot.removeListener('windowOpen', onWindowOpen);
      detachWindow();
    };

    const done = () => {
      if (isResolved) return;
      isResolved = true;
      cleanup();
      resolve(bot.currentWindow);
    };

    timeoutTimer = setTimeout(() => {
      done();
    }, timeoutMs);

    const onSlotUpdate = (slot) => {
      if (slot >= 0 && slot < 45) {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(done, 180);
      }
    };

    const attachWindow = (win) => {
      if (!win || win === trackedWindow) return;
      detachWindow();
      trackedWindow = win;
      trackedWindow.on('updateSlot', onSlotUpdate);
    };

    const onWindowOpen = (win) => {
      attachWindow(win || bot.currentWindow);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(done, 250);
    };

    bot.once('windowOpen', onWindowOpen);
    if (bot.currentWindow) {
      attachWindow(bot.currentWindow);
    }
  });
}

// Kiểm tra xem cửa sổ hiện tại có phải Menu tổng /leaderboard hay không
function isMainLeaderboardMenuWindow(win) {
  if (!win) return false;
  const rawTitle = parseMinecraftJSON(win.title || '');
  const normTitle = normalizeSmallCaps(cleanMinecraftText(rawTitle));
  const slots = Array.isArray(win.slots) ? win.slots : [];
  const maxCheck = Math.min(27, win.inventoryStart || 27, slots.length);
  const hasPlayerHead = slots.slice(0, maxCheck).some(item => item && item.name === 'player_head');

  if (normTitle.includes('leaderboard') && !normTitle.includes('top')) {
    return true;
  }

  // Menu tổng /leaderboard có emerald (slot 0), amethyst_shard (slot 1) và không có player_head
  const hasCategoryIcons = Boolean(
    slots[0] && slots[0].name === 'emerald' &&
    slots[1] && slots[1].name === 'amethyst_shard'
  );
  return hasCategoryIcons && !hasPlayerHead;
}

// Kiểm tra xem cửa sổ hiện tại có phải Sub-GUI Top Players (ᴛᴏᴘ ...) hay không
function isTopPlayersLeaderboardWindow(win) {
  if (!win || isMainLeaderboardMenuWindow(win)) return false;
  const rawTitle = parseMinecraftJSON(win.title || '');
  const normTitle = normalizeSmallCaps(cleanMinecraftText(rawTitle));
  const slots = Array.isArray(win.slots) ? win.slots : [];
  const maxCheck = Math.min(45, win.inventoryStart || 45, slots.length);
  const hasPlayerHead = slots.slice(0, maxCheck).some(item => item && item.name === 'player_head');
  return normTitle.includes('top') || hasPlayerHead;
}

// Trích xuất danh sách người chơi từ Sub-GUI Top Players
function parseLeaderboardWindowPlayers(win) {
  if (!win || !Array.isArray(win.slots)) return [];
  const maxSlots = Math.min(45, win.inventoryStart || 45, win.slots.length);
  const players = [];

  for (let s = 0; s < maxSlots; s++) {
    const item = win.slots[s];
    if (!item || isEmptyOrDecorSlot(item)) continue;

    const itemNameLower = (item.name || '').toLowerCase();
    if (itemNameLower === 'arrow' || itemNameLower === 'paper') continue;

    const customName = item.customName ? cleanMinecraftText(parseMinecraftJSON(item.customName)) : null;
    const displayName = item.displayName ? cleanMinecraftText(parseMinecraftJSON(item.displayName)) : null;
    const fullName = customName || displayName || item.name;

    let lore = [];
    if (Array.isArray(item.customLore) && item.customLore.length > 0) {
      lore = item.customLore
        .map(line => cleanMinecraftText(parseMinecraftJSON(line)))
        .filter(Boolean);
    } else {
      lore = extractLoreFromNbt(item.nbt)
        .map(line => cleanMinecraftText(parseMinecraftJSON(line)))
        .filter(Boolean);
    }

    const isPlayerHead = itemNameLower === 'player_head';
    const hasRankPrefix = /^#\d+\s+\S/.test(fullName);

    if (isPlayerHead || hasRankPrefix) {
      let rank = players.length + 1;
      let username = fullName;
      const rankMatch = username.match(/^#(\d+)\s*(.*)$/);
      if (rankMatch) {
        rank = parseInt(rankMatch[1], 10);
        username = rankMatch[2].trim();
      }

      // Trích xuất skin từ NBT của player_head nếu có
      if (item.nbt && username) {
        try {
          const skinData = skinHelper.extractSkinDataFromNbt(item.nbt);
          if (skinData && skinData.url) {
            skinHelper.saveSkin(username, skinData.url, skinData.model);
          }
        } catch (_) {}
      }

      let value = '0';
      for (const line of lore) {
        const cl = cleanMinecraftText(parseMinecraftJSON(line));
        const normCl = normalizeSmallCaps(cl);
        if (cl && !normCl.includes('click') && !normCl.includes('bam vao') && !normCl.includes('trang')) {
          value = cl;
          break;
        }
      }

      players.push({
        rank,
        username: username || `Người chơi #${rank}`,
        value,
        skinUrl: skinHelper.getAvatarUrl(username, 64, true)
      });
    }
  }

  players.sort((a, b) => a.rank - b.rank);
  return players;
}

function checkIpLimit(text) {
  if (!text || typeof text !== 'string') return false;
  const t = text.toLowerCase();
  return t.includes('vượt quá giới hạn tối đa đăng ký') ||
         t.includes('vuot qua gioi han toi da dang ky') ||
         (t.includes('vượt quá giới hạn') && t.includes('đăng ký')) ||
         (t.includes('vuot qua gioi han') && t.includes('dang ky')) ||
         (t.includes('giới hạn') && t.includes('đăng ký') && t.includes('tài khoản')) ||
         (t.includes('gioi han') && t.includes('dang ky') && t.includes('tai khoan')) ||
         t.includes('your ip is banned') ||
         t.includes('địa chỉ ip của bạn đã bị') ||
         t.includes('dia chi ip cua ban da bi') ||
         t.includes('ip bị cấm') ||
         t.includes('ip bi cam');
}

function checkServerMaintenance(text) {
  if (!text || typeof text !== 'string') return false;
  const t = text.toLowerCase();
  const norm = normalizeSmallCaps(text);
  return t.includes('máy chủ bảo trì') ||
         t.includes('may chu bao tri') ||
         norm.includes('may chu bao tri') ||
         t.includes('server bảo trì') ||
         t.includes('server bao tri') ||
         (t.includes('bảo trì') && t.includes('quay lại')) ||
         (norm.includes('bao tri') && norm.includes('quay lai')) ||
         (t.includes('4h30') && t.includes('5h'));
}

// Parse văn bản Minecraft JSON cho thông báo kick/ban mà vẫn GIỮ nguyên ký tự xuống dòng (\n) và khoảng trắng giữa các mảnh component
function parseMinecraftReasonText(input) {
  if (!input) return '';

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return parseMinecraftReasonText(JSON.parse(trimmed));
      } catch (e) {}
    }

    const firstBrace = input.indexOf('{');
    const lastBrace = input.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const prefixText = input.slice(0, firstBrace);
      const jsonCandidate = input.slice(firstBrace, lastBrace + 1);
      try {
        const parsedJson = JSON.parse(jsonCandidate);
        const innerText = parseMinecraftReasonText(parsedJson);
        if (innerText) {
          const joiner = prefixText && !/[\s\n]$/.test(prefixText) && !/^[\s\n]/.test(innerText) ? ' ' : '';
          return prefixText + joiner + innerText;
        }
      } catch (e) {}
    }

    return input.replace(/\{"color"[^}]*\}/gi, '');
  }

  if (Array.isArray(input)) {
    return input.map(item => parseMinecraftReasonText(item)).join('');
  }

  if (typeof input === 'object') {
    let result = '';

    if (input.value !== undefined && typeof input.value === 'string') {
      const valTrimmed = input.value.trim();
      if (valTrimmed.startsWith('{') || valTrimmed.startsWith('[')) {
        try {
          return parseMinecraftReasonText(JSON.parse(valTrimmed));
        } catch (e) {}
      }
      result += input.value;
    }

    if (input[''] !== undefined) {
      if (typeof input[''] === 'string') result += input[''];
      else if (typeof input[''] === 'object' && input[''].value !== undefined) result += parseMinecraftReasonText(input[''].value);
    }

    if (input.text !== undefined) {
      if (typeof input.text === 'string') result += input.text;
      else if (typeof input.text === 'object' && input.text.value !== undefined) result += parseMinecraftReasonText(input.text.value);
    }

    if (Array.isArray(input.with) && input.with.length > 0 && !result) {
      result += input.with.map(item => parseMinecraftReasonText(item)).filter(Boolean).join(': ');
    }

    if (Array.isArray(input.extra)) {
      result += parseMinecraftReasonText(input.extra);
    }

    return result.replace(/\{"color".*?\}/gi, '');
  }

  return String(input).replace(/\{"color".*?\}/gi, '');
}

// Chuẩn hóa thông báo kick/ban thành nhiều dòng dễ đọc (hoặc 1 dòng ngăn cách bởi " | ")
// Tự tách các nhãn bị dính chữ từ plugin ban (VD: server!Banned on:, ConsoleReason:, balExpires in:)
function formatBanOrKickReason(rawText, { singleLine = false } = {}) {
  if (!rawText) return '';
  let formatted = cleanMinecraftText(rawText).replace(/\r\n?/g, '\n');

  formatted = formatted.replace(
    /([^\n])\s*(?:\|\s*)?(?=(?:Banned on|Banned by|Reason|Expires in|Time left|Duration|Appeal|Unban|Ngày bị cấm|Ngay bi cam|Lý do|Ly do|Lí do|Li do|Thời hạn|Thoi han|Người cấm|Nguoi cam|Bị cấm bởi|Bi cam boi|Kháng cáo tại|Khang cao tai|Kháng cáo|Khang cao)\s*:)/gi,
    '$1\n'
  );

  const lines = formatted
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);

  return singleLine ? lines.join(' | ') : lines.join('\n');
}

function isKingMcSystemNotice(text) {
  if (!text || typeof text !== 'string') return false;
  const lower = cleanMinecraftText(text).toLowerCase();
  return (
    lower.includes('điều này là bị cấm') ||
    lower.includes('dieu nay la bi cam') ||
    lower.includes('điều này bị cấm') ||
    lower.includes('dieu nay bi cam')
  );
}

const BAN_OR_SYSTEM_LABEL_PREFIX_RE = /^(?:banned on|banned by|reason|expires in|time left|duration|appeal|unban|ngày bị cấm|ngay bi cam|lý do|ly do|lí do|li do|thời hạn|thoi han|người cấm|nguoi cam|bị cấm bởi|bi cam boi|kháng cáo tại|khang cao tai|kháng cáo|khang cao|thông báo|thong bao|hệ thống|he thong|cảnh báo|canh bao|warning|notice|system|server|login_\d+)\s*:/i;
const PLAYER_CHAT_COLON_RE = /^(?:\[[^\]]+\]\s*)*[a-zA-Z0-9_]{3,16}\s*:\s+/;

function isLobbySessionRestoreNotice(text) {
  if (!text || typeof text !== 'string') return false;
  const lower = cleanMinecraftText(text).toLowerCase();
  return (
    lower.includes('phiên đăng nhập đã được kết nối') ||
    lower.includes('phien dang nhap da duoc ket noi')
  );
}

function isLikelyPlayerChatMessage(text, { isReady = false } = {}) {
  if (!text || typeof text !== 'string') return false;
  const cleaned = cleanMinecraftText(text);
  if (!cleaned) return false;
  if (cleaned.includes('<') && cleaned.includes('>')) return true;
  if (isReady && /\s*[»›]\s*/.test(cleaned)) return true;
  if (PLAYER_CHAT_COLON_RE.test(cleaned) && !BAN_OR_SYSTEM_LABEL_PREFIX_RE.test(cleaned)) {
    return true;
  }
  return false;
}

function checkBanNotice(text, { fromKick = false } = {}) {
  if (!text || typeof text !== 'string') return false;
  if (isKingMcSystemNotice(text)) return false;

  const lower = cleanMinecraftText(text).toLowerCase();
  if (!lower) return false;

  const hasStrongBanSignature =
    lower.includes('you are banned') ||
    lower.includes('banned from this server') ||
    lower.includes('you have been banned') ||
    lower.includes('permanently banned') ||
    lower.includes('temporarily banned') ||
    lower.includes('banned on:') ||
    lower.includes('banned by:') ||
    lower.includes('bạn đã bị cấm') ||
    lower.includes('ban da bi cam') ||
    lower.includes('bạn bị cấm vào server') ||
    lower.includes('ban bi cam vao server') ||
    lower.includes('bị cấm vào server') ||
    lower.includes('bi cam vao server') ||
    lower.includes('ngày bị cấm:') ||
    lower.includes('ngay bi cam:') ||
    lower.includes('kháng cáo tại:') ||
    lower.includes('khang cao tai:') ||
    lower.includes('bạn đã bị ban') ||
    lower.includes('ban da bi ban') ||
    lower.includes('phạt cấm') ||
    lower.includes('phat cam') ||
    lower.includes('blacklisted') ||
    (lower.includes('permanently') && /\bban(?:ned)?\b/i.test(lower));

  if (hasStrongBanSignature) return true;
  if (
    fromKick &&
    (/\bban(?:ned)?\b/i.test(lower) || lower.includes('bị cấm') || lower.includes('bi cam'))
  ) {
    return true;
  }
  return false;
}

function checkClusterRejectNotice(text) {
  if (!text || typeof text !== 'string') return false;
  if (isKingMcSystemNotice(text)) return false;

  const lower = cleanMinecraftText(text).toLowerCase();
  if (!lower) return false;

  // Bỏ qua thông báo chuyển cụm/đăng nhập bình thường
  if (
    lower.includes('đang kết nối') ||
    lower.includes('dang ket noi') ||
    lower.includes('connecting to') ||
    lower.includes('đăng nhập thành công') ||
    lower.includes('dang nhap thanh cong') ||
    lower.includes('đăng ký thành công') ||
    lower.includes('dang ky thanh cong')
  ) {
    return false;
  }

  return (
    lower.includes('unable to connect') ||
    lower.includes('could not connect') ||
    lower.includes('kicked whilst connecting') ||
    lower.includes('kicked from') ||
    lower.includes('không thể kết nối') ||
    lower.includes('khong the ket noi') ||
    lower.includes('không thể vào') ||
    lower.includes('khong the vao') ||
    lower.includes('bị kick') ||
    lower.includes('bi kick') ||
    lower.includes('you are not whitelisted') ||
    lower.includes('server is full') ||
    lower.includes('máy chủ đã đầy') ||
    lower.includes('may chu da day') ||
    /\blogin_\d+\s*:/i.test(lower)
  );
}

function isNetworkTransportError(text) {
  if (!text) return false;
  const lower = String(text).toLowerCase();
  return (
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('epipe') ||
    lower.includes('econnrefused') ||
    lower.includes('ehostunreach') ||
    lower.includes('enetunreach') ||
    lower.includes('econnaborted') ||
    lower.includes('socket hang up') ||
    lower.includes('keepaliveerror') ||
    lower.includes('timed out') ||
    lower.includes('readtimeoutexception') ||
    lower.includes('proxy connection failed') ||
    lower.includes('connect watchdog timeout') ||
    lower.includes('stuck at lobby menu')
  );
}

class PersistentBot extends EventEmitter {
  constructor(credentials, hosts, port, proxyConfig = null) {
    super();
    this.credentials = credentials;
    this.hosts = hosts;
    this.port = port;
    this.currentHostIndex = 0;
    
    this.bot = null;
    this.reconnectTimeout = null;
    this.connectSeq = 0;
    this.hasSocketAttached = false;

    // Cấu hình Proxy (SOCKS5 / SOCKS4 / HTTP CONNECT)
    this.proxyConfig = proxyConfig ? parseProxyString(proxyConfig) : null;
    this.consecutiveProxyErrors = 0;
    this.lastProxyError = '';
    this.fastReconnectOnce = false;
    this.suppressNextDisconnectAlert = false;
    
    // Trạng thái AFK và Ready Check
    this.afkRoutineRunning = false;
    this.afkTimers = [];
    this.authFallbackTimer = null;
    this.lobbyLoggedIn = false;
    this.menuRoutineSeq = 0;
    this.pendingRegisterPrompt = false;
    this.lastAuthTime = 0;
    this.lastAuthMode = '';
    this.lastLobbyRoutineAt = 0;
    this.isBotOnline = false;
    this.isReady = false;
    this.isPaused = false;
    this.pausedReason = '';

    // Trạng thái Yêu cầu (Stats / Bal / Order)
    this.statsPromiseResolve = null;
    this.statsPromiseReject = null;
    this.statsTimeout = null;
    this.onStatsMessageListener = null;
    this.targetPlayer = null;
    this.currentAction = null; // 'stats' | 'bal' | 'order' | 'ah'
    this.isProcessingOrder = false;
    this.isProcessingAh = false;
    this.isIpLimited = false;
    this.isMaintenanceKick = false;
    this.antiSpamDelayMs = 0;
    this.lastClusterSelectAt = 0;
    this.lastClusterSelectSlot = null;
    this.pendingChatBan = null;
    this.pendingClusterReject = null;
    this.lastClusterRejectAlert = { text: '', at: 0 };

    // Mặc định ẩn spam [MC-Bot Chat] trên môi trường Wispbyte (/home/container) hoặc khi bật HIDE_CHAT_LOG=true
    const isWispbyteEnv = process.env.IS_WISPBYTE === 'true' || require('fs').existsSync('/home/container');
    this.showChatLog = process.env.HIDE_CHAT_LOG === 'true'
      ? false
      : (process.env.HIDE_CHAT_LOG === 'false' ? true : !isWispbyteEnv);
  }

  /**
   * Trả về thông tin Proxy hiện tại (đã che mật khẩu) để hiển thị trên /health, Dashboard & Discord
   */
  getProxyInfo() {
    if (!this.proxyConfig) {
      return {
        enabled: false,
        id: null,
        label: '',
        protocol: '',
        host: '',
        port: null,
        maskedUrl: 'Trực tiếp (Direct)',
        lastError: this.lastProxyError || ''
      };
    }
    return {
      enabled: true,
      id: this.proxyConfig.id || null,
      label: this.proxyConfig.label || '',
      protocol: this.proxyConfig.protocol,
      host: this.proxyConfig.host,
      port: this.proxyConfig.port,
      maskedUrl: this.proxyConfig.maskedUrl,
      lastError: this.lastProxyError || ''
    };
  }

  /**
   * Cập nhật cấu hình Proxy động cho Bot (tự reconnect nhanh nếu Proxy thay đổi)
   * @returns {boolean} true nếu Proxy thực sự thay đổi
   */
  setProxy(newProxyInput, { reconnect = true, reason = '' } = {}) {
    const parsed = newProxyInput ? parseProxyString(newProxyInput) : null;
    const prevSig = getProxySignature(this.proxyConfig);
    const nextSig = getProxySignature(parsed);

    if (prevSig === nextSig) {
      // Đồng bộ metadata (id / label) mà không cần ngắt kết nối lại
      if (parsed && this.proxyConfig) {
        if (parsed.id) this.proxyConfig.id = parsed.id;
        if (parsed.label !== undefined) this.proxyConfig.label = parsed.label;
      }
      return false;
    }

    const oldLabel = this.proxyConfig ? this.proxyConfig.maskedUrl : 'Trực tiếp';
    const newLabel = parsed ? parsed.maskedUrl : 'Trực tiếp (Không dùng Proxy)';
    this.proxyConfig = parsed;
    this.consecutiveProxyErrors = 0;
    this.lastProxyError = '';
    this.isIpLimited = false;

    console.log(`[MC-Bot] 🌐 Chuyển đổi Proxy: [${oldLabel}] ➔ [${newLabel}]${reason ? ` (${reason})` : ''}`);

    if (this.isPaused) {
      console.log('[MC-Bot] ⏸️ Đã lưu cấu hình Proxy mới (Bot đang ở chế độ TẠM TẮT nên chưa kết nối vào server).');
      return true;
    }

    if (reconnect) {
      this.connectSeq++;

      if (this.bot && this.hasSocketAttached) {
        this.fastReconnectOnce = true;
        this.suppressNextDisconnectAlert = true;
        try {
          this.bot.end('Proxy configuration updated');
        } catch (e) {
          this.fastReconnectOnce = false;
          this.suppressNextDisconnectAlert = false;
          this.bot = null;
          this.scheduleReconnect(1200, true);
        }
      } else {
        this.fastReconnectOnce = false;
        this.suppressNextDisconnectAlert = false;
        if (this.bot) {
          try { this.bot.end('Proxy configuration updated'); } catch (e) {}
          this.bot = null;
        }
        this.isBotOnline = false;
        this.isReady = false;
        this.scheduleReconnect(1200, true);
      }
    }

    return true;
  }

  /**
   * Tạo mới cặp username + password ngẫu nhiên và phát sự kiện đồng bộ lưu trữ
   */
  regenerateCredentials(length = 10) {
    const previousUsername = this.credentials?.username || '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const randomStr = (len) => {
      let out = '';
      for (let i = 0; i < len; i++) {
        out += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      return out;
    };

    const newUsername = randomStr(length);
    const newPassword = randomStr(length);
    this.credentials = {
      ...(this.credentials || {}),
      username: newUsername,
      password: newPassword
    };

    this.emit('credentialsUpdated', {
      previousUsername,
      username: newUsername,
      password: newPassword
    });

    return {
      previousUsername,
      username: newUsername,
      password: newPassword
    };
  }

  /**
   * Tạm tắt kết nối Minecraft Bot khỏi server (tiến trình Worker vẫn tiếp tục chạy)
   */
  stopBot(reason = 'Tắt kết nối Bot từ Master') {
    const wasPaused = this.isPaused && !this.bot && !this.reconnectTimeout;
    this.isPaused = true;
    this.pausedReason = reason || 'Tắt kết nối Bot từ Master';
    this.connectSeq++;

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.clearPendingNoticeBuffers();
    this.clearAllTimers();

    this.fastReconnectOnce = false;
    this.suppressNextDisconnectAlert = true;
    this.isBotOnline = false;
    this.isReady = false;

    if (this.statsPromiseReject) {
      this.statsPromiseReject(new Error('Bot đã được tạm tắt kết nối khỏi server theo lệnh từ Master.'));
      this.cleanupStatsState();
    }

    if (this.bot) {
      const oldBot = this.bot;
      const hadSocket = this.hasSocketAttached;
      this.bot = null;
      this.hasSocketAttached = false;
      try {
        if (hadSocket) {
          oldBot.end(this.pausedReason);
        } else if (oldBot._client && typeof oldBot._client.end === 'function') {
          oldBot._client.end(this.pausedReason);
        }
      } catch (e) {}
    }

    if (!wasPaused) {
      console.log(`[MC-Bot] ⏸️ Đã TẮT kết nối Bot [${this.credentials?.username || 'N/A'}] khỏi server (${this.pausedReason}). Tiến trình Worker vẫn đang chạy.`);
    }

    return {
      paused: true,
      username: this.credentials?.username || ''
    };
  }

  /**
   * Bật lại kết nối Minecraft Bot vào server
   */
  startBot(reason = 'Bật lại kết nối Bot từ Master') {
    const wasPaused = this.isPaused;
    this.isPaused = false;
    this.pausedReason = '';
    this.suppressNextDisconnectAlert = false;
    this.isIpLimited = false;
    this.isMaintenanceKick = false;
    this.antiSpamDelayMs = 0;

    if (!this.bot) {
      console.log(`[MC-Bot] ▶️ Đã BẬT lại kết nối Bot [${this.credentials?.username || 'N/A'}] vào server (${reason}).`);
      this.connect();
    } else if (wasPaused) {
      console.log(`[MC-Bot] ▶️ Đã mở khóa chế độ Tạm tắt cho Bot [${this.credentials?.username || 'N/A'}] (${reason}).`);
    }

    return {
      paused: false,
      username: this.credentials?.username || ''
    };
  }

  /**
   * Đặt trạng thái Bật / Tắt kết nối Minecraft Bot
   */
  setBotEnabled(enabled, reason = '') {
    if (!enabled) {
      return this.stopBot(reason || 'Tắt kết nối Bot từ Master');
    }
    if (this.isPaused || (!this.bot && !this.reconnectTimeout)) {
      return this.startBot(reason || 'Bật lại kết nối Bot từ Master');
    }
    return {
      paused: false,
      alreadyRunning: true,
      username: this.credentials?.username || ''
    };
  }

  /**
   * Khởi động lại kết nối Minecraft Bot (tùy chọn giữ nguyên hoặc đổi tên + mật khẩu ngẫu nhiên mới)
   */
  restart({ changeName = false, reason = 'Manual restart', forceStart = false } = {}) {
    const isRename = Boolean(changeName);
    const previousUsername = this.credentials?.username || '';
    let currentUsername = previousUsername;

    if (isRename) {
      const credResult = this.regenerateCredentials(10);
      currentUsername = credResult.username;
    } else {
      this.emit('credentialsSyncRequested', { username: currentUsername });
    }

    if (this.isPaused && !forceStart) {
      console.log(`[MC-Bot] ⏸️ Nhận lệnh restart (${reason}) khi Bot đang TẠM TẮT -> giữ nguyên trạng thái ngắt khỏi server.`);
      return {
        changeName: isRename,
        previousUsername,
        username: currentUsername,
        paused: true
      };
    }

    this.isPaused = false;
    this.pausedReason = '';
    this.isIpLimited = false;
    this.isMaintenanceKick = false;
    this.antiSpamDelayMs = 0;
    this.clearPendingNoticeBuffers();
    this.lastClusterSelectAt = 0;
    this.lastClusterSelectSlot = null;
    this.consecutiveProxyErrors = 0;
    this.lastProxyError = '';
    this.connectSeq++;

    if (this.bot && this.hasSocketAttached) {
      try {
        this.bot.end(reason);
      } catch (e) {
        this.bot = null;
        this.isBotOnline = false;
        this.isReady = false;
        this.scheduleReconnect(isRename ? 2000 : 5000, true);
      }
    } else {
      if (this.bot) {
        try { this.bot.end(reason); } catch (e) {}
        this.bot = null;
      }
      this.isBotOnline = false;
      this.isReady = false;
      this.scheduleReconnect(isRename ? 2000 : 5000, true);
    }

    return {
      changeName: isRename,
      previousUsername,
      username: currentUsername
    };
  }

  /**
   * Bật hoặc tắt mô phỏng vật lý của Mineflayer (50ms tick loop)
   * Giúp tiết kiệm CPU tối đa khi bot đứng AFK bên ngoài sảnh (KingSMP)
   */
  setPhysicsEnabled(enabled, reason = '') {
    if (!this.bot) return;
    const prev = this.bot.physicsEnabled !== false;
    this.bot.physicsEnabled = Boolean(enabled);
    if (prev !== this.bot.physicsEnabled) {
      console.log(`[MC-Bot] ⚙️ ${this.bot.physicsEnabled ? '🟢 ĐÃ BẬT' : '🛑 ĐÃ TẮT'} mô phỏng vật lý${reason ? ` (${reason})` : ''}.`);
    }
  }

  connect() {
    if (this.isPaused) {
      console.log('[MC-Bot] ⏸️ Bot đang ở chế độ TẠM TẮT (Paused), bỏ qua kết nối vào server.');
      return;
    }
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.clearPendingNoticeBuffers();
    this.clearAllTimers();
    this.lastClusterSelectAt = 0;
    this.lastClusterSelectSlot = null;
    this.fastReconnectOnce = false;
    this.suppressNextDisconnectAlert = false;
    this.isBotOnline = false;
    this.isReady = false;
    this.isIpLimited = false;
    this.isMaintenanceKick = false;
    this.antiSpamDelayMs = 0;
    this.hasSocketAttached = false;
    this.pendingRegisterPrompt = false;
    this.lobbyLoggedIn = false;
    this.lastAuthTime = 0;
    this.lastAuthMode = '';
    this.lastLobbyRoutineAt = 0;
    const seq = ++this.connectSeq;
    const activeProxy = this.proxyConfig ? { ...this.proxyConfig } : null;
    const connState = {
      seq,
      activeProxy,
      serverKicked: false,
      proxyErrorCounted: false,
      networkErrorMsg: '',
      reachedReady: false
    };
    this._activeConnState = connState;

    const host = this.hosts[this.currentHostIndex];
    if (activeProxy) {
      console.log(`[MC-Bot] Đang chuẩn bị kết nối tới ${host}:${this.port} qua Proxy [${activeProxy.maskedUrl}]...`);
    } else {
      console.log(`[MC-Bot] Đang chuẩn bị kết nối tới ${host}:${this.port}...`);
      try {
        dns.lookup(host, (err, address) => {
          if (err) {
            console.warn(`[MC-Bot] ⚠️ DNS lookup [${host}] lỗi: ${err.message}`);
          } else {
            console.log(`[MC-Bot] 🌐 DNS resolved: ${host} ➔ ${address}:${this.port}`);
          }
        });
      } catch (e) {}
    }

    const options = {
      host: host,
      port: this.port,
      username: this.credentials.username,
      version: '1.20.1',
      viewDistance: 2, // Tối thiểu hợp lệ (5x5 = 25 chunks thay vì 'tiny'=6 -> 169 chunks), giảm ~85% băng thông tải chunk qua Proxy
      checkTimeoutInterval: 60000, // Tăng ngưỡng Keep-Alive lên 60s để chịu tải lúc chuyển cụm Velocity qua Proxy
      physicsEnabled: true, // Mặc định BẬT vật lý khi ở sảnh để tiếp đất & chọn menu ổn định
      hideErrors: true, // Ẩn lỗi chunk & packet không tương thích để tránh tràn console
      logErrors: false, // Tắt tự động dump stack trace lỗi từ Mineflayer, để bot tự kiểm soát log
      plugins: {
        particle: false,
        sound: false,
        rain: false,
        ray_trace: false,
        boss_bar: false,
        breath: false,
        digging: false,
        enchantment_table: false,
        fishing: false,
        furnace: false,
        anvil: false,
        villager: false,
        command_block: false
      }
    };

    if (activeProxy) {
      options.connect = (client) => {
        Promise.resolve()
          .then(() => createProxySocket({
            proxy: activeProxy,
            targetHost: host,
            targetPort: this.port,
            timeoutMs: 20000,
            resolveSrv: true
          }))
          .then(({ socket, resolvedTarget }) => {
            if (seq !== this.connectSeq) {
              try { socket.destroy(); } catch (e) {}
              return;
            }
            this.hasSocketAttached = true;
            console.log(`[MC-Bot] 🔌 Đã thiết lập Tunnel Proxy [${activeProxy.maskedUrl}] ➔ ${resolvedTarget.host}:${resolvedTarget.port}!`);
            client.setSocket(socket);
            client.emit('connect');
          })
          .catch((err) => {
            if (seq !== this.connectSeq) return;
            const errMsg = err && err.message ? err.message : String(err);
            connState.proxyErrorCounted = true;
            this.consecutiveProxyErrors++;
            this.lastProxyError = errMsg;
            console.error(`[MC-Bot] ❌ Lỗi kết nối qua Proxy [${activeProxy.maskedUrl}] (lần ${this.consecutiveProxyErrors}): ${errMsg}`);
            this.emit('proxyError', {
              proxy: activeProxy,
              error: errMsg,
              consecutiveErrors: this.consecutiveProxyErrors
            });
            try { client.emit('error', err); } catch (e) {}
            try { client.emit('end', 'Proxy connection failed'); } catch (e) {}
          });
      };
    }

    if (this.credentials.authType === 'microsoft') {
      options.auth = 'microsoft';
    } else {
      options.auth = 'offline';
    }

    let botRef = null;
    try {
      this.bot = mineflayer.createBot(options);
      botRef = this.bot;
      this.authSent = false;
      if (!activeProxy) {
        this.hasSocketAttached = true;
      }

      // Lắng nghe trạng thái TCP Socket ở tầng giao vận
      if (this.bot._client) {
        this.bot._client.on('connect', () => {
          if (this.bot !== botRef) return;
          this.hasSocketAttached = true;
          const rawSock = this.bot._client && this.bot._client.socket;
          if (rawSock) {
            if (typeof rawSock.setNoDelay === 'function') rawSock.setNoDelay(true);
            if (typeof rawSock.setKeepAlive === 'function') rawSock.setKeepAlive(true, 15000);
          }
          console.log(`[MC-Bot] 🔌 TCP Socket đã kết nối thành công tới ${host}:${this.port}${activeProxy ? ` (qua ${activeProxy.maskedUrl})` : ''}! Đang gửi packet bắt tay (handshake)...`);
        });
        this.bot._client.on('error', (err) => {
          if (this.bot !== botRef) return;
          const msg = err && err.message ? err.message : String(err);
          if (
            msg.includes('bounds of the managed data') ||
            msg.includes('Attempted to read beyond') ||
            msg.includes('chunk failed to load')
          ) {
            return;
          }
          if (!connState.networkErrorMsg && isNetworkTransportError(msg)) {
            connState.networkErrorMsg = msg;
          }
          console.error(`[MC-Bot] ❌ TCP Socket gặp lỗi [${host}:${this.port}]: ${msg}`);
        });
        this.bot._client.on('close', (hadError) => {
          if (this.bot !== botRef) return;
          console.log(`[MC-Bot] 🔌 TCP Socket đã đóng ${hadError ? '(do gặp lỗi)' : '(bình thường)'}.`);
        });
      }

      this.bot.on('login', () => {
        if (this.bot !== botRef) return;
        console.log(`[MC-Bot] 👤 Đã nhận Login packet thành công từ server! Đang đợi tải thế giới (Spawn)...`);
      });
    } catch (e) {
      console.error(`[MC-Bot] Lỗi khởi tạo mineflayer: ${e.message}`);
      this.scheduleReconnect();
      return;
    }

    // Bộ hẹn giờ chống treo kết nối (Connect Watchdog 40s): Nếu quá 40s chưa spawn vào server thì đổi host & kết nối lại
    const connectWatchdog = setTimeout(() => {
      if (seq !== this.connectSeq || this.bot !== botRef) return;
      if (!this.isBotOnline) {
        console.warn(`[MC-Bot] ⚠️ Quá 40s chưa spawn vào ${host}:${this.port}${activeProxy ? ` (Proxy: ${activeProxy.maskedUrl})` : ''}. Đang đóng kết nối treo để kết nối lại...`);
        if (activeProxy && !connState.proxyErrorCounted) {
          connState.proxyErrorCounted = true;
          this.consecutiveProxyErrors++;
          this.lastProxyError = 'Connect watchdog timeout (40s)';
          this.emit('proxyError', {
            proxy: activeProxy,
            error: 'Connect watchdog timeout (40s)',
            consecutiveErrors: this.consecutiveProxyErrors
          });
        }
        try {
          if (this.bot && this.hasSocketAttached) {
            this.bot.end('Connect watchdog timeout (40s)');
          } else {
            this.connectSeq++;
            this.bot = null;
            this.currentHostIndex = (this.currentHostIndex + 1) % this.hosts.length;
            this.scheduleReconnect();
          }
        } catch (err) {
          this.connectSeq++;
          this.bot = null;
          this.currentHostIndex = (this.currentHostIndex + 1) % this.hosts.length;
          this.scheduleReconnect();
        }
      }
    }, 40000);
    this.afkTimers.push(connectWatchdog);

    this.registerEvents(botRef, connState);
  }

  registerEvents(botRef = this.bot, connState = this._activeConnState || null) {
    botRef.on('error', (err) => {
      if (this.bot !== botRef) return;
      const msg = err && err.message ? err.message : String(err);

      // Bỏ qua hoặc cảnh báo ngắn gọn các lỗi không tương thích packet chunk/palette/buffer từ KingMC
      if (
        msg.includes('bounds of the managed data') ||
        msg.includes('Attempted to read beyond') ||
        msg.includes('chunk failed to load') ||
        msg.includes('Partial packet')
      ) {
        console.warn(`[MC-Bot] ⚠️ Đã bỏ qua chunk packet không tương thích từ KingMC: ${msg}`);
        return;
      }

      if (connState && !connState.networkErrorMsg && isNetworkTransportError(msg)) {
        connState.networkErrorMsg = msg;
      }

      console.error(`[MC-Bot] Lỗi kết nối: ${msg}`);
    });

    botRef.on('kicked', (reason) => {
      if (this.bot !== botRef) return;
      const rawReasonStr = typeof reason === 'string' ? reason : JSON.stringify(reason);
      const parsedReason = parseMinecraftReasonText(reason) || parseMinecraftJSON(reason) || rawReasonStr;
      const formattedMultiline = formatBanOrKickReason(parsedReason, { singleLine: false }) || formatBanOrKickReason(rawReasonStr, { singleLine: false });
      const cleanReason = formatBanOrKickReason(parsedReason, { singleLine: true }) || cleanMinecraftText(rawReasonStr);
      console.warn(`[MC-Bot] Bị kick: ${cleanReason}`);

      const inClusterWindow = this.isInClusterSelectWindow(15000);
      const selectedSlot = inClusterWindow ? this.lastClusterSelectSlot : null;

      // Hủy buffer chat chờ để tránh gửi trùng DM với sự kiện kick hiện tại
      let mergedMultiline = formattedMultiline;
      let mergedSingleLine = cleanReason;
      if (this.pendingChatBan || this.pendingClusterReject) {
        const extraLines = [
          ...(this.pendingChatBan?.lines || []),
          ...(this.pendingClusterReject?.lines || [])
        ].filter(line => line && !cleanReason.toLowerCase().includes(line.toLowerCase()));
        this.clearPendingNoticeBuffers();
        if (extraLines.length > 0) {
          const combinedRaw = [formattedMultiline, ...extraLines].filter(Boolean).join('\n');
          mergedMultiline = formatBanOrKickReason(combinedRaw, { singleLine: false });
          mergedSingleLine = formatBanOrKickReason(combinedRaw, { singleLine: true });
        }
      }

      const lowerReason = (mergedSingleLine + ' ' + rawReasonStr).toLowerCase();
      if (connState) {
        if (lowerReason.includes('timed out') || lowerReason.includes('readtimeoutexception')) {
          if (!connState.networkErrorMsg) connState.networkErrorMsg = `Server kick timeout: ${mergedSingleLine}`;
        } else {
          connState.serverKicked = true;
        }
      }
      if (checkServerMaintenance(lowerReason)) {
        console.warn(`[MC-Bot] 🛠️ Máy chủ KingMC đang bảo trì định kỳ. Giãn cách 10 phút mới kết nối lại: ${mergedSingleLine}`);
        this.isMaintenanceKick = true;
        this.emit('notifyAdmin', `🛠️ **Worker [\`${this.credentials.username}\`]** bị kick do máy chủ bảo trì: \`${mergedSingleLine}\`\n⏳ Sẽ tự động chờ **10 phút** trước khi kết nối lại.`);
      } else if (checkIpLimit(lowerReason)) {
        console.warn(`[MC-Bot] 🚨 ĐÃ PHÁT HIỆN BỊ KICK DO GIỚI HẠN IP: ${mergedSingleLine}`);
        this.isIpLimited = true;
        this.emit('ipLimitDetected', {
          username: this.credentials.username,
          reason: mergedSingleLine,
          proxy: this.proxyConfig
        });
        this.emit('notifyAdmin', `🚨 **Worker [\`${this.credentials.username}\`]** bị kick do giới hạn IP KingMC: \`${mergedSingleLine}\`${this.proxyConfig ? `\n🌐 Proxy: \`${this.proxyConfig.maskedUrl}\`` : ''}`);
      } else if (checkBanNotice(mergedSingleLine, { fromKick: true }) || checkBanNotice(rawReasonStr, { fromKick: true })) {
        const oldName = this.credentials.username;
        const newName = generateRandomUsername(10);
        this.credentials.username = newName;
        this.suppressNextDisconnectAlert = true;
        this.emit('banDetected', {
          oldUsername: oldName,
          newUsername: newName,
          password: this.credentials.password,
          reason: mergedMultiline || mergedSingleLine,
          rawReason: mergedSingleLine,
          source: inClusterWindow ? 'cluster_slot_kick' : 'server_kick',
          slot: selectedSlot,
          proxy: this.getProxyInfo()
        });
      } else {
        const spamMatch = mergedSingleLine.match(/(?:chờ|cho|wait)\s*(\d+)\s*(?:giây|giay|s)/i);
        if (spamMatch && (lowerReason.includes('spam') || lowerReason.includes('vào lại'))) {
          const waitSec = parseInt(spamMatch[1], 10);
          this.antiSpamDelayMs = (waitSec + 3) * 1000;
          console.warn(`[MC-Bot] ⏳ Phát hiện Anti-Spam từ server. Chờ ${waitSec + 3} giây trước khi kết nối lại...`);
        }
        const slotNote = inClusterWindow && selectedSlot !== null ? ` (lúc chọn cụm slot ${selectedSlot})` : '';
        const safeKickBlock = String(mergedMultiline || mergedSingleLine).replace(/```/g, "'''").slice(0, 1200);
        this.emit('notifyAdmin', `⚠️ **Worker [\`${this.credentials.username}\`]** bị kick khỏi server${slotNote}!\n\`\`\`\n${safeKickBlock}\n\`\`\``);
      }
    });

    botRef.on('end', (reason) => {
      if (this.bot !== botRef || this.isPaused) return;
      // Nếu server vừa gửi tin chat báo Ban/từ chối cụm rồi đóng socket ngay trước khi timer gom dòng kịp chạy -> xả ngay để không mất cảnh báo
      if (this.pendingChatBan) {
        this.flushPendingChatBan({ disconnect: false });
      }
      if (this.pendingClusterReject) {
        this.flushPendingClusterReject();
      }
      this.isBotOnline = false;
      this.isReady = false;
      this.hasSocketAttached = false;

      const isFastReconnect = this.fastReconnectOnce;
      const suppressAlert = this.suppressNextDisconnectAlert;
      this.fastReconnectOnce = false;
      this.suppressNextDisconnectAlert = false;

      const reasonStr = String(reason || '');
      const isIntentionalEnd =
        suppressAlert ||
        isFastReconnect ||
        this.isIpLimited ||
        this.isMaintenanceKick ||
        reasonStr.includes('Proxy configuration updated') ||
        reasonStr.includes('Sync credentials') ||
        reasonStr.includes('Reconnecting due to') ||
        reasonStr.includes('Manual restart') ||
        reasonStr.includes('Console manual') ||
        reasonStr.includes('Remote ') ||
        reasonStr.includes('Satellite remote');

      if (connState && connState.activeProxy && !connState.proxyErrorCounted && !connState.serverKicked && !isIntentionalEnd) {
        const hasTransportErr = Boolean(connState.networkErrorMsg) || isNetworkTransportError(reasonStr);
        if (hasTransportErr || !connState.reachedReady) {
          connState.proxyErrorCounted = true;
          const errDetail = connState.networkErrorMsg || reasonStr || 'Mất kết nối đột ngột qua Proxy trước khi Ready';
          this.consecutiveProxyErrors++;
          this.lastProxyError = errDetail;
          console.warn(`[MC-Bot] ⚠️ Kết nối qua Proxy [${connState.activeProxy.maskedUrl}] đứt đột ngột (lần ${this.consecutiveProxyErrors}): ${errDetail}`);
          this.emit('proxyError', {
            proxy: connState.activeProxy,
            error: errDetail,
            consecutiveErrors: this.consecutiveProxyErrors
          });
        }
      }

      const antiSpamDelay = this.antiSpamDelayMs || 0;
      this.antiSpamDelayMs = 0;

      const reconnectDelayMs = antiSpamDelay > 0
        ? antiSpamDelay
        : (isFastReconnect
          ? 1500
          : (this.isMaintenanceKick ? 10 * 60 * 1000 : (this.isIpLimited ? 60000 : 10000)));
      const waitLabel = antiSpamDelay > 0
        ? `${Math.round(antiSpamDelay / 1000)} giây (chờ Anti-Spam)`
        : (isFastReconnect
          ? '1.5 giây (đổi Proxy)'
          : (this.isMaintenanceKick ? '10 phút (chờ bảo trì)' : `${Math.round(reconnectDelayMs / 1000)} giây`));
      console.log(`[MC-Bot] Mất kết nối. Đang lên lịch Reconnect sau ${waitLabel}...`);
      if (!this.isMaintenanceKick && !suppressAlert) {
        this.emit('notifyAdmin', `🔴 **Worker [\`${this.credentials.username}\`]** mất kết nối. Đang chờ reconnect sau ${waitLabel}...`);
      }
      if (!isFastReconnect) {
        this.currentHostIndex = (this.currentHostIndex + 1) % this.hosts.length;
      }
      
      if (this.statsPromiseReject) {
        this.statsPromiseReject(new Error('Bot bị ngắt kết nối đột ngột trong lúc lấy dữ liệu.'));
        this.cleanupStatsState();
      }

      this.scheduleReconnect(reconnectDelayMs, isFastReconnect || antiSpamDelay > 0);
    });

    let hasInitialSpawned = false;
    botRef.on('spawn', () => {
      if (this.bot !== botRef) return;
      const isFirstSpawn = !hasInitialSpawned;
      hasInitialSpawned = true;
      this.isBotOnline = true;
      this.antiSpamDelayMs = 0;

      if (isFirstSpawn) {
        this.isReady = false;
        this.setPhysicsEnabled(true, 'Spawn vào sảnh KingMC');
        console.log(`[MC-Bot] Đã spawn vào server thành công${this.proxyConfig ? ` (Proxy: ${this.proxyConfig.maskedUrl})` : ''} (Tọa độ: ${this.formatCurrentPos()}).`);

        // Quét toàn bộ người chơi hiện có trong Tablist khi vừa spawn
        try {
          if (this.bot.players) {
            let tabCount = 0;
            for (const [uname, p] of Object.entries(this.bot.players)) {
              if (p && p.username && p.skinData && p.skinData.url) {
                skinHelper.saveSkin(p.username, p.skinData.url, p.skinData.model);
                tabCount++;
              }
            }
            if (tabCount > 0) {
              console.log(`[MC-Bot] 🎭 Đã quét và nạp ${tabCount} skin từ Tablist khi vừa vào server.`);
            }
          }
        } catch (err) {
          console.warn(`[MC-Bot] Lỗi khi quét Tablist ban đầu: ${err.message}`);
        }
      }

      const zone = this.getLobbyZone();
      if (zone === 'auth') {
        this.resetToLobbyState('Spawn tại Tọa độ 1 (Auth)');
        this.handleAuthZoneEntered('spawn');
      } else if (zone === 'menu') {
        if (!this.afkRoutineRunning || this.isReady) {
          this.resetToLobbyState('Spawn tại Tọa độ 2 (Sảnh /menu)', { preserveLogin: true });
          this.startMenuLobbyRoutine({ delayBeforeStartMs: MENU_INITIAL_DELAY_MS, cycleCount: 0, forceRestart: true });
        }
      } else if (isFirstSpawn) {
        console.log(`[MC-Bot] ℹ️ Đang ở khu vực khác (${this.formatCurrentPos()}), chờ chuyển sang Tọa độ 1 hoặc Tọa độ 2...`);
      }
    });

    // Lắng nghe sự kiện người chơi mới vào server để gom skin
    this.bot.on('playerJoined', (player) => {
      if (player && player.username && player.skinData && player.skinData.url) {
        skinHelper.saveSkin(player.username, player.skinData.url, player.skinData.model);
      }
    });

    // Lưu ý: Bỏ lắng nghe playerUpdated vì packet này phát liên tục nhiều lần mỗi giây khi ping/level thay đổi, gây quá tải CPU

    this.bot.on('death', () => {
      this.setPhysicsEnabled(true, 'Bot đã chết, bật lại vật lý để hồi sinh');
      console.log(`[MC-Bot] Bot đã chết. Đang chờ hồi sinh và thực hiện lại /rtp sau 5 giây...`);
      const deathTimer = setTimeout(() => {
        if (this.isBotOnline) {
          this.performRtp();
        }
      }, 5000);
      this.afkTimers.push(deathTimer);
    });

      // Lắng nghe tin nhắn từ server để tự động đăng nhập & phát hiện bị đá ra lobby / bị ban
    botRef.on('message', (jsonMsg) => {
      if (this.bot !== botRef) return;
      const msgText = jsonMsg.toString();
      const cleanMsg = cleanMinecraftText(msgText);
      const lowerMsg = cleanMsg.toLowerCase();
      if (!cleanMsg) return;

      const isInLobbyMenuZone = !this.isReady && this.getLobbyZone() === 'menu';
      const inClusterWindow = this.isInClusterSelectWindow(15000);

      // Luôn hiển thị các thông báo sảnh / đăng nhập / kick / ban quan trọng ngay cả khi đã bật HIDE_CHAT_LOG (/tatchat)
      const isImportantAuthMsg =
        lowerMsg.includes('sảnh') ||
        lowerMsg.includes('đăng nhập') ||
        lowerMsg.includes('đăng ký') ||
        lowerMsg.includes('kingmc.vn') ||
        lowerMsg.includes('xác minh') ||
        lowerMsg.includes('banned') ||
        lowerMsg.includes('bị cấm') ||
        lowerMsg.includes('bị ban') ||
        lowerMsg.includes('bị kick') ||
        lowerMsg.includes('kicked') ||
        lowerMsg.includes('unable to connect') ||
        lowerMsg.includes('không thể kết nối') ||
        lowerMsg.includes('expires in') ||
        /\blogin_\d+\s*:/i.test(lowerMsg);

      if (this.showChatLog || isImportantAuthMsg || this.pendingChatBan || this.pendingClusterReject) {
        console.log(`[MC-Bot Chat] ${cleanMsg}`);
      }
      
      // Bỏ qua các thông báo hệ thống / nội quy mặc định của KingMC
      const isSystemNotice = isKingMcSystemNotice(cleanMsg);
      const isLikelyPlayerChat = isLikelyPlayerChatMessage(cleanMsg, { isReady: this.isReady });

      // Nếu đang gom các dòng chi tiết kế tiếp của một thông báo Ban nhiều dòng tại sảnh chọn cụm
      if (this.pendingChatBan) {
        if (isLobbySessionRestoreNotice(cleanMsg)) {
          return;
        }
        if (isInLobbyMenuZone && !isLikelyPlayerChat && !isSystemNotice) {
          this.queueChatBanLine(cleanMsg, { inClusterWindow });
          return;
        }
      }
      
      // 0. Kiểm tra xem có phải thông báo máy chủ bảo trì không
      if (checkServerMaintenance(lowerMsg)) {
        console.warn(`[MC-Bot] 🛠️ Phát hiện thông báo máy chủ bảo trì qua chat: ${cleanMsg}`);
        this.isMaintenanceKick = true;
      }

      // 1. Kiểm tra xem có phải thông báo giới hạn IP hoặc cấm IP không
      if (checkIpLimit(lowerMsg)) {
        console.warn(`[MC-Bot] 🚨 ĐÃ PHÁT HIỆN GIỚI HẠN IP HOẶC BỊ CẤM IP: ${cleanMsg}`);
        this.clearPendingNoticeBuffers();
        this.isIpLimited = true;
        this.emit('ipLimitDetected', { 
          username: this.credentials.username, 
          reason: cleanMsg,
          proxy: this.proxyConfig
        });
        this.emit('notifyAdmin', `🚨 **Worker [\`${this.credentials.username}\`]** đạt giới hạn đăng ký IP KingMC: \`${cleanMsg}\`${this.proxyConfig ? `\n🌐 Proxy: \`${this.proxyConfig.maskedUrl}\`` : ''}`);
        if (this.bot) this.bot.end('Reconnecting due to IP Limit');
        return;
      }

      // 2. Chỉ nhận tín hiệu bị ban qua chat khi bot đang ở Tọa độ 2 (Sảnh chọn cụm /menu)
      if (isInLobbyMenuZone && !isSystemNotice && !isLikelyPlayerChat && checkBanNotice(cleanMsg, { fromKick: false })) {
        if (this.pendingClusterReject) {
          const priorLines = this.pendingClusterReject.lines || [];
          const priorSlot = this.pendingClusterReject.slot;
          clearTimeout(this.pendingClusterReject.timer);
          this.pendingClusterReject = null;
          for (const prevLine of priorLines) {
            this.queueChatBanLine(prevLine, { inClusterWindow: inClusterWindow || priorSlot !== null, forcedSlot: priorSlot });
          }
        }
        this.queueChatBanLine(cleanMsg, { inClusterWindow });
        return;
      }

      // 2b. Đang trong cửa sổ chọn cụm slot 24: bắt thêm các tin nhắn chat từ chối / kick chuyển cụm khác
      if (this.pendingClusterReject && !isLikelyPlayerChat && !isSystemNotice) {
        this.queueClusterRejectLine(cleanMsg);
        return;
      }
      if (inClusterWindow && !isSystemNotice && !isLikelyPlayerChat && checkClusterRejectNotice(cleanMsg)) {
        this.queueClusterRejectLine(cleanMsg);
        return;
      }

      // Khi server báo đã đăng nhập/đăng ký thành công ở Sảnh và bot chưa sẵn sàng trong KingSMP
      const isLobbyLoginSuccess = lowerMsg.includes('đăng nhập thành công') ||
        lowerMsg.includes('dang nhap thanh cong') ||
        lowerMsg.includes('đăng ký thành công') ||
        lowerMsg.includes('dang ky thanh cong') ||
        lowerMsg.includes('bạn đã đăng nhập') ||
        lowerMsg.includes('ban da dang nhap') ||
        lowerMsg.includes('phiên đăng nhập đã được kết nối') ||
        lowerMsg.includes('phien dang nhap da duoc ket noi');
      if (isLobbyLoginSuccess && !this.isReady) {
        this.pendingRegisterPrompt = false;
        this.lobbyLoggedIn = true;
        if (this.authFallbackTimer) {
          clearTimeout(this.authFallbackTimer);
          this.authFallbackTimer = null;
        }
        const zone = this.getLobbyZone();
        if (zone === 'menu') {
          if (!this.afkRoutineRunning) {
            console.log(`[MC-Bot] ✅ Đã xác nhận vào Tọa độ 2 (${this.formatCurrentPos()}). Chuẩn bị mở /menu vào KingSMP...`);
            this.startMenuLobbyRoutine({ delayBeforeStartMs: MENU_INITIAL_DELAY_MS, cycleCount: 0 });
          }
        } else {
          // Chat báo đăng nhập thành công trước khi packet chuyển sang Tọa độ 2 tới -> đợi ngắn kiểm tra lại
          if (!this.lastLobbyRoutineAt || Date.now() - this.lastLobbyRoutineAt > 3000) {
            this.lastLobbyRoutineAt = Date.now();
            console.log(`[MC-Bot] ✅ Đăng nhập thành công tại (${this.formatCurrentPos()}), đang chờ chuyển sang Tọa độ 2...`);
            const waitCoord2Timer = setTimeout(() => {
              if (!this.isReady && this.isBotOnline && !this.afkRoutineRunning && this.getLobbyZone() === 'menu') {
                this.startMenuLobbyRoutine({ delayBeforeStartMs: MENU_INITIAL_DELAY_MS, cycleCount: 0 });
              }
            }, 2500);
            this.afkTimers.push(waitCoord2Timer);
          }
        }
        return;
      }

      // Kiểm tra từ khóa "kingmc.vn" kết hợp với check Tọa độ 1 (Auth) và Tọa độ 2 (Sảnh /menu)
      const isAlreadyLoggedInNotice = isLobbyLoginSuccess || lowerMsg.includes('discord.kingmc.vn');
      if (lowerMsg.includes('kingmc.vn') && !isAlreadyLoggedInNotice) {
        const zone = this.getLobbyZone();
        if (zone === 'auth') {
          this.resetToLobbyState('Phát hiện chuyển về Tọa độ 1 (Auth)');
          this.handleAuthZoneEntered('chat_kingmc');
        } else if (zone === 'menu') {
          this.resetToLobbyState('Phát hiện chuyển về Tọa độ 2 (Lobby)', { preserveLogin: true });
          this.startMenuLobbyRoutine({ delayBeforeStartMs: MENU_INITIAL_DELAY_MS, cycleCount: 0, forceRestart: true });
        } else {
          console.log(`[MC-Bot] Có chữ kingmc.vn nhưng Toạ độ không phải Lobby (${this.formatCurrentPos()}). Bỏ qua...`);
        }
        return;
      }

      // Tự động Login/Register theo yêu cầu của server (ưu tiên Tọa độ 1 hoặc khi chưa vào KingSMP)
      if (this.credentials.password && !this.isReady) {
        const asksRegister =
          lowerMsg.includes('/dk') ||
          lowerMsg.includes('dang ky bang lenh') ||
          lowerMsg.includes('đăng ký với lệnh') ||
          lowerMsg.includes('dang ky voi lenh') ||
          lowerMsg.includes('/register');
        const asksLogin =
          lowerMsg.includes('/dn') ||
          lowerMsg.includes('đăng nhập bằng lệnh') ||
          lowerMsg.includes('dang nhap bang lenh') ||
          lowerMsg.includes('đăng nhập với lệnh') ||
          lowerMsg.includes('bạn cần đăng nhập') ||
          lowerMsg.includes('ban can dang nhap') ||
          lowerMsg.includes('/login');

        if (asksRegister) {
          this.pendingRegisterPrompt = true;
          this.sendAuthCommand('dk', 'Server yêu cầu đăng ký (/dk)');
        } else if (asksLogin) {
          const sent = this.sendAuthCommand('dn', 'Server yêu cầu đăng nhập (/dn)');
          if (sent && this.getLobbyZone() === 'menu' && !this.afkRoutineRunning) {
            this.startMenuLobbyRoutine({ delayBeforeStartMs: 2500, cycleCount: 0 });
          }
        }
      }
    });

    // Lắng nghe khi GUI mở (để lấy stats hoặc order)
    this.bot.on('windowOpen', (window) => {
      const title = parseMinecraftJSON(window.title || '');
      
      if (!this.targetPlayer) return;
      if (this.currentAction === 'leaderboard' || this.currentAction === 'bounty') return;

      console.log(`[MC-Bot] GUI Mở: "${title}" (Action: ${this.currentAction}), Đang trích xuất dữ liệu...`);

      if (this.currentAction === 'online') {
        let foundHeadItem = null;
        let extractedSkin = null;
        const maxSlots = Math.min(window.inventoryStart || 45, window.slots.length);

        for (let i = 0; i < maxSlots; i++) {
          const item = window.slots[i];
          if (!item) continue;

          // Trích xuất Skin từ NBT của vật phẩm Head trong GUI TPA
          if (item.nbt) {
            try {
              const skinData = skinHelper.extractSkinDataFromNbt(item.nbt);
              if (skinData && skinData.url) {
                console.log(`[MC-Bot] 🎭 Đã bóc tách thành công Skin từ GUI TPA cho [${this.targetPlayer}]: ${skinData.url}`);
                skinHelper.saveSkin(this.targetPlayer, skinData.url, skinData.model);
                extractedSkin = skinData;
              }
            } catch (err) {
              console.warn(`[MC-Bot] Lỗi khi bóc tách Skin NBT: ${err.message}`);
            }
          }

          let displayName = item.displayName || '';
          if (item.customName) displayName = item.customName;
          displayName = parseMinecraftJSON(displayName);

          let loreArray = [];
          if (item.customLore) {
            loreArray = item.customLore.map(l => parseMinecraftJSON(l));
          } else {
            loreArray = extractLoreFromNbt(item.nbt);
          }

          const itemStr = (item.name || '') + ' ' + displayName + ' ' + loreArray.join(' ');
          if (item.name.includes('head') || item.name.includes('skull') || itemStr.toLowerCase().includes('world') || itemStr.includes('ms)')) {
            foundHeadItem = {
              displayName,
              lore: loreArray
            };
            break;
          }
        }

        if (!foundHeadItem) {
          for (let i = 0; i < maxSlots; i++) {
            const item = window.slots[i];
            if (!item) continue;
            let displayName = item.displayName || '';
            if (item.customName) displayName = item.customName;
            displayName = parseMinecraftJSON(displayName);
            let loreArray = item.customLore ? item.customLore.map(l => parseMinecraftJSON(l)) : extractLoreFromNbt(item.nbt);
            
            const fullText = (displayName + ' ' + loreArray.join(' ')).toLowerCase();
            if (fullText.includes('world')) {
              foundHeadItem = { displayName, lore: loreArray };
              break;
            }
          }
        }

        let ping = 'N/A';
        let world = 'N/A';
        let playerName = this.targetPlayer;

        // Helper bóc tách tên World từ câu chữ bất kỳ
        const parseWorldFromText = (text) => {
          if (!text) return null;
          const clean = cleanMinecraftText(text).trim();
          if (!clean) return null;

          // Mẫu 1: Dạng "WORLD world_the_end" hoặc "WORLD world" hoặc "WORLD: nether"
          const m1 = clean.match(/WORLD[:\s]+([a-zA-Z0-9_\-]+)/i);
          if (m1 && m1[1]) {
            let res = m1[1].trim();
            if (res.startsWith('_')) res = 'world' + res;
            return res;
          }

          // Mẫu 2: Dạng chứa từ "world"
          const lower = clean.toLowerCase();
          if (lower.includes('world')) {
            const idx = lower.indexOf('world');
            if (idx !== -1) {
              let after = clean.substring(idx + 5).replace(/^[:\s\-=]+/, '').trim();
              if (after) {
                let first = after.split(/\s+/)[0];
                if (first.startsWith('_')) first = 'world' + first;
                return first;
              }
              return 'world';
            }
          }
          return null;
        };

        if (foundHeadItem) {
          const fullText = foundHeadItem.displayName + ' ' + foundHeadItem.lore.join(' ');

          const pingMatch = fullText.match(/(\d+\s*ms)/i);
          if (pingMatch) {
            ping = pingMatch[1];
          }

          for (const line of [foundHeadItem.displayName, ...foundHeadItem.lore]) {
            const w = parseWorldFromText(line);
            if (w) {
              world = w;
              break;
            }
          }

          if (foundHeadItem.displayName) {
            let cleanName = cleanMinecraftText(foundHeadItem.displayName).replace(/\s*\(\d+\s*ms\).*/i, '').trim();
            if (cleanName) playerName = cleanName;
          }
        }

        // Fallback: Quét toàn bộ GUI nếu world vẫn là N/A
        if (world === 'N/A') {
          for (let i = 0; i < maxSlots; i++) {
            const item = window.slots[i];
            if (!item) continue;
            let displayName = item.displayName || '';
            if (item.customName) displayName = item.customName;
            displayName = parseMinecraftJSON(displayName);
            let loreArray = item.customLore ? item.customLore.map(l => parseMinecraftJSON(l)) : extractLoreFromNbt(item.nbt);

            for (const line of [displayName, ...loreArray]) {
              const w = parseWorldFromText(line);
              if (w) {
                world = w;
                break;
              }
            }
            if (world !== 'N/A') break;
          }
        }

        if (this.statsPromiseResolve) {
          const finalSkin = extractedSkin || skinHelper.getSkin(playerName) || skinHelper.findSkinInTablist(this.bot, playerName);
          if (finalSkin && finalSkin.url) {
            skinHelper.saveSkin(playerName, finalSkin.url, finalSkin.model);
          }

          this.statsPromiseResolve({
            online: true,
            player: playerName,
            ping: ping,
            world: world,
            skin: finalSkin || null
          });

          if (this.bot && this.isBotOnline) {
            this.bot.closeWindow(window);
          }
          this.cleanupStatsState();
        }
        return;
      }

      if (this.currentAction === 'order') {
        this.handleOrderWindow(window);
        return;
      }

      if (this.currentAction === 'ah') {
        this.handleAhWindow(window);
        return;
      }

      // Xử lý mặc định cho GUI Stats
      const statsItems = [];
      for (let i = 0; i < window.inventoryStart; i++) {
        const item = window.slots[i];
        if (!item) continue;

        let displayName = item.displayName || '';
        if (item.customName) displayName = item.customName;
        displayName = parseMinecraftJSON(displayName);

        let loreArray = [];
        if (item.customLore) {
          loreArray = item.customLore.map(l => parseMinecraftJSON(l));
        } else {
          loreArray = extractLoreFromNbt(item.nbt);
        }

        statsItems.push({
          slot: i,
          name: item.name,
          displayName: displayName,
          lore: loreArray
        });
      }

      if (statsItems.length > 0 && this.statsPromiseResolve) {
        const playerSkin = skinHelper.getSkin(this.targetPlayer) || skinHelper.findSkinInTablist(this.bot, this.targetPlayer);
        this.statsPromiseResolve({
          success: true,
          serverUsed: `${this.hosts[this.currentHostIndex]}:${this.port}`,
          title: title,
          items: statsItems,
          skin: playerSkin || null
        });
        
        if (this.bot && this.isBotOnline) {
           this.bot.closeWindow(window);
        }
        
        this.cleanupStatsState();
      }
    });
  }

  scheduleReconnect(delay = 10000, forceDelay = false) {
    this.clearAllTimers();
    this.isReady = false;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    if (this.isPaused) return;
    
    if (!forceDelay) {
      if (this.isMaintenanceKick) {
        delay = Math.max(delay, 10 * 60 * 1000);
        console.warn(`[MC-Bot] 🛠️ Máy chủ đang bảo trì, tạm hoãn reconnect trong ${Math.round(delay / 60000)} phút...`);
      } else if (this.isIpLimited) {
        console.warn(`[MC-Bot] 🛑 Bot đang bị giới hạn IP, tạm hoãn reconnect dồn dập (chờ 60s để xoay IP/container mới)...`);
        delay = 60000;
      }
    }

    this.reconnectTimeout = setTimeout(() => {
      this.connect();
    }, delay);
  }

  clearPendingNoticeBuffers() {
    if (this.pendingChatBan && this.pendingChatBan.timer) {
      clearTimeout(this.pendingChatBan.timer);
    }
    this.pendingChatBan = null;

    if (this.pendingClusterReject && this.pendingClusterReject.timer) {
      clearTimeout(this.pendingClusterReject.timer);
    }
    this.pendingClusterReject = null;
  }

  isInClusterSelectWindow(windowMs = 15000) {
    return !this.isReady && this.lastClusterSelectAt > 0 && (Date.now() - this.lastClusterSelectAt <= windowMs);
  }

  queueChatBanLine(line, { inClusterWindow = false, forcedSlot = null } = {}) {
    const cleanedLine = cleanMinecraftText(line);
    if (!cleanedLine) return;

    if (!this.pendingChatBan) {
      if (this.isReady || this.getLobbyZone() !== 'menu') return;
      const slot = forcedSlot !== null ? forcedSlot : (inClusterWindow ? this.lastClusterSelectSlot : null);
      this.pendingChatBan = {
        lines: [cleanedLine],
        source: slot !== null || inClusterWindow ? 'cluster_slot_chat' : 'lobby_menu_chat',
        slot,
        startedAt: Date.now(),
        timer: null
      };
    } else if (!this.pendingChatBan.lines.includes(cleanedLine)) {
      this.pendingChatBan.lines.push(cleanedLine);
    }

    if (this.pendingChatBan.timer) {
      clearTimeout(this.pendingChatBan.timer);
      this.pendingChatBan.timer = null;
    }

    const elapsed = Date.now() - this.pendingChatBan.startedAt;
    const delayMs = elapsed >= 1200 ? 0 : Math.min(600, 1200 - elapsed);
    this.pendingChatBan.timer = setTimeout(() => {
      this.flushPendingChatBan({ disconnect: true });
    }, delayMs);
  }

  flushPendingChatBan({ disconnect = true } = {}) {
    if (!this.pendingChatBan) return;
    const pending = this.pendingChatBan;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingChatBan = null;

    const combinedRaw = pending.lines.join('\n');
    const formattedMultiline = formatBanOrKickReason(combinedRaw, { singleLine: false }) || combinedRaw;
    const singleLineReason = formatBanOrKickReason(combinedRaw, { singleLine: true }) || combinedRaw;
    const slotTag = pending.slot !== null ? ` (chọn cụm slot ${pending.slot})` : '';

    console.warn(`[MC-Bot] 🚨 ĐÃ PHÁT HIỆN THÔNG BÁO BỊ BAN${slotTag}: ${singleLineReason}`);

    const oldName = this.credentials.username;
    const newName = generateRandomUsername(Math.floor(Math.random() * 7) + 8);
    this.credentials.username = newName;
    this.suppressNextDisconnectAlert = true;

    this.emit('banDetected', {
      oldUsername: oldName,
      newUsername: newName,
      password: this.credentials.password,
      reason: formattedMultiline,
      rawReason: singleLineReason,
      source: pending.source,
      slot: pending.slot,
      proxy: this.getProxyInfo()
    });

    if (disconnect && this.bot) {
      try {
        this.bot.end('Reconnecting due to ban');
      } catch (e) {}
    }
  }

  queueClusterRejectLine(line) {
    const cleanedLine = cleanMinecraftText(line);
    if (!cleanedLine) return;

    if (!this.pendingClusterReject) {
      this.pendingClusterReject = {
        lines: [cleanedLine],
        slot: this.lastClusterSelectSlot,
        startedAt: Date.now(),
        timer: null
      };
    } else if (!this.pendingClusterReject.lines.includes(cleanedLine)) {
      this.pendingClusterReject.lines.push(cleanedLine);
    }

    if (this.pendingClusterReject.timer) {
      clearTimeout(this.pendingClusterReject.timer);
      this.pendingClusterReject.timer = null;
    }

    const elapsed = Date.now() - this.pendingClusterReject.startedAt;
    const delayMs = elapsed >= 1200 ? 0 : Math.min(600, 1200 - elapsed);
    this.pendingClusterReject.timer = setTimeout(() => {
      this.flushPendingClusterReject();
    }, delayMs);
  }

  flushPendingClusterReject() {
    if (!this.pendingClusterReject) return;
    const pending = this.pendingClusterReject;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingClusterReject = null;

    const combinedRaw = pending.lines.join('\n');
    const formattedMultiline = formatBanOrKickReason(combinedRaw, { singleLine: false }) || combinedRaw;
    const singleLineReason = formatBanOrKickReason(combinedRaw, { singleLine: true }) || combinedRaw;
    if (!singleLineReason) return;

    // Chống spam DM nếu bot lặp lại chu kỳ click slot 24 và nhận cùng 1 lỗi trong vòng 60 giây
    const now = Date.now();
    if (this.lastClusterRejectAlert.text === singleLineReason && now - this.lastClusterRejectAlert.at < 60000) {
      return;
    }
    this.lastClusterRejectAlert = { text: singleLineReason, at: now };

    console.warn(`[MC-Bot] ⚠️ Chat từ chối/kick khi chọn cụm slot ${pending.slot ?? 24}: ${singleLineReason}`);
    this.emit('clusterRejectDetected', {
      username: this.credentials.username,
      reason: formattedMultiline,
      rawReason: singleLineReason,
      slot: pending.slot ?? 24,
      proxy: this.getProxyInfo()
    });
  }

  clearAllTimers() {
    this.afkRoutineRunning = false;
    this.menuRoutineSeq++;
    if (this.authFallbackTimer) {
      clearTimeout(this.authFallbackTimer);
      this.authFallbackTimer = null;
    }
    for (const t of this.afkTimers) {
      clearTimeout(t);
    }
    this.afkTimers = [];
  }

  formatCurrentPos() {
    const pos = this.bot && this.bot.entity ? this.bot.entity.position : null;
    return pos ? `${pos.x.toFixed(2)}, ${pos.y.toFixed(2)}, ${pos.z.toFixed(2)}` : 'N/A';
  }

  getLobbyZone() {
    const pos = this.bot && this.bot.entity ? this.bot.entity.position : null;
    if (!pos) return 'unknown';
    if (isNearCoord(pos, LOBBY_AUTH_COORD)) return 'auth';
    if (isNearCoord(pos, LOBBY_MENU_COORD)) return 'menu';
    return 'other';
  }

  resetToLobbyState(reason = '', { preserveLogin = false } = {}) {
    this.setPhysicsEnabled(true, reason || 'Đang ở khu vực Lobby');
    this.isReady = false;
    if (!preserveLogin) {
      this.lobbyLoggedIn = false;
    }
    this.clearAllTimers();
    if (this.statsPromiseReject) {
      this.statsPromiseReject(new Error('Bot bị chuyển về lobby (yêu cầu đăng nhập lại).'));
      this.cleanupStatsState();
    }
  }

  sendAuthCommand(mode = 'dn', reason = '') {
    if (!this.bot || !this.isBotOnline || !this.credentials.password) return false;
    const now = Date.now();
    const isSwitchingToRegister = mode === 'dk' && this.lastAuthMode !== 'dk';
    if (!isSwitchingToRegister && this.lastAuthTime && now - this.lastAuthTime < 2500) {
      return false;
    }

    this.lastAuthTime = now;
    this.lastAuthMode = mode;
    if (mode === 'dk') {
      console.log(`[MC-Bot] 🔐 ${reason || 'Tọa độ 1'} -> Gửi lệnh /dk...`);
      this.bot.chat(`/dk ${this.credentials.password} ${this.credentials.password}`);
    } else {
      console.log(`[MC-Bot] 🔐 ${reason || 'Tọa độ 1'} -> Gửi lệnh /dn...`);
      this.bot.chat(`/dn ${this.credentials.password}`);
    }
    return true;
  }

  handleAuthZoneEntered(source = '') {
    if (!this.bot || !this.isBotOnline) return;
    console.log(`[MC-Bot] 📍 Đang ở Tọa độ 1 (${this.formatCurrentPos()}) [${source}]. Chờ xác thực /dn hoặc /dk...`);

    if (this.authFallbackTimer) {
      clearTimeout(this.authFallbackTimer);
      this.authFallbackTimer = null;
    }
    this.authFallbackTimer = setTimeout(() => {
      this.authFallbackTimer = null;
      if (!this.bot || !this.isBotOnline || this.isReady || this.lobbyLoggedIn) return;
      if (this.getLobbyZone() !== 'auth') return;
      const mode = this.pendingRegisterPrompt ? 'dk' : 'dn';
      this.sendAuthCommand(mode, 'Chủ động xác thực tại Tọa độ 1');
    }, 1500);
    this.afkTimers.push(this.authFallbackTimer);
  }

  startMenuLobbyRoutine({ delayBeforeStartMs = MENU_INITIAL_DELAY_MS, cycleCount = 0, forceRestart = false } = {}) {
    if (!this.bot || !this.isBotOnline) return;
    if (this.afkRoutineRunning && !forceRestart && cycleCount === 0) {
      return;
    }

    this.clearAllTimers();
    this.afkRoutineRunning = true;
    this.isReady = false;
    const routineSeq = ++this.menuRoutineSeq;

    console.log(
      `[MC-Bot] 📍 Đã vào Tọa độ 2 (${this.formatCurrentPos()}). Sẽ mở /menu sau ${(delayBeforeStartMs / 1000).toFixed(1)}s ` +
      `(thử ${MENU_RETRY_ATTEMPTS} lần, chờ tối đa ${(MENU_RETRY_INTERVAL_MS / 1000).toFixed(1)}s/lần; chu kỳ ${cycleCount + 1}/${MAX_LOBBY_MENU_CYCLES})...`
    );

    const openMenuAndJoin = async () => {
      if (routineSeq !== this.menuRoutineSeq || !this.afkRoutineRunning || !this.bot || !this.isBotOnline) return;

      const currentZone = this.getLobbyZone();
      if (currentZone === 'auth') {
        this.handleAuthZoneEntered('menu_check_redirect');
        return;
      }
      if (currentZone !== 'menu') {
        console.log(`[MC-Bot] ℹ️ Tọa độ hiện tại (${this.formatCurrentPos()}) không phải Tọa độ 2, bỏ qua mở /menu.`);
        return;
      }

      let menuWindow = this.bot.currentWindow;
      for (let attempt = 1; attempt <= MENU_RETRY_ATTEMPTS && !menuWindow; attempt++) {
        if (routineSeq !== this.menuRoutineSeq || !this.afkRoutineRunning || !this.bot || !this.isBotOnline) return;
        if (this.getLobbyZone() !== 'menu') {
          console.log(`[MC-Bot] ℹ️ Bot đã rời Tọa độ 2 (${this.formatCurrentPos()}), dừng thử /menu.`);
          return;
        }

        console.log(`[MC-Bot] Đang gõ /menu tại Tọa độ 2 (Lần ${attempt}/${MENU_RETRY_ATTEMPTS})...`);
        this.bot.chat('/menu');
        menuWindow = await waitForGuiUpdate(this.bot, MENU_RETRY_INTERVAL_MS);
        if (!menuWindow) menuWindow = this.bot.currentWindow;

        if (!menuWindow && attempt < MENU_RETRY_ATTEMPTS) {
          await new Promise(r => setTimeout(r, MENU_RETRY_PAUSE_MS));
        }
      }

      if (routineSeq !== this.menuRoutineSeq || !this.afkRoutineRunning || !this.bot || !this.isBotOnline) return;

      if (!menuWindow) {
        if (this.getLobbyZone() === 'auth') {
          this.handleAuthZoneEntered('menu_failed_in_auth');
          return;
        }
        if (cycleCount + 1 >= MAX_LOBBY_MENU_CYCLES) {
          console.error(`[MC-Bot] ❌ Không mở được /menu sau ${MAX_LOBBY_MENU_CYCLES} chu kỳ tại Tọa độ 2. Đang kết nối lại...`);
          this.bot.end('Stuck at Lobby menu after max /dn retry cycles');
          return;
        }

        // Chỉ gửi lại /dn nếu chưa xác nhận đăng nhập sảnh hoặc ở các chu kỳ lẻ để tránh spam lệnh thừa gây nghẽn Proxy
        const shouldRetryAuth = !this.lobbyLoggedIn || (cycleCount % 2 === 1);
        if (shouldRetryAuth) {
          console.warn(`[MC-Bot] ⚠️ Không mở được /menu sau ${MENU_RETRY_ATTEMPTS} lần thử tại Tọa độ 2. Đang gõ /dn rồi làm lại...`);
          this.sendAuthCommand(this.pendingRegisterPrompt ? 'dk' : 'dn', 'Retry /dn sau khi /menu thất bại 3 lần');
        } else {
          console.warn(`[MC-Bot] ⚠️ Chưa nhận được GUI /menu sau ${MENU_RETRY_ATTEMPTS} lần thử (có thể do trễ mạng Proxy). Tạm nghỉ 3s rồi thử chu kỳ tiếp theo...`);
        }

        const retryCycleTimer = setTimeout(() => {
          if (!this.bot || !this.isBotOnline || this.isReady) return;
          this.startMenuLobbyRoutine({
            delayBeforeStartMs: 2500,
            cycleCount: cycleCount + 1,
            forceRestart: true
          });
        }, shouldRetryAuth ? 2000 : 3000);
        this.afkTimers.push(retryCycleTimer);
        return;
      }

      // Chờ ngắn tối đa 450ms nếu packet window_items (chứa slot 24 & stateId) đang tới trễ qua Proxy
      if (menuWindow && menuWindow.slots && !menuWindow.slots[24]) {
        await waitForGuiUpdate(this.bot, 450);
        if (this.bot && this.bot.currentWindow) {
          menuWindow = this.bot.currentWindow;
        }
      }

      let smpSlot = 24;
      if (menuWindow && Array.isArray(menuWindow.slots) && !menuWindow.slots[24]) {
        const maxMenuSlots = Math.min(menuWindow.inventoryStart || 54, menuWindow.slots.length);
        for (let i = 0; i < maxMenuSlots; i++) {
          const it = menuWindow.slots[i];
          if (!it) continue;
          const txt = normalizeSmallCaps(cleanMinecraftText(parseMinecraftJSON(it.customName || it.displayName || '')));
          if (txt.includes('kingsmp') || txt.includes('smp')) {
            smpSlot = i;
            break;
          }
        }
      }

      console.log(`[MC-Bot] 🎯 Đã mở GUI menu. Đang click slot ${smpSlot} (KingSMP)...`);
      this.lastClusterSelectAt = Date.now();
      this.lastClusterSelectSlot = smpSlot;
      try {
        this.bot.clickWindow(smpSlot, 0, 0);
      } catch (e) {
        console.error(`[MC-Bot] Lỗi click menu: ${e.message}`);
      }

      const delay3 = setTimeout(() => {
        if (routineSeq !== this.menuRoutineSeq || !this.afkRoutineRunning || !this.bot || !this.isBotOnline) return;
        const zoneAfterClick = this.getLobbyZone();
        if (zoneAfterClick === 'auth') {
          this.handleAuthZoneEntered('after_menu_click');
          return;
        }
        if (zoneAfterClick === 'menu') {
          console.warn(`[MC-Bot] ⚠️ Sau khi click KingSMP vẫn ở Tọa độ 2. Đang thử lại...`);
          if (!this.lobbyLoggedIn) {
            this.sendAuthCommand(this.pendingRegisterPrompt ? 'dk' : 'dn', 'Vẫn ở Tọa độ 2 sau khi click menu');
          }
          this.startMenuLobbyRoutine({
            delayBeforeStartMs: 2500,
            cycleCount: Math.min(cycleCount + 1, MAX_LOBBY_MENU_CYCLES - 1),
            forceRestart: true
          });
          return;
        }
        this.scanTablistSkins();
        this.performRtp();
      }, 6500);
      this.afkTimers.push(delay3);
    };

    const delay1 = setTimeout(() => {
      openMenuAndJoin();
    }, delayBeforeStartMs);
    this.afkTimers.push(delay1);
  }

  startAfkRoutine() {
    const zone = this.getLobbyZone();
    if (zone === 'auth') {
      this.resetToLobbyState('startAfkRoutine tại Tọa độ 1');
      this.handleAuthZoneEntered('startAfkRoutine');
      return;
    }
    this.startMenuLobbyRoutine({ delayBeforeStartMs: MENU_INITIAL_DELAY_MS, cycleCount: 0, forceRestart: true });
  }

  scanTablistSkins() {
    try {
      if (!this.bot || !this.bot.players) return;
      let count = 0;
      for (const [uname, p] of Object.entries(this.bot.players)) {
        if (p && p.username && p.skinData && p.skinData.url) {
          skinHelper.saveSkin(p.username, p.skinData.url, p.skinData.model);
          count++;
        }
      }
      if (count > 0) {
        console.log(`[MC-Bot] 🎭 Đã quét và nạp ${count} skin từ Tablist của server hiện tại.`);
      }
    } catch (err) {
      console.warn(`[MC-Bot] Lỗi khi quét Tablist: ${err.message}`);
    }
  }

  async ensurePlayerSkin(playerName, timeoutMs = 2500) {
    if (!playerName) return null;
    const cleanName = String(playerName).trim();
    if (!cleanName) return null;

    // 1. Kiểm tra RAM cache trước
    const existing = skinHelper.getSkin(cleanName);
    if (existing && existing.textureId) {
      return existing;
    }

    // 2. Tìm kiếm trong Tablist hiện tại (0ms)
    const tabSkin = skinHelper.findSkinInTablist(this.bot, cleanName);
    if (tabSkin && tabSkin.url) {
      console.log(`[MC-Bot] 🎭 Tự động lấy Skin từ Tablist cho [${cleanName}]: ${tabSkin.url}`);
      return await skinHelper.saveSkin(cleanName, tabSkin.url, tabSkin.model);
    }

    // 3. Mặc định TẮT auto-fetch Skin ngầm qua /tpa để tránh bắn 2 lệnh sát nhau (/tpa + /stats) gây bị ban.
    // Chỉ bật lại khi cấu hình ENABLE_TPA_SKIN_FETCH=true.
    if (process.env.ENABLE_TPA_SKIN_FETCH !== 'true') {
      return null;
    }

    // Nếu chưa có và bot đang rảnh + online -> Mở ngầm /tpa để lấy skin từ GUI
    if (!this.bot || !this.isBotOnline || !this.isReady || this.targetPlayer) {
      return null;
    }

    return new Promise((resolve) => {
      let resolved = false;
      let timer = null;
      let retryTimer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (retryTimer) clearTimeout(retryTimer);
        this.bot.removeListener('windowOpen', onWindow);
        this.bot.removeListener('messagestr', onMsg);
      };

      const finish = (res) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        // Cho một khoảng delay nhỏ 150ms để server Minecraft xử lý đóng window trước khi chat lệnh tiếp theo
        setTimeout(() => resolve(res), 150);
      };

      timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);

      const onMsg = (message) => {
        const cleanMsg = cleanMinecraftText(message).toLowerCase();
        if (cleanMsg.includes('offline') || cleanMsg.includes('nhập sai tên') || cleanMsg.includes('nhap sai ten') || cleanMsg.includes('không thể')) {
          finish(null);
        }
      };

      const onWindow = (win) => {
        const scan = () => {
          try {
            const maxSlots = Math.min(win.inventoryStart || 45, win.slots.length);
            let foundSkin = null;

            for (let i = 0; i < maxSlots; i++) {
              const item = win.slots[i];
              if (!item || !item.nbt) continue;

              const skin = skinHelper.extractSkinDataFromNbt(item.nbt);
              if (skin && skin.url) {
                foundSkin = skin;
                break;
              }
            }

            if (foundSkin && foundSkin.url) {
              console.log(`[MC-Bot] 🎭 Auto-fetch Skin qua /tpa thành công cho [${cleanName}]: ${foundSkin.url}`);
              skinHelper.saveSkin(cleanName, foundSkin.url, foundSkin.model);
              if (this.bot && this.isBotOnline) {
                try { this.bot.closeWindow(win); } catch(e) {}
              }
              finish(foundSkin);
              return true;
            }
          } catch (e) {
            // ignore
          }
          return false;
        };

        // Quét lần 1 ngay khi mở GUI
        if (scan()) return;

        // Nếu packet window_items đang tới trễ, đợi thêm 250ms để nạp đầy đủ NBT slot rồi quét lại
        retryTimer = setTimeout(() => {
          if (scan()) return;
          if (this.bot && this.isBotOnline) {
            try { this.bot.closeWindow(win); } catch(e) {}
          }
          finish(null);
        }, 250);
      };

      this.bot.once('windowOpen', onWindow);
      this.bot.once('messagestr', onMsg);
      console.log(`[MC-Bot] 🔍 Auto-fetch Skin ngầm qua /tpa ${cleanName}...`);
      this.bot.chat(`/tpa ${cleanName}`);
    });
  }

  performRtp() {
    this.isReady = false; // Chuyển sang trạng thái bận
    console.log(`[MC-Bot] Đang gõ /rtp...`);
    this.bot.chat('/rtp');
    
    const rtpDelay = setTimeout(() => {
      if (!this.bot || !this.isBotOnline) return;
      console.log(`[MC-Bot] Đang click slot 15 trong GUI /rtp...`);
      try {
        const currentWindow = this.bot.currentWindow;
        if (currentWindow) {
          this.bot.clickWindow(15, 0, 0);
        } else {
          console.log(`[MC-Bot] Không có window /rtp nào đang mở để click!`);
        }
      } catch (e) {
        console.error(`[MC-Bot] Lỗi click rtp: ${e.message}`);
      }
      
      this.isReady = true;
      this.clearPendingNoticeBuffers();
      this.lastClusterSelectAt = 0;
      this.lastClusterSelectSlot = null;
      this.consecutiveProxyErrors = 0;
      this.lastProxyError = '';
      if (this._activeConnState) {
        this._activeConnState.reachedReady = true;
      }
      this.setPhysicsEnabled(false, 'Đã vào cụm KingSMP & hoàn tất /rtp');
      this.scanTablistSkins();
      this.emit('notifyAdmin', `🟢 **Worker [\`${this.credentials.username}\`]** đã READY và rảnh rỗi chờ lệnh.`);
      console.log(`[MC-Bot] ✅ Đã hoàn tất /rtp và sẵn sàng nhận lệnh từ Discord. Sẽ lặp lại sau 1 giờ.`);
      
      // Lặp lại sau 1 giờ (3600000 ms)
      const nextRtpTimer = setTimeout(() => {
        if (this.isBotOnline) {
          this.performRtp();
        }
      }, 3600000);
      this.afkTimers.push(nextRtpTimer);
      
    }, 2000);
    this.afkTimers.push(rtpDelay);
  }

  async getBalance(player, timeoutMs = 15000) {
    if (!this.isBotOnline || !this.isReady) {
      throw new Error("Bot Minecraft đang trong quá trình đăng nhập hoặc khởi chạy AFK, chưa sẵn sàng nhận lệnh.");
    }

    if (this.targetPlayer) {
      throw new Error("Bot đang trong quá trình xử lý một yêu cầu khác.");
    }

    return new Promise((resolve, reject) => {
      this.targetPlayer = player;
      this.currentAction = 'bal';
      console.log(`[MC-Bot] Yêu cầu lấy balance: ${player}`);
      this.bot.chat(`/balance ${player}`);

      const timeoutId = setTimeout(() => {
        this.bot.removeListener('messagestr', onMessage);
        this.cleanupStatsState();
        reject(new Error(`Timeout! Không nhận được phản hồi balance từ server sau ${timeoutMs/1000} giây.`));
      }, timeoutMs);

      const onMessage = (message, messagePosition, jsonMsg) => {
        const cleanMsg = cleanMinecraftText(message).trim();
        const lowerMsg = cleanMsg.toLowerCase();

        if (cleanMsg.includes('<') && cleanMsg.includes('>')) return;
        if (cleanMsg.includes(': ')) return;

        if (lowerMsg.includes(player.toLowerCase()) && (lowerMsg.includes(' có $') || lowerMsg.includes(' balance ') || cleanMsg.includes('$'))) {
          clearTimeout(timeoutId);
          this.bot.removeListener('messagestr', onMessage);
          this.cleanupStatsState();
          const skin = skinHelper.getSkin(player);
          resolve({
            balance: cleanMsg,
            skin: skin || null
          });
        } else if (
          lowerMsg.includes('không tìm thấy người chơi') ||
          lowerMsg.includes('không tìm thấy') ||
          lowerMsg.includes('not found') ||
          lowerMsg.includes('chưa vào server')
        ) {
          console.log(`[MC-Bot] ℹ️ Server thông báo không tìm thấy balance cho "${player}": ${cleanMsg}`);
          clearTimeout(timeoutId);
          this.bot.removeListener('messagestr', onMessage);
          this.cleanupStatsState();
          const skin = skinHelper.getSkin(player);
          resolve({
            notFound: true,
            balance: `Không tìm thấy người chơi **${player}** hoặc người chơi chưa từng đăng nhập.`,
            skin: skin || null
          });
        }
      };

      this.bot.on('messagestr', onMessage);
    });
  }

  async getStats(player, timeoutMs = 15000) {
    if (!this.bot || !this.isBotOnline || !this.isReady) {
      throw new Error('Bot Minecraft hiện đang đăng nhập hoặc khởi chạy AFK, chưa sẵn sàng nhận lệnh. Vui lòng thử lại sau.');
    }

    if (this.targetPlayer) {
      throw new Error('Bot đang trong quá trình xử lý một yêu cầu khác.');
    }

    // Tự động kiểm tra và lấy Skin ngầm nếu chưa có trong cache
    await this.ensurePlayerSkin(player, 1200).catch(() => {});

    return new Promise((resolve, reject) => {
      this.targetPlayer = player;
      this.currentAction = 'stats';
      this.statsPromiseResolve = resolve;
      this.statsPromiseReject = reject;

      this.onStatsMessageListener = (message) => {
        if (!this.statsPromiseResolve) return;
        const cleanMsg = cleanMinecraftText(message).trim();
        const lowerMsg = cleanMsg.toLowerCase();

        if (cleanMsg.includes('<') && cleanMsg.includes('>')) return;
        if (cleanMsg.includes(': ')) return;

        if (
          lowerMsg.includes('không tìm thấy dữ liệu') ||
          lowerMsg.includes('chưa vào server') ||
          lowerMsg.includes('không tìm thấy người chơi') ||
          lowerMsg.includes('player not found')
        ) {
          console.log(`[MC-Bot] ℹ️ Server thông báo không tìm thấy stats cho "${player}": ${cleanMsg}`);
          const resolveFn = this.statsPromiseResolve;
          const skin = skinHelper.getSkin(player);
          this.cleanupStatsState();
          resolveFn({
            success: true,
            serverUsed: `${this.hosts[this.currentHostIndex]}:${this.port}`,
            items: [],
            skin: skin || null
          });
        }
      };
      this.bot.on('messagestr', this.onStatsMessageListener);

      console.log(`[MC-Bot] Yêu cầu lấy stats: ${player}`);
      this.bot.chat(`/stats ${player}`);

      this.statsTimeout = setTimeout(() => {
        if (this.statsPromiseReject) {
          this.statsPromiseReject(new Error('Timeout! Không mở được bảng Stats sau ' + (timeoutMs/1000) + ' giây.'));
          this.cleanupStatsState();
        }
      }, timeoutMs);
    });
  }

  /**
   * Bộ duyệt trang GUI dùng chung cho AH và Order:
   * 1. Nếu slot 0 trống (sau khi chờ nạp slot nếu packet tới trễ) -> trả về mảng rỗng.
   * 2. Nếu slot 0 có đồ nhưng chưa đủ 18 item hợp lệ (trang 1 không có item hợp lệ, hoặc đang dùng bộ lọc và chưa đủ 18 item)
   *    -> nhấn slot 53 để chuyển trang, dò tiếp cho tới khi đủ >= 18 item hoặc đã nhấn slot 53 tối đa 3 lần.
   */
  async scanPaginatedGui(initialWindow, { actionLabel, exactIdFilter, scanPage }) {
    const TARGET_MIN_ITEMS = 18;
    const MAX_NEXT_PAGE_CLICKS = 3;
    const NEXT_PAGE_SLOT = 53;

    let activeWin = initialWindow;

    // Nếu packet window_items tới trễ khiến slot 0 chưa kịp nạp, chờ tối đa 400ms
    if (isEmptyOrDecorSlot(activeWin?.slots?.[0])) {
      await waitForGuiUpdate(this.bot, 400);
      if (this.bot && this.bot.currentWindow) {
        activeWin = this.bot.currentWindow;
      }
    }

    // Quy tắc 1: Không có đồ ở slot 0 trên GUI -> trả kết quả không tìm thấy
    if (!activeWin || !activeWin.slots || isEmptyOrDecorSlot(activeWin.slots[0])) {
      console.log(`[MC-Bot] ℹ️ [${actionLabel}] Slot 0 trống trên GUI -> trả kết quả không tìm thấy.`);
      return { items: [], finalWindow: activeWin };
    }

    const collected = [];
    const firstPageItems = scanPage(activeWin, 1);
    collected.push(...firstPageItems);

    let clicks = 0;
    let prevSignature = buildGuiPageSignature(activeWin);

    const shouldContinuePaging = () => {
      if (clicks >= MAX_NEXT_PAGE_CLICKS) return false;
      if (collected.length >= TARGET_MIN_ITEMS) return false;
      if (!activeWin || !activeWin.slots) return false;
      if (isEmptyOrDecorSlot(activeWin.slots[0])) return false;

      // Nếu tiêu đề có thông tin trang (cur/total) và đã ở trang cuối -> dừng sớm
      const pageInfo = parseGuiPageInfo(activeWin.title);
      if (pageInfo && pageInfo.current >= pageInfo.total) return false;

      // Nếu trang 1 đã có item hợp lệ và KHÔNG bật bộ lọc đặc biệt -> không cần lật thêm trang
      if (clicks === 0 && collected.length > 0 && !exactIdFilter) return false;

      // Kiểm tra nút chuyển trang ở slot 53 có tồn tại không
      const nextBtn = activeWin.slots[NEXT_PAGE_SLOT];
      if (isEmptyOrDecorSlot(nextBtn)) return false;

      return true;
    };

    // Quy tắc 2: Nhấn slot 53 để chuyển trang và tiếp tục dò cho tới khi đủ 18 item hoặc nhấn tối đa 3 lần
    while (shouldContinuePaging()) {
      if (!this.bot || !this.isBotOnline || !this.statsPromiseResolve) break;

      clicks++;
      console.log(`[MC-Bot] ➡️ [${actionLabel}] Hiện có ${collected.length}/${TARGET_MIN_ITEMS} item hợp lệ, nhấn slot ${NEXT_PAGE_SLOT} lần ${clicks}/${MAX_NEXT_PAGE_CLICKS}...`);

      const updatePromise = waitForGuiUpdate(this.bot, 1800);
      try {
        const clickRes = this.bot.clickWindow(NEXT_PAGE_SLOT, 0, 0);
        if (clickRes && typeof clickRes.catch === 'function') {
          clickRes.catch(() => {});
        }
      } catch (clickErr) {
        console.warn(`[MC-Bot] ⚠️ [${actionLabel}] Lỗi khi nhấn slot ${NEXT_PAGE_SLOT}: ${clickErr.message}`);
        break;
      }

      await updatePromise;
      let nextWin = this.bot.currentWindow;
      if (!nextWin || !nextWin.slots) {
        console.log(`[MC-Bot] ℹ️ [${actionLabel}] GUI đã đóng sau khi nhấn slot ${NEXT_PAGE_SLOT}.`);
        break;
      }

      // Dự phòng nếu packet slot trang mới vừa kịp tới sau windowOpen
      if (isEmptyOrDecorSlot(nextWin.slots[0])) {
        await new Promise(r => setTimeout(r, 200));
        if (this.bot && this.bot.currentWindow) {
          nextWin = this.bot.currentWindow;
        }
      }

      activeWin = nextWin;
      if (!activeWin || !activeWin.slots || isEmptyOrDecorSlot(activeWin.slots[0])) {
        console.log(`[MC-Bot] ℹ️ [${actionLabel}] Slot 0 trống ở trang sau (lần nhấn ${clicks}), dừng dò.`);
        break;
      }

      const newSignature = buildGuiPageSignature(activeWin);
      if (newSignature && newSignature === prevSignature) {
        console.log(`[MC-Bot] ℹ️ [${actionLabel}] Nội dung GUI không đổi sau khi nhấn slot ${NEXT_PAGE_SLOT} (đã ở trang cuối), dừng dò.`);
        break;
      }
      prevSignature = newSignature;

      const pageItems = scanPage(activeWin, clicks + 1);
      collected.push(...pageItems);
      console.log(`[MC-Bot] 📄 [${actionLabel}] Trang ${clicks + 1}: tìm thấy ${pageItems.length} item hợp lệ (tổng: ${collected.length}).`);
    }

    return { items: collected, finalWindow: activeWin };
  }

  async handleAhWindow(initialWindow) {
    if (this.isProcessingAh) return;
    this.isProcessingAh = true;

    if (this.onAhMessageListener && this.bot) {
      this.bot.removeListener('messagestr', this.onAhMessageListener);
      this.onAhMessageListener = null;
    }

    try {
      const exactIdFilter = getExactItemIdFilter(this.targetPlayer);

      const scanAhPage = (win, pageNum) => {
        const items = [];
        if (!win || !win.slots) return items;
        const maxAhSlots = Math.min(45, win.inventoryStart || 45);

        for (let i = 0; i < maxAhSlots; i++) {
          const item = win.slots[i];
          if (isEmptyOrDecorSlot(item)) continue;

          const nameLower = (item.name || '').toLowerCase();

          // Lọc chính xác theo Minecraft Item ID (bone, bone_block, kelp, dried_kelp, dried_kelp_block)
          if (exactIdFilter && nameLower !== exactIdFilter) continue;

          let displayName = item.displayName || '';
          if (item.customName) displayName = item.customName;
          displayName = parseMinecraftJSON(displayName);

          let loreArray = [];
          if (item.customLore) {
            loreArray = item.customLore.map(l => parseMinecraftJSON(l));
          } else {
            loreArray = extractLoreFromNbt(item.nbt);
          }

          if (loreArray.length === 0) continue;

          let price = '';
          let seller = '';
          let expiration = '';
          let quantity = '';

          for (const line of loreArray) {
            const cleanLine = cleanMinecraftText(line).trim();
            const lowerLine = cleanLine.toLowerCase();
            const normLine = normalizeSmallCaps(cleanLine);

            // Trích xuất Số lượng nếu có trong lore
            if (!quantity) {
              if (
                lowerLine.includes('số lượng') ||
                lowerLine.includes('so luong') ||
                lowerLine.includes('sl:') ||
                normLine.includes('so luong') ||
                normLine.includes('sl:')
              ) {
                if (cleanLine.includes(':')) {
                  quantity = cleanLine.split(':').slice(1).join(':').trim();
                } else {
                  quantity = cleanLine.replace(/^.*?(?:số\s*lượng|so\s*luong|sl)\s*/iu, '').trim();
                }
              }
            }

            // Trích xuất Giá mỗi item (Ví dụ: giá: $ 638M)
            if (!price) {
              if (lowerLine.includes('giá') || lowerLine.includes('gia') || lowerLine.includes('$') || normLine.includes('gia')) {
                if (cleanLine.includes(':')) {
                  price = cleanLine.split(':').slice(1).join(':').trim();
                } else if (cleanLine.includes('$')) {
                  const dollarIndex = cleanLine.indexOf('$');
                  price = cleanLine.substring(dollarIndex).trim();
                }
              }
            }

            // Trích xuất Người bán (Ví dụ: người bán: KhoaCoCaiNjt)
            if (!seller) {
              if (lowerLine.includes('người bán') || lowerLine.includes('nguoi ban') || lowerLine.includes('seller') || normLine.includes('nguoi ban')) {
                if (cleanLine.includes(':')) {
                  seller = cleanLine.split(':').slice(1).join(':').trim();
                }
              }
            }

            // Trích xuất Thời gian hết hạn đấu giá (Ví dụ: hết hạn vào: 2 ngày)
            if (!expiration) {
              if (lowerLine.includes('hết hạn') || lowerLine.includes('het han') || lowerLine.includes('expire') || normLine.includes('het han')) {
                if (cleanLine.includes(':')) {
                  expiration = cleanLine.split(':').slice(1).join(':').trim();
                }
              }
            }
          }

          // Trích xuất công dụng và hạn sử dụng công cụ Amethyst (nếu có mốc "ʜạɴ sử ᴅụɴɢ:")
          const { toolEffect, toolDuration } = extractAmethystToolInfo(loreArray);

          if (!quantity && item.count) {
            quantity = String(item.count);
          }

          items.push({
            slot: i,
            page: pageNum,
            itemName: item.name,
            displayName: displayName,
            quantity: quantity || '1',
            price: price || 'N/A',
            seller: seller || 'Ẩn danh',
            expiration: expiration || null,
            toolEffect: toolEffect || null,
            toolDuration: toolDuration || null,
            lore: loreArray
          });
        }
        return items;
      };

      const { items: ahItems, finalWindow } = await this.scanPaginatedGui(initialWindow, {
        actionLabel: 'AH',
        exactIdFilter,
        scanPage: scanAhPage
      });

      const winToClose = finalWindow || initialWindow;
      const finalTitle = parseMinecraftJSON((winToClose && winToClose.title) || initialWindow.title || '');

      if (this.statsPromiseResolve) {
        this.statsPromiseResolve({
          success: true,
          serverUsed: `${this.hosts[this.currentHostIndex]}:${this.port}`,
          title: finalTitle,
          items: ahItems
        });

        if (this.bot && this.isBotOnline && winToClose) {
          try {
            this.bot.closeWindow(winToClose);
          } catch (e) {}
        }
        this.cleanupStatsState();
      }
    } catch (err) {
      console.error(`[MC-Bot] Lỗi trong quá trình quét AH:`, err);
      if (this.statsPromiseReject) {
        this.statsPromiseReject(err);
      }
      this.cleanupStatsState();
    }
  }

  async handleOrderWindow(initialWindow) {
    if (this.isProcessingOrder) return;
    this.isProcessingOrder = true;

    try {
      const exactIdFilter = getExactItemIdFilter(this.targetPlayer);

      // Hàm quét các slot từ 0 đến 44 của một GUI Order
      const scanOrderPage = (win, pageNum) => {
        const pageOrders = [];
        if (!win || !win.slots) return pageOrders;
        const maxOrderSlots = Math.min(45, win.inventoryStart || 45);

        for (let i = 0; i < maxOrderSlots; i++) {
          const item = win.slots[i];
          if (isEmptyOrDecorSlot(item)) continue;

          const nameLower = (item.name || '').toLowerCase();

          // Lọc chính xác theo Minecraft Item ID (bone, bone_block, kelp, dried_kelp, dried_kelp_block)
          if (exactIdFilter && nameLower !== exactIdFilter) continue;

          let displayName = item.displayName || '';
          if (item.customName) displayName = item.customName;
          displayName = parseMinecraftJSON(displayName);

          let loreArray = [];
          if (item.customLore) {
            loreArray = item.customLore.map(l => parseMinecraftJSON(l));
          } else {
            loreArray = extractLoreFromNbt(item.nbt);
          }

          if (loreArray.length === 0) continue;

          // Phân tích Tên người đặt mua (Lọc sạch từ "Đơn hàng của", "đơn hàng", "của")
          const cleanDisplayName = cleanMinecraftText(displayName);
          let buyer = cleanBuyerName(cleanDisplayName);

          let quantity = '';
          let price = '';
          let delivered = '';

          for (const line of loreArray) {
            const cleanLine = cleanMinecraftText(line).trim();
            const lowerLine = cleanLine.toLowerCase();
            const normLine = normalizeSmallCaps(cleanLine);

            // Trích xuất Tiến độ đã giao (Ví dụ: ĐÃ GIAO: 49985/50000)
            if (!delivered) {
              if (lowerLine.includes('đã giao') || lowerLine.includes('da giao') || normLine.includes('da giao')) {
                if (cleanLine.includes(':')) {
                  delivered = cleanLine.split(':').slice(1).join(':').trim();
                } else {
                  const match = cleanLine.match(/(\d[\d,\.]*\s*\/\s*\d[\d,\.]*)/);
                  if (match) delivered = match[1].replace(/\s+/g, '');
                }
              }
            }

            // Trích xuất Số lượng (Ví dụ: SỐ LƯỢNG: 50000 Blaze Rod)
            if (!quantity) {
              if (
                lowerLine.includes('số lượng') ||
                lowerLine.includes('so luong') ||
                lowerLine.includes('sl:') ||
                lowerLine.includes('cần mua') ||
                lowerLine.includes('can mua') ||
                normLine.includes('so luong') ||
                normLine.includes('sl:') ||
                normLine.includes('can mua')
              ) {
                if (cleanLine.includes(':')) {
                  quantity = cleanLine.split(':').slice(1).join(':').trim();
                } else {
                  quantity = cleanLine.replace(/^.*?(?:số\s*lượng|so\s*luong|cần\s*mua|sl)\s*/iu, '').trim();
                }
              }
            }

            // Trích xuất Giá mỗi item (Ví dụ: GIÁ MỖI ITEM: $ 151.6)
            if (!price) {
              if (
                lowerLine.includes('giá') ||
                lowerLine.includes('$') ||
                ((lowerLine.includes('gia') || normLine.includes('gia')) && !lowerLine.includes('giao') && !normLine.includes('giao'))
              ) {
                if (cleanLine.includes(':')) {
                  price = cleanLine.split(':').slice(1).join(':').trim();
                } else if (cleanLine.includes('$')) {
                  const dollarIndex = cleanLine.indexOf('$');
                  price = cleanLine.substring(dollarIndex).trim();
                }
              }
            }
          }

          // Tính toán số lượng còn lại (remaining) từ tiến độ đã giao (x/y)
          let remaining = null;
          if (delivered) {
            const parts = delivered.replace(/,/g, '').split('/');
            if (parts.length === 2) {
              const deliveredNum = parseInt(parts[0], 10);
              const totalNum = parseInt(parts[1], 10);
              if (!isNaN(deliveredNum) && !isNaN(totalNum)) {
                remaining = Math.max(0, totalNum - deliveredNum);
              }
            }
          }

          // Fallback nếu không có remaining
          if (remaining === null && quantity) {
            const cleanQtyMatch = quantity.replace(/,/g, '').match(/\d+/);
            if (cleanQtyMatch) {
              remaining = parseInt(cleanQtyMatch[0], 10);
            }
          }

          pageOrders.push({
            slot: i,
            page: pageNum,
            itemName: item.name,
            displayName: displayName,
            buyer: buyer || 'Ẩn danh',
            quantity: quantity || (remaining !== null ? String(remaining) : (item.count ? String(item.count) : '1')),
            remaining: remaining !== null ? String(remaining) : null,
            price: price || 'N/A',
            delivered: delivered || null,
            lore: loreArray
          });
        }
        return pageOrders;
      };

      const { items: orders, finalWindow } = await this.scanPaginatedGui(initialWindow, {
        actionLabel: 'Order',
        exactIdFilter,
        scanPage: scanOrderPage
      });

      const winToClose = finalWindow || initialWindow;
      const finalTitle = parseMinecraftJSON((winToClose && winToClose.title) || initialWindow.title || '');

      if (this.statsPromiseResolve) {
        this.statsPromiseResolve({
          success: true,
          serverUsed: `${this.hosts[this.currentHostIndex]}:${this.port}`,
          title: finalTitle,
          orders: orders
        });

        if (this.bot && this.isBotOnline && winToClose) {
          try {
            this.bot.closeWindow(winToClose);
          } catch (e) {}
        }
        this.cleanupStatsState();
      }
    } catch (err) {
      console.error(`[MC-Bot] Lỗi trong quá trình quét Order:`, err);
      if (this.statsPromiseReject) {
        this.statsPromiseReject(err);
      }
      this.cleanupStatsState();
    }
  }

  getOrder(itemQuery, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.bot || !this.isBotOnline || !this.isReady) {
        return reject(new Error('Bot Minecraft hiện đang đăng nhập hoặc khởi chạy AFK, chưa sẵn sàng nhận lệnh. Vui lòng thử lại sau.'));
      }

      if (this.targetPlayer) {
        return reject(new Error('Bot đang trong quá trình xử lý một yêu cầu khác.'));
      }

      this.targetPlayer = itemQuery;
      this.currentAction = 'order';
      this.statsPromiseResolve = resolve;
      this.statsPromiseReject = reject;

      console.log(`[MC-Bot] Yêu cầu lấy đơn hàng: /order ${itemQuery}`);
      this.bot.chat(`/order ${itemQuery}`);

      this.statsTimeout = setTimeout(() => {
        if (this.statsPromiseReject) {
          this.statsPromiseReject(new Error('Timeout! Không mở được bảng Đơn hàng (Order) sau ' + (timeoutMs/1000) + ' giây.'));
          this.cleanupStatsState();
        }
      }, timeoutMs);
    });
  }

  getAh(itemQuery, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.bot || !this.isBotOnline || !this.isReady) {
        return reject(new Error('Bot Minecraft hiện đang đăng nhập hoặc khởi chạy AFK, chưa sẵn sàng nhận lệnh. Vui lòng thử lại sau.'));
      }

      if (this.targetPlayer) {
        return reject(new Error('Bot đang trong quá trình xử lý một yêu cầu khác.'));
      }

      this.targetPlayer = itemQuery;
      this.currentAction = 'ah';
      this.statsPromiseResolve = resolve;
      this.statsPromiseReject = reject;

      const onAhMessage = (message) => {
        const cleanMsg = cleanMinecraftText(message).trim();
        const lowerMsg = cleanMsg.toLowerCase();

        // Bỏ qua tin nhắn chat của người chơi thường trong server (ví dụ: <Player> chat)
        if (cleanMsg.includes('<') && cleanMsg.includes('>')) return;

        if (
          lowerMsg.includes('không tìm thấy vật phẩm nào với từ khóa') ||
          lowerMsg.includes('khong tim thay vat pham nao voi tu khoa') ||
          lowerMsg.includes('không tìm thấy vật phẩm nào') ||
          lowerMsg.includes('khong tim thay vat pham nao') ||
          lowerMsg.includes('không tìm thấy vật phẩm') ||
          lowerMsg.includes('khong tim thay vat pham') ||
          lowerMsg.includes('không có vật phẩm nào') ||
          lowerMsg.includes('khong co vat pham nao')
        ) {
          console.log(`[MC-Bot] ℹ️ Server thông báo không tìm thấy AH cho "${itemQuery}": ${cleanMsg}`);
          if (this.onAhMessageListener && this.bot) {
            this.bot.removeListener('messagestr', this.onAhMessageListener);
            this.onAhMessageListener = null;
          }
          this.cleanupStatsState();
          resolve({
            success: true,
            serverUsed: `${this.hosts[this.currentHostIndex]}:${this.port}`,
            title: 'Chợ Đấu Giá',
            items: []
          });
        }
      };

      this.onAhMessageListener = onAhMessage;
      this.bot.on('messagestr', onAhMessage);

      console.log(`[MC-Bot] Yêu cầu lấy Chợ Đấu Giá: /ah ${itemQuery}`);
      this.bot.chat(`/ah ${itemQuery}`);

      this.statsTimeout = setTimeout(() => {
        if (this.onAhMessageListener && this.bot) {
          this.bot.removeListener('messagestr', this.onAhMessageListener);
          this.onAhMessageListener = null;
        }

        if (this.statsPromiseReject) {
          this.statsPromiseReject(new Error('Timeout! Không mở được bảng Chợ Đấu Giá (AH) sau ' + (timeoutMs/1000) + ' giây.'));
          this.cleanupStatsState();
        }
      }, timeoutMs);
    });
  }

  getOnline(player, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.bot || !this.isBotOnline || !this.isReady) {
        return reject(new Error('Bot Minecraft hiện đang đăng nhập hoặc khởi chạy AFK, chưa sẵn sàng nhận lệnh. Vui lòng thử lại sau.'));
      }

      if (this.targetPlayer) {
        return reject(new Error('Bot đang trong quá trình xử lý một yêu cầu khác.'));
      }

      this.targetPlayer = player;
      this.currentAction = 'online';
      this.statsPromiseResolve = resolve;
      this.statsPromiseReject = reject;

      const onMessage = (message, messagePosition, jsonMsg) => {
        const cleanMsg = cleanMinecraftText(message).trim();
        const lowerMsg = cleanMsg.toLowerCase();

        if (
          lowerMsg.includes('đã offline') ||
          lowerMsg.includes('da offline') ||
          lowerMsg.includes('offline') ||
          lowerMsg.includes('nhập sai tên') ||
          lowerMsg.includes('nhap sai ten')
        ) {
          if (cleanMsg.includes('<') && cleanMsg.includes('>')) return;

          if (this.onOnlineMessageListener) {
            this.bot.removeListener('messagestr', this.onOnlineMessageListener);
            this.onOnlineMessageListener = null;
          }

          this.cleanupStatsState();
          resolve({
            online: false,
            message: cleanMsg
          });
        }
      };

      this.onOnlineMessageListener = onMessage;
      this.bot.on('messagestr', onMessage);

      console.log(`[MC-Bot] Yêu cầu kiểm tra online: /tpa ${player}`);
      this.bot.chat(`/tpa ${player}`);

      this.statsTimeout = setTimeout(() => {
        if (this.onOnlineMessageListener) {
          this.bot.removeListener('messagestr', this.onOnlineMessageListener);
          this.onOnlineMessageListener = null;
        }

        if (this.statsPromiseReject) {
          this.statsPromiseReject(new Error('Timeout! Không nhận được phản hồi kiểm tra Online sau ' + (timeoutMs / 1000) + ' giây.'));
          this.cleanupStatsState();
        }
      }, timeoutMs);
    });
  }

  getLeaderboard(categoryKey = 'money', timeoutMs = 20000) {
    return new Promise(async (resolve, reject) => {
      if (!this.bot || !this.isBotOnline || !this.isReady) {
        return reject(new Error('Bot Minecraft hiện đang kết nối lại hoặc chưa sẵn sàng. Vui lòng thử lại sau.'));
      }

      if (this.targetPlayer) {
        return reject(new Error('Bot đang bận xử lý một yêu cầu khác.'));
      }

      const categoryCmdMap = {
        'money': { cmdArg: 'money', directCmd: '/baltop', slot: 0, itemType: 'emerald' },
        'shard': { cmdArg: 'shards', slot: 1, itemType: 'amethyst_shard' },
        'shards': { cmdArg: 'shards', slot: 1, itemType: 'amethyst_shard' },
        'kills': { cmdArg: 'kills', slot: 2, itemType: 'netherite_sword' },
        'deaths': { cmdArg: 'deaths', slot: 3, itemType: 'skeleton_skull' },
        'played': { cmdArg: 'played', slot: 4, itemType: 'clock' },
        'blocks_placed': { cmdArg: 'blocks_placed', slot: 5, itemType: 'bricks' },
        'blocks_mined': { cmdArg: 'blocks_mined', slot: 6, itemType: 'diamond_pickaxe' },
        'mob_kills': { cmdArg: 'mob_kills', slot: 7, itemType: 'zombie_head' },
        'shop_buy': { cmdArg: 'buy_total', slot: 8, itemType: 'chest' },
        'shop_buy_total': { cmdArg: 'buy_total', slot: 8, itemType: 'chest' },
        'buy_total': { cmdArg: 'buy_total', slot: 8, itemType: 'chest' },
        'shop_sell': { cmdArg: 'sell_total', slot: 9, itemType: 'gold_ingot' },
        'shop_sell_total': { cmdArg: 'sell_total', slot: 9, itemType: 'gold_ingot' },
        'sell_total': { cmdArg: 'sell_total', slot: 9, itemType: 'gold_ingot' },
        'breed': { cmdArg: 'breed', slot: 10, itemType: 'wheat' },
        'animals_breed': { cmdArg: 'breed', slot: 10, itemType: 'wheat' }
      };

      const normalizedKey = String(categoryKey || 'money').toLowerCase().trim();
      const info = categoryCmdMap[normalizedKey] || { cmdArg: normalizedKey, slot: 0, itemType: null };

      this.targetPlayer = normalizedKey || 'money';
      this.currentAction = 'leaderboard';
      this.statsPromiseResolve = resolve;
      this.statsPromiseReject = reject;

      let isCleanedUp = false;
      const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        this.cleanupStatsState();
      };

      this.statsTimeout = setTimeout(() => {
        if (!isCleanedUp) {
          cleanup();
          reject(new Error(`Timeout! Quá thời gian quét bảng xếp hạng (${timeoutMs / 1000}s).`));
        }
      }, timeoutMs);

      try {
        if (this.bot.currentWindow) {
          try { this.bot.closeWindow(this.bot.currentWindow); } catch (_) {}
          await new Promise(r => setTimeout(r, 250));
        }

        if (isCleanedUp || !this.bot || !this.isBotOnline) return;

        let activeWin = null;
        const firstCmd = info.directCmd || (info.cmdArg ? `/leaderboard ${info.cmdArg}` : '/leaderboard');

        console.log(`[MC-Bot] ⚡ Mở trực tiếp GUI Leaderboard: ${firstCmd}...`);
        const directWait = waitForGuiUpdate(this.bot, 2800);
        this.bot.chat(firstCmd);
        activeWin = (await directWait) || this.bot.currentWindow;

        if (isCleanedUp || !this.bot || !this.isBotOnline) return;

        let isDirectSubGui = isTopPlayersLeaderboardWindow(activeWin);
        if (isDirectSubGui) {
          const cleanDirectTitle = cleanMinecraftText(parseMinecraftJSON(activeWin.title || ''));
          console.log(`[MC-Bot] 🎯 Đã mở thẳng GUI Top Players: "${cleanDirectTitle}" trong 1 bước!`);
        }

        // Nếu chưa ở GUI Top Players (không phản hồi hoặc server mở Menu tổng /leaderboard), đi qua Menu tổng
        if (!isDirectSubGui) {
          if (!isMainLeaderboardMenuWindow(activeWin)) {
            if (this.bot.currentWindow) {
              try { this.bot.closeWindow(this.bot.currentWindow); } catch (_) {}
              await new Promise(r => setTimeout(r, 200));
            }
            if (isCleanedUp || !this.bot || !this.isBotOnline) return;

            console.log(`[MC-Bot] ⚠️ Lệnh trực tiếp không mở thẳng Sub-GUI. Gõ /leaderboard để mở menu tổng...`);
            const menuWait = waitForGuiUpdate(this.bot, 3500);
            this.bot.chat('/leaderboard');
            activeWin = (await menuWait) || this.bot.currentWindow;
          }

          if (isCleanedUp || !this.bot || !this.isBotOnline) return;

          if (!activeWin) {
            cleanup();
            return reject(new Error('Không mở được GUI /leaderboard từ server.'));
          }

          // Nếu Menu tổng vừa mở nhưng item chưa kịp nạp, chờ ngắn để slot xuất hiện
          if (!activeWin.slots || !activeWin.slots[info.slot]) {
            await waitForGuiUpdate(this.bot, 1000);
            activeWin = this.bot.currentWindow || activeWin;
          }

          if (isCleanedUp || !this.bot || !this.isBotOnline) return;

          // Tìm đúng slot hạng mục theo itemType (fallback về info.slot cố định)
          let targetSlot = info.slot;
          const menuSlotLimit = Math.min(activeWin.inventoryStart || 27, (activeWin.slots || []).length);
          if (info.itemType && Array.isArray(activeWin.slots)) {
            for (let s = 0; s < menuSlotLimit; s++) {
              if (activeWin.slots[s] && activeWin.slots[s].name === info.itemType) {
                targetSlot = s;
                break;
              }
            }
          }

          console.log(`[MC-Bot] Đã ở Menu tổng. Nhấp Slot #${targetSlot} (${normalizedKey})...`);
          const subGuiWait = waitForGuiUpdate(this.bot, 3500);
          try {
            const clickRes = this.bot.clickWindow(targetSlot, 0, 0);
            if (clickRes && typeof clickRes.catch === 'function') {
              clickRes.catch(() => {});
            }
          } catch (clickErr) {
            console.warn(`[MC-Bot] ⚠️ Lỗi khi click slot #${targetSlot}:`, clickErr.message);
          }

          activeWin = (await subGuiWait) || this.bot.currentWindow;

          // Nếu sự kiện updateSlot của menu tổng fire sớm trước khi sub-GUI mở ra, chờ thêm 1 nhịp
          if (!isCleanedUp && activeWin && isMainLeaderboardMenuWindow(activeWin)) {
            activeWin = (await waitForGuiUpdate(this.bot, 2500)) || this.bot.currentWindow;
          }

          if (isCleanedUp || !this.bot || !this.isBotOnline) return;

          if (!activeWin || isMainLeaderboardMenuWindow(activeWin)) {
            cleanup();
            return reject(new Error(`Không nhận được sub-GUI sau khi click slot #${targetSlot}`));
          }
        }

        // Chờ ngắn nếu Sub-GUI vừa mở nhưng packet window_items (player_head) tới trễ qua Proxy
        let players = parseLeaderboardWindowPlayers(activeWin);
        if (players.length === 0 && !isCleanedUp) {
          await waitForGuiUpdate(this.bot, 1500);
          activeWin = this.bot.currentWindow || activeWin;
          players = parseLeaderboardWindowPlayers(activeWin);
        }

        if (isCleanedUp) return;

        const rawTitle = parseMinecraftJSON(activeWin.title || '');
        const cleanTitle = cleanMinecraftText(rawTitle);

        try {
          this.bot.closeWindow(activeWin);
        } catch (_) {}

        if (players.length === 0) {
          cleanup();
          return reject(new Error(`GUI "${cleanTitle || 'Leaderboard'}" không có dữ liệu người chơi hợp lệ.`));
        }

        console.log(`[MC-Bot] ✅ Đã cào được ${players.length} người chơi trong "${cleanTitle}" (Top 1: ${players[0].username} - ${players[0].value}). Đóng GUI...`);

        cleanup();

        resolve({
          categoryKey: normalizedKey,
          title: cleanTitle,
          players: players.slice(0, 9),
          scrapedAt: new Date().toISOString()
        });
      } catch (err) {
        if (!isCleanedUp) {
          cleanup();
          reject(err);
        }
      }
    });
  }

  getBounty(player = null, timeoutMs = 15000) {
    return new Promise(async (resolve, reject) => {
      if (!this.bot || !this.isBotOnline || !this.isReady) {
        return reject(new Error('Bot Minecraft hiện đang kết nối lại hoặc chưa sẵn sàng. Vui lòng thử lại sau.'));
      }

      if (this.targetPlayer) {
        return reject(new Error('Bot đang bận xử lý một yêu cầu khác.'));
      }

      const target = player ? String(player).trim() : null;

      // ----------------------------------------------------
      // CHẾ ĐỘ 1: KIỂM TRA TIỀN THƯỞNG CỦA 1 NGƯỜI CHƠI CỤ THỂ (/bounty check <player>)
      // ----------------------------------------------------
      if (target) {
        this.targetPlayer = target;
        this.currentAction = 'bounty_check';

        let isCleanedUp = false;
        const cleanup = () => {
          if (isCleanedUp) return;
          isCleanedUp = true;
          if (this.statsTimeout) {
            clearTimeout(this.statsTimeout);
            this.statsTimeout = null;
          }
          if (this.onBountyMessageListener && this.bot) {
            this.bot.removeListener('messagestr', this.onBountyMessageListener);
            this.onBountyMessageListener = null;
          }
          this.cleanupStatsState();
        };

        this.statsTimeout = setTimeout(() => {
          if (!isCleanedUp) {
            cleanup();
            reject(new Error(`Timeout! Không nhận được phản hồi tiền thưởng của ${target} sau ${timeoutMs / 1000}s.`));
          }
        }, timeoutMs);

        this.onBountyMessageListener = (message) => {
          const cleanMsg = cleanMinecraftText(message).trim();
          const lowerMsg = cleanMsg.toLowerCase();
          const normMsg = normalizeSmallCaps(cleanMsg);

          // Bỏ qua tin nhắn chat của người chơi thường trong server
          if (cleanMsg.includes('<') && cleanMsg.includes('>')) return;

          // 1. Phản hồi thành công: "<player> có tiền thưởng $ 0" hoặc "<player> có tiền thưởng $ 200M"
          if (normMsg.includes('co tien thuong') || lowerMsg.includes('có tiền thưởng')) {
            const lowerTarget = target.toLowerCase();
            if (lowerMsg.includes(lowerTarget) || normMsg.includes(lowerTarget)) {
              let bountyAmount = '$0';
              const match = cleanMsg.match(/c[oó]\s+ti[eề]n\s+th[uư][oở]ng\s+(.+)$/i);
              if (match) {
                bountyAmount = match[1].trim();
              } else {
                const parts = cleanMsg.split(/tiền thưởng|tien thuong/i);
                if (parts.length > 1) {
                  bountyAmount = parts[1].trim();
                }
              }

              cleanup();
              const skin = skinHelper.getSkin(target);
              return resolve({
                mode: 'check',
                success: true,
                player: target,
                amount: bountyAmount,
                rawMessage: cleanMsg,
                skin: skin || null
              });
            }
          }

          // 2. Phản hồi thất bại: "Người chơi không hợp lệ: <player>"
          if (normMsg.includes('khong hop le') || lowerMsg.includes('không hợp lệ')) {
            const lowerTarget = target.toLowerCase();
            if (lowerMsg.includes(lowerTarget) || normMsg.includes(lowerTarget)) {
              cleanup();
              return resolve({
                mode: 'check',
                success: false,
                player: target,
                error: cleanMsg
              });
            }
          }
        };

        this.bot.on('messagestr', this.onBountyMessageListener);

        console.log(`[MC-Bot] 🎯 Thực thi lệnh: /bounty check ${target}...`);
        this.bot.chat(`/bounty check ${target}`);
        return;
      }

      // ----------------------------------------------------
      // CHẾ ĐỘ 2: LẤY TOP 5 TIỀN THƯỞNG TỪ GUI /bounty
      // ----------------------------------------------------
      this.targetPlayer = 'bounty_top';
      this.currentAction = 'bounty';

      let isCleanedUp = false;
      const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        if (this.statsTimeout) {
          clearTimeout(this.statsTimeout);
          this.statsTimeout = null;
        }
        this.cleanupStatsState();
      };

      this.statsTimeout = setTimeout(() => {
        if (!isCleanedUp) {
          cleanup();
          reject(new Error(`Timeout! Quá thời gian mở GUI tiền thưởng (${timeoutMs / 1000}s).`));
        }
      }, timeoutMs);

      try {
        if (this.bot.currentWindow) {
          try { this.bot.closeWindow(this.bot.currentWindow); } catch (_) {}
          await new Promise(r => setTimeout(r, 300));
        }

        console.log(`[MC-Bot] ⚡ Mở GUI Tiền Thưởng: /bounty...`);
        this.bot.chat('/bounty');

        await waitForGuiUpdate(this.bot, 4000);
        const activeWin = this.bot.currentWindow;
        if (!activeWin) {
          cleanup();
          return reject(new Error('Không mở được GUI /bounty từ server.'));
        }

        const rawTitle = parseMinecraftJSON(activeWin.title || '');
        const cleanTitle = cleanMinecraftText(rawTitle);
        // Quét các ô chứa đầu người chơi (hàng 1-5, slot 0 đến 44)
        const maxSlots = Math.min(45, activeWin.inventoryStart || 45, activeWin.slots.length);
        const bounties = [];

        for (let s = 0; s < maxSlots; s++) {
          const item = activeWin.slots[s];
          if (!item) continue;

          let customName = item.customName ? cleanMinecraftText(parseMinecraftJSON(item.customName)) : null;
          let displayName = item.displayName ? cleanMinecraftText(item.displayName) : null;
          let playerName = customName || displayName || item.name;

          let loreArray = [];
          if (item.customLore) {
            loreArray = item.customLore.map(l => parseMinecraftJSON(l));
          } else {
            loreArray = extractLoreFromNbt(item.nbt);
          }

          let amount = '';
          let creators = '';

          for (const line of loreArray) {
            const cleanLine = cleanMinecraftText(line).trim();
            const normLine = normalizeSmallCaps(cleanLine);

            if (normLine.includes('tien thuong:') || normLine.includes('tien thuong')) {
              const parts = cleanLine.split(/:\s*/);
              amount = parts.slice(1).join(':').trim();
            } else if (normLine.includes('nguoi tao:') || normLine.includes('nguoi tao')) {
              const parts = cleanLine.split(/:\s*/);
              creators = parts.slice(1).join(':').trim();
            }
          }

          // Trích xuất skin từ NBT của head nếu có
          if (item.nbt && playerName) {
            try {
              const skinData = skinHelper.extractSkinDataFromNbt(item.nbt);
              if (skinData && skinData.url) {
                skinHelper.saveSkin(playerName, skinData.url, skinData.model);
              }
            } catch (_) {}
          }

          if (item.name.includes('head') || item.name.includes('skull') || amount) {
            bounties.push({
              rank: bounties.length + 1,
              player: playerName,
              amount: amount || '$0',
              creators: creators || 'Không rõ',
              avatarUrl: skinHelper.getAvatarUrl(playerName, 64, true)
            });

            if (bounties.length >= 5) break;
          }
        }

        console.log(`[MC-Bot] ✅ Đã lấy được thông tin ${bounties.length} người chơi trong Top Tiền Thưởng. Đóng GUI...`);

        try {
          this.bot.closeWindow(activeWin);
        } catch (_) {}

        cleanup();

        resolve({
          mode: 'top',
          success: true,
          title: cleanTitle || 'Tiền Thưởng',
          bounties: bounties,
          scrapedAt: new Date().toISOString()
        });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  cleanupStatsState() {
    this.targetPlayer = null;
    this.currentAction = null;
    this.isProcessingOrder = false;
    this.isProcessingAh = false;
    this.statsPromiseResolve = null;
    this.statsPromiseReject = null;
    if (this.onOnlineMessageListener && this.bot) {
      this.bot.removeListener('messagestr', this.onOnlineMessageListener);
      this.onOnlineMessageListener = null;
    }
    if (this.onAhMessageListener && this.bot) {
      this.bot.removeListener('messagestr', this.onAhMessageListener);
      this.onAhMessageListener = null;
    }
    if (this.onBountyMessageListener && this.bot) {
      this.bot.removeListener('messagestr', this.onBountyMessageListener);
      this.onBountyMessageListener = null;
    }
    if (this.onStatsMessageListener && this.bot) {
      this.bot.removeListener('messagestr', this.onStatsMessageListener);
      this.onStatsMessageListener = null;
    }
    if (this.statsTimeout) {
      clearTimeout(this.statsTimeout);
      this.statsTimeout = null;
    }
  }
}

PersistentBot._helpers = {
  cleanMinecraftText,
  normalizeSmallCaps,
  getExactItemIdFilter,
  isEmptyOrDecorSlot,
  parseGuiPageInfo,
  buildGuiPageSignature,
  extractAmethystToolInfo,
  extractLoreFromNbt,
  isMainLeaderboardMenuWindow,
  isTopPlayersLeaderboardWindow,
  parseLeaderboardWindowPlayers,
  parseMinecraftReasonText,
  formatBanOrKickReason,
  isLikelyPlayerChatMessage,
  isLobbySessionRestoreNotice,
  checkBanNotice,
  checkClusterRejectNotice
};

module.exports = PersistentBot;
