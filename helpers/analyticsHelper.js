/**
 * helpers/analyticsHelper.js - Thu thập, lưu trữ (MongoDB) và truy vấn thống kê sử dụng Bot
 * Phạm vi ghi nhận: Slash (/), tiền tố (?), DM, và hỏi AI. Không tính lệnh Admin (!).
 */

const {
  isMongoAvailable,
  connectMongo,
  getCommandStatModel,
  getUserCommandStatModel,
  getDailyCommandStatModel,
  getCommandLogModel
} = require('./mongoHelper');

const TIMEZONE = 'Asia/Ho_Chi_Minh';
const FLUSH_INTERVAL_MS = 1500;
const MAX_BUFFER_SIZE = 100;

const dateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const pendingEvents = [];
let flushTimer = null;
let flushingPromise = null;

/**
 * Chuyển đổi Date sang chuỗi YYYY-MM-DD theo múi giờ Việt Nam (UTC+7)
 */
function toDateKey(date = new Date()) {
  return dateKeyFormatter.format(date);
}

/**
 * Tạo danh sách dateKey cho N ngày gần nhất (tính đến hôm nay, theo thứ tự tăng dần)
 */
function buildRecentDateKeys(days) {
  const count = Math.max(1, Math.min(90, parseInt(days, 10) || 14));
  const now = new Date();
  const keys = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    keys.push(toDateKey(d));
  }
  return keys;
}

/**
 * Chuẩn hóa khoảng thời gian lọc
 */
function normalizeRange(range) {
  const raw = String(range || 'all').trim().toLowerCase();
  if (['today', '1d', 'homnay', 'day', 'ngay'].includes(raw)) return 'today';
  if (['7d', '7ngay', 'week', 'tuan'].includes(raw)) return '7d';
  if (['30d', '30ngay', 'month', 'thang'].includes(raw)) return '30d';
  return 'all';
}

/**
 * Lấy dateKey bắt đầu theo range (null nếu là 'all')
 */
function getStartDateKey(range) {
  const normalized = normalizeRange(range);
  if (normalized === 'all') return null;
  const daysBack = normalized === 'today' ? 0 : normalized === '7d' ? 6 : 29;
  const startDate = new Date(Date.now() - daysBack * 86400000);
  return toDateKey(startDate);
}

/**
 * Chuẩn hóa tên lệnh an toàn cho MongoDB key
 */
function normalizeCommandName(command) {
  const cleaned = String(command || '')
    .trim()
    .toLowerCase()
    .replace(/^[/?!]+/, '')
    .replace(/[^a-z0-9_-]/g, '_');
  return cleaned || 'unknown';
}

/**
 * Chuẩn hóa nguồn gọi lệnh ('slash' | 'prefix' | 'dm')
 */
function normalizeSource(source) {
  const raw = String(source || 'slash').trim().toLowerCase();
  if (raw === 'prefix' || raw === 'dm') return raw;
  return 'slash';
}

/**
 * Trích xuất thông tin người dùng Discord an toàn
 */
function extractUserInfo(user) {
  if (!user || !user.id) return null;
  let avatarUrl = '';
  try {
    if (typeof user.displayAvatarURL === 'function') {
      avatarUrl = user.displayAvatarURL({ extension: 'png', size: 64 }) || '';
    } else if (user.avatarURL) {
      avatarUrl = String(user.avatarURL);
    }
  } catch (e) {}

  return {
    userId: String(user.id),
    username: String(user.username || user.tag || `user_${user.id}`),
    displayName: String(user.globalName || user.displayName || user.username || `User ${user.id}`),
    avatarUrl
  };
}

/**
 * Tìm lệnh được dùng nhiều nhất trong object commandCounts
 */
function extractFavoriteCommand(commandCounts = {}) {
  let topCmd = '';
  let topCount = 0;
  for (const [cmd, cnt] of Object.entries(commandCounts || {})) {
    const num = Number(cnt) || 0;
    if (num > topCount) {
      topCount = num;
      topCmd = cmd;
    }
  }
  return { command: topCmd, count: topCount };
}

/**
 * Ghi nhận một lượt sử dụng lệnh (bất đồng bộ, gom batch để tối ưu hiệu năng MongoDB)
 * @param {object} payload
 * @param {object} payload.user Discord User object
 * @param {string} payload.command Tên lệnh (vd: 'stats', 'bal', 'ai', 'math')
 * @param {'slash'|'prefix'|'dm'} payload.source Nguồn gọi lệnh
 * @param {object|null} [payload.guild] Discord Guild object (nếu có)
 * @param {boolean} [payload.success=true] Trạng thái thực thi
 */
function trackCommandUsage({ user, command, rawCommand = '', source = 'slash', guild = null, success = true, errorMessage = '' } = {}) {
  try {
    if (!user || user.bot) return;
    const userInfo = extractUserInfo(user);
    if (!userInfo) return;

    const cmd = normalizeCommandName(command);
    const src = normalizeSource(source);
    const now = new Date();
    const fallbackRaw = src === 'slash' ? `/${cmd}` : src === 'prefix' ? `?${cmd}` : cmd;
    const normalizedRaw = String(rawCommand || '').trim().slice(0, 500) || fallbackRaw;

    pendingEvents.push({
      ...userInfo,
      command: cmd,
      rawCommand: normalizedRaw,
      source: src,
      guildId: guild?.id ? String(guild.id) : '',
      guildName: guild?.name ? String(guild.name) : '',
      success: success !== false,
      errorMessage: success === false ? String(errorMessage || '').trim().slice(0, 300) : '',
      dateKey: toDateKey(now),
      timestamp: now
    });

    if (pendingEvents.length >= MAX_BUFFER_SIZE) {
      flushPending().catch(() => {});
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushPending().catch(() => {});
      }, FLUSH_INTERVAL_MS);
      if (typeof flushTimer.unref === 'function') {
        flushTimer.unref();
      }
    }
  } catch (err) {
    console.warn('[Analytics] Lỗi khi đưa sự kiện vào bộ đệm:', err.message);
  }
}

