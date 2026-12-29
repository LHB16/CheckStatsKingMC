/**
 * helpers/banHelper.js - Quản lý danh sách người dùng Discord bị cấm sử dụng bot vĩnh viễn
 * - Cache in-memory Map để kiểm tra đồng bộ O(1) ở mọi event/collector
 * - Lưu trữ bền vững trên MongoDB Atlas (collection: bannedusers) và fallback cục bộ qua data/banned_users.json
 * - Bảo vệ tuyệt đối: không bao giờ cho phép ban ADMIN_ID
 */

const fs = require('fs');
const path = require('path');
const {
  isMongoAvailable,
  getAllBannedUsers,
  upsertBannedUser,
  deleteBannedUser
} = require('./mongoHelper');

const BANNED_FILE_PATH = path.join(__dirname, '../data/banned_users.json');
const DEFAULT_SYNC_INTERVAL_MS = 60 * 1000;

/** @type {Map<string, { userId: string, username: string, displayName: string, reason: string, bannedBy: string, bannedAt: string }>} */
const bannedUsersMap = new Map();
let syncTimer = null;

function getAdminId() {
  return String(process.env.ADMIN_ID || '1056490968343396352').trim();
}

function normalizeUserId(input) {
  if (input === null || input === undefined) return '';
  const str = String(input).trim();
  if (!str) return '';
  const mentionMatch = str.match(/^<@!?(\d+)>$/);
  if (mentionMatch) return mentionMatch[1];
  return str;
}

function isValidUserId(input) {
  const id = normalizeUserId(input);
  return /^\d{15,22}$/.test(id);
}

function formatRecord(raw) {
  if (!raw || !raw.userId) return null;
  const userId = normalizeUserId(raw.userId);
  if (!userId) return null;
  const bannedAtDate = raw.bannedAt ? new Date(raw.bannedAt) : new Date();
  return {
    userId,
    username: String(raw.username || '').trim(),
    displayName: String(raw.displayName || '').trim(),
    reason: String(raw.reason || '').trim(),
    bannedBy: String(raw.bannedBy || '').trim(),
    bannedAt: Number.isNaN(bannedAtDate.getTime()) ? new Date().toISOString() : bannedAtDate.toISOString()
  };
}

function loadLocalBans() {
  try {
    if (!fs.existsSync(BANNED_FILE_PATH)) return;
    const raw = fs.readFileSync(BANNED_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.users) ? parsed.users : []);
    bannedUsersMap.clear();
    const adminId = getAdminId();
    for (const item of list) {
      const rec = formatRecord(item);
      if (!rec) continue;
      if (adminId && rec.userId === adminId) continue;
      bannedUsersMap.set(rec.userId, rec);
    }
  } catch (err) {
    console.warn('[BanHelper] Lỗi khi đọc file banned_users.json:', err.message);
  }
}

