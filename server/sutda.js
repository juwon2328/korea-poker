'use strict';
/**
 * 섯다 테이블(방) 엔진 — 플레이어끼리 베팅, 서버 권한 방식
 *
 *  · 2장 섯다 (two):   앤티 → 1장 → 베팅 → 1장 → 베팅 → 결과
 *  · 3장 섯다 (three): 앤티 → 2장 → 베팅 → 1장 → 3장 중 2장 선택 → 베팅 → 결과
 *  베팅: 다이 · 체크 · 삥(앤티) · 콜 · 따당(앞 베팅 2배) · 쿼터(¼팟 레이즈) · 하프(½팟 레이즈), 부족하면 자동 올인
 *  선(先): 직전 판 승자. 선 다음 사람부터 베팅.
 *  재경기: 구사/멍텅구리구사 조건 또는 최고 족보 동점 → 해당 플레이어끼리 다시, 판돈은 그대로 이월
 */
const crypto = require('crypto');
const { evalPair, bestOfThree, resolve, describe, hwatuDeck } = require('./sutdaeval');
const { breakdown } = require('./chips');

class GameError extends Error {}
const MAX_SEATS = 6;
const UNIT = 100;
const MAX_REMATCH = 3;
const DEFAULT_TIMING = { card: 320, street: 700, showdown: 7000, choose: 20000, rematch: 3500, emptyRoomTTL: 10 * 60 * 1000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n).toLocaleString('ko-KR');
const down = (n) => Math.floor(n / UNIT) * UNIT;

function normalizeSettings(input = {}) {
  const num = (x, d) => (x === undefined || x === null || x === '' ? d : Number(x));
  const s = {
    variant: input.variant === 'three' ? 'three' : 'two',
    startMoney: num(input.startMoney, 100000),
    maxPlayers: num(input.maxPlayers, MAX_SEATS),
    turnSeconds: num(input.turnSeconds, 20),
    ante: num(input.ante, 1000),
  };
  const int = Number.isInteger;
  if (!int(s.startMoney) || s.startMoney < 10000 || s.startMoney > 100000000 || s.startMoney % 1000)
    throw new GameError('시작 금액은 10,000 ~ 100,000,000 사이, 1,000 단위로 설정해주세요.');
  if (!int(s.maxPlayers) || s.maxPlayers < 2 || s.maxPlayers > MAX_SEATS) throw new GameError(`최대 인원은 2 ~ ${MAX_SEATS}명입니다.`);
  if (!int(s.turnSeconds) || s.turnSeconds < 10 || s.turnSeconds > 90) throw new GameError('턴 제한 시간은 10 ~ 90초입니다.');
  if (!int(s.ante) || s.ante < UNIT || s.ante % UNIT) throw new GameError('기본 판돈(앤티)은 100 이상, 100 단위입니다.');
  if (s.ante * 10 > s.startMoney) throw new GameError('시작 금액은 앤티의 10배 이상이어야 합니다.');
  return s;
}

function shuffled(cards) {
  for (let i = cards.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [cards[i], cards[j]] = [cards[j], cards[i]]; }
  return cards;
}

class Room {
  constructor({ id, name, settings, onChange, onClose, timing }) {
    Object.assign(this, { id, name, settings });
    this.onChange = onChange || (() => {});
    this.onClose = onClose || (() => {});
    this.timing = { ...DEFAULT_TIMING, ...(timing || {}) };
    this.players = new Map();
    this.seats = Array(settings.maxPlayers).fill(null);
    this.hostId = null;
    this.phase = 'waiting';
    this.handNo = 0;
    this.sun = -1; // 선 자리
    this.deck = [];
    this.street = 0;
    this.currentBet = 0;
    this.minRaise = 0;
    this.actor = null;
    this.carry = 0; // 재경기로 이월된 판돈
    this.rematchCount = 0;
    this.rematchInfo = null;
    this.results = null;
    this.ranking = null;
    this.log = [];
    this.closed = false;
    this.timer = null; this.deadline = null; this.timerTotal = 0;
    this.emptyTimer = null;
    this.seq = 0;
  }

