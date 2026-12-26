export type Rank = '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'T' | 'J' | 'Q' | 'K' | 'A';
export type Suit = 's' | 'h' | 'd' | 'c';

export interface Card {
  rank: Rank;
  suit: Suit;
}

export type Street = 'preflop' | 'flop' | 'turn' | 'river';
export type StrategyMode = 'standard' | 'speculative' | 'speculative_fast';

export type Position6Max = 'UTG' | 'MP' | 'CO' | 'BTN' | 'SB' | 'BB';

export type ActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | 'post';

export interface PlayerActionEvent {
  id: string;
  timestamp: number;
  street: Street;
  seatIndex: number;
  playerName: string;
  position: Position6Max;
  action: ActionType;
  amount: number;
  amountBB: number;
  potAfter: number;
  note?: string;
}

export interface SeatState {
  seatIndex: number;
  name: string;
  stack: number;
  bet: number;
  inHand: boolean;
  isHero: boolean;
  isDealer: boolean;
  isActiveTurn: boolean;
  hasActedThisStreet: boolean;
  lastAction?: ActionType;
  position: Position6Max;
}

export interface OpponentStats {
  seatIndex: number;
  name: string;
  handsObserved: number;
  vpipCount: number;
  pfrCount: number;
  threeBetCount: number;
  cbetOpportunities: number;
  cbetCount: number;
  aggressiveActions: number;
  passiveActions: number;
  profileTag: 'Unknown' | 'Nit' | 'TAG' | 'LAG' | 'Calling Station' | 'Maniac';
}

export interface HeroActionBarState {
  hasTurn: boolean;
  isBlack: boolean;
  canFold: boolean;
  canCheck: boolean;
  callAmount: number | null;
  betAction: 'bet' | 'raise' | 'allin' | null;
  betAmount: number | null;
  labels: string[];
}

export interface TableSnapshot {
  timestamp: number;
  handNumber: number;
  smallBlind: number;
  bigBlind: number;
  pot: number;
  heroCards: Card[];
  boardCards: Card[];
  dealerSeat: number;
  seats: SeatState[];
  actionBar?: HeroActionBarState;
  source: 'screen' | 'simulator' | 'manual';
}

export interface BoardTexture {
  paired: boolean;
  tripsOnBoard: boolean;
  monotone: boolean;
  twoTone: boolean;
  rainbow: boolean;
  connectedness: 'dry' | 'semi-wet' | 'wet';
  highCard: Rank | null;
  flushDrawPossible: boolean;
  straightDrawPossible: boolean;
  summary: string;
}

export interface HandStrengthResult {
  category: number; // 0 High Card .. 8 Straight Flush
  categoryName: string;
  score: number; // comparable numeric score
  description: string;
}

export interface DrawInfo {
  flushDraw: boolean;
  backdoorFlushDraw: boolean;
  oesd: boolean;
  gutshot: boolean;
  overcards: number;
  outs: number;
  drawEquityApprox: number;
  labels: string[];
}

export type RecommendedAction = 'WAIT' | 'FOLD' | 'CHECK' | 'CALL' | 'BET' | 'RAISE' | 'ALL-IN';

export type PreflopContext =
  | 'unopened'
  | 'vs_limp'
  | 'vs_open'
  | 'vs_3bet'
  | 'vs_4bet_plus';

export interface OperationalAdvice {
  action: RecommendedAction;
  sizingLabel: string;
  sizingAmount: number;
  sizingBB: number;
  confidence: 'Alta' | 'Media' | 'Bassa';
  equityPct: number;
  potOddsPct: number;
  requiredEquityPct: number;
  spr: number;
  evEstimateBB: number;
  evEstimateEur?: number;
  handStrength: string;
  boardTexture: BoardTexture | null;
  draws: DrawInfo | null;
  preflopContext: PreflopContext | null;
  potType: 'Limped' | 'Single Raised' | '3-Bet Pot' | '4-Bet+ Pot';
  aggressorPosition: Position6Max | null;
  heroHasInitiative: boolean;
  inPosition: boolean;
  headline: string;
  reasoning: string[];
  tableDynamics: string;
}

export interface RoiBox {
  id: string;
  label: string;
  category: 'hero_card' | 'board_card' | 'pot' | 'seat_stack' | 'seat_bet' | 'dealer';
  x: number; // normalized 0..1
  y: number; // normalized 0..1
  w: number; // normalized 0..1
  h: number; // normalized 0..1
  seatIndex?: number;
  cardIndex?: number;
  skipSlowOcr?: boolean;
}

export interface VisualPreset {
  id: string;
  name: string;
  createdAt: number;
  fourColorDeck: boolean;
  smallBlind: number;
  bigBlind: number;
  dealerSeat: number;
  rois: RoiBox[];
}

export interface HandRecord {
  handNumber: number;
  startedAt: number;
  streetReached: Street;
  heroCards: Card[];
  boardCards: Card[];
  potFinal: number;
  actions: PlayerActionEvent[];
  finalAdvice?: OperationalAdvice;
}