function saveLocalBans() {
  try {
    const dir = path.dirname(BANNED_FILE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const list = Array.from(bannedUsersMap.values()).sort(
      (a, b) => new Date(b.bannedAt).getTime() - new Date(a.bannedAt).getTime()
    );
    fs.writeFileSync(BANNED_FILE_PATH, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.warn('[BanHelper] Lỗi khi ghi file banned_users.json:', err.message);
  }
}

// Nạp ngay cache cục bộ khi module được require
loadLocalBans();

/**
 * Đồng bộ danh sách ban từ MongoDB về in-memory & file local fallback.
 * MongoDB được xem là nguồn dữ liệu chuẩn khi đang kết nối.
 */
async function syncFromMongo() {
  try {
    if (!isMongoAvailable()) return { synced: false, count: bannedUsersMap.size };
    const docs = await getAllBannedUsers();
    if (!Array.isArray(docs)) {
      return { synced: false, count: bannedUsersMap.size };
    }

    const adminId = getAdminId();
    bannedUsersMap.clear();
    for (const doc of docs) {
      const rec = formatRecord(doc);
      if (!rec) continue;
      if (adminId && rec.userId === adminId) continue;
      bannedUsersMap.set(rec.userId, rec);
    }
    saveLocalBans();
    return { synced: true, count: bannedUsersMap.size };
  } catch (err) {
    console.warn('[BanHelper] Lỗi đồng bộ danh sách ban từ MongoDB:', err.message);
    return { synced: false, count: bannedUsersMap.size };
  }
}

/**
 * Bắt đầu tự động làm mới cache từ MongoDB định kỳ (hữu ích khi chạy đa Master hoặc chỉnh DB trực tiếp)
 */
function startAutoSync(intervalMs = DEFAULT_SYNC_INTERVAL_MS) {
  if (syncTimer) return;
  const safeInterval = Math.max(15000, Number(intervalMs) || DEFAULT_SYNC_INTERVAL_MS);
  syncTimer = setInterval(() => {
    if (isMongoAvailable()) {
      syncFromMongo().catch(() => {});
    }
  }, safeInterval);
  if (typeof syncTimer.unref === 'function') {
    syncTimer.unref();
  }
}

function stopAutoSync() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

/**
 * Kiểm tra nhanh đồng bộ O(1) xem userId có đang bị cấm sử dụng bot hay không.
 * Luôn trả về false cho ADMIN_ID.
 */
function isUserBanned(userId) {
  const cleanId = normalizeUserId(userId);
  if (!cleanId) return false;
  const adminId = getAdminId();
  if (adminId && cleanId === adminId) return false;
  return bannedUsersMap.has(cleanId);
}

function getBanInfo(userId) {
  const cleanId = normalizeUserId(userId);
  if (!cleanId) return null;
  const adminId = getAdminId();
  if (adminId && cleanId === adminId) return null;
  return bannedUsersMap.get(cleanId) || null;
}

function listBannedUsers() {
  const adminId = getAdminId();
  return Array.from(bannedUsersMap.values())
    .filter(item => !adminId || item.userId !== adminId)
    .sort((a, b) => new Date(b.bannedAt).getTime() - new Date(a.bannedAt).getTime());
}

function getBannedCount() {
  return listBannedUsers().length;
}

/**
 * Cấm một người dùng sử dụng bot vĩnh viễn
 */
async function banUser({ userId, username = '', displayName = '', reason = '', bannedBy = '' } = {}) {
  const cleanId = normalizeUserId(userId);
  if (!isValidUserId(cleanId)) {
    throw new Error('User ID Discord không hợp lệ (cần từ 15–22 chữ số hoặc @mention).');
  }

  const adminId = getAdminId();
  if (adminId && cleanId === adminId) {
    throw new Error('Không thể ban tài khoản ADMIN_ID của chủ bot.');
  }

  const existing = bannedUsersMap.get(cleanId);
  const record = {
    userId: cleanId,
    username: String(username || existing?.username || '').trim(),
    displayName: String(displayName || existing?.displayName || '').trim(),
    reason: String(reason || existing?.reason || '').trim().slice(0, 500),
    bannedBy: String(bannedBy || adminId || existing?.bannedBy || '').trim(),
    bannedAt: new Date().toISOString()
  };

  let persistedToMongo = false;
  if (isMongoAvailable()) {
    await upsertBannedUser(record);
    persistedToMongo = true;
  }

  bannedUsersMap.set(cleanId, record);
  saveLocalBans();

  return {
    record,
    alreadyBanned: Boolean(existing),
    persistedToMongo
  };
}

/**
 * Gỡ cấm người dùng
 */
async function unbanUser(userId) {
  const cleanId = normalizeUserId(userId);
  if (!isValidUserId(cleanId)) {
    throw new Error('User ID Discord không hợp lệ (cần từ 15–22 chữ số hoặc @mention).');
  }

  const existed = bannedUsersMap.get(cleanId) || null;
  let removedFromMongo = false;
  if (isMongoAvailable()) {
    removedFromMongo = await deleteBannedUser(cleanId);
  }

  bannedUsersMap.delete(cleanId);
  saveLocalBans();

  return {
    userId: cleanId,
    removed: Boolean(existed || removedFromMongo),
    previousRecord: existed,
    persistedToMongo: isMongoAvailable()
  };
}

module.exports = {
  getAdminId,
  normalizeUserId,
  isValidUserId,
  syncFromMongo,
  startAutoSync,
  stopAutoSync,
  isUserBanned,
  getBanInfo,
  listBannedUsers,
  getBannedCount,
  banUser,
  unbanUser
};
