(() => {
  'use strict';
  const socket = io();
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const fmt = (n) => Number(n).toLocaleString('ko-KR');
  const PHASE = { waiting: '대기 중', dealing: '패 돌리는 중', choose: '패 고르기', betting: '베팅', showdown: '결과', finished: '게임 종료' };
  const VARIANT = { two: '2장 섯다', three: '3장 섯다' };

  let config = { chips: [], unit: 100 };
  const me = { token: sessionStorage.getItem('sd_token'), playerId: null, name: localStorage.getItem('sd_name') || '' };
  let state = null;
  let seen = new Set();
  let seenKey = null;
  let timer = null;
  let modalDismissed = false;
  let pick = [];

  // ───────── 공통 ─────────
  function show(name) {
    for (const s of document.querySelectorAll('.screen')) s.classList.add('hidden');
    $(`#screen-${name}`).classList.remove('hidden');
  }
  let toastTimer;
  function toast(msg, kind = '') {
    const t = $('#toast');
    t.textContent = msg; t.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, 2600);
  }
  const send = (event, payload = {}) => new Promise((resolve) => {
    socket.emit(event, payload, (res) => {
      if (!res || !res.ok) toast((res && res.error) || '요청 실패', 'err');
      resolve(res || { ok: false });
    });
  });
  const chipMeta = (v) => config.chips.find((c) => c.value === v);
  function breakdown(amount) {
    const out = []; let rest = amount;
    for (const c of config.chips) { const n = Math.floor(rest / c.value); if (n > 0) { out.push({ value: c.value, count: n }); rest -= n * c.value; } }
    return out;
  }
  function chipEl(value, cls = 'chip') {
    const m = chipMeta(value) || { label: fmt(value), color: '#555', text: '#fff' };
    const c = el('div', cls, m.label);
    c.style.setProperty('--c', m.color); c.style.setProperty('--t', m.text);
    return c;
  }
  function chipStack(amount, extraCls = '') {
    const wrap = el('div', `stack ${extraCls}`);
    const pile = el('div', 'pile');
    let n = 0;
    for (const { value, count } of breakdown(amount)) {
      for (let i = 0; i < count && n < 8; i++, n++) { const c = chipEl(value, 'chip mini'); c.style.bottom = `${n * 4}px`; pile.append(c); }
    }
    pile.style.height = `${30 + Math.max(0, n - 1) * 4}px`;
    wrap.append(pile, el('div', 'stack-amt', fmt(amount)));
    return wrap;
  }

  // ───────── 화투 카드 (직접 디자인) ─────────
  const MONTH = {
    1: { name: '송학', hanja: '松', color: '#2e6b3a', yeol: '鶴' },
    2: { name: '매조', hanja: '梅', color: '#b8325c', yeol: '鶯' },
    3: { name: '벚꽃', hanja: '櫻', color: '#d4608a', yeol: '幕' },
    4: { name: '흑싸리', hanja: '藤', color: '#4a3a66', yeol: '鳥' },
    5: { name: '난초', hanja: '蘭', color: '#3d4f9a', yeol: '橋' },
    6: { name: '모란', hanja: '牡', color: '#a62d67', yeol: '蝶' },
    7: { name: '홍싸리', hanja: '萩', color: '#b8382b', yeol: '猪' },
    8: { name: '공산', hanja: '月', color: '#34424c', yeol: '雁' },
    9: { name: '국진', hanja: '菊', color: '#b48a12', yeol: '杯' },
    10: { name: '단풍', hanja: '楓', color: '#c8501a', yeol: '鹿' },
  };
  const TTI = { 1: 'hong', 2: 'hong', 3: 'hong', 4: 'cho', 5: 'cho', 7: 'cho', 6: 'cheong', 9: 'cheong', 10: 'cheong' };
  const KIND_KO = { gwang: '광', yeol: '열끗', tti: '띠' };
  const cardTitle = (c) => `${c.month}월 ${MONTH[c.month].name} ${KIND_KO[c.kind]}`;

  /** 표준 화투 그림 (Louie Mantia, CC BY-SA 4.0) + 광 카드에 한국식 '光' 표시 */
  function hwatu(card) {
    if (card.hidden) { const b = el('div', 'hw back'); b.append(el('span', 'hw-back-mark', '花')); return b; }
    const c = el('div', `hw img k-${card.kind}`);
    c.title = cardTitle(card);
    const img = document.createElement('img');
    img.src = `hwatu/${card.month}${card.kind[0]}.svg`;
    img.alt = cardTitle(card); img.draggable = false;
    c.append(img);
    if (card.kind === 'gwang') c.append(el('span', 'hw-gwang', '光'));
    return c;
  }
  function cardEl(card) {
    const c = hwatu(card);
    c.dataset.id = card.id;
    if (!seen.has(card.id)) { c.classList.add(card.revealed ? 'reveal' : 'deal'); seen.add(card.id); }
    return c;
  }

  // ───────── 접속 / 로비 ─────────
  socket.on('config', (cfg) => { config = cfg; renderServerBar(); });
  socket.on('connect', () => { if (me.name) hello(me.name); else show('login'); });
  socket.on('disconnect', () => toast('서버 연결이 끊겼습니다. 재접속 중...', 'err'));
  socket.on('online', (n) => { $('#srv-online').textContent = n; });

  function hello(name) {
    socket.emit('hello', { token: me.token, name }, (res) => {
      if (!res.ok) { show('login'); return toast(res.error, 'err'); }
      me.token = res.token; me.playerId = res.playerId; me.name = res.name;
      sessionStorage.setItem('sd_token', me.token);
      localStorage.setItem('sd_name', me.name);
      $('#lobby-name').textContent = me.name;
      if (res.roomId) show('table');
      else { state = null; show('lobby'); renderRooms(res.rooms); }
    });
  }
  $('#login-form').addEventListener('submit', (e) => { e.preventDefault(); const n = $('#login-name').value.trim(); if (n) hello(n); });
  $('#login-name').value = me.name;
  $('#btn-rename').addEventListener('click', () => { const n = prompt('새 닉네임 (최대 12자)', me.name); if (n && n.trim()) hello(n.trim()); });

  function shareUrl() {
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!local) return location.origin;
    const port = location.port ? `:${location.port}` : '';
    const lan = (config.publicUrls || []).map((u) => u.replace(/:\d+$/, port));
    return lan[0] || location.origin;
  }
  function renderServerBar() {
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    $('#srv-addr').textContent = local ? `이 PC (${shareUrl()})` : location.origin;
  }
  function copyText(text, label) {
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(() => toast(`${label} 복사됨: ${text}`), () => prompt(label, text));
    else prompt(`${label}를 복사해 다른 사람에게 보내주세요`, text);
  }
  $('#btn-copy-addr').addEventListener('click', () => copyText(shareUrl(), '접속 주소'));

  socket.on('rooms', renderRooms);
  function renderRooms(list) {
    const box = $('#room-list');
    box.innerHTML = '';
    if (!list || !list.length) { box.append(el('div', 'empty', '열린 방이 없습니다. 오른쪽에서 방을 만들어보세요!')); return; }
    for (const r of list) {
      const row = el('div', `room ${r.variant}`);
      const info = el('div', 'room-info');
      const title = el('div', 'room-name');
      title.append(el('span', `vtag ${r.variant}`, VARIANT[r.variant]), el('span', '', `${r.locked ? ' 🔒 ' : ' '}${r.name}`));
      info.append(title, el('div', 'muted', `코드 ${r.id} · 방장 ${r.host} · 시작 ${fmt(r.startMoney)} · ${r.stakes}`));
      const right = el('div', 'room-right');
      right.append(el('span', `pill ${r.phase}`, PHASE[r.phase] || r.phase));
      right.append(el('span', 'count', r.players ? `${r.players}/${r.maxPlayers}` : `빈 방 0/${r.maxPlayers}`));
      const btn = el('button', 'btn sm', r.players >= r.maxPlayers ? '만석' : '입장');
      btn.disabled = r.players >= r.maxPlayers;
      btn.addEventListener('click', () => joinRoom(r.id, r.locked));
      right.append(btn);
      row.append(info, right);
      box.append(row);
    }
  }
  async function joinRoom(code, locked) {
    const msg = $('#join-msg');
    msg.textContent = '';
    let password = '';
    if (locked) { password = prompt('🔒 방 비밀번호를 입력하세요'); if (password === null) return; }
    let res = await new Promise((r) => socket.emit('joinRoom', { roomId: code, password }, r));
    if (!res.ok && res.code === 'PASSWORD' && !locked) {
      const pw = prompt('🔒 비밀번호가 필요한 방입니다. 비밀번호를 입력하세요');
      if (pw === null) return;
      res = await new Promise((r) => socket.emit('joinRoom', { roomId: code, password: pw }, r));
    }
    if (res.ok) { $('#join-code').value = ''; modalDismissed = false; show('table'); }
    else { toast(res.error || '입장 실패', 'err'); msg.textContent = `⚠ ${res.error || '입장 실패'} (코드: ${String(code).toUpperCase()})`; }
  }
  $('#btn-refresh').addEventListener('click', async () => { const r = await send('listRooms'); if (r.ok) renderRooms(r.rooms); });
  $('#join-form').addEventListener('submit', (e) => { e.preventDefault(); const c = $('#join-code').value.trim(); if (c) joinRoom(c); });
  $('#create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const settings = {
      variant: f.querySelector('[name=variant]:checked').value, startMoney: Number(f.startMoney.value),
      maxPlayers: Number(f.maxPlayers.value), turnSeconds: Number(f.turnSeconds.value), ante: Number(f.ante.value),
    };
    const res = await send('createRoom', { name: f.name.value, password: f.password.value, settings });
    if (res.ok) { modalDismissed = false; show('table'); }
  });

  // ───────── 테이블 ─────────
  socket.on('state', (s) => {
    const prev = state;
    state = s;
    if ($('#screen-table').classList.contains('hidden')) show('table');
    if (s.phase !== 'finished') modalDismissed = false;
    if (s.phase !== 'choose') pick = [];
    timer = s.timer ? { end: performance.now() + s.timer.remaining, total: s.timer.total } : null;
    renderTable();
    announce(prev, s);
  });

  const mySeat = () => state && state.seats.find((p) => p && p.id === me.playerId);
  const ANGLES = {
    2: [120, 300], 3: [120, 210, 330], 4: [120, 195, 345, 60],
    5: [120, 180, 245, 295, 0], 6: [120, 166, 226, 314, 14, 60],
  };
  function seatPos(seatIdx, n, mine) {
    const rel = (seatIdx - mine + n) % n;
    const a = (ANGLES[n] || ANGLES[6])[rel] * Math.PI / 180;
    return { x: 50 + 40 * Math.cos(a), y: 50 + 41 * Math.sin(a) };
  }

  function renderTable() {
    const s = state;
    if (!s) return;
    const my = mySeat();
    const isHost = s.hostId === me.playerId;
    const key = `${s.handNo}-${s.rematchCount}`;
    if (seenKey !== key) { seen = new Set(); seenKey = key; }

    $('#t-name').textContent = s.name;
    $('#t-code').textContent = `코드 ${s.id}`;
    $('#t-variant').textContent = VARIANT[s.settings.variant];
    $('#t-phase').textContent = s.phase === 'betting' ? `${s.street === 0 ? '첫' : '마지막'} 베팅` : PHASE[s.phase];
    $('#t-phase').className = `pill ${s.phase}`;
    $('#t-hand').textContent = s.handNo ? `${s.handNo}번째 판${s.rematchCount ? ` · 재경기 ${s.rematchCount}` : ''}` : '판 -';
    $('#t-stakes').textContent = `판돈 ${fmt(s.settings.ante)}`;

    const showdown = s.phase === 'showdown' && s.results && s.results.pots && s.results.pots.length && !s.results.uncontested;
    const winners = new Set((s.results && s.results.pots ? s.results.pots : []).flatMap((p) => p.winners));

    const pot = $('#pot');
    pot.classList.toggle('hidden', !s.pot);
    pot.innerHTML = '';
    if (s.pot) {
      pot.append(el('span', 'pot-label', '판돈'), chipStack(s.pot, 'pot-stack'));
      if (s.carry) pot.append(el('span', 'carry', `이월 ${fmt(s.carry)}`));
    }
    $('#deck').classList.toggle('hidden', !['dealing', 'betting', 'choose'].includes(s.phase));

    const ring = $('#ring');
    for (const x of ring.querySelectorAll('.seat, .bet, .sun')) x.remove();
    const n = s.seats.length;
    const mine = my ? my.seat : 0;
    s.seats.forEach((p, i) => {
      const pos = seatPos(i, n, mine);
      const seat = el('div', 'seat');
      seat.style.left = `${pos.x}%`; seat.style.top = `${pos.y}%`;
      if (!p) { seat.classList.add('empty'); seat.append(el('div', 'seat-empty', '빈 자리')); ring.append(seat); return; }
      const isMe = p.id === me.playerId;
      if (isMe) seat.classList.add('me');
      if (s.turn && s.turn.playerId === p.id) seat.classList.add('active');
      if (p.folded) seat.classList.add('folded');
      if (p.status === 'bankrupt') seat.classList.add('bankrupt');
      if (!p.connected) seat.classList.add('offline');
      if (showdown && winners.has(p.id)) seat.classList.add('winner');

      const cards = el('div', `hws ${isMe ? 'mine' : ''}`);
      p.cards.forEach((c) => cards.append(cardEl(c)));
      if (p.chooseDone === false && s.phase === 'choose') seat.append(el('div', 'badge thinking', '패 고르는 중…'));
      seat.append(cards);

      const plate = el('div', 'plate');
      const nameRow = el('div', 'pname');
      if (p.id === s.hostId) nameRow.append(el('span', 'crown', '👑'));
      nameRow.append(el('span', '', p.name));
      if (isMe) nameRow.append(el('span', 'tag', '나'));
      if (!p.connected) nameRow.append(el('span', 'tag off', p.leaving ? '퇴장' : '오프라인'));
      plate.append(nameRow, el('div', 'pbal', p.status === 'bankrupt' ? '💸 파산' : fmt(p.stack)));
      seat.append(plate);

      if (p.handName) seat.append(el('div', `badge hand ${winners.has(p.id) && showdown ? 'win' : ''} ${p.special ? 'special' : ''}`, p.special ? `${p.handName} 발동!` : p.handName));
      if (s.phase === 'showdown' && p.won > 0) seat.append(el('div', 'badge won', `+${fmt(p.won)}`));
      else if (p.last && p.inHand && !p.handName) seat.append(el('div', `badge act ${p.last.type}`, p.last.label));
      ring.append(seat);

      if (p.bet > 0) {
        const b = el('div', 'bet');
        b.style.left = `${pos.x + (50 - pos.x) * 0.42}%`; b.style.top = `${pos.y + (46 - pos.y) * 0.42}%`;
        b.append(chipStack(p.bet));
        ring.append(b);
      }
      if (s.sunId === p.id) {
        const d = el('div', 'sun', '先');
        d.title = '선 (이번 판 선)';
        d.style.left = `${pos.x + (50 - pos.x) * 0.2 + 5}%`; d.style.top = `${pos.y + (46 - pos.y) * 0.2}%`;
        ring.append(d);
      }
    });

    $('#status-text').textContent = statusText(s, my, isHost);
    const banner = $('#result-banner');
    banner.innerHTML = '';
    if (s.phase === 'showdown' && s.results) {
      banner.classList.remove('hidden');
      if (s.results.rematch) {
        banner.classList.add('rematch');
        banner.append(el('div', 'rb-row', `🔁 재경기! ${s.results.rematch.reason}`), el('div', 'rb-sub', `판돈 ${fmt(s.results.rematch.carry)} 이월 · 해당 플레이어끼리 다시 승부`));
      } else {
        banner.classList.remove('rematch');
        for (const pt of s.results.pots) {
          const names = pt.winners.map((id) => (s.seats.find((x) => x && x.id === id) || { name: '?' }).name).join(', ');
          banner.append(el('div', 'rb-row', `🏆 ${names} ${fmt(pt.amount)}${pt.hand ? ` · ${pt.hand}` : ' (모두 다이)'}`));
        }
      }
    } else banner.classList.add('hidden');

    $('#me-balance').textContent = my ? fmt(my.stack) : '-';
    const sum = $('#me-chips');
    sum.innerHTML = '';
    if (my) for (const { value, count } of my.chips) { const it = el('div', 'chip-count'); it.append(chipEl(value, 'chip tiny'), el('span', '', `×${count}`)); sum.append(it); }
    renderMyHand(s, my);
    renderControls(s, my, isHost);
    renderLog(s.log);
    renderRanks(s);
    renderModal(s, isHost);
    animateDeals([...document.querySelectorAll('#screen-table .hw.deal')]);
  }

  function statusText(s, my, isHost) {
    const turnP = s.turn && s.seats.find((p) => p && p.id === s.turn.playerId);
    switch (s.phase) {
      case 'waiting': return isHost ? '2명 이상 모이면 [게임 시작]을 눌러주세요' : '방장이 게임을 시작하기를 기다리는 중…';
      case 'dealing': return '패를 돌리는 중…';
      case 'choose': return my && my.inHand && my.chooseDone === false ? '3장 중 쓸 패 2장을 고르세요' : '다른 사람이 패를 고르는 중…';
      case 'betting': if (!turnP) return ''; return turnP.id === me.playerId ? '🎯 당신의 차례입니다' : `${turnP.name}님의 차례`;
      case 'showdown': return s.results && s.results.rematch ? '재경기를 준비하는 중…' : '패를 공개합니다 — 잠시 후 다음 판';
      case 'finished': return '게임이 종료되었습니다';
      default: return '';
    }
  }

  function renderMyHand(s, my) {
    const box = $('#myhand');
    const m = s.mine;
    if (!m || !my || !my.inHand) {
      box.classList.add('empty');
      $('#mh-label').textContent = '현재 족보';
      $('#mh-name').textContent = my && my.folded ? '이번 판 다이' : '-';
      return;
    }
    box.classList.remove('empty');
    box.classList.toggle('final', !!m.final);
    $('#mh-label').textContent = m.final ? '최종 족보' : my.folded ? '다이한 패' : '현재 족보';
    $('#mh-name').textContent = m.name;
  }
  $('#mh-link').addEventListener('click', () => switchTab('ranks'));

  // ───────── 컨트롤 ─────────
  const ORDER = ['fold', 'check', 'bbing', 'call', 'ddadang', 'quarter', 'half'];
  function renderControls(s, my, isHost) {
    const myTurn = s.phase === 'betting' && s.turn && s.turn.playerId === me.playerId && s.turn.actions;
    const actBox = $('#action-box');
    actBox.innerHTML = '';
    actBox.classList.toggle('hidden', !myTurn);
    if (myTurn) {
      for (const k of ORDER) {
        const a = s.turn.actions[k];
        if (!a) continue;
        const b = el('button', `btn act a-${k}`);
        b.append(el('span', 'a-label', a.allIn ? `${a.label} (올인)` : a.label));
        if (k === 'call') b.append(el('span', 'a-amt', fmt(Math.min(s.turn.toCall, my ? my.stack : s.turn.toCall))));
        else if (a.to !== undefined) b.append(el('span', 'a-amt', `→ ${fmt(a.to)}`));
        b.addEventListener('click', () => send('action', { type: k }));
        actBox.append(b);
      }
    }
    const chooseBox = $('#choose-box');
    const choosing = s.phase === 'choose' && my && my.inHand && my.chooseDone === false && s.mine && s.mine.combos;
    chooseBox.classList.toggle('hidden', !choosing);
    if (choosing) renderChoose(my, s.mine);

    const idle = $('#idle-msg');
    let msg = '';
    if (my && my.status === 'bankrupt') msg = '💸 파산했습니다. 관전만 가능합니다.';
    else if (!myTurn && !choosing && my && ['betting', 'dealing', 'choose'].includes(s.phase)) {
      msg = my.inHand ? (my.folded ? '이번 판은 다이했습니다.' : my.allIn ? '올인 — 결과를 기다리는 중' : '상대 차례입니다') : '이번 판은 구경 중입니다 (다음 판부터 참가)';
    }
    idle.textContent = msg;
    idle.classList.toggle('hidden', !msg);

    $('#host-controls').classList.toggle('hidden', !isHost || s.phase === 'finished');
    $('#btn-start').classList.toggle('hidden', s.phase !== 'waiting');
    $('#btn-end').classList.toggle('hidden', !(s.phase === 'waiting' || (s.phase === 'showdown' && !(s.results && s.results.rematch))));
  }

  function renderChoose(my, mine) {
    $('#choose-title').textContent = pick.length < 2 ? `쓸 패 2장을 고르세요 (${pick.length}/2)` : '선택 완료를 눌러주세요';
    const box = $('#choose-cards');
    box.innerHTML = '';
    for (const c of my.cards) {
      const wrap = el('button', 'pick');
      wrap.type = 'button';
      wrap.append(hwatu(c));
      if (pick.includes(c.id)) { wrap.classList.add('open'); wrap.append(el('span', 'pick-tag', '사용')); }
      else if (pick.length === 2) wrap.classList.add('discard');
      wrap.addEventListener('click', () => {
        if (pick.includes(c.id)) pick = pick.filter((x) => x !== c.id);
        else if (pick.length < 2) pick.push(c.id);
        else pick = [pick[1], c.id];
        renderChoose(my, mine);
      });
      box.append(wrap);
    }
    // 조합 미리보기
    const pv = $('#choose-preview');
    pv.innerHTML = '';
    for (const cb of [...mine.combos].sort((a, b) => b.score - a.score)) {
      const chosen = pick.length === 2 && cb.ids.every((id) => pick.includes(id));
      const names = cb.ids.map((id) => { const c = my.cards.find((x) => x.id === id); return `${c.month}${c.kind === 'gwang' ? '광' : ''}`; }).join('+');
      const b = el('button', `combo ${chosen ? 'on' : ''}`, `${names} = ${cb.name.replace(/ \(.*\)$/, '')}`);
      b.type = 'button';
      b.addEventListener('click', () => { pick = [...cb.ids]; renderChoose(my, mine); });
      pv.append(b);
    }
    $('#btn-choose-ok').disabled = pick.length !== 2;
  }
  $('#btn-choose-reset').addEventListener('click', () => { pick = []; const my = mySeat(); if (my && state.mine && state.mine.combos) renderChoose(my, state.mine); });
  $('#btn-choose-ok').addEventListener('click', () => send('choose', { ids: pick }));

  // ───────── 족보표 탭 ─────────
  function switchTab(name) {
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
    $('#tab-log').classList.toggle('hidden', name !== 'log');
    $('#tab-ranks').classList.toggle('hidden', name !== 'ranks');
  }
  for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => switchTab(t.dataset.tab));

  const RANKS = [
    { group: '광땡' },
    { name: '38광땡', ex: ['3g', '8g'], desc: '3월 광 + 8월 광. 최고의 패', score: [1000, 1000] },
    { name: '18광땡 · 13광땡', ex: ['1g', '8g'], desc: '광 두 장. 둘은 같은 서열', score: [900, 900] },
    { group: '땡' },
    { name: '장땡', ex: ['10y', '10t'], desc: '10월 두 장 (땡 중 최고)', score: [810, 810] },
    { name: '9땡 ~ 1땡(삥땡)', ex: ['9y', '9t'], desc: '같은 월 두 장. 숫자가 클수록 높음', score: [801, 809] },
    { group: '중간 족보' },
    { name: '알리', ex: ['1t', '2t'], desc: '1 + 2', score: [700, 700] },
    { name: '독사', ex: ['1t', '4t'], desc: '1 + 4', score: [690, 690] },
    { name: '구삥', ex: ['1t', '9t'], desc: '1 + 9', score: [680, 680] },
    { name: '장삥', ex: ['1t', '10t'], desc: '1 + 10', score: [670, 670] },
    { name: '장사', ex: ['10t', '4t'], desc: '10 + 4', score: [660, 660] },
    { name: '세륙', ex: ['4t', '6t'], desc: '4 + 6', score: [650, 650] },
    { group: '끗' },
    { name: '갑오 (9끗)', ex: ['2t', '7t'], desc: '두 수를 더한 끝자리가 9', score: [609, 609] },
    { name: '8끗 ~ 1끗', ex: ['3t', '5t'], desc: '끝자리가 높을수록 높음', score: [601, 608] },
    { name: '망통 (0끗)', ex: ['2t', '8y'], desc: '끝자리가 0. 가장 낮음', score: [600, 600] },
    { group: '특수 족보' },
    { name: '암행어사', ex: ['4y', '7y'], desc: '4·7 열끗. 13·18광땡을 잡음 (38광땡은 못 잡음). 그 외엔 1끗', special: 'amhaeng' },
    { name: '땡잡이', ex: ['3g', '7y'], desc: '3광 + 7열끗. 1~9땡을 잡음 (장땡은 못 잡음). 그 외엔 망통', special: 'ddaengjabi' },
    { name: '구사', ex: ['4t', '9t'], desc: '4 + 9. 상대 최고패가 알리 이하면 재경기. 그 외엔 3끗', special: 'gusa' },
    { name: '멍텅구리구사', ex: ['4y', '9y'], desc: '4·9 열끗. 상대 최고패가 9땡 이하면 재경기. 그 외엔 3끗', special: 'mgusa' },
  ];
  let ranksKey = '';
  function renderRanks(s) {
    const m = s.mine;
    const key = `${s.settings.variant}-${m ? m.score : ''}-${m ? m.special : ''}`;
    if (key === ranksKey) return;
    ranksKey = key;
    const box = $('#ranks');
    box.innerHTML = '';
    box.append(el('div', 'ranks-head', '위에 있을수록 강한 패 · 두 장으로 승부'));
    for (const r of RANKS) {
      if (r.group) { box.append(el('div', 'rank-group', r.group)); continue; }
      const isMine = m && m.score !== null && m.score !== undefined && (r.special ? m.special === r.special : !m.special && m.score >= r.score[0] && m.score <= r.score[1]);
      const row = el('div', `rank-item ${isMine ? 'mine' : ''} ${r.special ? 'sp' : ''}`);
      const top = el('div', 'ri-top');
      top.append(el('span', 'ri-name', r.name));
      if (isMine) top.append(el('span', 'ri-me', '내 패'));
      const ex = el('div', 'ri-ex');
      for (const t of r.ex) {
        const month = parseInt(t, 10); const kind = { g: 'gwang', y: 'yeol', t: 'tti' }[t.replace(/\d+/, '')];
        const mini = hwatu({ month, kind, id: `ex${t}` });
        mini.classList.add('mini-hw');
        ex.append(mini);
      }
      const body = el('div', 'ri-body');
      body.append(top, el('div', 'ri-desc', r.desc));
      row.append(ex, body);
      box.append(row);
    }
    const notes = el('div', 'ranks-notes');
    notes.append(el('b', '', s.settings.variant === 'three' ? '3장 섯다 진행' : '2장 섯다 진행'));
    const lines = s.settings.variant === 'three'
      ? ['2장을 받고 첫 베팅 → 1장을 더 받아 3장 중 쓸 2장을 고름 → 마지막 베팅 → 공개', '고를 때 아래쪽에 조합별 족보가 표시됩니다.']
      : ['1장을 받고 첫 베팅 → 1장을 더 받고 마지막 베팅 → 공개'];
    for (const t of [...lines,
      '끗 계산: 두 장의 월 숫자를 더한 끝자리 (예: 5 + 8 = 13 → 3끗)',
      '베팅: 다이(포기) · 체크 · 삥(기본 판돈) · 콜 · 따당(앞 베팅의 2배) · 쿼터(판돈 ¼ 더) · 하프(판돈 ½ 더)',
      '같은 족보끼리 비기면 재경기. 재경기 판돈은 그대로 이월됩니다.',
      '이긴 사람이 다음 판의 선(先)이 됩니다.']) notes.append(el('p', '', t));
    box.append(notes);
    const credit = el('div', 'ranks-credit');
    credit.append(el('span', '', '화투 그림: Louie Mantia · '));
    const lic = el('a', '', 'CC BY-SA 4.0');
    lic.href = 'https://creativecommons.org/licenses/by-sa/4.0/deed.ko'; lic.target = '_blank'; lic.rel = 'noopener';
    credit.append(lic, el('span', '', ' (Wikimedia Commons, 원본 그대로 사용)'));
    box.append(credit);
  }

  function renderLog(log) {
    const box = $('#log');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.innerHTML = '';
    for (const e of log) {
      const row = el('div', `log-row ${e.type}`);
      if (e.type === 'chat') row.append(el('b', '', `${e.name}: `), el('span', '', e.text));
      else row.textContent = e.text;
      box.append(row);
    }
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  function renderModal(s, isHost) {
    const modal = $('#modal');
    const open = s.phase === 'finished' && s.ranking && !modalDismissed;
    modal.classList.toggle('hidden', !open);
    if (!open) return;
    const box = $('#ranking');
    box.innerHTML = '';
    for (const r of s.ranking) {
      const row = el('div', `rank-row ${r.id === me.playerId ? 'me' : ''}`);
      row.append(el('span', 'rk', ['🥇', '🥈', '🥉'][r.rank - 1] || `${r.rank}위`), el('span', 'rn', r.name + (r.status === 'bankrupt' ? ' (파산)' : '')),
        el('span', 'rb', fmt(r.balance)), el('span', `rnet ${r.net > 0 ? 'win' : r.net < 0 ? 'lose' : 'push'}`, `${r.net > 0 ? '+' : ''}${fmt(r.net)}`));
      box.append(row);
    }
    $('#btn-restart').classList.toggle('hidden', !isHost);
  }

  // ───────── 버튼 ─────────
  $('#btn-start').addEventListener('click', () => send('startGame'));
  $('#btn-end').addEventListener('click', () => { if (confirm('게임을 종료하고 최종 순위를 표시할까요?')) send('endGame'); });
  $('#btn-restart').addEventListener('click', () => send('restartGame'));
  $('#btn-modal-close').addEventListener('click', () => { modalDismissed = true; renderTable(); });
  async function leave() {
    const my = mySeat();
    if (my && my.inHand && !my.folded && ['betting', 'dealing', 'choose'].includes(state.phase) && !confirm('판이 진행 중입니다. 나가면 이번 판은 다이 처리됩니다. 나갈까요?')) return;
    const res = await send('leaveRoom');
    if (res.ok) { state = null; show('lobby'); renderRooms(res.rooms); }
  }
  $('#btn-leave').addEventListener('click', leave);
  $('#btn-modal-leave').addEventListener('click', leave);
  $('#t-code').addEventListener('click', () => { if (state) copyText(state.id, '방 코드'); });
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    if (input.value.trim()) send('chat', { text: input.value });
    input.value = '';
  });
  document.addEventListener('keydown', (e) => {
    if (!state || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    const acts = state.turn && state.turn.actions;
    if (!acts) return;
    const k = e.key.toLowerCase();
    if (k === 'd' && acts.fold) send('action', { type: 'fold' });
    if (k === 'c') { if (acts.check) send('action', { type: 'check' }); else if (acts.call) send('action', { type: 'call' }); }
  });

  // ───────── 패 돌리기 모션 (가운데 패 더미 → 각 자리) ─────────
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function flyCard(target) {
    if (!target.isConnected) return;
    const deck = $('#deck');
    const tr = target.getBoundingClientRect();
    const dr = deck.getBoundingClientRect();
    if (!dr.width) { target.classList.remove('incoming'); return; }
    const ghost = target.cloneNode(true);
    ghost.classList.remove('incoming', 'deal', 'reveal');
    ghost.classList.add('flying');
    ghost.style.width = `${tr.width}px`; ghost.style.height = `${tr.height}px`;
    ghost.style.left = `${tr.left}px`; ghost.style.top = `${tr.top}px`;
    document.body.append(ghost);
    const dx = dr.left + dr.width / 2 - (tr.left + tr.width / 2);
    const dy = dr.top + dr.height / 2 - (tr.top + tr.height / 2);
    const anim = ghost.animate([
      { transform: `translate(${dx}px, ${dy}px) rotate(${dx > 0 ? 25 : -25}deg) scale(.6)`, opacity: 0.4 },
      { transform: `translate(${dx * 0.3}px, ${dy * 0.3}px) rotate(${dx > 0 ? 8 : -8}deg) scale(.9)`, opacity: 1, offset: 0.6 },
      { transform: 'translate(0,0) rotate(0) scale(1)', opacity: 1 },
    ], { duration: 420, easing: 'cubic-bezier(.25,.7,.3,1)' });
    const land = () => { ghost.remove(); target.classList.remove('incoming'); };
    anim.onfinish = land; anim.oncancel = land;
  }
  function animateDeals(fresh) {
    if (reduceMotion || !fresh.length || fresh.length > 4) return;
    fresh.forEach((c, i) => { c.classList.remove('deal'); c.classList.add('incoming'); setTimeout(() => flyCard(c), i * 120); });
  }
  function announce(prev, s) {
    if (!prev || prev.id !== s.id) return;
    if (prev.phase !== 'showdown' && s.phase === 'showdown' && s.results && s.results.rematch) toast(`🔁 재경기! ${s.results.rematch.reason}`);
  }

  (function tick() {
    const bar = $('#timer-bar');
    if (timer) {
      const left = Math.max(0, timer.end - performance.now());
      bar.style.width = `${(left / timer.total) * 100}%`;
      bar.classList.toggle('warn', left < 5000);
    } else bar.style.width = '0%';
    requestAnimationFrame(tick);
  })();

  if (!me.name) show('login');
})();
