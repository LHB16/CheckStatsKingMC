import React, { useState, useEffect } from 'react';
import {
  Globe,
  Plus,
  RefreshCw,
  Activity,
  Shuffle,
  Share2,
  Network,
  WifiOff,
  Trash2,
  Play,
  Pause,
  RotateCcw,
  Lock,
  Pin,
  Server,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  X,
  Save
} from 'lucide-react';
import { api } from '../api';

const MODE_OPTIONS = [
  {
    id: 'off',
    title: 'Tắt (Trực tiếp)',
    desc: 'Workers kết nối trực tiếp tới KingMC, không đi qua Proxy.',
    icon: WifiOff,
    activeClass: 'bg-slate-800/80 border-slate-500 text-white'
  },
  {
    id: 'shared',
    title: 'Dùng chung (Shared)',
    desc: 'Tất cả Workers dùng chung 1 Proxy mặc định (tự dự phòng nếu lỗi).',
    icon: Share2,
    activeClass: 'bg-sky-500/15 border-sky-500/50 text-sky-300'
  },
  {
    id: 'distribute',
    title: 'Tự phân phối (Pool)',
    desc: 'Tự động chia đều nhiều Proxy cho từng Worker (ưu tiên 1-1 không trùng).',
    icon: Network,
    activeClass: 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300'
  }
];

