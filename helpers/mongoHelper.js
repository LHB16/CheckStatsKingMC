/**
 * mongoHelper.js - Quản lý Kết nối Tập trung và Models MongoDB (Worker, DiscordGuild)
 */

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const mongoose = require('mongoose');

// Ưu tiên DNS mặc định của container trước, thêm Google/Cloudflare DNS làm fallback
try {
  const existingServers = dns.getServers ? dns.getServers() : [];
  const mergedServers = Array.from(new Set([...existingServers, '8.8.8.8', '1.1.1.1'])).filter(Boolean);
  if (mergedServers.length > 0) {
    dns.setServers(mergedServers);
  }
} catch (e) {}

// Tắt bufferCommands mặc định để tránh treo 10000ms khi mất kết nối hoặc bị chặn cổng 27017
mongoose.set('bufferCommands', false);

let isConnected = false;
let connectingPromise = null;
let WorkerModel = null;
let DiscordGuildModel = null;
let DonationConfigModel = null;

// Khởi tạo Worker Schema
function setupWorkerModel() {
  if (WorkerModel) return WorkerModel;

  const WorkerSchema = new mongoose.Schema({
    name: { type: String, required: true },
    url: { type: String, required: true, unique: true },
    secret: { type: String, default: '' },
    isActive: { type: Boolean, default: true, index: true },
    processOnline: { type: Boolean, default: false },
    status: { 
      type: String, 
      enum: ['online', 'offline', 'busy', 'paused', 'error', 'unknown'], 
      default: 'unknown' 
    },
    latency: { type: Number, default: -1 },
    botUsername: { type: String, default: '' },
    lastHeartbeat: { type: Date, default: null },
    lastError: { type: String, default: '' }
  }, {
    timestamps: true
  });

  WorkerModel = mongoose.models.Worker || mongoose.model('Worker', WorkerSchema);
  return WorkerModel;
}

// Khởi tạo Discord Guild Schema
function setupDiscordGuildModel() {
  if (DiscordGuildModel) return DiscordGuildModel;

  const DiscordGuildSchema = new mongoose.Schema({
    guildId: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    iconUrl: { type: String, default: '' },
    memberCount: { type: Number, default: 0 },
    ownerId: { type: String, default: '' },
    joinedAt: { type: Date, default: null },
    isActive: { type: Boolean, default: true, index: true }
  }, {
    timestamps: true
  });

  DiscordGuildModel = mongoose.models.DiscordGuild || mongoose.model('DiscordGuild', DiscordGuildSchema);
  return DiscordGuildModel;
}

// Khởi tạo Donation Config Schema
function setupDonationConfigModel() {
  if (DonationConfigModel) return DonationConfigModel;

  const DonationConfigSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true, index: true },
    title: { type: String, default: 'Ủng hộ tôi' },
    description: { 
      type: String, 
      default: 'Cảm ơn bạn đã luôn tin tưởng và sử dụng Bot CheckStatsKingMC!\nMọi đóng góp dù lớn hay nhỏ đều là nguồn hỗ trợ quý báu.\n\n:emerald: **Money KingSMP:**\n└ IGN: `lhbinh001`\n\n:diamond: **VND:**\n└ Quét mã QR đính kèm bên dưới' 
    },
    accountName: { type: String, default: 'LUU HUU BINH' },
    bankName: { type: String, default: 'VietQR (Hỗ trợ tất cả ngân hàng & ví điện tử)' },
    imageBuffer: { type: Buffer, required: true },
    contentType: { type: String, default: 'image/jpeg' },
    fileName: { type: String, default: 'donate_qr.jpg' }
  }, {
    timestamps: true
  });

  DonationConfigModel = mongoose.models.DonationConfig || mongoose.model('DonationConfig', DonationConfigSchema);
  return DonationConfigModel;
}

let LeaderboardModel = null;
let RenderAccountModel = null;
let WispbyteAccountModel = null;
let BotHostingAccountModel = null;
let SystemConfigModel = null;
let ItemWorthModel = null;
let ProxyModel = null;
let CommandStatModel = null;
let UserCommandStatModel = null;
let DailyCommandStatModel = null;
let CommandLogModel = null;
let BannedUserModel = null;

// Khởi tạo Wispbyte Account Schema (Lưu trữ nhiều tài khoản Wispbyte để tự động gia hạn 14 ngày / 24h)
function setupWispbyteAccountModel() {
  if (WispbyteAccountModel) return WispbyteAccountModel;

  const WispbyteAccountSchema = new mongoose.Schema({
    accountId: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    cookie: { type: String, required: true },
    panelUrl: { type: String, default: 'https://wispbyte.com/client' },
    serverId: { type: String, default: '' },
    userAgent: { type: String, default: '' },
    isActive: { type: Boolean, default: true, index: true },
    lastPingAt: { type: Date, default: null },
    lastStatus: {
      type: String,
      enum: ['ok', 'expired', 'error', 'unknown'],
      default: 'unknown'
    },
    lastMessage: { type: String, default: '' },
    renewCount: { type: Number, default: 0 }
  }, {
    timestamps: true
  });

  WispbyteAccountModel = mongoose.models.WispbyteAccount || mongoose.model('WispbyteAccount', WispbyteAccountSchema);
  return WispbyteAccountModel;
}

