/**
 * helpers/configHelper.js - Quản lý cấu hình động cho Discord Bot:
 * - displayMode ('text' | 'image')
 * - restrictionMode ('whitelist' | 'blacklist' | 'membership' | 'none')
 * - mainGuildId (ID máy chủ Discord chính)
 * - whitelistGuildIds (Danh sách máy chủ được phép)
 * - blacklistGuildIds (Danh sách máy chủ bị chặn)
 * - channelRestrictionEnabled (Bật/tắt giới hạn 1 kênh duy nhất trong server chính - mặc định: true)
 * - allowedChannelId (ID kênh duy nhất được phép trong server chính - mặc định: '')
 * - roleRestrictionEnabled (Bật/tắt giới hạn theo Role hợp lệ trong server chính - mặc định: false)
 * - allowedRoleIds (Danh sách Role ID hợp lệ trong server chính - mặc định: [])
 * - discordInviteUrl (Link mời tham gia Discord)
 * - serverRestrictionName (Tên hiển thị server chính)
 * Hỗ trợ lưu trữ bền vững trên MongoDB Atlas và đồng bộ cục bộ fallback qua config.json
 */

const fs = require('fs');
const path = require('path');
const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  OverwriteType,
  ChannelType
} = require('discord.js');
const { getSystemConfig, setSystemConfig, isMongoAvailable } = require('./mongoHelper');

const CONFIG_PATH = path.join(__dirname, '../config.json');

const defaultConfig = {
  displayMode: 'text',
  trackerEnabled: true,
  isBotMaintenance: false,
  maintenanceMessage: '',
  restrictionMode: 'whitelist', // 'whitelist' | 'blacklist' | 'membership' | 'none'
  mainGuildId: '1515285801091731517',
  whitelistGuildIds: ['1515285801091731517'],
  blacklistGuildIds: [],
  allowedGuildId: '1515285801091731517', // backward compatibility
  channelRestrictionEnabled: true,
  allowedChannelId: '',
  roleRestrictionEnabled: false,
  allowedRoleIds: [],
  discordInviteUrl: process.env.DISCORD_INVITE_URL || 'https://discord.gg/apMrvJAPy',
  serverRestrictionName: process.env.RESTRICTED_SERVER_NAME || 'KZ Sì to'
};

function normalizeSnowflake(input) {
  if (input === null || input === undefined) return '';
  const str = String(input).trim();
  if (!str) return '';
  // Hỗ trợ nhận trực tiếp mention dạng <#123456> hoặc <@&123456>
  const mentionMatch = str.match(/^<(?:#|@&|@!?)(\d+)>$/);
  if (mentionMatch) return mentionMatch[1];
  return str;
}

function normalizeIds(input) {
  if (!input) return [];
  if (Array.isArray(input)) {
    return Array.from(new Set(input.map(normalizeSnowflake).filter(Boolean)));
  }
  if (typeof input === 'string') {
    return Array.from(new Set(input.split(/[,;\s]+/).map(normalizeSnowflake).filter(Boolean)));
  }
  return [];
}

function sanitizeConfigObject(raw) {
  const merged = { ...defaultConfig, ...(raw || {}) };

  // Đảm bảo mainGuildId hợp lệ
  if (!merged.mainGuildId) {
    merged.mainGuildId = merged.whitelistGuildIds?.[0] || merged.allowedGuildId || '1515285801091731517';
  }
  merged.mainGuildId = normalizeSnowflake(merged.mainGuildId);

  // Đảm bảo whitelistGuildIds luôn là mảng chuẩn
  if (!merged.whitelistGuildIds || !Array.isArray(merged.whitelistGuildIds)) {
    merged.whitelistGuildIds = normalizeIds(merged.whitelistGuildIds || merged.allowedGuildId);
  } else {
    merged.whitelistGuildIds = normalizeIds(merged.whitelistGuildIds);
  }
  if (merged.whitelistGuildIds.length === 0 && merged.allowedGuildId) {
    merged.whitelistGuildIds = [normalizeSnowflake(merged.allowedGuildId)].filter(Boolean);
  }
  merged.blacklistGuildIds = normalizeIds(merged.blacklistGuildIds);

  // Giới hạn Kênh (mặc định bật, ID để trống) & Role (mặc định tắt, danh sách để trống)
  if (typeof merged.channelRestrictionEnabled !== 'boolean') {
    merged.channelRestrictionEnabled = true;
  }
  merged.allowedChannelId = normalizeSnowflake(merged.allowedChannelId);

  if (typeof merged.roleRestrictionEnabled !== 'boolean') {
    merged.roleRestrictionEnabled = false;
  }
  merged.allowedRoleIds = normalizeIds(merged.allowedRoleIds);

  if (typeof merged.trackerEnabled !== 'boolean') {
    merged.trackerEnabled = true;
  }
  if (typeof merged.isBotMaintenance !== 'boolean') {
    merged.isBotMaintenance = false;
  }
  if (typeof merged.maintenanceMessage !== 'string') {
    merged.maintenanceMessage = '';
  }

  return merged;
}

function loadLocalConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const data = fs.readFileSync(CONFIG_PATH, 'utf8');
      const parsed = JSON.parse(data);
      return sanitizeConfigObject(parsed);
    }
  } catch (err) {
    console.error('[ConfigHelper] Lỗi khi đọc config.json:', err.message);
  }
  return { ...defaultConfig };
}