/**
 * Đẩy toàn bộ bộ đệm sự kiện đang chờ xuống MongoDB qua bulkWrite
 */
async function flushPending() {
  if (flushingPromise) return flushingPromise;
  if (pendingEvents.length === 0) return { flushed: 0 };

  flushingPromise = (async () => {
    try {
      if (!isMongoAvailable()) {
        const connected = await connectMongo();
        if (!connected) return { flushed: 0, skipped: true };
      }

      const batch = pendingEvents.splice(0, pendingEvents.length);
      if (batch.length === 0) return { flushed: 0 };

      const cmdAgg = new Map();
      const userAgg = new Map();
      const dailyAgg = new Map();

      for (const ev of batch) {
        // 1. Gom theo Command
        if (!cmdAgg.has(ev.command)) {
          cmdAgg.set(ev.command, {
            command: ev.command,
            total: 0,
            slash: 0,
            prefix: 0,
            dm: 0,
            success: 0,
            error: 0,
            lastUsedAt: ev.timestamp
          });
        }
        const c = cmdAgg.get(ev.command);
        c.total += 1;
        c[ev.source] += 1;
        if (ev.success) c.success += 1;
        else c.error += 1;
        if (ev.timestamp > c.lastUsedAt) c.lastUsedAt = ev.timestamp;

        // 2. Gom theo User
        if (!userAgg.has(ev.userId)) {
          userAgg.set(ev.userId, {
            userId: ev.userId,
            username: ev.username,
            displayName: ev.displayName,
            avatarUrl: ev.avatarUrl,
            total: 0,
            slash: 0,
            prefix: 0,
            dm: 0,
            ai: 0,
            success: 0,
            error: 0,
            commandCounts: {},
            lastCommand: ev.command,
            lastSource: ev.source,
            lastGuildId: ev.guildId,
            lastGuildName: ev.guildName,
            firstUsedAt: ev.timestamp,
            lastUsedAt: ev.timestamp
          });
        }
        const u = userAgg.get(ev.userId);
        u.username = ev.username;
        u.displayName = ev.displayName;
        if (ev.avatarUrl) u.avatarUrl = ev.avatarUrl;
        u.total += 1;
        u[ev.source] += 1;
        if (ev.command === 'ai') u.ai += 1;
        if (ev.success) u.success += 1;
        else u.error += 1;
        u.commandCounts[ev.command] = (u.commandCounts[ev.command] || 0) + 1;
        if (ev.timestamp >= u.lastUsedAt) {
          u.lastUsedAt = ev.timestamp;
          u.lastCommand = ev.command;
          u.lastSource = ev.source;
          if (ev.guildId) {
            u.lastGuildId = ev.guildId;
            u.lastGuildName = ev.guildName;
          }
        }

        // 3. Gom theo Daily (dateKey + userId + command + source)
        const dKey = `${ev.dateKey}|${ev.userId}|${ev.command}|${ev.source}`;
        if (!dailyAgg.has(dKey)) {
          dailyAgg.set(dKey, {
            dateKey: ev.dateKey,
            userId: ev.userId,
            username: ev.username,
            displayName: ev.displayName,
            avatarUrl: ev.avatarUrl,
            command: ev.command,
            source: ev.source,
            count: 0,
            successCount: 0,
            errorCount: 0,
            lastUsedAt: ev.timestamp
          });
        }
        const d = dailyAgg.get(dKey);
        d.username = ev.username;
        d.displayName = ev.displayName;
        if (ev.avatarUrl) d.avatarUrl = ev.avatarUrl;
        d.count += 1;
        if (ev.success) d.successCount += 1;
        else d.errorCount += 1;
        if (ev.timestamp > d.lastUsedAt) d.lastUsedAt = ev.timestamp;
      }

      const CommandStat = getCommandStatModel();
      const UserCommandStat = getUserCommandStatModel();
      const DailyCommandStat = getDailyCommandStatModel();
      const CommandLog = getCommandLogModel();

      const cmdOps = Array.from(cmdAgg.values()).map(c => ({
        updateOne: {
          filter: { command: c.command },
          update: {
            $inc: {
              totalUses: c.total,
              slashUses: c.slash,
              prefixUses: c.prefix,
              dmUses: c.dm,
              successUses: c.success,
              errorUses: c.error
            },
            $set: { lastUsedAt: c.lastUsedAt }
          },
          upsert: true
        }
      }));

      const userOps = Array.from(userAgg.values()).map(u => {
        const incFields = {
          totalUses: u.total,
          slashUses: u.slash,
          prefixUses: u.prefix,
          dmUses: u.dm,
          aiUses: u.ai,
          successUses: u.success,
          errorUses: u.error
        };
        for (const [cmdName, cmdCnt] of Object.entries(u.commandCounts)) {
          incFields[`commandCounts.${cmdName}`] = cmdCnt;
        }
        const setFields = {
          username: u.username,
          displayName: u.displayName,
          lastCommand: u.lastCommand,
          lastSource: u.lastSource,
          lastUsedAt: u.lastUsedAt
        };
        if (u.avatarUrl) setFields.avatarUrl = u.avatarUrl;
        if (u.lastGuildId) {
          setFields.lastGuildId = u.lastGuildId;
          setFields.lastGuildName = u.lastGuildName;
        }
        return {
          updateOne: {
            filter: { userId: u.userId },
            update: {
              $inc: incFields,
              $set: setFields,
              $setOnInsert: { firstUsedAt: u.firstUsedAt }
            },
            upsert: true
          }
        };
      });

      const dailyOps = Array.from(dailyAgg.values()).map(d => ({
        updateOne: {
          filter: {
            dateKey: d.dateKey,
            userId: d.userId,
            command: d.command,
            source: d.source
          },
          update: {
            $inc: {
              count: d.count,
              successCount: d.successCount,
              errorCount: d.errorCount
            },
            $set: {
              username: d.username,
              displayName: d.displayName,
              ...(d.avatarUrl ? { avatarUrl: d.avatarUrl } : {}),
              lastUsedAt: d.lastUsedAt
            }
          },
          upsert: true
        }
      }));

      const logDocs = batch.map(ev => ({
        userId: ev.userId,
        username: ev.username,
        displayName: ev.displayName,
        avatarUrl: ev.avatarUrl,
        command: ev.command,
        rawCommand: ev.rawCommand,
        source: ev.source,
        guildId: ev.guildId,
        guildName: ev.guildName,
        success: ev.success,
        errorMessage: ev.errorMessage,
        dateKey: ev.dateKey,
        timestamp: ev.timestamp
      }));

      await Promise.all([
        cmdOps.length > 0 ? CommandStat.bulkWrite(cmdOps, { ordered: false }) : Promise.resolve(),
        userOps.length > 0 ? UserCommandStat.bulkWrite(userOps, { ordered: false }) : Promise.resolve(),
        dailyOps.length > 0 ? DailyCommandStat.bulkWrite(dailyOps, { ordered: false }) : Promise.resolve(),
        logDocs.length > 0 ? CommandLog.insertMany(logDocs, { ordered: false }) : Promise.resolve()
      ]);

      return { flushed: batch.length };
    } catch (err) {
      console.warn('[Analytics] Lỗi ghi thống kê vào MongoDB:', err.message);
      return { flushed: 0, error: err.message };
    } finally {
      flushingPromise = null;
    }
  })();

  return flushingPromise;
}