// Khởi tạo Render Account Schema (Lưu trữ cấu hình xoay Render trên MongoDB)
function setupRenderAccountModel() {
  if (RenderAccountModel) return RenderAccountModel;

  const RenderAccountSchema = new mongoose.Schema({
    accountId: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    apiKey: { type: String, required: true },
    ownerId: { type: String, default: '' },
    repo: { type: String, default: '' },
    branch: { type: String, default: 'main' },
    allowedRegions: { 
      type: [String], 
      default: ['singapore', 'oregon', 'ohio', 'frankfurt', 'virginia'] 
    },
    currentRegion: { type: String, default: '' },
    activeServiceId: { type: String, default: '' },
    activeServiceUrl: { type: String, default: '' },
    maxServices: { type: Number, default: 1 },
    isActive: { type: Boolean, default: true, index: true },
    lastRotatedAt: { type: Date, default: null },
    rotationCount: { type: Number, default: 0 }
  }, {
    timestamps: true
  });

  RenderAccountModel = mongoose.models.RenderAccount || mongoose.model('RenderAccount', RenderAccountSchema);
  return RenderAccountModel;
}

// Khởi tạo BotHosting Account Schema (Lưu trữ tài khoản Bot-Hosting.net để quản lý Worker & nhắc gia hạn 4 ngày)
function setupBotHostingAccountModel() {
  if (BotHostingAccountModel) return BotHostingAccountModel;

  const DeploymentSubSchema = new mongoose.Schema({
    deploymentId: { type: String, default: '' },
    name: { type: String, default: '' },
    status: { type: String, default: 'active' },
    createdAt: { type: Date, default: Date.now },
    lastRenewedAt: { type: Date, default: Date.now },
    nextRenewDue: { type: Date, default: null }
  }, { _id: false });

  const BotHostingAccountSchema = new mongoose.Schema({
    accountId: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    apiKey: { type: String, required: true },
    deployments: { type: [DeploymentSubSchema], default: [] },
    isActive: { type: Boolean, default: true, index: true },
    lastRemindedAt: { type: Date, default: null },
    panelUrl: { type: String, default: 'https://bot-hosting.net/panel' }
  }, {
    timestamps: true
  });

  BotHostingAccountModel = mongoose.models.BotHostingAccount || mongoose.model('BotHostingAccount', BotHostingAccountSchema);
  return BotHostingAccountModel;
}

// Khởi tạo System Config Schema (Cấu hình động cho Bot, GAS Webhook, Rotation)
function setupSystemConfigModel() {
  if (SystemConfigModel) return SystemConfigModel;

  const SystemConfigSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true, index: true },
    value: { type: mongoose.Schema.Types.Mixed, required: true },
    description: { type: String, default: '' }
  }, {
    timestamps: true
  });

  SystemConfigModel = mongoose.models.SystemConfig || mongoose.model('SystemConfig', SystemConfigSchema);
  return SystemConfigModel;
}

// Khởi tạo Leaderboard Cache Schema
function setupLeaderboardModel() {
  if (LeaderboardModel) return LeaderboardModel;

  const LeaderboardSchema = new mongoose.Schema({
    categoryKey: { type: String, required: true, unique: true, index: true },
    title: { type: String, default: '' },
    players: [{
      rank: { type: Number, required: true },
      username: { type: String, required: true },
      value: { type: String, default: '0' },
      skinUrl: { type: String, default: null }
    }],
    scrapedAt: { type: Date, default: Date.now }
  }, {
    timestamps: true
  });

  LeaderboardModel = mongoose.models.Leaderboard || mongoose.model('Leaderboard', LeaderboardSchema);
  return LeaderboardModel;
}

