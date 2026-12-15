'use strict';
/**
 * 같은 네트워크(LAN)의 섯다 서버 자동 찾기 (UDP 브로드캐스트)
 * - 서버: DISCOVERY_PORT 로 "누구 있어요?" 질문이 오면 자기 웹 포트를 응답
 * - 실행 시: 먼저 질문을 브로드캐스트 → 응답이 오면 새 서버를 만들지 않고 그 서버로 접속
 */
const dgram = require('dgram');
const os = require('os');

const DISCOVERY_PORT = 41236;
const APP = 'sutda-online';

function localIPv4() {
  return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal);
}

/** 각 네트워크 카드의 브로드캐스트 주소 (예: 192.168.0.255) + 255.255.255.255 + 127.0.0.1 */
function broadcastTargets() {
  const out = new Set(['255.255.255.255', '127.0.0.1']);
  for (const i of localIPv4()) {
    const ip = i.address.split('.').map(Number);
    const mask = i.netmask.split('.').map(Number);
    out.add(ip.map((b, k) => (b | (~mask[k] & 255))).join('.'));
  }
  return [...out];
}

/** 서버 쪽: 질문에 응답 */
function startResponder(webPort) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (msg, rinfo) => {
    try {
      const q = JSON.parse(msg.toString());
      if (q.app !== APP || q.type !== 'who') return;
      const reply = Buffer.from(JSON.stringify({ app: APP, type: 'here', port: webPort }));
      sock.send(reply, rinfo.port, rinfo.address);
    } catch { /* 무시 */ }
  });
  sock.on('error', () => { try { sock.close(); } catch { /* 무시 */ } });
  sock.bind(DISCOVERY_PORT);
  return sock;
}

/** 실행 시: 이미 켜진 서버 찾기. 찾으면 { host, port }, 없으면 null */
function findServer(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const mine = new Set(['127.0.0.1', ...localIPv4().map((i) => i.address)]);
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.close(); } catch { /* 무시 */ } resolve(v); };
    sock.on('error', () => finish(null));
    sock.on('message', (msg, rinfo) => {
      try {
        const r = JSON.parse(msg.toString());
        if (r.app !== APP || r.type !== 'here') return;
        finish({ host: mine.has(rinfo.address) ? 'localhost' : rinfo.address, port: r.port, local: mine.has(rinfo.address) });
      } catch { /* 무시 */ }
    });
    sock.bind(0, () => {
      sock.setBroadcast(true);
      const q = Buffer.from(JSON.stringify({ app: APP, type: 'who' }));
      for (const t of broadcastTargets()) sock.send(q, DISCOVERY_PORT, t, () => {});
    });
    setTimeout(() => finish(null), timeoutMs);
  });
}

module.exports = { startResponder, findServer, localIPv4, DISCOVERY_PORT };