/**
 * Xây dựng dữ liệu xu hướng theo ngày (N ngày gần nhất)
 */
async function getDailyTrend(days = 14) {
  const keys = buildRecentDateKeys(days);
  const startDateKey = keys[0];

  const DailyCommandStat = getDailyCommandStatModel();
  const rows = await DailyCommandStat.aggregate([
    { $match: { dateKey: { $gte: startDateKey } } },
    {
      $group: {
        _id: '$dateKey',
        totalUses: { $sum: '$count' },
        slashUses: { $sum: { $cond: [{ $eq: ['$source', 'slash'] }, '$count', 0] } },
        prefixUses: { $sum: { $cond: [{ $eq: ['$source', 'prefix'] }, '$count', 0] } },
        dmUses: { $sum: { $cond: [{ $eq: ['$source', 'dm'] }, '$count', 0] } },
        userIds: { $addToSet: '$userId' }
      }
    }
  ]);

  const byDate = new Map();
  for (const r of rows) {
    byDate.set(r._id, {
      totalUses: r.totalUses || 0,
      slashUses: r.slashUses || 0,
      prefixUses: r.prefixUses || 0,
      dmUses: r.dmUses || 0,
      uniqueUsers: Array.isArray(r.userIds) ? r.userIds.length : 0
    });
  }

  return keys.map(key => {
    const found = byDate.get(key) || {
      totalUses: 0,
      slashUses: 0,
      prefixUses: 0,
      dmUses: 0,
      uniqueUsers: 0
    };
    const parts = key.split('-');
    return {
      dateKey: key,
      label: `${parts[2]}/${parts[1]}`,
      ...found
    };
  });
}

/**
 * Lấy danh sách lệnh được dùng nhiều nhất theo khoảng thời gian
 */
