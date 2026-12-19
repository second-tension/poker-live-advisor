import { Card, Position6Max, SeatState, TableSnapshot } from '../types/poker';
import { createFullDeck } from '../engine/cards';

const POSITIONS_6MAX: Position6Max[] = ['BTN', 'SB', 'BB', 'UTG', 'MP', 'CO'];

export interface SimStep {
  label: string;
  apply: (prev: TableSnapshot) => TableSnapshot;
}

const NAMES = ['Hero', 'Luca_PRO', 'Marco92', 'Elena_V', 'TightTom', 'AggroMax'];

function assignPositions(seats: SeatState[], dealerSeat: number): SeatState[] {
  return seats.map((s) => {
    const offset = (s.seatIndex - dealerSeat + 6) % 6;
    return {
      ...s,
      isDealer: s.seatIndex === dealerSeat,
      position: POSITIONS_6MAX[offset],
    };
  });
}

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export interface SimulatedHandScript {
  handNumber: number;
  steps: TableSnapshot[];
  stepLabels: string[];
}

export function generateSimulatedHandScript(handNumber: number, dealerSeatInput?: number): SimulatedHandScript {
  const sb = 1;
  const bb = 2;
  const dealerSeat = dealerSeatInput ?? (handNumber % 6);
  const deck = shuffle(createFullDeck());

  const heroCards: Card[] = [deck[0], deck[1]];
  const flopCards: Card[] = [deck[2], deck[3], deck[4]];
  const turnCard: Card = deck[5];
  const riverCard: Card = deck[6];

  const baseSeats: SeatState[] = Array.from({ length: 6 }, (_, i) => ({
    seatIndex: i,
    name: NAMES[i],
    stack: 200,
    bet: 0,
    inHand: true,
    isHero: i === 0,
    isDealer: i === dealerSeat,
    isActiveTurn: false,
    hasActedThisStreet: false,
    position: 'BTN',
  }));
  const positioned = assignPositions(baseSeats, dealerSeat);

  const sbSeat = positioned.find((s) => s.position === 'SB')!.seatIndex;
  const bbSeat = positioned.find((s) => s.position === 'BB')!.seatIndex;
  const coSeat = positioned.find((s) => s.position === 'CO')!.seatIndex;
  const utgSeat = positioned.find((s) => s.position === 'UTG')!.seatIndex;

  // Step 1: Blinds posted + Hero dealt
  const s1Seats = positioned.map((s) => {
    if (s.seatIndex === sbSeat) return { ...s, stack: s.stack - sb, bet: sb };
    if (s.seatIndex === bbSeat) return { ...s, stack: s.stack - bb, bet: bb };
    return { ...s };
  });
  const step1: TableSnapshot = {
    timestamp: Date.now(),
    handNumber,
    smallBlind: sb,
    bigBlind: bb,
    pot: sb + bb,
    heroCards,
    boardCards: [],
    dealerSeat,
    seats: s1Seats,
    source: 'simulator',
  };

  // Step 2: UTG folds, CO opens to 5 (2.5 BB) (if CO is Hero, MP opens instead so Hero always faces an action)
  const openerSeat = coSeat === 0 ? utgSeat : coSeat;
  const openAmt = 5;
  const s2Seats = s1Seats.map((s) => {
    if (s.seatIndex === openerSeat) {
      return { ...s, stack: s.stack - (openAmt - s.bet), bet: openAmt, hasActedThisStreet: true };
    }
    if (!s.isHero && s.seatIndex !== sbSeat && s.seatIndex !== bbSeat && s.seatIndex !== openerSeat) {
      return { ...s, inHand: false, hasActedThisStreet: true };
    }
    return { ...s };
  });
  const step2: TableSnapshot = {
    ...step1,
    timestamp: Date.now() + 1000,
    pot: sb + bb + openAmt,
    seats: s2Seats.map((s) => ({ ...s, isActiveTurn: s.isHero })),
  };

  // Step 3: Hero calls 5, blinds fold -> Flop
  const heroPrevBet = s2Seats[0].bet;
  const heroAdd = Math.max(0, openAmt - heroPrevBet);
  const flopPot = Math.round((step2.pot + heroAdd) * 100) / 100;
  const s3Seats = s2Seats.map((s) => {
    if (s.isHero) return { ...s, stack: s.stack - heroAdd, bet: 0, hasActedThisStreet: false, isActiveTurn: false };
    if (s.seatIndex === openerSeat) return { ...s, bet: 0, hasActedThisStreet: false };
    return { ...s, inHand: false, bet: 0, hasActedThisStreet: true };
  });
  const step3: TableSnapshot = {
    ...step2,
    timestamp: Date.now() + 2000,
    pot: flopPot,
    boardCards: flopCards,
    seats: s3Seats,
  };

  // Step 4: Villain C-Bets 50% pot on Flop
  const cbet = Math.max(2, Math.round(flopPot * 0.5));
  const s4Seats = s3Seats.map((s) => {
    if (s.seatIndex === openerSeat) {
      return { ...s, stack: s.stack - cbet, bet: cbet, hasActedThisStreet: true };
    }
    if (s.isHero) return { ...s, isActiveTurn: true };
    return { ...s };
  });
  const step4: TableSnapshot = {
    ...step3,
    timestamp: Date.now() + 3000,
    pot: flopPot + cbet,
    seats: s4Seats,
  };

  // Step 5: Hero calls C-Bet -> Turn
  const turnPot = flopPot + cbet * 2;
  const s5Seats = s4Seats.map((s) => {
    if (s.isHero) return { ...s, stack: s.stack - cbet, bet: 0, hasActedThisStreet: false, isActiveTurn: false };
    if (s.seatIndex === openerSeat) return { ...s, bet: 0, hasActedThisStreet: false };
    return { ...s };
  });
  const step5: TableSnapshot = {
    ...step4,
    timestamp: Date.now() + 4000,
    pot: turnPot,
    boardCards: [...flopCards, turnCard],
    seats: s5Seats,
  };

  // Step 6: Villain barrels Turn 66% pot -> Hero decision
  const turnBet = Math.max(4, Math.round(turnPot * 0.66));
  const s6Seats = s5Seats.map((s) => {
    if (s.seatIndex === openerSeat) {
      return { ...s, stack: s.stack - turnBet, bet: turnBet, hasActedThisStreet: true };
    }
    if (s.isHero) return { ...s, isActiveTurn: true };
    return { ...s };
  });
  const step6: TableSnapshot = {
    ...step5,
    timestamp: Date.now() + 5000,
    pot: turnPot + turnBet,
    seats: s6Seats,
  };

  // Step 7: Hero calls Turn -> River
  const riverPot = turnPot + turnBet * 2;
  const s7Seats = s6Seats.map((s) => {
    if (s.isHero) return { ...s, stack: s.stack - turnBet, bet: 0, hasActedThisStreet: false, isActiveTurn: true };
    if (s.seatIndex === openerSeat) return { ...s, bet: 0, hasActedThisStreet: true };
    return { ...s };
  });
  const step7: TableSnapshot = {
    ...step6,
    timestamp: Date.now() + 6000,
    pot: riverPot,
    boardCards: [...flopCards, turnCard, riverCard],
    seats: s7Seats,
  };

  const openerPos = positioned[openerSeat].position;

  return {
    handNumber,
    steps: [step1, step2, step3, step4, step5, step6, step7],
    stepLabels: [
      `Mano #${handNumber}: Blinds & Carte Hero`,
      `Preflop: ${NAMES[openerSeat]} (${openerPos}) apre ${openAmt} (${(openAmt / bb).toFixed(1)} BB)`,
      `Flop: Hero chiama, escono 3 carte`,
      `Flop: ${NAMES[openerSeat]} fa C-Bet ${cbet} (50% pot)`,
      `Turn: Hero chiama, scende la 4ª carta`,
      `Turn: ${NAMES[openerSeat]} punta ${turnBet} (66% pot)`,
      `River: Hero chiama, scende la 5ª carta`,
    ],
  };
}
