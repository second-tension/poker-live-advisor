import { Card, Position6Max, Rank } from '../types/poker';
import { RANKS, RANK_VALUE, SUITS, getComboNotation } from './cards';

export interface ComboEntry {
  c1: Card;
  c2: Card;
  notation: string;
}

const RANK_ORDER_HIGH_TO_LOW: Rank[] = [...RANKS].reverse();

// Standard 6-max RFI (Raise First In) approximate charts expressed via hand tier rankings
const TIER_1_PREMIUM = new Set(['AA', 'KK', 'QQ', 'JJ', 'AKs', 'AKo']);
const TIER_2_STRONG = new Set(['TT', '99', 'AQs', 'AJs', 'KQs', 'AQo']);
const TIER_3_PLAYABLE_EP = new Set(['88', '77', 'ATs', 'KJs', 'QJs', 'JTs', 'AJo', 'KQo']);
const TIER_4_MP = new Set([
  '66', '55', 'A9s', 'A8s', 'A7s', 'A5s', 'A4s', 'A3s', 'KTs', 'QTs', 'J9s', 'T9s', '98s', 'KJo', 'QJo', 'ATo',
]);
const TIER_5_CO = new Set([
  '44', '33', '22', 'A6s', 'A2s', 'K9s', 'K8s', 'Q9s', 'Q8s', 'J8s', '87s', '76s', '65s', '54s',
  'KTo', 'QTo', 'JTo', 'A9o', 'A8o',
]);
const TIER_6_BTN_SB = new Set([
  'K7s', 'K6s', 'K5s', 'K4s', 'K3s', 'Q7s', 'Q6s', 'J7s', 'T8s', 'T7s', '97s', '86s', '75s', '64s', '53s',
  'A7o', 'A6o', 'A5o', 'A4o', 'K9o', 'K8o', 'Q9o', 'J9o', 'T9o', '98o',
]);

export function getOpenRangeSet(pos: Position6Max): Set<string> {
  const res = new Set<string>();
  const add = (s: Set<string>) => s.forEach((x) => res.add(x));
  add(TIER_1_PREMIUM);
  add(TIER_2_STRONG);
  add(TIER_3_PLAYABLE_EP);
  if (pos === 'UTG') return res;
  add(TIER_4_MP);
  if (pos === 'MP') return res;
  add(TIER_5_CO);
  if (pos === 'CO') return res;
  add(TIER_6_BTN_SB);
  return res;
}

export function getThreeBetRangeSet(pos: Position6Max, vsPos: Position6Max): Set<string> {
  const res = new Set<string>();
  TIER_1_PREMIUM.forEach((x) => res.add(x));
  ['TT', 'AQs', 'AJs', 'KQs'].forEach((x) => res.add(x));
  if (vsPos === 'CO' || vsPos === 'BTN' || vsPos === 'SB') {
    ['99', 'ATs', 'A5s', 'A4s', 'KJs', 'QJs', 'AQo'].forEach((x) => res.add(x));
  }
  if (pos === 'BTN' || pos === 'BB' || pos === 'SB') {
    ['KTs', 'JTs', 'AJo', 'KQo'].forEach((x) => res.add(x));
  }
  return res;
}

export function getCallOpenRangeSet(pos: Position6Max, vsPos: Position6Max): Set<string> {
  const res = new Set<string>();
  ['99', '88', '77', '66', '55', 'AJs', 'ATs', 'KQs', 'KJs', 'QJs', 'JTs', 'T9s', '98s', '87s', 'AQo', 'KQo'].forEach(
    (x) => res.add(x),
  );
  if (pos === 'BTN' || pos === 'BB') {
    ['44', '33', '22', 'A9s', 'A8s', 'A7s', 'A6s', 'A5s', 'KTs', 'QTs', '76s', '65s', 'AJo', 'KJo', 'QJo', 'JTo'].forEach(
      (x) => res.add(x),
    );
  }
  if (pos === 'BB' && (vsPos === 'CO' || vsPos === 'BTN' || vsPos === 'SB')) {
    ['A4s', 'A3s', 'A2s', 'K9s', 'Q9s', 'J9s', 'T8s', '97s', '86s', '54s', 'ATo', 'KTo', 'QTo', 'A9o'].forEach(
      (x) => res.add(x),
    );
  }
  return res;
}

/**
 * Generates concrete opponent hand combos based on observed VPIP/PFR or positional tightness.
 */
export function buildOpponentRangeCombos(
  targetVpipPct: number,
  isAggressor: boolean,
  excludedCards: Card[],
): ComboEntry[] {
  const excludedSet = new Set(excludedCards.map((c) => `${c.rank}${c.suit}`));
  const combos: { entry: ComboEntry; strength: number }[] = [];

  for (let i = 0; i < RANK_ORDER_HIGH_TO_LOW.length; i++) {
    for (let j = i; j < RANK_ORDER_HIGH_TO_LOW.length; j++) {
      const r1 = RANK_ORDER_HIGH_TO_LOW[i];
      const r2 = RANK_ORDER_HIGH_TO_LOW[j];
      const v1 = RANK_VALUE[r1];
      const v2 = RANK_VALUE[r2];

      for (let s1Idx = 0; s1Idx < SUITS.length; s1Idx++) {
        for (let s2Idx = 0; s2Idx < SUITS.length; s2Idx++) {
          if (i === j && s2Idx <= s1Idx) continue;
          const c1: Card = { rank: r1, suit: SUITS[s1Idx] };
          const c2: Card = { rank: r2, suit: SUITS[s2Idx] };
          if (excludedSet.has(`${c1.rank}${c1.suit}`) || excludedSet.has(`${c2.rank}${c2.suit}`)) {
            continue;
          }
          const suited = c1.suit === c2.suit;
          const isPair = r1 === r2;
          // Heuristic hand strength ordering (Chen-inspired)
          let score = v1 * 2 + (isPair ? 14 + v1 : v2 * 0.8) + (suited ? 4 : 0);
          if (!isPair && v1 - v2 <= 2) score += 2.5;
          if (isAggressor && (isPair || v1 >= 12)) score += 3;

          combos.push({
            entry: { c1, c2, notation: getComboNotation(c1, c2) },
            strength: score,
          });
        }
      }
    }
  }

  combos.sort((a, b) => b.strength - a.strength);
  const clampedPct = Math.max(6, Math.min(65, targetVpipPct));
  const keepCount = Math.max(20, Math.round((combos.length * clampedPct) / 100));
  return combos.slice(0, keepCount).map((c) => c.entry);
}
