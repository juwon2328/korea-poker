'use strict';
/**
 * 섯다 온라인 서버 (Express + Socket.IO) — 2장 섯다 / 3장 섯다
 * - 플레이어마다 다른 화면 정보를 보냄: 다른 사람의 비공개 카드는 절대 전송하지 않음
 * - 정적 클라이언트(public/) 제공
 * - 로비: 방 목록 / 방 만들기 / 코드로 입장
 * - 세션 토큰으로 새로고침·일시적 연결 끊김 후 같은 자리로 복귀 (기본 60초 유예)
 */
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Room, GameError, normalizeSettings, MAX_SEATS, UNIT } = require('./sutda');
const { CHIPS } = require('./chips');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

function createServer(opts = {}) {
  const reconnectGrace = opts.reconnectGrace ?? 60000;
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 16 * 1024 }); // 메시지 최대 16KB
  const LIMITS = { roomsMax: 50, sessionsMax: 1000, perIp: 8, ratePerSec: 15, burst: 30 };
  const trustProxy = opts.trustProxy ?? process.env.TRUST_PROXY === '1';
  const ipConns = new Map();
  const rooms = new Map();    // roomCode -> Room
  const sessions = new Map(); // token -> { token, playerId, name, roomId, sockets:Set, dropTimer }
  const byPlayer = new Map(); // playerId -> session

  app.disable('x-powered-by');
  app.use((_req, res, next) => { // 기본 보안 헤더
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size, sessions: sessions.size }));

  const makeCode = () => {
    let c;
    do c = Array.from({ length: 5 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
    while (rooms.has(c));
    return c;
  };
  const summary = (r) => r.summary();
  const listRooms = () => [...rooms.values()].filter((r) => !r.closed).map(summary);
  let lobbyTimer = null;
  const broadcastLobby = () => {
    if (lobbyTimer) return;
    lobbyTimer = setTimeout(() => { lobbyTimer = null; io.to('lobby').emit('rooms', listRooms()); }, 250);
  };

  const socketsOf = (s) => [...s.sockets].map((id) => io.sockets.sockets.get(id)).filter(Boolean);

  function createRoom(name, settings) {
    const room = new Room({
      id: makeCode(), name, settings, timing: opts.timing,
      onChange: (r) => { // 플레이어별 맞춤 화면 전송
        for (const pid of r.players.keys()) {
          const s = byPlayer.get(pid);
          if (!s) continue;
          const view = r.viewFor(pid);
          for (const sock of socketsOf(s)) if (sock.rooms.has(r.id)) sock.emit('state', view);
        }
        broadcastLobby();
      },
      onClose: (r) => { rooms.delete(r.id); broadcastLobby(); },
    });
    rooms.set(room.id, room);
    return room;
  }

  function enterRoom(s, room) {
    for (const sock of socketsOf(s)) { sock.leave('lobby'); sock.join(room.id); }
    try {
      room.addPlayer({ id: s.playerId, name: s.name });
    } catch (e) {
      for (const sock of socketsOf(s)) { sock.leave(room.id); sock.join('lobby'); }
      throw e;
    }
    s.roomId = room.id;
  }

  function leaveRoom(s) {
    if (!s.roomId) return;
    const rid = s.roomId;
    s.roomId = null;
    for (const sock of socketsOf(s)) { sock.leave(rid); sock.join('lobby'); sock.emit('rooms', listRooms()); }
    const room = rooms.get(rid);
    if (room) room.removePlayer(s.playerId);
  }

  const publicUrls = opts.publicUrls || [];
  let onlineTimer = null;
  const broadcastOnline = () => {
    if (onlineTimer) return;
    onlineTimer = setTimeout(() => { onlineTimer = null; io.emit('online', io.engine.clientsCount); }, 300);
  };

  // 같은 IP에서 과도한 동시 접속 차단
  const ipOf = (socket) => {
    const fwd = trustProxy && socket.handshake.headers['x-forwarded-for'];
    return (fwd ? String(fwd).split(',')[0] : socket.handshake.address || '').trim();
  };
  io.use((socket, next) => {
    const ip = ipOf(socket);
    const n = ipConns.get(ip) || 0;
    if (n >= LIMITS.perIp) return next(new Error('같은 곳에서 너무 많이 접속했습니다.'));
    ipConns.set(ip, n + 1);
    socket.data.ip = ip;
    socket.on('disconnect', () => { const c = (ipConns.get(ip) || 1) - 1; if (c <= 0) ipConns.delete(ip); else ipConns.set(ip, c); });
    next();
  });

  io.on('connection', (socket) => {
    // 요청 속도 제한 (초당 15회, 순간 30회). 계속 초과하면 연결 끊음
    let tokens = LIMITS.burst; let last = Date.now(); let strikes = 0;
    socket.use((_packet, next) => {
      const now = Date.now();
      tokens = Math.min(LIMITS.burst, tokens + ((now - last) / 1000) * LIMITS.ratePerSec);
      last = now;
      if (tokens >= 1) { tokens -= 1; return next(); }
      if (++strikes > 50) socket.disconnect(true);
      return next(new Error('요청이 너무 많습니다.'));
    });
    socket.emit('config', { chips: CHIPS, unit: UNIT, maxSeats: MAX_SEATS, publicUrls });
    broadcastOnline();
    socket.on('disconnect', broadcastOnline);
    const sess = () => sessions.get(socket.data.token);

    // 공통 핸들러: 세션 확인 + GameError를 사용자 메시지로 변환
    const on = (event, fn) => socket.on(event, (payload, cb) => {
      if (typeof payload === 'function') { cb = payload; payload = {}; }
      const reply = typeof cb === 'function' ? cb : () => {};
      try {
        const s = sess();
        if (!s) throw new GameError('먼저 닉네임을 입력해주세요.');
        reply({ ok: true, ...(fn(s, payload || {}) || {}) });
      } catch (e) {
        if (e instanceof GameError) reply({ ok: false, error: e.message, code: e.code });
        else { console.error(`[${event}]`, e); reply({ ok: false, error: '서버 오류가 발생했습니다.' }); }
      }
    });
    const roomOf = (s) => {
      const r = s.roomId && rooms.get(s.roomId);
      if (!r) throw new GameError('참가 중인 방이 없습니다.');
      return r;
    };

    socket.on('hello', (payload, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};
      const name = clean(payload && payload.name, 12);
      if (!name) return reply({ ok: false, error: '닉네임을 입력해주세요. (최대 12자)' });
      let s = payload.token && sessions.get(String(payload.token));
      if (!s) {
        if (sessions.size >= LIMITS.sessionsMax) return reply({ ok: false, error: '서버 접속 인원이 가득 찼습니다.' });
        s = { token: crypto.randomUUID(), playerId: crypto.randomBytes(6).toString('hex'), name, roomId: null, sockets: new Set(), dropTimer: null };
        sessions.set(s.token, s);
        byPlayer.set(s.playerId, s);
      }
      const prev = sess();
      if (prev && prev !== s) prev.sockets.delete(socket.id);
      socket.data.token = s.token;
      s.sockets.add(socket.id);
      if (s.dropTimer) { clearTimeout(s.dropTimer); s.dropTimer = null; }
      if (!s.roomId) s.name = name;

      const room = s.roomId && rooms.get(s.roomId);
      if (room && room.players.has(s.playerId)) {
        socket.join(room.id);
        room.setConnected(s.playerId, true);
      } else {
        s.roomId = null;
        socket.join('lobby');
      }
      reply({ ok: true, token: s.token, playerId: s.playerId, name: s.name, roomId: s.roomId, rooms: listRooms() });
      if (s.roomId) socket.emit('state', rooms.get(s.roomId).viewFor(s.playerId));
    });

    on('listRooms', () => ({ rooms: listRooms() }));

    on('createRoom', (s, p) => {
      const settings = normalizeSettings(p.settings || {});
      if (rooms.size >= LIMITS.roomsMax) throw new GameError('서버의 방 개수가 가득 찼습니다. 기존 방에 입장해주세요.');
      const password = String(p.password || '').trim().slice(0, 20);
      leaveRoom(s);
      const room = createRoom(clean(p.name, 20) || `${s.name}의 테이블`, settings);
      room.password = password || null;
      enterRoom(s, room);
      return { roomId: room.id };
    });

    on('joinRoom', (s, p) => {
      const code = clean(p.roomId, 10).toUpperCase();
      const room = rooms.get(code);
      if (!room || room.closed) throw new GameError('존재하지 않는 방입니다.');
      if (s.roomId === code) return { roomId: code };
      if (room.players.size >= room.settings.maxPlayers) throw new GameError(`방이 가득 찼습니다. (최대 ${room.settings.maxPlayers}명)`);
      if (room.password && String(p.password || '') !== room.password) {
        const e = new GameError(p.password ? '비밀번호가 틀렸습니다.' : '비밀번호가 필요한 방입니다.');
        e.code = 'PASSWORD';
        throw e;
      }
      leaveRoom(s);
      enterRoom(s, room);
      return { roomId: code };
    });

    on('leaveRoom', (s) => { leaveRoom(s); return { rooms: listRooms() }; });
    on('startGame', (s) => { roomOf(s).startGame(s.playerId); });
    on('action', (s, p) => { roomOf(s).action(s.playerId, String(p.type)); });
    on('choose', (s, p) => { roomOf(s).choose(s.playerId, p.ids); });
    on('endGame', (s) => { roomOf(s).endGame(s.playerId); });
    on('restartGame', (s) => { roomOf(s).restartGame(s.playerId); });
    on('chat', (s, p) => { roomOf(s).chat(s.playerId, p.text); });

    socket.on('disconnect', () => {
      const s = sess();
      if (!s) return;
      s.sockets.delete(socket.id);
      if (s.sockets.size) return;
      const room = s.roomId && rooms.get(s.roomId);
      if (room) room.setConnected(s.playerId, false);
      s.dropTimer = setTimeout(() => {
        s.dropTimer = null;
        if (s.sockets.size) return;
        leaveRoom(s);
        sessions.delete(s.token);
        byPlayer.delete(s.playerId);
      }, reconnectGrace);
    });
  });

  return {
    app, server, io, rooms, sessions,
    listen: (port) => new Promise((resolve) => server.listen(port, () => resolve(server.address().port))),
    close: () => new Promise((resolve) => { for (const r of rooms.values()) r.destroy(); io.close(); server.close(() => resolve()); }),
  };
}

