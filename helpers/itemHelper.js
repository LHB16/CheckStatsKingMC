/**
 * helpers/itemHelper.js - Tra cứu dữ liệu vật phẩm Minecraft (Anh - Việt, ID, Emoji Discord)
 */

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { EmbedBuilder, parseEmoji } = require('discord.js');
const { getCustomEmoji } = require('./utils');
const { isMongoAvailable, getAllItemWorths } = require('./mongoHelper');

// Nạp dữ liệu Minecraft phiên bản 1.21.4
const mcData = require('minecraft-data')('1.21.4');

// Nạp từ điển tiếng Việt chuẩn Minecraft
const LANG_VI_FILE = path.join(__dirname, '../data/minecraft_lang_vi.json');
const WORTH_CACHE_FILE = path.join(__dirname, '../data/worth_items.json');
let viLang = {};

// Bộ nhớ đệm bảng giá /worth (key: itemId chữ thường -> object worth)
const worthCache = new Map();
let isWorthSyncInitialized = false;
let worthSyncPromise = null;

try {
  if (fs.existsSync(LANG_VI_FILE)) {
    viLang = JSON.parse(fs.readFileSync(LANG_VI_FILE, 'utf8'));
  }
} catch (err) {
  console.warn('[ItemHelper] Không thể nạp từ điển tiếng Việt:', err.message);
}

/**
 * Lưu một danh sách bản ghi giá vào RAM cache (hỗ trợ gộp dải giá nếu 1 itemId có nhiều biến thể như enchanted_book)
 */
function populateWorthCache(records) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  let loaded = 0;
  for (const rec of records) {
    if (!rec || !rec.itemId) continue;
    const id = String(rec.itemId).toLowerCase().replace(/^minecraft:/i, '').trim();
    if (!id) continue;

    const price = Number.isFinite(rec.sellPrice) ? rec.sellPrice : 0;
    const priceRaw = rec.sellPriceRaw || '';
    const existing = worthCache.get(id);

    if (!existing) {
      worthCache.set(id, {
        itemKey: rec.itemKey || id,
        itemId: id,
        displayName: rec.displayName || id,
        sellPrice: price,
        sellPriceRaw: priceRaw,
        minPrice: price,
        minPriceRaw: priceRaw,
        maxPrice: price,
        maxPriceRaw: priceRaw,
        variantCount: 1,
        multiplier: Number.isFinite(rec.multiplier) ? rec.multiplier : 1,
        multiplierRaw: rec.multiplierRaw || '',
        category: rec.category || '',
        scrapedAt: rec.scrapedAt || null
      });
      loaded++;
    } else {
      existing.variantCount = (existing.variantCount || 1) + 1;
      if (price > 0 && (existing.minPrice <= 0 || price < existing.minPrice)) {
        existing.minPrice = price;
        existing.minPriceRaw = priceRaw;
      }
      if (price > existing.maxPrice) {
        existing.maxPrice = price;
        existing.maxPriceRaw = priceRaw;
      }
      if (rec.itemKey === id) {
        existing.itemKey = id;
        existing.sellPrice = price;
        existing.sellPriceRaw = priceRaw;
      }
    }
  }
  return loaded;
}

/**
 * Nạp dữ liệu giá /worth dự phòng từ file cục bộ data/worth_items.json
 */
function loadWorthFromLocalFile() {
  try {
    if (!fs.existsSync(WORTH_CACHE_FILE)) return 0;
    const raw = JSON.parse(fs.readFileSync(WORTH_CACHE_FILE, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.items) ? raw.items : []);
    return populateWorthCache(list);
  } catch (err) {
    console.warn('[ItemHelper] Không thể nạp file cache giá /worth:', err.message);
    return 0;
  }
}

loadWorthFromLocalFile();

/**
 * Đồng bộ bảng giá /worth từ MongoDB vào RAM cache
 */
async function syncWorthFromMongo() {
  if (!isMongoAvailable()) return worthCache.size;
  if (worthSyncPromise) return worthSyncPromise;

  worthSyncPromise = (async () => {
    try {
      const docs = await getAllItemWorths();
      if (Array.isArray(docs) && docs.length > 0) {
        worthCache.clear();
        populateWorthCache(docs);
        console.log(`[ItemHelper] 💰 Đã đồng bộ ${worthCache.size} giá vật phẩm (/worth) từ MongoDB.`);
      }
      return worthCache.size;
    } catch (err) {
      console.warn('[ItemHelper] Lỗi đồng bộ giá /worth từ MongoDB:', err.message);
      return worthCache.size;
    } finally {
      worthSyncPromise = null;
    }
  })();

  return worthSyncPromise;
}

/**
 * Khởi tạo bộ đồng bộ giá /worth (RAM + MongoDB + tự làm mới định kỳ 30 phút)
 */
