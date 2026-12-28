import { describe, expect, it } from 'vitest';
import {
  classifyPipShape,
  computeOtsuThreshold,
  getActionBarZone,
  normalizeRankText,
  parseNumericText,
} from '../vision/localReader';
import { reconstructDroppedDecimal, recoverDroppedDecimal } from '../vision/fastTemplateMatcher';
import { autoAdaptRoisToFrame, detectTableBounds } from '../vision/autoLayoutDetector';
import { DEFAULT_6MAX_ROIS } from '../vision/roiPresets';
import { generateOperationalAdvice } from '../engine/decisionEngine';
import { TableSnapshot } from '../types/poker';

function makeMockCanvas(width: number, height: number, drawFn: (ctx: CanvasRenderingContext2D) => void) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const fakeCtx = {
    drawImage: () => {},
    getImageData: () => ({ data: pixels, width, height }),
  } as unknown as CanvasRenderingContext2D;
  drawFn(fakeCtx);
  return {
    width,
    height,
    getContext: () => fakeCtx,
  } as unknown as HTMLCanvasElement;
}

describe('Local Vision Reader Helpers', () => {
  it('normalizes OCR rank variants including 10, face cards, and common confusions', () => {
    expect(normalizeRankText('A')).toBe('A');
    expect(normalizeRankText('10')).toBe('T');
    expect(normalizeRankText('1O')).toBe('T');
    expect(normalizeRankText('T')).toBe('T');
    expect(normalizeRankText('K')).toBe('K');
    expect(normalizeRankText('Q')).toBe('Q');
    expect(normalizeRankText('J')).toBe('J');
    expect(normalizeRankText('I')).toBe('J');
    expect(normalizeRankText('L')).toBe('J');
    expect(normalizeRankText('9')).toBe('9');
    expect(normalizeRankText('8')).toBe('8');
    expect(normalizeRankText('7')).toBe('7');
    expect(normalizeRankText('2')).toBe('2');
  });

  it('parses currency and shorthand stack/pot numbers accurately', () => {
    expect(parseNumericText('$1,250.50')).toBe(1250.5);
    expect(parseNumericText('1.250,50 €')).toBe(1250.5);
    expect(parseNumericText('24.5 BB')).toBe(24.5);
    expect(parseNumericText('1.5k')).toBe(1500);
    expect(parseNumericText('€42')).toBe(42);
  });

  it('computes Otsu threshold between bimodal foreground and background luminance', () => {
    const lums = new Uint8Array(100);
    for (let i = 0; i < 75; i++) lums[i] = 240;
    for (let i = 75; i < 100; i++) lums[i] = 25;
    const t = computeOtsuThreshold(lums);
    expect(t).toBeGreaterThanOrEqual(25);
    expect(t).toBeLessThanOrEqual(240);
  });

  it('classifies 2-color red pip shapes (Heart vs Diamond) and black pip shapes (Spade vs Club)', () => {
    const W = 20;
    const H = 20;

    // Diamond: widest in the exact middle, narrow top and bottom
    const diamond = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const distFromMid = Math.abs(y - 9.5);
      const halfW = Math.max(1, Math.round(9 - distFromMid));
      for (let x = 10 - halfW; x <= 10 + halfW; x++) {
        if (x >= 0 && x < W) diamond[y * W + x] = 1;
      }
    }
    expect(classifyPipShape(diamond, W, { x0: 0, y0: 0, x1: 19, y1: 19 }, 'red')).toBe('d');

    // Heart: wide lobes at top with center cleft, tapering sharply to bottom tip
    const heart = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      if (y < 4) {
        // Two lobes with empty center
        for (let x = 3; x <= 7; x++) heart[y * W + x] = 1;
        for (let x = 12; x <= 16; x++) heart[y * W + x] = 1;
      } else {
        const halfW = Math.max(1, Math.round(9 - (y - 4) * 0.55));
        for (let x = 10 - halfW; x <= 10 + halfW; x++) {
          if (x >= 0 && x < W) heart[y * W + x] = 1;
        }
      }
    }
    expect(classifyPipShape(heart, W, { x0: 0, y0: 0, x1: 19, y1: 19 }, 'red')).toBe('h');

    // Spade: narrow top tip, widest around y=12
    const spade = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const halfW = y < 12 ? Math.max(1, Math.round((y / 12) * 8)) : Math.max(1, Math.round(8 - (y - 12) * 1.1));
      for (let x = 10 - halfW; x <= 10 + halfW; x++) {
        if (x >= 0 && x < W) spade[y * W + x] = 1;
      }
    }
    expect(classifyPipShape(spade, W, { x0: 0, y0: 0, x1: 19, y1: 19 }, 'black')).toBe('s');

    // Club: rounded top lobe + pinched waist + wide lower lobes
    const club = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      let halfW = 2;
      if (y <= 5) halfW = 4; // blunt rounded top lobe
      else if (y <= 8) halfW = 3; // upper waist pinch
      else if (y <= 15) halfW = 9; // wide lower side lobes
      else halfW = 2; // stem
      for (let x = 10 - halfW; x <= 10 + halfW; x++) {
        if (x >= 0 && x < W) club[y * W + x] = 1;
      }
    }
    expect(classifyPipShape(club, W, { x0: 0, y0: 0, x1: 19, y1: 19 }, 'black')).toBe('c');

    // Club with a real left/right lobe GAP across the mid band (the structure the
    // run-count discriminator keys on): top lobe + stem, and two separated side
    // lobes at y≈32%..55% with an empty center column between them.
    const clubGap = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      if (y <= 5) {
        for (let x = 8; x <= 12; x++) clubGap[y * W + x] = 1; // top lobe
      } else if (y >= 7 && y <= 11) {
        for (let x = 1; x <= 6; x++) clubGap[y * W + x] = 1; // left lobe
        for (let x = 13; x <= 18; x++) clubGap[y * W + x] = 1; // right lobe (gap in center)
        for (let x = 9; x <= 10; x++) clubGap[y * W + x] = 1; // thin stem joining lobes
      } else if (y >= 12) {
        for (let x = 9; x <= 10; x++) clubGap[y * W + x] = 1; // stem
      }
    }
    expect(classifyPipShape(clubGap, W, { x0: 0, y0: 0, x1: 19, y1: 19 }, 'black')).toBe('c');

    // Spade with a solid mid body (no lobe gap): must NOT be misread as club.
    const spadeSolid = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      let halfW: number;
      if (y < 13) halfW = Math.max(1, Math.round((y / 13) * 9)); // widening teardrop, solid
      else halfW = Math.max(1, Math.round(9 - (y - 13) * 1.2)); // taper to stem
      for (let x = 10 - halfW; x <= 10 + halfW; x++) {
        if (x >= 0 && x < W) spadeSolid[y * W + x] = 1;
      }
    }
    expect(classifyPipShape(spadeSolid, W, { x0: 0, y0: 0, x1: 19, y1: 19 }, 'black')).toBe('s');
  });

  it('auto-adapts ROIs gracefully even on uniform or synthetic canvas without throwing', () => {
    const mockCanvas = makeMockCanvas(320, 180, () => {});
    const bounds = detectTableBounds(mockCanvas);
    expect(bounds.w).toBeGreaterThan(0);
    expect(bounds.h).toBeGreaterThan(0);

    const adapted = autoAdaptRoisToFrame(mockCanvas, DEFAULT_6MAX_ROIS);
    expect(adapted.rois.length).toBe(DEFAULT_6MAX_ROIS.length);
  });

  it('tracks Hero hand lifecycle: WAIT on post-fold empty cards and new hand on 2 fresh Hero cards', async () => {
    const { HandStateMachine } = await import('../engine/handStateMachine');
    const sm = new HandStateMachine();
    const baseSeats = [
      { seatIndex: 0, name: 'Hero', stack: 2.0, bet: 0.02, inHand: true, isHero: true, isDealer: false, isActiveTurn: true, hasActedThisStreet: false, position: 'UTG' as const },
      { seatIndex: 1, name: 'Seat 2', stack: 2.0, bet: 0.02, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'MP' as const },
    ];
    const r1 = sm.processSnapshot({
      timestamp: 1000,
      handNumber: 1,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.05,
      heroCards: [{ rank: 'T', suit: 'c' }, { rank: '7', suit: 's' }],
      boardCards: [],
      dealerSeat: 3,
      seats: baseSeats,
      source: 'screen',
    });
    expect(r1.handNumber).toBe(1);
    expect(r1.advice.action).not.toBe('WAIT');

    // Hero folds -> 0 hero cards, should record fold and switch to WAIT (not CHECK!)
    const r2 = sm.processSnapshot({
      timestamp: 2000,
      handNumber: 1,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.40,
      heroCards: [],
      boardCards: [{ rank: 'K', suit: 'c' }, { rank: '4', suit: 'd' }, { rank: '7', suit: 's' }],
      dealerSeat: 3,
      seats: baseSeats,
      source: 'screen',
    });
    expect(r2.advice.action).toBe('WAIT');
    expect(r2.actions.some((a) => a.seatIndex === 0 && a.action === 'fold')).toBe(true);

    // New hand dealt (even if dealer seat missed) -> 2 fresh Hero cards start Hand #2!
    const r3 = sm.processSnapshot({
      timestamp: 3000,
      handNumber: 1,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.03,
      heroCards: [{ rank: 'A', suit: 's' }, { rank: 'Q', suit: 'h' }],
      boardCards: [],
      dealerSeat: 3,
      seats: baseSeats,
      source: 'screen',
    });
    expect(r3.handNumber).toBe(2);
    expect(r3.advice.action).not.toBe('WAIT');
  });

  it('computes bottom PokerStars action bar ROI below pot and uses actionBar toCall in decisionEngine', () => {
    const potRoi = DEFAULT_6MAX_ROIS.find((r) => r.id === 'pot')!;
    const zone = getActionBarZone(potRoi);
    expect(zone.y).toBeGreaterThanOrEqual(0.75);
    expect(zone.y + zone.h).toBeLessThanOrEqual(1.0);
    expect(zone.w).toBeGreaterThanOrEqual(0.5);

    const boundedZone = getActionBarZone(potRoi, {
      feltX: 0.08,
      feltY: 0.10,
      feltW: 0.84,
      feltH: 0.78,
      confidence: 0.9,
    });
    expect(boundedZone.y).toBeGreaterThanOrEqual(0.75);
    expect(boundedZone.y + boundedZone.h).toBeLessThanOrEqual(1.0);
    expect(boundedZone.w).toBeGreaterThanOrEqual(0.55);

    const snapshot: TableSnapshot = {
      timestamp: Date.now(),
      handNumber: 1,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.12,
      heroCards: [
        { rank: 'Q', suit: 's' },
        { rank: 'J', suit: 's' },
      ],
      boardCards: [],
      dealerSeat: 0,
      seats: [
        { seatIndex: 0, name: 'Hero', stack: 2.0, bet: 0.02, inHand: true, isHero: true, isDealer: false, isActiveTurn: true, hasActedThisStreet: false, position: 'BTN' },
        { seatIndex: 1, name: 'Seat 2', stack: 2.0, bet: 0.02, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'SB' },
      ],
      actionBar: {
        hasTurn: true,
        isBlack: false,
        canFold: true,
        canCheck: false,
        callAmount: 0.08,
        betAction: 'raise',
        betAmount: 0.24,
        labels: ['Fold', 'Call 0.08', 'Raise to 0.24'],
      },
      source: 'screen',
    };

    const advice = generateOperationalAdvice({
      snapshot,
      street: 'preflop',
      actions: [],
      opponentStats: new Map(),
    });
    expect(advice.potOddsPct).toBeCloseTo((0.08 / (0.12 + 0.08)) * 100, 1);
    expect(advice.sizingLabel).toContain('€');
    expect(advice.sizingLabel).not.toContain('BB');
    expect(advice.evEstimateEur).toBeDefined();

    // Flush on Turn with noisy/phantom huge opponent bet should NEVER fold when capped or facing monster hand
    const flushAdvice = generateOperationalAdvice({
      snapshot: {
        ...snapshot,
        pot: 0.32,
        heroCards: [
          { rank: '7', suit: 'h' },
          { rank: '8', suit: 'h' },
        ],
        boardCards: [
          { rank: '9', suit: 'h' },
          { rank: '7', suit: 's' },
          { rank: '2', suit: 'h' },
          { rank: '5', suit: 'h' },
        ],
        seats: [
          { seatIndex: 0, name: 'Hero', stack: 0.47, bet: 0.11, inHand: true, isHero: true, isDealer: false, isActiveTurn: true, hasActedThisStreet: true, position: 'MP' },
          { seatIndex: 4, name: 'Seat 5', stack: 2.0, bet: 8.0, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'BB' },
        ],
        actionBar: undefined,
      },
      street: 'turn',
      actions: [],
      opponentStats: new Map(),
    });
    expect(flushAdvice.action).not.toBe('FOLD');

    // If red action bar shows Call €0.04 (even if canCheck flag were noisy), callAmount must take precedence over CHECK
    const callOverCheckAdvice = generateOperationalAdvice({
      snapshot: {
        ...snapshot,
        pot: 0.14,
        heroCards: [
          { rank: '9', suit: 'c' },
          { rank: '4', suit: 'd' },
        ],
        boardCards: [
          { rank: 'A', suit: 's' },
          { rank: 'K', suit: 'h' },
          { rank: '7', suit: 'c' },
        ],
        actionBar: {
          hasTurn: true,
          isBlack: false,
          canFold: true,
          canCheck: true,
          callAmount: 0.04,
          betAction: 'raise',
          betAmount: 0.12,
          labels: ['Fold', 'Call 0.04', 'Raise to 0.12'],
        },
      },
      street: 'flop',
      actions: [],
      opponentStats: new Map(),
    });
    expect(callOverCheckAdvice.action).toBe('FOLD');
    expect(callOverCheckAdvice.potOddsPct).toBeCloseTo((0.04 / (0.14 + 0.04)) * 100, 1);

    // If red action bar shows Fold + Raise to €0.40 without Check (even if callAmount transiently missed), NEVER recommend CHECK!
    const raiseBarNoFreeCheck = generateOperationalAdvice({
      snapshot: {
        ...snapshot,
        pot: 0.30,
        heroCards: [
          { rank: '9', suit: 'c' },
          { rank: '4', suit: 'd' },
        ],
        boardCards: [
          { rank: 'A', suit: 's' },
          { rank: 'K', suit: 'h' },
          { rank: '7', suit: 'c' },
        ],
        actionBar: {
          hasTurn: true,
          isBlack: false,
          canFold: true,
          canCheck: false,
          callAmount: null,
          betAction: 'raise',
          betAmount: 0.40,
          labels: ['Fold', 'Raise to 0.40'],
        },
      },
      street: 'flop',
      actions: [],
      opponentStats: new Map(),
    });
    expect(raiseBarNoFreeCheck.action).not.toBe('CHECK');
    expect(raiseBarNoFreeCheck.potOddsPct).toBeGreaterThan(0);
  });
});

