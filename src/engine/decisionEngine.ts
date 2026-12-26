import {
  OperationalAdvice,
  OpponentStats,
  PlayerActionEvent,
  Position6Max,
  PreflopContext,
  RecommendedAction,
  SeatState,
  StrategyMode,
  Street,
  TableSnapshot,
} from '../types/poker';
import { getComboNotation, RANK_VALUE } from './cards';
import { estimateEquityMonteCarlo } from './equity';
import { analyzeBoardTexture, analyzeDraws, describeHand } from './handEvaluator';
import {
  buildOpponentRangeCombos,
  getCallOpenRangeSet,
  getOpenRangeSet,
  getThreeBetRangeSet,
} from './ranges';

const POSTFLOP_ORDER: Position6Max[] = ['SB', 'BB', 'UTG', 'MP', 'CO', 'BTN'];
const equityMemoCache = new Map<string, number>();

export interface HandContextInput {
  snapshot: TableSnapshot;
  street: Street;
  actions: PlayerActionEvent[];
  opponentStats: Map<number, OpponentStats>;
  strategyMode?: StrategyMode;
}

function getHeroSeat(seats: SeatState[]): SeatState | undefined {
  return seats.find((s) => s.isHero) ?? seats[0];
}

function detectPotTypeAndAggressor(
  actions: PlayerActionEvent[],
  heroSeatIndex: number,
): {
  potType: 'Limped' | 'Single Raised' | '3-Bet Pot' | '4-Bet+ Pot';
  preflopContext: PreflopContext;
  aggressorSeat: number | null;
  aggressorPosition: Position6Max | null;
  heroHasInitiative: boolean;
  preflopRaises: number;
} {
  const preflopRaisesList = actions.filter(
    (a) => a.street === 'preflop' && (a.action === 'bet' || a.action === 'raise' || a.action === 'allin'),
  );
  const preflopCalls = actions.filter((a) => a.street === 'preflop' && a.action === 'call');
  const preflopRaises = preflopRaisesList.length;

  let potType: 'Limped' | 'Single Raised' | '3-Bet Pot' | '4-Bet+ Pot' = 'Limped';
  let preflopContext: PreflopContext = 'unopened';

  if (preflopRaises === 0) {
    potType = 'Limped';
    preflopContext = preflopCalls.length > 0 ? 'vs_limp' : 'unopened';
  } else if (preflopRaises === 1) {
    potType = 'Single Raised';
    preflopContext = 'vs_open';
  } else if (preflopRaises === 2) {
    potType = '3-Bet Pot';
    preflopContext = 'vs_3bet';
  } else {
    potType = '4-Bet+ Pot';
    preflopContext = 'vs_4bet_plus';
  }

  // Last aggressor across streets up to current
  const allAggActions = actions.filter(
    (a) => a.action === 'bet' || a.action === 'raise' || a.action === 'allin',
  );
  const lastAgg = allAggActions[allAggActions.length - 1];

  return {
    potType,
    preflopContext,
    aggressorSeat: lastAgg ? lastAgg.seatIndex : null,
    aggressorPosition: lastAgg ? lastAgg.position : null,
    heroHasInitiative: lastAgg ? lastAgg.seatIndex === heroSeatIndex : false,
    preflopRaises,
  };
}

function estimateVillainVpip(
  seat: SeatState | undefined,
  statsMap: Map<number, OpponentStats>,
  potType: 'Limped' | 'Single Raised' | '3-Bet Pot' | '4-Bet+ Pot',
): number {
  if (!seat) return 24;
  const stats = statsMap.get(seat.seatIndex);
  let baseVpip = 24;
  if (stats && stats.handsObserved >= 4) {
    baseVpip = Math.round((stats.vpipCount / stats.handsObserved) * 100);
  } else {
    // Positional baseline when sample is small
    const posBaseline: Record<Position6Max, number> = {
      UTG: 16,
      MP: 20,
      CO: 27,
      BTN: 38,
      SB: 30,
      BB: 35,
    };
    baseVpip = posBaseline[seat.position] ?? 24;
  }

  if (potType === '3-Bet Pot') return Math.max(8, Math.min(20, Math.round(baseVpip * 0.45)));
  if (potType === '4-Bet+ Pot') return Math.max(5, Math.min(12, Math.round(baseVpip * 0.25)));
  return Math.max(10, Math.min(55, baseVpip));
}

function isHeroInPosition(heroPos: Position6Max, activeOpponents: SeatState[]): boolean {
  if (activeOpponents.length === 0) return true;
  const heroIdx = POSTFLOP_ORDER.indexOf(heroPos);
  return activeOpponents.every((opp) => POSTFLOP_ORDER.indexOf(opp.position) < heroIdx);
}

