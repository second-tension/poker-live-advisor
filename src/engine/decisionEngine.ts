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
  const isSpeculative = strategyMode === 'speculative';
  const bb = Math.max(0.01, snapshot.bigBlind);
  const hero = getHeroSeat(snapshot.seats);
  const heroPos: Position6Max = hero?.position ?? 'BTN';
  const heroSeatIdx = hero?.seatIndex ?? 0;

  const activeOpponents = snapshot.seats.filter((s) => !s.isHero && s.inHand);
  const maxCurrentBet = Math.max(...snapshot.seats.map((s) => s.bet), 0);
  const heroBet = hero?.bet ?? 0;
  // When PokerStars' bottom action bar is actively visible on Hero's turn, prefer its exact Check (0) or Call €X.XX amount!
  const actionBarToCall =
    snapshot.actionBar?.hasTurn
      ? snapshot.actionBar.canCheck
        ? 0
        : snapshot.actionBar.callAmount
      : null;
  // If an opponent flashed BET / RAISE / ALLIN on the current street, even before their exact bet chip amount is OCR'd,
  // treat `toCall` as at least 1 BB (or pot * 0.5 fallback if `maxCurrentBet === 0`) so Hero is NEVER wrongly told "CHECK (Free)" when facing a bet/raise!
  const activeBettingOpp = activeOpponents.find(
    (o) =>
      o.lastAction === 'bet' ||
      o.lastAction === 'raise' ||
      o.lastAction === 'allin',
  );
  const inferredOpponentBet =
    actionBarToCall === null && maxCurrentBet <= heroBet && activeBettingOpp
      ? activeBettingOpp.lastAction === 'allin'
        ? Math.max(bb, activeBettingOpp.stack || snapshot.pot)
        : Math.max(bb, Number((snapshot.pot * 0.5).toFixed(2)))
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

  // Estimate equity vs opponent range using Monte Carlo
  const oppCombos = buildOpponentRangeCombos(
    estVpip,
    aggressorSeat !== null && aggressorSeat !== heroSeatIdx,
    [...snapshot.heroCards, ...snapshot.boardCards],
  );
  const iterations = street === 'preflop' ? 350 : 500;
  const equityPct = estimateEquityMonteCarlo(
    snapshot.heroCards,
    snapshot.boardCards,
    oppCombos,
    Math.max(1, activeOpponents.length),
    iterations,
  );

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

  // ==================== PREFLOP LOGIC ====================
  if (street === 'preflop') {
    const combo = getComboNotation(snapshot.heroCards[0], snapshot.heroCards[1]);
    const isSuited = snapshot.heroCards[0].suit === snapshot.heroCards[1].suit;
    const hiRank = Math.max(RANK_VALUE[snapshot.heroCards[0].rank], RANK_VALUE[snapshot.heroCards[1].rank]);
    const loRank = Math.min(RANK_VALUE[snapshot.heroCards[0].rank], RANK_VALUE[snapshot.heroCards[1].rank]);
    const isConnected = hiRank - loRank <= 2 || (hiRank === 14 && loRank <= 5);
    const isSpeculativeHand = isSuited || isConnected || (hiRank === loRank);
    const openRange = getOpenRangeSet(heroPos);
    const vsPos = aggressorPosition ?? 'CO';
    const threeBetRange = getThreeBetRangeSet(heroPos, vsPos);
    const callOpenRange = getCallOpenRangeSet(heroPos, vsPos);

    if (preflopContext === 'unopened') {
      if (openRange.has(combo)) {
        const openBB = heroPos === 'SB' ? 3.0 : 2.5;
        sizingAmount = Math.min(heroStack, roundSize(openBB * bb));
        action = 'RAISE';
        sizingLabel = formatEur(sizingAmount);
        confidence = 'Alta';
        reasoning.push(`${combo} rientra nel range di apertura standard da ${heroPos}.`);
        reasoning.push(`Equity stimata ${equityPct}% contro i giocatori rimasti a parlare.`);
      } else if (isSpeculative && isSpeculativeHand && (heroPos === 'CO' || heroPos === 'BTN' || heroPos === 'SB' || isSuited)) {
        const openBB = heroPos === 'SB' ? 3.0 : 2.2;
        sizingAmount = Math.min(heroStack, roundSize(openBB * bb));
        action = 'RAISE';
        sizingLabel = `${formatEur(sizingAmount)} (Speculativa)`;
        confidence = 'Media';
        reasoning.push(`Modalità Speculativa: apertura leggera con ${combo} da ${heroPos} per rubare i bui o giocare flop connessi.`);
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = action === 'CHECK' ? 'Check (BB)' : 'Fold';
        confidence = 'Alta';
        reasoning.push(`${combo} è fuori range di apertura da ${heroPos} in tavolo 6-max.`);
      }
    } else if (preflopContext === 'vs_limp') {
      const limpers = actions.filter((a) => a.street === 'preflop' && a.action === 'call').length;
      if (openRange.has(combo)) {
        const isoBB = 3 + limpers;
        sizingAmount = Math.min(heroStack, roundSize(isoBB * bb));
        action = 'RAISE';
        sizingLabel = `${formatEur(sizingAmount)} (Iso-Raise)`;
        confidence = 'Alta';
        reasoning.push(`Presenza di ${limpers} limper: ${combo} ha valore per isolare preflop a ${formatEur(sizingAmount)}.`);
      } else if (
        (toCall <= bb * 1.1 && (isSuited || hiRank >= 10 || isConnected)) ||
        (isSpeculative && toCall <= bb * 1.6)
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = 'Media';
        reasoning.push(
          isSpeculative
            ? `Modalità Speculativa: vedi il flop a basso costo (${potOddsPct}%) con ${combo} per implied odds.`
            : `Ottime pot odds (${potOddsPct}%) per vedere il flop a basso costo con ${combo}.`,
        );
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = action === 'CHECK' ? 'Check' : 'Fold';
        confidence = 'Media';
      }
    } else if (preflopContext === 'vs_open') {
      if (threeBetRange.has(combo)) {
        const ipMult = inPosition ? 3.0 : 3.8;
        const targetRaise = Math.min(heroStack + heroBet, roundSize(Math.max(maxCurrentBet * ipMult, 7.5 * bb)));
        action = targetRaise >= heroStack + heroBet ? 'ALL-IN' : 'RAISE';
        sizingAmount = targetRaise;
        sizingLabel = `${formatEur(targetRaise)} (3-Bet)`;
        confidence = 'Alta';
        reasoning.push(`${combo} è nel range di 3-bet ${inPosition ? 'in posizione' : 'fuori posizione'} contro open da ${vsPos}.`);
        if (aggTag === 'LAG' || aggTag === 'Maniac') {
          reasoning.push(`${primaryOpp?.name ?? 'Villain'} ha profilo aggressivo (${aggTag}): 3-bet per valore/isolamento altamente profittevole.`);
        }
      } else if (
        callOpenRange.has(combo) ||
        equityPct >= potOddsPct + 6 ||
        (isSuited && toCall <= bb * 2.5 && (hiRank - loRank <= 3 || hiRank >= 11) && potOddsPct <= 38) ||
        (isSpeculative && isSpeculativeHand && toCall <= bb * 3.5 && potOddsPct <= 42)
      ) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = 'Media';
        reasoning.push(`${combo} difende bene contro open da ${vsPos} (Equity ${equityPct}% vs Pot Odds ${potOddsPct}%).`);
        reasoning.push(`${inPosition ? 'Il vantaggio di posizione postflop aumenta la realizzabilità della mano.' : 'Da OOP mantieni attenzione alla giocabilità postflop.'}`);
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = 'Fold';
        confidence = 'Alta';
        reasoning.push(`Contro apertura da ${vsPos} (${formatEur(maxCurrentBet)}), ${combo} non ha sufficiente equity/giocabilità (${equityPct}%).`);
      }
    } else {
      // vs_3bet or vs_4bet_plus
      const premiumAllIn = new Set(['AA', 'KK', 'QQ', 'AKs', 'AKo']);
      const defendVs3Bet = new Set(['JJ', 'TT', '99', 'AQs', 'AJs', 'KQs', 'AQo']);
      if (premiumAllIn.has(combo) && (preflopContext === 'vs_3bet' || combo === 'AA' || combo === 'KK')) {
        const fourBetAmt = Math.min(heroStack + heroBet, roundSize(maxCurrentBet * 2.4));
        if (fourBetAmt >= heroStack * 0.55 || effectiveStack <= 40 * bb) {
          action = 'ALL-IN';
          sizingAmount = heroStack + heroBet;
          sizingLabel = `All-In ${formatEur(sizingAmount)}`;
        } else {
          action = 'RAISE';
          sizingAmount = fourBetAmt;
          sizingLabel = `${formatEur(fourBetAmt)} (4-Bet)`;
        }
        confidence = 'Alta';
        reasoning.push(`${combo} appartiene al top range contro ${preflopContext === 'vs_3bet' ? '3-Bet' : '4-Bet+'}: gioca per valore massimo.`);
      } else if (preflopContext === 'vs_3bet' && (defendVs3Bet.has(combo) || (inPosition && equityPct >= potOddsPct + 6))) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)}`;
        confidence = 'Media';
        reasoning.push(`Equity ${equityPct}% contro range di 3-bet (richiesto ${potOddsPct}%): difesa in call giustificata.`);
      } else {
        action = toCall === 0 ? 'CHECK' : 'FOLD';
        sizingLabel = 'Fold';
        confidence = 'Alta';
        reasoning.push(`Piatto ${potType}: il range avversario è molto polarizzato/stretto (~${estVpip}%), meglio foldare ${combo}.`);
      }
    }
  } else {
    // ==================== POSTFLOP LOGIC ====================
    const hasMadeStrong = handDesc.category >= 2; // Two Pair+
    const isTopPairOrOverpair =
      handDesc.category === 1 &&
      (handDesc.description.startsWith('Top Pair') || handDesc.description.startsWith('Overpair'));
    const hasStrongDraw = Boolean(draws && (draws.flushDraw || draws.oesd));
    const hasWeakDraw = Boolean(draws && (draws.gutshot || draws.overcards === 2));

    if (toCall === 0) {
      // Hero can Check or Bet
      if (hasMadeStrong) {
        const betRatio = boardTexture?.connectedness === 'wet' ? 0.66 : 0.5;
        const rawBet = Math.min(heroStack, roundSize(potTotal * betRatio));
        if (spr <= 1.2) {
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
        const betRatio = boardTexture?.connectedness === 'dry' ? 0.33 : 0.5;
        const rawBet = Math.min(heroStack, roundSize(potTotal * betRatio));
        action = 'BET';
        sizingAmount = Math.max(bb, rawBet);
        sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)})`;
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
        // Opponent checked to Hero on the River with a bluff-catcher / medium pair -> thin value bet when checked to!
        const rawBet = Math.min(heroStack, roundSize(potTotal * 0.33));
        action = 'BET';
        sizingAmount = Math.max(bb, rawBet);
        sizingLabel = `33% Pot (${formatEur(sizingAmount)}) Thin Value`;
        confidence = 'Media';
        reasoning.push(`Dopo il check avversario sul river, ${handDesc.description} ha equity sufficiente (${equityPct}%) per una thin value bet piccola.`);
      } else if (hasStrongDraw && street !== 'river') {
        if (heroHasInitiative || isSpeculative || (inPosition && streetActionCount === 0)) {
          const betRatio = isSpeculative ? 0.6 : 0.5;
          sizingAmount = Math.min(heroStack, Math.max(bb, roundSize(potTotal * betRatio)));
          action = 'BET';
          sizingLabel = `${Math.round(betRatio * 100)}% Pot (${formatEur(sizingAmount)}) Semi-Bluff`;
          confidence = 'Media';
          reasoning.push(`Progetto forte (${draws?.labels.join(', ')} — ${draws?.outs} outs, ~${draws?.drawEquityApprox}%): ottimo semi-bluff con fold equity.`);
        } else {
          action = 'CHECK';
          sizingLabel = 'Check (Pot Control / Realize Equity)';
          confidence = 'Media';
          reasoning.push(`Progetto forte (${draws?.labels.join(', ')}) senza iniziativa: check per realizzare equity gratuitamente.`);
        }
      } else if (
        (heroHasInitiative || (isSpeculative && inPosition)) &&
        (boardTexture?.connectedness === 'dry' || isSpeculative) &&
        activeOpponents.length <= (isSpeculative ? 2 : 1) &&
        street === 'flop'
      ) {
        sizingAmount = Math.min(heroStack, Math.max(bb, roundSize(potTotal * 0.33)));
        action = 'BET';
        sizingLabel = `33% Pot (${formatEur(sizingAmount)}) ${heroHasInitiative ? 'C-Bet' : 'Stab'}`;
        confidence = 'Media';
        reasoning.push(`Board favorevole (${boardTexture?.summary ?? 'flop'}) con pochi avversari: puntata piccola per fold equity.`);
      } else {
        action = 'CHECK';
        sizingLabel = 'Check';
        confidence = 'Alta';
        reasoning.push(`${handDesc.description} (Equity ${equityPct}%): check per controllo del piatto o chiusura azione.`);
      }
    } else {
      // If Hero has Top Pair+ or Two Pair+ (e.g. QQ / Pair of Qs) and faces a bet:
      // Note: Two Pair+ (category >= 2) or Overpair/Top Pair facing <= 50% pot bet shouldn't fold unless board is absurdly scary;
      // and on category >= 2 (Two Pair, Set, etc.) raise if strong!
      const edge = equityPct - requiredEquityPct;
      const canRaiseValue =
        (handDesc.category >= 3 || (handDesc.category === 2 && equityPct >= 60) || (isTopPairOrOverpair && equityPct >= 68)) &&
        heroStack > toCall * 2;

      // Made Straight / Flush / Full House+ (category >= 4) should NEVER fold unless pot odds are impossibly high vs a strictly stronger nutted board (4-to-a-flush without flush, etc.)
      const hasMonsterMade = handDesc.category >= 4 && equityPct >= 45;

      if (canRaiseValue) {
        const raiseTo = Math.min(heroStack + heroBet, roundSize(maxCurrentBet * 2.8 + potTotal * 0.25));
        if (raiseTo >= heroStack * 0.75 || spr <= 1.5) {
          action = 'ALL-IN';
          sizingAmount = heroStack + heroBet;
          sizingLabel = `All-In ${formatEur(sizingAmount)}`;
        } else {
          action = 'RAISE';
          sizingAmount = raiseTo;
          sizingLabel = `Raise a ${formatEur(raiseTo)}`;
        }
        confidence = 'Alta';
        reasoning.push(`${handDesc.description} domina il range avversario (Equity ${equityPct}% vs ${requiredEquityPct}% richieste): rilancia per valore.`);
      } else if (
        hasMonsterMade ||
        edge >= 4 ||
        (hasStrongDraw && street !== 'river' && (edge >= -8 || equityPct >= 34)) ||
        ((hasMadeStrong || isTopPairOrOverpair) && toCall <= potTotal * 0.65 && equityPct >= 28) ||
        (handDesc.category >= 1 && toCall <= bb * 1.5 && equityPct >= 22)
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
      } else if (hasWeakDraw && street !== 'river' && (isSpeculative || (inPosition && toCall <= potTotal * 0.4 && spr >= 4))) {
        action = 'CALL';
        sizingAmount = toCall;
        sizingLabel = `Call ${formatEur(toCall)} (Implied)`;
        confidence = 'Bassa';
        reasoning.push(`Puntata contenuta rispetto allo stack effettivo (SPR ${spr}): call per implied odds su progetto.`);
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