function saveLocalConfig(config) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    console.error('[ConfigHelper] Lỗi khi ghi config.json:', err.message);
  }
}

let currentConfig = loadLocalConfig();

// Bộ nhớ đệm (Cache) kiểm tra thành viên & role server chính để tránh rate-limit Discord API
const memberCache = new Map();
const MEMBER_CACHE_TTL_MS = 2 * 60 * 1000; // 2 phút nếu là member, 30 giây nếu chưa phải
const roleCache = new Map();
const ROLE_CACHE_ALLOW_TTL_MS = 60 * 1000; // 60 giây nếu có role hợp lệ
const ROLE_CACHE_DENY_TTL_MS = 15 * 1000;  // 15 giây nếu chưa có role (cập nhật nhanh ngay khi được cấp role)

function clearAccessCaches() {
  memberCache.clear();
  roleCache.clear();
}

// Tự động đồng bộ từ MongoDB khi khởi động hoặc sau khi kết nối MongoDB
async function syncFromMongo() {
  try {
    if (isMongoAvailable()) {
      const dbConfig = await getSystemConfig('app_config', null);
      if (dbConfig && typeof dbConfig === 'object') {
        currentConfig = sanitizeConfigObject({ ...currentConfig, ...dbConfig });
        saveLocalConfig(currentConfig);
        clearAccessCaches();
      } else {
        await setSystemConfig('app_config', currentConfig, 'Cấu hình chung của ứng dụng');
      }
    }
  } catch (err) {
    console.warn('[ConfigHelper] Lỗi đồng bộ cấu hình từ MongoDB:', err.message);
  }
}

async function persistConfig() {
  saveLocalConfig(currentConfig);
  if (isMongoAvailable()) {
    await setSystemConfig('app_config', currentConfig, 'Cấu hình chung của ứng dụng').catch(() => {});
  }
}

function createRestrictionPayload() {
  const serverName = currentConfig.serverRestrictionName || 'KZ Sì to';
  const inviteUrl = currentConfig.discordInviteUrl || 'https://discord.gg/apMrvJAPy';

  const embed = new EmbedBuilder()
    .setColor(0xED4245)
    .setDescription(`⚠️ **Bot CheckStatsKingMC hiện tại chỉ hoạt động tại ${serverName}.**`)
    .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Tham Gia Server Discord Ngay')
      .setStyle(ButtonStyle.Link)
      .setURL(inviteUrl)
      .setEmoji('🔗')
  );

  return {
    embeds: [embed],
    components: [row]
  };
}

function createMemberRestrictionPayload(overrideServerName) {
  const serverName = overrideServerName || currentConfig.serverRestrictionName || 'KZ Sì to';
  const inviteUrl = currentConfig.discordInviteUrl || 'https://discord.gg/apMrvJAPy';

  const embed = new EmbedBuilder()
    .setColor(0xED4245)
    .setDescription(`⚠️ **Để sử dụng Bot CheckStatsKingMC, bạn cần phải là thành viên của ${serverName}.**`)
    .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Tham Gia Server Discord Ngay')
      .setStyle(ButtonStyle.Link)
      .setURL(inviteUrl)
      .setEmoji('🔗')
  );

  return {
    embeds: [embed],
    components: [row]
  };
}