async function initWorthCache(options = {}) {
  loadWorthFromLocalFile();

  if (options && options.skipMongo) {
    return worthCache.size;
  }

  if (isMongoAvailable()) {
    await syncWorthFromMongo();
  }

  if (!isWorthSyncInitialized) {
    isWorthSyncInitialized = true;
    mongoose.connection.on('connected', () => {
      syncWorthFromMongo().catch(() => {});
    });

    const interval = setInterval(() => {
      if (isMongoAvailable()) {
        syncWorthFromMongo().catch(() => {});
      }
    }, 30 * 60 * 1000);
    if (interval && interval.unref) interval.unref();
  }

  return worthCache.size;
}

/**
 * Đảm bảo bảng giá đã được đồng bộ ít nhất 1 lần nếu MongoDB sẵn sàng
 */
async function ensureWorthLoaded() {
  if (worthCache.size === 0) {
    loadWorthFromLocalFile();
  }
  if (worthCache.size === 0 && isMongoAvailable()) {
    await syncWorthFromMongo();
  }
  return worthCache.size;
}

/**
 * Tra cứu giá /worth của 1 vật phẩm từ RAM cache
 */
function getItemWorth(itemName) {
  if (!itemName) return null;
  const clean = String(itemName).toLowerCase().replace(/^minecraft:/i, '').trim();
  return worthCache.get(clean) || null;
}

/**
 * Định dạng chuỗi giá hiển thị trên Embed (VD: $30K, $1.5M hoặc dải giá $50 - $1K cho enchanted_book)
 */
function normalizeDollarStr(raw, fallbackNum = 0) {
  if (raw) {
    const cleaned = String(raw).replace(/\$\s+/g, '$').trim();
    if (cleaned) return cleaned.startsWith('$') ? cleaned : `$${cleaned}`;
  }
  if (Number.isFinite(fallbackNum) && fallbackNum > 0) {
    return `$${fallbackNum.toLocaleString('en-US')}`;
  }
  return '';
}

function formatWorthPrice(worth) {
  if (!worth) return 'Không bán được';
  if (worth.variantCount > 1 && Number.isFinite(worth.minPrice) && Number.isFinite(worth.maxPrice) && worth.minPrice !== worth.maxPrice) {
    const minStr = normalizeDollarStr(worth.minPriceRaw, worth.minPrice);
    const maxStr = normalizeDollarStr(worth.maxPriceRaw, worth.maxPrice);
    if (minStr && maxStr) return `${minStr} - ${maxStr}`;
  }
  const single = normalizeDollarStr(worth.sellPriceRaw, worth.sellPrice);
  return single || 'Không bán được';
}

// Emoji Minecraft Discord cho các trường thông tin thay thế emoji mặc định
const EMOJI_BOOK = getCustomEmoji('enchanted_book') || '<:enchanted_book:1553095604786429973>';
const EMOJI_NAME_TAG = getCustomEmoji('name_tag') || '<:name_tag:1553097564360937553>';
const EMOJI_CHEST = getCustomEmoji('chest') || '<:chest:1553094447237963796>';
const EMOJI_EMERALD = getCustomEmoji('emerald') || '<:emerald:1553090824496222248>';

/**
 * Lấy tên tiếng Việt của item từ mã namespaced (VD: diamond_sword -> Kiếm kim cương)
 */
function getVietnameseName(itemName, fallbackName = '') {
  if (!itemName) return fallbackName;
  const keyItem = `item.minecraft.${itemName}`;
  const keyBlock = `block.minecraft.${itemName}`;
  return viLang[keyItem] || viLang[keyBlock] || fallbackName || itemName;
}

/**
 * Lấy thông tin chi tiết đầy đủ của item
 * @param {string|number|object} itemInput
 */
function getItemDetail(itemInput) {
  let item = null;
  if (typeof itemInput === 'object' && itemInput && itemInput.name) {
    item = itemInput;
  } else if (typeof itemInput === 'number' || /^\d+$/.test(String(itemInput).trim())) {
    const numId = parseInt(itemInput, 10);
    item = mcData.items[numId] || mcData.blocks[numId];
  } else if (typeof itemInput === 'string') {
    const clean = itemInput.toLowerCase().replace(/^minecraft:/i, '').trim();
    item = mcData.itemsByName[clean] || mcData.blocksByName[clean];
  }

  if (!item) return null;

  const vietnameseName = getVietnameseName(item.name, item.displayName);
  const emoji = getCustomEmoji(item.name, '🔹');
  const worth = getItemWorth(item.name);

  return {
    id: item.id,
    name: item.name,
    displayName: item.displayName || item.name,
    stackSize: item.stackSize || 64,
    vietnameseName,
    emoji,
    worth
  };
}

