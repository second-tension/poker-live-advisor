import {
  ActionType,
  HandRecord,
  OperationalAdvice,
  OpponentStats,
  PlayerActionEvent,
  SeatState,
  StrategyMode,
  Street,
  TableSnapshot,
} from '../types/poker';
import { cardKey } from './cards';
import { generateOperationalAdvice } from './decisionEngine';

function deriveProfileTag(stats: OpponentStats): OpponentStats['profileTag'] {
  if (stats.handsObserved < 3) return 'Unknown';
  const vpip = (stats.vpipCount / stats.handsObserved) * 100;
  const pfr = (stats.pfrCount / stats.handsObserved) * 100;
  const af = stats.passiveActions > 0 ? stats.aggressiveActions / stats.passiveActions : stats.aggressiveActions;

  if (vpip < 16) return 'Nit';
  if (vpip <= 26 && pfr >= 14) return 'TAG';
  if (vpip > 26 && vpip <= 40 && pfr >= 20) return 'LAG';
  if (vpip > 35 && af < 1.0) return 'Calling Station';
  if (vpip > 42 && af >= 1.5) return 'Maniac';
  return pfr >= 14 ? 'TAG' : 'Calling Station';
}

export class HandStateMachine {
  private prevSnapshot: TableSnapshot | null = null;
  private currentHandNumber = 0;
  private currentStreet: Street = 'preflop';
  private currentActions: PlayerActionEvent[] = [];
  private currentHandStartedAt = Date.now();
  private opponentStats = new Map<number, OpponentStats>();
  private completedHands: HandRecord[] = [];
  private handVpipRecorded = new Set<number>();
  private handPfrRecorded = new Set<number>();
  private latestAdvice: OperationalAdvice | null = null;
  private heroFoldedCurrentHand = false;
  private handCycleStage: 'waiting_deal' | 'in_hand' | 'folded' = 'waiting_deal';
  private strategyMode: StrategyMode = 'standard';

  public setStrategyMode(mode: StrategyMode): void {
    this.strategyMode = mode;
    if (this.prevSnapshot) {
      this.latestAdvice = generateOperationalAdvice({
        snapshot: this.prevSnapshot,
        street: this.currentStreet,
        actions: this.currentActions,
        opponentStats: this.opponentStats,
        strategyMode: this.strategyMode,
      });
    }
  }

  public getStrategyMode(): StrategyMode {
    return this.strategyMode;
  }

  public resetSession(): void {
    this.prevSnapshot = null;
    this.currentHandNumber = 0;
    this.currentStreet = 'preflop';
    this.currentActions = [];
    this.opponentStats.clear();
    this.completedHands = [];
    this.handVpipRecorded.clear();
    this.handPfrRecorded.clear();
    this.latestAdvice = null;
    this.heroFoldedCurrentHand = false;
    this.handCycleStage = 'waiting_deal';
    this.lastRealDealKey = '';
    this.lastDealerForHand = -1;
    this.heroAbsentFrames = 0;
    this.heroAbsentSince = 0;
  }

  public getState(): {
    handNumber: number;
    street: Street;
    actions: PlayerActionEvent[];
    opponentStats: OpponentStats[];
    completedHands: HandRecord[];
    advice: OperationalAdvice | null;
    snapshot: TableSnapshot | null;
  } {
    return {
      handNumber: this.currentHandNumber,
      street: this.currentStreet,
      actions: [...this.currentActions],
      opponentStats: Array.from(this.opponentStats.values()),
      completedHands: [...this.completedHands],
      advice: this.latestAdvice,
      snapshot: this.prevSnapshot,
    };
  }

  private ensureStats(seat: SeatState): OpponentStats {
    let existing = this.opponentStats.get(seat.seatIndex);
    if (!existing) {
      existing = {
        seatIndex: seat.seatIndex,
        name: seat.name,
        handsObserved: 0,
        vpipCount: 0,
        pfrCount: 0,
        threeBetCount: 0,
        cbetOpportunities: 0,
        cbetCount: 0,
        aggressiveActions: 0,
        passiveActions: 0,
        profileTag: 'Unknown',
      };
      this.opponentStats.set(seat.seatIndex, existing);
    }
    return existing;
  }

