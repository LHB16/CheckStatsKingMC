import React, { useState, useEffect } from 'react';
import { 
  MessageSquare, 
  Users, 
  Copy, 
  Check, 
  Search, 
  RefreshCw, 
  Calendar,
  Shield,
  ShieldCheck,
  ShieldAlert,
  ShieldOff,
  Server,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Link2,
  Save,
  CheckCircle2,
  ExternalLink,
  AlertCircle,
  Plus,
  Ban,
  UserCheck,
  Hash,
  KeyRound,
  Lock,
  Unlock,
  Info,
  X
} from 'lucide-react';
import { api } from '../api';

export default function GuildsPage() {
  const [guilds, setGuilds] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [copiedId, setCopiedId] = useState(null);

  // Cấu hình Whitelist, Blacklist, Kênh & Role server chính
  const [config, setConfig] = useState({
    restrictionMode: 'whitelist', // 'whitelist' | 'blacklist' | 'membership' | 'none'
    mainGuildId: '1515285801091731517',
    whitelistGuildIds: ['1515285801091731517'],
    blacklistGuildIds: [],
    channelRestrictionEnabled: true,
    allowedChannelId: '',
    roleRestrictionEnabled: false,
    allowedRoleIds: [],
    discordInviteUrl: 'https://discord.gg/apMrvJAPy',
    serverRestrictionName: 'KZ Sì to'
  });
  const [configLoading, setConfigLoading] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState(null);

  // Text tạm để chỉnh sửa ID ngăn cách bởi dấu phẩy
  const [whitelistInput, setWhitelistInput] = useState('1515285801091731517');
  const [blacklistInput, setBlacklistInput] = useState('');
  const [allowedRolesInput, setAllowedRolesInput] = useState('');

  // Dữ liệu Kênh & Role tải từ Server chính
  const [mainResources, setMainResources] = useState({
    guild: null,
    channels: [],
    roles: [],
    botCanManagePermissions: false,
    error: ''
  });
  const [resourcesLoading, setResourcesLoading] = useState(false);
  const [permSyncing, setPermSyncing] = useState(false);
  const [permNotice, setPermNotice] = useState(null); // { type: 'success' | 'error', text: string }

  // Phân trang: 25 server 1 trang
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 25;

  const fetchGuilds = async () => {
    setLoading(true);
    try {
      const res = await api.getGuilds();
      setGuilds(res.data || []);
    } catch (err) {
      console.error('Lỗi tải danh sách server Discord:', err.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchMainResources = async (targetGuildId = '') => {
    setResourcesLoading(true);
    try {
      const res = await api.getMainGuildResources(targetGuildId);
      if (res.data) {
        setMainResources({
          guild: res.data.guild || null,
          channels: res.data.channels || [],
          roles: res.data.roles || [],
          botCanManagePermissions: Boolean(res.data.botCanManagePermissions),
          error: res.data.error || ''
        });
      }
    } catch (err) {
      setMainResources(prev => ({ ...prev, error: err.message || 'Không thể tải danh sách kênh & role.' }));
    } finally {
      setResourcesLoading(false);
    }
  };

  const fetchConfig = async () => {
    setConfigLoading(true);
    try {
      const res = await api.getGuildsConfig();
      if (res.data) {
        const wl = res.data.whitelistGuildIds || (res.data.allowedGuildId ? [res.data.allowedGuildId] : ['1515285801091731517']);
        const bl = res.data.blacklistGuildIds || [];
        const roles = res.data.allowedRoleIds || [];
        const resolvedMainId = res.data.mainGuildId || wl[0] || '1515285801091731517';
        setConfig({
          restrictionMode: res.data.restrictionMode || 'whitelist',
          mainGuildId: resolvedMainId,
          whitelistGuildIds: wl,
          blacklistGuildIds: bl,
          channelRestrictionEnabled: res.data.channelRestrictionEnabled !== false,
          allowedChannelId: res.data.allowedChannelId || '',
          roleRestrictionEnabled: Boolean(res.data.roleRestrictionEnabled),
          allowedRoleIds: roles,
          discordInviteUrl: res.data.discordInviteUrl || 'https://discord.gg/apMrvJAPy',
          serverRestrictionName: res.data.serverRestrictionName || 'KZ Sì to'
        });
        setWhitelistInput(wl.join(', '));
        setBlacklistInput(bl.join(', '));
        setAllowedRolesInput(roles.join(', '));
        fetchMainResources(resolvedMainId);
      }
    } catch (err) {
      console.warn('Lỗi tải cấu hình giới hạn máy chủ:', err.message);
    } finally {
      setConfigLoading(false);
    }
  };

  useEffect(() => {
    fetchGuilds();
    fetchConfig();
  }, []);

  const parseIdList = (raw) =>
    Array.from(new Set(String(raw || '').split(/[,;\s]+/).map(id => id.trim()).filter(Boolean)));

  const handleToggleAllowedRole = (roleId) => {
    const current = parseIdList(allowedRolesInput);
    const next = current.includes(roleId)
      ? current.filter(id => id !== roleId)
      : [...current, roleId];
    setAllowedRolesInput(next.join(', '));
    setConfig(prev => ({ ...prev, allowedRoleIds: next }));
  };

  const handleSyncChannelPermissions = async () => {
    setPermSyncing(true);
    setPermNotice(null);
    const parsedRoles = parseIdList(allowedRolesInput);
    try {
      const res = await api.syncMainChannelPermissions({
        guildId: config.mainGuildId,
        channelId: config.allowedChannelId,
        roleIds: parsedRoles
      });
      setPermNotice({
        type: 'success',
        text: res.message || 'Đã khóa quyền kênh thành công!'
      });
    } catch (err) {
      setPermNotice({
        type: 'error',
        text: err.message || 'Không thể đồng bộ khóa quyền kênh.'
      });
    } finally {
      setPermSyncing(false);
    }
  };

  const handleUnlockChannelPermissions = async () => {
    setPermSyncing(true);
    setPermNotice(null);
    try {
      const res = await api.unlockMainChannelPermissions({
        guildId: config.mainGuildId,
        channelId: config.allowedChannelId
      });
      setPermNotice({
        type: 'success',
        text: res.message || 'Đã mở khóa quyền kênh về mặc định server!'
      });
    } catch (err) {
      setPermNotice({
        type: 'error',
        text: err.message || 'Không thể mở khóa quyền kênh.'
      });
    } finally {
      setPermSyncing(false);
    }
  };

  const handleSaveConfig = async (e) => {
    if (e) e.preventDefault();
    setSavingConfig(true);
    setSaveError(null);
    setSaveSuccess(false);

    const parsedWhitelist = parseIdList(whitelistInput);
    const parsedBlacklist = parseIdList(blacklistInput);
    const parsedAllowedRoles = parseIdList(allowedRolesInput);

    const payload = {
      ...config,
      allowedChannelId: String(config.allowedChannelId || '').trim(),
      whitelistGuildIds: parsedWhitelist,
      blacklistGuildIds: parsedBlacklist,
      allowedRoleIds: parsedAllowedRoles
    };

    try {
      const res = await api.saveGuildsConfig(payload);
      if (res.data) {
        setConfig(res.data);
        setWhitelistInput((res.data.whitelistGuildIds || []).join(', '));
        setBlacklistInput((res.data.blacklistGuildIds || []).join(', '));
        setAllowedRolesInput((res.data.allowedRoleIds || []).join(', '));
      }
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 3000);
    } catch (err) {
      setSaveError(err.message || 'Lỗi khi lưu cấu hình');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleToggleWhitelist = async (guildId) => {
    const isWhitelisted = (config.whitelistGuildIds || []).includes(guildId);
    const newWhitelist = isWhitelisted
      ? config.whitelistGuildIds.filter(id => id !== guildId)
      : [...(config.whitelistGuildIds || []), guildId];
    const newBlacklist = isWhitelisted
      ? (config.blacklistGuildIds || [])
      : (config.blacklistGuildIds || []).filter(id => id !== guildId);

    const newConfig = {
      ...config,
      whitelistGuildIds: newWhitelist,
      blacklistGuildIds: newBlacklist
    };
    setConfig(newConfig);
    setWhitelistInput(newWhitelist.join(', '));
    setBlacklistInput(newBlacklist.join(', '));

    try {
      await api.saveGuildsConfig(newConfig);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2000);
    } catch (err) {
      setSaveError(err.message);
    }
  };

  const handleToggleBlacklist = async (guildId) => {
    const isBlacklisted = (config.blacklistGuildIds || []).includes(guildId);
    const newBlacklist = isBlacklisted
      ? config.blacklistGuildIds.filter(id => id !== guildId)
      : [...(config.blacklistGuildIds || []), guildId];
    const newWhitelist = isBlacklisted
      ? (config.whitelistGuildIds || [])
      : (config.whitelistGuildIds || []).filter(id => id !== guildId);

    const newConfig = {
      ...config,
      whitelistGuildIds: newWhitelist,
      blacklistGuildIds: newBlacklist
    };
    setConfig(newConfig);
    setWhitelistInput(newWhitelist.join(', '));
    setBlacklistInput(newBlacklist.join(', '));

    try {
      await api.saveGuildsConfig(newConfig);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2000);
    } catch (err) {
      setSaveError(err.message);
    }
  };

  const isGuildAllowed = (guildId) => {
    if (config.restrictionMode === 'none' || config.restrictionMode === 'membership') return true;
    if (config.restrictionMode === 'blacklist') {
      return !(config.blacklistGuildIds || []).includes(guildId);
    }
    return (config.whitelistGuildIds || []).includes(guildId);
  };

  const handleCopyId = (id) => {
    navigator.clipboard.writeText(id);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleSearchChange = (e) => {
    setSearchTerm(e.target.value);
    setCurrentPage(1);
  };

  const filteredGuilds = guilds.filter(g => 
    (g.name || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
    (g.guildId || '').includes(searchTerm)
  );

  const totalMembers = guilds.reduce((acc, cur) => acc + (cur.memberCount || 0), 0);

  const totalPages = Math.ceil(filteredGuilds.length / pageSize) || 1;
  const validPage = Math.min(Math.max(1, currentPage), totalPages);
  const startIndex = (validPage - 1) * pageSize;
  const paginatedGuilds = filteredGuilds.slice(startIndex, startIndex + pageSize);

  return (
    <div className="space-y-6">
      {/* Action Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900/60 border border-slate-800 rounded-2xl p-5">
        <div>
          <h2 className="text-base font-bold text-white flex items-center gap-2">
            <MessageSquare className="w-4 h-4 text-indigo-400" strokeWidth={1.75} />
            <span>Quản Lý Máy Chủ Discord & Phân Quyền</span>
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Quản lý chế độ Whitelist (danh sách trắng) & Blacklist (danh sách đen) cho Bot hoạt động đa máy chủ.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="text-right hidden sm:block">
            <span className="text-xs text-slate-400">Tổng thành viên tiếp cận</span>
            <p className="text-sm font-bold text-white font-mono">{totalMembers.toLocaleString()}</p>
          </div>

          <button
            onClick={() => { fetchGuilds(); fetchConfig(); }}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 transition-all cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5 text-slate-400" strokeWidth={1.75} />
            <span>Đồng bộ từ Discord</span>
          </button>
        </div>
      </div>

      {/* Cấu Hình Whitelist & Blacklist Máy Chủ */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 relative overflow-hidden space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-800/80">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
              <Shield className="w-5 h-5" strokeWidth={1.75} />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Chế Độ Giới Hạn Máy Chủ (Access Control)</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Thiết lập quy tắc máy chủ cho phép nhận lệnh. Khi dùng ngoài phạm vi, bot sẽ tự động gửi link mời.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {saveSuccess && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs font-medium">
                <CheckCircle2 className="w-4 h-4" strokeWidth={1.75} />
                <span>Đã lưu thành công!</span>
              </div>
            )}
            {saveError && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs font-medium">
                <AlertCircle className="w-4 h-4" strokeWidth={1.75} />
                <span>{saveError}</span>
              </div>
            )}
          </div>
        </div>

        {/* 4 Chế Độ Hoạt Động */}
        <div>
          <label className="text-xs font-semibold text-slate-300 block mb-2">Chọn chế độ kiểm soát:</label>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={() => setConfig({ ...config, restrictionMode: 'whitelist' })}
              className={`flex items-start gap-3 p-3 rounded-xl border text-left transition-all cursor-pointer ${
                config.restrictionMode === 'whitelist'
                  ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300 ring-1 ring-emerald-500/30'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
              }`}
            >
              <ShieldCheck className="w-5 h-5 mt-0.5 text-emerald-400 flex-shrink-0" strokeWidth={1.75} />
              <div>
                <p className="text-xs font-bold text-white">Chỉ Whitelist</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Chỉ các máy chủ trong Danh sách trắng mới được dùng bot. Server khác bị chặn kèm link mời.
                </p>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setConfig({ ...config, restrictionMode: 'blacklist' })}
              className={`flex items-start gap-3 p-3 rounded-xl border text-left transition-all cursor-pointer ${
                config.restrictionMode === 'blacklist'
                  ? 'bg-rose-500/10 border-rose-500/40 text-rose-300 ring-1 ring-rose-500/30'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
              }`}
            >
              <ShieldAlert className="w-5 h-5 mt-0.5 text-rose-400 flex-shrink-0" strokeWidth={1.75} />
              <div>
                <p className="text-xs font-bold text-white">Chặn Blacklist</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Cho phép tất cả server, TRỪ các server bị đưa vào Danh sách đen.
                </p>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setConfig({ ...config, restrictionMode: 'membership' })}
              className={`flex items-start gap-3 p-3 rounded-xl border text-left transition-all cursor-pointer ${
                config.restrictionMode === 'membership'
                  ? 'bg-blue-500/10 border-blue-500/40 text-blue-300 ring-1 ring-blue-500/30'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
              }`}
            >
              <UserCheck className="w-5 h-5 mt-0.5 text-blue-400 flex-shrink-0" strokeWidth={1.75} />
              <div>
                <p className="text-xs font-bold text-white">Vào Server Chính</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Dùng ở mọi server & DM, nhưng người dùng phải là thành viên của Server chính.
                </p>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setConfig({ ...config, restrictionMode: 'none' })}
              className={`flex items-start gap-3 p-3 rounded-xl border text-left transition-all cursor-pointer ${
                config.restrictionMode === 'none'
                  ? 'bg-indigo-500/10 border-indigo-500/40 text-indigo-300 ring-1 ring-indigo-500/30'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
              }`}
            >
              <ShieldOff className="w-5 h-5 mt-0.5 text-indigo-400 flex-shrink-0" strokeWidth={1.75} />
              <div>
                <p className="text-xs font-bold text-white">Mở Tự Do (Tất Cả)</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Không áp dụng giới hạn, bất kỳ ai ở bất kỳ máy chủ nào cũng dùng được.
                </p>
              </div>
            </button>
          </div>
        </div>

        <form onSubmit={handleSaveConfig} className="space-y-4 pt-2">
          {/* Thông tin Link Mời, Tên Máy Chủ & ID Server Chính */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
                <Link2 className="w-3.5 h-3.5 text-indigo-400" strokeWidth={1.75} />
                <span>Link Mời Server (Gửi khi bị chặn)</span>
              </label>
              <div className="relative">
                <input
                  type="url"
                  value={config.discordInviteUrl}
                  onChange={(e) => setConfig({ ...config, discordInviteUrl: e.target.value })}
                  placeholder="https://discord.gg/apMrvJAPy"
                  required
                  className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-indigo-500 transition-all"
                />
                {config.discordInviteUrl && (
                  <a
                    href={config.discordInviteUrl}
                    target="_blank"
                    rel="noreferrer"
                    title="Mở link thử nghiệm"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-indigo-400 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.75} />
                  </a>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-indigo-400" strokeWidth={1.75} />
                <span>Tên Server Chính Hiển Thị</span>
              </label>
              <input
                type="text"
                value={config.serverRestrictionName}
                onChange={(e) => setConfig({ ...config, serverRestrictionName: e.target.value })}
                placeholder="KZ Sì to"
                required
                className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs focus:outline-none focus:border-indigo-500 transition-all"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-blue-400 flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-blue-400" strokeWidth={1.75} />
                <span>ID Server Chính (Membership)</span>
              </label>
              <input
                type="text"
                value={config.mainGuildId || ''}
                onChange={(e) => setConfig({ ...config, mainGuildId: e.target.value.trim() })}
                placeholder="1515285801091731517"
                className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-blue-500 transition-all"
              />
            </div>
          </div>

          {/* Ô Nhập Danh Sách Whitelist & Blacklist */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Whitelist Input */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-emerald-400 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Danh Sách ID Whitelist (Cách nhau bởi dấu phẩy)</span>
                </label>
                <span className="text-[11px] font-mono text-slate-400">
                  {(config.whitelistGuildIds || []).length} server
                </span>
              </div>
              <textarea
                rows={2}
                value={whitelistInput}
                onChange={(e) => setWhitelistInput(e.target.value)}
                placeholder="1515285801091731517, 1325097222152519751"
                className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-emerald-500 transition-all resize-none"
              />
            </div>

            {/* Blacklist Input */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-rose-400 flex items-center gap-1.5">
                  <ShieldAlert className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Danh Sách ID Blacklist (Cách nhau bởi dấu phẩy)</span>
                </label>
                <span className="text-[11px] font-mono text-slate-400">
                  {(config.blacklistGuildIds || []).length} server
                </span>
              </div>
              <textarea
                rows={2}
                value={blacklistInput}
                onChange={(e) => setBlacklistInput(e.target.value)}
                placeholder="Nhập ID các server muốn cấm hoạt động..."
                className="w-full px-3.5 py-2 bg-slate-950 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-rose-500 transition-all resize-none"
              />
            </div>
          </div>

          {/* Giới Hạn 1 Kênh & Role Hợp Lệ Trong Server Chính */}
          <div className="pt-3 border-t border-slate-800/80 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-amber-400" strokeWidth={1.75} />
                <div>
                  <h4 className="text-xs font-bold text-white">
                    Giới Hạn 1 Kênh & Role Hợp Lệ (Server Chính)
                  </h4>
                  <p className="text-[11px] text-slate-400">
                    Bật/tắt độc lập Channel ID và Role ID. Khi khóa kênh đang áp dụng, lệnh tiền tố <code className="text-slate-300">?</code> sẽ im lặng hoàn toàn (kể cả kênh đúng); mọi Slash Command <code className="text-slate-300">/</code> trả lời riêng tư.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => fetchMainResources(config.mainGuildId)}
                disabled={resourcesLoading}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-[11px] font-medium border border-slate-700 transition-all cursor-pointer self-start sm:self-auto"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-slate-400 ${resourcesLoading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
                <span>Tải Kênh & Role từ Server Chính</span>
              </button>
            </div>

            {mainResources.error && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px]">
                <AlertCircle className="w-4 h-4 flex-shrink-0" strokeWidth={1.75} />
                <span>{mainResources.error} (Bạn vẫn có thể nhập thủ công Channel ID / Role ID bên dưới.)</span>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Khối 1: Channel ID */}
              <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Hash className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
                    <span className="text-xs font-bold text-white">Giới Hạn 1 Kênh (Channel ID)</span>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={config.channelRestrictionEnabled}
                    onClick={() => setConfig(prev => ({ ...prev, channelRestrictionEnabled: !prev.channelRestrictionEnabled }))}
                    className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors cursor-pointer ${
                      config.channelRestrictionEnabled ? 'bg-emerald-500' : 'bg-slate-700'
                    }`}
                    title="Bật/tắt giới hạn 1 kênh"
                  >
                    <span
                      className="inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform"
                      style={{ transform: config.channelRestrictionEnabled ? 'translateX(18px)' : 'translateX(3px)' }}
                    />
                  </button>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  {!config.channelRestrictionEnabled ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-slate-400 text-[10px] font-semibold">
                      Đang TẮT
                    </span>
                  ) : String(config.allowedChannelId || '').trim() ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-[10px] font-semibold">
                      <CheckCircle2 className="w-3 h-3" strokeWidth={1.75} />
                      Đang BẬT • Áp dụng
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px] font-semibold">
                      <Info className="w-3 h-3" strokeWidth={1.75} />
                      Đang BẬT • Chưa điền ID (chưa chặn)
                    </span>
                  )}
                </div>

                {mainResources.channels.length > 0 && (
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">
                      Chọn nhanh kênh từ {mainResources.guild?.name || 'Server chính'}:
                    </label>
                    <select
                      value={config.allowedChannelId || ''}
                      onChange={(e) => setConfig(prev => ({ ...prev, allowedChannelId: e.target.value }))}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-800 rounded-xl text-slate-200 text-xs focus:outline-none focus:border-emerald-500 transition-all"
                    >
                      <option value="">-- Để trống (chưa giới hạn kênh) --</option>
                      {mainResources.channels.map(ch => (
                        <option key={ch.id} value={ch.id}>
                          #{ch.name}{ch.parentName ? ` (${ch.parentName})` : ''} — {ch.id}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="space-y-1">
                  <label className="text-[11px] text-slate-400 block">Channel ID (có thể để trống):</label>
                  <div className="relative">
                    <input
                      type="text"
                      value={config.allowedChannelId || ''}
                      onChange={(e) => setConfig(prev => ({ ...prev, allowedChannelId: e.target.value.trim() }))}
                      placeholder="Nhập Channel ID trong Server chính..."
                      className="w-full px-3 py-2 pr-8 bg-slate-900 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-emerald-500 transition-all"
                    />
                    {config.allowedChannelId && (
                      <button
                        type="button"
                        onClick={() => setConfig(prev => ({ ...prev, allowedChannelId: '' }))}
                        title="Xóa trống Channel ID"
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-rose-400 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" strokeWidth={1.75} />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Khối 2: Role ID */}
              <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-indigo-400" strokeWidth={1.75} />
                    <span className="text-xs font-bold text-white">Giới Hạn Role Hợp Lệ (Role ID)</span>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={config.roleRestrictionEnabled}
                    onClick={() => setConfig(prev => ({ ...prev, roleRestrictionEnabled: !prev.roleRestrictionEnabled }))}
                    className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors cursor-pointer ${
                      config.roleRestrictionEnabled ? 'bg-indigo-500' : 'bg-slate-700'
                    }`}
                    title="Bật/tắt giới hạn Role"
                  >
                    <span
                      className="inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform"
                      style={{ transform: config.roleRestrictionEnabled ? 'translateX(18px)' : 'translateX(3px)' }}
                    />
                  </button>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  {!config.roleRestrictionEnabled ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-slate-400 text-[10px] font-semibold">
                      Đang TẮT
                    </span>
                  ) : parseIdList(allowedRolesInput).length > 0 ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 text-[10px] font-semibold">
                      <CheckCircle2 className="w-3 h-3" strokeWidth={1.75} />
                      Đang BẬT • {parseIdList(allowedRolesInput).length} role
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px] font-semibold">
                      <Info className="w-3 h-3" strokeWidth={1.75} />
                      Đang BẬT • Chưa chọn Role (chưa chặn)
                    </span>
                  )}
                </div>

                {mainResources.roles.length > 0 && (
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400 block">Chọn nhanh Role hợp lệ (bấm để chọn/bỏ):</label>
                    <div className="max-h-24 overflow-y-auto flex flex-wrap gap-1.5 p-2 rounded-xl bg-slate-900 border border-slate-800">
                      {mainResources.roles.filter(r => !r.managed).map(role => {
                        const selected = parseIdList(allowedRolesInput).includes(role.id);
                        return (
                          <button
                            key={role.id}
                            type="button"
                            onClick={() => handleToggleAllowedRole(role.id)}
                            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                              selected
                                ? 'bg-indigo-500/20 border-indigo-400/50 text-white'
                                : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                            }`}
                          >
                            <span
                              className="w-2 h-2 rounded-full flex-shrink-0"
                              style={{ backgroundColor: role.color || '#94a3b8' }}
                            />
                            <span>{role.name}</span>
                            {selected && <Check className="w-3 h-3 text-indigo-300" strokeWidth={2} />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-1">
                  <label className="text-[11px] text-slate-400 block">
                    Danh sách Role ID (cách nhau bởi dấu phẩy, có thể để trống):
                  </label>
                  <textarea
                    rows={2}
                    value={allowedRolesInput}
                    onChange={(e) => {
                      setAllowedRolesInput(e.target.value);
                      setConfig(prev => ({ ...prev, allowedRoleIds: parseIdList(e.target.value) }));
                    }}
                    placeholder="Nhập các Role ID được phép dùng bot & xem kênh..."
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-800 rounded-xl text-slate-200 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-indigo-500 transition-all resize-none"
                  />
                </div>
              </div>
            </div>

            {/* Thanh Đồng Bộ Khóa Quyền Xem & Chat Trên Kênh Discord */}
            <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/90 flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                  <Shield className="w-3.5 h-3.5 text-indigo-400" strokeWidth={1.75} />
                  <span>Đồng Bộ Khóa Quyền Kênh Discord (Chỉ Role hợp lệ xem tin nhắn & chat)</span>
                </p>
                <p className="text-[11px] text-slate-400">
                  Ẩn kênh với <code className="text-slate-300">@everyone</code> và chỉ cấp quyền xem/đọc lịch sử/chat cho các Role hợp lệ + Bot. Yêu cầu Bot có quyền <strong className="text-slate-300">Manage Roles</strong> hoặc <strong className="text-slate-300">Administrator</strong>.
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
                <button
                  type="button"
                  onClick={handleSyncChannelPermissions}
                  disabled={permSyncing || !String(config.allowedChannelId || '').trim() || parseIdList(allowedRolesInput).length === 0}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-semibold border border-amber-500/40 disabled:border-slate-700 transition-all cursor-pointer"
                >
                  <Lock className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>{permSyncing ? 'Đang đồng bộ...' : 'Khóa Kênh Theo Role'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleUnlockChannelPermissions}
                  disabled={permSyncing || !String(config.allowedChannelId || '').trim()}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs font-medium border border-slate-700 transition-all cursor-pointer"
                >
                  <Unlock className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Mở Khóa Kênh</span>
                </button>
              </div>
            </div>

            {permNotice && (
              <div
                className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl border text-xs ${
                  permNotice.type === 'success'
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}
              >
                {permNotice.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" strokeWidth={1.75} />
                ) : (
                  <AlertCircle className="w-4 h-4 flex-shrink-0" strokeWidth={1.75} />
                )}
                <span>{permNotice.text}</span>
              </div>
            )}
          </div>

          <div className="flex justify-end pt-1">
            <button
              type="submit"
              disabled={savingConfig || configLoading}
              className="flex items-center gap-1.5 px-5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-900 disabled:opacity-50 text-white text-xs font-semibold rounded-xl border border-indigo-500 shadow-sm transition-all cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>{savingConfig ? 'Đang lưu cấu hình...' : 'Lưu Thay Đổi'}</span>
            </button>
          </div>
        </form>
      </div>

      {/* Search Input Bar */}
      <div className="flex items-center gap-3">
        <div className="relative flex-1 max-w-md">
          <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
            <Search className="w-4 h-4" strokeWidth={1.75} />
          </div>
          <input
            type="text"
            value={searchTerm}
            onChange={handleSearchChange}
            placeholder="Tìm theo tên server hoặc Guild ID..."
            className="w-full pl-10 pr-4 py-2 bg-slate-900 border border-slate-800 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-indigo-500 transition-all"
          />
        </div>
        <span className="text-xs text-slate-400 font-mono">
          Hiển thị: <strong>{filteredGuilds.length}</strong> máy chủ (25/trang)
        </span>
      </div>

      {/* Grid of Guilds */}
      {loading ? (
        <div className="p-12 text-center text-slate-500 text-sm">
          <span className="inline-block w-6 h-6 border-2 border-indigo-500/30 border-t-indigo-500 rounded-full animate-spin mb-2" />
          <p>Đang tải danh sách server...</p>
        </div>
      ) : filteredGuilds.length === 0 ? (
        <div className="p-12 text-center bg-slate-900/40 border border-slate-800 rounded-2xl">
          <Server className="w-10 h-10 text-slate-600 mx-auto mb-3" strokeWidth={1.75} />
          <h3 className="text-sm font-semibold text-slate-300">Không tìm thấy máy chủ nào</h3>
          <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
            {searchTerm ? 'Không có server nào khớp với từ khóa tìm kiếm.' : 'Bot chưa tham gia server Discord nào hoặc chưa khởi động bot.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {paginatedGuilds.map((guild) => {
              const isCopied = copiedId === guild.guildId;
              const isWhitelisted = (config.whitelistGuildIds || []).includes(guild.guildId);
              const isBlacklisted = (config.blacklistGuildIds || []).includes(guild.guildId);
              const allowed = isGuildAllowed(guild.guildId);

              return (
                <div
                  key={guild.guildId}
                  className={`bg-slate-900/70 border rounded-2xl p-5 transition-all flex flex-col justify-between ${
                    allowed
                      ? 'border-slate-800 hover:border-slate-700'
                      : 'border-rose-950/60 bg-slate-950/40 opacity-80'
                  }`}
                >
                  <div>
                    <div className="flex items-start gap-3.5 mb-3">
                      {guild.iconUrl ? (
                        <img
                          src={guild.iconUrl}
                          alt={guild.name}
                          className="w-12 h-12 rounded-2xl bg-slate-800 border border-slate-700 object-cover flex-shrink-0"
                        />
                      ) : (
                        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-600 to-purple-600 text-white font-bold flex items-center justify-center text-base flex-shrink-0 shadow-md">
                          {guild.name ? guild.name.substring(0, 2).toUpperCase() : 'DC'}
                        </div>
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h3 className="font-bold text-white text-sm tracking-tight truncate" title={guild.name}>
                            {guild.name}
                          </h3>
                        </div>

                        {/* Badges Phân Loại */}
                        <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                          {config.mainGuildId === guild.guildId && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/10 border border-blue-500/30 text-blue-400 text-[10px] font-semibold">
                              <UserCheck className="w-3 h-3" strokeWidth={1.75} />
                              <span>Server Chính</span>
                            </span>
                          )}
                          {isWhitelisted && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-[10px] font-semibold">
                              <ShieldCheck className="w-3 h-3" strokeWidth={1.75} />
                              <span>Whitelist</span>
                            </span>
                          )}
                          {isBlacklisted && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/10 border border-rose-500/20 text-rose-400 text-[10px] font-semibold">
                              <Ban className="w-3 h-3" strokeWidth={1.75} />
                              <span>Blacklist</span>
                            </span>
                          )}
                          {config.restrictionMode === 'membership' ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/10 border border-blue-500/20 text-blue-300 text-[10px]">
                              <UserCheck className="w-3 h-3" strokeWidth={1.75} />
                              <span>Yêu Cầu TV Chính</span>
                            </span>
                          ) : allowed ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/10 border border-indigo-500/20 text-indigo-300 text-[10px]">
                              <Check className="w-3 h-3" strokeWidth={1.75} />
                              <span>Được Dùng Bot</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/10 border border-rose-500/20 text-rose-400 text-[10px]">
                              <ShieldAlert className="w-3 h-3" strokeWidth={1.75} />
                              <span>Bị Chặn</span>
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1 mt-1.5">
                          <span className="text-[11px] font-mono text-slate-400 truncate max-w-[140px]">
                            {guild.guildId}
                          </span>
                          <button
                            onClick={() => handleCopyId(guild.guildId)}
                            title="Sao chép Guild ID"
                            className="p-1 rounded hover:bg-slate-800 text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                          >
                            {isCopied ? (
                              <Check className="w-3 h-3 text-emerald-400" strokeWidth={1.75} />
                            ) : (
                              <Copy className="w-3 h-3" strokeWidth={1.75} />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2 py-3 border-t border-slate-800/60 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400 flex items-center gap-1.5">
                          <Users className="w-3.5 h-3.5 text-slate-500" strokeWidth={1.75} />
                          <span>Thành viên:</span>
                        </span>
                        <span className="font-mono font-semibold text-slate-200">
                          {(guild.memberCount || 0).toLocaleString()}
                        </span>
                      </div>

                      {guild.joinedAt && (
                        <div className="flex items-center justify-between">
                          <span className="text-slate-400 flex items-center gap-1.5">
                            <Calendar className="w-3.5 h-3.5 text-slate-500" strokeWidth={1.75} />
                            <span>Tham gia:</span>
                          </span>
                          <span className="text-slate-400 text-[11px] font-mono">
                            {new Date(guild.joinedAt).toLocaleDateString('vi-VN')}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Quick Action Buttons: Whitelist / Blacklist toggle */}
                  <div className="mt-3 pt-3 border-t border-slate-800/40 flex items-center justify-between gap-1.5 text-xs flex-wrap">
                    <button
                      onClick={() => handleToggleWhitelist(guild.guildId)}
                      className={`flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                        isWhitelisted
                          ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/30'
                          : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300'
                      }`}
                    >
                      <Plus className="w-3 h-3" strokeWidth={1.75} />
                      <span>{isWhitelisted ? 'Bỏ Whitelist' : '+ Whitelist'}</span>
                    </button>

                    {config.mainGuildId !== guild.guildId && (
                      <button
                        onClick={async () => {
                          const newConfig = { ...config, mainGuildId: guild.guildId };
                          setConfig(newConfig);
                          try {
                            await api.saveGuildsConfig(newConfig);
                            fetchMainResources(guild.guildId);
                            setSaveSuccess(true);
                            setTimeout(() => setSaveSuccess(false), 2000);
                          } catch (err) {
                            setSaveError(err.message);
                          }
                        }}
                        className="flex items-center gap-1 px-2 py-1 rounded-lg border border-blue-500/30 bg-blue-500/10 hover:bg-blue-500/20 text-blue-300 text-[11px] font-medium transition-all cursor-pointer"
                        title="Đặt server này làm Server Discord chính"
                      >
                        <UserCheck className="w-3 h-3" strokeWidth={1.75} />
                        <span>Làm SV Chính</span>
                      </button>
                    )}

                    <button
                      onClick={() => handleToggleBlacklist(guild.guildId)}
                      className={`flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                        isBlacklisted
                          ? 'bg-rose-500/20 border-rose-500/40 text-rose-300 hover:bg-rose-500/30'
                          : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300'
                      }`}
                    >
                      <Ban className="w-3 h-3" strokeWidth={1.75} />
                      <span>{isBlacklisted ? 'Bỏ Blacklist' : '+ Blacklist'}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Thanh phân trang: 25 server / trang */}
          {filteredGuilds.length > pageSize && (
            <div className="p-4 rounded-2xl border border-slate-800 bg-slate-900/60 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
              <span className="text-slate-400 font-mono">
                Hiển thị <strong>{startIndex + 1}</strong> - <strong>{Math.min(startIndex + pageSize, filteredGuilds.length)}</strong> trên tổng số <strong>{filteredGuilds.length}</strong> máy chủ (25/trang)
              </span>

              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setCurrentPage(1)}
                  disabled={validPage === 1}
                  title="Trang đầu"
                  className="p-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
                >
                  <ChevronsLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
                </button>
                <button
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  disabled={validPage === 1}
                  title="Trang trước"
                  className="p-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
                </button>

                <span className="px-3 py-1 rounded-lg bg-slate-900 border border-slate-800 font-mono text-slate-300 text-xs">
                  Trang <strong className="text-indigo-400">{validPage}</strong> / {totalPages}
                </span>

                <button
                  onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                  disabled={validPage === totalPages}
                  title="Trang sau"
                  className="p-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.75} />
                </button>
                <button
                  onClick={() => setCurrentPage(totalPages)}
                  disabled={validPage === totalPages}
                  title="Trang cuối"
                  className="p-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
                >
                  <ChevronsRight className="w-3.5 h-3.5" strokeWidth={1.75} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