describe('Dropped-decimal reconstruction (€X.XX 2-decimal domain)', () => {
  it('repairs leading-zero sub-euro amounts (dot lost)', () => {
    // €0.02, €0.03, €0.10, €0.75, €0.35 -> matcher yields "002"/"03"/"010"/"075"/"035"
    expect(reconstructDroppedDecimal('002')).toBe('0.02');
    expect(reconstructDroppedDecimal('03')).toBe('0.03');
    expect(reconstructDroppedDecimal('010')).toBe('0.10');
    expect(reconstructDroppedDecimal('075')).toBe('0.75');
    expect(reconstructDroppedDecimal('035')).toBe('0.35');
  });

  it('repairs 3+ digit amounts that cannot be whole euros at micro stakes', () => {
    // Real screenshot values: €6.70 -> "670", €1.86 -> "186", €2.09 -> "209", €88.00 -> "8800"
    expect(reconstructDroppedDecimal('670')).toBe('6.70');
    expect(reconstructDroppedDecimal('186')).toBe('1.86');
    expect(reconstructDroppedDecimal('209')).toBe('2.09');
    expect(reconstructDroppedDecimal('8800')).toBe('88.00');
    expect(reconstructDroppedDecimal('100')).toBe('1.00');
  });

  it('leaves legitimate bare whole-euro integers untouched (€2 renders as "2")', () => {
    // PokerStars shows round amounts with NO decimals ("€2"), so a bare 1-2 digit
    // integer must NOT be turned into cents here (that is resolved with table context).
    expect(reconstructDroppedDecimal('2')).toBe('2');
    expect(reconstructDroppedDecimal('5')).toBe('5');
    expect(reconstructDroppedDecimal('10')).toBe('10');
    expect(reconstructDroppedDecimal('88')).toBe('88');
  });

  it('leaves already-dotted amounts unchanged', () => {
    expect(reconstructDroppedDecimal('0.02')).toBe('0.02');
    expect(reconstructDroppedDecimal('1.86')).toBe('1.86');
    expect(reconstructDroppedDecimal('88.00')).toBe('88.00');
  });
});

