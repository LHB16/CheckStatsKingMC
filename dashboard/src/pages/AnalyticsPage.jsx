import React, { useState, useEffect, useCallback } from 'react';
import {
  BarChart3,
  Users,
  Terminal,
  Trophy,
  Award,
  Search,
  RefreshCw,
  Clock,
  Sparkles,
  MessageSquare,
  Hash,
  Send,
  ChevronLeft,
  ChevronRight,
  X,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Activity,
  ScrollText,
  Ban,
  ShieldCheck
} from 'lucide-react';
import { api } from '../api';

const RANGE_OPTIONS = [
  { id: 'today', label: 'Hôm nay' },
  { id: '7d', label: '7 ngày' },
  { id: '30d', label: '30 ngày' },
  { id: 'all', label: 'Tất cả' }
];

function formatNumber(n) {
  return (Number(n) || 0).toLocaleString('vi-VN');
}

function formatTimeAgo(dateStr) {
  if (!dateStr) return 'Chưa có';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s trước`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}p trước`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h trước`;
  return `${Math.floor(diffSec / 86400)}d trước`;
}

function formatDateTimeVN(dateStr) {
  if (!dateStr) return '—';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date(dateStr));
  } catch {
    return String(dateStr);
  }
}

export default function AnalyticsPage({ onBansChange }) {
  const [activeSection, setActiveSection] = useState('stats');
  const [range, setRange] = useState('all');
  const [overview, setOverview] = useState(null);
  const [commands, setCommands] = useState([]);
  const [usersData, setUsersData] = useState({ items: [], total: 0, page: 1, totalPages: 1 });
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedUser, setSelectedUser] = useState(null);
  const [userDetailLoading, setUserDetailLoading] = useState(false);

  // State cho mục Log lệnh
  const [logsData, setLogsData] = useState({ items: [], total: 0, page: 1, totalPages: 1 });
  const [logSearchTerm, setLogSearchTerm] = useState('');
  const [debouncedLogSearch, setDebouncedLogSearch] = useState('');
  const [logSource, setLogSource] = useState('all');
  const [logStatus, setLogStatus] = useState('all');
  const [logPage, setLogPage] = useState(1);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState(null);

  // State quản lý Ban/Unban nhanh ngay trong Analytics
  const [bannedMap, setBannedMap] = useState(() => new Map());
  const [adminId, setAdminId] = useState('');
  const [banTarget, setBanTarget] = useState(null);
  const [banReason, setBanReason] = useState('');
  const [banSubmitting, setBanSubmitting] = useState(false);
  const [banNotice, setBanNotice] = useState(null);

  const showBanNotice = (type, text) => {
    setBanNotice({ type, text });
    setTimeout(() => {
      setBanNotice((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  };

  const fetchBansMap = useCallback(async () => {
    try {
      const res = await api.getBans();
      if (res.data) {
        const nextMap = new Map();
        for (const item of res.data.items || []) {
          nextMap.set(item.userId, item);
        }
        setBannedMap(nextMap);
        setAdminId(res.data.adminId || '');
      }
    } catch (e) {
      console.warn('Lỗi tải trạng thái ban:', e.message);
    }
  }, []);

  useEffect(() => {
    fetchBansMap();
  }, [fetchBansMap]);

  const handleOpenBanModal = (user, e) => {
    if (e) e.stopPropagation();
    setBanTarget({
      userId: user.userId,
      username: user.username || '',
      displayName: user.displayName || user.username || user.userId
    });
    setBanReason('');
  };

  const handleConfirmBan = async (e) => {
    e?.preventDefault();
    if (!banTarget) return;
    setBanSubmitting(true);
    try {
      const res = await api.banUser({
        userId: banTarget.userId,
        username: banTarget.username,
        displayName: banTarget.displayName,
        reason: banReason.trim()
      });
      setBanTarget(null);
      setBanReason('');
      showBanNotice('success', res.message || `Đã ban ${banTarget.userId}.`);
      await fetchBansMap();
      onBansChange?.();
    } catch (err) {
      showBanNotice('error', err.message || 'Không thể ban người dùng.');
    } finally {
      setBanSubmitting(false);
    }
  };

  const handleQuickUnban = async (user, e) => {
    if (e) e.stopPropagation();
    setBanSubmitting(true);
    try {
      const res = await api.unbanUser(user.userId);
      showBanNotice('success', res.message || `Đã gỡ ban cho ${user.userId}.`);
      await fetchBansMap();
      onBansChange?.();
    } catch (err) {
      showBanNotice('error', err.message || 'Không thể gỡ ban người dùng.');
    } finally {
      setBanSubmitting(false);
    }
  };

  // Debounce search input
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [searchTerm]);

  // Debounce search log lệnh
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedLogSearch(logSearchTerm.trim());
      setLogPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [logSearchTerm]);

  const fetchAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, cmdRes, usrRes] = await Promise.all([
        api.getAnalyticsOverview(range, 14),
        api.getAnalyticsCommands(range, 30),
        api.getAnalyticsUsers({ range, page, limit: 15, search: debouncedSearch })
      ]);
      setOverview(ovRes.data || null);
      setCommands(cmdRes.data?.items || []);
      setUsersData(usrRes.data || { items: [], total: 0, page: 1, totalPages: 1 });
    } catch (err) {
      setError(err.message || 'Không thể tải dữ liệu thống kê');
    } finally {
      setLoading(false);
    }
  }, [range, page, debouncedSearch]);

  const fetchLogs = useCallback(async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      const res = await api.getAnalyticsLogs({
        range,
        page: logPage,
        limit: 25,
        search: debouncedLogSearch,
        source: logSource,
        status: logStatus
      });
      setLogsData(res.data || { items: [], total: 0, page: 1, totalPages: 1 });
    } catch (err) {
      setLogsError(err.message || 'Không thể tải dữ liệu log lệnh');
    } finally {
      setLogsLoading(false);
    }
  }, [range, logPage, debouncedLogSearch, logSource, logStatus]);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  useEffect(() => {
    if (activeSection === 'logs') {
      fetchLogs();
    }
  }, [activeSection, fetchLogs]);

  const handleOpenUserDetail = async (userRow) => {
    setSelectedUser({ ...userRow, commandList: null });
    setUserDetailLoading(true);
    try {
      const res = await api.getAnalyticsUserDetail(userRow.userId, range);
      if (res.data?.found && res.data?.user) {
        setSelectedUser(res.data.user);
      }
    } catch (e) {
      console.warn('Lỗi tải chi tiết người dùng:', e.message);
    } finally {
      setUserDetailLoading(false);
    }
  };

  const totals = overview?.totals || {};
  const topCommand = overview?.topCommand;
  const topUser = overview?.topUser;
  const dailyTrend = overview?.dailyTrend || [];
  const maxTrendUses = Math.max(1, ...dailyTrend.map(d => d.totalUses || 0));
  const maxCmdUses = Math.max(1, ...commands.map(c => c.totalUses || 0));

  return (
    <div className="space-y-6">
      {/* Toolbar lọc thời gian */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900/70 border border-slate-800/80 rounded-2xl p-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
            <BarChart3 className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-white">Phạm vi thu thập: Slash (/), Prefix (?), DM & Hỏi AI</h2>
            <p className="text-xs text-slate-400">
              Dữ liệu lưu tập trung trên MongoDB (không tính các lệnh quản trị <code className="text-slate-300">!</code>)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex rounded-xl bg-slate-950/80 border border-slate-800 p-1">
            {RANGE_OPTIONS.map(opt => {
              const active = range === opt.id;
              return (
                <button
                  key={opt.id}
                  onClick={() => {
                    setRange(opt.id);
                    setPage(1);
                    setLogPage(1);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
                    active
                      ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-500/30'
                      : 'text-slate-400 hover:text-white border border-transparent'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <button
            onClick={() => {
              if (activeSection === 'logs') fetchLogs();
              else fetchAnalytics();
            }}
            disabled={activeSection === 'logs' ? logsLoading : loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800/80 hover:bg-slate-800 border border-slate-700/80 text-xs font-medium text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${(activeSection === 'logs' ? logsLoading : loading) ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            <span>Làm mới</span>
          </button>
        </div>
      </div>

      {/* Sub-navigation: Tổng quan & Xếp hạng | Log lệnh */}
      <div className="inline-flex rounded-xl bg-slate-900/80 border border-slate-800 p-1 gap-1">
        <button
          onClick={() => setActiveSection('stats')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
            activeSection === 'stats'
              ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-500/30 shadow-sm'
              : 'text-slate-400 hover:text-white border border-transparent'
          }`}
        >
          <BarChart3 className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span>Tổng quan & Xếp hạng</span>
        </button>
        <button
          onClick={() => setActiveSection('logs')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
            activeSection === 'logs'
              ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-500/30 shadow-sm'
              : 'text-slate-400 hover:text-white border border-transparent'
          }`}
        >
          <ScrollText className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span>Log lệnh</span>
        </button>
      </div>

      {overview && overview.mongoConnected === false && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-sm flex items-center gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          <span>MongoDB hiện chưa kết nối. Hãy kiểm tra biến môi trường <code className="font-mono">MONGODB_URI</code> để lưu và xem thống kê.</span>
        </div>
      )}

      {error && activeSection === 'stats' && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-sm flex items-center gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          <span>{error}</span>
        </div>
      )}

      {activeSection === 'logs' ? (
        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl overflow-hidden">
          <div className="p-5 border-b border-slate-800/80 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <ScrollText className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
              <div>
                <h3 className="text-base font-semibold text-white">Nhật ký sử dụng lệnh (Log lệnh)</h3>
                <p className="text-xs text-slate-400">
                  Hiển thị người gửi, nguyên văn lệnh từ Discord, mốc thời gian và kết quả thực thi ({formatNumber(logsData.total)} bản ghi)
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" strokeWidth={1.75} />
                <input
                  type="text"
                  value={logSearchTerm}
                  onChange={(e) => setLogSearchTerm(e.target.value)}
                  placeholder="Tìm tên, ID, nguyên văn lệnh..."
                  className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-slate-950/80 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/50"
                />
              </div>

              <select
                value={logSource}
                onChange={(e) => {
                  setLogSource(e.target.value);
                  setLogPage(1);
                }}
                className="px-3 py-1.5 rounded-xl bg-slate-950/80 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/50 cursor-pointer"
              >
                <option value="all">Tất cả nguồn</option>
                <option value="slash">Slash (/)</option>
                <option value="prefix">Prefix (?)</option>
                <option value="dm">Tin nhắn riêng (DM)</option>
              </select>

              <select
                value={logStatus}
                onChange={(e) => {
                  setLogStatus(e.target.value);
                  setLogPage(1);
                }}
                className="px-3 py-1.5 rounded-xl bg-slate-950/80 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/50 cursor-pointer"
              >
                <option value="all">Tất cả kết quả</option>
                <option value="success">Thành công</option>
                <option value="fail">Thất bại</option>
              </select>
            </div>
          </div>

          {logsError && (
            <div className="m-4 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" strokeWidth={1.75} />
              <span>{logsError}</span>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800/80 text-[11px] font-semibold text-slate-400 uppercase tracking-wider bg-slate-950/40">
                  <th className="py-3 px-4">Mốc thời gian</th>
                  <th className="py-3 px-4">Người gửi (Tên & ID)</th>
                  <th className="py-3 px-4">Nguyên văn lệnh</th>
                  <th className="py-3 px-4 text-right">Kết quả</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-sm">
                {logsLoading && logsData.items.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-12 text-center text-sm text-slate-400">
                      Đang tải nhật ký lệnh...
                    </td>
                  </tr>
                ) : logsData.items.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-12 text-center text-sm text-slate-400">
                      Chưa có log lệnh nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  logsData.items.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-4 whitespace-nowrap align-top">
                        <div className="text-xs font-mono text-slate-200">{formatDateTimeVN(log.timestamp)}</div>
                        <div className="text-[11px] text-slate-500 mt-0.5 flex items-center gap-1">
                          <Clock className="w-3 h-3" strokeWidth={1.75} />
                          <span>{formatTimeAgo(log.timestamp)}</span>
                        </div>
                      </td>

                      <td className="py-3 px-4 align-top">
                        <div className="flex items-center gap-2.5">
                          {log.avatarUrl ? (
                            <img
                              src={log.avatarUrl}
                              alt={log.username}
                              className="w-8 h-8 rounded-full object-cover border border-slate-700 shrink-0"
                            />
                          ) : (
                            <div className="w-8 h-8 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-bold text-slate-300 shrink-0">
                              {(log.displayName || log.username || '?').charAt(0).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-semibold text-white truncate">
                                {log.displayName || log.username}
                              </span>
                              {bannedMap.has(log.userId) && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-400 border border-rose-500/30 text-[9px] font-bold">
                                  ĐÃ BAN
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                              <div className="text-[11px] text-slate-400 font-mono truncate">
                                @{log.username} • ID: {log.userId}
                              </div>
                              {(!adminId || log.userId !== adminId) && (
                                bannedMap.has(log.userId) ? (
                                  <button
                                    onClick={(e) => handleQuickUnban(log, e)}
                                    disabled={banSubmitting}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-[10px] font-medium cursor-pointer"
                                    title="Gỡ ban người dùng này"
                                  >
                                    <ShieldCheck className="w-2.5 h-2.5" strokeWidth={1.75} />
                                    Gỡ ban
                                  </button>
                                ) : (
                                  <button
                                    onClick={(e) => handleOpenBanModal(log, e)}
                                    disabled={banSubmitting}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-[10px] font-medium cursor-pointer"
                                    title="Ban người dùng này"
                                  >
                                    <Ban className="w-2.5 h-2.5" strokeWidth={1.75} />
                                    Ban
                                  </button>
                                )
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      <td className="py-3 px-4 align-top">
                        <div className="flex items-start gap-2">
                          <span
                            className={`mt-0.5 shrink-0 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border ${
                              log.source === 'slash'
                                ? 'bg-sky-500/10 text-sky-300 border-sky-500/30'
                                : log.source === 'prefix'
                                  ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                                  : 'bg-indigo-500/10 text-indigo-300 border-indigo-500/30'
                            }`}
                          >
                            {log.source === 'slash' ? 'SLASH' : log.source === 'prefix' ? 'PREFIX' : 'DM'}
                          </span>
                          <div className="min-w-0">
                            <code className="text-xs font-mono text-slate-100 break-all bg-slate-950/70 px-2 py-0.5 rounded border border-slate-800/80 inline-block">
                              {log.rawCommand}
                            </code>
                            {log.guildName && (
                              <div className="text-[11px] text-slate-500 mt-1 truncate">
                                Server: {log.guildName}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="py-3 px-4 text-right whitespace-nowrap align-top">
                        {log.success ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                            <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                            <span>Thành công</span>
                          </span>
                        ) : (
                          <div className="inline-flex flex-col items-end">
                            <span
                              title={log.errorMessage || 'Timeout của host'}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-rose-500/10 text-rose-400 border border-rose-500/30"
                            >
                              <XCircle className="w-3.5 h-3.5" strokeWidth={1.75} />
                              <span>Thất bại</span>
                            </span>
                            {log.errorMessage && (
                              <span className="text-[10px] text-rose-400/80 mt-1 max-w-[220px] truncate" title={log.errorMessage}>
                                {log.errorMessage}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {logsData.totalPages > 1 && (
            <div className="px-4 py-3 border-t border-slate-800/80 flex items-center justify-between text-xs text-slate-400">
              <span>
                Trang <b className="text-white">{logsData.page}</b> / {logsData.totalPages} ({formatNumber(logsData.total)} log)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setLogPage(p => Math.max(1, p - 1))}
                  disabled={logsData.page <= 1}
                  className="p-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" strokeWidth={1.75} />
                </button>
                <button
                  onClick={() => setLogPage(p => Math.min(logsData.totalPages, p + 1))}
                  disabled={logsData.page >= logsData.totalPages}
                  className="p-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" strokeWidth={1.75} />
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <>

      {/* 4 KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">Tổng lượt dùng lệnh</span>
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
              <Terminal className="w-4 h-4" strokeWidth={1.75} />
            </div>
          </div>
          <div className="text-2xl font-bold text-white tracking-tight">{formatNumber(totals.totalUses)}</div>
          <div className="mt-2 flex items-center gap-3 text-xs text-slate-400">
            <span className="inline-flex items-center gap-1"><Hash className="w-3 h-3 text-sky-400" strokeWidth={1.75} /> Slash: <b className="text-slate-200">{formatNumber(totals.slashUses)}</b></span>
            <span className="inline-flex items-center gap-1"><MessageSquare className="w-3 h-3 text-amber-400" strokeWidth={1.75} /> ?: <b className="text-slate-200">{formatNumber(totals.prefixUses)}</b></span>
            <span className="inline-flex items-center gap-1"><Send className="w-3 h-3 text-indigo-400" strokeWidth={1.75} /> DM: <b className="text-slate-200">{formatNumber(totals.dmUses)}</b></span>
          </div>
        </div>

        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">Tổng người dùng</span>
            <div className="w-9 h-9 rounded-xl bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-400">
              <Users className="w-4 h-4" strokeWidth={1.75} />
            </div>
          </div>
          <div className="text-2xl font-bold text-white tracking-tight">{formatNumber(totals.uniqueUsers)}</div>
          <div className="mt-2 flex items-center gap-3 text-xs text-slate-400">
            <span className="inline-flex items-center gap-1">
              <Sparkles className="w-3 h-3 text-violet-400" strokeWidth={1.75} />
              Hỏi AI: <b className="text-slate-200">{formatNumber(totals.aiUses)}</b> lượt
            </span>
            <span>•</span>
            <span>{formatNumber(totals.uniqueCommands)} lệnh hoạt động</span>
          </div>
        </div>

        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">Lệnh dùng nhiều nhất</span>
            <div className="w-9 h-9 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
              <Award className="w-4 h-4" strokeWidth={1.75} />
            </div>
          </div>
          <div className="text-2xl font-bold text-amber-300 font-mono tracking-tight">
            {topCommand ? `/${topCommand.command}` : '—'}
          </div>
          <div className="mt-2 text-xs text-slate-400">
            {topCommand ? (
              <>
                <b className="text-slate-200">{formatNumber(topCommand.totalUses)}</b> lượt ({topCommand.sharePercent}%) • {formatNumber(topCommand.uniqueUsers)} người dùng
              </>
            ) : 'Chưa có dữ liệu'}
          </div>
        </div>

        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">Top 1 Người dùng</span>
            <div className="w-9 h-9 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
              <Trophy className="w-4 h-4" strokeWidth={1.75} />
            </div>
          </div>
          <div className="text-xl font-bold text-white truncate">
            {topUser ? (topUser.displayName || topUser.username) : '—'}
          </div>
          <div className="mt-2 text-xs text-slate-400 truncate">
            {topUser ? (
              <>
                <b className="text-emerald-400">{formatNumber(topUser.totalUses)}</b> lượt • Hay dùng: <code className="text-slate-200">/{topUser.favoriteCommand || '?'}</code>
              </>
            ) : 'Chưa có dữ liệu'}
          </div>
        </div>
      </div>

      {/* Biểu đồ xu hướng 14 ngày gần nhất */}
      {dailyTrend.length > 0 && (
        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
              <h3 className="text-sm font-semibold text-white">Hoạt động 14 ngày gần nhất</h3>
            </div>
            <div className="flex items-center gap-4 text-xs text-slate-400">
              <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500/80"></span>Tổng lượt dùng</span>
            </div>
          </div>
          <div className="flex items-end gap-1.5 sm:gap-2 h-36 pt-4">
            {dailyTrend.map((d) => {
              const heightPct = d.totalUses > 0 ? Math.max(8, Math.round((d.totalUses / maxTrendUses) * 100)) : 4;
              return (
                <div key={d.dateKey} className="group relative flex-1 flex flex-col items-center h-full justify-end min-w-0">
                  <div className="hidden group-hover:block absolute -top-14 z-20 whitespace-nowrap bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-200 shadow-xl pointer-events-none">
                    <div className="font-semibold text-white">{d.dateKey}</div>
                    <div>{formatNumber(d.totalUses)} lượt • {formatNumber(d.uniqueUsers)} user</div>
                  </div>
                  <div
                    style={{ height: `${heightPct}%` }}
                    className={`w-full rounded-t-md transition-all ${
                      d.totalUses > 0
                        ? 'bg-gradient-to-t from-emerald-600/70 to-emerald-400/90 group-hover:from-emerald-500 group-hover:to-teal-300'
                        : 'bg-slate-800/60'
                    }`}
                  />
                  <span className="mt-1.5 text-[10px] text-slate-500 font-mono">{d.label}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 2 Bảng xếp hạng: Lệnh dùng nhiều nhất & Người dùng dùng nhiều nhất */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Cột trái: Xếp hạng Lệnh */}
        <div className="lg:col-span-5 bg-slate-900/70 border border-slate-800/80 rounded-2xl overflow-hidden flex flex-col">
          <div className="p-5 border-b border-slate-800/80 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Terminal className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
              <h3 className="text-base font-semibold text-white">Xếp hạng Lệnh</h3>
            </div>
            <span className="text-xs text-slate-400 font-mono">{commands.length} lệnh</span>
          </div>

          <div className="p-4 space-y-3 overflow-y-auto max-h-[600px]">
            {commands.length === 0 ? (
              <div className="text-center py-12 text-sm text-slate-400">
                Chưa có dữ liệu lệnh nào trong khoảng thời gian này.
              </div>
            ) : (
              commands.map((cmd) => {
                const barWidth = Math.max(4, Math.round((cmd.totalUses / maxCmdUses) * 100));
                return (
                  <div key={cmd.command} className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/70">
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="flex items-center gap-2">
                        <span className={`w-6 h-6 rounded-lg text-xs font-bold flex items-center justify-center border ${
                          cmd.rank === 1
                            ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                            : cmd.rank === 2
                              ? 'bg-slate-400/15 text-slate-200 border-slate-400/30'
                              : cmd.rank === 3
                                ? 'bg-orange-500/15 text-orange-300 border-orange-500/30'
                                : 'bg-slate-800 text-slate-400 border-slate-700'
                        }`}>
                          {cmd.rank}
                        </span>
                        <span className="font-mono text-sm font-semibold text-white">/{cmd.command}</span>
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                          {cmd.sharePercent}%
                        </span>
                      </div>
                      <span className="text-sm font-bold text-emerald-400 font-mono">
                        {formatNumber(cmd.totalUses)}
                      </span>
                    </div>

                    <div className="w-full h-1.5 bg-slate-800/80 rounded-full overflow-hidden mb-2">
                      <div
                        className="h-full bg-gradient-to-r from-emerald-500 to-teal-400 rounded-full"
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <div className="flex items-center gap-2.5">
                        <span>Slash: <b className="text-slate-300">{formatNumber(cmd.slashUses)}</b></span>
                        <span>?: <b className="text-slate-300">{formatNumber(cmd.prefixUses)}</b></span>
                        <span>DM: <b className="text-slate-300">{formatNumber(cmd.dmUses)}</b></span>
                      </div>
                      <span>{formatNumber(cmd.uniqueUsers)} user</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Cột phải: Xếp hạng Người dùng */}
        <div className="lg:col-span-7 bg-slate-900/70 border border-slate-800/80 rounded-2xl overflow-hidden flex flex-col">
          <div className="p-5 border-b border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Trophy className="w-4 h-4 text-amber-400" strokeWidth={1.75} />
              <h3 className="text-base font-semibold text-white">Xếp hạng Người dùng</h3>
              <span className="text-xs px-2 py-0.5 rounded-md bg-slate-800 text-slate-300 font-mono">
                {formatNumber(usersData.total)}
              </span>
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" strokeWidth={1.75} />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Tìm tên hoặc Discord ID..."
                className="w-full pl-9 pr-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/50"
              />
            </div>
          </div>

          <div className="overflow-x-auto flex-1">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-slate-950/40">
                  <th className="py-3 px-4 font-semibold">Hạng</th>
                  <th className="py-3 px-4 font-semibold">Người dùng</th>
                  <th className="py-3 px-4 font-semibold text-right">Tổng lượt</th>
                  <th className="py-3 px-4 font-semibold">Lệnh hay dùng</th>
                  <th className="py-3 px-4 font-semibold hidden sm:table-cell">Nguồn</th>
                  <th className="py-3 px-4 font-semibold text-right hidden md:table-cell">Gần nhất</th>
                  <th className="py-3 px-4 font-semibold text-right">Quyền</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-sm">
                {usersData.items.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-slate-400 text-sm">
                      {loading ? 'Đang tải bảng xếp hạng...' : 'Không tìm thấy người dùng phù hợp.'}
                    </td>
                  </tr>
                ) : (
                  usersData.items.map((u) => (
                    <tr
                      key={u.userId}
                      onClick={() => handleOpenUserDetail(u)}
                      className="hover:bg-slate-800/40 transition-colors cursor-pointer"
                    >
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-lg text-xs font-bold border ${
                          u.rank === 1
                            ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                            : u.rank === 2
                              ? 'bg-slate-400/15 text-slate-200 border-slate-400/30'
                              : u.rank === 3
                                ? 'bg-orange-500/15 text-orange-300 border-orange-500/30'
                                : 'bg-slate-800/80 text-slate-400 border-slate-700'
                        }`}>
                          #{u.rank}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2.5 min-w-0">
                          {u.avatarUrl ? (
                            <img
                              src={u.avatarUrl}
                              alt={u.username}
                              className="w-8 h-8 rounded-full border border-slate-700 object-cover shrink-0"
                            />
                          ) : (
                            <div className="w-8 h-8 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-bold text-slate-300 shrink-0">
                              {(u.displayName || u.username || '?').slice(0, 1).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-white truncate max-w-[140px]">{u.displayName || u.username}</span>
                              {bannedMap.has(u.userId) && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-400 border border-rose-500/30 text-[9px] font-bold shrink-0">
                                  BAN
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-400 font-mono truncate max-w-[160px]">@{u.username}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-emerald-400">
                        {formatNumber(u.totalUses)}
                      </td>
                      <td className="py-3 px-4">
                        {u.favoriteCommand ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800/90 border border-slate-700 text-xs font-mono text-slate-200">
                            /{u.favoriteCommand}
                            <span className="text-slate-400">({formatNumber(u.favoriteCommandCount)})</span>
                          </span>
                        ) : '—'}
                      </td>
                      <td className="py-3 px-4 hidden sm:table-cell text-xs text-slate-400 font-mono">
                        /{u.slashUses || 0} • ?{u.prefixUses || 0} • DM:{u.dmUses || 0}
                      </td>
                      <td className="py-3 px-4 text-right hidden md:table-cell text-xs text-slate-400">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" strokeWidth={1.75} />
                          {formatTimeAgo(u.lastUsedAt)}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        {adminId && u.userId === adminId ? (
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                            ADMIN
                          </span>
                        ) : bannedMap.has(u.userId) ? (
                          <button
                            onClick={(e) => handleQuickUnban(u, e)}
                            disabled={banSubmitting}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-[11px] font-medium cursor-pointer"
                            title="Gỡ ban người dùng này"
                          >
                            <ShieldCheck className="w-3 h-3" strokeWidth={1.75} />
                            <span>Gỡ ban</span>
                          </button>
                        ) : (
                          <button
                            onClick={(e) => handleOpenBanModal(u, e)}
                            disabled={banSubmitting}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-[11px] font-medium cursor-pointer"
                            title="Cấm người dùng này dùng bot"
                          >
                            <Ban className="w-3 h-3" strokeWidth={1.75} />
                            <span>Ban</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          {usersData.totalPages > 1 && (
            <div className="p-4 border-t border-slate-800/80 flex items-center justify-between text-xs text-slate-400">
              <span>Trang {usersData.page} / {usersData.totalPages} ({formatNumber(usersData.total)} người dùng)</span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={usersData.page <= 1}
                  className="p-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" strokeWidth={1.75} />
                </button>
                <button
                  onClick={() => setPage(p => Math.min(usersData.totalPages, p + 1))}
                  disabled={usersData.page >= usersData.totalPages}
                  className="p-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" strokeWidth={1.75} />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
        </>
      )}

      {/* Modal chi tiết người dùng */}
      {selectedUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setSelectedUser(null)}
        >
          <div
            className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                {selectedUser.avatarUrl ? (
                  <img
                    src={selectedUser.avatarUrl}
                    alt={selectedUser.username}
                    className="w-11 h-11 rounded-full border border-slate-700 object-cover"
                  />
                ) : (
                  <div className="w-11 h-11 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-sm font-bold text-slate-200">
                    {(selectedUser.displayName || selectedUser.username || '?').slice(0, 1).toUpperCase()}
                  </div>
                )}
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="font-bold text-white text-base">{selectedUser.displayName || selectedUser.username}</h4>
                    <span className="text-xs px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono">
                      Hạng #{selectedUser.rank}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono">@{selectedUser.username} • ID: {selectedUser.userId}</p>
                </div>
              </div>
              <button
                onClick={() => setSelectedUser(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
              <div className="grid grid-cols-4 gap-2 text-center">
                <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
                  <div className="text-[11px] text-slate-400">Tổng lượt</div>
                  <div className="text-base font-bold text-emerald-400 font-mono">{formatNumber(selectedUser.totalUses)}</div>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
                  <div className="text-[11px] text-slate-400">Slash /</div>
                  <div className="text-base font-bold text-sky-400 font-mono">{formatNumber(selectedUser.slashUses)}</div>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
                  <div className="text-[11px] text-slate-400">Prefix ?</div>
                  <div className="text-base font-bold text-amber-400 font-mono">{formatNumber(selectedUser.prefixUses)}</div>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
                  <div className="text-[11px] text-slate-400">DM</div>
                  <div className="text-base font-bold text-indigo-400 font-mono">{formatNumber(selectedUser.dmUses)}</div>
                </div>
              </div>

              <div>
                <h5 className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Chi tiết lệnh đã sử dụng</h5>
                {userDetailLoading ? (
                  <div className="py-6 text-center text-xs text-slate-400">Đang tải chi tiết...</div>
                ) : (
                  <div className="space-y-1.5">
                    {(selectedUser.commandList || Object.entries(selectedUser.commandCounts || {}).map(([command, count]) => ({ command, count })).sort((a, b) => b.count - a.count)).map(c => (
                      <div key={c.command} className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-950/60 border border-slate-800/80 text-xs">
                        <span className="font-mono text-white">/{c.command}</span>
                        <span className="font-mono font-bold text-emerald-400">{formatNumber(c.count)} lượt</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-800">
                <span className="inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" strokeWidth={1.75} />
                  Thành công: {formatNumber(selectedUser.successUses)}
                </span>
                <span>Lần cuối: {formatTimeAgo(selectedUser.lastUsedAt)}</span>
              </div>

              {(!adminId || selectedUser.userId !== adminId) && (
                <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-3">
                  {bannedMap.has(selectedUser.userId) ? (
                    <>
                      <div className="text-xs text-rose-300 truncate">
                        Đang bị ban{bannedMap.get(selectedUser.userId)?.reason ? `: ${bannedMap.get(selectedUser.userId).reason}` : ''}
                      </div>
                      <button
                        onClick={() => handleQuickUnban(selectedUser)}
                        disabled={banSubmitting}
                        className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.75} />
                        <span>Gỡ ban</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="text-xs text-slate-400">Trạng thái: Được phép dùng bot</span>
                      <button
                        onClick={() => handleOpenBanModal(selectedUser)}
                        disabled={banSubmitting}
                        className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-medium cursor-pointer"
                      >
                        <Ban className="w-3.5 h-3.5" strokeWidth={1.75} />
                        <span>Ban người dùng này</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal nhập lý do Ban nhanh */}
      {banTarget && (
        <div
          className="fixed inset-0 z-[60] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setBanTarget(null)}
        >
          <form
            onSubmit={handleConfirmBan}
            className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Ban className="w-5 h-5 text-rose-400" strokeWidth={1.75} />
                <h4 className="font-semibold text-white">Cấm người dùng sử dụng bot</h4>
              </div>
              <button
                type="button"
                onClick={() => setBanTarget(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-sm text-slate-300">
                Người dùng <strong className="text-white">{banTarget.displayName}</strong>{' '}
                (<code className="font-mono text-xs text-slate-300">{banTarget.userId}</code>) sẽ bị chặn im lặng hoàn toàn ở mọi nơi (Slash, Prefix, DM, nút bấm, menu).
              </p>

              <div>
                <label className="block text-xs text-slate-400 mb-1.5">Lý do cấm (không bắt buộc)</label>
                <input
                  type="text"
                  value={banReason}
                  onChange={(e) => setBanReason(e.target.value)}
                  placeholder="VD: Spam lệnh, lạm dụng bot..."
                  maxLength={500}
                  autoFocus
                  className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-rose-500/50"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setBanTarget(null)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={banSubmitting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-medium cursor-pointer"
                >
                  <Ban className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>{banSubmitting ? 'Đang ban...' : 'Xác nhận Ban'}</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Toast thông báo Ban/Unban nhanh */}
      {banNotice && (
        <div
          className={`fixed bottom-5 right-5 z-[70] flex items-center gap-2.5 px-4 py-3 rounded-xl border text-sm shadow-2xl ${
            banNotice.type === 'success'
              ? 'bg-slate-900 border-emerald-500/40 text-emerald-300'
              : 'bg-slate-900 border-rose-500/40 text-rose-300'
          }`}
        >
          {banNotice.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          )}
          <span>{banNotice.text}</span>
          <button
            onClick={() => setBanNotice(null)}
            className="p-0.5 rounded hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}
    </div>
  );
}
