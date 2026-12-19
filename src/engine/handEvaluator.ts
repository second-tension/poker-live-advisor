import { BoardTexture, Card, DrawInfo, HandStrengthResult, Rank } from '../types/poker';
import { RANK_VALUE, cardToInt } from './cards';

const CATEGORY_NAMES = [
  'Carta Alta',
  'Coppia',
  'Doppia Coppia',
  'Tris / Set',
  'Scala',
  'Colore',
  'Full House',
  'Poker',
  'Scala Colore',
];

/**
 * Fast bitmask-based evaluator for 5 to 7 integer-encoded cards (0..51).
 * Returns a single sortable integer score:
 * category (4 bits << 20) + tiebreakers (5 x 4 bits).
 */
export function evaluateCardsFast(cardIds: number[]): number {
  const rankCounts = new Int32Array(15);
  const suitCounts = new Int32Array(4);
  const suitMasks = new Int32Array(4);
  let rankMask = 0;

  for (let i = 0; i < cardIds.length; i++) {
    const id = cardIds[i];
    const r = (id >> 2) + 2; // 2..14
    const s = id & 3; // 0..3
    rankCounts[r]++;
    suitCounts[s]++;
    suitMasks[s] |= 1 << r;
    rankMask |= 1 << r;
  }

  // Helper to detect straight high card from a 15-bit rank mask
  const getStraightHigh = (mask: number): number => {
    // Add bit 1 for wheel (A-2-3-4-5) if Ace (bit 14) is set
    const m = mask | ((mask & (1 << 14)) ? (1 << 1) : 0);
    for (let high = 14; high >= 5; high--) {
      const seq = 0b11111 << (high - 4);
      if ((m & seq) === seq) return high;
    }
    return 0;
  };

  // Check Flush / Straight Flush
  let flushSuit = -1;
  for (let s = 0; s < 4; s++) {
    if (suitCounts[s] >= 5) {
      flushSuit = s;
      break;
    }
  }

  if (flushSuit !== -1) {
    const sfHigh = getStraightHigh(suitMasks[flushSuit]);
    if (sfHigh > 0) {
      return (8 << 20) | (sfHigh << 16);
    }
  }

  // Group ranks by count
  let quad = 0;
  let trips1 = 0;
  let trips2 = 0;
  let pair1 = 0;
  let pair2 = 0;
  const singles: number[] = [];

  for (let r = 14; r >= 2; r--) {
    const c = rankCounts[r];
    if (c === 4) {
      quad = r;
    } else if (c === 3) {
      if (!trips1) trips1 = r;
      else if (!trips2) trips2 = r;
    } else if (c === 2) {
      if (!pair1) pair1 = r;
      else if (!pair2) pair2 = r;
      else singles.push(r);
    } else if (c === 1) {
      singles.push(r);
    }
  }

  // Four of a kind
  if (quad > 0) {
    let kicker = 0;
    for (let r = 14; r >= 2; r--) {
      if (r !== quad && rankCounts[r] > 0) {
        kicker = r;
        break;
      }
    }
    return (7 << 20) | (quad << 16) | (kicker << 12);
  }

  // Full House
  if (trips1 > 0 && (trips2 > 0 || pair1 > 0)) {
    const fhPair = trips2 > pair1 ? trips2 : pair1;
    return (6 << 20) | (trips1 << 16) | (fhPair << 12);
  }

  // Flush
  if (flushSuit !== -1) {
    const fMask = suitMasks[flushSuit];
    let score = 5 << 20;
    let shift = 16;
    for (let r = 14; r >= 2 && shift >= 0; r--) {
      if (fMask & (1 << r)) {
        score |= r << shift;
        shift -= 4;
      }
    }
    return score;
  }

  // Straight
  const stHigh = getStraightHigh(rankMask);
  if (stHigh > 0) {
    return (4 << 20) | (stHigh << 16);
  }

  // Three of a kind
  if (trips1 > 0) {
    const k1 = singles[0] ?? 0;
    const k2 = singles[1] ?? 0;
    return (3 << 20) | (trips1 << 16) | (k1 << 12) | (k2 << 8);
  }

  // Two Pair
  if (pair1 > 0 && pair2 > 0) {
    let kicker = singles[0] ?? 0;
    // In 7-card stud/holdem, a 3rd pair could exist and have higher rank than remaining single, already pushed into singles above
    return (2 << 20) | (pair1 << 16) | (pair2 << 12) | (kicker << 8);
  }

  // One Pair
  if (pair1 > 0) {
    const k1 = singles[0] ?? 0;
    const k2 = singles[1] ?? 0;
    const k3 = singles[2] ?? 0;
    return (1 << 20) | (pair1 << 16) | (k1 << 12) | (k2 << 8) | (k3 << 4);
  }

  // High Card
  let score = 0;
  for (let i = 0; i < 5 && i < singles.length; i++) {
    score |= singles[i] << (16 - i * 4);
  }
  return score;
}