describe('Speculative preflop must not over-fold premium pairs (JJ scenario)', () => {
  // Real screen: Hero JJ in the blinds facing a raise at €0.01/€0.02. With SANE amounts
  // the advisor must CALL or RAISE a served pair of Jacks — never FOLD. (The observed
  // "too many folds" came from a poisoned pot/toCall of €88 that blew up pot-odds.)
  const jjSnapshot: TableSnapshot = {
    timestamp: Date.now(),
    handNumber: 20,
    smallBlind: 0.01,
    bigBlind: 0.02,
    pot: 0.03,
    heroCards: [
      { rank: 'J', suit: 'h' },
      { rank: 'J', suit: 'c' },
    ],
    boardCards: [],
    dealerSeat: 3,
    seats: [
      { seatIndex: 0, name: 'Hero', stack: 0.84, bet: 0.02, inHand: true, isHero: true, isDealer: false, isActiveTurn: true, hasActedThisStreet: false, position: 'BB' },
      { seatIndex: 1, name: 'Seat 2', stack: 2.17, bet: 0.08, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'MP', lastAction: 'raise' },
    ],
    actionBar: {
      hasTurn: true,
      isBlack: false,
      canFold: true,
      canCheck: false,
      callAmount: 0.06,
      betAction: 'raise',
      betAmount: 0.18,
      labels: ['Fold', 'Call 0.06', 'Raise to 0.18'],
    },
    source: 'screen',
  };

  it('calls or raises JJ facing a raise in speculative mode', () => {
    const advice = generateOperationalAdvice({
      snapshot: jjSnapshot,
      street: 'preflop',
      actions: [
        {
          id: 'a1',
          timestamp: Date.now(),
          street: 'preflop',
          seatIndex: 1,
          playerName: 'Seat 2',
          position: 'MP',
          action: 'raise',
          amount: 0.08,
          amountBB: 4,
          potAfter: 0.11,
        },
      ],
      opponentStats: new Map(),
      strategyMode: 'speculative',
    });
    expect(advice.action).not.toBe('FOLD');
    expect(['CALL', 'RAISE', 'ALL-IN']).toContain(advice.action);
  });
});

