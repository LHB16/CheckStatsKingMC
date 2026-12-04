/**
 * scripts/test_proxy.js - Kiểm thử tự động toàn bộ tính năng Proxy (Parser, SOCKS5/SOCKS4/HTTP Tunnel, Pool Distribute, Shared, Auto-Rotate, Satellite Sync)
 */

const assert = require('assert');
const net = require('net');
const {
  parseProxyString,
  parseProxyList,
  getProxySignature,
  createProxySocket
} = require('../helpers/proxyHelper');
const { ProxyManager } = require('../helpers/proxyManager');
const QueueDispatcher = require('../queue-dispatcher');
const PersistentBot = require('../mc-bot');

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function testParsers() {
  const p1 = parseProxyString('socks5://alice:s3cr3t@1.2.3.4:1080');
  assert.strictEqual(p1.protocol, 'socks5');
  assert.strictEqual(p1.host, '1.2.3.4');
  assert.strictEqual(p1.port, 1080);
  assert.strictEqual(p1.username, 'alice');
  assert.strictEqual(p1.password, 's3cr3t');
  assert(!p1.maskedUrl.includes('s3cr3t'), 'maskedUrl không được lộ password');

  const p2 = parseProxyString('5.6.7.8:8080:bob:pa:ss:word', 'http');
  assert.strictEqual(p2.protocol, 'http');
  assert.strictEqual(p2.host, '5.6.7.8');
  assert.strictEqual(p2.port, 8080);
  assert.strictEqual(p2.username, 'bob');
  assert.strictEqual(p2.password, 'pa:ss:word');

  const p3 = parseProxyString('9.10.11.12:1080');
  assert.strictEqual(p3.protocol, 'socks5');
  assert.strictEqual(p3.port, 1080);
  assert.strictEqual(p3.username, '');

  const bulk = parseProxyList(`
    # comment line
    socks5://u1:p1@10.0.0.1:1080
    socks5://u1:p1@10.0.0.1:1080
    http://10.0.0.2:8080
    10.0.0.3:1080:u3:p3
    invalid_line_here
  `, 'socks5');
  assert.strictEqual(bulk.valid.length, 3);
  assert.strictEqual(bulk.invalid.length, 1);

  assert.strictEqual(
    getProxySignature('socks5://u:p@1.2.3.4:1080'),
    getProxySignature({ protocol: 'socks5', host: '1.2.3.4', port: 1080, username: 'u', password: 'p' })
  );
  console.log('✅ [1/5] Parser & Masking tests passed');
}