function createChannelRestrictionPayload(currentGuildId = null) {
  const serverName = currentConfig.serverRestrictionName || 'KZ Sì to';
  const inviteUrl = currentConfig.discordInviteUrl || 'https://discord.gg/apMrvJAPy';
  const mainGuildId = getMainGuildId();
  const allowedChannelId = currentConfig.allowedChannelId;
  const isInMainGuild = Boolean(currentGuildId && mainGuildId && String(currentGuildId) === String(mainGuildId));

  const description = isInMainGuild
    ? `⚠️ **Bot CheckStatsKingMC hiện tại chỉ trả lời tại kênh <#${allowedChannelId}>.**`
    : `⚠️ **Bot CheckStatsKingMC hiện tại chỉ hoạt động tại kênh <#${allowedChannelId}> trong máy chủ ${serverName}.**`;

  const embed = new EmbedBuilder()
    .setColor(0xED4245)
    .setDescription(description)
    .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
    .setTimestamp();

  if (isInMainGuild) {
    return { embeds: [embed] };
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Tham Gia Server Discord Ngay')
      .setStyle(ButtonStyle.Link)
      .setURL(inviteUrl)
      .setEmoji('🔗')
  );

  return {
    embeds: [embed],
    components: [row]
  };
}

function createRoleRestrictionPayload(currentGuildId = null) {
  const serverName = currentConfig.serverRestrictionName || 'KZ Sì to';
  const inviteUrl = currentConfig.discordInviteUrl || 'https://discord.gg/apMrvJAPy';
  const mainGuildId = getMainGuildId();
  const allowedRoleIds = currentConfig.allowedRoleIds || [];
  const isInMainGuild = Boolean(currentGuildId && mainGuildId && String(currentGuildId) === String(mainGuildId));

  let description = isInMainGuild
    ? `🔒 **Bạn chưa có Role hợp lệ để sử dụng Bot CheckStatsKingMC.**`
    : `🔒 **Bạn cần có Role hợp lệ tại máy chủ ${serverName} để sử dụng Bot CheckStatsKingMC.**`;

  if (isInMainGuild && allowedRoleIds.length > 0 && allowedRoleIds.length <= 10) {
    description += `\n• Role được phép: ${allowedRoleIds.map(id => `<@&${id}>`).join(', ')}`;
  }

  const embed = new EmbedBuilder()
    .setColor(0xED4245)
    .setDescription(description)
    .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
    .setTimestamp();

  if (isInMainGuild) {
    return { embeds: [embed] };
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Tham Gia Server Discord Ngay')
      .setStyle(ButtonStyle.Link)
      .setURL(inviteUrl)
      .setEmoji('🔗')
  );

  return {
    embeds: [embed],
    components: [row]
  };
}

function getMainGuildId() {
  return currentConfig.mainGuildId || currentConfig.whitelistGuildIds?.[0] || currentConfig.allowedGuildId || '1515285801091731517';
}

function memberHasAnyRole(member, allowedRoleIds) {
  if (!member || !Array.isArray(allowedRoleIds) || allowedRoleIds.length === 0) return false;
  if (member.roles?.cache) {
    return allowedRoleIds.some(roleId => member.roles.cache.has(roleId));
  }
  if (Array.isArray(member.roles)) {
    return allowedRoleIds.some(roleId => member.roles.includes(roleId));
  }
  return false;
}

async function isUserInMainGuild(client, userId) {
  if (!client || !userId) return true;
  const targetUserId = String(userId).trim();

  // Kiểm tra bộ nhớ đệm
  const cached = memberCache.get(targetUserId);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.isMember;
  }

  const mainGuildId = getMainGuildId();
  if (!mainGuildId) return true;

  try {
    let guild = client.guilds.cache.get(mainGuildId);
    if (!guild) {
      guild = await client.guilds.fetch(mainGuildId).catch(() => null);
    }
    if (!guild) {
      console.warn(`[ConfigHelper] Không tìm thấy server chính ID: ${mainGuildId}`);
      return true; // Fallback an toàn nếu bot chưa được mời vào server chính
    }

    let member = guild.members.cache.get(targetUserId);
    if (!member) {
      member = await guild.members.fetch(targetUserId).catch(() => null);
    }

    const isMember = !!member;
    memberCache.set(targetUserId, {
      isMember,
      expiresAt: now + (isMember ? MEMBER_CACHE_TTL_MS : 30 * 1000)
    });
    return isMember;
  } catch (err) {
    console.warn(`[ConfigHelper] Lỗi khi kiểm tra thành viên server chính [${targetUserId}]:`, err.message);
    return true; // Fallback an toàn khi có lỗi mạng/Discord
  }
}