describe('Table-scale action-bar decimal recovery (recoverDroppedDecimal)', () => {
  const bb = 0.02; // €0.01/€0.02 micro table

  it('recovers a dropped-decimal Call amount read 100x too large', () => {
    // Real capture: "Call €0.41" where the "0." was lost -> numeric band yields 41.
    expect(recoverDroppedDecimal(41, bb)).toBe(0.41);
    expect(recoverDroppedDecimal(110, bb)).toBe(1.1);
    expect(recoverDroppedDecimal(250, bb)).toBe(2.5);
  });

  it('leaves physically-plausible wagers untouched', () => {
    // A €2 bet (100bb) is legal and must stay €2.
    expect(recoverDroppedDecimal(2, bb)).toBe(2);
    expect(recoverDroppedDecimal(1, bb)).toBe(1);
    expect(recoverDroppedDecimal(3, bb)).toBe(3);
    expect(recoverDroppedDecimal(0.41, bb)).toBe(0.41);
  });

  it('never rewrites non-integer amounts or null/zero', () => {
    expect(recoverDroppedDecimal(4.1, bb)).toBe(4.1);
    expect(recoverDroppedDecimal(null, bb)).toBeNull();
    expect(recoverDroppedDecimal(0, bb)).toBe(0);
  });

  it('scales the plausibility bound with the big blind', () => {
    // At €1/€2 a bare 200 is a legal €200 (100bb), not €2.
    expect(recoverDroppedDecimal(200, 2)).toBe(200);
    // Same 200 at micro stakes is an impossible €200 -> €2.
    expect(recoverDroppedDecimal(200, bb)).toBe(2);
  });
});