export function describeHand(heroCards: Card[], boardCards: Card[]): HandStrengthResult {
  const all = [...heroCards, ...boardCards];
  if (all.length < 2) {
    return {
      category: 0,
      categoryName: 'Incompleto',
      score: 0,
      description: 'In attesa di carte',
    };
  }

  if (all.length < 5) {
    // Preflop description
    const c1 = heroCards[0];
    const c2 = heroCards[1];
    if (!c1 || !c2) {
      return { category: 0, categoryName: 'Carta Alta', score: 0, description: 'Carta singola' };
    }
    if (c1.rank === c2.rank) {
      return {
        category: 1,
        categoryName: 'Pocket Pair',
        score: RANK_VALUE[c1.rank],
        description: `Coppia servita di ${c1.rank}`,
      };
    }
    return {
      category: 0,
      categoryName: 'Carta Alta',
      score: Math.max(RANK_VALUE[c1.rank], RANK_VALUE[c2.rank]),
      description: `${c1.rank}${c2.rank}${c1.suit === c2.suit ? ' suited' : ' offsuit'}`,
    };
  }

  const score = evaluateCardsFast(all.map(cardToInt));
  const category = score >> 20;
  const primary = (score >> 16) & 0xf;
  const secondary = (score >> 12) & 0xf;
  const rankName = (v: number): string => {
    const map: Record<number, string> = { 14: 'A', 13: 'K', 12: 'Q', 11: 'J', 10: 'T' };
    return map[v] ?? String(v);
  };

  let detail = CATEGORY_NAMES[category] ?? 'Mano';
  if (category === 1 && boardCards.length >= 3) {
    const boardRanks = boardCards.map((c) => RANK_VALUE[c.rank]).sort((a, b) => b - a);
    const heroRanks = heroCards.map((c) => RANK_VALUE[c.rank]);
    const isPocket = heroRanks.length === 2 && heroRanks[0] === heroRanks[1];
    if (isPocket && primary > boardRanks[0]) {
      detail = `Overpair (${rankName(primary)}${rankName(primary)})`;
    } else if (primary === boardRanks[0]) {
      detail = `Top Pair (${rankName(primary)})`;
    } else if (primary === boardRanks[1]) {
      detail = `Middle Pair (${rankName(primary)})`;
    } else {
      detail = `Coppia di ${rankName(primary)}`;
    }
  } else if (category === 2) {
    detail = `Doppia Coppia (${rankName(primary)} e ${rankName(secondary)})`;
  } else if (category === 3) {
    detail = `Tris / Set di ${rankName(primary)}`;
  } else if (category === 4) {
    detail = `Scala al ${rankName(primary)}`;
  } else if (category === 5) {
    detail = `Colore al ${rankName(primary)}`;
  } else if (category === 6) {
    detail = `Full (${rankName(primary)} su ${rankName(secondary)})`;
  } else if (category === 7) {
    detail = `Poker di ${rankName(primary)}`;
  } else if (category === 8) {
    detail = `Scala Colore al ${rankName(primary)}`;
  } else {
    detail = `Carta Alta ${rankName(primary)}`;
  }

  return {
    category,
    categoryName: CATEGORY_NAMES[category] ?? 'Carta Alta',
    score,
    description: detail,
  };
}

export function analyzeBoardTexture(boardCards: Card[]): BoardTexture | null {
  if (boardCards.length < 3) return null;

  const rankCounts = new Map<Rank, number>();
  const suitCounts = new Map<string, number>();
  const uniqueValues = new Set<number>();

  let highVal = 0;
  let highCard: Rank | null = null;

  for (const c of boardCards) {
    rankCounts.set(c.rank, (rankCounts.get(c.rank) ?? 0) + 1);
    suitCounts.set(c.suit, (suitCounts.get(c.suit) ?? 0) + 1);
    const v = RANK_VALUE[c.rank];
    uniqueValues.add(v);
    if (v > highVal) {
      highVal = v;
      highCard = c.rank;
    }
  }

  const maxSameRank = Math.max(...rankCounts.values());
  const maxSameSuit = Math.max(...suitCounts.values());

  const paired = maxSameRank >= 2;
  const tripsOnBoard = maxSameRank >= 3;
  const monotone = maxSameSuit >= 3 && suitCounts.size === 1;
  const flushDrawPossible = maxSameSuit >= 3 || (boardCards.length >= 3 && maxSameSuit === 2);
  const twoTone = !monotone && maxSameSuit >= 2;
  const rainbow = suitCounts.size === boardCards.length;

  // Check connectedness (count pairs of cards within gap <= 2, or 3+ cards within span <= 4)
  const sortedVals = [...uniqueValues].sort((a, b) => a - b);
  if (uniqueValues.has(14)) sortedVals.unshift(1);
  let straightDrawPossible = false;
  let maxCluster = 1;
  for (let i = 0; i < sortedVals.length; i++) {
    let cluster = 1;
    for (let j = i + 1; j < sortedVals.length; j++) {
      if (sortedVals[j] - sortedVals[i] <= 4) cluster++;
    }
    if (cluster > maxCluster) maxCluster = cluster;
    if (cluster >= 3) straightDrawPossible = true;
  }

  let connectedness: 'dry' | 'semi-wet' | 'wet' = 'dry';
  if (monotone || (maxCluster >= 3 && maxSameSuit >= 2)) {
    connectedness = 'wet';
  } else if (maxCluster >= 3 || twoTone || (sortedVals.length >= 2 && sortedVals[sortedVals.length - 1] - sortedVals[0] <= 5)) {
    connectedness = 'semi-wet';
  }

  const parts: string[] = [];
  if (monotone) parts.push('Monotone');
  else if (twoTone) parts.push('Two-tone');
  else parts.push('Rainbow');

  if (paired) parts.push(tripsOnBoard ? 'Tripped' : 'Paired');
  parts.push(connectedness === 'wet' ? 'Molto coordinato' : connectedness === 'semi-wet' ? 'Semi-coordinato' : 'Asciutto (Dry)');

  return {
    paired,
    tripsOnBoard,
    monotone,
    twoTone,
    rainbow,
    connectedness,
    highCard,
    flushDrawPossible,
    straightDrawPossible,
    summary: parts.join(' • '),
  };
}