async function hasAllowedRoleInMainGuild(client, userId, contextMember = null, contextGuildId = null) {
  const allowedRoleIds = currentConfig.allowedRoleIds || [];
  if (!currentConfig.roleRestrictionEnabled || allowedRoleIds.length === 0) {
    return true;
  }
  if (!userId) return false;

  const mainGuildId = getMainGuildId();
  if (!mainGuildId) return true;

  // Nếu sự kiện xảy ra ngay trong server chính và đã có object member -> kiểm tra trực tiếp thời gian thực
  if (contextMember && contextGuildId && String(contextGuildId) === String(mainGuildId)) {
    if (contextMember.roles?.cache || Array.isArray(contextMember.roles)) {
      return memberHasAnyRole(contextMember, allowedRoleIds);
    }
  }

  const targetUserId = String(userId).trim();
  const cacheKey = `${mainGuildId}:${targetUserId}:${allowedRoleIds.join(',')}`;
  const cached = roleCache.get(cacheKey);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.allowed;
  }

  if (!client) return false;

  try {
    let guild = client.guilds.cache.get(mainGuildId);
    if (!guild) {
      guild = await client.guilds.fetch(mainGuildId).catch(() => null);
    }
    if (!guild) {
      console.warn(`[ConfigHelper] Không tìm thấy server chính ID: ${mainGuildId} khi kiểm tra Role`);
      return false;
    }

    // Luôn ưu tiên fetch member mới khi cache không khớp hoặc chưa có để tránh role cũ
    let member = guild.members.cache.get(targetUserId);
    if (!member) {
      member = await guild.members.fetch(targetUserId).catch(() => null);
    }

    const allowed = member ? memberHasAnyRole(member, allowedRoleIds) : false;
    roleCache.set(cacheKey, {
      allowed,
      expiresAt: now + (allowed ? ROLE_CACHE_ALLOW_TTL_MS : ROLE_CACHE_DENY_TTL_MS)
    });
    return allowed;
  } catch (err) {
    console.warn(`[ConfigHelper] Lỗi khi kiểm tra Role server chính [${targetUserId}]:`, err.message);
    return false;
  }
}

function isGuildAllowed(guildId) {
  if (!guildId) return false;
  const gId = String(guildId).trim();
  const mode = currentConfig.restrictionMode || 'whitelist';

  if (mode === 'none' || mode === 'membership') {
    return true;
  }

  if (mode === 'blacklist') {
    const blacklist = currentConfig.blacklistGuildIds || [];
    return !blacklist.includes(gId);
  }

  // Default mode: 'whitelist'
  const whitelist = currentConfig.whitelistGuildIds || ['1515285801091731517'];
  return whitelist.includes(gId);
}

/**
 * Đánh giá quyền truy cập tổng thể (Kênh server chính + Chế độ Server + Role hợp lệ)
 * Lưu ý: Admin (ADMIN_ID) cần được bỏ qua trước khi gọi hàm này.
 *
 * @param {import('discord.js').Client} client
 * @param {{ userId: string, guildId?: string|null, channelId?: string|null, member?: any }} ctx
 * @returns {Promise<{ allowed: boolean, reason?: 'channel' | 'role' | 'membership' | 'guild' }>}
 */