export function generateOperationalAdvice(ctx: HandContextInput): OperationalAdvice {
  const { snapshot, street, actions, opponentStats, strategyMode = 'standard' } = ctx;
  // 'speculative_fast' is a hyper-aggressive superset of 'speculative': it keeps every
  // speculative range/sizing rule (isSpeculative stays true) and layers extra, pro-style
  // pressure on top via isFast (wider steals, bigger barrels, more thin value/bluffs).
  const isFast = strategyMode === 'speculative_fast';
  const isSpeculative = strategyMode === 'speculative' || isFast;
  const bb = Math.max(0.01, snapshot.bigBlind);
  const hero = getHeroSeat(snapshot.seats);
  const heroPos: Position6Max = hero?.position ?? 'BTN';
  const heroSeatIdx = hero?.seatIndex ?? 0;

  const activeOpponents = snapshot.seats.filter((s) => !s.isHero && s.inHand);
  const maxCurrentBet = Math.max(...snapshot.seats.map((s) => s.bet), 0);
  const heroBet = hero?.bet ?? 0;
  // When PokerStars' bottom action bar is actively visible on Hero's turn, prefer its exact Check (0) or Call €X.XX amount!
    // When Hero faces a red action bar WITHOUT `canCheck` (`hasTurn && !canCheck`), and `callAmount === null`:
    // check `betAction === 'raise'` or `canFold` -> NEVER default silently to `toCall = 0` (`CHECK`) if `hasTurn && !canCheck && (canFold || betAction === 'raise')` and we can infer `toCall` from `maxCurrentBet` or `0.5 * pot`!
    const barBlocksFreeCheck =
      snapshot.actionBar?.hasTurn &&
      !snapshot.actionBar.canCheck &&
      snapshot.actionBar.callAmount === null &&
      (snapshot.actionBar.canFold || snapshot.actionBar.betAction === 'raise');
    const actionBarToCall =
      snapshot.actionBar?.hasTurn
        ? snapshot.actionBar.callAmount !== null
          ? snapshot.actionBar.callAmount
          : snapshot.actionBar.canCheck
            ? 0
            : barBlocksFreeCheck && maxCurrentBet > heroBet
              ? maxCurrentBet - heroBet
              : barBlocksFreeCheck && snapshot.actionBar.betAmount !== null && snapshot.actionBar.betAmount > 0
                ? Math.max(bb, Number((snapshot.actionBar.betAmount * 0.4).toFixed(2)))
                : null
        : null;
  // If an opponent flashed BET / RAISE / ALLIN on the current street, even before their exact bet chip amount is OCR'd,
  // treat `toCall` as at least 1 BB (or pot * 0.5 fallback if `maxCurrentBet === 0`) so Hero is NEVER wrongly told "CHECK (Free)" when facing a bet/raise!
  const activeBettingOpp = activeOpponents.find(
    (o) =>
      o.lastAction === 'bet' ||
      o.lastAction === 'raise' ||
      o.lastAction === 'allin',
  );
  const barShowsCheck = Boolean(snapshot.actionBar?.hasTurn && snapshot.actionBar.canCheck && snapshot.actionBar.callAmount === null);
  const inferredOpponentBet =
    !barShowsCheck && actionBarToCall === null && maxCurrentBet <= heroBet && activeBettingOpp
      ? activeBettingOpp.lastAction === 'allin'
        ? Math.max(bb, activeBettingOpp.stack || snapshot.pot)
        : Math.max(bb, Number((snapshot.pot * 0.5).toFixed(2)))
      : !barShowsCheck && barBlocksFreeCheck && actionBarToCall === null && maxCurrentBet <= heroBet
        ? Math.max(bb, Number((snapshot.pot * 0.5).toFixed(2)))
        : 0;
  const effectiveMaxBet = Math.max(maxCurrentBet, inferredOpponentBet);
  const rawToCall =
    actionBarToCall !== null
      ? Math.max(0, actionBarToCall)
      : Math.max(0, effectiveMaxBet - heroBet);
  const heroStackForCap = hero?.stack ?? 100 * bb;
  // Hero can NEVER have to call more than Hero's remaining stack (All-In cap), which prevents runaway phantom bet OCR from exploding pot odds to 96%!
  const toCall = Math.min(rawToCall, heroStackForCap);
  const potTotal = Math.max(bb * 1.5, snapshot.pot);
  const effectiveStack = Math.min(
    heroStackForCap,
    activeOpponents.length > 0 ? Math.max(...activeOpponents.map((o) => o.stack)) : 100 * bb,
  );
  const spr = Number((effectiveStack / Math.max(bb, potTotal)).toFixed(2));

  const potOddsPct = toCall > 0 ? Number(((toCall / (potTotal + toCall)) * 100).toFixed(1)) : 0;
  const requiredEquityPct = potOddsPct;

  const { potType, preflopContext, aggressorSeat, aggressorPosition, heroHasInitiative } =
    detectPotTypeAndAggressor(actions, heroSeatIdx);

  const inPosition = isHeroInPosition(heroPos, activeOpponents);
  const handDesc = describeHand(snapshot.heroCards, snapshot.boardCards);
  const boardTexture = analyzeBoardTexture(snapshot.boardCards);
  const draws = analyzeDraws(snapshot.heroCards, snapshot.boardCards);

  // Identify primary opponent (aggressor if in hand, else first active opponent)
  const primaryOpp =
    activeOpponents.find((s) => s.seatIndex === aggressorSeat) ?? activeOpponents[0];
  const primaryOppStats = primaryOpp ? opponentStats.get(primaryOpp.seatIndex) : undefined;
  const estVpip = estimateVillainVpip(primaryOpp, opponentStats, potType);

  // Build table dynamics summary
  const aggTag = primaryOppStats?.profileTag ?? 'Unknown';
  const streetActionCount = actions.filter((a) => a.street === street).length;
  const tableDynamics =
    activeOpponents.length === 0
      ? 'Tutti gli avversari hanno foldato.'
      : `${activeOpponents.length} avversar${activeOpponents.length > 1 ? 'i' : 'io'} attiv${activeOpponents.length > 1 ? 'i' : 'o'} • ${potType} • ${inPosition ? 'Hero In Position (IP)' : 'Hero Out of Position (OOP)'}${primaryOpp ? ` • Target: ${primaryOpp.name} (${primaryOpp.position}, ${aggTag}, ~${estVpip}% range)` : ''}`;

  // Handle incomplete hero cards gracefully
  if (snapshot.heroCards.length < 2) {
    return {
      action: 'WAIT',
      sizingLabel: 'In attesa nuove carte',
      sizingAmount: 0,
      sizingBB: 0,
      confidence: 'Bassa',
      equityPct: 0,
      potOddsPct,
      requiredEquityPct,
      spr,
      evEstimateBB: 0,
      evEstimateEur: 0,
      handStrength: 'Mano conclusa / In attesa di 2 carte Hero',
      boardTexture,
      draws,
      preflopContext: street === 'preflop' ? preflopContext : null,
      potType,
      aggressorPosition,
      heroHasInitiative,
      inPosition,
      headline: 'In attesa delle 2 nuove carte di Hero',
      reasoning: [
        'Nessuna coppia valida di carte Hero visibile: mano in chiusura o nuovo deal imminente.',
        `Stato piatto attuale: €${potTotal.toFixed(2)} (SPR ${spr}).`,
      ],
      tableDynamics,
    };
  }

  // Estimate equity vs opponent range using Monte Carlo (cached by exact cards + opp count + aggro)
  const equityCacheKey = `${snapshot.heroCards.map((c) => c.rank + c.suit).join('')}|${snapshot.boardCards.map((c) => c.rank + c.suit).join('')}|${activeOpponents.length}|${estVpip}|${aggressorSeat !== null && aggressorSeat !== heroSeatIdx ? 1 : 0}`;
  let equityPct = equityMemoCache.get(equityCacheKey);
  if (equityPct === undefined) {
    const oppCombos = buildOpponentRangeCombos(
      estVpip,
      aggressorSeat !== null && aggressorSeat !== heroSeatIdx,
      [...snapshot.heroCards, ...snapshot.boardCards],
    );
    // Deterministic seed based on Hero cards + Board + Street + Active Opponents so equity NEVER jitters randomly between scans!
    let seed = 2166136261;
    for (const c of [...snapshot.heroCards, ...snapshot.boardCards]) {
      seed = Math.imul(seed ^ (RANK_VALUE[c.rank] * 7 + c.suit.charCodeAt(0)), 16777619);
    }
    seed = Math.imul(seed ^ (activeOpponents.length * 31 + estVpip), 16777619);
    const iterations = street === 'preflop' ? 400 : 550;
    equityPct = estimateEquityMonteCarlo(
      snapshot.heroCards,
      snapshot.boardCards,
      oppCombos,
      Math.max(1, activeOpponents.length),
      iterations,
      seed >>> 0,
    );
    if (equityMemoCache.size > 400) equityMemoCache.clear();
    equityMemoCache.set(equityCacheKey, equityPct);
  }

  // EV estimate for Call when facing a bet
  const callBB = toCall / bb;
  const potBB = potTotal / bb;
  const evCallBB =
    toCall > 0
      ? Number(((equityPct / 100) * (potBB + callBB) - (1 - equityPct / 100) * callBB).toFixed(2))
      : Number(((equityPct / 100) * potBB).toFixed(2));

  const reasoning: string[] = [];
  let action: RecommendedAction = 'CHECK';
  let sizingAmount = 0;
  let sizingLabel = '-';
  let confidence: 'Alta' | 'Media' | 'Bassa' = 'Media';

  const roundSize = (val: number): number => Math.round(val * 100) / 100;
  const formatEur = (val: number): string => `€${val.toFixed(2)}`;
  const heroStack = hero?.stack ?? 100 * bb;
  const heroStackBB = heroStack / bb;
  const effectiveStackBB = effectiveStack / bb;
  const isShortStack = effectiveStackBB <= 45; // e.g. €0.80 buy-in at €0.01/€0.02 = 40BB

  // ==================== PREFLOP LOGIC ====================
  if (street === 'preflop') {
    const combo = getComboNotation(snapshot.heroCards[0], snapshot.heroCards[1]);
    const isSuited = snapshot.heroCards[0].suit === snapshot.heroCards[1].suit;
    const hiRank = Math.max(RANK_VALUE[snapshot.heroCards[0].rank], RANK_VALUE[snapshot.heroCards[1].rank]);
    const loRank = Math.min(RANK_VALUE[snapshot.heroCards[0].rank], RANK_VALUE[snapshot.heroCards[1].rank]);
    const isPocketPair = hiRank === loRank;
    const isConnected = hiRank - loRank <= 2 || (hiRank === 14 && loRank <= 5);
    const isSuitedConnector = isSuited && (hiRank - loRank <= 2 || (hiRank === 14 && loRank <= 5));
    const isPlayableSuited = isSuited && (hiRank >= 10 || isConnected || (hiRank - loRank <= 3 && loRank >= 4));
    const isSpeculativeHand = isPocketPair || isPlayableSuited || (isConnected && loRank >= 5) || (hiRank >= 11 && loRank >= 8);
    // Only true garbage offsuit with big gap and weak high card (e.g. 92o, 83o, 72o, T3o, J4o)
    const isTrashOffsuit = !isSuited && !isPocketPair && hiRank <= 11 && loRank <= 6 && hiRank - loRank >= 4;
    const hasAceOrKingBlocker = hiRank >= 13;
    const openRange = getOpenRangeSet(heroPos);
    const vsPos = aggressorPosition ?? 'CO';
    const threeBetRange = getThreeBetRangeSet(heroPos, vsPos);
    const callOpenRange = getCallOpenRangeSet(heroPos, vsPos);
    const oppIsLoose = aggTag === 'Calling Station' || aggTag === 'LAG' || aggTag === 'Maniac';
    const limpers = actions.filter((a) => a.street === 'preflop' && a.action === 'call').length;
    const callersAfterOpen = actions.filter(
      (a) => a.street === 'preflop' && a.seatIndex !== heroSeatIdx && a.seatIndex !== aggressorSeat && a.action === 'call',
    ).length;

    // Deterministic per-hand variation factor (0..99) so preflop choices aren't robotic or overly tight,
    // keeping VPIP in a realistic human ~24-32% range instead of folding too often!
    const handVariation = ((snapshot.handNumber * 37) + hiRank * 13 + loRank * 7) % 100;

    if (preflopContext === 'unopened') {
      const naturalHumanOpen =
        !isTrashOffsuit &&
        ((heroPos === 'BTN' || heroPos === 'SB') && (isSuited || isConnected || hiRank >= 11 || (hiRank >= 10 && loRank >= 7))) ||
        (heroPos === 'CO' && (isPocketPair || isPlayableSuited || (hiRank >= 12 && loRank >= 8) || (isConnected && loRank >= 7 && handVariation < 60))) ||
        (heroPos === 'MP' && (isPocketPair || isSuitedConnector || (hiRank === 14 && loRank >= 7) || (hiRank >= 13 && loRank >= 10)));

      if (openRange.has(combo)) {
        // Vary open sizing slightly (2.2x / 2.5x / 2.7x) to look less mechanical
        const baseOpen = heroPos === 'SB' ? 2.8 : isShortStack ? 2.2 : 2.5;
        const variedOpen = isSpeculative && handVariation < 35 ? baseOpen + 0.3 : baseOpen;
        sizingAmount = Math.min(heroStack, roundSize(variedOpen * bb));
        action = 'RAISE';
        sizingLabel = formatEur(sizingAmount);
        confidence = 'Alta';
        reasoning.push(`${combo} rientra nel range di apertura standard da ${heroPos}.`);
        reasoning.push(`Equity stimata ${equityPct}% contro i giocatori rimasti a parlare (stack ~${Math.round(heroStackBB)} BB).`);
      } else if (
        naturalHumanOpen ||
        (isSpeculative &&
          !isTrashOffsuit &&
          (heroPos === 'BTN' ||
            heroPos === 'SB' ||
            (heroPos === 'CO' && (isSpeculativeHand || (hasAceOrKingBlocker && loRank >= 6))) ||
            ((heroPos === 'UTG' || heroPos === 'MP') && (isPocketPair || isSuitedConnector || (hiRank === 14 && isSuited) || (hiRank >= 13 && isSuited && loRank >= 9))))) ||
        // Fast: relentless late-position pressure — steal ANY two from BTN/SB and open
        // very wide from CO (incl. trashy offsuit) to attack blinds like a sharp reg.
        (isFast &&
          ((heroPos === 'BTN' || heroPos === 'SB') ||
            (heroPos === 'CO' && (!isTrashOffsuit || hasAceOrKingBlocker || hiRank >= 10))))
      ) {
        const openBB = heroPos === 'SB' ? 2.8 : handVariation < 40 ? 2.4 : 2.1;
        sizingAmount = Math.min(heroStack, roundSize(openBB * bb));
        action = 'RAISE';
        const stealByFast = isFast && !naturalHumanOpen;
        sizingLabel = `${formatEur(sizingAmount)} (${stealByFast ? 'Steal Fast' : isSpeculative ? 'Steal / Speculativa' : 'Open Naturale'})`;
        confidence = heroPos === 'BTN' || heroPos === 'SB' ? 'Alta' : 'Media';
        reasoning.push(
          stealByFast
            ? `Fast: pressione costante da ${heroPos} con ${combo} (${openBB}x) — rubo le blind ad alta frequenza sfruttando la posizione.`
            : `Apertura naturale da ${heroPos} con ${combo} (${openBB}x) per mantenere un VPIP umano equilibrato ed evitare un gioco troppo chiuso/sospetto.`,
        );
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = action === 'CHECK' ? 'Check (BB)' : 'Fold';
        confidence = 'Alta';
        reasoning.push(`${combo} è troppo debole/scollegata da ${heroPos}: scarta preflop per non bruciare chip.`);
      }
    } else if (preflopContext === 'vs_limp') {
      const canIsoLight =
        !isTrashOffsuit &&
        (inPosition || heroPos === 'SB' || heroPos === 'BB') &&
        (isPocketPair || isPlayableSuited || (hiRank >= 12 && loRank >= 8)) &&
        limpers <= 2 &&
        (isSpeculative || handVariation < 55);
      if (openRange.has(combo) || canIsoLight) {
        const isoBB = (isShortStack ? 2.8 : 3.0) + limpers * 0.8 + (isSpeculative && handVariation < 30 ? 0.4 : 0);
        sizingAmount = Math.min(heroStack, roundSize(isoBB * bb));
        action = 'RAISE';
        sizingLabel = `${formatEur(sizingAmount)} (Iso-Raise)`;
        confidence = openRange.has(combo) ? 'Alta' : 'Media';
        reasoning.push(
          openRange.has(combo)
            ? `Presenza di ${limpers} limper: ${combo} isola per valore a ${formatEur(sizingAmount)}.`
            : `Iso-Raise con ${combo} contro ${limpers} limper per prendere iniziativa e variare il gioco.`,
        );
      } else if (
        (toCall <= bb * 1.1 && (isPlayableSuited || hiRank >= 10 || isConnected || isPocketPair)) ||
        (isSpeculative && !isTrashOffsuit && toCall <= bb * 1.5 && (isSpeculativeHand || isSuited))
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = 'Media';
        reasoning.push(
          `Limp-call economico (${potOddsPct}%) con ${combo}: ottimo rapporto costo/implied odds per vedere il flop senza risultare troppo chiuso.`,
        );
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = action === 'CHECK' ? 'Check' : 'Fold';
        confidence = 'Media';
        reasoning.push(`Mano debole/offsuit (${combo}): meglio foldare invece di regalare anche 1 BB.`);
      }
    } else if (preflopContext === 'vs_open') {
      // Realistic human defense & balanced 3-betting (prevents excessive folding from BB/BTN/CO that looks nit/bot-like)
      const isSqueezeSpot =
        isSpeculative &&
        !isTrashOffsuit &&
        callersAfterOpen >= 1 &&
        (isPocketPair || (isSuited && (loRank >= 5 || hiRank >= 10)) || (hasAceOrKingBlocker && isSuited));
      const isLight3BetBlocker =
        !oppIsLoose &&
        (vsPos === 'CO' || vsPos === 'BTN' || vsPos === 'SB') &&
        ((hiRank === 14 && isSuited && loRank <= 5) ||
          (hiRank === 13 && isSuited && loRank >= 9 && (isSpeculative || handVariation < 45)) ||
          (isSpeculative && isSuitedConnector && loRank >= 6 && handVariation < 65) ||
          (isSpeculative && isPocketPair && hiRank >= 7 && handVariation < 45));

      // Realistic BB & IP Call Defense (defending suited hands, connectors, broadways, pairs vs 2x–3x opens instead of over-folding!)
      const isHumanBbDefense =
        heroPos === 'BB' &&
        toCall <= bb * 2.6 &&
        potOddsPct <= 40 &&
        (isPocketPair ||
          isSuited ||
          (hiRank >= 11 && loRank >= 7) ||
          (isConnected && loRank >= 6));
      const isHumanIpCall =
        (inPosition || heroPos === 'SB') &&
        !isTrashOffsuit &&
        toCall <= bb * 2.8 &&
        potOddsPct <= 39 &&
        (isPocketPair || isPlayableSuited || (hiRank >= 12 && loRank >= 9) || (isConnected && loRank >= 7 && isSuited));

      if (threeBetRange.has(combo) || isSqueezeSpot || isLight3BetBlocker) {
        const ipMult = inPosition ? 2.9 : 3.6;
        const squeezeBonus = callersAfterOpen * maxCurrentBet;
        const targetRaise = Math.min(heroStack + heroBet, roundSize(Math.max(maxCurrentBet * ipMult + squeezeBonus, 7.0 * bb)));
        action = targetRaise >= heroStack * 0.72 + heroBet || (isShortStack && targetRaise >= heroStack * 0.55) ? 'ALL-IN' : 'RAISE';
        sizingAmount = action === 'ALL-IN' ? heroStack + heroBet : targetRaise;
        sizingLabel = action === 'ALL-IN' ? `All-In ${formatEur(sizingAmount)}` : `${formatEur(sizingAmount)} (${isSqueezeSpot ? 'Squeeze' : isLight3BetBlocker && !threeBetRange.has(combo) ? '3-Bet Light' : '3-Bet'})`;
        confidence = threeBetRange.has(combo) ? 'Alta' : 'Media';
        reasoning.push(
          threeBetRange.has(combo)
            ? `${combo} è nel range di 3-bet ${inPosition ? 'in posizione' : 'fuori posizione'} contro open da ${vsPos}.`
            : isSqueezeSpot
              ? `Squeeze con ${combo} contro open + ${callersAfterOpen} caller per prenderti subito il piatto.`
              : `3-Bet Light bilanciata con ${combo} contro open da ${vsPos} per non risultare leggibile.`,
        );
      } else if (
        callOpenRange.has(combo) ||
        equityPct >= potOddsPct + 2 ||
        isHumanBbDefense ||
        isHumanIpCall ||
        (isSuited && toCall <= bb * 2.6 && (hiRank - loRank <= 3 || hiRank >= 10) && potOddsPct <= 40) ||
        (isSpeculative &&
          !isTrashOffsuit &&
          toCall <= bb * (inPosition ? 3.5 : 2.6) &&
          potOddsPct <= 41 &&
          (isPocketPair || isSuitedConnector || isPlayableSuited))
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = 'Media';
        reasoning.push(`${combo} difende bene contro open da ${vsPos} (Equity ${equityPct}% vs Pot Odds ${potOddsPct}%).`);
        reasoning.push(`${inPosition ? 'In posizione massimizzi le implied odds quando chiudi punti nascosti.' : 'Da OOP colpisci flop coordinati o molla senza sprecare.'}`);
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = 'Fold';
        confidence = 'Alta';
        reasoning.push(`Contro apertura da ${vsPos} (${formatEur(maxCurrentBet)}), ${combo} non merita il call: scarta le carte deboli e aspetta spot migliori.`);
      }
    } else {
      // vs_3bet or vs_4bet_plus
      const premiumAllIn = new Set(['AA', 'KK', 'QQ', 'AKs', 'AKo']);
      const proShortStackJam = isSpeculative && isShortStack && new Set(['JJ', 'TT', 'AQs', 'AJs', 'KQs', 'AQo']).has(combo);
      const defendVs3Bet = new Set(['JJ', 'TT', '99', '88', 'AQs', 'AJs', 'KQs', 'QJs', 'JTs', 'AQo']);
      if ((premiumAllIn.has(combo) && (preflopContext === 'vs_3bet' || combo === 'AA' || combo === 'KK')) || (preflopContext === 'vs_3bet' && proShortStackJam)) {
        const fourBetAmt = Math.min(heroStack + heroBet, roundSize(maxCurrentBet * 2.3));
        if (fourBetAmt >= heroStack * 0.5 || effectiveStack <= 45 * bb) {
          action = 'ALL-IN';
          sizingAmount = heroStack + heroBet;
          sizingLabel = `All-In ${formatEur(sizingAmount)}`;
        } else {
          action = 'RAISE';
          sizingAmount = fourBetAmt;
          sizingLabel = `${formatEur(fourBetAmt)} (4-Bet)`;
        }
        confidence = 'Alta';
        reasoning.push(`${combo} con stack effettivo ~${Math.round(effectiveStackBB)} BB ha equity/fold-equity ottima per 4-Bet/All-In.`);
      } else if (
        preflopContext === 'vs_3bet' &&
        (defendVs3Bet.has(combo) ||
          (inPosition && equityPct >= potOddsPct + 5) ||
          (isSpeculative && inPosition && isSuited && isConnected && toCall <= heroStack * 0.22))
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = 'Media';
        reasoning.push(`Equity ${equityPct}% contro range di 3-bet (richiesto ${potOddsPct}%): difesa in call giustificata.`);
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = 'Fold';
        confidence = 'Alta';
        reasoning.push(`Piatto ${potType}: il range avversario è stretto (~${estVpip}%), meglio foldare ${combo} e preservare lo stack.`);
      }
    }
  } else {
    // ==================== POSTFLOP LOGIC ====================
    const hasMadeStrong = handDesc.category >= 2; // Two Pair+
    const isTopPairOrOverpair =
      handDesc.category === 1 &&
      (handDesc.description.startsWith('Top Pair') || handDesc.description.startsWith('Overpair'));
    const isMediumPair = handDesc.category === 1 && handDesc.description.startsWith('Middle Pair');
    const hasStrongDraw = Boolean(draws && (draws.flushDraw || draws.oesd));
    const hasComboDraw = Boolean(draws && draws.flushDraw && (draws.oesd || draws.gutshot));
    const hasWeakDraw = Boolean(draws && (draws.gutshot || draws.overcards === 2 || draws.backdoorFlushDraw));
    const isDryLowOrAceHigh = Boolean(boardTexture && (boardTexture.connectedness === 'dry' || boardTexture.highCard === 'A'));
    const oppCheckedToHero = streetActionCount > 0 && activeOpponents.every((o) => o.lastAction === 'check' || o.bet === 0);

    if (toCall === 0) {
      // Hero can Check or Bet
      if (hasMadeStrong) {
        const betRatio = boardTexture?.connectedness === 'wet' ? 0.66 : 0.5;
        const rawBet = Math.min(heroStack, roundSize(potTotal * betRatio));
        if (spr <= 1.4 || rawBet >= heroStack * 0.7) {
          action = 'ALL-IN';
          sizingAmount = heroStack;
          sizingLabel = `All-In ${formatEur(heroStack)}`;
        } else {
          action = 'BET';
          sizingAmount = Math.max(bb, rawBet);
          sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)})`;
        }
        confidence = 'Alta';
        reasoning.push(`${handDesc.description} con ${equityPct}% di equity stimata: punta per valore e protezione.`);
        if (boardTexture?.connectedness === 'wet') {
          reasoning.push(`Board coordinato (${boardTexture.summary}): sizing sostenuto per far pagare i progetti.`);
        }
      } else if (isTopPairOrOverpair) {
        const betRatio = boardTexture?.connectedness === 'dry' ? 0.33 : 0.55;
        const rawBet = Math.min(heroStack, roundSize(potTotal * betRatio));
        if (spr <= 1.1) {
          action = 'ALL-IN';
          sizingAmount = heroStack;
          sizingLabel = `All-In ${formatEur(heroStack)}`;
        } else {
          action = 'BET';
          sizingAmount = Math.max(bb, rawBet);
          sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)})`;
        }
        confidence = 'Alta';
        reasoning.push(`${handDesc.description} in ${potType} (${equityPct}% equity): value bet lineare.`);
        if (heroHasInitiative) {
          reasoning.push(`Mantieni l'iniziativa (C-Bet) approfittando della fold equity su questo texture.`);
        }
      } else if (
        handDesc.category === 1 &&
        street === 'river' &&
        activeOpponents.length <= 2 &&
        equityPct >= 42 &&
        streetActionCount > 0
      ) {
        const rawBet = Math.min(heroStack, roundSize(potTotal * 0.33));
        action = 'BET';
        sizingAmount = Math.max(bb, rawBet);
        sizingLabel = `33% Pot (${formatEur(sizingAmount)}) Thin Value`;
        confidence = 'Media';
        reasoning.push(`Dopo il check avversario sul river, ${handDesc.description} ha equity sufficiente (${equityPct}%) per una thin value bet piccola.`);
      } else if ((hasStrongDraw || hasComboDraw) && street !== 'river') {
        if (heroHasInitiative || isSpeculative || (inPosition && streetActionCount === 0)) {
          const betRatio = isSpeculative ? (hasComboDraw ? 0.72 : 0.58) : 0.5;
          const rawBet = Math.min(heroStack, Math.max(bb, roundSize(potTotal * betRatio)));
          if (spr <= 1.2 && hasComboDraw) {
            action = 'ALL-IN';
            sizingAmount = heroStack;
            sizingLabel = `All-In ${formatEur(heroStack)} (Combo Draw)`;
          } else {
            action = 'BET';
            sizingAmount = rawBet;
            sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)}) Semi-Bluff`;
          }
          confidence = 'Media';
          reasoning.push(`Progetto forte (${draws?.labels.join(', ')} — ${draws?.outs} outs, ~${draws?.drawEquityApprox}%): semi-bluff aggressivo con fold equity + equity di chiusura.`);
        } else {
          action = 'CHECK';
          sizingLabel = 'Check (Pot Control / Realize Equity)';
          confidence = 'Media';
          reasoning.push(`Progetto forte (${draws?.labels.join(', ')}) senza iniziativa: check per realizzare equity gratuitamente.`);
        }
      } else if (
        isSpeculative &&
        street !== 'river' &&
        activeOpponents.length <= 2 &&
        ((heroHasInitiative && isDryLowOrAceHigh) ||
          (inPosition && oppCheckedToHero && (hasWeakDraw || isMediumPair || street === 'turn')) ||
          (!heroHasInitiative && street === 'turn' && oppCheckedToHero && activeOpponents.length === 1))
      ) {
        // Pro Speculative: C-Bet / Probe Bet / Delayed C-Bet when Villain shows weakness
        const betRatio = street === 'turn' ? 0.5 : 0.33;
        sizingAmount = Math.min(heroStack, Math.max(bb, roundSize(potTotal * betRatio)));
        action = 'BET';
        const tag = !heroHasInitiative && oppCheckedToHero ? 'Probe Bluff' : heroHasInitiative ? 'C-Bet' : 'Stab';
        sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)}) ${tag}`;
        confidence = 'Media';
        reasoning.push(
          !heroHasInitiative && oppCheckedToHero
            ? `Speculativa Pro: l'avversario ha mostrato debolezza facendo check — Probe Bet per prendere il piatto subito (${draws?.labels.join(', ') || handDesc.description}).`
            : `Speculativa Pro: ${tag} su board favorevole (${boardTexture?.summary ?? street}) contro max 2 avversari per fold equity immediata.`,
        );
      } else if (heroHasInitiative && boardTexture?.connectedness === 'dry' && activeOpponents.length === 1 && street === 'flop') {
        sizingAmount = Math.min(heroStack, Math.max(bb, roundSize(potTotal * 0.33)));
        action = 'BET';
        sizingLabel = `33% Pot (${formatEur(sizingAmount)}) C-Bet`;
        confidence = 'Media';
        reasoning.push(`Board asciutto (${boardTexture.summary}) heads-up con iniziativa: C-Bet piccola ad alta frequenza.`);
      } else if (
        isFast &&
        activeOpponents.length === 1 &&
        oppCheckedToHero &&
        (hasWeakDraw || draws?.overcards === 2 || isDryLowOrAceHigh || inPosition)
      ) {
        // Fast: heads-up, Villain checked — attack the give-up. A sharp reg bets any
        // reasonable equity/backdoor to deny equity and print folds, even on the river.
        const betRatio = street === 'river' ? 0.5 : street === 'turn' ? 0.6 : 0.4;
        sizingAmount = Math.min(heroStack, Math.max(bb, roundSize(potTotal * betRatio)));
        action = 'BET';
        sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)}) Fast Barrel`;
        confidence = 'Media';
        reasoning.push(
          `Fast: l'avversario ha ceduto l'iniziativa (check) heads-up — barrel ad alta frequenza su ${boardTexture?.summary ?? street} per fold equity immediata (${equityPct}% equity + outs di backup).`,
        );
      } else {
        action = 'CHECK';
        sizingLabel = 'Check';
        confidence = 'Alta';
        reasoning.push(`${handDesc.description} (Equity ${equityPct}%): check per controllo del piatto o chiusura azione.`);
      }
    } else {
      const edge = equityPct - requiredEquityPct;
      const canRaiseValue =
        (handDesc.category >= 3 || (handDesc.category === 2 && equityPct >= 60) || (isTopPairOrOverpair && equityPct >= 68)) &&
        heroStack > toCall * 1.5;

      // Pro Speculative: Semi-Bluff Check-Raise / Raise vs C-Bet when holding strong draw or combo draw with fold equity
      const canSemiBluffRaise =
        isSpeculative &&
        street === 'flop' &&
        (hasComboDraw || (hasStrongDraw && draws && draws.outs >= 9)) &&
        toCall <= potTotal * 0.75 &&
        heroStack > toCall * 2.2 &&
        aggTag !== 'Calling Station';

      const hasMonsterMade = handDesc.category >= 4 && equityPct >= 45;

      if (canRaiseValue || canSemiBluffRaise) {
        const raiseTo = Math.min(heroStack + heroBet, roundSize(maxCurrentBet * 2.7 + potTotal * 0.25));
        if (raiseTo >= heroStack * 0.65 || spr <= 1.6) {
          action = 'ALL-IN';
          sizingAmount = heroStack + heroBet;
          sizingLabel = canSemiBluffRaise && !canRaiseValue
            ? `All-In ${formatEur(sizingAmount)} (Semi-Bluff)`
            : `All-In ${formatEur(sizingAmount)}`;
        } else {
          action = 'RAISE';
          sizingAmount = raiseTo;
          sizingLabel = canSemiBluffRaise && !canRaiseValue
            ? `Raise a ${formatEur(raiseTo)} (Semi-Bluff)`
            : `Raise a ${formatEur(raiseTo)}`;
        }
        confidence = canRaiseValue ? 'Alta' : 'Media';
        reasoning.push(
          canRaiseValue
            ? `${handDesc.description} domina il range avversario (Equity ${equityPct}% vs ${requiredEquityPct}% richieste): rilancia per valore.`
            : `Speculativa Pro: Semi-Bluff Raise con ${draws?.labels.join(', ')} (${draws?.outs} outs) per massimizzare fold equity + equity al turn/river.`,
        );
      } else if (
        hasMonsterMade ||
        edge >= 1 ||
        (hasStrongDraw && street !== 'river' && (edge >= -10 || equityPct >= 30)) ||
        ((hasMadeStrong || isTopPairOrOverpair) && toCall <= potTotal * 0.75 && equityPct >= 25) ||
        (handDesc.category >= 1 && toCall <= potTotal * 0.38 && equityPct >= 20) ||
        (isMediumPair && street !== 'river' && toCall <= potTotal * 0.55 && equityPct >= 24)
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = edge >= 10 || isTopPairOrOverpair || hasMadeStrong ? 'Alta' : 'Media';
        const evEur = Number((evCallBB * bb).toFixed(2));
        reasoning.push(`Equity (${equityPct}%) vs Pot Odds (${potOddsPct}%): Call profittevole con ${handDesc.description} (EV stimato ${evEur >= 0 ? '+' : ''}€${evEur.toFixed(2)}).`);
        if (draws && draws.outs > 0) {
          reasoning.push(`Progetti attivi: ${draws.labels.join(', ')} (~${draws.outs} outs) con implied odds favorevoli.`);
        }
      } else if (
        hasWeakDraw &&
        street !== 'river' &&
        ((isSpeculative && toCall <= potTotal * 0.5) || (inPosition && toCall <= potTotal * 0.4 && spr >= 4))
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)} (Float / Implied)`;
        confidence = 'Bassa';
        reasoning.push(`Puntata contenuta rispetto al piatto/stack (SPR ${spr}): call per float o implied odds su ${draws?.labels.join(', ') || 'progetto'}.`);
      } else {
        action = 'FOLD';
        sizingLabel = 'Fold';
        confidence = edge <= -8 ? 'Alta' : 'Media';
        const evEur = Number((evCallBB * bb).toFixed(2));
        reasoning.push(`Equity (${equityPct}%) insufficiente rispetto al costo del call (${potOddsPct}% pot odds). EV Call negativo (€${evEur.toFixed(2)}).`);
        if (primaryOppStats && (primaryOppStats.profileTag === 'Nit' || primaryOppStats.profileTag === 'TAG')) {
          reasoning.push(`${primaryOpp?.name ?? 'Villain'} è ${primaryOppStats.profileTag}: la sua puntata rappresenta un range forte.`);
        }
      }
    }
  }

  // Contextual note about table evolution
  if (actions.length > 0) {
    const recentActions = actions.slice(-3).map((a) => `${a.position} ${a.action.toUpperCase()}${a.amount > 0 ? ` ${formatEur(a.amount)}` : ''}`);
    reasoning.push(`Sequenza recente: ${recentActions.join(' → ')}.`);
  }

  const headline = `${action}${sizingLabel && sizingLabel !== action ? ` • ${sizingLabel}` : ''}`;

  return {
    action,
    sizingLabel,
    sizingAmount,
    sizingBB: Number((sizingAmount / bb).toFixed(2)),
    confidence,
    equityPct,
    potOddsPct,
    requiredEquityPct,
    spr,
    evEstimateBB: evCallBB,
    evEstimateEur: Number((evCallBB * bb).toFixed(2)),
    handStrength: handDesc.description,
    boardTexture,
    draws,
    preflopContext: street === 'preflop' ? preflopContext : null,
    potType,
    aggressorPosition,
    heroHasInitiative,
    inPosition,
    headline,
    reasoning,
    tableDynamics,
  };
}