if (require.main === module) {
  const { exec } = require('child_process');
  const { startResponder, findServer, localIPv4 } = require('./discovery');
  const port = Number(process.env.PORT) || 3002;
  const openBrowser = (url) => {
    if (process.env.NO_BROWSER === '1') return;
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  };
  const line = '==============================================';
  // 실행 옵션 --server : 다른 서버가 있어도 무조건 내 PC에 새 서버를 띄움
  const cloud = process.env.CLOUD === '1'; // 클라우드 배포: 자동 찾기·브라우저 열기 생략
  const forceServer = cloud || process.argv.includes('--server') || process.env.FORCE_SERVER === '1';

  (async () => {
    console.log('같은 네트워크에서 실행 중인 섯다 서버를 찾는 중...');
    const found = forceServer ? null : await findServer();
    if (found) {
      const url = `http://${found.host}:${found.port}`;
      console.log(line);
      console.log(found.local ? '  이 PC에서 이미 섯다 서버가 실행 중입니다.' : '  같은 네트워크에서 실행 중인 섯다 서버를 찾았습니다!');
      console.log(`  → ${url} 로 접속합니다. (모두 같은 방 목록을 보게 됩니다)`);
      console.log('  ※ 이 창은 서버가 아니므로 닫아도 됩니다. (10초 후 자동 종료)');
      console.log(line);
      openBrowser(url);
      setTimeout(() => process.exit(0), 10000);
      return;
    }

    const lanUrls = cloud ? [] : localIPv4().map((i) => `http://${i.address}:${port}`);
    const srv = createServer({ publicUrls: lanUrls });
    srv.server.on('error', (e) => {
      console.error(e.code === 'EADDRINUSE' ? `\n[오류] ${port}번 포트가 이미 사용 중입니다. 이미 실행 중인 창이 있는지 확인하세요.` : e);
      setTimeout(() => process.exit(1), 15000);
    });
    const p = await srv.listen(port);
    if (cloud) { console.log(`♠ 섯다 서버 실행 중 (포트 ${p})`); return; }
    startResponder(p);
    console.log(line);
    console.log('  🎴 섯다 서버가 실행되었습니다 (이 PC가 서버)');
    console.log(`  이 PC에서 접속       : http://localhost:${p}`);
    if (lanUrls.length) console.log(`  다른 사람 접속 주소   : ${lanUrls.join('  ')}`);
    console.log('  다른 사람이 exe를 실행해도 이 서버로 자동 연결됩니다.');
    console.log('  ※ 이 창을 닫으면 서버가 종료됩니다');
    console.log(line);
    openBrowser(`http://localhost:${p}`);
  })();
}

module.exports = { createServer };