async function getTopCommands({ range = 'all', limit = 30 } = {}) {
  await flushPending();
  const normalizedRange = normalizeRange(range);
  const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 30));

  if (!isMongoAvailable()) {
    return { range: normalizedRange, mongoConnected: false, items: [], totalUses: 0 };
  }

  const startDateKey = getStartDateKey(normalizedRange);

  if (!startDateKey) {
    const CommandStat = getCommandStatModel();
    const DailyCommandStat = getDailyCommandStatModel();

    const [docs, uniqueByCmd] = await Promise.all([
      CommandStat.find().sort({ totalUses: -1, command: 1 }).limit(safeLimit).lean(),
      DailyCommandStat.aggregate([
        { $group: { _id: '$command', userIds: { $addToSet: '$userId' } } }
      ])
    ]);

    const uniqueMap = new Map(uniqueByCmd.map(r => [r._id, (r.userIds || []).length]));
    const grandTotal = docs.reduce((sum, d) => sum + (d.totalUses || 0), 0);

    const items = docs.map((d, idx) => ({
      rank: idx + 1,
      command: d.command,
      totalUses: d.totalUses || 0,
      slashUses: d.slashUses || 0,
      prefixUses: d.prefixUses || 0,
      dmUses: d.dmUses || 0,
      successUses: d.successUses || 0,
      errorUses: d.errorUses || 0,
      uniqueUsers: uniqueMap.get(d.command) || 0,
      sharePercent: grandTotal > 0 ? Number(((d.totalUses / grandTotal) * 100).toFixed(1)) : 0,
      lastUsedAt: d.lastUsedAt || null
    }));

    return { range: normalizedRange, mongoConnected: true, items, totalUses: grandTotal };
  }

  const DailyCommandStat = getDailyCommandStatModel();
  const rows = await DailyCommandStat.aggregate([
    { $match: { dateKey: { $gte: startDateKey } } },
    {
      $group: {
        _id: '$command',
        totalUses: { $sum: '$count' },
        slashUses: { $sum: { $cond: [{ $eq: ['$source', 'slash'] }, '$count', 0] } },
        prefixUses: { $sum: { $cond: [{ $eq: ['$source', 'prefix'] }, '$count', 0] } },
        dmUses: { $sum: { $cond: [{ $eq: ['$source', 'dm'] }, '$count', 0] } },
        successUses: { $sum: '$successCount' },
        errorUses: { $sum: '$errorCount' },
        userIds: { $addToSet: '$userId' },
        lastUsedAt: { $max: '$lastUsedAt' }
      }
    },
    { $sort: { totalUses: -1, _id: 1 } }
  ]);

  const grandTotal = rows.reduce((sum, r) => sum + (r.totalUses || 0), 0);
  const items = rows.slice(0, safeLimit).map((r, idx) => ({
    rank: idx + 1,
    command: r._id,
    totalUses: r.totalUses || 0,
    slashUses: r.slashUses || 0,
    prefixUses: r.prefixUses || 0,
    dmUses: r.dmUses || 0,
    successUses: r.successUses || 0,
    errorUses: r.errorUses || 0,
    uniqueUsers: Array.isArray(r.userIds) ? r.userIds.length : 0,
    sharePercent: grandTotal > 0 ? Number(((r.totalUses / grandTotal) * 100).toFixed(1)) : 0,
    lastUsedAt: r.lastUsedAt || null
  }));

  return { range: normalizedRange, mongoConnected: true, items, totalUses: grandTotal };
}

/**
 * Lấy bảng xếp hạng người dùng dùng lệnh nhiều nhất (hỗ trợ phân trang & tìm kiếm)
 */
async function getTopUsers({ range = 'all', page = 1, limit = 20, search = '' } = {}) {
  await flushPending();
  const normalizedRange = normalizeRange(range);
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
  const searchTrimmed = String(search || '').trim();

  if (!isMongoAvailable()) {
    return {
      range: normalizedRange,
      mongoConnected: false,
      items: [],
      total: 0,
      page: safePage,
      limit: safeLimit,
      totalPages: 1
    };
  }

  const startDateKey = getStartDateKey(normalizedRange);

  if (!startDateKey) {
    const UserCommandStat = getUserCommandStatModel();
    const filter = {};
    if (searchTrimmed) {
      const escaped = searchTrimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [
        { userId: regex },
        { username: regex },
        { displayName: regex }
      ];
    }

    const total = await UserCommandStat.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const clampedPage = Math.min(safePage, totalPages);

    const docs = await UserCommandStat.find(filter)
      .sort({ totalUses: -1, lastUsedAt: -1 })
      .skip((clampedPage - 1) * safeLimit)
      .limit(safeLimit)
      .lean();

    const items = docs.map((u, idx) => {
      const fav = extractFavoriteCommand(u.commandCounts);
      return {
        rank: (clampedPage - 1) * safeLimit + idx + 1,
        userId: u.userId,
        username: u.username,
        displayName: u.displayName || u.username,
        avatarUrl: u.avatarUrl || '',
        totalUses: u.totalUses || 0,
        slashUses: u.slashUses || 0,
        prefixUses: u.prefixUses || 0,
        dmUses: u.dmUses || 0,
        aiUses: u.aiUses || 0,
        successUses: u.successUses || 0,
        errorUses: u.errorUses || 0,
        favoriteCommand: fav.command,
        favoriteCommandCount: fav.count,
        commandCounts: u.commandCounts || {},
        lastCommand: u.lastCommand || '',
        lastSource: u.lastSource || '',
        lastGuildName: u.lastGuildName || '',
        firstUsedAt: u.firstUsedAt || null,
        lastUsedAt: u.lastUsedAt || null
      };
    });

    return {
      range: normalizedRange,
      mongoConnected: true,
      items,
      total,
      page: clampedPage,
      limit: safeLimit,
      totalPages
    };
  }

  const DailyCommandStat = getDailyCommandStatModel();
  const matchStage = { dateKey: { $gte: startDateKey } };

  const aggregated = await DailyCommandStat.aggregate([
    { $match: matchStage },
    {
      $group: {
        _id: { userId: '$userId', command: '$command' },
        username: { $last: '$username' },
        displayName: { $last: '$displayName' },
        avatarUrl: { $last: '$avatarUrl' },
        cmdCount: { $sum: '$count' },
        slashUses: { $sum: { $cond: [{ $eq: ['$source', 'slash'] }, '$count', 0] } },
        prefixUses: { $sum: { $cond: [{ $eq: ['$source', 'prefix'] }, '$count', 0] } },
        dmUses: { $sum: { $cond: [{ $eq: ['$source', 'dm'] }, '$count', 0] } },
        successUses: { $sum: '$successCount' },
        errorUses: { $sum: '$errorCount' },
        lastUsedAt: { $max: '$lastUsedAt' }
      }
    },
    { $sort: { cmdCount: -1 } },
    {
      $group: {
        _id: '$_id.userId',
        username: { $last: '$username' },
        displayName: { $last: '$displayName' },
        avatarUrl: { $last: '$avatarUrl' },
        totalUses: { $sum: '$cmdCount' },
        slashUses: { $sum: '$slashUses' },
        prefixUses: { $sum: '$prefixUses' },
        dmUses: { $sum: '$dmUses' },
        successUses: { $sum: '$successUses' },
        errorUses: { $sum: '$errorUses' },
        lastUsedAt: { $max: '$lastUsedAt' },
        commandsList: {
          $push: {
            command: '$_id.command',
            count: '$cmdCount'
          }
        }
      }
    },
    { $sort: { totalUses: -1, lastUsedAt: -1 } }
  ]);

  let formatted = aggregated.map((u, idx) => {
    const commandCounts = {};
    let aiUses = 0;
    for (const c of u.commandsList || []) {
      commandCounts[c.command] = c.count;
      if (c.command === 'ai') aiUses += c.count;
    }
    const fav = (u.commandsList && u.commandsList[0]) || { command: '', count: 0 };
    return {
      rank: idx + 1,
      userId: u._id,
      username: u.username || '',
      displayName: u.displayName || u.username || u._id,
      avatarUrl: u.avatarUrl || '',
      totalUses: u.totalUses || 0,
      slashUses: u.slashUses || 0,
      prefixUses: u.prefixUses || 0,
      dmUses: u.dmUses || 0,
      aiUses,
      successUses: u.successUses || 0,
      errorUses: u.errorUses || 0,
      favoriteCommand: fav.command,
      favoriteCommandCount: fav.count,
      commandCounts,
      lastCommand: fav.command,
      lastUsedAt: u.lastUsedAt || null
    };
  });

  if (searchTrimmed) {
    const lower = searchTrimmed.toLowerCase();
    formatted = formatted.filter(u =>
      u.userId.toLowerCase().includes(lower) ||
      u.username.toLowerCase().includes(lower) ||
      u.displayName.toLowerCase().includes(lower)
    );
  }

  const total = formatted.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const startIdx = (clampedPage - 1) * safeLimit;
  const items = formatted.slice(startIdx, startIdx + safeLimit);

  return {
    range: normalizedRange,
    mongoConnected: true,
    items,
    total,
    page: clampedPage,
    limit: safeLimit,
    totalPages
  };
}