// Khởi tạo ItemWorth Schema (Lưu trữ bảng giá bán /worth từ cụm KingSMP)
function setupItemWorthModel() {
  if (ItemWorthModel) return ItemWorthModel;

  const ItemWorthSchema = new mongoose.Schema({
    itemKey: { type: String, required: true, unique: true, index: true },
    itemId: { type: String, required: true, index: true },
    displayName: { type: String, default: '' },
    vietnameseName: { type: String, default: '' },
    sellPrice: { type: Number, default: 0, index: true },
    sellPriceRaw: { type: String, default: '' },
    multiplier: { type: Number, default: 1 },
    multiplierRaw: { type: String, default: '' },
    category: { type: String, default: '', index: true },
    stackSize: { type: Number, default: 64 },
    page: { type: Number, default: 1 },
    slot: { type: Number, default: 0 },
    rawLore: { type: [String], default: [] },
    scrapedAt: { type: Date, default: Date.now }
  }, {
    timestamps: true
  });

  ItemWorthModel = mongoose.models.ItemWorth || mongoose.model('ItemWorth', ItemWorthSchema);
  return ItemWorthModel;
}

function getItemWorthModel() {
  return setupItemWorthModel();
}

// Khởi tạo Proxy Schema (Lưu trữ kho Proxy dùng chung & tự động phân phối cho Workers)
function setupProxyModel() {
  if (ProxyModel) return ProxyModel;

  const ProxySchema = new mongoose.Schema({
    proxyKey: { type: String, required: true, unique: true, index: true },
    label: { type: String, default: '' },
    protocol: {
      type: String,
      enum: ['socks5', 'socks4', 'http'],
      default: 'socks5'
    },
    host: { type: String, required: true },
    port: { type: Number, required: true },
    username: { type: String, default: '' },
    password: { type: String, default: '' },
    isActive: { type: Boolean, default: true, index: true },
    status: {
      type: String,
      enum: ['online', 'dead', 'limited', 'unknown'],
      default: 'unknown'
    },
    latency: { type: Number, default: -1 },
    failCount: { type: Number, default: 0 },
    cooldownUntil: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    lastError: { type: String, default: '' }
  }, {
    timestamps: true
  });

  ProxyModel = mongoose.models.Proxy || mongoose.model('Proxy', ProxySchema);
  return ProxyModel;
}

function getProxyModel() {
  return setupProxyModel();
}

// Khởi tạo CommandStat Schema (Tổng hợp số lượt dùng theo từng lệnh)
function setupCommandStatModel() {
  if (CommandStatModel) return CommandStatModel;

  const CommandStatSchema = new mongoose.Schema({
    command: { type: String, required: true, unique: true, index: true },
    totalUses: { type: Number, default: 0, index: -1 },
    slashUses: { type: Number, default: 0 },
    prefixUses: { type: Number, default: 0 },
    dmUses: { type: Number, default: 0 },
    successUses: { type: Number, default: 0 },
    errorUses: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null }
  }, {
    timestamps: true
  });

  CommandStatModel = mongoose.models.CommandStat || mongoose.model('CommandStat', CommandStatSchema);
  return CommandStatModel;
}

function getCommandStatModel() {
  return setupCommandStatModel();
}

// Khởi tạo UserCommandStat Schema (Thống kê tổng hợp & xếp hạng theo người dùng)
function setupUserCommandStatModel() {
  if (UserCommandStatModel) return UserCommandStatModel;

  const UserCommandStatSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true, index: true },
    username: { type: String, default: '', index: true },
    displayName: { type: String, default: '' },
    avatarUrl: { type: String, default: '' },
    totalUses: { type: Number, default: 0, index: -1 },
    slashUses: { type: Number, default: 0 },
    prefixUses: { type: Number, default: 0 },
    dmUses: { type: Number, default: 0 },
    aiUses: { type: Number, default: 0 },
    successUses: { type: Number, default: 0 },
    errorUses: { type: Number, default: 0 },
    commandCounts: { type: mongoose.Schema.Types.Mixed, default: {} },
    lastCommand: { type: String, default: '' },
    lastSource: { type: String, default: '' },
    lastGuildId: { type: String, default: '' },
    lastGuildName: { type: String, default: '' },
    firstUsedAt: { type: Date, default: Date.now },
    lastUsedAt: { type: Date, default: null, index: -1 }
  }, {
    timestamps: true
  });

  UserCommandStatModel = mongoose.models.UserCommandStat || mongoose.model('UserCommandStat', UserCommandStatSchema);
  return UserCommandStatModel;
}

function getUserCommandStatModel() {
  return setupUserCommandStatModel();
}

// Khởi tạo DailyCommandStat Schema (Thống kê chi tiết theo ngày để lọc Today / 7d / 30d & vẽ biểu đồ)
function setupDailyCommandStatModel() {
  if (DailyCommandStatModel) return DailyCommandStatModel;

  const DailyCommandStatSchema = new mongoose.Schema({
    dateKey: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    username: { type: String, default: '' },
    displayName: { type: String, default: '' },
    avatarUrl: { type: String, default: '' },
    command: { type: String, required: true, index: true },
    source: {
      type: String,
      enum: ['slash', 'prefix', 'dm'],
      default: 'slash'
    },
    count: { type: Number, default: 0 },
    successCount: { type: Number, default: 0 },
    errorCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null }
  }, {
    timestamps: true
  });

  DailyCommandStatSchema.index(
    { dateKey: 1, userId: 1, command: 1, source: 1 },
    { unique: true }
  );
  DailyCommandStatSchema.index({ dateKey: 1, command: 1 });
  DailyCommandStatSchema.index({ dateKey: 1, userId: 1 });

  DailyCommandStatModel = mongoose.models.DailyCommandStat || mongoose.model('DailyCommandStat', DailyCommandStatSchema);
  return DailyCommandStatModel;
}

