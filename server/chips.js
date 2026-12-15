'use strict';

/**
 * 칩 구성 (큰 금액 → 작은 금액 순).
 * - 베팅은 BET_UNIT(1,000) 단위로만 가능 → 블랙잭 3:2, 서렌더 1/2 정산 시에도 항상 500 단위로 떨어짐
 * - 500 칩은 실제 카지노처럼 '배당 정산용' 잔돈 칩 (베팅 트레이에는 표시하지 않음)
 * 색상/금액을 바꾸고 싶으면 이 배열만 수정하면 서버·클라이언트 모두 반영된다.
 */
const CHIPS = [
  { value: 100000, label: '10만', color: '#1d1b18', text: '#e6c77f' },
  { value: 50000, label: '5만', color: '#b9832f', text: '#fff6e0' },
  { value: 10000, label: '1만', color: '#2c5a87', text: '#f3ecdc' },
  { value: 5000, label: '5천', color: '#9a2a30', text: '#f6ecda' },
  { value: 1000, label: '1천', color: '#e6dec9', text: '#3a3226' },
  { value: 500, label: '500', color: '#5f3a7e', text: '#efe6f5' },
  { value: 100, label: '100', color: '#3f6b55', text: '#eef5ef' },
];

const BET_UNIT = 1000;

/** 금액을 칩 구성으로 분해 (큰 칩 우선). 예) 16,500 → 1만×1, 5천×1, 1천×1, 500×1 */
function breakdown(amount) {
  const out = [];
  let rest = Math.max(0, Math.floor(amount));
  for (const chip of CHIPS) {
    const count = Math.floor(rest / chip.value);
    if (count > 0) {
      out.push({ value: chip.value, count });
      rest -= count * chip.value;
    }
  }
  return out;
}

module.exports = { CHIPS, BET_UNIT, breakdown };