async function testTunnels() {
  // Echo target server (giả lập Minecraft server TCP)
  const targetServer = net.createServer((sock) => {
    sock.on('data', (chunk) => sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
  });
  const targetPort = await listenServer(targetServer);

  // 1. Mock SOCKS5 Server (yêu cầu Username/Password auth)
  const socks5Server = net.createServer((clientSock) => {
    let stage = 0;
    let upstream = null;
    clientSock.on('data', (data) => {
      if (stage === 0) {
        // Greeting -> chọn Username/Password (0x02)
        assert.strictEqual(data[0], 0x05);
        stage = 1;
        clientSock.write(Buffer.from([0x05, 0x02]));
      } else if (stage === 1) {
        // Auth RFC 1929
        const uLen = data[1];
        const user = data.subarray(2, 2 + uLen).toString('utf8');
        const pLen = data[2 + uLen];
        const pass = data.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        if (user === 'mcuser' && pass === 'mcpass') {
          stage = 2;
          clientSock.write(Buffer.from([0x01, 0x00]));
        } else {
          clientSock.write(Buffer.from([0x01, 0x01]));
          clientSock.end();
        }
      } else if (stage === 2) {
        // CONNECT request
        assert.strictEqual(data[0], 0x05);
        assert.strictEqual(data[1], 0x01);
        const atyp = data[3];
        let host = '';
        let port = 0;
        if (atyp === 0x01) {
          host = `${data[4]}.${data[5]}.${data[6]}.${data[7]}`;
          port = data.readUInt16BE(8);
        } else if (atyp === 0x03) {
          const len = data[4];
          host = data.subarray(5, 5 + len).toString('utf8');
          port = data.readUInt16BE(5 + len);
        }
        stage = 3;
        upstream = net.connect(port, host, () => {
          // Reply OK (0x00) + BND.ADDR 127.0.0.1:0
          clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        });
        upstream.on('data', (d) => clientSock.write(d));
        upstream.on('close', () => clientSock.end());
      } else if (stage === 3 && upstream) {
        upstream.write(data);
      }
    });
    clientSock.on('close', () => { if (upstream) upstream.destroy(); });
  });
  const socks5Port = await listenServer(socks5Server);

  // 2. Mock SOCKS4a Server
  const socks4Server = net.createServer((clientSock) => {
    let connected = false;
    let upstream = null;
    clientSock.on('data', (data) => {
      if (!connected) {
        assert.strictEqual(data[0], 0x04);
        assert.strictEqual(data[1], 0x01);
        const port = data.readUInt16BE(2);
        const host = `${data[4]}.${data[5]}.${data[6]}.${data[7]}`;
        connected = true;
        upstream = net.connect(port, host, () => {
          clientSock.write(Buffer.from([0x00, 0x5A, 0, 0, 0, 0, 0, 0]));
        });
        upstream.on('data', (d) => clientSock.write(d));
        upstream.on('close', () => clientSock.end());
      } else if (upstream) {
        upstream.write(data);
      }
    });
    clientSock.on('close', () => { if (upstream) upstream.destroy(); });
  });
  const socks4Port = await listenServer(socks4Server);

  // 3. Mock HTTP CONNECT Server (Basic Auth)
  const httpProxyServer = net.createServer((clientSock) => {
    let buf = Buffer.alloc(0);
    let upstream = null;
    clientSock.on('data', (chunk) => {
      if (upstream) {
        upstream.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = buf.subarray(0, idx).toString('utf8');
      const rest = buf.subarray(idx + 4);
      const expectedAuth = 'Basic ' + Buffer.from('httpu:httpp').toString('base64');
      if (!head.includes(`Proxy-Authorization: ${expectedAuth}`)) {
        clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      const m = head.match(/^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.1/i);
      assert(m, 'Phải nhận đúng dòng CONNECT');
      upstream = net.connect(parseInt(m[2], 10), m[1], () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
      });
      upstream.on('data', (d) => clientSock.write(d));
      upstream.on('close', () => clientSock.end());
    });
    clientSock.on('close', () => { if (upstream) upstream.destroy(); });
  });
  const httpProxyPort = await listenServer(httpProxyServer);

  async function verifyEcho(proxyUrl, payloadStr) {
    const { socket } = await createProxySocket({
      proxy: proxyUrl,
      targetHost: '127.0.0.1',
      targetPort,
      timeoutMs: 5000,
      resolveSrv: false
    });
    const echoed = await new Promise((resolve, reject) => {
      socket.once('data', (d) => resolve(d.toString('utf8')));
      socket.once('error', reject);
      socket.write(payloadStr);
    });
    socket.destroy();
    assert.strictEqual(echoed, `ECHO:${payloadStr}`);
  }

  try {
    await verifyEcho(`socks5://mcuser:mcpass@127.0.0.1:${socks5Port}`, 'HELLO_SOCKS5');
    await verifyEcho(`socks4://127.0.0.1:${socks4Port}`, 'HELLO_SOCKS4');
    await verifyEcho(`http://httpu:httpp@127.0.0.1:${httpProxyPort}`, 'HELLO_HTTP');

    // Sai mật khẩu phải báo lỗi rõ ràng
    let authFailed = false;
    try {
      await verifyEcho(`socks5://mcuser:wrong@127.0.0.1:${socks5Port}`, 'FAIL');
    } catch (e) {
      authFailed = true;
    }
    assert(authFailed, 'SOCKS5 sai mật khẩu phải ném lỗi');

    let httpAuthFailed = false;
    try {
      await verifyEcho(`http://httpu:wrong@127.0.0.1:${httpProxyPort}`, 'FAIL');
    } catch (e) {
      httpAuthFailed = true;
    }
    assert(httpAuthFailed, 'HTTP CONNECT sai mật khẩu phải ném lỗi');
  } finally {
    await Promise.all([
      closeServer(targetServer),
      closeServer(socks5Server),
      closeServer(socks4Server),
      closeServer(httpProxyServer)
    ]);
  }
  console.log('✅ [2/5] SOCKS5 / SOCKS4 / HTTP CONNECT tunnel tests passed');
}

async function testProxyManagerModes() {
  const pm = new ProxyManager();
  await pm.addProxies({
    rawText: [
      'socks5://u1:p1@10.0.0.1:1080',
      'socks5://u2:p2@10.0.0.2:1080',
      'http://u3:p3@10.0.0.3:8080'
    ].join('\n')
  });
  const all = pm.getAllProxiesSafe();
  assert.strictEqual(all.length, 3);

  // 1. Chế độ SHARED: tất cả worker dùng chung 1 proxy
  await pm.updateSettings({ mode: 'shared', sharedProxyId: all[0].id });
  const s1 = pm.getProxyForWorker('sat_w1', { name: 'W1', type: 'satellite' });
  const s2 = pm.getProxyForWorker('sat_w2', { name: 'W2', type: 'satellite' });
  const s3 = pm.getProxyForWorker('local', { name: 'Local', type: 'local' });
  assert.strictEqual(s1.proxy.id, all[0].id);
  assert.strictEqual(s2.proxy.id, all[0].id);
  assert.strictEqual(s3.proxy.id, all[0].id);

  // Auto-failover trong chế độ SHARED khi dính IP Limit
  const sharedRot = await pm.reportWorkerProxyIssue('sat_w1', {
    proxyId: all[0].id,
    type: 'ip_limit',
    reason: 'Quá 100 acc/IP'
  });
  assert.strictEqual(sharedRot.rotated, true);
  assert.notStrictEqual(sharedRot.nextProxy.id, all[0].id);
  assert.strictEqual(pm.getSettings().sharedProxyId, sharedRot.nextProxy.id);

  // Reset lại trạng thái proxy 0 để test chế độ DISTRIBUTE
  await pm.resetProxyStatus(all[0].id);

  // 2. Chế độ DISTRIBUTE: 3 workers nhận 3 proxy khác nhau hoàn toàn (1-1)
  await pm.updateSettings({ mode: 'distribute' });
  const d1 = pm.getProxyForWorker('sat_w1', { name: 'W1', type: 'satellite' });
  const d2 = pm.getProxyForWorker('sat_w2', { name: 'W2', type: 'satellite' });
  const d3 = pm.getProxyForWorker('sat_w3', { name: 'W3', type: 'satellite' });
  const unique3 = new Set([d1.proxy.id, d2.proxy.id, d3.proxy.id]);
  assert.strictEqual(unique3.size, 3, '3 Worker với 3 Proxy phải chia 1-1 không trùng');

  // Sticky: gọi lại phải giữ nguyên proxy cũ
  assert.strictEqual(pm.getProxyForWorker('sat_w1').proxy.id, d1.proxy.id);

  // Thêm worker 4 & 5: chia đều (max 2 worker/proxy)
  const d4 = pm.getProxyForWorker('sat_w4', { name: 'W4', type: 'satellite' });
  const d5 = pm.getProxyForWorker('sat_w5', { name: 'W5', type: 'satellite' });
  assert.notStrictEqual(d4.proxy.id, d5.proxy.id, 'Worker 4 và 5 phải chia đều vào 2 proxy khác nhau');

  // Pinning worker 1 vào proxy cụ thể
  const pinTarget = all.find(p => p.id !== d1.proxy.id);
  const pinned = await pm.assignProxyToWorker('sat_w1', pinTarget.id);
  assert.strictEqual(pinned.isPinned, true);
  assert.strictEqual(pinned.proxy.id, pinTarget.id);

  // Auto-rotate trên worker 2 khi gặp IP Limit -> phải chuyển sang proxy khác
  const distRot = await pm.reportWorkerProxyIssue('sat_w2', {
    proxyId: d2.proxy.id,
    type: 'ip_limit',
    reason: 'IP limit test'
  });
  assert.strictEqual(distRot.rotated, true);
  assert.notStrictEqual(distRot.nextProxy.id, d2.proxy.id);

  // 3. Chế độ OFF: tất cả trả về null & managed=true
  await pm.updateSettings({ mode: 'off' });
  const offRes = pm.getProxyForWorker('sat_w1');
  assert.strictEqual(offRes.managed, true);
  assert.strictEqual(offRes.proxy, null);

  console.log('✅ [3/5] ProxyManager (Shared / Distribute / Pin / Auto-Rotate / Off) tests passed');
}

async function testSatelliteAndBotSync() {
  const sharedPm = require('../helpers/proxyManager');
  await sharedPm.addProxies({ rawText: 'socks5://u:p@127.0.0.1:1080\nhttp://127.0.0.1:8080' });
  await sharedPm.updateSettings({ mode: 'distribute' });

  const qd = new QueueDispatcher();

  // Satellite lần đầu poll với proxy=null -> Master phải trả ngay command='update_proxy'
  const poll1 = await qd.handleSatellitePoll({
    workerId: 'wisp_test_1',
    name: 'Wispbyte-Test-1',
    username: 'BotTest1',
    online: true,
    ready: true,
    busy: false,
    proxy: { enabled: false }
  }, 500);
  assert.strictEqual(poll1.command, 'update_proxy');
  assert(poll1.proxyConfig && poll1.proxyConfig.proxy, 'Phải cấp phát proxy cho Satellite Worker');

  // Khi Satellite báo đã gắn đúng proxy -> Long-poll giữ kết nối và thức dậy ngay khi Master pushProxyToWorker
  const assignedProxy = poll1.proxyConfig.proxy;
  const longPollPromise = qd.handleSatellitePoll({
    workerId: 'wisp_test_1',
    name: 'Wispbyte-Test-1',
    username: 'BotTest1',
    online: true,
    ready: true,
    busy: false,
    proxy: {
      enabled: true,
      id: assignedProxy.id,
      protocol: assignedProxy.protocol,
      host: assignedProxy.host,
      port: assignedProxy.port,
      maskedUrl: assignedProxy.maskedUrl
    }
  }, 5000);

  // Xoay proxy và push ngay -> longPollPromise phải resolve tức thì
  const rotRes = await sharedPm.rotateWorkerProxy('sat_wisp_test_1', 'Test push');
  assert.strictEqual(rotRes.rotated, true);
  await qd.pushProxyToWorker('sat_wisp_test_1', rotRes.proxyConfig, 'Test push');
  const wokeResp = await longPollPromise;
  assert.strictEqual(wokeResp.command, 'update_proxy');
  assert.strictEqual(wokeResp.proxyConfig.proxy.id, rotRes.nextProxy.id);

  // Kiểm tra PersistentBot.setProxy (không kết nối thật)
  const dummyBot = new PersistentBot({ username: 'TestBot', password: 'pw', authType: 'offline' }, ['127.0.0.1'], 25565, assignedProxy);
  assert.strictEqual(dummyBot.getProxyInfo().enabled, true);
  assert.strictEqual(dummyBot.setProxy(assignedProxy, { reconnect: false }), false, 'Cùng proxy không được báo đổi');
  assert.strictEqual(dummyBot.setProxy(rotRes.nextProxy, { reconnect: false }), true, 'Khác proxy phải báo đổi');
  assert.strictEqual(dummyBot.getProxyInfo().host, rotRes.nextProxy.host);
  assert.strictEqual(dummyBot.setProxy(null, { reconnect: false }), true, 'Chuyển về Direct phải báo đổi');
  assert.strictEqual(dummyBot.getProxyInfo().enabled, false);

  // Kiểm tra setProxy(reconnect=true) khi chưa attach socket không làm rò rỉ fastReconnectOnce
  assert.strictEqual(dummyBot.setProxy(assignedProxy, { reconnect: true }), true);
  assert.strictEqual(dummyBot.fastReconnectOnce, false, 'Không được rò rỉ fastReconnectOnce khi chưa có socket attach');
  if (dummyBot.reconnectTimeout) {
    clearTimeout(dummyBot.reconnectTimeout);
    dummyBot.reconnectTimeout = null;
  }

  // Kiểm tra Standby Master không được phép ép đồng bộ Proxy qua Satellite Poll hay syncAllWorkersProxy
  qd.setLeadershipCheck(() => false);
  const standbySync = await qd.syncAllWorkersProxy('Standby test');
  assert.strictEqual(standbySync.skippedStandby, true, 'Standby Master phải bỏ qua syncAllWorkersProxy');
  const standbyPoll = await qd.handleSatellitePoll({
    workerId: 'wisp_standby_test',
    name: 'Wispbyte-Standby',
    username: 'BotTest2',
    online: true,
    ready: true,
    busy: false,
    proxy: { enabled: false }
  }, 50);
  assert.notStrictEqual(standbyPoll.command, 'update_proxy', 'Standby Master không được tự gửi update_proxy');
  qd.setLeadershipCheck(null);

  // Kiểm tra lỗi đứt mạng ECONNRESET sau khi spawn (chưa Ready) phải cộng dồn consecutiveProxyErrors, còn kick xác minh bình thường thì không đếm lỗi Proxy
  const EventEmitter = require('events');
  const netTestBot = new PersistentBot(
    { username: 'TestNetBot', password: 'pw', authType: 'offline' },
    ['127.0.0.1'],
    25565,
    assignedProxy
  );
  const emittedProxyErrors = [];
  netTestBot.on('proxyError', (ev) => emittedProxyErrors.push(ev));

  // Mô phỏng Phiên 1: Bị server kick "XÁC MINH THÀNH CÔNG!" rồi đóng socket -> KHÔNG được tính là lỗi Proxy
  const fakeBot1 = new EventEmitter();
  fakeBot1._client = new EventEmitter();
  netTestBot.bot = fakeBot1;
  const conn1 = {
    seq: 1,
    activeProxy: netTestBot.proxyConfig,
    serverKicked: false,
    proxyErrorCounted: false,
    networkErrorMsg: '',
    reachedReady: false
  };
  netTestBot._activeConnState = conn1;
  netTestBot.registerEvents(fakeBot1, conn1);
  fakeBot1.emit('kicked', 'XÁC MINH THÀNH CÔNG! Vui lòng vào lại server');
  fakeBot1.emit('error', new Error('read ECONNRESET'));
  fakeBot1.emit('end', 'socketClosed');
  if (netTestBot.reconnectTimeout) clearTimeout(netTestBot.reconnectTimeout);
  assert.strictEqual(netTestBot.consecutiveProxyErrors, 0, 'Kick xác minh từ server không được tính là lỗi Proxy');
  assert.strictEqual(emittedProxyErrors.length, 0);

  // Mô phỏng Phiên 2 & Phiên 3: Đã spawn vào Lobby nhưng bị đứt ECONNRESET trước khi Ready -> phải tăng lên 1 rồi 2 (không bị xóa về 0 khi spawn lại)
  for (let round = 1; round <= 2; round++) {
    const fakeBotErr = new EventEmitter();
    fakeBotErr._client = new EventEmitter();
    fakeBotErr.players = {};
    fakeBotErr.entity = { position: { x: 0.5, y: 41.0, z: 0.8 } };
    netTestBot.bot = fakeBotErr;
    const connErr = {
      seq: 10 + round,
      activeProxy: netTestBot.proxyConfig,
      serverKicked: false,
      proxyErrorCounted: false,
      networkErrorMsg: '',
      reachedReady: false
    };
    netTestBot._activeConnState = connErr;
    netTestBot.registerEvents(fakeBotErr, connErr);
    fakeBotErr.emit('spawn');
    netTestBot.clearAllTimers();
    fakeBotErr.emit('error', new Error('read ECONNRESET'));
    fakeBotErr.emit('end', 'socketClosed');
    if (netTestBot.reconnectTimeout) clearTimeout(netTestBot.reconnectTimeout);
    assert.strictEqual(netTestBot.consecutiveProxyErrors, round, `Lần đứt ECONNRESET thứ ${round} phải giữ nguyên bộ đếm = ${round}`);
  }
  assert.strictEqual(emittedProxyErrors.length, 2);
  assert.strictEqual(emittedProxyErrors[1].consecutiveErrors, 2);

  console.log('✅ [4/5] Satellite Long-Poll Sync, ECONNRESET Proxy-Error Tracking & PersistentBot.setProxy tests passed');
}

(async () => {
  try {
    await testParsers();
    await testTunnels();
    await testProxyManagerModes();
    await testSatelliteAndBotSync();
    console.log('✅ [5/5] ALL PROXY TESTS PASSED SUCCESSFULLY!');
    process.exit(0);
  } catch (err) {
    console.error('❌ PROXY TEST FAILED:', err);
    process.exit(1);
  }
})();
