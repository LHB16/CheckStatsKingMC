import React, { useState, useEffect, useCallback } from 'react';
import {
  Ban,
  ShieldCheck,
  ShieldAlert,
  Search,
  RefreshCw,
  Copy,
  Check,
  Clock,
  AlertCircle,
  CheckCircle2,
  UserX,
  VolumeX,
  X
} from 'lucide-react';
import { api } from '../api';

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
    return '—';
  }
}

function formatTimeAgo(dateStr) {
  if (!dateStr) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s trước`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}p trước`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h trước`;
  return `${Math.floor(diffSec / 86400)}d trước`;
}

export default function BannedUsersPage({ onBansChange }) {
  const [bans, setBans] = useState([]);
  const [adminId, setAdminId] = useState('');
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [copiedId, setCopiedId] = useState(null);

  // Form thêm ban
  const [userIdInput, setUserIdInput] = useState('');
  const [reasonInput, setReasonInput] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Thông báo trạng thái
  const [notice, setNotice] = useState(null); // { type: 'success' | 'error', text: string }

  // Xác nhận gỡ ban
  const [unbanTarget, setUnbanTarget] = useState(null);
  const [unbanningId, setUnbanningId] = useState('');

  const showNotice = (type, text) => {
    setNotice({ type, text });
    setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 5000);
  };

  const fetchBans = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getBans();
      if (res.data) {
        setBans(res.data.items || []);
        setAdminId(res.data.adminId || '');
      }
    } catch (err) {
      showNotice('error', err.message || 'Không thể tải danh sách người dùng bị ban.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchBans();
  }, [fetchBans]);

  const handleCopy = (id) => {
    navigator.clipboard?.writeText(id).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const handleAddBan = async (e) => {
    e.preventDefault();
    const rawId = userIdInput.trim();
    if (!rawId) {
      showNotice('error', 'Vui lòng nhập Discord User ID hoặc @mention.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.banUser({
        userId: rawId,
        reason: reasonInput.trim()
      });
      setUserIdInput('');
      setReasonInput('');
      const mongoWarn = res.persistedToMongo === false
        ? ' (MongoDB chưa kết nối — đang lưu tạm cục bộ)'
        : '';
      showNotice('success', `${res.message || 'Đã ban người dùng thành công.'}${mongoWarn}`);
      await fetchBans();
      onBansChange?.();
    } catch (err) {
      showNotice('error', err.message || 'Không thể ban người dùng này.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmUnban = async () => {
    if (!unbanTarget) return;
    setUnbanningId(unbanTarget.userId);
    try {
      const res = await api.unbanUser(unbanTarget.userId);
      showNotice('success', res.message || `Đã gỡ ban cho ${unbanTarget.userId}.`);
      setUnbanTarget(null);
      await fetchBans();
      onBansChange?.();
    } catch (err) {
      showNotice('error', err.message || 'Không thể gỡ ban người dùng.');
    } finally {
      setUnbanningId('');
    }
  };

  const filteredBans = bans.filter((u) => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (
      (u.userId || '').toLowerCase().includes(q) ||
      (u.username || '').toLowerCase().includes(q) ||
      (u.displayName || '').toLowerCase().includes(q) ||
      (u.reason || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* Thẻ thông tin tổng quan */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5 flex items-center gap-4">
          <div className="w-11 h-11 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0">
            <UserX className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <div>
            <div className="text-xs text-slate-400">Tổng người dùng bị cấm</div>
            <div className="text-2xl font-bold text-white font-mono mt-0.5">{bans.length}</div>
          </div>
        </div>

        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5 flex items-center gap-4">
          <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
            <VolumeX className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <div>
            <div className="text-xs text-slate-400">Chế độ chặn</div>
            <div className="text-sm font-semibold text-white mt-0.5">Im lặng hoàn toàn mọi nơi</div>
            <div className="text-[11px] text-slate-500">Slash /, Prefix ?, DM, nút bấm & menu</div>
          </div>
        </div>

        <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5 flex items-center gap-4">
          <div className="w-11 h-11 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
            <ShieldAlert className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <div className="min-w-0">
            <div className="text-xs text-slate-400">Bảo vệ chủ bot (ADMIN_ID)</div>
            <div className="text-sm font-mono font-semibold text-emerald-400 mt-0.5 truncate">
              {adminId || 'Đang tải...'}
            </div>
            <div className="text-[11px] text-slate-500">Không thể bị ban từ mọi kênh</div>
          </div>
        </div>
      </div>

      {/* Banner thông báo */}
      {notice && (
        <div
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-sm ${
            notice.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {notice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.75} />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" strokeWidth={1.75} />
            )}
            <span>{notice.text}</span>
          </div>
          <button
            onClick={() => setNotice(null)}
            className="p-1 rounded-lg hover:bg-slate-800/60 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {/* Form thêm người dùng bị ban */}
      <form
        onSubmit={handleAddBan}
        className="bg-slate-900/70 border border-slate-800/80 rounded-2xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2.5">
          <Ban className="w-4 h-4 text-rose-400" strokeWidth={1.75} />
          <h3 className="text-base font-semibold text-white">Cấm người dùng mới</h3>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-4">
            <label className="block text-xs text-slate-400 mb-1.5">
              Discord User ID (hoặc &lt;@ID&gt;)
            </label>
            <input
              type="text"
              value={userIdInput}
              onChange={(e) => setUserIdInput(e.target.value)}
              placeholder="VD: 123456789012345678"
              className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white font-mono placeholder-slate-500 focus:outline-none focus:border-rose-500/50"
            />
          </div>

          <div className="md:col-span-6">
            <label className="block text-xs text-slate-400 mb-1.5">
              Lý do cấm (không bắt buộc)
            </label>
            <input
              type="text"
              value={reasonInput}
              onChange={(e) => setReasonInput(e.target.value)}
              placeholder="VD: Spam lệnh liên tục, phá hoại..."
              maxLength={500}
              className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-rose-500/50"
            />
          </div>

          <div className="md:col-span-2 flex items-end">
            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-sm font-medium transition-colors cursor-pointer"
            >
              <Ban className="w-4 h-4" strokeWidth={1.75} />
              <span>{submitting ? 'Đang ban...' : 'Ban ngay'}</span>
            </button>
          </div>
        </div>

        <p className="text-[11px] text-slate-500">
          Lệnh tương đương trên Discord (Admin): <code className="font-mono text-slate-300 bg-slate-950 px-1.5 py-0.5 rounded border border-slate-800">!ban &lt;@user|id&gt; [lý do]</code>{' '}
          • <code className="font-mono text-slate-300 bg-slate-950 px-1.5 py-0.5 rounded border border-slate-800">!unban &lt;@user|id&gt;</code>{' '}
          • <code className="font-mono text-slate-300 bg-slate-950 px-1.5 py-0.5 rounded border border-slate-800">!banlist</code>
        </p>
      </form>

      {/* Bảng danh sách người dùng bị ban */}
      <div className="bg-slate-900/70 border border-slate-800/80 rounded-2xl overflow-hidden">
        <div className="p-5 border-b border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <UserX className="w-4 h-4 text-rose-400" strokeWidth={1.75} />
            <h3 className="text-base font-semibold text-white">Danh sách đang bị cấm</h3>
            <span className="text-xs px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-400 border border-rose-500/30 font-mono">
              {filteredBans.length}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" strokeWidth={1.75} />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Tìm ID, tên, lý do..."
                className="w-full pl-9 pr-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/50"
              />
            </div>

            <button
              onClick={fetchBans}
              disabled={loading}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 cursor-pointer disabled:opacity-50"
              title="Làm mới danh sách"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-slate-950/40">
                <th className="py-3 px-4 font-semibold">Người dùng</th>
                <th className="py-3 px-4 font-semibold">Discord ID</th>
                <th className="py-3 px-4 font-semibold">Lý do</th>
                <th className="py-3 px-4 font-semibold hidden md:table-cell">Người thực hiện</th>
                <th className="py-3 px-4 font-semibold hidden sm:table-cell">Thời gian ban</th>
                <th className="py-3 px-4 font-semibold text-right">Hành động</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-sm">
              {loading && bans.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    Đang tải danh sách người dùng bị cấm...
                  </td>
                </tr>
              ) : filteredBans.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    {bans.length === 0
                      ? 'Hiện tại không có người dùng nào bị cấm sử dụng bot.'
                      : 'Không tìm thấy bản ghi nào khớp từ khóa tìm kiếm.'}
                  </td>
                </tr>
              ) : (
                filteredBans.map((u) => (
                  <tr key={u.userId} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-full bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-xs font-bold text-rose-300 shrink-0">
                          {(u.displayName || u.username || u.userId || '?').slice(0, 1).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <div className="font-medium text-white truncate max-w-[180px]">
                            {u.displayName || u.username || 'Không rõ tên'}
                          </div>
                          {u.username && (
                            <div className="text-[11px] text-slate-400 font-mono truncate max-w-[180px]">
                              @{u.username}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>

                    <td className="py-3 px-4">
                      <button
                        onClick={() => handleCopy(u.userId)}
                        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-600 text-xs font-mono text-slate-200 cursor-pointer transition-colors"
                        title="Sao chép User ID"
                      >
                        <span>{u.userId}</span>
                        {copiedId === u.userId ? (
                          <Check className="w-3 h-3 text-emerald-400" strokeWidth={1.75} />
                        ) : (
                          <Copy className="w-3 h-3 text-slate-500" strokeWidth={1.75} />
                        )}
                      </button>
                    </td>

                    <td className="py-3 px-4 text-xs text-slate-300 max-w-[260px]">
                      {u.reason ? (
                        <span className="break-words">{u.reason}</span>
                      ) : (
                        <span className="text-slate-500 italic">Không ghi lý do</span>
                      )}
                    </td>

                    <td className="py-3 px-4 hidden md:table-cell text-xs font-mono text-slate-400">
                      {u.bannedBy === 'dashboard' ? (
                        <span className="px-2 py-0.5 rounded-md bg-sky-500/10 text-sky-400 border border-sky-500/30">
                          Dashboard
                        </span>
                      ) : (
                        u.bannedBy || '—'
                      )}
                    </td>

                    <td className="py-3 px-4 hidden sm:table-cell whitespace-nowrap">
                      <div className="text-xs font-mono text-slate-200">{formatDateTimeVN(u.bannedAt)}</div>
                      <div className="text-[11px] text-slate-500 flex items-center gap-1 mt-0.5">
                        <Clock className="w-3 h-3" strokeWidth={1.75} />
                        <span>{formatTimeAgo(u.bannedAt)}</span>
                      </div>
                    </td>

                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <button
                        onClick={() => setUnbanTarget(u)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-medium transition-colors cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.75} />
                        <span>Gỡ ban</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal xác nhận gỡ ban */}
      {unbanTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setUnbanTarget(null)}
        >
          <div
            className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="w-5 h-5 text-emerald-400" strokeWidth={1.75} />
                <h4 className="font-semibold text-white">Xác nhận gỡ ban</h4>
              </div>
              <button
                onClick={() => setUnbanTarget(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-sm text-slate-300">
                Bạn có chắc muốn gỡ cấm cho{' '}
                <strong className="text-white">
                  {unbanTarget.displayName || unbanTarget.username || unbanTarget.userId}
                </strong>{' '}
                (<code className="font-mono text-xs text-slate-300">{unbanTarget.userId}</code>)?
                Người dùng này sẽ có thể tương tác lại với bot ngay lập tức.
              </p>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  onClick={() => setUnbanTarget(null)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  onClick={handleConfirmUnban}
                  disabled={unbanningId === unbanTarget.userId}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>{unbanningId === unbanTarget.userId ? 'Đang gỡ...' : 'Xác nhận gỡ ban'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
