import { describe, expect, it } from 'vitest';
import { cardToInt, parseCardString } from '../engine/cards';
import { analyzeBoardTexture, analyzeDraws, describeHand, evaluateCardsFast } from '../engine/handEvaluator';
import { estimateEquityMonteCarlo } from '../engine/equity';
import { buildOpponentRangeCombos } from '../engine/ranges';
import { HandStateMachine } from '../engine/handStateMachine';
import { generateSimulatedHandScript } from '../simulator/tableSimulator';

describe('Poker Hand Evaluator & Equity Engine', () => {
  it('ranks hand categories accurately (Straight Flush > Quads > Full House > Flush > Straight > Trips > Two Pair > Pair > High Card)', () => {
    const sf = ['As', 'Ks', 'Qs', 'Js', 'Ts', '2d', '3c'].map((s) => cardToInt(parseCardString(s)!));
    const quads = ['Ah', 'Ad', 'Ac', 'As', 'Kh', '2d', '3c'].map((s) => cardToInt(parseCardString(s)!));
    const fh = ['Kh', 'Kd', 'Kc', 'Qs', 'Qh', '2d', '3c'].map((s) => cardToInt(parseCardString(s)!));
    const flush = ['Ah', '9h', '7h', '4h', '2h', 'Kd', 'Qc'].map((s) => cardToInt(parseCardString(s)!));
    const wheel = ['Ah', '2d', '3c', '4s', '5h', 'Kd', '9c'].map((s) => cardToInt(parseCardString(s)!));
    const pair = ['Ah', 'Ad', 'Kc', '9s', '5h', '3d', '2c'].map((s) => cardToInt(parseCardString(s)!));

    expect(evaluateCardsFast(sf)).toBeGreaterThan(evaluateCardsFast(quads));
    expect(evaluateCardsFast(quads)).toBeGreaterThan(evaluateCardsFast(fh));
    expect(evaluateCardsFast(fh)).toBeGreaterThan(evaluateCardsFast(flush));
    expect(evaluateCardsFast(flush)).toBeGreaterThan(evaluateCardsFast(wheel));
    expect(evaluateCardsFast(wheel)).toBeGreaterThan(evaluateCardsFast(pair));
  });

  it('detects board texture and flush/straight draws accurately', () => {
    const hero = [parseCardString('Ah')!, parseCardString('Kh')!];
    const board = [parseCardString('Qh')!, parseCardString('Jh')!, parseCardString('2c')!];
    const texture = analyzeBoardTexture(board);
    const draws = analyzeDraws(hero, board);
    const desc = describeHand(hero, board);

    expect(texture).not.toBeNull();
    expect(texture!.twoTone).toBe(true);
    expect(texture!.flushDrawPossible).toBe(true);
    expect(draws).not.toBeNull();
    expect(draws!.flushDraw).toBe(true);
    expect(draws!.outs).toBeGreaterThanOrEqual(9);
    expect(desc.category).toBe(0);
  });

  it('computes reasonable Monte Carlo equity for AA vs 20% range', () => {
    const hero = [parseCardString('As')!, parseCardString('Ah')!];
    const range = buildOpponentRangeCombos(20, true, hero);
    const eq = estimateEquityMonteCarlo(hero, [], range, 1, 800, 42);
    expect(eq).toBeGreaterThan(75);
    expect(eq).toBeLessThan(92);
  });
});