/**
 * Lấy thống kê tổng quan cho Web Master Dashboard & lệnh !thongke
 */
async function getOverview(range = 'all', trendDays = 14) {
  await flushPending();
  const normalizedRange = normalizeRange(range);

  if (!isMongoAvailable()) {
    return {
      range: normalizedRange,
      mongoConnected: false,
      totals: {
        totalUses: 0,
        uniqueUsers: 0,
        uniqueCommands: 0,
        slashUses: 0,
        prefixUses: 0,
        dmUses: 0,
        aiUses: 0,
        successUses: 0,
        errorUses: 0
      },
      topCommand: null,
      topUser: null,
      topCommandsPreview: [],
      topUsersPreview: [],
      dailyTrend: []
    };
  }

  const [cmdRes, userRes, dailyTrend] = await Promise.all([
    getTopCommands({ range: normalizedRange, limit: 10 }),
    getTopUsers({ range: normalizedRange, page: 1, limit: 10 }),
    getDailyTrend(trendDays)
  ]);

  let totals;
  if (normalizedRange === 'all') {
    const CommandStat = getCommandStatModel();
    const UserCommandStat = getUserCommandStatModel();
    const [cmdSummary, userCount, aiDoc] = await Promise.all([
      CommandStat.aggregate([
        {
          $group: {
            _id: null,
            totalUses: { $sum: '$totalUses' },
            slashUses: { $sum: '$slashUses' },
            prefixUses: { $sum: '$prefixUses' },
            dmUses: { $sum: '$dmUses' },
            successUses: { $sum: '$successUses' },
            errorUses: { $sum: '$errorUses' },
            uniqueCommands: { $sum: 1 }
          }
        }
      ]),
      UserCommandStat.countDocuments({ totalUses: { $gt: 0 } }),
      CommandStat.findOne({ command: 'ai' }).lean()
    ]);

    const s = cmdSummary[0] || {};
    totals = {
      totalUses: s.totalUses || 0,
      uniqueUsers: userCount || 0,
      uniqueCommands: s.uniqueCommands || 0,
      slashUses: s.slashUses || 0,
      prefixUses: s.prefixUses || 0,
      dmUses: s.dmUses || 0,
      aiUses: aiDoc?.totalUses || 0,
      successUses: s.successUses || 0,
      errorUses: s.errorUses || 0
    };
  } else {
    const allCmds = await getTopCommands({ range: normalizedRange, limit: 100 });
    const aiCmd = allCmds.items.find(c => c.command === 'ai');
    totals = allCmds.items.reduce(
      (acc, c) => {
        acc.totalUses += c.totalUses;
        acc.slashUses += c.slashUses;
        acc.prefixUses += c.prefixUses;
        acc.dmUses += c.dmUses;
        acc.successUses += c.successUses;
        acc.errorUses += c.errorUses;
        return acc;
      },
      {
        totalUses: 0,
        uniqueUsers: userRes.total || 0,
        uniqueCommands: allCmds.items.length,
        slashUses: 0,
        prefixUses: 0,
        dmUses: 0,
        aiUses: aiCmd?.totalUses || 0,
        successUses: 0,
        errorUses: 0
      }
    );
  }

  return {
    range: normalizedRange,
    mongoConnected: true,
    totals,
    topCommand: cmdRes.items[0] || null,
    topUser: userRes.items[0] || null,
    topCommandsPreview: cmdRes.items,
    topUsersPreview: userRes.items,
    dailyTrend
  };
}