export function analyzeDraws(heroCards: Card[], boardCards: Card[]): DrawInfo | null {
  if (heroCards.length !== 2 || boardCards.length < 3 || boardCards.length >= 5) return null;

  const all = [...heroCards, ...boardCards];
  const suitCounts = new Map<string, number>();
  const heroSuits = new Map<string, number>();

  for (const c of all) suitCounts.set(c.suit, (suitCounts.get(c.suit) ?? 0) + 1);
  for (const c of heroCards) heroSuits.set(c.suit, (heroSuits.get(c.suit) ?? 0) + 1);

  let flushDraw = false;
  let backdoorFlushDraw = false;
  for (const [s, count] of suitCounts.entries()) {
    if ((heroSuits.get(s) ?? 0) >= 1) {
      if (count === 4) flushDraw = true;
      else if (count === 3 && boardCards.length === 3) backdoorFlushDraw = true;
    }
  }

  // Straight draws: check how many distinct ranks complete a 5-card straight with hero contributing
  const rankSet = new Set(all.map((c) => RANK_VALUE[c.rank]));
  const boardRankSet = new Set(boardCards.map((c) => RANK_VALUE[c.rank]));

  const hasStraightInSet = (set: Set<number>): boolean => {
    const withWheel = new Set(set);
    if (withWheel.has(14)) withWheel.add(1);
    for (let high = 5; high <= 14; high++) {
      let ok = true;
      for (let d = 0; d < 5; d++) {
        if (!withWheel.has(high - d)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  };

  let straightOutsRanks = 0;
  if (!hasStraightInSet(rankSet)) {
    for (let r = 2; r <= 14; r++) {
      if (!rankSet.has(r)) {
        const testAll = new Set(rankSet);
        testAll.add(r);
        const testBoard = new Set(boardRankSet);
        testBoard.add(r);
        // Only count if hero actually participates (board alone doesn't make the straight, or hero uses its card)
        if (hasStraightInSet(testAll) && !hasStraightInSet(testBoard)) {
          straightOutsRanks++;
        }
      }
    }
  }

  const oesd = straightOutsRanks >= 2;
  const gutshot = straightOutsRanks === 1;

  // Overcards
  const maxBoardRank = Math.max(...boardCards.map((c) => RANK_VALUE[c.rank]));
  let overcards = 0;
  for (const hc of heroCards) {
    if (RANK_VALUE[hc.rank] > maxBoardRank) overcards++;
  }

  let outs = 0;
  const labels: string[] = [];
  if (flushDraw) {
    outs += 9;
    labels.push('Flush Draw (9 outs)');
  } else if (backdoorFlushDraw) {
    labels.push('Backdoor Flush');
  }

  if (oesd) {
    outs += flushDraw ? 6 : 8; // subtract overlap cards rough estimate
    labels.push('OESD / Double Gutshot (~8 outs)');
  } else if (gutshot) {
    outs += flushDraw ? 3 : 4;
    labels.push('Gutshot (4 outs)');
  }

  if (overcards > 0 && !flushDraw && !oesd) {
    outs += overcards * 2; // discounted overcard outs
    labels.push(`${overcards} Overcard${overcards > 1 ? 's' : ''}`);
  } else if (overcards > 0) {
    labels.push(`${overcards} Overcard${overcards > 1 ? 's' : ''}`);
  }

  const mult = boardCards.length === 3 ? 4 : 2;
  const drawEquityApprox = Math.min(60, outs * mult);

  return {
    flushDraw,
    backdoorFlushDraw,
    oesd,
    gutshot,
    overcards,
    outs,
    drawEquityApprox,
    labels,
  };
}