describe('HandStateMachine & Contextual Tracking', () => {
  it('tracks multi-street actions, pot types, and opponent stats from simulator snapshots', () => {
    const machine = new HandStateMachine();
    const script = generateSimulatedHandScript(1, 0);

    let lastRes = machine.processSnapshot(script.steps[0]);
    expect(lastRes.street).toBe('preflop');
    expect(lastRes.advice.action).toBeDefined();

    for (let i = 1; i < script.steps.length; i++) {
      lastRes = machine.processSnapshot(script.steps[i]);
    }

    expect(lastRes.street).toBe('river');
    expect(lastRes.actions.length).toBeGreaterThanOrEqual(5);
    expect(lastRes.advice.potType).toBe('Single Raised');
    expect(lastRes.opponentStats.length).toBe(6);

    // Next hand archives completed hand #1
    const script2 = generateSimulatedHandScript(2, 1);
    const nextRes = machine.processSnapshot(script2.steps[0]);
    expect(nextRes.handNumber).toBe(2);
    expect(nextRes.completedHands.length).toBe(1);
  });

  it('supports switching between standard and speculative strategy modes', () => {
    const machine = new HandStateMachine();
    machine.setStrategyMode('speculative');
    expect(machine.getStrategyMode()).toBe('speculative');

    const resSpec = machine.processSnapshot({
      timestamp: Date.now(),
      handNumber: 1,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.09,
      heroCards: [parseCardString('3h')!, parseCardString('2h')!],
      boardCards: [],
      dealerSeat: 0,
      seats: [
        { seatIndex: 0, name: 'Hero', stack: 2.0, bet: 0.0, inHand: true, isHero: true, isDealer: true, isActiveTurn: true, hasActedThisStreet: false, position: 'BTN' },
        { seatIndex: 1, name: 'Seat 2', stack: 2.0, bet: 0.01, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'SB' },
        { seatIndex: 2, name: 'Seat 3', stack: 2.0, bet: 0.02, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'BB' },
        { seatIndex: 3, name: 'Seat 4', stack: 2.0, bet: 0.06, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'CO' },
      ],
      actionBar: {
        hasTurn: true,
        isBlack: false,
        canFold: true,
        canCheck: false,
        callAmount: 0.06,
        betAction: 'raise',
        betAmount: 0.14,
        labels: ['Fold', 'Call 0.06', 'Raise to 0.14'],
      },
      source: 'screen',
    });
    expect(resSpec.advice.action).toBe('CALL');

    machine.setStrategyMode('standard');
    expect(machine.getState().advice?.action).toBe('FOLD');
  });

  it('speculative_fast steals a trashy BTN hand that standard would fold', () => {
    const btnTrashUnopened = () => ({
      timestamp: Date.now(),
      handNumber: 3,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.03,
      // 72o: classic trash that standard folds on the button
      heroCards: [parseCardString('7d')!, parseCardString('2c')!],
      boardCards: [],
      dealerSeat: 0,
      seats: [
        { seatIndex: 0, name: 'Hero', stack: 2.0, bet: 0.0, inHand: true, isHero: true, isDealer: true, isActiveTurn: true, hasActedThisStreet: false, position: 'BTN' as const },
        { seatIndex: 1, name: 'Seat 2', stack: 2.0, bet: 0.01, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'SB' as const },
        { seatIndex: 2, name: 'Seat 3', stack: 2.0, bet: 0.02, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'BB' as const },
      ],
      actionBar: {
        hasTurn: true,
        isBlack: false,
        canFold: true,
        canCheck: false,
        callAmount: 0.02,
        betAction: 'raise' as const,
        betAmount: 0.06,
        labels: ['Fold', 'Call 0.02', 'Raise to 0.06'],
      },
      source: 'screen' as const,
    });

    const standardMachine = new HandStateMachine();
    standardMachine.setStrategyMode('standard');
    const stdRes = standardMachine.processSnapshot(btnTrashUnopened());
    expect(stdRes.advice.action).toBe('FOLD');

    const fastMachine = new HandStateMachine();
    fastMachine.setStrategyMode('speculative_fast');
    expect(fastMachine.getStrategyMode()).toBe('speculative_fast');
    const fastRes = fastMachine.processSnapshot(btnTrashUnopened());
    expect(fastRes.advice.action).toBe('RAISE');
  });

  it('executes pro-calibrated 40BB (€0.80) speculative plays: light 3-bet blocker vs CO open and semi-bluff flop raise with flush draw', () => {
    const machine = new HandStateMachine();
    machine.setStrategyMode('speculative');

    // 1. A4s on BTN vs CO open with €0.80 stack (40BB) -> Light 3-Bet / All-in pressure
    const preflopRes = machine.processSnapshot({
      timestamp: Date.now(),
      handNumber: 10,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.09,
      heroCards: [parseCardString('Ah')!, parseCardString('4h')!],
      boardCards: [],
      dealerSeat: 0,
      seats: [
        { seatIndex: 0, name: 'Hero', stack: 0.8, bet: 0.0, inHand: true, isHero: true, isDealer: true, isActiveTurn: true, hasActedThisStreet: false, position: 'BTN' },
        { seatIndex: 1, name: 'Seat 2', stack: 0.8, bet: 0.01, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'SB' },
        { seatIndex: 2, name: 'Seat 3', stack: 0.8, bet: 0.02, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'BB' },
        { seatIndex: 3, name: 'Seat 4', stack: 0.8, bet: 0.06, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'CO' },
      ],
      actionBar: {
        hasTurn: true,
        isBlack: false,
        canFold: true,
        canCheck: false,
        callAmount: 0.06,
        betAction: 'raise',
        betAmount: 0.14,
        labels: ['Fold', 'Call 0.06', 'Raise to 0.14'],
      },
      source: 'screen',
    });
    expect(preflopRes.advice.action).toBe('RAISE');

    // 2. Flop with 9-out flush draw facing small c-bet -> Semi-Bluff Raise
    const flopRes = machine.processSnapshot({
      timestamp: Date.now() + 1000,
      handNumber: 10,
      smallBlind: 0.01,
      bigBlind: 0.02,
      pot: 0.25,
      heroCards: [parseCardString('Ah')!, parseCardString('4h')!],
      boardCards: [parseCardString('Kh')!, parseCardString('9h')!, parseCardString('2c')!],
      dealerSeat: 0,
      seats: [
        { seatIndex: 0, name: 'Hero', stack: 0.7, bet: 0.0, inHand: true, isHero: true, isDealer: true, isActiveTurn: true, hasActedThisStreet: false, position: 'BTN' },
        { seatIndex: 3, name: 'Seat 4', stack: 0.65, bet: 0.08, inHand: true, isHero: false, isDealer: false, isActiveTurn: false, hasActedThisStreet: true, position: 'CO' },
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
    });
    expect(['RAISE', 'ALL-IN']).toContain(flopRes.advice.action);
  });
});
