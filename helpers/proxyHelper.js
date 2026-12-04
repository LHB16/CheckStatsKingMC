/**
 * helpers/proxyHelper.js - Bộ phân tích định dạng & kết nối TCP Tunnel qua Proxy (SOCKS5, SOCKS4/4a, HTTP CONNECT)
 * @description Thiết kế không phụ thuộc thư viện ngoài (pure Node.js net/dns) để giữ nhánh Worker siêu nhẹ (<100MB).
 */

const net = require('net');
const dns = require('dns');

const SUPPORTED_PROTOCOLS = new Set(['socks5', 'socks4', 'http']);

const SOCKS5_ERROR_MESSAGES = {
  0x01: 'Lỗi chung từ máy chủ SOCKS5 (General SOCKS server failure)',
  0x02: 'Kết nối không được phép bởi rule của Proxy (Connection not allowed)',
  0x03: 'Không thể tới mạng đích (Network unreachable)',
  0x04: 'Không tìm thấy máy chủ đích (Host unreachable)',
  0x05: 'Máy chủ đích từ chối kết nối (Connection refused)',
  0x06: 'TTL đã hết hạn (TTL expired)',
  0x07: 'Proxy không hỗ trợ lệnh CONNECT (Command not supported)',
  0x08: 'Proxy không hỗ trợ loại địa chỉ này (Address type not supported)'
};

function normalizeProtocol(rawProto, fallback = 'socks5') {
  const lower = String(rawProto || '').trim().toLowerCase();
  if (!lower) return SUPPORTED_PROTOCOLS.has(fallback) ? fallback : 'socks5';
  if (lower === 'socks' || lower === 'socks5' || lower === 'socks5h') return 'socks5';
  if (lower === 'socks4' || lower === 'socks4a') return 'socks4';
  if (lower === 'http' || lower === 'https') return 'http';
  return null;
}

/**
 * Chuẩn hóa nhiều định dạng chuỗi hoặc object Proxy thành cấu trúc đồng nhất
 * Hỗ trợ:
 * - socks5://user:pass@ip:port
 * - socks4://ip:port
 * - http://user:pass@ip:port
 * - socks5://ip:port:user:pass
 * - ip:port:user:pass
 * - user:pass@ip:port
 * - ip:port
 */