function getDailyCommandStatModel() {
  return setupDailyCommandStatModel();
}

// Khởi tạo CommandLog Schema (Lưu chi tiết từng lượt gọi lệnh để hiển thị Log lệnh trên Web)
function setupCommandLogModel() {
  if (CommandLogModel) return CommandLogModel;

  const CommandLogSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    username: { type: String, default: '', index: true },
    displayName: { type: String, default: '' },
    avatarUrl: { type: String, default: '' },
    command: { type: String, required: true, index: true },
    rawCommand: { type: String, default: '' },
    source: {
      type: String,
      enum: ['slash', 'prefix', 'dm'],
      default: 'slash',
      index: true
    },
    guildId: { type: String, default: '' },
    guildName: { type: String, default: '' },
    success: { type: Boolean, default: true, index: true },
    errorMessage: { type: String, default: '' },
    dateKey: { type: String, required: true, index: true },
    timestamp: { type: Date, default: Date.now }
  }, {
    timestamps: false
  });

  CommandLogSchema.index({ timestamp: -1 });
  CommandLogSchema.index({ timestamp: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
  CommandLogSchema.index({ userId: 1, timestamp: -1 });
  CommandLogSchema.index({ command: 1, timestamp: -1 });

  CommandLogModel = mongoose.models.CommandLog || mongoose.model('CommandLog', CommandLogSchema);
  return CommandLogModel;
}

function getCommandLogModel() {
  return setupCommandLogModel();
}

// Khởi tạo BannedUser Schema (Danh sách người dùng Discord bị cấm sử dụng bot vĩnh viễn)
function setupBannedUserModel() {
  if (BannedUserModel) return BannedUserModel;

  const BannedUserSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true, index: true },
    username: { type: String, default: '' },
    displayName: { type: String, default: '' },
    reason: { type: String, default: '' },
    bannedBy: { type: String, default: '' },
    bannedAt: { type: Date, default: Date.now }
  }, {
    timestamps: true
  });

  BannedUserModel = mongoose.models.BannedUser || mongoose.model('BannedUser', BannedUserSchema);
  return BannedUserModel;
}

function getBannedUserModel() {
  return setupBannedUserModel();
}

function getLeaderboardModel() {
  return setupLeaderboardModel();
}

function getRenderAccountModel() {
  return setupRenderAccountModel();
}

function getWispbyteAccountModel() {
  return setupWispbyteAccountModel();
}

function getBotHostingAccountModel() {
  return setupBotHostingAccountModel();
}

function getSystemConfigModel() {
  return setupSystemConfigModel();
}