/**
 * Tìm kiếm danh sách vật phẩm theo từ khóa tiếng Anh hoặc tiếng Việt
 * @param {string} query - Từ khóa cần tìm (yêu cầu >= 3 ký tự)
 * @param {number} limit - Số kết quả tối đa (mặc định 0 = không giới hạn, trả về tất cả kết quả)
 */
function searchItems(query, limit = 0) {
  if (!query || typeof query !== 'string') return [];
  const q = query.trim().toLowerCase();
  if (q.length < 3) return [];

  const qNoAccents = (q || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
  const qUnderscore = q.replace(/[\s-]+/g, '_');
  const items = mcData.itemsArray || [];
  const matches = [];
  const seenNames = new Set();

  for (const item of items) {
    if (seenNames.has(item.name)) continue;

    const name = item.name.toLowerCase();
    const displayName = (item.displayName || '').toLowerCase();
    const viName = getVietnameseName(item.name, '').toLowerCase();
    const viNameNoAccents = viName ? viName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd') : '';
    let score = -1;

    // 1. Khớp chính xác hoàn toàn
    if (name === qUnderscore || displayName === q || viName === q || viNameNoAccents === qNoAccents) {
      score = 0;
    }
    // 2. Bắt đầu bằng từ khóa
    else if (
      name.startsWith(qUnderscore) ||
      displayName.startsWith(q) ||
      viName.startsWith(q) ||
      (viNameNoAccents && viNameNoAccents.startsWith(qNoAccents))
    ) {
      score = 1;
    }
    // 3. Có từ đơn lẻ trong tên bắt đầu bằng từ khóa (VD: "Sword" bắt đầu bằng "swo")
    else if (
      displayName.split(/\s+/).some(w => w.startsWith(q)) ||
      (viName && viName.split(/\s+/).some(w => w.startsWith(q))) ||
      (viNameNoAccents && viNameNoAccents.split(/\s+/).some(w => w.startsWith(qNoAccents)))
    ) {
      score = 2;
    }
    // 4. Chứa từ khóa bên trong tên
    else if (
      name.includes(qUnderscore) ||
      displayName.includes(q) ||
      viName.includes(q) ||
      (viNameNoAccents && viNameNoAccents.includes(qNoAccents))
    ) {
      score = 3;
    }

    if (score !== -1) {
      seenNames.add(item.name);
      matches.push({
        item,
        score,
        length: name.length
      });
    }
  }

  // Sắp xếp ưu tiên: Điểm score nhỏ hơn -> Tên ngắn hơn
  matches.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return a.length - b.length;
  });

  const finalMatches = limit > 0 ? matches.slice(0, limit) : matches;
  return finalMatches.map(m => getItemDetail(m.item));
}

/**
 * Tạo Embed hiển thị chi tiết vật phẩm chuẩn theo mẫu yêu cầu
 * @param {object} itemDetail
 */
function formatItemEmbed(itemDetail) {
  const { displayName, vietnameseName, name, id, stackSize, emoji } = itemDetail;
  const worth = itemDetail.worth !== undefined ? itemDetail.worth : getItemWorth(name);
  const priceText = formatWorthPrice(worth);

  const lines = [
    `${emoji} **Tên tiếng Anh :** ${displayName}`,
    `${EMOJI_BOOK} **Tên tiếng Việt :** ${vietnameseName}`,
    `${EMOJI_NAME_TAG} **ID :** \`${name}\` | \`${id}\``,
    `${EMOJI_CHEST} **Stack Size :** ${stackSize}`,
    `${EMOJI_EMERALD} **Giá :** ${priceText}`
  ];

  return new EmbedBuilder()
    .setTitle(`${emoji} Thông Tin Vật Phẩm: ${displayName}`)
    .setDescription(lines.join('\n'))
    .setColor('#2b2d31')
    .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
    .setTimestamp();
}

/**
 * Trích xuất emoji thích hợp cho StringSelectMenuOptionBuilder
 * @param {string} emojiStr
 */
function resolveSelectMenuEmoji(emojiStr) {
  if (!emojiStr) return undefined;
  try {
    const parsed = parseEmoji(emojiStr);
    if (parsed && (parsed.id || parsed.name)) {
      return parsed;
    }
  } catch (_) {}
  return undefined;
}

module.exports = {
  mcData,
  searchItems,
  getItemDetail,
  getVietnameseName,
  formatItemEmbed,
  resolveSelectMenuEmoji,
  initWorthCache,
  syncWorthFromMongo,
  ensureWorthLoaded,
  getItemWorth,
  formatWorthPrice,
  EMOJI_BOOK,
  EMOJI_NAME_TAG,
  EMOJI_CHEST,
  EMOJI_EMERALD
};