function parseProxyString(input, defaultProtocol = 'socks5') {
  if (!input) return null;

  const fallbackProto = normalizeProtocol(defaultProtocol, 'socks5') || 'socks5';

  // Trường hợp truyền vào là object đã/đang chuẩn hóa
  if (typeof input === 'object' && input !== null) {
    if (input.raw || input.url) {
      const fromStr = parseProxyString(input.raw || input.url, input.protocol || fallbackProto);
      if (fromStr) {
        return {
          ...fromStr,
          id: input.id || (input._id ? String(input._id) : fromStr.id || null),
          label: input.label !== undefined ? String(input.label).trim() : (fromStr.label || '')
        };
      }
    }

    const protocol = normalizeProtocol(input.protocol, fallbackProto);
    const host = String(input.host || '').trim();
    const port = parseInt(input.port, 10);
    const username = input.username ? String(input.username) : '';
    const password = input.password ? String(input.password) : '';

    if (!protocol || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }

    return buildNormalizedProxy({
      id: input.id || (input._id ? String(input._id) : null),
      label: input.label ? String(input.label).trim() : '',
      protocol,
      host,
      port,
      username,
      password
    });
  }

  let raw = String(input).trim();
  if (!raw || raw.startsWith('#')) return null;

  // Tách protocol nếu có (vd: socks5://..., http://...)
  let protocol = fallbackProto;
  const protoMatch = raw.match(/^([a-zA-Z0-9+.-]+):\/\/(.*)$/);
  if (protoMatch) {
    const norm = normalizeProtocol(protoMatch[1]);
    if (!norm) return null;
    protocol = norm;
    raw = protoMatch[2].trim();
  }

  // Bỏ dấu / ở cuối nếu người dùng dán URL có trailing slash
  raw = raw.replace(/\/+$/, '');
  if (!raw) return null;

  let host = '';
  let portStr = '';
  let username = '';
  let password = '';

  // Định dạng có @: user:pass@host:port hoặc user@host:port
  const atIdx = raw.lastIndexOf('@');
  if (atIdx !== -1) {
    const authPart = raw.slice(0, atIdx);
    const hostPortPart = raw.slice(atIdx + 1);

    const colonAuthIdx = authPart.indexOf(':');
    if (colonAuthIdx !== -1) {
      username = safeDecodeURIComponent(authPart.slice(0, colonAuthIdx));
      password = safeDecodeURIComponent(authPart.slice(colonAuthIdx + 1));
    } else {
      username = safeDecodeURIComponent(authPart);
    }

    const parsedHp = splitHostPort(hostPortPart);
    if (!parsedHp) return null;
    host = parsedHp.host;
    portStr = parsedHp.port;
  } else {
    // Kiểm tra IPv6 dạng [::1]:1080 hoặc [::1]:1080:user:pass
    if (raw.startsWith('[')) {
      const closeBracket = raw.indexOf(']');
      if (closeBracket === -1) return null;
      host = raw.slice(1, closeBracket);
      const rest = raw.slice(closeBracket + 1);
      if (!rest.startsWith(':')) return null;
      const restParts = rest.slice(1).split(':');
      portStr = restParts[0];
      if (restParts.length >= 3) {
        username = restParts[1];
        password = restParts.slice(2).join(':');
      } else if (restParts.length === 2) {
        username = restParts[1];
      }
    } else {
      const parts = raw.split(':');
      if (parts.length === 2) {
        // host:port
        host = parts[0].trim();
        portStr = parts[1].trim();
      } else if (parts.length >= 4) {
        // host:port:user:pass (password có thể chứa dấu :)
        host = parts[0].trim();
        portStr = parts[1].trim();
        username = parts[2];
        password = parts.slice(3).join(':');
      } else {
        return null;
      }
    }
  }

  const port = parseInt(portStr, 10);
  if (!host || /\s/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return buildNormalizedProxy({
    id: null,
    label: '',
    protocol,
    host,
    port,
    username,
    password
  });
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch (e) {
    return str;
  }
}

function splitHostPort(hostPortPart) {
  const s = String(hostPortPart || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx === -1) return null;
    const host = s.slice(1, closeIdx);
    const rest = s.slice(closeIdx + 1);
    if (!rest.startsWith(':')) return null;
    return { host, port: rest.slice(1) };
  }
  const lastColon = s.lastIndexOf(':');
  if (lastColon === -1) return null;
  return {
    host: s.slice(0, lastColon).trim(),
    port: s.slice(lastColon + 1).trim()
  };
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function buildNormalizedProxy({ id = null, label = '', protocol, host, port, username = '', password = '' }) {
  const hostFormatted = formatHostForUrl(host);
  const encodedUser = username ? encodeURIComponent(username) : '';
  const encodedPass = password ? encodeURIComponent(password) : '';

  let authStr = '';
  let maskedAuthStr = '';
  if (username || password) {
    authStr = `${encodedUser}:${encodedPass}@`;
    maskedAuthStr = `${username || 'user'}:****@`;
  }

  const proxyKey = `${protocol}://${username ? `${username}@` : ''}${hostFormatted}:${port}`.toLowerCase();
  const url = `${protocol}://${authStr}${hostFormatted}:${port}`;
  const maskedUrl = `${protocol}://${maskedAuthStr}${hostFormatted}:${port}`;

  return {
    id: id ? String(id) : null,
    label: label || '',
    protocol,
    host,
    port,
    username,
    password,
    proxyKey,
    url,
    maskedUrl
  };
}

/**
 * Parse danh sách nhiều proxy (nhiều dòng hoặc cách nhau bởi dấu phẩy)
 */
function parseProxyList(rawText, defaultProtocol = 'socks5') {
  const valid = [];
  const invalid = [];
  const seenKeys = new Set();

  const lines = String(rawText || '')
    .split(/[\r\n,]+/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#'));

  for (const line of lines) {
    const parsed = parseProxyString(line, defaultProtocol);
    if (!parsed) {
      invalid.push({ line, error: 'Định dạng Proxy không hợp lệ' });
      continue;
    }
    if (seenKeys.has(parsed.proxyKey)) {
      continue;
    }
    seenKeys.add(parsed.proxyKey);
    valid.push(parsed);
  }

  return { valid, invalid };
}

/**
 * Tạo chuỗi chữ ký so sánh xem 2 cấu hình proxy có giống hệt nhau không
 */
function getProxySignature(proxy) {
  if (!proxy) return 'DIRECT';
  const p = parseProxyString(proxy);
  if (!p) return 'DIRECT';
  return `${p.protocol}|${p.host}|${p.port}|${p.username}|${p.password}`;
}

/**
 * Che giấu mật khẩu proxy để hiển thị an toàn lên Log / Dashboard / Discord
 */
function maskProxy(proxy) {
  if (!proxy) return 'Trực tiếp (Direct)';
  const p = parseProxyString(proxy);
  return p ? p.maskedUrl : 'Proxy không hợp lệ';
}

/**
 * Phân giải bản ghi SRV của Minecraft (_minecraft._tcp.<host>) nếu cần
 */
async function resolveMinecraftTarget(host, port = 25565) {
  const numericPort = parseInt(port, 10) || 25565;
  if (numericPort !== 25565 || net.isIP(host) !== 0 || host === 'localhost') {
    return { host, port: numericPort };
  }

  try {
    const records = await Promise.race([
      dns.promises.resolveSrv(`_minecraft._tcp.${host}`),
      new Promise((_, reject) => setTimeout(() => reject(new Error('SRV timeout')), 3000))
    ]);
    if (Array.isArray(records) && records.length > 0) {
      records.sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight));
      const first = records[0];
      if (first && first.name && first.port) {
        return { host: first.name, port: first.port };
      }
    }
  } catch (e) {
    // Không có bản ghi SRV -> dùng host/port gốc
  }

  return { host, port: numericPort };
}