  // ───────── 유틸 ─────────
  emit() { if (!this.closed) this.onChange(this); }
  pushLog(e) { e.t = Date.now(); this.log.push(e); if (this.log.length > 100) this.log.shift(); }
  sys(text) { this.pushLog({ type: 'sys', text }); }
  setTimer(ms, fn) {
    this.clearTimer();
    this.deadline = Date.now() + ms; this.timerTotal = ms;
    this.timer = setTimeout(() => { this.timer = null; this.deadline = null; if (!this.closed) fn(); }, ms);
  }
  clearTimer() { if (this.timer) clearTimeout(this.timer); this.timer = null; this.deadline = null; }
  ordered() { return this.seats.filter(Boolean).map((id) => this.players.get(id)); }
  requireHost(id) { if (id !== this.hostId) throw new GameError('방장만 할 수 있습니다.'); }
  get inHand() { return ['choose', 'betting', 'dealing'].includes(this.phase); }
  inHandPlayers() { return this.ordered().filter((p) => p.inHand); }
  contenders() { return this.ordered().filter((p) => p.inHand && !p.folded); }
  canAct(p) { return p.inHand && !p.folded && !p.allIn; }
  potTotal() { let s = this.carry; for (const p of this.players.values()) s += p.total; return s; }
  destroy() {
    if (this.closed) return;
    this.closed = true; this.clearTimer();
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    this.onClose(this);
  }
  nextFrom(seat, pred) {
    const n = this.seats.length;
    for (let k = 1; k <= n; k++) {
      const id = this.seats[(seat + k + n) % n];
      const p = id && this.players.get(id);
      if (p && pred(p)) return p;
    }
    return null;
  }

  // ───────── 입장 / 퇴장 ─────────
  addPlayer({ id, name }) {
    if (this.players.has(id)) throw new GameError('이미 참가 중입니다.');
    const seat = this.seats.indexOf(null);
    if (seat < 0) throw new GameError(`방이 가득 찼습니다. (최대 ${this.settings.maxPlayers}명)`);
    if (this.emptyTimer) { clearTimeout(this.emptyTimer); this.emptyTimer = null; }
    const p = {
      id, name, seat, stack: this.settings.startMoney, status: 'active', connected: true, leaveAfterHand: false,
      inHand: false, folded: false, allIn: false, cards: [], hand: null, bet: 0, total: 0, acted: false, last: null,
      choose: null, won: 0, revealed: false, handName: null, score: null,
    };
    this.players.set(id, p);
    this.seats[seat] = id;
    if (!this.hostId) this.hostId = id;
    this.sys(`${name}님이 입장했습니다. (시작 칩 ${fmt(p.stack)})`);
    this.emit();
    return p;
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    if (this.inHand && p.inHand) {
      p.leaveAfterHand = true; p.connected = false;
      if (!p.folded) this.fold(p, '퇴장');
      this.sys(`${p.name}님이 나갔습니다. (이번 판은 다이 처리)`);
      return;
    }
    this.sys(`${p.name}님이 나갔습니다.`);
    this.detach(p);
    if (!this.closed && this.players.size) this.emit();
  }

  detach(p) {
    this.seats[p.seat] = null;
    this.players.delete(p.id);
    if (this.hostId === p.id) {
      const rest = this.ordered();
      const next = rest.find((x) => x.connected) || rest[0];
      this.hostId = next ? next.id : null;
      if (next) this.sys(`👑 ${next.name}님이 새 방장이 되었습니다.`);
    }
    if (this.players.size === 0) this.becomeEmpty();
  }

  becomeEmpty() {
    this.seq++; this.clearTimer();
    Object.assign(this, { phase: 'waiting', handNo: 0, actor: null, results: null, ranking: null, sun: -1, carry: 0, rematchInfo: null });
    const min = Math.round(this.timing.emptyRoomTTL / 60000);
    this.sys(`모든 플레이어가 나갔습니다. 아무도 입장하지 않으면 ${min}분 뒤 방이 사라집니다.`);
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    this.emptyTimer = setTimeout(() => { if (this.players.size === 0) this.destroy(); }, this.timing.emptyRoomTTL);
    this.emit();
  }

