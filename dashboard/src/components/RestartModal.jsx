import React, { useState, useEffect } from 'react';
import { RotateCcw, ShieldCheck, Shuffle, X } from 'lucide-react';

export default function RestartModal({
  isOpen,
  onClose,
  targetLabel = 'Worker',
  currentUsername = '',
  isAll = false,
  loading = false,
  onConfirm
}) {
  const [changeName, setChangeName] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setChangeName(false);
    }
  }, [isOpen, targetLabel, isAll]);

  if (!isOpen) return null;

  const handleSubmit = (e) => {
    e.preventDefault();
    if (loading) return;
    onConfirm(changeName);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between pb-4 border-b border-slate-800">
          <h3 className="font-bold text-white text-base flex items-center gap-2">
            <RotateCcw className="w-4 h-4 text-amber-400" strokeWidth={1.75} />
            <span>{isAll ? 'Khởi Động Lại Tất Cả Workers' : `Khởi Động Lại ${targetLabel}`}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="text-slate-400 hover:text-white p-1 cursor-pointer disabled:opacity-40"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          {!isAll && currentUsername && (
            <div className="px-3.5 py-2 rounded-xl bg-slate-950/70 border border-slate-800 text-xs text-slate-400 flex items-center justify-between">
              <span>Tài khoản hiện tại:</span>
              <span className="font-mono font-semibold text-slate-200">{currentUsername}</span>
            </div>
          )}

          <p className="text-xs text-slate-400">
            Chọn chế độ tài khoản khi khởi động lại kết nối Minecraft Bot:
          </p>

          <button
            type="button"
            onClick={() => setChangeName(false)}
            className={`w-full text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
              !changeName
                ? 'bg-emerald-500/10 border-emerald-500/50 text-white'
                : 'bg-slate-950/60 border-slate-800 hover:border-slate-700 text-slate-300'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-sm">
                <ShieldCheck className={`w-4 h-4 ${!changeName ? 'text-emerald-400' : 'text-slate-400'}`} strokeWidth={1.75} />
                <span>Giữ nguyên tên & mật khẩu cũ</span>
              </div>
              <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium border ${
                !changeName
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}>
                Mặc định
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
              Chỉ ngắt kết nối và đăng nhập lại bằng tài khoản cũ, giúp hạn chế bị giới hạn 100 acc/IP trên KingMC.
            </p>
          </button>

          <button
            type="button"
            onClick={() => setChangeName(true)}
            className={`w-full text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
              changeName
                ? 'bg-amber-500/10 border-amber-500/50 text-white'
                : 'bg-slate-950/60 border-slate-800 hover:border-slate-700 text-slate-300'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-sm">
                <Shuffle className={`w-4 h-4 ${changeName ? 'text-amber-400' : 'text-slate-400'}`} strokeWidth={1.75} />
                <span>Đổi tên & mật khẩu ngẫu nhiên</span>
              </div>
              <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium border ${
                changeName
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}>
                Random
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
              Tạo mới ngẫu nhiên cả username và password, lưu lại cấu hình mới rồi kết nối lại từ đầu.
            </p>
          </button>

          <div className="pt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={loading}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition-all cursor-pointer disabled:opacity-40"
            >
              Hủy bỏ
            </button>
            <button
              type="submit"
              disabled={loading}
              className={`px-5 py-2 rounded-xl disabled:opacity-50 text-white text-xs font-semibold shadow-lg transition-all cursor-pointer flex items-center gap-1.5 ${
                changeName
                  ? 'bg-amber-600 hover:bg-amber-500 shadow-amber-950/40'
                  : 'bg-emerald-600 hover:bg-emerald-500 shadow-emerald-950/40'
              }`}
            >
              <RotateCcw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
              <span>
                {loading
                  ? 'Đang gửi lệnh...'
                  : (changeName ? 'Đổi tên & Restart' : 'Giữ tên & Restart')}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