/**
 * Chuyển đổi địa chỉ IPv6 dạng chuỗi sang Buffer 16 byte cho SOCKS5 ATYP=0x04
 */
function ipv6ToBuffer(ip) {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0];
  const parts = clean.split('::');
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = parseInt(full[i] || '0', 16) || 0;
    buf.writeUInt16BE(val, i * 2);
  }
  return buf;
}

/**
 * Bộ đọc tuần tự theo byte trên TCP socket trong giai đoạn bắt tay Proxy
 */
function createSocketReader(socket) {
  let buffer = Buffer.alloc(0);
  let pendingRead = null;
  let closedErr = null;

  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    checkPending();
  };

  const onError = (err) => {
    closedErr = err || new Error('Lỗi TCP socket khi bắt tay Proxy');
    if (pendingRead) {
      const rej = pendingRead.reject;
      pendingRead = null;
      rej(closedErr);
    }
  };

  const onClose = () => {
    closedErr = closedErr || new Error('Proxy đóng kết nối đột ngột trong khi bắt tay');
    if (pendingRead) {
      const rej = pendingRead.reject;
      pendingRead = null;
      rej(closedErr);
    }
  };

  function checkPending() {
    if (!pendingRead) return;
    if (pendingRead.mode === 'exact') {
      if (buffer.length >= pendingRead.length) {
        const result = buffer.subarray(0, pendingRead.length);
        buffer = buffer.subarray(pendingRead.length);
        const res = pendingRead.resolve;
        pendingRead = null;
        res(result);
      }
    } else if (pendingRead.mode === 'until') {
      const idx = buffer.indexOf(pendingRead.delimiter);
      if (idx !== -1) {
        const end = idx + pendingRead.delimiter.length;
        const result = buffer.subarray(0, end);
        buffer = buffer.subarray(end);
        const res = pendingRead.resolve;
        pendingRead = null;
        res(result);
      } else if (buffer.length > pendingRead.maxBytes) {
        const rej = pendingRead.reject;
        pendingRead = null;
        rej(new Error('Phản hồi HTTP Proxy vượt quá giới hạn cho phép'));
      }
    }
  }

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  return {
    readExact(length) {
      if (buffer.length >= length) {
        const result = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        return Promise.resolve(result);
      }
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        pendingRead = { mode: 'exact', length, resolve, reject };
      });
    },
    readUntil(delimiterBuf, maxBytes = 16384) {
      const idx = buffer.indexOf(delimiterBuf);
      if (idx !== -1) {
        const end = idx + delimiterBuf.length;
        const result = buffer.subarray(0, end);
        buffer = buffer.subarray(end);
        return Promise.resolve(result);
      }
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        pendingRead = { mode: 'until', delimiter: delimiterBuf, maxBytes, resolve, reject };
      });
    },
    detach() {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      // Trả lại mọi byte dư vào stream để Mineflayer không bị mất gói tin
      if (buffer.length > 0) {
        const leftover = buffer;
        buffer = Buffer.alloc(0);
        socket.unshift(leftover);
      }
    }
  };
}

