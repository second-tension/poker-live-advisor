import { Card } from '../types/poker';
import { cardKey, cardToInt, createFullDeck } from './cards';
import { evaluateCardsFast } from './handEvaluator';
import { ComboEntry } from './ranges';

/**
 * Deterministic-friendly PRNG for reproducible tests or fast random sampling.
 */
function createRng(seed = Date.now()): () => number {
  let state = seed >>> 0 || 123456789;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

export function estimateEquityMonteCarlo(
  heroCards: Card[],
  boardCards: Card[],
  opponentCombos: ComboEntry[],
  numActiveOpponents = 1,
  iterations = 1000,
  seed?: number,
): number {
  if (heroCards.length !== 2) return 50;

  const knownCards = [...heroCards, ...boardCards];
  const baseDeckIds = createFullDeck(knownCards).map(cardToInt);
  const heroIds = heroCards.map(cardToInt);
  const boardIds = boardCards.map(cardToInt);
  const cardsNeededForBoard = Math.max(0, 5 - boardIds.length);
  const rand = createRng(seed);

  const oppCount = Math.max(1, Math.min(5, numActiveOpponents));
  const validCombos = opponentCombos.map((entry) => ({
    id1: cardToInt(entry.c1),
    id2: cardToInt(entry.c2),
    key1: cardKey(entry.c1),
    key2: cardKey(entry.c2),
  }));

  let wins = 0;
  let ties = 0;
  let totalRuns = 0;

  const workDeck = new Int32Array(baseDeckIds.length);

  for (let iter = 0; iter < iterations; iter++) {
    // Copy deck for Fisher-Yates partial shuffle
    for (let i = 0; i < baseDeckIds.length; i++) {
      workDeck[i] = baseDeckIds[i];
    }
    let deckLen = baseDeckIds.length;
    const usedIds = new Set<number>();

    const oppHands: [number, number][] = [];

    // Primary opponent sampled from range combos if available
    if (validCombos.length > 0) {
      let picked: [number, number] | null = null;
      for (let tries = 0; tries < 8; tries++) {
        const c = validCombos[Math.floor(rand() * validCombos.length)];
        if (!usedIds.has(c.id1) && !usedIds.has(c.id2)) {
          picked = [c.id1, c.id2];
          break;
        }
      }
      if (picked) {
        usedIds.add(picked[0]);
        usedIds.add(picked[1]);
        oppHands.push(picked);
      }
    }

    // Remove usedIds from workDeck via swap-to-end
    if (usedIds.size > 0) {
      let i = 0;
      while (i < deckLen) {
        if (usedIds.has(workDeck[i])) {
          workDeck[i] = workDeck[deckLen - 1];
          deckLen--;
        } else {
          i++;
        }
      }
    }

    // Sample remaining random opponents from deck
    let drawIdx = 0;
    const drawNext = (): number => {
      const rIdx = drawIdx + Math.floor(rand() * (deckLen - drawIdx));
      const val = workDeck[rIdx];
      workDeck[rIdx] = workDeck[drawIdx];
      workDeck[drawIdx] = val;
      drawIdx++;
      return val;
    };

    while (oppHands.length < oppCount) {
      if (deckLen - drawIdx < 2) break;
      oppHands.push([drawNext(), drawNext()]);
    }

    if (deckLen - drawIdx < cardsNeededForBoard) continue;

    const fullBoard: number[] = [...boardIds];
    for (let b = 0; b < cardsNeededForBoard; b++) {
      fullBoard.push(drawNext());
    }

    const heroScore = evaluateCardsFast([...heroIds, ...fullBoard]);
    let bestOppScore = -1;
    for (let o = 0; o < oppHands.length; o++) {
      const s = evaluateCardsFast([oppHands[o][0], oppHands[o][1], ...fullBoard]);
      if (s > bestOppScore) bestOppScore = s;
    }

    if (heroScore > bestOppScore) {
      wins++;
    } else if (heroScore === bestOppScore) {
      ties++;
    }
    totalRuns++;
  }

  if (totalRuns === 0) return 50;
  return Number((((wins + ties * 0.5) / totalRuns) * 100).toFixed(1));
}