async function evaluateAccess(client, { userId, guildId = null, channelId = null, member = null } = {}) {
  const mainGuildId = getMainGuildId();
  const channelLockActive = Boolean(currentConfig.channelRestrictionEnabled && currentConfig.allowedChannelId);
  const roleLockActive = Boolean(currentConfig.roleRestrictionEnabled && (currentConfig.allowedRoleIds || []).length > 0);

  // 1. Kiểm tra giới hạn 1 Kênh duy nhất trong Server chính (ưu tiên cao nhất khi bật và đã điền Channel ID)
  if (channelLockActive) {
    const inMainGuild = Boolean(guildId && mainGuildId && String(guildId) === String(mainGuildId));
    const inAllowedChannel = Boolean(channelId && String(channelId) === String(currentConfig.allowedChannelId));
    if (!inMainGuild || !inAllowedChannel) {
      return { allowed: false, reason: 'channel' };
    }
  } else {
    // Nếu không bật/chưa cấu hình khóa kênh -> áp dụng chế độ giới hạn máy chủ hiện hành
    const mode = currentConfig.restrictionMode || 'whitelist';
    if (mode === 'membership') {
      const isMember = await isUserInMainGuild(client, userId);
      if (!isMember) {
        return { allowed: false, reason: 'membership' };
      }
    } else if (mode !== 'none') {
      if (!guildId || !isGuildAllowed(guildId)) {
        return { allowed: false, reason: 'guild' };
      }
    }
  }

  // 2. Kiểm tra Role hợp lệ trong Server chính (hoạt động độc lập khi bật và đã điền Role ID)
  if (roleLockActive) {
    const hasRole = await hasAllowedRoleInMainGuild(client, userId, member, guildId);
    if (!hasRole) {
      return { allowed: false, reason: 'role' };
    }
  }

  return { allowed: true };
}

/**
 * Lấy danh sách Kênh & Role từ Server chính để hiển thị trên Dashboard
 */
async function getMainGuildResources(client, overrideGuildId = null) {
  const targetGuildId = normalizeSnowflake(overrideGuildId) || getMainGuildId();
  if (!client || !targetGuildId) {
    return {
      guild: null,
      channels: [],
      roles: [],
      botCanManagePermissions: false,
      error: 'Bot Discord chưa sẵn sàng hoặc chưa có ID Server chính.'
    };
  }

  try {
    let guild = client.guilds.cache.get(targetGuildId);
    if (!guild) {
      guild = await client.guilds.fetch(targetGuildId).catch(() => null);
    }
    if (!guild) {
      return {
        guild: null,
        channels: [],
        roles: [],
        botCanManagePermissions: false,
        error: `Không tìm thấy máy chủ có ID ${targetGuildId}. Hãy đảm bảo Bot đang ở trong máy chủ này.`
      };
    }

    const fetchedChannels = await guild.channels.fetch().catch(() => guild.channels.cache);
    const fetchedRoles = await guild.roles.fetch().catch(() => guild.roles.cache);

    const allowedChannelTypes = new Set([
      ChannelType.GuildText,
      ChannelType.GuildAnnouncement
    ]);

    const channels = Array.from(fetchedChannels.values())
      .filter(ch => ch && allowedChannelTypes.has(ch.type))
      .sort((a, b) => {
        const parentPosA = a.parent?.rawPosition ?? -1;
        const parentPosB = b.parent?.rawPosition ?? -1;
        if (parentPosA !== parentPosB) return parentPosA - parentPosB;
        return (a.rawPosition ?? 0) - (b.rawPosition ?? 0);
      })
      .map(ch => ({
        id: ch.id,
        name: ch.name,
        parentName: ch.parent?.name || '',
        type: ch.type
      }));

    const roles = Array.from(fetchedRoles.values())
      .filter(r => r && r.id !== guild.roles.everyone.id)
      .sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
      .map(r => ({
        id: r.id,
        name: r.name,
        color: r.hexColor && r.hexColor !== '#000000' ? r.hexColor : '#94a3b8',
        position: r.position ?? 0,
        managed: Boolean(r.managed)
      }));

    let botCanManagePermissions = false;
    try {
      const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
      if (me) {
        botCanManagePermissions =
          me.permissions.has(PermissionFlagsBits.Administrator) ||
          (me.permissions.has(PermissionFlagsBits.ManageChannels) && me.permissions.has(PermissionFlagsBits.ManageRoles));
      }
    } catch (e) {}

    return {
      guild: {
        id: guild.id,
        name: guild.name
      },
      channels,
      roles,
      botCanManagePermissions
    };
  } catch (err) {
    return {
      guild: null,
      channels: [],
      roles: [],
      botCanManagePermissions: false,
      error: err.message
    };
  }
}

/**
 * Tự động đồng bộ phân quyền (Permission Overwrites) trên kênh Discord của Server chính:
 * - @everyone: Chặn ViewChannel, ReadMessageHistory, SendMessages, UseApplicationCommands, Threads
 * - Các Role hợp lệ: Cho phép ViewChannel, ReadMessageHistory, SendMessages, UseApplicationCommands, EmbedLinks, AttachFiles
 * - Chính Bot: Cho phép đầy đủ quyền để không bị tự khóa
 */