async function performSocks5Handshake(socket, proxy, targetHost, targetPort) {
  const reader = createSocketReader(socket);
  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    // 1. Greeting
    const greeting = hasAuth
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);

    const methodReply = await reader.readExact(2);
    if (methodReply[0] !== 0x05) {
      throw new Error(`Phản hồi không phải SOCKS5 (version=0x${methodReply[0].toString(16)})`);
    }

    const chosenMethod = methodReply[1];
    if (chosenMethod === 0xFF) {
      throw new Error('Proxy SOCKS5 từ chối phương thức xác thực (có thể yêu cầu tài khoản/mật khẩu)');
    }

    // 2. Username/Password Auth (RFC 1929)
    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(proxy.username || '', 'utf8');
      const passBuf = Buffer.from(proxy.password || '', 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('Username hoặc Password SOCKS5 vượt quá 255 bytes');
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf
      ]);
      socket.write(authReq);

      const authReply = await reader.readExact(2);
      if (authReply[1] !== 0x00) {
        throw new Error('Xác thực SOCKS5 thất bại (Sai username hoặc password)');
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error(`Proxy SOCKS5 yêu cầu phương thức xác thực không hỗ trợ (0x${chosenMethod.toString(16)})`);
    }

    // 3. CONNECT request
    let addrPart;
    const ipVersion = net.isIP(targetHost);
    if (ipVersion === 4) {
      const octets = targetHost.split('.').map(n => parseInt(n, 10));
      addrPart = Buffer.from([0x01, ...octets]);
    } else if (ipVersion === 6) {
      addrPart = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(targetHost)]);
    } else {
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length > 255) {
        throw new Error('Tên miền đích vượt quá 255 bytes');
      }
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);

    const connectReq = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00]),
      addrPart,
      portBuf
    ]);
    socket.write(connectReq);

    // 4. CONNECT reply
    const header = await reader.readExact(4);
    if (header[0] !== 0x05) {
      throw new Error('Phản hồi SOCKS5 CONNECT không hợp lệ');
    }
    if (header[1] !== 0x00) {
      const reason = SOCKS5_ERROR_MESSAGES[header[1]] || `Mã lỗi SOCKS5: 0x${header[1].toString(16)}`;
      throw new Error(reason);
    }

    const atyp = header[3];
    if (atyp === 0x01) {
      await reader.readExact(4);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0]);
    } else if (atyp === 0x04) {
      await reader.readExact(16);
    } else {
      throw new Error(`SOCKS5 trả về loại địa chỉ không hợp lệ (0x${atyp.toString(16)})`);
    }
    await reader.readExact(2); // BND.PORT

    reader.detach();
  } catch (err) {
    reader.detach();
    throw err;
  }
}

async function performSocks4Handshake(socket, proxy, targetHost, targetPort) {
  const reader = createSocketReader(socket);
  try {
    const userBuf = Buffer.from(proxy.username || '', 'utf8');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);

    let reqBuf;
    if (net.isIP(targetHost) === 4) {
      const octets = targetHost.split('.').map(n => parseInt(n, 10));
      reqBuf = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBuf,
        Buffer.from(octets),
        userBuf,
        Buffer.from([0x00])
      ]);
    } else {
      // SOCKS4a: gửi IP 0.0.0.1 kèm hostname ở cuối
      const hostBuf = Buffer.from(targetHost, 'utf8');
      reqBuf = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBuf,
        Buffer.from([0x00, 0x00, 0x00, 0x01]),
        userBuf,
        Buffer.from([0x00]),
        hostBuf,
        Buffer.from([0x00])
      ]);
    }

    socket.write(reqBuf);
    const reply = await reader.readExact(8);
    if (reply[1] !== 0x5A) {
      const code = reply[1];
      throw new Error(`SOCKS4 từ chối kết nối (Mã lỗi: 0x${code.toString(16)})`);
    }

    reader.detach();
  } catch (err) {
    reader.detach();
    throw err;
  }
}