// Kết nối MongoDB tập trung (Chống race-condition khi nhiều module cùng gọi)
async function connectMongo() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri || !mongoUri.startsWith('mongodb')) {
    console.log('[MongoHelper] Chưa cấu hình MONGODB_URI.');
    return false;
  }

  if (mongoose.connection && mongoose.connection.readyState === 1) {
    isConnected = true;
    setupWorkerModel();
    setupDiscordGuildModel();
    setupDonationConfigModel();
    setupLeaderboardModel();
    setupRenderAccountModel();
    setupWispbyteAccountModel();
    setupBotHostingAccountModel();
    setupSystemConfigModel();
    setupItemWorthModel();
    setupProxyModel();
    setupCommandStatModel();
    setupUserCommandStatModel();
    setupDailyCommandStatModel();
    setupCommandLogModel();
    return true;
  }

  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = (async () => {
    try {
      console.log('[MongoHelper] Đang kết nối tới MongoDB Atlas...');
      if (mongoose.connection.readyState === 0) {
        await mongoose.connect(mongoUri, {
          serverSelectionTimeoutMS: 6000,
          bufferCommands: false
        });
      }
      isConnected = mongoose.connection.readyState === 1;
      if (isConnected) {
        setupWorkerModel();
        setupDiscordGuildModel();
        setupDonationConfigModel();
        setupLeaderboardModel();
        setupRenderAccountModel();
        setupWispbyteAccountModel();
        setupBotHostingAccountModel();
        setupSystemConfigModel();
        setupItemWorthModel();
        setupProxyModel();
        setupCommandStatModel();
        setupUserCommandStatModel();
        setupDailyCommandStatModel();
        setupCommandLogModel();
        console.log('✅ [MongoHelper] Kết nối MongoDB Atlas THÀNH CÔNG!');
      }
      return isConnected;
    } catch (err) {
      console.warn(`[MongoHelper] ⚠️ Không thể kết nối MongoDB Atlas: ${err.message}`);
      isConnected = false;
      return false;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
}

function isMongoAvailable() {
  return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
}

function getWorkerModel() {
  return setupWorkerModel();
}

function getDiscordGuildModel() {
  return setupDiscordGuildModel();
}

function getDonationConfigModel() {
  return setupDonationConfigModel();
}

/**
 * Nạp (Seed) hoặc cập nhật ảnh Donate vào MongoDB
 */
async function seedDonationImage(filePath, customData = {}) {
  const connected = await connectMongo();
  if (!connected) {
    throw new Error('Không thể kết nối MongoDB để seed dữ liệu ảnh donate.');
  }

  const Model = setupDonationConfigModel();
  if (!fs.existsSync(filePath)) {
    throw new Error(`File ảnh không tồn tại tại đường dẫn: ${filePath}`);
  }

  const imageBuffer = fs.readFileSync(filePath);
  const key = customData.key || 'donate_qr';

  const doc = await Model.findOneAndUpdate(
    { key },
    {
      key,
      title: customData.title || 'Ủng hộ tôi',
      description: customData.description || 'Cảm ơn bạn đã luôn tin tưởng và sử dụng Bot CheckStatsKingMC!\nMọi đóng góp dù lớn hay nhỏ đều là nguồn hỗ trợ quý báu.\n\n:emerald: **Money KingSMP:**\n└ IGN: `lhbinh001`\n\n:diamond: **VND:**\n└ Quét mã QR đính kèm bên dưới',
      accountName: customData.accountName || 'LUU HUU BINH',
      bankName: customData.bankName || 'VietQR (Mọi ứng dụng ngân hàng & ví điện tử)',
      imageBuffer,
      contentType: customData.contentType || 'image/jpeg',
      fileName: customData.fileName || 'donate_qr.jpg'
    },
    { upsert: true, returnDocument: 'after' }
  );

  console.log(`✅ [MongoHelper] Đã lưu/cập nhật ảnh donate vào MongoDB Atlas (Key: ${key}, Size: ${imageBuffer.length} bytes).`);
  return doc;
}

/**
 * Lấy dữ liệu ảnh và cấu hình Donate trực tiếp từ MongoDB
 */
async function getDonationConfig(key = 'donate_qr') {
  const connected = await connectMongo();
  if (!connected) return null;

  const Model = setupDonationConfigModel();
  let doc = await Model.findOne({ key }).lean();

  // Tự động seed nếu MongoDB chưa có dữ liệu nhưng có file ảnh dự phòng trong public/images
  if (!doc) {
    const defaultImagePath = path.join(__dirname, '../public/images/donate_qr.jpg');
    if (fs.existsSync(defaultImagePath)) {
      console.log(`[MongoHelper] Chưa có record [${key}] trong MongoDB, đang tự động nạp từ file cục bộ...`);
      doc = await seedDonationImage(defaultImagePath, { key });
    }
  }

  // Đảm bảo dữ liệu nhị phân BSON Binary của MongoDB được chuyển đổi chuẩn thành Buffer của Node.js
  if (doc && doc.imageBuffer) {
    if (!Buffer.isBuffer(doc.imageBuffer)) {
      if (doc.imageBuffer.buffer) {
        doc.imageBuffer = Buffer.from(doc.imageBuffer.buffer);
      } else {
        doc.imageBuffer = Buffer.from(doc.imageBuffer);
      }
    }
  }

  return doc;
}

/**
 * Lấy cấu hình hệ thống từ MongoDB theo key (có giá trị mặc định)
 */
async function getSystemConfig(key, defaultValue = null) {
  try {
    if (!isMongoAvailable()) return defaultValue;
    const Model = setupSystemConfigModel();
    const doc = await Model.findOne({ key }).lean();
    return doc ? doc.value : defaultValue;
  } catch (err) {
    console.warn(`[MongoHelper] Lỗi lấy SystemConfig [${key}]:`, err.message);
    return defaultValue;
  }
}

/**
 * Lưu/Cập nhật cấu hình hệ thống vào MongoDB
 */
async function setSystemConfig(key, value, description = '') {
  try {
    if (!isMongoAvailable()) return false;
    const Model = setupSystemConfigModel();
    await Model.findOneAndUpdate(
      { key },
      { key, value, description },
      { upsert: true, returnDocument: 'after' }
    );
    return true;
  } catch (err) {
    console.error(`[MongoHelper] Lỗi lưu SystemConfig [${key}]:`, err.message);
    return false;
  }
}

/**
 * Lấy danh sách toàn bộ Render Account từ MongoDB
 */
async function getAllRenderAccounts() {
  try {
    if (!isMongoAvailable()) return [];
    const Model = setupRenderAccountModel();
    return await Model.find().sort({ createdAt: 1 }).lean();
  } catch (err) {
    console.warn('[MongoHelper] Lỗi lấy danh sách RenderAccount:', err.message);
    return [];
  }
}

/**
 * Lưu hoặc cập nhật Render Account vào MongoDB
 */
async function saveRenderAccount(accountData) {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupRenderAccountModel();
    const accountId = accountData.accountId || accountData.id;
    if (!accountId) throw new Error('Thiếu accountId khi lưu RenderAccount');

    const updatePayload = { ...accountData, accountId };
    delete updatePayload.id;

    const doc = await Model.findOneAndUpdate(
      { accountId },
      updatePayload,
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    return doc;
  } catch (err) {
    console.error('[MongoHelper] Lỗi lưu RenderAccount:', err.message);
    throw err;
  }
}

/**
 * Xóa Render Account khỏi MongoDB
 */
async function deleteRenderAccount(accountId) {
  try {
    if (!isMongoAvailable()) return false;
    const Model = setupRenderAccountModel();
    const res = await Model.findOneAndDelete({ accountId });
    return !!res;
  } catch (err) {
    console.error('[MongoHelper] Lỗi xóa RenderAccount:', err.message);
    return false;
  }
}

/**
 * Lấy danh sách toàn bộ Wispbyte Account từ MongoDB
 */
async function getAllWispbyteAccounts() {
  try {
    if (!isMongoAvailable()) return [];
    const Model = setupWispbyteAccountModel();
    return await Model.find().sort({ createdAt: 1 }).lean();
  } catch (err) {
    console.warn('[MongoHelper] Lỗi lấy danh sách WispbyteAccount:', err.message);
    return [];
  }
}

/**
 * Lưu hoặc cập nhật Wispbyte Account vào MongoDB
 */
async function saveWispbyteAccount(accountData) {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupWispbyteAccountModel();
    const accountId = accountData.accountId || accountData.id;
    if (!accountId) throw new Error('Thiếu accountId khi lưu WispbyteAccount');

    const updatePayload = { ...accountData, accountId };
    delete updatePayload.id;

    const doc = await Model.findOneAndUpdate(
      { accountId },
      updatePayload,
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    return doc;
  } catch (err) {
    console.error('[MongoHelper] Lỗi lưu WispbyteAccount:', err.message);
    throw err;
  }
}

/**
 * Xóa Wispbyte Account khỏi MongoDB
 */
async function deleteWispbyteAccount(accountId) {
  try {
    if (!isMongoAvailable()) return false;
    const Model = setupWispbyteAccountModel();
    const res = await Model.findOneAndDelete({ accountId });
    return !!res;
  } catch (err) {
    console.error('[MongoHelper] Lỗi xóa WispbyteAccount:', err.message);
    return false;
  }
}

/**
 * Lấy danh sách toàn bộ BotHosting Account từ MongoDB
 */
async function getAllBotHostingAccounts() {
  try {
    if (!isMongoAvailable()) return [];
    const Model = setupBotHostingAccountModel();
    return await Model.find().sort({ createdAt: 1 }).lean();
  } catch (err) {
    console.warn('[MongoHelper] Lỗi lấy danh sách BotHostingAccount:', err.message);
    return [];
  }
}

/**
 * Lưu hoặc cập nhật BotHosting Account vào MongoDB
 */
async function saveBotHostingAccount(accountData) {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupBotHostingAccountModel();
    const accountId = accountData.accountId || accountData.id;
    if (!accountId) throw new Error('Thiếu accountId khi lưu BotHostingAccount');

    const updatePayload = { ...accountData, accountId };
    delete updatePayload.id;

    const doc = await Model.findOneAndUpdate(
      { accountId },
      updatePayload,
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    return doc;
  } catch (err) {
    console.error('[MongoHelper] Lỗi lưu BotHostingAccount:', err.message);
    throw err;
  }
}

/**
 * Xóa BotHosting Account khỏi MongoDB
 */
async function deleteBotHostingAccount(accountId) {
  try {
    if (!isMongoAvailable()) return false;
    const Model = setupBotHostingAccountModel();
    const res = await Model.findOneAndDelete({ accountId });
    return !!res;
  } catch (err) {
    console.error('[MongoHelper] Lỗi xóa BotHostingAccount:', err.message);
    return false;
  }
}

/**
 * Lấy toàn bộ danh sách giá vật phẩm (/worth) từ MongoDB
 */
async function getAllItemWorths() {
  try {
    if (!isMongoAvailable()) return [];
    const Model = setupItemWorthModel();
    return await Model.find({}).sort({ page: 1, slot: 1 }).lean();
  } catch (err) {
    console.warn('[MongoHelper] Lỗi lấy danh sách ItemWorth:', err.message);
    return [];
  }
}

/**
 * Tra cứu giá bán (/worth) theo Minecraft Item ID
 */
async function getItemWorthById(itemId) {
  try {
    if (!itemId || !isMongoAvailable()) return null;
    const cleanId = String(itemId).toLowerCase().replace(/^minecraft:/i, '').trim();
    if (!cleanId) return null;
    const Model = setupItemWorthModel();
    return await Model.findOne({ $or: [{ itemKey: cleanId }, { itemId: cleanId }] }).lean();
  } catch (err) {
    console.warn(`[MongoHelper] Lỗi lấy ItemWorth [${itemId}]:`, err.message);
    return null;
  }
}

/**
 * Ghi hàng loạt (upsert) danh sách giá vật phẩm (/worth) vào MongoDB
 */
async function bulkUpsertItemWorths(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
  }
  const connected = await connectMongo();
  if (!connected) {
    throw new Error('Không thể kết nối MongoDB để lưu bảng giá /worth.');
  }

  const Model = setupItemWorthModel();
  const scrapedAt = new Date();
  const operations = items.map(item => ({
    updateOne: {
      filter: { itemKey: item.itemKey },
      update: {
        $set: {
          itemKey: item.itemKey,
          itemId: item.itemId,
          displayName: item.displayName || item.itemId,
          vietnameseName: item.vietnameseName || '',
          sellPrice: Number.isFinite(item.sellPrice) ? item.sellPrice : 0,
          sellPriceRaw: item.sellPriceRaw || '',
          multiplier: Number.isFinite(item.multiplier) ? item.multiplier : 1,
          multiplierRaw: item.multiplierRaw || '',
          category: item.category || '',
          stackSize: item.stackSize || 64,
          page: item.page || 1,
          slot: item.slot ?? 0,
          rawLore: Array.isArray(item.rawLore) ? item.rawLore : [],
          scrapedAt: item.scrapedAt ? new Date(item.scrapedAt) : scrapedAt
        }
      },
      upsert: true
    }
  }));

  const res = await Model.bulkWrite(operations, { ordered: false });
  return {
    matchedCount: res.matchedCount || 0,
    modifiedCount: res.modifiedCount || 0,
    upsertedCount: res.upsertedCount || 0
  };
}

/**
 * Lấy toàn bộ danh sách Proxy từ MongoDB
 */
async function getAllProxies() {
  try {
    if (!isMongoAvailable()) return [];
    const Model = setupProxyModel();
    return await Model.find().sort({ createdAt: 1 }).lean();
  } catch (err) {
    console.warn('[MongoHelper] Lỗi lấy danh sách Proxy:', err.message);
    return [];
  }
}

/**
 * Thêm hoặc cập nhật Proxy theo proxyKey
 */
async function upsertProxy(proxyData) {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupProxyModel();
    const proxyKey = String(proxyData.proxyKey || '').trim().toLowerCase();
    if (!proxyKey) throw new Error('Thiếu proxyKey khi lưu Proxy');

    const updatePayload = {
      proxyKey,
      label: proxyData.label !== undefined ? String(proxyData.label).trim() : '',
      protocol: proxyData.protocol || 'socks5',
      host: String(proxyData.host || '').trim(),
      port: parseInt(proxyData.port, 10),
      username: proxyData.username !== undefined ? String(proxyData.username) : '',
      password: proxyData.password !== undefined ? String(proxyData.password) : '',
      ...(proxyData.isActive !== undefined ? { isActive: Boolean(proxyData.isActive) } : {}),
      ...(proxyData.status !== undefined ? { status: proxyData.status } : {}),
      ...(proxyData.latency !== undefined ? { latency: proxyData.latency } : {}),
      ...(proxyData.failCount !== undefined ? { failCount: proxyData.failCount } : {}),
      ...(proxyData.cooldownUntil !== undefined ? { cooldownUntil: proxyData.cooldownUntil } : {}),
      ...(proxyData.lastCheckedAt !== undefined ? { lastCheckedAt: proxyData.lastCheckedAt } : {}),
      ...(proxyData.lastUsedAt !== undefined ? { lastUsedAt: proxyData.lastUsedAt } : {}),
      ...(proxyData.lastError !== undefined ? { lastError: proxyData.lastError } : {})
    };

    return await Model.findOneAndUpdate(
      { proxyKey },
      { $set: updatePayload },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
  } catch (err) {
    console.error('[MongoHelper] Lỗi lưu Proxy:', err.message);
    throw err;
  }
}

/**
 * Cập nhật Proxy theo _id
 */
async function updateProxyById(id, updates) {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupProxyModel();
    return await Model.findByIdAndUpdate(id, { $set: updates }, { returnDocument: 'after' }).lean();
  } catch (err) {
    console.warn(`[MongoHelper] Lỗi cập nhật Proxy [${id}]:`, err.message);
    return null;
  }
}

