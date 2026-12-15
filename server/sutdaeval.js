'use strict';
/**
 * 섯다 족보 판정
 * 화투 20장: 1~10월 × 2장. 섯다에 의미 있는 특수 카드: 광(1·3·8월), 열끗(4·7·9월)
 *
 * 서열(높은 순)
 *   38광땡 > 18광땡 = 13광땡 > 장땡(10땡) > 9땡 … > 1땡(삥땡)
 *   > 알리(1·2) > 독사(1·4) > 구삥(1·9) > 장삥(1·10) > 장사(10·4) > 세륙(4·6)
 *   > 갑오(9끗) > 8끗 … > 1끗 > 망통(0끗)
 * 특수패
 *   암행어사(4열끗·7열끗): 13·18광땡을 잡음. 그 외엔 1끗
 *   땡잡이(3광·7열끗): 1~9땡을 잡음(장땡 제외). 그 외엔 망통
 *   구사(4·9): 상대 최고패가 알리 이하면 재경기. 그 외엔 3끗
 *   멍텅구리구사(4열끗·9열끗): 상대 최고패가 9땡 이하면 재경기. 그 외엔 3끗
 */
const MONTH_NAME = { 1: '송학', 2: '매조', 3: '벚꽃', 4: '흑싸리', 5: '난초', 6: '모란', 7: '홍싸리', 8: '공산', 9: '국진', 10: '단풍' };
// 월별 두 장의 종류: 광 / 열끗 / 띠
const KINDS = {
  1: ['gwang', 'tti'], 2: ['yeol', 'tti'], 3: ['gwang', 'tti'], 4: ['yeol', 'tti'], 5: ['yeol', 'tti'],
  6: ['yeol', 'tti'], 7: ['yeol', 'tti'], 8: ['gwang', 'yeol'], 9: ['yeol', 'tti'], 10: ['yeol', 'tti'],
};
const KIND_NAME = { gwang: '광', yeol: '열끗', tti: '띠' };

const isG = (c, m) => c.month === m && c.kind === 'gwang';
const isY = (c, m) => c.month === m && c.kind === 'yeol';
const has = (a, b, f1, f2) => (f1(a) && f2(b)) || (f1(b) && f2(a));
const pair = (a, b, x, y) => (a.month === x && b.month === y) || (a.month === y && b.month === x);

const DDANG_NAME = { 10: '장땡', 1: '삥땡' };
const KKUT_NAME = { 9: '갑오', 0: '망통' };

/** 두 장 판정 → { score, name, special } */
function evalPair(a, b) {
  if (has(a, b, (c) => isG(c, 3), (c) => isG(c, 8))) return { score: 1000, name: '38광땡' };
  if (has(a, b, (c) => isG(c, 1), (c) => isG(c, 8))) return { score: 900, name: '18광땡' };
  if (has(a, b, (c) => isG(c, 1), (c) => isG(c, 3))) return { score: 900, name: '13광땡' };
  if (a.month === b.month) return { score: 800 + a.month, name: DDANG_NAME[a.month] || `${a.month}땡` };
  // 특수패 (판정은 상대 패에 따라 resolve 에서)
  if (has(a, b, (c) => isY(c, 4), (c) => isY(c, 7))) return { score: 601, name: '암행어사', special: 'amhaeng' };
  if (has(a, b, (c) => isG(c, 3), (c) => isY(c, 7))) return { score: 600, name: '땡잡이', special: 'ddaengjabi' };
  if (has(a, b, (c) => isY(c, 4), (c) => isY(c, 9))) return { score: 603, name: '멍텅구리구사', special: 'mgusa' };
  if (pair(a, b, 4, 9)) return { score: 603, name: '구사', special: 'gusa' };
  if (pair(a, b, 1, 2)) return { score: 700, name: '알리' };
  if (pair(a, b, 1, 4)) return { score: 690, name: '독사' };
  if (pair(a, b, 1, 9)) return { score: 680, name: '구삥' };
  if (pair(a, b, 1, 10)) return { score: 670, name: '장삥' };
  if (pair(a, b, 10, 4)) return { score: 660, name: '장사' };
  if (pair(a, b, 4, 6)) return { score: 650, name: '세륙' };
  const k = (a.month + b.month) % 10;
  return { score: 600 + k, name: KKUT_NAME[k] || `${k}끗` };
}

/** 특수패 평소 점수로 본 설명 */
function describe(e) {
  if (!e) return '';
  switch (e.special) {
    case 'amhaeng': return '암행어사 (광땡 잡기 · 평소 1끗)';
    case 'ddaengjabi': return '땡잡이 (1~9땡 잡기 · 평소 망통)';
    case 'gusa': return '구사 (재경기 가능 · 평소 3끗)';
    case 'mgusa': return '멍텅구리구사 (재경기 가능 · 평소 3끗)';
    default: return e.name;
  }
}

/** 3장 중 가장 높은 2장 (특수패는 평소 점수 기준) */
function bestOfThree(cards) {
  let best = null;
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const e = evalPair(cards[i], cards[j]);
      if (!best || e.score > best.eval.score) best = { pair: [cards[i], cards[j]], eval: e };
    }
  }
  return best;
}

/**
 * 쇼다운 판정
 * entries: [{ id, eval }]
 * → { scores: Map(id → 최종점수), rematch: null | { ids, reason } }
 */
function resolve(entries) {
  const scores = new Map(entries.map((e) => [e.id, e.eval.score]));
  const maxBase = Math.max(...entries.map((e) => e.eval.score));
  // 암행어사: 최고패가 13·18광땡(38광땡 없음)이면 그 광땡을 잡음
  if (maxBase === 900) for (const e of entries) if (e.eval.special === 'amhaeng') scores.set(e.id, 950);
  // 땡잡이: 최고패가 1~9땡이면 그 땡을 잡음 (장땡 이상은 못 잡음)
  if (maxBase >= 801 && maxBase <= 809) for (const e of entries) if (e.eval.special === 'ddaengjabi') scores.set(e.id, 809.5);
  // 구사 재경기 판정: 구사를 든 사람을 뺀 나머지의 최고패 기준
  for (const e of entries) {
    if (e.eval.special !== 'gusa' && e.eval.special !== 'mgusa') continue;
    const others = entries.filter((x) => x.id !== e.id).map((x) => scores.get(x.id));
    const topOther = others.length ? Math.max(...others) : 0;
    const limit = e.eval.special === 'gusa' ? 700 : 809.5; // 구사: 알리 이하 / 멍구사: 9땡(땡잡이 포함) 이하
    if (topOther <= limit) {
      return { scores, rematch: { ids: entries.map((x) => x.id), reason: `${e.eval.name} 등장` } };
    }
  }
  return { scores, rematch: null };
}

/** 화투 20장 */
function hwatuDeck() {
  const cards = [];
  for (let m = 1; m <= 10; m++) for (const kind of KINDS[m]) cards.push({ month: m, kind, id: `${m}${kind[0]}` });
  return cards;
}

module.exports = { evalPair, bestOfThree, resolve, describe, hwatuDeck, MONTH_NAME, KIND_NAME, KINDS };
