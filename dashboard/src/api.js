/**
 * api.js - Client giao tiếp REST API với Master Node
 */

const TOKEN_KEY = 'kingmc_master_token';

export const authStorage = {
  getToken: () => localStorage.getItem(TOKEN_KEY) || '',
  setToken: (token) => localStorage.setItem(TOKEN_KEY, token),
  clearToken: () => localStorage.removeItem(TOKEN_KEY),
  hasToken: () => !!localStorage.getItem(TOKEN_KEY)
};

async function apiFetch(endpoint, options = {}) {
  const token = authStorage.getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { 'x-worker-secret': token, 'Authorization': `Bearer ${token}` } : {}),
    ...(options.headers || {})
  };

  const res = await fetch(endpoint, {
    ...options,
    headers
  });

  if (res.status === 401) {
    authStorage.clearToken();
    window.dispatchEvent(new Event('auth:unauthorized'));
    throw new Error('Phiên đăng nhập hết hạn hoặc mật khẩu không đúng.');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Lỗi HTTP ${res.status}`);
  }

  return data;
}

export const api = {
  // Auth
  login: async (secret) => {
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ secret })
    });
    if (data.token) {
      authStorage.setToken(data.token);
    }
    return data;
  },
  checkAuth: () => apiFetch('/api/auth/check'),

  // Overview
  getOverview: () => apiFetch('/api/overview'),

  // Workers
  getWorkers: () => apiFetch('/api/workers'),
  addWorker: (workerData) => apiFetch('/api/workers', {
    method: 'POST',
    body: JSON.stringify(workerData)
  }),
  deleteWorker: (id) => apiFetch(`/api/workers/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  }),
  toggleWorker: (id) => apiFetch(`/api/workers/${encodeURIComponent(id)}/toggle`, {
    method: 'PUT'
  }),
  setWorkerPower: (id, enabled) => apiFetch(`/api/workers/${encodeURIComponent(id)}/power`, {
    method: 'POST',
    body: JSON.stringify({ enabled: Boolean(enabled) })
  }),
  setAllWorkersPower: (enabled) => apiFetch('/api/workers-power-all', {
    method: 'POST',
    body: JSON.stringify({ enabled: Boolean(enabled) })
  }),
  pingWorker: (id) => apiFetch(`/api/workers/${encodeURIComponent(id)}/ping`, {
    method: 'POST'
  }),
  restartWorker: (id, changeName = false) => apiFetch(`/api/workers/${encodeURIComponent(id)}/restart`, {
    method: 'POST',
    body: JSON.stringify({ changeName: Boolean(changeName) })
  }),
  restartAllWorkers: (changeName = false) => apiFetch('/api/workers-restart-all', {
    method: 'POST',
    body: JSON.stringify({ changeName: Boolean(changeName) })
  }),

  // Trackers
  getTrackers: () => apiFetch('/api/trackers'),
  addTracker: (playerName, initialBalance) => apiFetch('/api/trackers', {
    method: 'POST',
    body: JSON.stringify({ playerName, initialBalance })
  }),
  deleteTracker: (key) => apiFetch(`/api/trackers/${encodeURIComponent(key)}`, {
    method: 'DELETE'
  }),
  toggleTracker: (key) => apiFetch(`/api/trackers/${encodeURIComponent(key)}/toggle`, {
    method: 'PUT'
  }),
  getTrackerHistory: (key) => apiFetch(`/api/trackers/${encodeURIComponent(key)}/history`),
  checkTrackersNow: () => apiFetch('/api/trackers/check-now', {
    method: 'POST'
  }),

  // Guilds
  getGuilds: () => apiFetch('/api/guilds'),
  getGuildsConfig: () => apiFetch('/api/guilds/config'),
  saveGuildsConfig: (configData) => apiFetch('/api/guilds/config', {
    method: 'POST',
    body: JSON.stringify(configData)
  }),
  getMainGuildResources: (guildId = '') =>
    apiFetch(`/api/guilds/main/resources${guildId ? `?guildId=${encodeURIComponent(guildId)}` : ''}`),
  syncMainChannelPermissions: (payload = {}) => apiFetch('/api/guilds/channel-permissions/sync', {
    method: 'POST',
    body: JSON.stringify(payload)
  }),
  unlockMainChannelPermissions: (payload = {}) => apiFetch('/api/guilds/channel-permissions/unlock', {
    method: 'POST',
    body: JSON.stringify(payload)
  }),

  // Render Rotation
  getRenderAccounts: () => apiFetch('/api/render/accounts'),
  saveRenderAccount: (accountData) => apiFetch('/api/render/accounts', {
    method: 'POST',
    body: JSON.stringify(accountData)
  }),
  deleteRenderAccount: (id) => apiFetch(`/api/render/accounts/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  }),
  testRenderConnection: (data) => apiFetch('/api/render/test-connection', {
    method: 'POST',
    body: JSON.stringify(data)
  }),
  getRenderSettings: () => apiFetch('/api/render/settings'),
  saveRenderSettings: (settings) => apiFetch('/api/render/settings', {
    method: 'POST',
    body: JSON.stringify(settings)
  }),
  triggerManualRotation: (data = {}) => apiFetch('/api/render/rotate-now', {
    method: 'POST',
    body: JSON.stringify(data)
  }),

  // Proxies
  getProxies: () => apiFetch('/api/proxies'),
  addProxies: (payload) => apiFetch('/api/proxies', {
    method: 'POST',
    body: JSON.stringify(payload)
  }),
  saveProxySettings: (settings) => apiFetch('/api/proxies/settings', {
    method: 'PUT',
    body: JSON.stringify(settings)
  }),
  rebalanceProxies: () => apiFetch('/api/proxies/rebalance', {
    method: 'POST'
  }),
  testAllProxies: () => apiFetch('/api/proxies/test-all', {
    method: 'POST'
  }),
  assignProxyToWorker: (workerKey, proxyId) => apiFetch('/api/proxies/assign', {
    method: 'POST',
    body: JSON.stringify({ workerKey, proxyId })
  }),
  rotateWorkerProxy: (workerKey) => apiFetch('/api/proxies/rotate-worker', {
    method: 'POST',
    body: JSON.stringify({ workerKey })
  }),
  deleteProxy: (id) => apiFetch(`/api/proxies/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  }),
  toggleProxy: (id) => apiFetch(`/api/proxies/${encodeURIComponent(id)}/toggle`, {
    method: 'PUT'
  }),
  testProxy: (id) => apiFetch(`/api/proxies/${encodeURIComponent(id)}/test`, {
    method: 'POST'
  }),
  resetProxyStatus: (id) => apiFetch(`/api/proxies/${encodeURIComponent(id)}/reset-status`, {
    method: 'POST'
  }),

  // Analytics / Thống kê sử dụng Bot
  getAnalyticsOverview: (range = 'all', days = 14) =>
    apiFetch(`/api/analytics/overview?range=${encodeURIComponent(range)}&days=${encodeURIComponent(days)}`),
  getAnalyticsCommands: (range = 'all', limit = 50) =>
    apiFetch(`/api/analytics/commands?range=${encodeURIComponent(range)}&limit=${encodeURIComponent(limit)}`),
  getAnalyticsUsers: ({ range = 'all', page = 1, limit = 20, search = '' } = {}) =>
    apiFetch(
      `/api/analytics/users?range=${encodeURIComponent(range)}&page=${encodeURIComponent(page)}&limit=${encodeURIComponent(limit)}&search=${encodeURIComponent(search)}`
    ),
  getAnalyticsUserDetail: (query, range = 'all') =>
    apiFetch(`/api/analytics/users/${encodeURIComponent(query)}?range=${encodeURIComponent(range)}`),
  getAnalyticsLogs: ({ range = 'all', page = 1, limit = 30, search = '', source = 'all', status = 'all' } = {}) =>
    apiFetch(
      `/api/analytics/logs?range=${encodeURIComponent(range)}&page=${encodeURIComponent(page)}&limit=${encodeURIComponent(limit)}&search=${encodeURIComponent(search)}&source=${encodeURIComponent(source)}&status=${encodeURIComponent(status)}`
    ),

  // Banned Users / Quản lý cấm người dùng
  getBans: () => apiFetch('/api/bans'),
  banUser: (payload) => apiFetch('/api/bans', {
    method: 'POST',
    body: JSON.stringify(payload)
  }),
  unbanUser: (userId) => apiFetch(`/api/bans/${encodeURIComponent(userId)}`, {
    method: 'DELETE'
  })
};