async function syncMainChannelPermissions(client, options = {}) {
  const guildId = normalizeSnowflake(options.guildId) || getMainGuildId();
  const channelId = normalizeSnowflake(options.channelId !== undefined ? options.channelId : currentConfig.allowedChannelId);
  const roleIds = options.roleIds !== undefined
    ? normalizeIds(options.roleIds)
    : (currentConfig.allowedRoleIds || []);

  if (!client || !client.user) {
    throw new Error('Discord Bot chưa đăng nhập hoặc chưa sẵn sàng.');
  }
  if (!guildId) {
    throw new Error('Chưa cấu hình ID Server chính (mainGuildId).');
  }
  if (!channelId) {
    throw new Error('Chưa cấu hình Channel ID để khóa quyền.');
  }
  if (roleIds.length === 0) {
    throw new Error('Chưa có Role ID hợp lệ nào! Vui lòng thêm ít nhất 1 Role ID trước khi khóa kênh để tránh ẩn kênh với tất cả mọi người.');
  }

  let guild = client.guilds.cache.get(guildId);
  if (!guild) {
    guild = await client.guilds.fetch(guildId).catch(() => null);
  }
  if (!guild) {
    throw new Error(`Không tìm thấy Server chính ID \`${guildId}\`.`);
  }

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel) {
    throw new Error(`Không tìm thấy kênh ID \`${channelId}\` trong server **${guild.name}**.`);
  }
  if (!channel.permissionOverwrites || typeof channel.permissionOverwrites.set !== 'function') {
    throw new Error(`Kênh **#${channel.name}** không hỗ trợ thiết lập phân quyền kênh (vui lòng chọn kênh văn bản Text Channel).`);
  }

  const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const permsInChannel = me ? channel.permissionsFor(me) : null;
  const canEditPerms = Boolean(
    permsInChannel && (
      permsInChannel.has(PermissionFlagsBits.Administrator) ||
      (permsInChannel.has(PermissionFlagsBits.ViewChannel) && permsInChannel.has(PermissionFlagsBits.ManageRoles))
    )
  );
  if (!canEditPerms) {
    throw new Error('Bot thiếu quyền chỉnh sửa phân quyền kênh! Vui lòng cấp cho Bot quyền **Manage Roles (Quản lý quyền)** hoặc **Administrator** trong server chính.');
  }

  const fetchedRoles = await guild.roles.fetch().catch(() => guild.roles.cache);
  const validRoles = [];
  const missingRoleIds = [];
  for (const rId of roleIds) {
    if (rId === guild.roles.everyone.id) continue;
    const roleObj = fetchedRoles.get(rId);
    if (roleObj) {
      validRoles.push({ id: roleObj.id, name: roleObj.name });
    } else {
      missingRoleIds.push(rId);
    }
  }

  if (validRoles.length === 0) {
    throw new Error('Không tìm thấy Role hợp lệ nào tồn tại trong server chính. Vui lòng kiểm tra lại Role ID.');
  }

  const overwrites = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      deny: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
        PermissionFlagsBits.UseApplicationCommands
      ]
    },
    ...validRoles.map(r => ({
      id: r.id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.UseApplicationCommands,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles
      ]
    })),
    {
      id: client.user.id,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.UseApplicationCommands
      ]
    }
  ];

  await channel.permissionOverwrites.set(
    overwrites,
    'CheckStatsKingMC: Khóa kênh chỉ cho Role hợp lệ xem tin nhắn và chat'
  );

  return {
    success: true,
    guildId: guild.id,
    guildName: guild.name,
    channelId: channel.id,
    channelName: channel.name,
    appliedRoles: validRoles,
    missingRoleIds
  };
}

/**
 * Mở khóa lại quyền @everyone của kênh về mặc định của Server (trạng thái neutral)
 */