  private detectStreet(boardLen: number): Street {
    if (boardLen >= 5) return 'river';
    if (boardLen === 4) return 'turn';
    if (boardLen === 3) return 'flop';
    return 'preflop';
  }

  private lastRealDealKey = '';
  private lastDealerForHand = -1;
  private heroAbsentFrames = 0;
  private heroAbsentSince = 0;

  private isNewHand(prev: TableSnapshot | null, next: TableSnapshot): boolean {
    if (!prev) return true;
    // Note: on screen/video feeds, `next.handNumber` is often just the UI's own counter echoed back (`Math.max(1, handNumber)`),
    // and `next.heroCards` can transiently drop to 0 on a blurred/transition frame (blink!) or misread 1 frame (`6c 6h` -> `6s 6d`)!
    if (next.source === 'simulator' && next.handNumber !== prev.handNumber && next.handNumber > 0) return true;
    if (prev.boardCards.length >= 3 && next.boardCards.length === 0) return true;

    const prevHeroKey = prev.heroCards.map(cardKey).sort().join(',');
    const nextHeroKey = next.heroCards.map(cardKey).sort().join(',');
    const absentElapsedMs = this.heroAbsentSince > 0 ? next.timestamp - this.heroAbsentSince : 0;
    const genuinelyAbsent = this.heroAbsentFrames >= 3 || absentElapsedMs >= 400;

    // If Dealer puck moved AND we are NOT holding the exact same 2 cards (already guarded above in processSnapshot):
    // Require either 2 readable Hero cards OR genuine absence, never a single-frame empty-table flicker!
    if (next.dealerSeat !== prev.dealerSeat && (next.heroCards.length === 2 || genuinelyAbsent)) {
      return true;
    }

    // Only treat Hero cards changing as a new hand when ALL Hero cards are genuinely replaced preflop (0 shared cards)
    // AND NOT just a suit flip on the SAME rank pair (e.g. 6c6h -> 6s6d)!
    if (prevHeroKey && nextHeroKey && prevHeroKey !== nextHeroKey && next.boardCards.length === 0) {
      const prevSet = new Set(prev.heroCards.map(cardKey));
      const sharedCount = next.heroCards.filter((c) => prevSet.has(cardKey(c))).length;
      const prevRanks = prev.heroCards.map((c) => c.rank).sort().join('');
      const nextRanks = next.heroCards.map((c) => c.rank).sort().join('');
      if (sharedCount === 0 && prevRanks !== nextRanks) return true;
    }
    // New hand also begins ONLY if Hero was genuinely absent (>= 3 scans OR >= 400ms, never a 1-frame 80ms blink!)
    // AND now 2 cards are dealt that differ in rank from the previous hand (or dealer moved)!
    if (prev.heroCards.length === 0 && next.heroCards.length === 2 && this.heroFoldedCurrentHand) {
      const nextRanks = next.heroCards.map((c) => c.rank).sort().join('');
      const ranksChanged = !this.lastRealDealKey || nextRanks !== this.lastRealDealKey;
      const dealerMoved = this.lastDealerForHand >= 0 && next.dealerSeat !== this.lastDealerForHand;
      if (genuinelyAbsent && (ranksChanged || dealerMoved)) return true;
    }
    // Or if pot dropped sharply preflop with 2 Hero cards dealt after genuine absence
    if (
      next.boardCards.length === 0 &&
      prev.pot > next.bigBlind * 4 &&
      next.pot > 0 &&
      next.pot <= next.bigBlind * 2 &&
      next.heroCards.length === 2 &&
      prev.heroCards.length < 2 &&
      genuinelyAbsent
    ) {
      return true;
    }

    return false;
  }

