import { Card, Rank, Suit } from '../types/poker';

export const RANKS: Rank[] = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
export const SUITS: Suit[] = ['s', 'h', 'd', 'c'];

export const RANK_VALUE: Record<Rank, number> = {
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  T: 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

export const SUIT_SYMBOL: Record<Suit, string> = {
  s: '♠',
  h: '♥',
  d: '♦',
  c: '♣',
};

export const SUIT_INDEX: Record<Suit, number> = {
  s: 0,
  h: 1,
  d: 2,
  c: 3,
};

export function cardToInt(card: Card): number {
  return (RANK_VALUE[card.rank] - 2) * 4 + SUIT_INDEX[card.suit];
}

export function intToCard(id: number): Card {
  const rankIdx = Math.floor(id / 4);
  const suitIdx = id % 4;
  return {
    rank: RANKS[rankIdx],
    suit: SUITS[suitIdx],
  };
}

export function cardToString(card: Card): string {
  return `${card.rank}${SUIT_SYMBOL[card.suit]}`;
}

export function cardKey(card: Card): string {
  return `${card.rank}${card.suit}`;
}

export function parseCardString(str: string): Card | null {
  const clean = str.trim().replace('10', 'T').toUpperCase();
  if (clean.length < 2) return null;
  const rank = clean[0] as Rank;
  const rawSuit = clean[1].toLowerCase();
  const suitMap: Record<string, Suit> = {
    s: 's',
    '♠': 's',
    h: 'h',
    '♥': 'h',
    d: 'd',
    '♦': 'd',
    c: 'c',
    '♣': 'c',
  };
  const suit = suitMap[rawSuit];
  if (!RANK_VALUE[rank] || !suit) return null;
  return { rank, suit };
}

export function createFullDeck(exclude: Card[] = []): Card[] {
  const excluded = new Set(exclude.map(cardKey));
  const deck: Card[] = [];
  for (const r of RANKS) {
    for (const s of SUITS) {
      const c = { rank: r, suit: s };
      if (!excluded.has(cardKey(c))) {
        deck.push(c);
      }
    }
  }
  return deck;
}

export function getComboNotation(c1: Card, c2: Card): string {
  const v1 = RANK_VALUE[c1.rank];
  const v2 = RANK_VALUE[c2.rank];
  const high = v1 >= v2 ? c1 : c2;
  const low = v1 >= v2 ? c2 : c1;
  if (high.rank === low.rank) return `${high.rank}${low.rank}`;
  return `${high.rank}${low.rank}${high.suit === low.suit ? 's' : 'o'}`;
}