async function unlockMainChannelPermissions(client, options = {}) {
  const guildId = normalizeSnowflake(options.guildId) || getMainGuildId();
  const channelId = normalizeSnowflake(options.channelId !== undefined ? options.channelId : currentConfig.allowedChannelId);

  if (!client || !client.user) {
    throw new Error('Discord Bot chưa đăng nhập hoặc chưa sẵn sàng.');
  }
  if (!guildId || !channelId) {
    throw new Error('Chưa cấu hình ID Server chính hoặc Channel ID.');
  }

  let guild = client.guilds.cache.get(guildId);
  if (!guild) {
    guild = await client.guilds.fetch(guildId).catch(() => null);
  }
  if (!guild) {
    throw new Error(`Không tìm thấy Server chính ID \`${guildId}\`.`);
  }

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.permissionOverwrites) {
    throw new Error(`Không tìm thấy kênh văn bản ID \`${channelId}\` trong server **${guild.name}**.`);
  }

  const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const permsInChannel = me ? channel.permissionsFor(me) : null;
  const canEditPerms = Boolean(
    permsInChannel && (
      permsInChannel.has(PermissionFlagsBits.Administrator) ||
      (permsInChannel.has(PermissionFlagsBits.ViewChannel) && permsInChannel.has(PermissionFlagsBits.ManageRoles))
    )
  );
  if (!canEditPerms) {
    throw new Error('Bot thiếu quyền **Manage Roles (Quản lý quyền)** hoặc **Administrator** để mở khóa kênh.');
  }

  await channel.permissionOverwrites.edit(
    guild.roles.everyone.id,
    {
      ViewChannel: null,
      ReadMessageHistory: null,
      SendMessages: null,
      SendMessagesInThreads: null,
      CreatePublicThreads: null,
      CreatePrivateThreads: null,
      UseApplicationCommands: null
    },
    { reason: 'CheckStatsKingMC: Khôi phục quyền @everyone về mặc định server' }
  );

  return {
    success: true,
    guildId: guild.id,
    guildName: guild.name,
    channelId: channel.id,
    channelName: channel.name
  };
}