  public processSnapshot(snapshot: TableSnapshot): {
    advice: OperationalAdvice;
    actions: PlayerActionEvent[];
    street: Street;
    handNumber: number;
    opponentStats: OpponentStats[];
    completedHands: HandRecord[];
  } {
    let normalizedSnapshot = snapshot;
    if (
      this.prevSnapshot &&
      snapshot.dealerSeat !== this.prevSnapshot.dealerSeat &&
      snapshot.heroCards.length >= 2 &&
      this.prevSnapshot.heroCards.length >= 2 &&
      snapshot.handNumber === this.prevSnapshot.handNumber &&
      !(this.prevSnapshot.boardCards.length >= 3 && snapshot.boardCards.length === 0)
    ) {
      // Dealer puck never moves mid-hand while Hero still holds the exact same 2 hole cards (unless a brand new hand just dealt identical hole cards after a postflop board cleared)!
      const prevHero = this.prevSnapshot.heroCards.map(cardKey).sort().join(',');
      const nextHero = snapshot.heroCards.map(cardKey).sort().join(',');
      if (prevHero === nextHero) {
        normalizedSnapshot = { ...snapshot, dealerSeat: this.prevSnapshot.dealerSeat };
      }
    }
    const newHand = this.isNewHand(this.prevSnapshot, normalizedSnapshot);
    const nextStreet = this.detectStreet(normalizedSnapshot.boardCards.length);
    snapshot = normalizedSnapshot;

    if (snapshot.heroCards.length === 0) {
      if (this.heroAbsentFrames === 0) this.heroAbsentSince = snapshot.timestamp;
      this.heroAbsentFrames += 1;
    } else {
      this.heroAbsentFrames = 0;
      this.heroAbsentSince = 0;
      if (snapshot.heroCards.length === 2) {
        this.lastRealDealKey = snapshot.heroCards.map((c) => c.rank).sort().join('');
        this.lastDealerForHand = snapshot.dealerSeat;
      }
    }

    const absentElapsedMsNow = this.heroAbsentSince > 0 ? snapshot.timestamp - this.heroAbsentSince : 0;
    const foldedElapsed = this.heroAbsentFrames >= 3 || (this.prevSnapshot !== null && this.prevSnapshot.heroCards.length === 2 && snapshot.heroCards.length === 0 && (snapshot.timestamp - this.prevSnapshot.timestamp >= 400 || absentElapsedMsNow >= 400));

    // Detect if Hero just folded (require either >=3 absent frames OR >=400ms since last 2-card frame so 80ms frame blinks never fold Hero!)
    if (
      !newHand &&
      this.prevSnapshot &&
      snapshot.heroCards.length === 0 &&
      foldedElapsed &&
      this.handCycleStage === 'in_hand'
    ) {
      this.heroFoldedCurrentHand = true;
      this.handCycleStage = 'folded';
      const heroSeat = snapshot.seats.find((s) => s.isHero);
      const alreadyLoggedFold = this.currentActions.some((a) => a.seatIndex === (heroSeat?.seatIndex ?? 0) && a.action === 'fold');
      if (heroSeat && !alreadyLoggedFold) {
        this.pushAction(snapshot, heroSeat, 'fold', 0);
      }
    }

    if (newHand) {
      this.heroFoldedCurrentHand = false;
      this.heroAbsentFrames = 0;
      this.heroAbsentSince = 0;
      this.handCycleStage = snapshot.heroCards.length === 2 ? 'in_hand' : 'waiting_deal';
      // Archive previous hand if it had actions or cards
      if (this.prevSnapshot && (this.currentActions.length > 0 || this.prevSnapshot.heroCards.length === 2)) {
        this.completedHands.unshift({
          handNumber: this.currentHandNumber || this.completedHands.length + 1,
          startedAt: this.currentHandStartedAt,
          streetReached: this.currentStreet,
          heroCards: this.prevSnapshot.heroCards,
          boardCards: this.prevSnapshot.boardCards,
          potFinal: this.prevSnapshot.pot,
          actions: [...this.currentActions],
          finalAdvice: this.latestAdvice ?? undefined,
        });
        if (this.completedHands.length > 30) {
          this.completedHands.length = 30;
        }
      }

      // Only advance handNumber if this hand actually involves cards OR dealer moved after an active/folded hand (never count idle empty-table flickers!)
      const wasActiveOrHasCards =
        snapshot.heroCards.length > 0 ||
        (this.prevSnapshot !== null && (this.prevSnapshot.heroCards.length > 0 || this.currentActions.length > 0));
      if (!this.prevSnapshot || wasActiveOrHasCards || snapshot.dealerSeat !== this.prevSnapshot.dealerSeat) {
        this.currentHandNumber =
          snapshot.handNumber > this.currentHandNumber
            ? snapshot.handNumber
            : this.currentHandNumber + 1;
      }
      this.currentStreet = nextStreet;
      this.currentActions = [];
      this.currentHandStartedAt = snapshot.timestamp;
      this.handVpipRecorded.clear();
      this.handPfrRecorded.clear();

      for (const seat of snapshot.seats) {
        const st = this.ensureStats(seat);
        st.handsObserved += 1;
        st.profileTag = deriveProfileTag(st);
      }

      // Record initial blind posts or pre-existing bets on snapshot 1 of a hand
      for (const seat of snapshot.seats) {
        if (seat.bet > 0) {
          const isPost = seat.position === 'SB' || seat.position === 'BB';
          const act: ActionType = isPost && seat.bet <= snapshot.bigBlind * 1.05 ? 'post' : 'bet';
          this.pushAction(snapshot, seat, act, seat.bet);
        }
      }
    } else if (this.prevSnapshot) {
      if (snapshot.heroCards.length === 2 && this.handCycleStage === 'waiting_deal') {
        this.handCycleStage = 'in_hand';
      }
      const streetChanged = nextStreet !== this.currentStreet;
      const bb = Math.max(0.01, snapshot.bigBlind);
      const prevMaxBet = Math.max(...this.prevSnapshot.seats.map((s) => s.bet), 0);

      if (streetChanged) {
        // First close out any final calls/folds from the previous street before advancing street
        for (const seat of snapshot.seats) {
          const prevSeat = this.prevSnapshot.seats.find((s) => s.seatIndex === seat.seatIndex);
          if (!prevSeat) continue;

          if (prevSeat.inHand && !seat.inHand) {
            this.pushAction(snapshot, seat, 'fold', 0);
            continue;
          }

          const totalCommitted = Math.max(0, prevSeat.stack - seat.stack);
          const prevStreetExtra = totalCommitted - seat.bet;
          if (prevStreetExtra > 0.001) {
            const act: ActionType = seat.stack <= 0.001 && seat.bet === 0 ? 'allin' : 'call';
            this.pushAction(snapshot, seat, act, prevSeat.bet + prevStreetExtra);
          }
        }

        this.currentStreet = nextStreet;

        // Now record any immediate bets placed on the new street
        for (const seat of snapshot.seats) {
          if (seat.bet > 0.001) {
            const act: ActionType = seat.stack <= 0.001 ? 'allin' : 'bet';
            this.pushAction(snapshot, seat, act, seat.bet);
          }
        }
      } else {
        for (const seat of snapshot.seats) {
          const prevSeat = this.prevSnapshot.seats.find((s) => s.seatIndex === seat.seatIndex);
          if (!prevSeat) continue;

          if (prevSeat.inHand && !seat.inHand) {
            this.pushAction(snapshot, seat, 'fold', 0);
            continue;
          }

          const betDelta = seat.bet - prevSeat.bet;
          if (seat.lastAction === 'allin' && prevSeat.lastAction !== 'allin') {
            this.pushAction(snapshot, seat, 'allin', Math.max(seat.bet, prevSeat.stack));
          } else if (betDelta > 0.001) {
            // Avoid recording duplicate aggressive actions if a seat already has an identical or higher bet/raise logged on this street
            const alreadyLoggedSameOrHigher = this.currentActions.some(
              (a) =>
                a.street === nextStreet &&
                a.seatIndex === seat.seatIndex &&
                (a.action === 'bet' || a.action === 'raise' || a.action === 'call' || a.action === 'allin') &&
                Math.abs(a.amount - seat.bet) <= 0.005,
            );
            if (!alreadyLoggedSameOrHigher) {
              let action: ActionType = 'call';
              if (seat.stack <= 0.001 || seat.lastAction === 'allin') {
                action = 'allin';
              } else if (seat.lastAction === 'raise' || seat.lastAction === 'bet' || seat.lastAction === 'call') {
                action = seat.lastAction;
              } else if (seat.bet > prevMaxBet + 0.001) {
                const anyPriorRaiseThisStreet = this.currentActions.some(
                  (a) =>
                    a.street === nextStreet &&
                    (a.action === 'bet' || a.action === 'raise' || a.action === 'allin'),
                );
                action = anyPriorRaiseThisStreet ? 'raise' : nextStreet === 'preflop' ? 'raise' : 'bet';
              } else if (Math.abs(seat.bet - prevMaxBet) <= bb * 0.05) {
                action = 'call';
              }
              this.pushAction(snapshot, seat, action, seat.bet);
            }
          } else if (
            seat.lastAction &&
            seat.lastAction !== prevSeat.lastAction &&
            (seat.lastAction === 'check' || seat.lastAction === 'call' || seat.lastAction === 'bet' || seat.lastAction === 'raise')
          ) {
            const inferredAmt =
              seat.bet > 0
                ? seat.bet
                : seat.lastAction === 'bet' || seat.lastAction === 'raise'
                  ? Math.max(bb, prevMaxBet * 2 || snapshot.pot * 0.5)
                  : 0;
            this.pushAction(snapshot, seat, seat.lastAction, inferredAmt);
          } else if (!prevSeat.hasActedThisStreet && seat.hasActedThisStreet && seat.inHand) {
            this.pushAction(snapshot, seat, 'check', 0);
          }
        }
      }
    }

    this.prevSnapshot = snapshot;
    this.latestAdvice = generateOperationalAdvice({
      snapshot,
      street: this.currentStreet,
      actions: this.currentActions,
      opponentStats: this.opponentStats,
      strategyMode: this.strategyMode,
    });

    return {
      advice: this.latestAdvice,
      actions: [...this.currentActions],
      street: this.currentStreet,
      handNumber: this.currentHandNumber,
      opponentStats: Array.from(this.opponentStats.values()),
      completedHands: [...this.completedHands],
    };
  }