/**
 * Tra cứu chi tiết thống kê của 1 người dùng (theo ID, @mention hoặc tên)
 */
async function getUserStats(query, range = 'all') {
  await flushPending();
  const normalizedRange = normalizeRange(range);
  if (!isMongoAvailable()) {
    return { mongoConnected: false, found: false, user: null };
  }

  const raw = String(query || '').trim();
  if (!raw) return { mongoConnected: true, found: false, user: null };

  const mentionMatch = raw.match(/^<@!?(\d+)>$/);
  const cleanQuery = mentionMatch ? mentionMatch[1] : raw;

  if (normalizedRange === 'all') {
    const UserCommandStat = getUserCommandStatModel();
    let doc = null;
    if (/^\d{15,22}$/.test(cleanQuery)) {
      doc = await UserCommandStat.findOne({ userId: cleanQuery }).lean();
    }
    if (!doc) {
      const escaped = cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      doc = await UserCommandStat.findOne({
        $or: [{ username: regex }, { displayName: regex }]
      }).sort({ totalUses: -1 }).lean();
    }
    if (!doc) return { mongoConnected: true, found: false, user: null };

    const higherRankCount = await UserCommandStat.countDocuments({
      totalUses: { $gt: doc.totalUses || 0 }
    });

    const commandList = Object.entries(doc.commandCounts || {})
      .map(([command, count]) => ({ command, count: Number(count) || 0 }))
      .filter(c => c.count > 0)
      .sort((a, b) => b.count - a.count);

    return {
      mongoConnected: true,
      found: true,
      range: normalizedRange,
      user: {
        rank: higherRankCount + 1,
        userId: doc.userId,
        username: doc.username,
        displayName: doc.displayName || doc.username,
        avatarUrl: doc.avatarUrl || '',
        totalUses: doc.totalUses || 0,
        slashUses: doc.slashUses || 0,
        prefixUses: doc.prefixUses || 0,
        dmUses: doc.dmUses || 0,
        aiUses: doc.aiUses || 0,
        successUses: doc.successUses || 0,
        errorUses: doc.errorUses || 0,
        commandList,
        lastCommand: doc.lastCommand || '',
        lastSource: doc.lastSource || '',
        lastGuildName: doc.lastGuildName || '',
        firstUsedAt: doc.firstUsedAt || null,
        lastUsedAt: doc.lastUsedAt || null
      }
    };
  }

  const allInRange = await getTopUsers({ range: normalizedRange, page: 1, limit: 100, search: cleanQuery });
  const matched = allInRange.items[0];
  if (!matched) return { mongoConnected: true, found: false, user: null };

  const commandList = Object.entries(matched.commandCounts || {})
    .map(([command, count]) => ({ command, count: Number(count) || 0 }))
    .filter(c => c.count > 0)
    .sort((a, b) => b.count - a.count);

  return {
    mongoConnected: true,
    found: true,
    range: normalizedRange,
    user: {
      ...matched,
      commandList
    }
  };
}

/**
 * Tạo nội dung báo cáo Discord cho lệnh Admin !thongke
 * Hỗ trợ:
 * - !thongke [today|7d|30d|all]
 * - !thongke cmd [today|7d|30d|all]
 * - !thongke top [trang] [today|7d|30d|all]
 * - !thongke user <tên|id|@mention> [today|7d|30d|all]
 * - !thongke help
 */