module.exports = {
  syncFromMongo,
  getDisplayMode() {
    return currentConfig.displayMode || 'text';
  },
  setDisplayMode(mode) {
    if (mode === 'text' || mode === 'image') {
      currentConfig.displayMode = mode;
      persistConfig();
    }
    return currentConfig.displayMode;
  },
  toggleDisplayMode() {
    currentConfig.displayMode = currentConfig.displayMode === 'image' ? 'text' : 'image';
    persistConfig();
    return currentConfig.displayMode;
  },
  isTrackerEnabled() {
    return currentConfig.trackerEnabled !== false;
  },
  setTrackerEnabled(enabled) {
    currentConfig.trackerEnabled = Boolean(enabled);
    persistConfig();
    return currentConfig.trackerEnabled;
  },
  getMaintenanceState() {
    const enabled = Boolean(currentConfig.isBotMaintenance);
    const message = typeof currentConfig.maintenanceMessage === 'string'
      ? currentConfig.maintenanceMessage
      : '';
    return {
      isBotMaintenance: enabled,
      maintenanceMessage: enabled
        ? (message || 'Hệ thống đang bảo trì, vui lòng quay lại sau.')
        : ''
    };
  },
  async setMaintenanceState(enabled, message = '') {
    currentConfig.isBotMaintenance = Boolean(enabled);
    currentConfig.maintenanceMessage = currentConfig.isBotMaintenance
      ? String(message || '').trim() || 'Hệ thống đang bảo trì, vui lòng quay lại sau.'
      : '';
    await persistConfig();
    return this.getMaintenanceState();
  },
  getRestrictionMode() {
    return currentConfig.restrictionMode || 'whitelist';
  },
  getMainGuildId,
  getWhitelistGuildIds() {
    return currentConfig.whitelistGuildIds || ['1515285801091731517'];
  },
  getBlacklistGuildIds() {
    return currentConfig.blacklistGuildIds || [];
  },
  getAllowedGuildId() {
    return currentConfig.whitelistGuildIds?.[0] || currentConfig.allowedGuildId || '1515285801091731517';
  },
  isChannelRestrictionEnabled() {
    return currentConfig.channelRestrictionEnabled !== false;
  },
  getAllowedChannelId() {
    return currentConfig.allowedChannelId || '';
  },
  isChannelRestrictionActive() {
    return Boolean(this.isChannelRestrictionEnabled() && this.getAllowedChannelId());
  },
  isRoleRestrictionEnabled() {
    return Boolean(currentConfig.roleRestrictionEnabled);
  },
  getAllowedRoleIds() {
    return currentConfig.allowedRoleIds || [];
  },
  isRoleRestrictionActive() {
    return Boolean(this.isRoleRestrictionEnabled() && this.getAllowedRoleIds().length > 0);
  },
  getDiscordInviteUrl() {
    return currentConfig.discordInviteUrl || 'https://discord.gg/apMrvJAPy';
  },
  getServerRestrictionName() {
    return currentConfig.serverRestrictionName || 'KZ Sì to';
  },
  isGuildAllowed,
  getGuildRestrictionConfig() {
    return {
      restrictionMode: currentConfig.restrictionMode || 'whitelist',
      mainGuildId: getMainGuildId(),
      whitelistGuildIds: currentConfig.whitelistGuildIds || ['1515285801091731517'],
      blacklistGuildIds: currentConfig.blacklistGuildIds || [],
      allowedGuildId: currentConfig.whitelistGuildIds?.[0] || currentConfig.allowedGuildId || '1515285801091731517',
      channelRestrictionEnabled: currentConfig.channelRestrictionEnabled !== false,
      allowedChannelId: currentConfig.allowedChannelId || '',
      roleRestrictionEnabled: Boolean(currentConfig.roleRestrictionEnabled),
      allowedRoleIds: currentConfig.allowedRoleIds || [],
      discordInviteUrl: currentConfig.discordInviteUrl || 'https://discord.gg/apMrvJAPy',
      serverRestrictionName: currentConfig.serverRestrictionName || 'KZ Sì to'
    };
  },
  updateGuildRestrictionConfig({
    restrictionMode,
    mainGuildId,
    whitelistGuildIds,
    blacklistGuildIds,
    allowedGuildId,
    channelRestrictionEnabled,
    allowedChannelId,
    roleRestrictionEnabled,
    allowedRoleIds,
    discordInviteUrl,
    serverRestrictionName
  } = {}) {
    if (restrictionMode && ['whitelist', 'blacklist', 'membership', 'none'].includes(restrictionMode)) {
      currentConfig.restrictionMode = restrictionMode;
    }
    if (mainGuildId !== undefined) {
      currentConfig.mainGuildId = normalizeSnowflake(mainGuildId);
    }
    if (whitelistGuildIds !== undefined) {
      currentConfig.whitelistGuildIds = normalizeIds(whitelistGuildIds);
      if (currentConfig.whitelistGuildIds.length > 0) {
        currentConfig.allowedGuildId = currentConfig.whitelistGuildIds[0];
        if (!currentConfig.mainGuildId) {
          currentConfig.mainGuildId = currentConfig.whitelistGuildIds[0];
        }
      }
    } else if (allowedGuildId !== undefined) {
      const normalized = normalizeIds(allowedGuildId);
      currentConfig.whitelistGuildIds = normalized;
      currentConfig.allowedGuildId = normalized[0] || '';
      if (!currentConfig.mainGuildId) {
        currentConfig.mainGuildId = normalized[0] || '';
      }
    }

    if (blacklistGuildIds !== undefined) {
      currentConfig.blacklistGuildIds = normalizeIds(blacklistGuildIds);
    }

    if (channelRestrictionEnabled !== undefined) {
      currentConfig.channelRestrictionEnabled = Boolean(channelRestrictionEnabled);
    }
    if (allowedChannelId !== undefined) {
      currentConfig.allowedChannelId = normalizeSnowflake(allowedChannelId);
    }
    if (roleRestrictionEnabled !== undefined) {
      currentConfig.roleRestrictionEnabled = Boolean(roleRestrictionEnabled);
    }
    if (allowedRoleIds !== undefined) {
      currentConfig.allowedRoleIds = normalizeIds(allowedRoleIds);
    }

    if (discordInviteUrl !== undefined) {
      currentConfig.discordInviteUrl = String(discordInviteUrl).trim();
    }
    if (serverRestrictionName !== undefined) {
      currentConfig.serverRestrictionName = String(serverRestrictionName).trim();
    }

    clearAccessCaches();
    persistConfig();
    return this.getGuildRestrictionConfig();
  },
  normalizeSnowflake,
  normalizeIds,
  isUserInMainGuild,
  hasAllowedRoleInMainGuild,
  evaluateAccess,
  getMainGuildResources,
  syncMainChannelPermissions,
  unlockMainChannelPermissions,
  createRestrictionPayload,
  createMemberRestrictionPayload,
  createChannelRestrictionPayload,
  createRoleRestrictionPayload
};