  setConnected(id, connected) {
    const p = this.players.get(id);
    if (!p || p.leaveAfterHand || p.connected === connected) return;
    p.connected = connected;
    this.sys(connected ? `${p.name}님이 다시 접속했습니다.` : `${p.name}님의 연결이 끊겼습니다.`);
    if (!connected && this.phase === 'betting' && this.actor === id) this.setActorTimer(p);
    this.emit();
  }

  chat(id, text) {
    const p = this.players.get(id);
    const clean = String(text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
    if (!p || !clean) return;
    this.pushLog({ type: 'chat', name: p.name, text: clean });
    this.emit();
  }

  // ───────── 진행 ─────────
  startGame(byId) {
    this.requireHost(byId);
    if (this.phase !== 'waiting') throw new GameError('지금은 게임을 시작할 수 없습니다.');
    const ready = this.ordered().filter((p) => p.status === 'active' && p.stack > 0 && p.connected);
    if (ready.length < 2) throw new GameError('2명 이상 있어야 시작할 수 있습니다.');
    const host = this.players.get(this.hostId);
    if (this.sun < 0 && host) this.sun = host.seat;
    this.sys(`🎴 ${this.settings.variant === 'three' ? '3장' : '2장'} 섯다를 시작합니다! 첫 선은 ${host ? host.name : ''}님`);
    this.startHand(null);
  }

  /** rematchIds 가 있으면 재경기: 해당 플레이어끼리, 앤티 없이, 판돈 이월 */
  startHand(rematchIds) {
    if (this.closed) return;
    const seq = ++this.seq;
    this.clearTimer();
    const pool = rematchIds
      ? this.ordered().filter((p) => rematchIds.includes(p.id) && p.status === 'active' && !p.leaveAfterHand)
      : this.ordered().filter((p) => p.status === 'active' && p.stack > 0 && p.connected && !p.leaveAfterHand);
    for (const p of this.players.values()) {
      Object.assign(p, { inHand: false, folded: false, allIn: false, cards: [], hand: null, bet: 0, total: 0, acted: false, last: null, choose: null, won: 0, revealed: false, handName: null, score: null });
    }
    this.results = null; this.actor = null; this.street = 0;
    if (!rematchIds) { this.carry = 0; this.rematchCount = 0; this.rematchInfo = null; }
    if (pool.length < 2) {
      if (rematchIds && pool.length === 1) { // 재경기 상대가 모두 나감 → 남은 사람이 이월 판돈
        const w = pool[0]; w.stack += this.carry; w.won = this.carry;
        this.sys(`🏆 ${w.name}님이 이월된 판돈 ${fmt(this.carry)}을 가져갑니다.`);
        this.carry = 0; this.results = { pots: [{ amount: w.won, winners: [w.id], hand: null }], uncontested: true };
        this.endHand(w); return;
      }
      const alive = this.ordered().filter((p) => p.status === 'active' && p.stack > 0);
      if (alive.length < 2) { this.finish(alive.length ? `${alive[0].name}님이 최후의 승자입니다!` : '참가자가 없습니다.'); return; }
      this.phase = 'waiting';
      this.sys('참가 가능한 플레이어가 2명 미만이라 대기합니다. 방장이 다시 시작할 수 있습니다.');
      this.emit();
      return;
    }
    if (!rematchIds) this.handNo += 1;
    this.deck = shuffled(hwatuDeck());
    for (const p of pool) p.inHand = true;
    if (!this.players.get(this.seats[this.sun]) || !this.players.get(this.seats[this.sun]).inHand) {
      const s = this.nextFrom(this.sun, (p) => p.inHand); if (s) this.sun = s.seat;
    }
    if (rematchIds) {
      this.sys(`🔁 재경기! (${this.rematchInfo ? this.rematchInfo.reason : ''}) 판돈 ${fmt(this.carry)} 이월`);
    } else {
      this.sys(`── ${this.handNo}번째 판 · 선: ${this.players.get(this.seats[this.sun]).name} ──`);
      for (const p of pool) { this.post(p, this.settings.ante); p.bet = 0; p.last = { type: 'ante', label: `판돈 ${fmt(p.total)}` }; }
    }
    this.run(seq).catch((e) => console.error('[sutda]', e));
  }

  post(p, amount) {
    const amt = Math.min(amount, p.stack);
    p.stack -= amt; p.bet += amt; p.total += amt;
    if (p.stack === 0) p.allIn = true;
    return amt;
  }

  /** 선 다음 자리부터 순서대로 */
  dealOrder(players) {
    const order = [];
    let cur = this.sun;
    for (let i = 0; i < this.seats.length; i++) {
      cur = (cur + 1) % this.seats.length;
      const p = players.find((x) => x.seat === cur);
      if (p) order.push(p);
    }
    return order;
  }

  async dealRound(seq, players) {
    for (const p of this.dealOrder(players)) {
      await sleep(this.timing.card);
      if (this.closed || seq !== this.seq) return false;
      p.cards.push(this.deck.pop());
      this.updateHand(p);
      this.emit();
    }
    return true;
  }

  updateHand(p) {
    if (p.cards.length === 2) p.hand = evalPair(p.cards[0], p.cards[1]);
    else p.hand = null;
  }

  async run(seq) {
    this.phase = 'dealing';
    this.emit();
    const first = this.settings.variant === 'three' ? 2 : 1;
    for (let i = 0; i < first; i++) if (!(await this.dealRound(seq, this.inHandPlayers()))) return;
    this.street = 0;
    this.beginStreet();
  }

  async nextStreet(seq) {
    this.street = 1;
    await sleep(this.timing.street);
    if (this.closed || seq !== this.seq) return;
    this.phase = 'dealing';
    if (!(await this.dealRound(seq, this.contenders()))) return;
    if (this.settings.variant === 'three') {
      // 3장 중 2장 선택
      this.phase = 'choose';
      for (const p of this.contenders()) p.choose = { done: false };
      this.sys('3번째 패를 받았습니다. 3장 중 쓸 2장을 고르세요.');
      this.setTimer(this.timing.choose, () => this.applyChoose(seq));
      this.emit();
      return;
    }
    this.sys('두 번째 패를 받았습니다.');
    this.beginStreet();
  }

  choose(id, ids) {
    if (this.phase !== 'choose') throw new GameError('지금은 패를 고를 때가 아닙니다.');
    const p = this.players.get(id);
    if (!p || !p.inHand || p.folded || !p.choose) throw new GameError('이번 판에 참가하고 있지 않습니다.');
    if (p.choose.done) throw new GameError('이미 골랐습니다.');
    const pick = Array.isArray(ids) ? ids.map(String) : [];
    const own = p.cards.map((c) => c.id);
    if (pick.length !== 2 || pick[0] === pick[1] || !pick.every((x) => own.includes(x))) throw new GameError('쓸 패 2장을 골라주세요.');
    p.choose = { done: true, keep: pick };
    if (this.contenders().every((x) => x.choose && x.choose.done)) this.applyChoose(this.seq);
    else this.emit();
  }

  applyChoose(seq) {
    if (this.phase !== 'choose' || seq !== this.seq) return;
    this.clearTimer();
    for (const p of this.contenders()) {
      if (!p.choose.done) {
        const b = bestOfThree(p.cards);
        p.choose = { done: true, keep: b.pair.map((c) => c.id), auto: true };
        this.sys(`⏰ ${p.name} 시간 초과 → 가장 높은 패로 자동 선택`);
      }
      const keep = p.cards.filter((c) => p.choose.keep.includes(c.id));
      p.discarded = p.cards.find((c) => !p.choose.keep.includes(c.id));
      p.cards = keep;
      this.updateHand(p);
    }
    this.beginStreet();
  }

  beginStreet() {
    for (const p of this.players.values()) p.bet = 0;
    this.currentBet = 0;
    this.minRaise = this.settings.ante;
    for (const p of this.players.values()) { p.acted = false; if (p.inHand && !p.folded && !p.allIn && p.last && p.last.type !== 'ante') p.last = null; }
    this.phase = 'betting';
    if (this.contenders().length <= 1) { this.awardUncontested(); return; }
    const can = this.contenders().filter((p) => this.canAct(p));
    if (can.length <= 1) { this.endStreet(); return; }
    this.setActor(this.nextFrom(this.sun, (p) => this.canAct(p)));
  }

  setActor(p) { this.actor = p.id; this.setActorTimer(p); this.emit(); }
  setActorTimer(p) {
    const ms = p.connected ? this.settings.turnSeconds * 1000 : Math.min(5000, this.settings.turnSeconds * 1000);
    this.setTimer(ms, () => this.autoAct());
  }
  autoAct() {
    if (this.phase !== 'betting' || !this.actor) return;
    const p = this.players.get(this.actor);
    if (this.currentBet - p.bet <= 0) { this.sys(`⏰ ${p.name} 시간 초과 → 체크`); this.doAction(p, 'check'); }
    else { this.sys(`⏰ ${p.name} 시간 초과 → 다이`); this.doAction(p, 'fold'); }
  }

  allowedActions(p) {
    const toCall = Math.max(0, this.currentBet - p.bet);
    const maxTo = p.bet + p.stack;
    const pot = this.potTotal();
    const { ante } = this.settings;
    const raiseTo = (to) => Math.min(maxTo, Math.max(down(to), this.currentBet + UNIT));
    const a = { fold: { label: '다이' } };
    if (toCall === 0) {
      a.check = { label: '체크' };
      if (p.stack > 0) {
        a.bbing = { label: '삥', to: Math.min(maxTo, ante) };
        a.quarter = { label: '쿼터', to: raiseTo(Math.max(ante, pot / 4)) };
        a.half = { label: '하프', to: raiseTo(Math.max(ante, pot / 2)) };
      }
    } else {
      a.call = { label: '콜', to: Math.min(maxTo, this.currentBet) };
      if (p.stack > toCall) {
        a.ddadang = { label: '따당', to: raiseTo(this.currentBet * 2) };
        a.quarter = { label: '쿼터', to: raiseTo(this.currentBet + (pot + toCall) / 4) };
        a.half = { label: '하프', to: raiseTo(this.currentBet + (pot + toCall) / 2) };
      }
    }
    for (const k of ['bbing', 'ddadang', 'quarter', 'half', 'call']) if (a[k] && a[k].to >= maxTo) a[k].allIn = true;
    return { toCall, pot, actions: a };
  }

  action(id, type) {
    if (this.phase !== 'betting' || this.actor !== id) throw new GameError('지금은 당신의 차례가 아닙니다.');
    const p = this.players.get(id);
    const act = this.allowedActions(p).actions[type];
    if (!act) throw new GameError('지금은 사용할 수 없는 액션입니다.');
    this.doAction(p, type, act.to);
  }

  fold(p, why) {
    p.folded = true; p.acted = true;
    p.last = { type: 'fold', label: why || '다이' };
    if (this.phase === 'betting' && this.actor === p.id) this.afterAction(p);
    else if (this.phase === 'betting' && this.contenders().length <= 1) { this.clearTimer(); this.awardUncontested(); }
    else if (this.phase === 'choose' && this.contenders().every((x) => x.choose && x.choose.done)) this.applyChoose(this.seq);
    else this.emit();
  }

  doAction(p, type, to) {
    const L = { check: '체크', call: '콜', bbing: '삥', ddadang: '따당', quarter: '쿼터', half: '하프' };
    if (type === 'fold') { this.sys(`${p.name} 다이`); this.fold(p); return; }
    if (type === 'check') { p.acted = true; p.last = { type, label: '체크' }; this.sys(`${p.name} 체크`); this.afterAction(p); return; }
    const before = this.currentBet;
    this.post(p, Math.max(0, to - p.bet));
    if (p.bet > before) {
      const inc = p.bet - before;
      if (inc >= this.minRaise) this.minRaise = inc;
      this.currentBet = p.bet;
      for (const q of this.players.values()) if (q !== p && this.canAct(q)) q.acted = false;
    }
    p.acted = true;
    const label = p.allIn ? `올인 ${fmt(p.bet)}` : `${L[type]} ${fmt(p.bet)}`;
    p.last = { type: p.allIn ? 'allin' : type, label };
    this.sys(`${p.name} ${label}`);
    this.afterAction(p);
  }

  afterAction(p) {
    this.clearTimer();
    if (this.contenders().length <= 1) { this.awardUncontested(); return; }
    const can = this.contenders().filter((q) => this.canAct(q));
    const pending = can.filter((q) => !q.acted || q.bet < this.currentBet);
    if (!pending.length) { this.endStreet(); return; }
    this.setActor(this.nextFrom(p.seat, (q) => this.canAct(q) && (!q.acted || q.bet < this.currentBet)));
  }

  endStreet() {
    this.actor = null;
    this.clearTimer();
    this.phase = 'dealing';
    const cont = this.contenders();
    const top = [...this.players.values()].sort((a, b) => b.bet - a.bet);
    if (top[0] && top[0].bet > 0 && (!top[1] || top[0].bet > top[1].bet) && cont.includes(top[0])) {
      const back = top[0].bet - (top[1] ? top[1].bet : 0);
      if (back > 0) { top[0].stack += back; top[0].total -= back; top[0].bet -= back; if (top[0].stack > 0) top[0].allIn = false; }
    }
    for (const p of this.players.values()) p.bet = 0;
    this.emit();
    const seq = this.seq;
    if (this.street >= 1) { setTimeout(() => { if (seq === this.seq) this.showdown(); }, this.timing.street); return; }
    this.nextStreet(seq).catch((e) => console.error(e));
  }

  // ───────── 정산 ─────────
  awardUncontested() {
    this.clearTimer();
    this.actor = null;
    const winner = this.contenders()[0];
    const pot = this.potTotal();
    winner.stack += pot; winner.won = pot;
    this.carry = 0;
    this.sys(`🏆 ${winner.name}님이 판돈 ${fmt(pot)}을 가져갑니다. (모두 다이)`);
    this.results = { pots: [{ amount: pot, winners: [winner.id], hand: null }], uncontested: true };
    this.endHand(winner);
  }

  showdown() {
    if (this.closed) return;
    const cont = this.contenders();
    for (const p of cont) { p.revealed = true; p.handName = p.hand.name; }
    const { scores, rematch } = resolve(cont.map((p) => ({ id: p.id, eval: p.hand })));
    for (const p of cont) p.score = scores.get(p.id);

    // 최고 점수 동점도 재경기
    let re = rematch;
    if (!re) {
      const top = Math.max(...cont.map((p) => p.score));
      const tied = cont.filter((p) => p.score === top);
      if (tied.length > 1) re = { ids: tied.map((p) => p.id), reason: `${tied[0].handName} 동점` };
    }
    if (re && this.rematchCount < MAX_REMATCH && cont.filter((p) => re.ids.includes(p.id)).length >= 2) {
      this.rematchCount += 1;
      this.rematchInfo = re;
      this.carry = this.potTotal();
      for (const p of this.players.values()) p.total = 0;
      this.phase = 'showdown';
      this.actor = null;
      this.results = { pots: [], rematch: { reason: re.reason, ids: re.ids, carry: this.carry } };
      this.sys(`🔁 ${re.reason} → 재경기! (판돈 ${fmt(this.carry)} 이월)`);
      const seq = this.seq;
      this.setTimer(this.timing.rematch, () => { if (seq === this.seq) this.startHand(re.ids); });
      this.emit();
      return;
    }

    // 사이드팟 분배 (이월 판돈은 메인팟에 포함)
    const all = [...this.players.values()].filter((p) => p.total > 0);
    const levels = [...new Set(cont.map((p) => p.total))].sort((a, b) => a - b);
    const pots = []; let prev = 0;
    for (const lvl of levels) {
      let amount = 0;
      for (const p of all) amount += Math.min(p.total, lvl) - Math.min(p.total, prev);
      pots.push({ amount, eligible: cont.filter((p) => p.total >= lvl) });
      prev = lvl;
    }
    if (!pots.length) pots.push({ amount: 0, eligible: cont });
    pots[0].amount += this.carry;
    const counted = pots.reduce((s, x) => s + x.amount, 0);
    const extra = this.potTotal() - counted;
    if (extra > 0) pots[pots.length - 1].amount += extra;
    this.carry = 0;

    const resultPots = [];
    let mainWinner = null;
    pots.forEach((pot, i) => {
      if (pot.amount <= 0) return;
      const best = Math.max(...pot.eligible.map((p) => p.score));
      const winners = pot.eligible.filter((p) => p.score === best).sort((a, b) => a.seat - b.seat);
      const share = down(pot.amount / winners.length);
      let rest = pot.amount - share * winners.length;
      for (const w of winners) { let get = share; if (rest > 0) { const r = Math.min(rest, UNIT); get += r; rest -= r; } w.stack += get; w.won += get; }
      if (i === 0) mainWinner = winners[0];
      const label = pots.length > 1 ? (i === 0 ? '메인 판돈' : `사이드 ${i}`) : '판돈';
      const special = winners[0].score !== winners[0].hand.score ? ` (${winners[0].hand.name} 발동!)` : '';
      this.sys(`🏆 ${label} ${fmt(pot.amount)} → ${winners.map((w) => w.name).join(', ')} · ${winners[0].handName}${special}`);
      resultPots.push({ label, amount: pot.amount, winners: winners.map((w) => w.id), hand: winners[0].handName + special });
    });
    this.results = { pots: resultPots, uncontested: false };
    this.endHand(mainWinner);
  }

  endHand(winner) {
    this.phase = 'showdown';
    this.actor = null;
    if (winner && this.players.has(winner.id)) this.sun = winner.seat; // 이긴 사람이 다음 선
    for (const p of this.ordered()) if (p.status === 'active' && p.stack <= 0 && p.inHand) { p.status = 'bankrupt'; this.sys(`💸 ${p.name}님 파산!`); }
    for (const p of this.ordered()) if (p.leaveAfterHand) { this.detach(p); if (this.closed || this.players.size === 0) return; }
    const alive = this.ordered().filter((p) => p.status === 'active' && p.stack > 0);
    const seq = this.seq;
    this.setTimer(this.timing.showdown, () => {
      if (seq !== this.seq) return;
      if (alive.length < 2) this.finish(alive.length ? `${alive[0].name}님이 모든 칩을 차지했습니다!` : '참가자가 없습니다.');
      else this.startHand(null);
    });
    this.emit();
  }

  finish(reason) {
    this.seq++; this.clearTimer(); this.actor = null; this.phase = 'finished';
    const start = this.settings.startMoney;
    this.ranking = this.ordered().slice().sort((a, b) => b.stack - a.stack)
      .map((p, i) => ({ rank: i + 1, id: p.id, name: p.name, balance: p.stack, net: p.stack - start, status: p.status }));
    this.sys(`🏁 게임 종료 — ${reason}`);
    this.emit();
  }

  endGame(byId) {
    this.requireHost(byId);
    if (this.inHand) throw new GameError('판이 진행 중일 때는 종료할 수 없습니다. 이번 판이 끝난 뒤 다시 시도해주세요.');
    if (this.phase === 'finished') throw new GameError('이미 종료된 게임입니다.');
    if (this.results && this.results.rematch) throw new GameError('재경기 중에는 종료할 수 없습니다.');
    this.finish('방장이 게임을 종료했습니다.');
  }

  restartGame(byId) {
    this.requireHost(byId);
    if (this.phase !== 'finished') throw new GameError('게임이 종료된 뒤에만 새 게임을 시작할 수 있습니다.');
    for (const p of this.players.values()) {
      Object.assign(p, { stack: this.settings.startMoney, status: 'active', inHand: false, folded: false, allIn: false, cards: [], hand: null, bet: 0, total: 0, last: null, won: 0, revealed: false, handName: null, score: null });
    }
    Object.assign(this, { handNo: 0, ranking: null, results: null, carry: 0, phase: 'waiting', rematchInfo: null });
    this.sys('🔄 새 게임 준비 완료 — 모든 플레이어의 칩이 시작 금액으로 초기화되었습니다.');
    this.emit();
  }

  // ───────── 플레이어별 화면 정보 (남의 패는 결과 공개 전까지 절대 포함하지 않음) ─────────
  viewFor(viewerId) {
    const me = this.players.get(viewerId);
    const cardView = (p, c, i) => (p.id === viewerId || p.revealed
      ? { month: c.month, kind: c.kind, id: c.id, revealed: p.revealed && p.id !== viewerId }
      : { hidden: true, id: `${this.handNo}-${this.rematchCount}-${p.id}-${i}` });
    const seats = this.seats.map((pid) => {
      if (!pid) return null;
      const p = this.players.get(pid);
      return {
        id: p.id, name: p.name, seat: p.seat, stack: p.stack, chips: breakdown(p.stack), status: p.status,
        connected: p.connected, leaving: p.leaveAfterHand, inHand: p.inHand, folded: p.folded, allIn: p.allIn,
        bet: p.bet, total: p.total, last: p.last, won: p.won,
        cards: p.cards.map((c, i) => cardView(p, c, i)),
        chooseDone: p.choose ? !!p.choose.done : null,
        handName: p.revealed ? p.handName : null,
        special: p.revealed && p.score !== null && p.hand && p.score !== p.hand.score ? true : null,
      };
    });
    let mine = null;
    if (me && me.inHand && me.cards.length) {
      const final = this.phase === 'showdown' && me.revealed;
      if (me.cards.length === 1) {
        const c = me.cards[0];
        mine = { name: `${c.month}월 ${c.kind === 'gwang' ? '광' : c.kind === 'yeol' ? '열끗' : '띠'} 한 장`, score: null, hint: '다음 패를 기다리는 중' };
      } else if (me.cards.length === 2) {
        mine = { name: final ? me.handName : describe(me.hand), score: me.hand.score, special: me.hand.special || null, final };
      } else {
        const b = bestOfThree(me.cards);
        const combos = [];
        for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
          const e = evalPair(me.cards[i], me.cards[j]);
          combos.push({ ids: [me.cards[i].id, me.cards[j].id], name: describe(e), score: e.score });
        }
        mine = { name: `최고 조합: ${describe(b.eval)}`, score: b.eval.score, combos, choosing: this.phase === 'choose' && me.choose && !me.choose.done };
      }
    }
    let turn = null;
    if (this.actor) {
      turn = { playerId: this.actor };
      if (this.actor === viewerId) Object.assign(turn, this.allowedActions(this.players.get(this.actor)));
    }
    return {
      id: this.id, name: this.name, hostId: this.hostId, settings: this.settings, phase: this.phase,
      handNo: this.handNo, street: this.street, rematchCount: this.rematchCount,
      timer: this.deadline ? { remaining: Math.max(0, this.deadline - Date.now()), total: this.timerTotal } : null,
      pot: this.potTotal(), carry: this.carry, currentBet: this.currentBet,
      sunId: this.sun >= 0 ? this.seats[this.sun] : null,
      deckLeft: this.deck.length,
      seats, turn, mine, results: this.results, ranking: this.ranking, log: this.log.slice(-60),
    };
  }

  summary() {
    const s = this.settings;
    return {
      id: this.id, name: this.name, variant: s.variant, players: this.players.size, maxPlayers: s.maxPlayers, phase: this.phase,
      startMoney: s.startMoney, stakes: `판돈 ${fmt(s.ante)}`, locked: !!this.password,
      host: this.hostId && this.players.get(this.hostId) ? this.players.get(this.hostId).name : '(빈 방)',
    };
  }
}

module.exports = { Room, GameError, normalizeSettings, MAX_SEATS, UNIT };