  private pushAction(
    snapshot: TableSnapshot,
    seat: SeatState,
    action: ActionType,
    amount: number,
  ): void {
    const bb = Math.max(0.01, snapshot.bigBlind);
    const event: PlayerActionEvent = {
      id: `${this.currentHandNumber}-${this.currentActions.length}-${seat.seatIndex}-${Date.now()}`,
      timestamp: snapshot.timestamp,
      street: this.currentStreet,
      seatIndex: seat.seatIndex,
      playerName: seat.name,
      position: seat.position,
      action,
      amount: Math.round(amount * 100) / 100,
      amountBB: Math.round((amount / bb) * 10) / 10,
      potAfter: snapshot.pot,
    };
    this.currentActions.push(event);

    const st = this.ensureStats(seat);
    if (action !== 'post' && action !== 'fold') {
      if (this.currentStreet === 'preflop') {
        if (!this.handVpipRecorded.has(seat.seatIndex) && (action === 'call' || action === 'bet' || action === 'raise' || action === 'allin')) {
          st.vpipCount += 1;
          this.handVpipRecorded.add(seat.seatIndex);
        }
        if (!this.handPfrRecorded.has(seat.seatIndex) && (action === 'bet' || action === 'raise' || action === 'allin')) {
          st.pfrCount += 1;
          this.handPfrRecorded.add(seat.seatIndex);
        }
      }
      if (action === 'bet' || action === 'raise' || action === 'allin') {
        st.aggressiveActions += 1;
      } else if (action === 'call') {
        st.passiveActions += 1;
      }
      st.profileTag = deriveProfileTag(st);
    }
  }
}
