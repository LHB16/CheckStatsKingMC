import React, { useState, useEffect } from 'react';
import { 
  Server, 
  Plus, 
  RefreshCw, 
  Activity, 
  RotateCcw, 
  Power,
  PowerOff,
  Trash2, 
  Bot, 
  Clock, 
  CheckCircle2, 
  AlertTriangle, 
  X,
  ExternalLink,
  ShieldAlert,
  Globe,
  Shuffle
} from 'lucide-react';
import { api } from '../api';
import RestartModal from '../components/RestartModal';

export default function WorkersPage() {
  const [workers, setWorkers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [actionMessage, setActionMessage] = useState(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', url: '', secret: '' });
  const [adding, setAdding] = useState(false);
  const [operatingId, setOperatingId] = useState(null);
  const [restartTarget, setRestartTarget] = useState(null); // { isAll: boolean, id?: string, name?: string, username?: string }
  const [restarting, setRestarting] = useState(false);
  const [powerAllLoading, setPowerAllLoading] = useState(false);

  const fetchWorkers = async () => {
    try {
      const res = await api.getWorkers();
      setWorkers(res.data || []);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchWorkers();
  }, []);

  const handleAddWorker = async (e) => {
    e.preventDefault();
    if (!addForm.url.trim()) return;

    setAdding(true);
    try {
      await api.addWorker(addForm);
      setShowAddModal(false);
      setAddForm({ name: '', url: '', secret: '' });
      await fetchWorkers();
    } catch (err) {
      alert(`Lỗi khi thêm Worker: ${err.message}`);
    } finally {
      setAdding(false);
    }
  };

  const handleToggle = async (worker) => {
    const id = worker.id || worker._id;
    const nextEnabled = worker.isActive === false || worker.paused;
    setOperatingId(id);
    setActionMessage(null);
    try {
      const res = await api.setWorkerPower(id, nextEnabled);
      setActionMessage({
        type: 'success',
        text: res.message || (nextEnabled
          ? `Đã bật lại kết nối Bot vào server cho "${worker.name}".`
          : `Đã tắt kết nối Bot khỏi server cho "${worker.name}" (Worker vẫn chạy).`)
      });
      await fetchWorkers();
    } catch (err) {
      setActionMessage({ type: 'error', text: `Lỗi: ${err.message}` });
    } finally {
      setOperatingId(null);
    }
  };

  const handleSetAllPower = async (enabled) => {
    const confirmMsg = enabled
      ? 'Bạn muốn BẬT lại kết nối Minecraft Bot vào server cho tất cả các Worker?'
      : 'Bạn muốn TẮT kết nối Minecraft Bot khỏi server cho tất cả các Worker?\n(Lưu ý: Tiến trình của các Worker vẫn tiếp tục chạy bình thường).';
    if (!window.confirm(confirmMsg)) return;

    setPowerAllLoading(true);
    setActionMessage(null);
    try {
      const res = await api.setAllWorkersPower(enabled);
      setActionMessage({
        type: 'success',
        text: res.message || (enabled ? 'Đã bật tất cả Worker Bot.' : 'Đã tắt tất cả Worker Bot khỏi server.')
      });
      await fetchWorkers();
    } catch (err) {
      setActionMessage({ type: 'error', text: `Lỗi thao tác hàng loạt: ${err.message}` });
    } finally {
      setPowerAllLoading(false);
    }
  };

  const handleDelete = async (id, name) => {
    if (!window.confirm(`Bạn có chắc chắn muốn xóa Worker "${name}" khỏi hệ thống?`)) return;
    setOperatingId(id);
    try {
      await api.deleteWorker(id);
      await fetchWorkers();
    } catch (err) {
      alert(`Lỗi khi xóa: ${err.message}`);
    } finally {
      setOperatingId(null);
    }
  };

  const handlePing = async (id) => {
    setOperatingId(id);
    try {
      const res = await api.pingWorker(id);
      if (res.data?.success) {
        const pausedInfo = res.data.paused ? ' | Trạng thái Bot: Đang tạm tắt khỏi server (Worker vẫn sống)' : '';
        alert(`Ping Worker thành công! Độ trễ: ${res.data.latency}ms | Tài khoản Bot: ${res.data.botUsername || 'Chưa đăng nhập'}${pausedInfo}`);
      } else {
        alert(`Không thể kết nối tới Worker: ${res.data?.lastError || 'Timeout'}`);
      }
      await fetchWorkers();
    } catch (err) {
      alert(`Lỗi ping: ${err.message}`);
    } finally {
      setOperatingId(null);
    }
  };

  const handleConfirmRestart = async (changeName) => {
    if (!restartTarget) return;
    setRestarting(true);
    setActionMessage(null);
    if (!restartTarget.isAll && restartTarget.id) {
      setOperatingId(restartTarget.id);
    }

    try {
      if (restartTarget.isAll) {
        const res = await api.restartAllWorkers(changeName);
        const list = Array.isArray(res.data) ? res.data : [];
        const okCount = list.filter(r => r.success).length;
        setActionMessage({
          type: 'success',
          text: changeName
            ? `Đã gửi lệnh đổi tên + mật khẩu mới và restart tới ${okCount}/${list.length} Worker.`
            : `Đã gửi lệnh restart (giữ nguyên tài khoản) tới ${okCount}/${list.length} Worker.`
        });
      } else {
        const res = await api.restartWorker(restartTarget.id, changeName);
        const data = res.data || {};
        const newName = data.username || restartTarget.username || 'Mới';
        setActionMessage({
          type: 'success',
          text: changeName
            ? `Đã gửi lệnh đổi tài khoản & restart cho "${restartTarget.name}" (Tên mới: ${newName}).`
            : `Đã gửi lệnh restart (giữ nguyên tên: ${newName}) cho "${restartTarget.name}".`
        });
      }
      setRestartTarget(null);
      await fetchWorkers();
    } catch (err) {
      setRestartTarget(null);
      setActionMessage({ type: 'error', text: `Lỗi restart: ${err.message}` });
    } finally {
      setRestarting(false);
      setOperatingId(null);
    }
  };

  const handleRotateProxy = async (worker) => {
    const wKey = worker.workerKey || worker.id || worker._id;
    setOperatingId(wKey);
    try {
      const res = await api.rotateWorkerProxy(wKey);
      alert(res.message || 'Đã gửi yêu cầu xoay Proxy.');
      await fetchWorkers();
    } catch (err) {
      alert(`Lỗi xoay Proxy: ${err.message}`);
    } finally {
      setOperatingId(null);
    }
  };

  const activeCount = workers.filter(w => w.isActive !== false && !w.paused).length;
  const pausedCount = workers.length - activeCount;

  return (
    <div className="space-y-6">
      {/* Action Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900/60 border border-slate-800 rounded-2xl p-5">
        <div>
          <h2 className="text-base font-bold text-white flex items-center gap-2">
            <Server className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
            <span>Danh sách Worker Node Vệ Tinh</span>
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Có thể tạm tắt Bot khỏi server Minecraft mà vẫn giữ tiến trình Worker chạy nền & sẵn sàng bật lại tức thì.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={fetchWorkers}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 transition-all cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5 text-slate-400" strokeWidth={1.75} />
            <span>Làm mới</span>
          </button>

          {pausedCount > 0 && (
            <button
              onClick={() => handleSetAllPower(true)}
              disabled={powerAllLoading || restarting}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-xs font-semibold border border-emerald-500/30 transition-all cursor-pointer disabled:opacity-50"
            >
              <Power className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Bật Tất Cả ({pausedCount})</span>
            </button>
          )}

          {activeCount > 0 && (
            <button
              onClick={() => handleSetAllPower(false)}
              disabled={powerAllLoading || restarting}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 text-xs font-semibold border border-sky-500/30 transition-all cursor-pointer disabled:opacity-50"
            >
              <PowerOff className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Tắt Tất Cả Bot</span>
            </button>
          )}

          {activeCount > 0 && (
            <button
              onClick={() => setRestartTarget({ isAll: true })}
              disabled={restarting || powerAllLoading}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 text-xs font-semibold border border-amber-500/30 transition-all cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Restart Tất Cả</span>
            </button>
          )}

          <button
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-lg shadow-emerald-950/40 transition-all cursor-pointer"
          >
            <Plus className="w-4 h-4" strokeWidth={1.75} />
            <span>Thêm Worker Mới</span>
          </button>
        </div>
      </div>

      {actionMessage && (
        <div className={`p-4 rounded-xl text-sm flex items-center justify-between border ${
          actionMessage.type === 'success'
            ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
            : 'bg-rose-500/10 border-rose-500/20 text-rose-300'
        }`}>
          <div className="flex items-center gap-2">
            {actionMessage.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" strokeWidth={1.75} />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" strokeWidth={1.75} />
            )}
            <span>{actionMessage.text}</span>
          </div>
          <button
            onClick={() => setActionMessage(null)}
            className="text-xs opacity-70 hover:opacity-100 cursor-pointer ml-4"
          >
            Đóng
          </button>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-sm flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400" strokeWidth={1.75} />
          <span>{error}</span>
        </div>
      )}

      {/* Workers Grid / Table */}
      {loading ? (
        <div className="p-12 text-center text-slate-500 text-sm">
          <span className="inline-block w-6 h-6 border-2 border-emerald-500/30 border-t-emerald-500 rounded-full animate-spin mb-2" />
          <p>Đang tải danh sách Worker...</p>
        </div>
      ) : workers.length === 0 ? (
        <div className="p-12 text-center bg-slate-900/40 border border-slate-800 rounded-2xl">
          <Server className="w-10 h-10 text-slate-600 mx-auto mb-3" strokeWidth={1.75} />
          <h3 className="text-sm font-semibold text-slate-300">Chưa có Worker Node nào</h3>
          <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
            Hệ thống đang chạy đơn lẻ hoặc chưa cấu hình Worker từ xa. Hãy nhấn "Thêm Worker Mới" để liên kết Render Worker.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {workers.map((worker) => {
            const isLocal = worker.type === 'local';
            const isBusy = worker.busy;
            const isOnline = worker.online;
            const isActive = worker.isActive !== false && !worker.paused;
            const isProcessOnline = Boolean(worker.processOnline);
            const isOperating = operatingId === (worker.id || worker._id);

            return (
              <div 
                key={worker.id || worker._id}
                className={`bg-slate-900/70 border rounded-2xl p-5 flex flex-col justify-between transition-all ${
                  !isActive 
                    ? 'border-sky-900/40 bg-slate-900/50' 
                    : isOnline 
                      ? 'border-slate-800 hover:border-slate-700 shadow-sm' 
                      : 'border-rose-950/40'
                }`}
              >
                <div>
                  {/* Top Bar: Name & Status Badge */}
                  <div className="flex items-start justify-between gap-3 mb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="font-bold text-white text-sm tracking-tight">{worker.name}</h3>
                        {isLocal && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-400 border border-blue-500/20 font-mono">
                            Local
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-400 font-mono truncate max-w-[200px] mt-0.5">
                        {worker.url}
                      </p>
                    </div>

                    {/* Status Badge */}
                    <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full border flex items-center gap-1.5 shrink-0 ${
                      !isActive
                        ? isProcessOnline
                          ? 'bg-sky-500/10 text-sky-300 border-sky-500/30'
                          : 'bg-slate-800 text-slate-400 border-slate-700'
                        : isBusy
                          ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                          : isOnline
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                            : 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${
                        !isActive 
                          ? isProcessOnline
                            ? 'bg-sky-400'
                            : 'bg-slate-500' 
                          : isBusy 
                            ? 'bg-amber-400 animate-pulse' 
                            : isOnline 
                              ? 'bg-emerald-400' 
                              : 'bg-rose-400'
                      }`} />
                      <span>
                        {!isActive
                          ? (isProcessOnline ? 'Đã tắt Bot • Worker chạy' : 'Đã tắt Bot')
                          : isBusy
                            ? 'Đang bận'
                            : isOnline
                              ? 'Online'
                              : 'Offline'}
                      </span>
                    </span>
                  </div>

                  {/* Body Metrics: Bot Username, Ping */}
                  <div className="space-y-2 py-3 border-y border-slate-800/60 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400 flex items-center gap-1.5">
                        <Bot className="w-3.5 h-3.5 text-slate-500" strokeWidth={1.75} />
                        <span>Bot In-game:</span>
                      </span>
                      <span className="font-mono font-semibold text-slate-200">
                        {worker.username || 'Chưa đăng nhập'}
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-slate-400 flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-slate-500" strokeWidth={1.75} />
                        <span>Độ trễ (Ping):</span>
                      </span>
                      <span className="font-mono">
                        {worker.latency >= 0 ? (
                          <span className={worker.latency < 200 ? 'text-emerald-400' : 'text-amber-400'}>
                            {worker.latency} ms
                          </span>
                        ) : (
                          <span className="text-slate-500">N/A</span>
                        )}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400 flex items-center gap-1.5 shrink-0">
                        <Globe className="w-3.5 h-3.5 text-slate-500" strokeWidth={1.75} />
                        <span>Proxy:</span>
                      </span>
                      <span className="font-mono text-[11px] truncate max-w-[180px]" title={worker.proxy?.enabled ? worker.proxy.maskedUrl : (worker.proxyAssignment?.assignedProxy?.maskedUrl || 'Trực tiếp')}>
                        {worker.proxy?.enabled ? (
                          <span className="text-sky-400">{worker.proxy.maskedUrl}</span>
                        ) : worker.proxyAssignment?.assignedProxy ? (
                          <span className="text-amber-400">{worker.proxyAssignment.assignedProxy.maskedUrl}</span>
                        ) : (
                          <span className="text-slate-500">Trực tiếp</span>
                        )}
                      </span>
                    </div>

                    {worker.lastHeartbeat && (
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400 flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5 text-slate-500" strokeWidth={1.75} />
                          <span>Heartbeat:</span>
                        </span>
                        <span className="text-slate-400 text-[11px]">
                          {new Date(worker.lastHeartbeat).toLocaleTimeString('vi-VN')}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Card Action Buttons */}
                <div className="mt-4 pt-2 flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleToggle(worker)}
                      disabled={isOperating || powerAllLoading}
                      title={isActive
                        ? 'Ngắt Minecraft Bot khỏi server (Worker vẫn tiếp tục chạy)'
                        : 'Cho phép Minecraft Bot kết nối lại vào server'}
                      className={`px-2.5 py-2 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-40 ${
                        isActive 
                          ? 'bg-slate-800 hover:bg-rose-500/15 hover:text-rose-300 hover:border-rose-500/30 text-slate-300 border-slate-700' 
                          : 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border-emerald-500/30'
                      }`}
                    >
                      {isActive ? (
                        <>
                          <PowerOff className="w-3.5 h-3.5" strokeWidth={1.75} />
                          <span>Tắt Bot</span>
                        </>
                      ) : (
                        <>
                          <Power className="w-3.5 h-3.5" strokeWidth={1.75} />
                          <span>Bật Bot</span>
                        </>
                      )}
                    </button>

                    <button
                      onClick={() => handlePing(worker.id || worker._id)}
                      disabled={isOperating}
                      title="Kiểm tra kết nối tiến trình Worker và đo ping"
                      className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 text-xs transition-all cursor-pointer disabled:opacity-40"
                    >
                      <Activity className={`w-3.5 h-3.5 ${isOperating ? 'animate-spin text-emerald-400' : ''}`} strokeWidth={1.75} />
                    </button>

                    <button
                      onClick={() => setRestartTarget({
                        isAll: false,
                        id: worker.id || worker._id,
                        name: worker.name,
                        username: worker.username
                      })}
                      disabled={isOperating || !isActive || restarting}
                      title="Khởi động lại Bot in-game (Chọn giữ tên hoặc đổi tên)"
                      className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-amber-400 text-xs transition-all cursor-pointer disabled:opacity-40"
                    >
                      <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
                    </button>

                    {worker.proxyAssignment?.mode && worker.proxyAssignment.mode !== 'off' && (
                      <button
                        onClick={() => handleRotateProxy(worker)}
                        disabled={isOperating || !isActive}
                        title="Xoay sang Proxy khác trong Pool"
                        className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-400 text-xs transition-all cursor-pointer disabled:opacity-40"
                      >
                        <Shuffle className="w-3.5 h-3.5" strokeWidth={1.75} />
                      </button>
                    )}
                  </div>

                  {!isLocal && (
                    <button
                      onClick={() => handleDelete(worker.id || worker._id, worker.name)}
                      disabled={isOperating}
                      title="Xóa Worker khỏi MongoDB"
                      className="p-2 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 text-xs transition-all cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modal Thêm Worker Mới */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <h3 className="font-bold text-white text-base flex items-center gap-2">
                <Plus className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
                <span>Thêm Worker Node Mới</span>
              </h3>
              <button 
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-white p-1 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>

            <form onSubmit={handleAddWorker} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  Tên Định Danh
                </label>
                <input
                  type="text"
                  value={addForm.name}
                  onChange={(e) => setAddForm({ ...addForm, name: e.target.value })}
                  placeholder="VD: Render-Worker-02"
                  className="w-full px-3.5 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  URL Worker Node <span className="text-rose-400">*</span>
                </label>
                <input
                  type="url"
                  required
                  value={addForm.url}
                  onChange={(e) => setAddForm({ ...addForm, url: e.target.value })}
                  placeholder="https://kingmc-worker-2.onrender.com"
                  className="w-full px-3.5 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-emerald-500 font-mono"
                />
                <span className="text-[11px] text-slate-400 mt-1 block">
                  Đảm bảo Worker Node đã deploy và đang mở endpoint /health
                </span>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  Mật Khẩu Riêng (Tùy chọn)
                </label>
                <input
                  type="password"
                  value={addForm.secret}
                  onChange={(e) => setAddForm({ ...addForm, secret: e.target.value })}
                  placeholder="Để trống để dùng WORKER_SECRET chung của Master"
                  className="w-full px-3.5 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-500 text-sm focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition-all cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  disabled={adding}
                  className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold shadow-lg shadow-emerald-950/40 transition-all cursor-pointer"
                >
                  {adding ? 'Đang kiểm tra & Thêm...' : 'Lưu Worker vào MongoDB'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <RestartModal
        isOpen={Boolean(restartTarget)}
        onClose={() => setRestartTarget(null)}
        isAll={Boolean(restartTarget?.isAll)}
        targetLabel={restartTarget?.name || 'Worker'}
        currentUsername={restartTarget?.username || ''}
        loading={restarting}
        onConfirm={handleConfirmRestart}
      />
    </div>
  );
}