export default function ProxiesPage() {
  const [proxies, setProxies] = useState([]);
  const [workers, setWorkers] = useState([]);
  const [settings, setSettings] = useState({
    mode: 'off',
    sharedProxyId: '',
    autoRotateOnError: true,
    maxWorkersPerProxy: 0,
    cooldownMinutes: 15
  });
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [savingSettings, setSavingSettings] = useState(false);
  const [testingAll, setTestingAll] = useState(false);
  const [rebalancing, setRebalancing] = useState(false);
  const [operatingId, setOperatingId] = useState(null);

  // Modal Thêm Proxy
  const [showAddModal, setShowAddModal] = useState(false);
  const [addForm, setAddForm] = useState({
    defaultProtocol: 'socks5',
    label: '',
    rawText: ''
  });
  const [adding, setAdding] = useState(false);

  const fetchData = async () => {
    try {
      const res = await api.getProxies();
      if (res.data) {
        setProxies(res.data.proxies || []);
        setWorkers(res.data.workers || []);
        setSummary(res.data.summary || null);
        if (res.data.settings) {
          setSettings({
            mode: res.data.settings.mode || 'off',
            sharedProxyId: res.data.settings.sharedProxyId || '',
            autoRotateOnError: res.data.settings.autoRotateOnError ?? true,
            maxWorkersPerProxy: res.data.settings.maxWorkersPerProxy ?? 0,
            cooldownMinutes: res.data.settings.cooldownMinutes ?? 15
          });
        }
      }
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const showNotice = (type, text) => {
    setNotice({ type, text });
    setTimeout(() => {
      setNotice(prev => (prev && prev.text === text ? null : prev));
    }, 6000);
  };

  const handleSaveSettings = async (override = null) => {
    const payload = override ? { ...settings, ...override } : settings;
    setSavingSettings(true);
    try {
      const res = await api.saveProxySettings(payload);
      showNotice('success', res.message || 'Đã lưu cấu hình Proxy và đồng bộ Workers!');
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleAddProxies = async (e) => {
    e.preventDefault();
    if (!addForm.rawText.trim()) return;
    setAdding(true);
    try {
      const res = await api.addProxies(addForm);
      setShowAddModal(false);
      setAddForm({ defaultProtocol: 'socks5', label: '', rawText: '' });
      showNotice('success', res.message || 'Đã nhập Proxy thành công!');
      await fetchData();
    } catch (err) {
      alert(`Lỗi thêm Proxy: ${err.message}`);
    } finally {
      setAdding(false);
    }
  };

  const handleTestAll = async () => {
    setTestingAll(true);
    try {
      const res = await api.testAllProxies();
      showNotice('success', res.message || 'Đã hoàn tất kiểm tra Proxy.');
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setTestingAll(false);
    }
  };

  const handleRebalance = async () => {
    setRebalancing(true);
    try {
      const res = await api.rebalanceProxies();
      showNotice('success', res.message || 'Đã phân phối lại Proxy cho tất cả Workers!');
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setRebalancing(false);
    }
  };

  const handleTestSingle = async (id) => {
    setOperatingId(id);
    try {
      const res = await api.testProxy(id);
      showNotice(res.data?.success ? 'success' : 'error', res.message);
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setOperatingId(null);
    }
  };

  const handleToggleProxy = async (id) => {
    setOperatingId(id);
    try {
      const res = await api.toggleProxy(id);
      showNotice('success', res.message);
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setOperatingId(null);
    }
  };

  const handleResetStatus = async (id) => {
    setOperatingId(id);
    try {
      const res = await api.resetProxyStatus(id);
      showNotice('success', res.message);
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setOperatingId(null);
    }
  };

  const handleDeleteProxy = async (id, maskedUrl) => {
    if (!window.confirm(`Xóa Proxy "${maskedUrl}" khỏi hệ thống?`)) return;
    setOperatingId(id);
    try {
      const res = await api.deleteProxy(id);
      showNotice('success', res.message);
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setOperatingId(null);
    }
  };

  const handleSelectShared = async (proxyId) => {
    setSettings(prev => ({ ...prev, mode: 'shared', sharedProxyId: proxyId }));
    await handleSaveSettings({ mode: 'shared', sharedProxyId: proxyId });
  };

  const handleAssignWorker = async (workerKey, proxyId) => {
    setOperatingId(`w_${workerKey}`);
    try {
      const res = await api.assignProxyToWorker(workerKey, proxyId || null);
      showNotice('success', res.message);
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setOperatingId(null);
    }
  };

  const handleRotateWorker = async (workerKey) => {
    setOperatingId(`w_${workerKey}`);
    try {
      const res = await api.rotateWorkerProxy(workerKey);
      showNotice(res.data?.rotated ? 'success' : 'error', res.message);
      await fetchData();
    } catch (err) {
      showNotice('error', err.message);
    } finally {
      setOperatingId(null);
    }
  };

  const renderStatusBadge = (p) => {
    if (!p.isActive) {
      return (
        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 border border-slate-700">
          Tạm dừng
        </span>
      );
    }
    if (p.status === 'online') {
      return (
        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
          Online
        </span>
      );
    }
    if (p.status === 'limited') {
      return (
        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/30">
          IP Limit{p.inCooldown ? ` (${Math.ceil(p.cooldownRemainingSec / 60)}p)` : ''}
        </span>
      );
    }
    if (p.status === 'dead') {
      return (
        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-400 border border-rose-500/30">
          Lỗi / Dead
        </span>
      );
    }
    return (
      <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
        Chưa test
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-slate-900/60 border border-slate-800 rounded-2xl p-5">
        <div>
          <h2 className="text-base font-bold text-white flex items-center gap-2">
            <Globe className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
            <span>Trung Tâm Điều Phối Proxy Minecraft</span>
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Hỗ trợ SOCKS5, SOCKS4 & HTTP CONNECT. Đồng bộ trực tiếp xuống Local, Render và Satellite Workers (Wispbyte / Bot-Hosting).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={fetchData}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 transition-all cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5 text-slate-400" strokeWidth={1.75} />
            <span>Làm mới</span>
          </button>

          <button
            onClick={handleTestAll}
            disabled={testingAll || proxies.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-sky-300 text-xs font-medium border border-slate-700 transition-all cursor-pointer"
          >
            <Activity className={`w-3.5 h-3.5 ${testingAll ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            <span>{testingAll ? 'Đang kiểm tra...' : 'Test Tất Cả'}</span>
          </button>

          <button
            onClick={handleRebalance}
            disabled={rebalancing || settings.mode === 'off'}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-amber-300 text-xs font-medium border border-slate-700 transition-all cursor-pointer"
          >
            <Shuffle className={`w-3.5 h-3.5 ${rebalancing ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            <span>Phân Phối Lại</span>
          </button>

          <button
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-lg shadow-emerald-950/40 transition-all cursor-pointer"
          >
            <Plus className="w-4 h-4" strokeWidth={1.75} />
            <span>Thêm Proxy</span>
          </button>
        </div>
      </div>

      {/* Alerts */}
      {error && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-sm flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" strokeWidth={1.75} />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className={`p-3.5 rounded-xl border text-xs font-medium flex items-center justify-between gap-2 ${
          notice.type === 'success'
            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
            : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
        }`}>
          <div className="flex items-center gap-2">
            {notice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" strokeWidth={1.75} />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" strokeWidth={1.75} />
            )}
            <span>{notice.text}</span>
          </div>
          <button onClick={() => setNotice(null)} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {/* Mode & Settings Card */}
      <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-white">Chế Độ Phân Phối Proxy</h3>
          {summary && (
            <div className="flex items-center gap-3 text-xs text-slate-400">
              <span>Tổng: <strong className="text-slate-200">{summary.total}</strong></span>
              <span>Online: <strong className="text-emerald-400">{summary.online}</strong></span>
              <span>Limited: <strong className="text-amber-400">{summary.limited}</strong></span>
              <span>Dead: <strong className="text-rose-400">{summary.dead}</strong></span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {MODE_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const isSelected = settings.mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSettings(prev => ({ ...prev, mode: opt.id }))}
                className={`text-left p-4 rounded-xl border transition-all cursor-pointer ${
                  isSelected
                    ? opt.activeClass
                    : 'bg-slate-950/60 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 mb-1.5">
                  <Icon className="w-4 h-4" strokeWidth={1.75} />
                  <span className="font-semibold text-sm">{opt.title}</span>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">{opt.desc}</p>
              </button>
            );
          })}
        </div>

        {/* Dynamic Settings Row */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-800/80">
          {settings.mode === 'shared' && (
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Proxy Dùng Chung Mặc Định
              </label>
              <select
                value={settings.sharedProxyId}
                onChange={(e) => setSettings(prev => ({ ...prev, sharedProxyId: e.target.value }))}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 text-xs font-mono focus:outline-none focus:border-sky-500"
              >
                <option value="">Tự động chọn Proxy khỏe đầu tiên</option>
                {proxies.filter(p => p.isActive).map(p => (
                  <option key={p.id} value={p.id}>
                    {p.label ? `[${p.label}] ` : ''}{p.maskedUrl} ({p.status})
                  </option>
                ))}
              </select>
            </div>
          )}

          {settings.mode === 'distribute' && (
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Tối đa Worker / 1 Proxy (0 = Tự cân bằng)
              </label>
              <input
                type="number"
                min={0}
                max={50}
                value={settings.maxWorkersPerProxy}
                onChange={(e) => setSettings(prev => ({ ...prev, maxWorkersPerProxy: parseInt(e.target.value, 10) || 0 }))}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 text-xs font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
              Thời gian nghỉ khi lỗi / IP Limit (phút)
            </label>
            <input
              type="number"
              min={1}
              max={1440}
              value={settings.cooldownMinutes}
              onChange={(e) => setSettings(prev => ({ ...prev, cooldownMinutes: parseInt(e.target.value, 10) || 15 }))}
              className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 text-xs font-mono focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="flex items-end justify-between gap-3">
            <label className="flex items-center gap-2.5 cursor-pointer select-none py-2">
              <input
                type="checkbox"
                checked={settings.autoRotateOnError}
                onChange={(e) => setSettings(prev => ({ ...prev, autoRotateOnError: e.target.checked }))}
                className="w-4 h-4 rounded border-slate-700 bg-slate-950 accent-emerald-500"
              />
              <span className="text-xs text-slate-200 font-medium">
                Tự xoay Proxy khi lỗi / IP Limit
              </span>
            </label>

            <button
              type="button"
              onClick={() => handleSaveSettings()}
              disabled={savingSettings}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold transition-all cursor-pointer shrink-0"
            >
              <Save className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>{savingSettings ? 'Đang lưu...' : 'Lưu & Đồng bộ'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Proxy Pool List */}
      <div className="bg-slate-900/60 border border-slate-800 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Network className="w-4 h-4 text-sky-400" strokeWidth={1.75} />
            <span>Kho Proxy ({proxies.length})</span>
          </h3>
          <span className="text-xs text-slate-400">
            Mật khẩu xác thực được tự động che trên giao diện & log
          </span>
        </div>

        {loading ? (
          <div className="p-10 text-center text-slate-500 text-sm">
            Đang tải danh sách Proxy...
          </div>
        ) : proxies.length === 0 ? (
          <div className="p-10 text-center">
            <Globe className="w-10 h-10 text-slate-600 mx-auto mb-3" strokeWidth={1.75} />
            <h4 className="text-sm font-semibold text-slate-300">Chưa có Proxy nào trong kho</h4>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              Nhấn nút &quot;Thêm Proxy&quot; ở góc trên để thêm 1 proxy dùng chung hoặc dán danh sách nhiều proxy để tự phân phối cho các Worker.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800/80 text-[11px] font-semibold text-slate-400 uppercase tracking-wider bg-slate-950/40">
                  <th className="py-3 px-4">Proxy / Giao thức</th>
                  <th className="py-3 px-4">Trạng thái</th>
                  <th className="py-3 px-4">Ping / Lỗi</th>
                  <th className="py-3 px-4">Workers đang dùng</th>
                  <th className="py-3 px-4 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-xs">
                {proxies.map((p) => {
                  const isBusy = operatingId === p.id;
                  return (
                    <tr key={p.id} className={`hover:bg-slate-800/30 transition-colors ${!p.isActive ? 'opacity-55' : ''}`}>
                      <td className="py-3.5 px-4">
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 border border-slate-700">
                            {p.protocol}
                          </span>
                          {p.hasAuth && (
                            <Lock className="w-3.5 h-3.5 text-amber-400" strokeWidth={1.75} title="Có xác thực User/Pass" />
                          )}
                          <span className="font-mono font-medium text-slate-100">{p.maskedUrl}</span>
                          {settings.mode === 'shared' && p.isSharedSelected && (
                            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30">
                              SHARED
                            </span>
                          )}
                        </div>
                        {p.label && (
                          <div className="text-[11px] text-slate-400 mt-0.5">{p.label}</div>
                        )}
                        {p.lastError && (
                          <div className="text-[11px] text-rose-400 mt-0.5 truncate max-w-md" title={p.lastError}>
                            {p.lastError}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4">
                        {renderStatusBadge(p)}
                      </td>

                      <td className="py-3.5 px-4 font-mono">
                        <div>
                          {p.latency >= 0 ? (
                            <span className={p.latency < 300 ? 'text-emerald-400' : 'text-amber-400'}>
                              {p.latency} ms
                            </span>
                          ) : (
                            <span className="text-slate-500">N/A</span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400">Lỗi: {p.failCount || 0}</div>
                      </td>

                      <td className="py-3.5 px-4">
                        {p.assignedWorkers && p.assignedWorkers.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {p.assignedWorkers.map(w => (
                              <span
                                key={w.workerKey}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-slate-200 text-[11px]"
                              >
                                {w.isPinned && <Pin className="w-3 h-3 text-amber-400" strokeWidth={1.75} />}
                                <span>{w.name}</span>
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-slate-500">Chưa gán</span>
                        )}
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="flex items-center justify-end gap-1">
                          {p.isActive && (settings.mode !== 'shared' || !p.isSharedSelected) && (
                            <button
                              onClick={() => handleSelectShared(p.id)}
                              disabled={isBusy}
                              title="Đặt làm Proxy dùng chung (Shared)"
                              className="p-1.5 rounded-lg bg-slate-800 hover:bg-sky-500/20 text-sky-400 border border-slate-700 transition-all cursor-pointer disabled:opacity-40"
                            >
                              <Share2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                            </button>
                          )}

                          <button
                            onClick={() => handleTestSingle(p.id)}
                            disabled={isBusy}
                            title="Kiểm tra kết nối tới KingMC"
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-slate-700 transition-all cursor-pointer disabled:opacity-40"
                          >
                            <Activity className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} strokeWidth={1.75} />
                          </button>

                          {(p.status === 'dead' || p.status === 'limited' || p.failCount > 0) && (
                            <button
                              onClick={() => handleResetStatus(p.id)}
                              disabled={isBusy}
                              title="Đặt lại trạng thái & xóa Cooldown"
                              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-400 border border-slate-700 transition-all cursor-pointer disabled:opacity-40"
                            >
                              <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
                            </button>
                          )}

                          <button
                            onClick={() => handleToggleProxy(p.id)}
                            disabled={isBusy}
                            title={p.isActive ? 'Tạm dừng Proxy' : 'Kích hoạt Proxy'}
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-all cursor-pointer disabled:opacity-40"
                          >
                            {p.isActive ? (
                              <Pause className="w-3.5 h-3.5" strokeWidth={1.75} />
                            ) : (
                              <Play className="w-3.5 h-3.5 text-emerald-400" strokeWidth={1.75} />
                            )}
                          </button>

                          <button
                            onClick={() => handleDeleteProxy(p.id, p.maskedUrl)}
                            disabled={isBusy}
                            title="Xóa Proxy"
                            className="p-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 transition-all cursor-pointer disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Worker Proxy Mapping Table */}
      <div className="bg-slate-900/60 border border-slate-800 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Server className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
            <span>Phân Phối Proxy Theo Từng Worker ({workers.length})</span>
          </h3>
          <span className="text-xs text-slate-400">
            Có thể để Tự động hoặc gán cố định (Pin) 1 Proxy riêng cho từng Worker
          </span>
        </div>

        {workers.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Chưa có Worker nào đang hoạt động.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800/80 text-[11px] font-semibold text-slate-400 uppercase tracking-wider bg-slate-950/40">
                  <th className="py-3 px-4">Worker</th>
                  <th className="py-3 px-4">Proxy thực tế đang chạy</th>
                  <th className="py-3 px-4">Gán cố định / Tự động</th>
                  <th className="py-3 px-4 text-right">Xoay nhanh</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-xs">
                {workers.map((w) => {
                  const wKey = w.workerKey || w.id;
                  const isPinned = Boolean(w.proxyAssignment?.isPinned);
                  const pinnedId = isPinned ? (w.proxyAssignment?.assignedProxy?.id || '') : '';
                  const isBusy = operatingId === `w_${wKey}`;
                  const activeUrl = w.proxy?.enabled
                    ? w.proxy.maskedUrl
                    : (w.proxyAssignment?.assignedProxy?.maskedUrl
                        ? `${w.proxyAssignment.assignedProxy.maskedUrl} (chờ đồng bộ)`
                        : 'Trực tiếp');

                  return (
                    <tr key={wKey} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <span className={`w-2 h-2 rounded-full ${w.online ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                          <span className="font-semibold text-slate-100">{w.name}</span>
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                            {w.type}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                          Bot: {w.username || 'N/A'}
                        </div>
                      </td>

                      <td className="py-3 px-4 font-mono">
                        <span className={w.proxy?.enabled ? 'text-sky-300' : 'text-slate-400'}>
                          {activeUrl}
                        </span>
                      </td>

                      <td className="py-3 px-4">
                        <select
                          value={pinnedId}
                          disabled={isBusy}
                          onChange={(e) => handleAssignWorker(wKey, e.target.value)}
                          className="px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-200 text-xs font-mono focus:outline-none focus:border-emerald-500 max-w-xs"
                        >
                          <option value="">Tự động theo chế độ ({settings.mode.toUpperCase()})</option>
                          {proxies.filter(p => p.isActive).map(p => (
                            <option key={p.id} value={p.id}>
                              Ghim: {p.maskedUrl}
                            </option>
                          ))}
                        </select>
                      </td>

                      <td className="py-3 px-4 text-right">
                        <button
                          onClick={() => handleRotateWorker(wKey)}
                          disabled={isBusy || settings.mode === 'off' || proxies.length === 0}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 border border-slate-700 text-sky-300 text-xs font-medium transition-all cursor-pointer"
                        >
                          <Shuffle className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} strokeWidth={1.75} />
                          <span>Đổi Proxy</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal Thêm Proxy (Đơn lẻ hoặc Hàng loạt) */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <h3 className="font-bold text-white text-base flex items-center gap-2">
                <Plus className="w-4 h-4 text-emerald-400" strokeWidth={1.75} />
                <span>Thêm Proxy (Đơn lẻ hoặc Nhiều dòng)</span>
              </h3>
              <button
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-white p-1 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>

            <form onSubmit={handleAddProxies} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                    Giao thức mặc định
                  </label>
                  <select
                    value={addForm.defaultProtocol}
                    onChange={(e) => setAddForm({ ...addForm, defaultProtocol: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 text-xs focus:outline-none focus:border-emerald-500"
                  >
                    <option value="socks5">SOCKS5 (Khuyên dùng cho Minecraft)</option>
                    <option value="http">HTTP CONNECT</option>
                    <option value="socks4">SOCKS4 / 4a</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                    Nhãn nhóm (Tùy chọn)
                  </label>
                  <input
                    type="text"
                    value={addForm.label}
                    onChange={(e) => setAddForm({ ...addForm, label: e.target.value })}
                    placeholder="VD: Proxy-VN"
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-500 text-xs focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  Danh sách Proxy (mỗi dòng 1 proxy) <span className="text-rose-400">*</span>
                </label>
                <textarea
                  rows={6}
                  required
                  value={addForm.rawText}
                  onChange={(e) => setAddForm({ ...addForm, rawText: e.target.value })}
                  placeholder={`socks5://user:pass@1.2.3.4:1080\nhttp://user:pass@5.6.7.8:8080\n9.10.11.12:1080:user:pass\n13.14.15.16:1080`}
                  className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-700 rounded-xl text-slate-100 placeholder-slate-600 text-xs font-mono focus:outline-none focus:border-emerald-500"
                />
                <span className="text-[11px] text-slate-400 mt-1 block">
                  Hỗ trợ: <code className="text-slate-300">protocol://user:pass@ip:port</code>, <code className="text-slate-300">ip:port:user:pass</code>, <code className="text-slate-300">ip:port</code>.
                </span>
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
                  {adding ? 'Đang lưu...' : 'Thêm vào Kho Proxy'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