async function buildDiscordReport(args = []) {
  const RANGE_TOKENS = ['today', '1d', 'homnay', '7d', '7ngay', 'week', '30d', '30ngay', 'month', 'all'];
  const RANGE_LABELS = {
    today: 'Hôm nay',
    '7d': '7 ngày gần nhất',
    '30d': '30 ngày gần nhất',
    all: 'Toàn thời gian'
  };

  const rawArgs = Array.isArray(args) ? args.map(a => String(a).trim()).filter(Boolean) : [];
  const sub = (rawArgs[0] || '').toLowerCase();

  if (sub === 'help' || sub === '?') {
    return (
      '📊 **Hướng dẫn lệnh Admin `!thongke`:**\n' +
      '• `!thongke [today|7d|30d|all]`: Xem tổng quan lượt dùng, số người dùng & Top 5 lệnh / Top 5 user\n' +
      '• `!thongke cmd [today|7d|30d|all]`: Xem bảng xếp hạng các lệnh dùng nhiều nhất\n' +
      '• `!thongke top [trang] [today|7d|30d|all]`: Xem bảng xếp hạng người dùng dùng lệnh nhiều nhất\n' +
      '• `!thongke user <tên|id|@mention> [today|7d|30d|all]`: Tra cứu thống kê chi tiết của 1 người dùng\n' +
      '*(Phạm vi thu thập: Slash `/`, tiền tố `?`, DM và hỏi AI — không tính lệnh Admin `!`)*'
    );
  }

  // Hỗ trợ nhận range token ở cuối hoặc ở vị trí đầu
  const detectRange = (tokens) => {
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (RANGE_TOKENS.includes(tokens[i].toLowerCase())) {
        return normalizeRange(tokens[i]);
      }
    }
    return 'all';
  };

  if (sub === 'cmd' || sub === 'cmds' || sub === 'lenh' || sub === 'command' || sub === 'commands') {
    const range = detectRange(rawArgs.slice(1));
    const res = await getTopCommands({ range, limit: 15 });
    if (!res.mongoConnected) {
      return '⚠️ MongoDB hiện chưa kết nối, không thể truy vấn thống kê.';
    }
    if (res.items.length === 0) {
      return `📊 **Xếp hạng Lệnh (${RANGE_LABELS[range]}):** Chưa có dữ liệu nào.`;
    }
    let text = `📊 **XẾP HẠNG LỆNH DÙNG NHIỀU NHẤT — ${RANGE_LABELS[range].toUpperCase()}**\n`;
    text += `• Tổng lượt thực thi: **${res.totalUses.toLocaleString('vi-VN')}**\n\n`;
    for (const c of res.items) {
      const medal = c.rank === 1 ? '🥇' : c.rank === 2 ? '🥈' : c.rank === 3 ? '🥉' : `**#${c.rank}**`;
      text += `${medal} \`/${c.command}\` — **${c.totalUses.toLocaleString('vi-VN')}** lượt (${c.sharePercent}%) | \`${c.uniqueUsers}\` user *(Slash: ${c.slashUses} • ?: ${c.prefixUses} • DM: ${c.dmUses})*\n`;
    }
    return text.trim();
  }

  if (sub === 'top' || sub === 'users' || sub === 'bxh' || sub === 'rank') {
    const rest = rawArgs.slice(1);
    const range = detectRange(rest);
    const pageToken = rest.find(t => /^\d+$/.test(t));
    const page = Math.max(1, parseInt(pageToken, 10) || 1);
    const res = await getTopUsers({ range, page, limit: 10 });
    if (!res.mongoConnected) {
      return '⚠️ MongoDB hiện chưa kết nối, không thể truy vấn thống kê.';
    }
    if (res.items.length === 0) {
      return `🏆 **Xếp hạng Người dùng (${RANGE_LABELS[range]}):** Chưa có dữ liệu nào.`;
    }
    let text = `🏆 **BẢNG XẾP HẠNG NGƯỜI DÙNG — ${RANGE_LABELS[range].toUpperCase()}** (Trang ${res.page}/${res.totalPages} • Tổng ${res.total.toLocaleString('vi-VN')} user)\n\n`;
    for (const u of res.items) {
      const medal = u.rank === 1 ? '🥇' : u.rank === 2 ? '🥈' : u.rank === 3 ? '🥉' : `**#${u.rank}**`;
      const favStr = u.favoriteCommand ? ` | Hay dùng: \`/${u.favoriteCommand}\` (${u.favoriteCommandCount})` : '';
      text += `${medal} **${u.displayName || u.username}** (\`@${u.username}\`) — **${u.totalUses.toLocaleString('vi-VN')}** lượt${favStr}\n`;
    }
    text += `\n💡 *Xem trang tiếp: \`!thongke top ${res.page < res.totalPages ? res.page + 1 : 1}${range !== 'all' ? ' ' + range : ''}\`*`;
    return text.trim();
  }

  if (sub === 'user' || sub === 'u' || sub === 'check') {
    const rest = rawArgs.slice(1);
    let range = 'all';
    const queryTokens = [];
    for (const t of rest) {
      if (RANGE_TOKENS.includes(t.toLowerCase())) {
        range = normalizeRange(t);
      } else {
        queryTokens.push(t);
      }
    }
    const target = queryTokens.join(' ').trim();
    if (!target) {
      return '⚠️ Cú pháp: `!thongke user <tên_hoặc_DiscordID_hoặc_@mention> [today|7d|30d|all]`';
    }
    const res = await getUserStats(target, range);
    if (!res.mongoConnected) {
      return '⚠️ MongoDB hiện chưa kết nối, không thể truy vấn thống kê.';
    }
    if (!res.found || !res.user) {
      return `⚠️ Không tìm thấy dữ liệu sử dụng nào cho người dùng \`${target}\` (${RANGE_LABELS[range]}).`;
    }
    const u = res.user;
    let text = `👤 **THỐNG KÊ NGƯỜI DÙNG — ${RANGE_LABELS[range].toUpperCase()}**\n`;
    text += `• **Tên:** ${u.displayName || u.username} (\`@${u.username}\` | ID: \`${u.userId}\`)\n`;
    text += `• **Xếp hạng:** **#${u.rank}** | **Tổng lượt:** **${u.totalUses.toLocaleString('vi-VN')}**\n`;
    text += `• **Nguồn:** Slash \`/\`: **${u.slashUses}** • Prefix \`?\`: **${u.prefixUses}** • DM: **${u.dmUses}** • AI: **${u.aiUses}**\n`;
    if (u.commandList && u.commandList.length > 0) {
      const topCmdsText = u.commandList
        .slice(0, 10)
        .map(c => `\`/${c.command}\` (${c.count})`)
        .join(', ');
      text += `• **Lệnh hay dùng:** ${topCmdsText}\n`;
    }
    return text.trim();
  }

  // Mặc định: Tổng quan !thongke [today|7d|30d|all]
  const range = detectRange(rawArgs);
  const ov = await getOverview(range, 7);
  if (!ov.mongoConnected) {
    return '⚠️ MongoDB hiện chưa kết nối, không thể truy vấn thống kê.';
  }

  const t = ov.totals;
  let text = `📊 **THỐNG KÊ SỬ DỤNG BOT — ${RANGE_LABELS[range].toUpperCase()}**\n\n`;
  text += `• **Tổng lượt dùng lệnh:** **${t.totalUses.toLocaleString('vi-VN')}**\n`;
  text += `• **Tổng số người dùng:** **${t.uniqueUsers.toLocaleString('vi-VN')}** người\n`;
  text += `• **Phân bổ nguồn:** Slash \`/\`: **${t.slashUses.toLocaleString('vi-VN')}** • Prefix \`?\`: **${t.prefixUses.toLocaleString('vi-VN')}** • DM: **${t.dmUses.toLocaleString('vi-VN')}** • AI: **${t.aiUses.toLocaleString('vi-VN')}**\n\n`;

  text += `🔥 **Top 5 Lệnh dùng nhiều nhất:**\n`;
  if (ov.topCommandsPreview.length === 0) {
    text += `_Chưa có dữ liệu._\n`;
  } else {
    ov.topCommandsPreview.slice(0, 5).forEach((c) => {
      const medal = c.rank === 1 ? '🥇' : c.rank === 2 ? '🥈' : c.rank === 3 ? '🥉' : `**#${c.rank}**`;
      text += `${medal} \`/${c.command}\`: **${c.totalUses.toLocaleString('vi-VN')}** lượt (${c.sharePercent}%)\n`;
    });
  }

  text += `\n🏆 **Top 5 Người dùng tích cực nhất:**\n`;
  if (ov.topUsersPreview.length === 0) {
    text += `_Chưa có dữ liệu._\n`;
  } else {
    ov.topUsersPreview.slice(0, 5).forEach((u) => {
      const medal = u.rank === 1 ? '🥇' : u.rank === 2 ? '🥈' : u.rank === 3 ? '🥉' : `**#${u.rank}**`;
      const fav = u.favoriteCommand ? ` • Hay dùng \`/${u.favoriteCommand}\`` : '';
      text += `${medal} **${u.displayName || u.username}**: **${u.totalUses.toLocaleString('vi-VN')}** lượt${fav}\n`;
    });
  }

  text += `\n💡 *Xem thêm: \`!thongke cmd\`, \`!thongke top\`, \`!thongke user <tên|id>\`, \`!thongke 7d\`*`;
  return text.trim();
}