/**
 * Xóa Proxy khỏi MongoDB theo _id hoặc proxyKey
 */
async function deleteProxyById(idOrKey) {
  try {
    if (!isMongoAvailable()) return false;
    const Model = setupProxyModel();
    const keyStr = String(idOrKey || '').trim();
    let res = null;
    if (mongoose.Types.ObjectId.isValid(keyStr)) {
      res = await Model.findByIdAndDelete(keyStr);
    }
    if (!res) {
      res = await Model.findOneAndDelete({ proxyKey: keyStr.toLowerCase() });
    }
    return !!res;
  } catch (err) {
    console.error('[MongoHelper] Lỗi xóa Proxy:', err.message);
    return false;
  }
}

/**
 * Lấy toàn bộ danh sách người dùng bị cấm sử dụng bot từ MongoDB
 */
async function getAllBannedUsers() {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupBannedUserModel();
    return await Model.find().sort({ bannedAt: -1 }).lean();
  } catch (err) {
    console.warn('[MongoHelper] Lỗi lấy danh sách BannedUser:', err.message);
    return null;
  }
}

/**
 * Thêm hoặc cập nhật bản ghi người dùng bị ban vào MongoDB
 */
async function upsertBannedUser(banData) {
  try {
    if (!isMongoAvailable()) return null;
    const Model = setupBannedUserModel();
    const userId = String(banData?.userId || '').trim();
    if (!userId) throw new Error('Thiếu userId khi lưu BannedUser');

    const updatePayload = {
      userId,
      username: banData.username !== undefined ? String(banData.username).trim() : '',
      displayName: banData.displayName !== undefined ? String(banData.displayName).trim() : '',
      reason: banData.reason !== undefined ? String(banData.reason).trim() : '',
      bannedBy: banData.bannedBy !== undefined ? String(banData.bannedBy).trim() : '',
      bannedAt: banData.bannedAt ? new Date(banData.bannedAt) : new Date()
    };

    return await Model.findOneAndUpdate(
      { userId },
      { $set: updatePayload },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
  } catch (err) {
    console.error('[MongoHelper] Lỗi lưu BannedUser:', err.message);
    throw err;
  }
}

/**
 * Xóa người dùng khỏi danh sách ban trên MongoDB
 */
async function deleteBannedUser(userId) {
  try {
    if (!isMongoAvailable()) return false;
    const Model = setupBannedUserModel();
    const cleanId = String(userId || '').trim();
    if (!cleanId) return false;
    const res = await Model.findOneAndDelete({ userId: cleanId });
    return !!res;
  } catch (err) {
    console.error('[MongoHelper] Lỗi xóa BannedUser:', err.message);
    return false;
  }
}

module.exports = {
  connectMongo,
  isMongoAvailable,
  getWorkerModel,
  getDiscordGuildModel,
  getDonationConfigModel,
  getLeaderboardModel,
  getItemWorthModel,
  getProxyModel,
  getCommandStatModel,
  getUserCommandStatModel,
  getDailyCommandStatModel,
  getCommandLogModel,
  getBannedUserModel,
  getRenderAccountModel,
  getWispbyteAccountModel,
  getBotHostingAccountModel,
  getSystemConfigModel,
  setupWorkerModel,
  setupDiscordGuildModel,
  setupDonationConfigModel,
  setupLeaderboardModel,
  setupItemWorthModel,
  setupProxyModel,
  setupCommandStatModel,
  setupUserCommandStatModel,
  setupDailyCommandStatModel,
  setupCommandLogModel,
  setupBannedUserModel,
  setupRenderAccountModel,
  setupWispbyteAccountModel,
  setupBotHostingAccountModel,
  setupSystemConfigModel,
  seedDonationImage,
  getDonationConfig,
  getSystemConfig,
  setSystemConfig,
  getAllItemWorths,
  getItemWorthById,
  bulkUpsertItemWorths,
  getAllProxies,
  upsertProxy,
  updateProxyById,
  deleteProxyById,
  getAllBannedUsers,
  upsertBannedUser,
  deleteBannedUser,
  getAllRenderAccounts,
  saveRenderAccount,
  deleteRenderAccount,
  getAllWispbyteAccounts,
  saveWispbyteAccount,
  deleteWispbyteAccount,
  getAllBotHostingAccounts,
  saveBotHostingAccount,
  deleteBotHostingAccount
};