async function performHttpConnectHandshake(socket, proxy, targetHost, targetPort) {
  const reader = createSocketReader(socket);
  try {
    const hostHeader = `${formatHostForUrl(targetHost)}:${targetPort}`;
    const lines = [
      `CONNECT ${hostHeader} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Proxy-Connection: Keep-Alive'
    ];

    if (proxy.username || proxy.password) {
      const token = Buffer.from(`${proxy.username || ''}:${proxy.password || ''}`).toString('base64');
      lines.push(`Proxy-Authorization: Basic ${token}`);
    }

    lines.push('', '');
    socket.write(lines.join('\r\n'));

    const headerBuf = await reader.readUntil(Buffer.from('\r\n\r\n'), 16384);
    const headerText = headerBuf.toString('utf8');
    const statusLine = headerText.split('\r\n')[0] || '';
    const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
    const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : 0;

    if (statusCode !== 200) {
      throw new Error(`HTTP Proxy từ chối CONNECT: ${statusLine || 'Không có phản hồi hợp lệ'}`);
    }

    reader.detach();
  } catch (err) {
    reader.detach();
    throw err;
  }
}

/**
 * Mở TCP Tunnel tới targetHost:targetPort thông qua Proxy (SOCKS5 / SOCKS4 / HTTP CONNECT)
 */
async function createProxySocket({
  proxy,
  targetHost,
  targetPort = 25565,
  timeoutMs = 15000,
  resolveSrv = true
}) {
  const normalized = parseProxyString(proxy);
  if (!normalized) {
    throw new Error('Cấu hình Proxy không hợp lệ');
  }

  const target = resolveSrv
    ? await resolveMinecraftTarget(targetHost, targetPort)
    : { host: targetHost, port: parseInt(targetPort, 10) || 25565 };

  const socket = await new Promise((resolve, reject) => {
    const sock = net.connect({
      host: normalized.host,
      port: normalized.port
    });
    if (typeof sock.setNoDelay === 'function') {
      sock.setNoDelay(true);
    }
    if (typeof sock.setKeepAlive === 'function') {
      sock.setKeepAlive(true, 15000);
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`Timeout kết nối tới Proxy ${normalized.host}:${normalized.port} (${Math.round(timeoutMs / 1000)}s)`));
      }
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      sock.removeListener('connect', onConnect);
      sock.removeListener('error', onError);
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(sock);
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(new Error(`Không thể kết nối tới Proxy ${normalized.host}:${normalized.port}: ${err.message}`));
    };

    sock.once('connect', onConnect);
    sock.once('error', onError);
  });

  // Hẹn giờ timeout riêng cho bước bắt tay giao thức Proxy
  let handshakeTimer = null;
  try {
    const handshakePromise = (async () => {
      if (normalized.protocol === 'socks5') {
        await performSocks5Handshake(socket, normalized, target.host, target.port);
      } else if (normalized.protocol === 'socks4') {
        await performSocks4Handshake(socket, normalized, target.host, target.port);
      } else if (normalized.protocol === 'http') {
        await performHttpConnectHandshake(socket, normalized, target.host, target.port);
      } else {
        throw new Error(`Giao thức proxy không được hỗ trợ: ${normalized.protocol}`);
      }
    })();

    await Promise.race([
      handshakePromise,
      new Promise((_, reject) => {
        handshakeTimer = setTimeout(() => {
          reject(new Error(`Timeout bắt tay ${normalized.protocol.toUpperCase()} Proxy (${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);
      })
    ]);

    clearTimeout(handshakeTimer);
    socket.setTimeout(0);
    if (typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    if (typeof socket.setKeepAlive === 'function') {
      socket.setKeepAlive(true, 15000);
    }
    return { socket, resolvedTarget: target, proxy: normalized };
  } catch (err) {
    if (handshakeTimer) clearTimeout(handshakeTimer);
    try { socket.destroy(); } catch (e) {}
    throw err;
  }
}

/**
 * Kiểm tra Proxy có kết nối thành công tới máy chủ Minecraft đích và đo độ trễ (ms)
 */
async function testProxyConnection(proxyInput, targetHost = 'kingmc.vn', targetPort = 25565, timeoutMs = 10000) {
  const parsed = parseProxyString(proxyInput);
  if (!parsed) {
    return { success: false, latency: -1, error: 'Định dạng Proxy không hợp lệ' };
  }

  const start = Date.now();
  try {
    const { socket, resolvedTarget } = await createProxySocket({
      proxy: parsed,
      targetHost,
      targetPort,
      timeoutMs,
      resolveSrv: true
    });
    const latency = Date.now() - start;
    try { socket.destroy(); } catch (e) {}
    return {
      success: true,
      latency,
      resolvedTarget,
      maskedUrl: parsed.maskedUrl
    };
  } catch (err) {
    return {
      success: false,
      latency: -1,
      error: err.message,
      maskedUrl: parsed.maskedUrl
    };
  }
}

module.exports = {
  parseProxyString,
  parseProxyList,
  getProxySignature,
  maskProxy,
  resolveMinecraftTarget,
  createProxySocket,
  testProxyConnection
};