/**
 * Truy vấn danh sách log lệnh chi tiết (có lọc và phân trang)
 */
async function getCommandLogs({
  range = 'all',
  page = 1,
  limit = 30,
  search = '',
  source = 'all',
  status = 'all'
} = {}) {
  const normalizedRange = normalizeRange(range);
  const currentPage = Math.max(1, parseInt(page, 10) || 1);
  const pageSize = Math.max(1, Math.min(100, parseInt(limit, 10) || 30));

  if (!isMongoAvailable()) {
    const connected = await connectMongo();
    if (!connected) {
      return {
        range: normalizedRange,
        page: currentPage,
        limit: pageSize,
        total: 0,
        totalPages: 1,
        items: []
      };
    }
  }

  const CommandLog = getCommandLogModel();
  const filter = {};

  const startDateKey = getStartDateKey(normalizedRange);
  if (startDateKey) {
    filter.dateKey = { $gte: startDateKey };
  }

  const src = String(source || 'all').trim().toLowerCase();
  if (src === 'slash' || src === 'prefix' || src === 'dm') {
    filter.source = src;
  }

  const st = String(status || 'all').trim().toLowerCase();
  if (st === 'success') {
    filter.success = true;
  } else if (st === 'fail' || st === 'failed' || st === 'error') {
    filter.success = false;
  }

  const q = String(search || '').trim();
  if (q) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    filter.$or = [
      { userId: regex },
      { username: regex },
      { displayName: regex },
      { command: regex },
      { rawCommand: regex },
      { guildName: regex }
    ];
  }

  const total = await CommandLog.countDocuments(filter);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(currentPage, totalPages);

  const docs = await CommandLog.find(filter)
    .sort({ timestamp: -1 })
    .skip((safePage - 1) * pageSize)
    .limit(pageSize)
    .lean();

  const items = docs.map(doc => ({
    id: String(doc._id),
    userId: doc.userId,
    username: doc.username,
    displayName: doc.displayName || doc.username,
    avatarUrl: doc.avatarUrl || '',
    command: doc.command,
    rawCommand: doc.rawCommand || (doc.source === 'slash' ? `/${doc.command}` : doc.source === 'prefix' ? `?${doc.command}` : doc.command),
    source: doc.source,
    guildId: doc.guildId || '',
    guildName: doc.guildName || '',
    success: doc.success !== false,
    errorMessage: doc.errorMessage || '',
    timestamp: doc.timestamp
  }));

  return {
    range: normalizedRange,
    page: safePage,
    limit: pageSize,
    total,
    totalPages,
    items
  };
}

module.exports = {
  trackCommandUsage,
  flushPending,
  normalizeRange,
  getOverview,
  getTopCommands,
  getTopUsers,
  getUserStats,
  getCommandLogs,
  buildDiscordReport
};
