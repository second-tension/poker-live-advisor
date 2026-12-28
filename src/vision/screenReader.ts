import { Card, HeroActionBarState, Position6Max, RoiBox, SeatState, TableSnapshot } from '../types/poker';
import { recoverDroppedDecimal } from './fastTemplateMatcher';
import {
  CardReadDebug,
  computeRegionDiff,
  getActionBarZone,
  hasCardFace,
  readCardRoiWithDebug,
  readNumericRoi,
  readPokerStarsActionBar,
  readSeatActionBadge,
} from './localReader';

const POSITIONS_6MAX: Position6Max[] = ['BTN', 'SB', 'BB', 'UTG', 'MP', 'CO'];

export interface ScreenReadResult {
  snapshot: TableSnapshot;
  changedRegions: string[];
  latencyMs: number;
  cardDebugs: CardReadDebug[];
}

export class ScreenTableReader {
  private prevImageData: ImageData | null = null;
  private cachedHeroCards: (Card | null)[] = [null, null];
  private cachedBoardCards: (Card | null)[] = [null, null, null, null, null];
  private cachedPot: number | null = null;
  private cachedStacks: (number | null)[] = [null, null, null, null, null, null];
  private cachedBets: number[] = [0, 0, 0, 0, 0, 0];
  private cachedInHand: boolean[] = [true, true, true, true, true, true];
  private cachedActions: Array<'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | undefined> = [
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  private cachedCardDebugs = new Map<string, CardReadDebug>();
  private lastDealerSeat: number | null = null;
  private betNullStreak: number[] = [0, 0, 0, 0, 0, 0];
  // Per-slot consensus buffer: a card entering an empty slot (or replacing a
  // different committed card) must either arrive with high confidence OR be
  // confirmed by two consecutive agreeing frames before it is committed.
  // This kills "wrong card on the first read" without adding perceptible delay
  // (~1 extra poll ≈ 45 ms).
  private heroPending: Array<{ sig: string; count: number } | null> = [null, null];
  private boardPending: Array<{ sig: string; count: number } | null> = [
    null,
    null,
    null,
    null,
    null,
  ];
  // Pot anti-spike: a sudden large jump (e.g. a dropped decimal turning €0.10 into
  // €10) must be confirmed on a second frame before it replaces a stable pot.
  private potPending: { value: number; count: number } | null = null;
  private cachedActionBar: HeroActionBarState = {
    hasTurn: false,
    isBlack: true,
    canFold: false,
    canCheck: false,
    callAmount: null,
    betAction: null,
    betAmount: null,
    labels: [],
  };

  public resetCache(): void {
    this.prevImageData = null;
    this.cachedHeroCards = [null, null];
    this.cachedBoardCards = [null, null, null, null, null];
    this.cachedPot = null;
    this.cachedStacks = [null, null, null, null, null, null];
    this.cachedBets = [0, 0, 0, 0, 0, 0];
    this.cachedInHand = [true, true, true, true, true, true];
    this.cachedActions = [undefined, undefined, undefined, undefined, undefined, undefined];
    this.cachedCardDebugs.clear();
    this.lastDealerSeat = null;
    this.betNullStreak = [0, 0, 0, 0, 0, 0];
    this.heroPending = [null, null];
    this.boardPending = [null, null, null, null, null];
    this.potPending = null;
    this.cachedActionBar = {
      hasTurn: false,
      isBlack: true,
      canFold: false,
      canCheck: false,
      callAmount: null,
      betAction: null,
      betAmount: null,
      labels: [],
    };
  }

  /**
   * Decides whether a freshly-read card should be committed to a slot.
   *
   * Commit immediately when:
   *  - the slot is empty and the read is high-confidence (first-read trust), OR
   *  - the read repeats the already-committed card (idempotent refresh), OR
   *  - a forced full scan / calibration pass is running.
   *
   * Otherwise (low-confidence first read, OR a candidate that disagrees with the
   * committed card) require the SAME card on two consecutive frames before
   * committing. Returns the card to store, or the previous value to keep.
   */
  private commitCardWithConsensus(
    prev: Card | null,
    next: Card,
    confidence: number,
    pending: { sig: string; count: number } | null,
    highConfThreshold: number,
    force: boolean,
  ): { card: Card | null; pending: { sig: string; count: number } | null } {
    const sig = `${next.rank}${next.suit}`;
    const prevSig = prev ? `${prev.rank}${prev.suit}` : null;

    if (force || sig === prevSig) {
      return { card: next, pending: null };
    }

    // High-confidence first read into an empty slot: trust it immediately.
    if (prev === null && confidence >= highConfThreshold) {
      return { card: next, pending: null };
    }

    // Accumulate consecutive agreement for this candidate.
    const nextCount = pending && pending.sig === sig ? pending.count + 1 : 1;
    if (nextCount >= 2) {
      return { card: next, pending: null };
    }
    // Not yet confirmed: keep the already-committed card (or stay empty) and
    // remember the candidate so the next agreeing frame commits it.
    return { card: prev, pending: { sig, count: nextCount } };
  }

  public async scanFrame(
    canvas: HTMLCanvasElement,
    rois: RoiBox[],
    options: {
      smallBlind: number;
      bigBlind: number;
      handNumber: number;
      dealerSeat: number;
      fourColorDeck: boolean;
      activeSeats?: boolean[];
      forceFullScan?: boolean;
      diffThreshold?: number;
      tableBounds?: { feltX: number; feltY: number; feltW: number; feltH: number; confidence: number };
    },
  ): Promise<ScreenReadResult | null> {
    const start = performance.now();
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || canvas.width === 0 || canvas.height === 0) return null;

    const currImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

    // Priority 0 (Hero-only Gate — runs BEFORE scanning 15+ ROIs/action-badges/action-bar!):
    // When Hero has NO visible hole cards (`!hasCardFace` on hero_1 and hero_2) and we are in live mode (`!options.forceFullScan`),
    // DO NOT waste CPU computing diffs on board/pot/stacks/bets/badges or running any table OCR!
    const h0RoiGate = rois.find((r) => r.id === 'hero_1');
    const h1RoiGate = rois.find((r) => r.id === 'hero_2');
    const heroCardPresent =
      (h0RoiGate ? hasCardFace(canvas, h0RoiGate) : false) ||
      (h1RoiGate ? hasCardFace(canvas, h1RoiGate) : false);
    if (!heroCardPresent && !options.forceFullScan) {
      const hadAnything =
        this.cachedHeroCards[0] !== null ||
        this.cachedHeroCards[1] !== null ||
        this.cachedBoardCards.some((c) => c !== null) ||
        this.cachedPot !== null ||
        this.cachedActionBar.hasTurn;
      this.prevImageData = currImageData;
      this.cachedHeroCards = [null, null];
      this.cachedBoardCards = [null, null, null, null, null];
      this.cachedPot = null;
      this.cachedBets = [0, 0, 0, 0, 0, 0];
      this.betNullStreak = [0, 0, 0, 0, 0, 0];
      this.cachedActions = [undefined, undefined, undefined, undefined, undefined, undefined];
      this.cachedActionBar = {
        hasTurn: false,
        isBlack: true,
        canFold: false,
        canCheck: false,
        callAmount: null,
        betAction: null,
        betAmount: null,
        labels: [],
      };
      this.cachedCardDebugs.clear();
      this.lastDealerSeat = options.dealerSeat;

      if (hadAnything) {
        const defaultStack = Number((options.bigBlind * 100).toFixed(2));
        const emptySeats: SeatState[] = [];
        for (let i = 0; i < 6; i++) {
          const offset = (i - options.dealerSeat + 6) % 6;
          emptySeats.push({
            seatIndex: i,
            name: i === 0 ? 'Hero' : `Seat ${i + 1}`,
            stack: this.cachedStacks[i] ?? defaultStack,
            bet: 0,
            inHand: i === 0 ? false : this.cachedInHand[i],
            isHero: i === 0,
            isDealer: i === options.dealerSeat,
            isActiveTurn: false,
            hasActedThisStreet: false,
            position: POSITIONS_6MAX[offset],
          });
        }
        return {
          snapshot: {
            timestamp: Date.now(),
            handNumber: options.handNumber,
            smallBlind: options.smallBlind,
            bigBlind: options.bigBlind,
            pot: Number((options.smallBlind + options.bigBlind).toFixed(2)),
            heroCards: [],
            boardCards: [],
            dealerSeat: options.dealerSeat,
            seats: emptySeats,
            actionBar: this.cachedActionBar,
            source: 'screen',
          },
          cardDebugs: [],
          changedRegions: [],
          latencyMs: Math.round(performance.now() - start),
        };
      }
      return null;
    }

    const threshold = options.diffThreshold ?? 0.022;
    const changedRois: RoiBox[] = [];
    const roiDiffs = new Map<string, number>();

    // Sensitive 0.6% threshold for unread hero_card & seat_bet; 4.5% threshold for ALREADY-read hero_card so video compression jitter never triggers unnecessary re-OCR!
    for (const roi of rois) {
      const heroAlreadyRead =
        roi.category === 'hero_card' &&
        roi.cardIndex !== undefined &&
        this.cachedHeroCards[roi.cardIndex] !== null;
      const roiThreshold =
        roi.category === 'hero_card'
          ? heroAlreadyRead
            ? 0.045
            : 0.006
          : roi.category === 'seat_bet'
            ? 0.006
            : roi.category === 'pot'
              ? 0.010
              : threshold;
      const diff = computeRegionDiff(this.prevImageData, currImageData, roi);
      roiDiffs.set(roi.id, diff);
      if (options.forceFullScan || diff >= roiThreshold) {
        changedRois.push(roi);
      }
    }

    // Also detect pixel changes in the top half of each opponent nameplate (directly above `seat_stack`),
    // where PokerStars briefly flashes "Check", "Call", "Bet", "Raise", "Fold", or "All In"!
    const changedActionBadges: Array<{ seatIndex: number; zone: RoiBox }> = [];
    for (const roi of rois) {
      if (roi.category !== 'seat_stack' || roi.seatIndex === undefined || roi.seatIndex === 0) continue;
      const badgeZone: RoiBox = {
        id: `seat_${roi.seatIndex}_action`,
        label: `S${roi.seatIndex} Action`,
        category: 'seat_stack',
        seatIndex: roi.seatIndex,
        x: roi.x,
        y: Math.max(0, roi.y - roi.h * 1.15),
        w: roi.w,
        h: Math.min(0.06, roi.h * 1.15),
      };
      if (options.forceFullScan || computeRegionDiff(this.prevImageData, currImageData, badgeZone) >= 0.012) {
        changedActionBadges.push({ seatIndex: roi.seatIndex, zone: badgeZone });
      }
    }

    // Fast <0.5ms card presence check on all card ROIs so disappeared cards clear immediately WITHOUT invoking OCR on unchanged cards!
    const clearedCardRois: RoiBox[] = [];
    for (const roi of rois) {
      if (roi.category === 'hero_card' && roi.cardIndex !== undefined && this.cachedHeroCards[roi.cardIndex] !== null) {
        if (!hasCardFace(canvas, roi)) clearedCardRois.push(roi);
      } else if (roi.category === 'board_card' && roi.cardIndex !== undefined && this.cachedBoardCards[roi.cardIndex] !== null) {
        if (!hasCardFace(canvas, roi)) clearedCardRois.push(roi);
      }
    }

    const activeSeatChanged =
      options.activeSeats !== undefined &&
      options.activeSeats.some((v, idx) => v !== this.cachedInHand[idx]);

    const potRoiForZone = rois.find((r) => r.category === 'pot');
    const actionBarZone = potRoiForZone ? getActionBarZone(potRoiForZone, options.tableBounds) : null;
    // Lower diff threshold (0.0012) on the bottom red button bar AND re-read whenever Hero's turn is active
    // and `callAmount === null` without `canCheck` (e.g. "Call €0.20" wasn't parsed yet on the previous tick).
    const actionBarChanged =
      actionBarZone !== null &&
      (options.forceFullScan ||
        computeRegionDiff(this.prevImageData, currImageData, actionBarZone) >= 0.0012 ||
        (this.cachedActionBar.hasTurn && !this.cachedActionBar.canCheck && this.cachedActionBar.callAmount === null));

    this.prevImageData = currImageData;

    if (
      changedRois.length === 0 &&
      changedActionBadges.length === 0 &&
      clearedCardRois.length === 0 &&
      !activeSeatChanged &&
      !actionBarChanged &&
      !options.forceFullScan
    ) {
      return null;
    }

    if (options.activeSeats) {
      this.cachedInHand = [...options.activeSeats];
    }

    // Priority 1: Clear vanished cards immediately (<0.5ms), and ONLY OCR cards whose pixels changed or were not yet read!
    for (const r of clearedCardRois) {
      this.cachedCardDebugs.set(r.id, {
        roiId: r.id,
        label: r.label,
        hasCard: false,
        rawRankText: '',
        confidence: 0,
        detectedCard: null,
      });
      if (r.category === 'hero_card' && r.cardIndex !== undefined) {
        this.cachedHeroCards[r.cardIndex] = null;
      } else if (r.category === 'board_card' && r.cardIndex !== undefined) {
        this.cachedBoardCards[r.cardIndex] = null;
      }
    }

    // First pass: check `board_1`..`board_5` — if `board_k` has NO card (`!hasCardFace`), skip OCR on `board_k..board_5`
    // AND do NOT force-re-OCR already-cached stable Hero/Board cards unless their pixels actually changed!
    const cardAndPotRois = changedRois.filter(
      (r) => r.category === 'hero_card' || r.category === 'board_card' || r.category === 'pot',
    );
    const seatRois = changedRois.filter(
      (r) => r.category === 'seat_stack' || r.category === 'seat_bet',
    );

    const potRoi = cardAndPotRois.find((r) => r.category === 'pot') ?? rois.find((r) => r.category === 'pot');
    const cardRoiMap = new Map<string, RoiBox>();
    for (const r of cardAndPotRois) {
      if (r.category !== 'pot') cardRoiMap.set(r.id, r);
    }
    // If Hero cards JUST became visible for the first time (`cachedHeroCards` both null while `heroCardPresent` is true),
    // immediately align `hero_1`/`hero_2` ROIs inside `autoAdaptRoisToFrame` if the saved ROIs don't cleanly hit both card faces!
    // (handled in App.tsx via `heroFaceVisibleNow && heroNotYetRead`)
    // Also: NEVER keep stale `cachedHeroCards` if `hero_1` or `hero_2` ROI is misaligned — let unread card slots always be queued!
    for (const r of rois) {
      if (r.category === 'hero_card' && r.cardIndex !== undefined && this.cachedHeroCards[r.cardIndex] === null) {
        if (hasCardFace(canvas, r)) cardRoiMap.set(r.id, r);
      } else if (r.category === 'board_card' && r.cardIndex !== undefined && this.cachedBoardCards[r.cardIndex] === null) {
        if (hasCardFace(canvas, r)) cardRoiMap.set(r.id, r);
      }
    }
    const cardRois = Array.from(cardRoiMap.values());

      // Keep `lastDealerSeat` aligned ONLY when not mid-hand with 2 hole cards (or when dealer genuinely changed between hands)
      const heroInHand = this.cachedHeroCards[0] !== null && this.cachedHeroCards[1] !== null;
      const dealerChanged =
        this.lastDealerSeat !== null &&
        this.lastDealerSeat !== options.dealerSeat &&
        !heroInHand;
      if (!heroInHand || this.lastDealerSeat === null) {
        this.lastDealerSeat = options.dealerSeat;
      }

    const potShouldRead =
      Boolean(potRoi) &&
      (changedRois.some((r) => r.category === 'pot' || r.category === 'board_card' || r.category === 'seat_bet') ||
        dealerChanged ||
        options.forceFullScan ||
        this.cachedPot === null);

    // Check if the hand or street changed (board cleared, dealer moved, or Turn/River appeared) -> clear stale bets and rescan all active seat_bet ROIs!
    const boardJustChanged = changedRois.some((r) => r.category === 'board_card');
    if (dealerChanged) {
      this.cachedActions = [undefined, undefined, undefined, undefined, undefined, undefined];
      this.cachedBets = [0, 0, 0, 0, 0, 0];
      this.cachedPot = null;
      this.cachedHeroCards = [null, null];
      this.cachedBoardCards = [null, null, null, null, null];
      this.cachedCardDebugs.clear();
      for (const r of rois) {
        if ((r.category === 'hero_card' || r.category === 'board_card') && hasCardFace(canvas, r)) {
          cardRoiMap.set(r.id, r);
        }
      }
      cardRois.splice(0, cardRois.length, ...Array.from(cardRoiMap.values()));
    } else if (boardJustChanged) {
      this.cachedActions = [undefined, undefined, undefined, undefined, undefined, undefined];
      for (let i = 0; i < 6; i++) {
        if (!seatRois.some((sr) => sr.category === 'seat_bet' && sr.seatIndex === i)) {
          this.cachedBets[i] = 0;
        }
      }
    }

    for (let i = cardRois.length - 1; i >= 0; i--) {
      const r = cardRois[i];
      if (r.category === 'hero_card' && r.cardIndex !== undefined && this.cachedHeroCards[r.cardIndex] !== null && !options.forceFullScan && !dealerChanged) {
        const diff = roiDiffs.get(r.id) ?? 0;
        if (diff < 0.045) {
          cardRois.splice(i, 1);
        }
      }
    }

    const stackRois = seatRois.filter((r) => r.category === 'seat_stack');
    const unreadStacks = stackRois.filter((r) => r.seatIndex !== undefined && this.cachedStacks[r.seatIndex] === null);
    // Hero's own stack rarely changes pixel-wise between frames, so it is almost never
    // in `seatRois` (the diff-changed set) and gets starved — leaving `cachedStacks[0]`
    // null and the UI showing the fabricated `bigBlind*100` default (the "always €2.00"
    // bug). Always queue an unread Hero stack from the full ROI list so it is read at
    // least once per hand (cheap zero-OCR in live mode).
    const heroStackUnread =
      this.cachedStacks[0] === null
        ? rois.find((r) => r.category === 'seat_stack' && r.seatIndex === 0) ?? null
        : null;
    // Note: on fast screens/streams, when `hero_1`/`hero_2` are actively being read (`heroMissingAndVisible`),
    // skip slow Pot/Bet/Stack/Badge Tesseract work on THAT single frame so Hero cards finish immediately!
    // IMPORTANT: On `board_card`, NEVER skip `board` cards if `board_1`..`board_3` are visible!
    // And NEVER defer `pot` / `seat_bet` if Hero cards are ALREADY read (so turn/river/bet advice is instant!)
    // Only defer slow numeric/badge OCR on the ONE frame where Hero cards are actively unread (`heroMissingAndVisible`).
    // EVEN BETTER: when `boardRoisToRead.length > 0` (flop/turn/river just dealt!), skip `orderedStacks` and `runSlowBadges` on THAT frame too
    // so new Board cards + Advice update in <10ms!
    const boardRoisToRead = cardRois.filter((r) => r.category === 'board_card');
    const heroRoisToRead = cardRois.filter((r) => r.category === 'hero_card');
    const heroMissingAndVisible = heroRoisToRead.length > 0;
    const urgentCardsOrTurn = heroMissingAndVisible || boardRoisToRead.length > 0 || actionBarChanged;
    const baseOrderedStacks = urgentCardsOrTurn
      ? []
      : options.forceFullScan
        ? stackRois.slice(0, 1)
        : unreadStacks.length > 0
          ? unreadStacks.slice(0, 1)
          : [];
    // Ensure an unread Hero stack is always attempted (prevents the fabricated default).
    const orderedStacks =
      heroStackUnread && !baseOrderedStacks.some((r) => r.seatIndex === 0)
        ? [heroStackUnread, ...baseOrderedStacks]
        : baseOrderedStacks;
    const runPotRead = Boolean(potRoi) && potShouldRead && (!heroMissingAndVisible || Boolean(options.forceFullScan));
    const runSlowBadges = (heroMissingAndVisible || boardRoisToRead.length > 0) && !options.forceFullScan ? [] : changedActionBadges.slice(0, 1);
    const betRoiMap = new Map<string, RoiBox>();
    const baseBetRois =
      boardJustChanged || dealerChanged
        ? rois.filter((r) => r.category === 'seat_bet' && (this.cachedInHand[r.seatIndex ?? 0] || seatRois.some((sr) => sr.id === r.id)))
        : seatRois.filter((r) => r.category === 'seat_bet');
    for (const r of baseBetRois) betRoiMap.set(r.id, r);
    for (const r of rois) {
      if (
        r.category === 'seat_bet' &&
        r.seatIndex !== undefined &&
        seatRois.some((sr) => sr.category === 'seat_stack' && sr.seatIndex === r.seatIndex)
      ) {
        betRoiMap.set(r.id, r);
      }
    }
    const betRois = Array.from(betRoiMap.values());
    // When Hero cards are unread OR Hero's action bar just appeared (`actionBarToCall` is read directly from the Action Bar!),
    // skip slow opponent `seat_bet` OCR on THAT turn frame so the operational advice displays IMMEDIATELY!
    const runBetRois =
      (heroMissingAndVisible || (actionBarChanged && boardRoisToRead.length === 0)) && !options.forceFullScan
        ? []
        : betRois;

    // In live mode (`!options.forceFullScan`), pass `skipSlowOcr: true` on cards AND numeric/action-bar ROIs so frame latency stays ~5-20ms!
    const liveFastCard = (r: RoiBox): RoiBox => (options.forceFullScan ? r : { ...r, skipSlowOcr: true });
    const [, actionBarInfo, badgeResults, potReadVal, betResults, stackResults] = await Promise.all([
      Promise.all(
        cardRois.map(async (roi) => {
          if (roi.category === 'hero_card' && roi.cardIndex !== undefined) {
            const idx = roi.cardIndex;
            const dbg = await readCardRoiWithDebug(canvas, liveFastCard(roi), options.fourColorDeck);
            this.cachedCardDebugs.set(roi.id, dbg);
            if (!dbg.hasCard) {
              this.cachedHeroCards[idx] = null;
              this.heroPending[idx] = null;
            } else if (dbg.detectedCard) {
              // Two-gate stability:
              //  (1) consensus gate — a card entering an empty slot or disagreeing
              //      with the committed card must be high-confidence OR confirmed
              //      on 2 consecutive frames (kills wrong-on-first-read);
              //  (2) legacy lock — never flip an already-read card on a single
              //      sub-58% noisy frame.
              const prev = this.cachedHeroCards[idx];
              const res = this.commitCardWithConsensus(
                prev,
                dbg.detectedCard,
                dbg.confidence,
                this.heroPending[idx],
                72,
                Boolean(options.forceFullScan),
              );
              this.heroPending[idx] = res.pending;
              const allowReplace = !prev || dbg.confidence >= 58 || options.forceFullScan;
              if (allowReplace && res.card !== prev) {
                this.cachedHeroCards[idx] = res.card;
              }
            }
          } else if (roi.category === 'board_card' && roi.cardIndex !== undefined) {
            const idx = roi.cardIndex;
            const dbg = await readCardRoiWithDebug(canvas, liveFastCard(roi), options.fourColorDeck);
            this.cachedCardDebugs.set(roi.id, dbg);
            if (!dbg.hasCard) {
              this.cachedBoardCards[idx] = null;
              this.boardPending[idx] = null;
            } else if (dbg.detectedCard) {
              const prev = this.cachedBoardCards[idx];
              const res = this.commitCardWithConsensus(
                prev,
                dbg.detectedCard,
                dbg.confidence,
                this.boardPending[idx],
                74,
                Boolean(options.forceFullScan),
              );
              this.boardPending[idx] = res.pending;
              const allowReplace = !prev || dbg.confidence >= 60 || options.forceFullScan;
              if (allowReplace && res.card !== prev) {
                this.cachedBoardCards[idx] = res.card;
              }
            }
          }
        }),
      ),
      potRoi && (actionBarChanged || options.forceFullScan)
        ? readPokerStarsActionBar(canvas, liveFastCard(potRoi), options.tableBounds)
        : Promise.resolve({
            hasTurn: this.cachedActionBar.hasTurn,
            toCall: this.cachedActionBar.canCheck ? 0 : this.cachedActionBar.callAmount,
            actionBar: this.cachedActionBar,
          }),
      Promise.all(
        runSlowBadges.map(async (badge) => ({
          seatIndex: badge.seatIndex,
          act: await readSeatActionBadge(canvas, liveFastCard(badge.zone)),
        })),
      ),
      runPotRead && potRoi ? readNumericRoi(canvas, liveFastCard(potRoi), options.bigBlind) : Promise.resolve(null),
      Promise.all(
        runBetRois.map(async (roi) => ({
          seatIndex: roi.seatIndex,
          val: roi.seatIndex !== undefined ? await readNumericRoi(canvas, liveFastCard(roi), options.bigBlind) : null,
        })),
      ),
      Promise.all(
        orderedStacks.map(async (roi) => ({
          seatIndex: roi.seatIndex,
          val: roi.seatIndex !== undefined ? await readNumericRoi(canvas, liveFastCard(roi), options.bigBlind) : null,
        })),
      ),
    ]);
    // Protect cachedActionBar from single-frame OCR miss when red turn buttons are still on screen
    const nextBar = actionBarInfo.actionBar;

    // At low capture resolution a sub-euro action-bar amount ("€0.41") can lose its
    // leading "0.", leaving a bare integer ("41") that is read 100x too large. The big
    // blind bounds what a single legal wager can be, so recover the dropped decimal.
    nextBar.callAmount = recoverDroppedDecimal(nextBar.callAmount, options.bigBlind);
    nextBar.betAmount = recoverDroppedDecimal(nextBar.betAmount, options.bigBlind);
    if (actionBarInfo.toCall !== null) {
      actionBarInfo.toCall = recoverDroppedDecimal(actionBarInfo.toCall, options.bigBlind);
    }
    // IMPORTANT: if the middle button now shows a positive callAmount (`Call €0.20`), NEVER retain stale `canCheck: true`!
    // Conversely, if `nextBar` is `hasTurn: true` with `canFold: true` + `betAction: 'raise'` (`Raise to €X`) while `callAmount` transiently read `null`,
    // only carry over cached `callAmount` (NOT stale `canCheck` when `betAction === 'raise'`!).
    if (
      nextBar.hasTurn &&
      this.cachedActionBar.hasTurn &&
      !nextBar.canCheck &&
      nextBar.callAmount === null &&
      ((nextBar.betAction !== 'raise' && this.cachedActionBar.canCheck) || this.cachedActionBar.callAmount !== null) &&
      !options.forceFullScan
    ) {
      this.cachedActionBar = {
        ...nextBar,
        canCheck: nextBar.betAction === 'raise' ? false : this.cachedActionBar.canCheck,
        callAmount: this.cachedActionBar.callAmount,
      };
    } else {
      this.cachedActionBar = nextBar;
    }

    const boardJustCleared =
      this.cachedBoardCards[0] === null &&
      this.cachedBoardCards[1] === null &&
      this.cachedBoardCards[2] === null &&
      (this.cachedBoardCards[3] !== null || this.cachedBoardCards[4] !== null);
    if (this.cachedBoardCards[0] === null && this.cachedBoardCards[1] === null && this.cachedBoardCards[2] === null) {
      this.cachedBoardCards[3] = null;
      this.cachedBoardCards[4] = null;
    }
    if (boardJustCleared) {
      this.cachedActions = [undefined, undefined, undefined, undefined, undefined, undefined];
      this.cachedBets = [0, 0, 0, 0, 0, 0];
      this.betNullStreak = [0, 0, 0, 0, 0, 0];
      this.cachedPot = null;
    }

    const badgeUpdatedSeats = new Set<number>();
    for (const br of badgeResults) {
      if (br.act) {
        this.cachedActions[br.seatIndex] = br.act;
        badgeUpdatedSeats.add(br.seatIndex);
        if (br.act === 'fold') {
          this.cachedInHand[br.seatIndex] = false;
        }
      }
    }
    if (potReadVal !== null && !boardJustCleared) {
      // Anti-spike: a >4x jump above a small stable pot (classic dropped-decimal
      // artifact, e.g. €0.17 -> €3 or €0.10 -> €10) is only trusted once a second
      // frame confirms the same value. A forced full scan always commits.
      const prevPot = this.cachedPot;
      const suspiciousJump =
        prevPot !== null &&
        prevPot > 0 &&
        potReadVal > Math.max(prevPot * 4, options.bigBlind * 12) &&
        !options.forceFullScan;
      if (!suspiciousJump) {
        this.cachedPot = potReadVal;
        this.potPending = null;
      } else if (this.potPending && Math.abs(this.potPending.value - potReadVal) <= 0.005) {
        this.cachedPot = potReadVal;
        this.potPending = null;
      } else {
        this.potPending = { value: potReadVal, count: 1 };
      }
    }

    for (const r of betResults) {
      if (r.seatIndex !== undefined) {
        if (r.val !== null) {
          this.cachedBets[r.seatIndex] = r.val;
          this.betNullStreak[r.seatIndex] = 0;
        } else if (options.forceFullScan || boardJustChanged || dealerChanged) {
          this.cachedBets[r.seatIndex] = 0;
          this.betNullStreak[r.seatIndex] = 0;
        } else {
          this.betNullStreak[r.seatIndex] += 1;
          if (this.betNullStreak[r.seatIndex] >= 3) {
            this.cachedBets[r.seatIndex] = 0;
          }
        }
      }
    }
    // A stack read far beyond anything buyable/winnable at this blind level is a gross
    // misread (e.g. €0.84 -> €91.88). Reject it and keep the previous cached value instead
    // of surfacing an inflated stack. The bound is BB-anchored so it holds even when other
    // numbers on the frame are corrupted by the same artifact.
    const stackCeiling = options.bigBlind * 1500;
    for (const r of stackResults) {
      if (r.seatIndex !== undefined && r.val !== null) {
        if (r.val <= stackCeiling) {
          this.cachedStacks[r.seatIndex] = r.val;
        }
      }
    }

    // If an action badge newly flashed Bet/Raise/Call/All-In on a seat whose bet wasn't already scanned, scan just that seat_bet ROI now
    const extraBadgeBetRois = rois.filter(
      (r) =>
        r.category === 'seat_bet' &&
        r.seatIndex !== undefined &&
        badgeUpdatedSeats.has(r.seatIndex) &&
        !betRoiMap.has(r.id),
    );
    if (extraBadgeBetRois.length > 0) {
      const extraBetResults = await Promise.all(
        extraBadgeBetRois.map(async (roi) => ({
          seatIndex: roi.seatIndex,
          val: roi.seatIndex !== undefined ? await readNumericRoi(canvas, roi, options.bigBlind) : null,
        })),
      );
      for (const r of extraBetResults) {
        if (r.seatIndex !== undefined) {
          this.cachedBets[r.seatIndex] = r.val ?? 0;
        }
      }
    }

      // Hero card slot validation: if one Hero card is read (`cachedHeroCards[i] !== null`) and the other slot is STILL null
      // while `hasCardFace` is true (`h0Visible`/`h1Visible`), DO NOT drop the read card, and allow immediate retry on the unread slot!
      // On the other hand, NEVER run `forceFullScan` unnecessarily just because board ROIs stayed the same.
    // Clear both Hero slots ONLY when the empty slot genuinely has NO visible card (`!hasCard`).
    // If `hasCard` IS true (e.g. Ace behind + 9 in front, and 9 failed 1 frame of rank OCR), keep the already-read Ace visible
    // and let the next frame finish reading the 9 rather than throwing away the Ace!
    const h0Dbg = this.cachedCardDebugs.get('hero_1');
    const h1Dbg = this.cachedCardDebugs.get('hero_2');
    const h0Roi = rois.find((r) => r.id === 'hero_1');
    const h1Roi = rois.find((r) => r.id === 'hero_2');
    const h0Visible = h0Dbg ? h0Dbg.hasCard : h0Roi ? hasCardFace(canvas, h0Roi) : false;
    const h1Visible = h1Dbg ? h1Dbg.hasCard : h1Roi ? hasCardFace(canvas, h1Roi) : false;
    if (
      (this.cachedHeroCards[0] === null && this.cachedHeroCards[1] !== null && !h0Visible) ||
      (this.cachedHeroCards[1] === null && this.cachedHeroCards[0] !== null && !h1Visible)
    ) {
      this.cachedHeroCards[0] = null;
      this.cachedHeroCards[1] = null;
    }

    // Deduplicate hero cards AND ensure hero + board never contain identical cards (can happen from noisy OCR)
    const seen = new Set<string>();
    const altSuit: Record<Card['suit'], Card['suit']> = { s: 'c', c: 's', h: 'd', d: 'h' };
    for (let i = 0; i < 2; i++) {
      const c = this.cachedHeroCards[i];
      if (!c) continue;
      let k = `${c.rank}${c.suit}`;
      if (seen.has(k)) {
        const fixed: Card = { rank: c.rank, suit: altSuit[c.suit] };
        this.cachedHeroCards[i] = fixed;
        k = `${fixed.rank}${fixed.suit}`;
      }
      seen.add(k);
    }
    for (let i = 0; i < 5; i++) {
      const c = this.cachedBoardCards[i];
      if (!c) continue;
      const k = `${c.rank}${c.suit}`;
      if (seen.has(k)) {
        this.cachedBoardCards[i] = { rank: c.rank, suit: altSuit[c.suit] };
      }
      seen.add(`${this.cachedBoardCards[i]!.rank}${this.cachedBoardCards[i]!.suit}`);
    }
    const heroCards = this.cachedHeroCards.filter((c): c is Card => c !== null);
    const boardCards = this.cachedBoardCards.filter((c): c is Card => c !== null);

    // Clear stale preflop/previous-street bets if pot is tiny or board just cleared
    if (this.cachedPot !== null && this.cachedPot <= options.bigBlind * 2 && boardCards.length === 0) {
      for (let i = 0; i < 6; i++) {
        if ((this.cachedBets[i] ?? 0) > options.bigBlind * 5) {
          this.cachedBets[i] = 0;
        }
      }
    }

    const defaultStack = Number((options.bigBlind * 100).toFixed(2));
    const seats: SeatState[] = [];
    for (let i = 0; i < 6; i++) {
      const offset = (i - options.dealerSeat + 6) % 6;
      const position = POSITIONS_6MAX[offset];
      const stackVal = this.cachedStacks[i] ?? defaultStack;
      const act = this.cachedActions[i];
      const betVal =
        act === 'allin' && (this.cachedBets[i] ?? 0) <= 0
          ? stackVal
          : (this.cachedBets[i] ?? 0);
      // If an opponent bet on this street OR has red card backs / active non-fold badge, count them in hand!
      // NEVER drop an active seat just because `cardBackZones` missed red card backs when Seat 1..5 is sitting slightly higher/lower:
      // Check BOTH red card backs AND nameplate non-empty stack/bright name (`detectActiveSeats`) AND any visible bet!
      const isSeatInHand =
        i === 0
          ? heroCards.length > 0 || stackVal > 0
          : act !== 'fold' && (this.cachedInHand[i] || betVal > 0 || act === 'check' || act === 'call' || act === 'raise' || act === 'bet' || act === 'allin');
      seats.push({
        seatIndex: i,
        name: i === 0 ? 'Hero' : `Seat ${i + 1}`,
        stack: act === 'allin' ? 0 : stackVal,
        bet: betVal,
        inHand: isSeatInHand,
        isHero: i === 0,
        isDealer: i === options.dealerSeat,
        isActiveTurn: i === 0 ? actionBarInfo.hasTurn : false,
        hasActedThisStreet: betVal > 0 || act === 'check' || act === 'call' || act === 'raise' || act === 'bet' || act === 'allin',
        lastAction: act,
        position,
      });
    }

    // If PokerStars' bottom action bar explicitly says `Call €X.XX` OR `Check` (`toCall === 0`),
    // it is the GROUND TRUTH for `toCall`!
    // Clear any phantom/hallucinated opponent `seat_bet` (e.g. `Bet €8.00` read off a watermark/card edge) that exceeds `heroBet + toCall`!
    if (actionBarInfo.hasTurn) {
      // If PokerStars shows a "Raise to" button (meaning someone already bet!) and no "Check" button,
      // never let a failed OCR on the middle "Call €X.XX" button fall back to toCall = 0 ("CHECK")!
      if (actionBarInfo.toCall === null && !actionBarInfo.actionBar.canCheck && actionBarInfo.actionBar.betAction === 'raise') {
        const fallbackCall = Math.max(options.bigBlind, Number(((this.cachedPot ?? options.bigBlind) * 0.5).toFixed(2)));
        actionBarInfo.actionBar.callAmount = fallbackCall;
        actionBarInfo.toCall = fallbackCall;
        actionBarInfo.actionBar.labels.push(`Call ~€${fallbackCall.toFixed(2)}`);
      }
      if (actionBarInfo.toCall !== null) {
        const heroBet = seats[0]?.bet ?? 0;
        const maxAllowedBet = Number((heroBet + actionBarInfo.toCall).toFixed(2));
        if (actionBarInfo.toCall === 0) {
          for (const s of seats) {
            if (!s.isHero && s.bet > heroBet + 0.001) {
              s.bet = heroBet;
            }
          }
        } else {
          for (const s of seats) {
            if (!s.isHero && s.bet > maxAllowedBet + 0.01) {
              s.bet = maxAllowedBet;
            }
          }
          const maxSeatBet = Math.max(...seats.map((s) => s.bet), 0);
          if (maxSeatBet + 0.001 < maxAllowedBet) {
            const targetOpp =
              seats.find((s) => !s.isHero && s.inHand && (s.lastAction === 'raise' || s.lastAction === 'bet' || s.lastAction === 'allin')) ??
              seats.find((s) => !s.isHero && s.inHand);
            if (targetOpp) {
              targetOpp.bet = maxAllowedBet;
              if (!targetOpp.lastAction) {
                targetOpp.lastAction = maxAllowedBet > options.bigBlind * 1.05 ? 'raise' : 'call';
              }
              targetOpp.hasActedThisStreet = true;
            }
          }
        }
      }
    } else if (actionBarInfo.hasTurn && !actionBarInfo.actionBar.canCheck && actionBarInfo.actionBar.callAmount === null) {
      // Action bar hasTurn=true (red buttons visible) but `callAmount` failed OCR (e.g. `Call €0.04` or `Check` missed):
      // Do NOT let an absurd phantom `seat_bet` (e.g. €8.00 when Hero stack is €0.47 and pot is €0.32!) stay uncapped!
      const capBet = Math.max(options.bigBlind * 2, (this.cachedPot ?? 0) * 3, seats[0]?.stack ?? 0);
      for (const s of seats) {
        if (!s.isHero && s.bet > capBet) {
          s.bet = 0;
        }
      }
    }

    // Universal physical sanity pass (runs EVERY frame, independent of the action bar):
    // a wager can never exceed the largest stack anyone could have put in play. At a
    // capped-buy-in table (e.g. 100bb) the biggest real stack bounds every legal bet, so
    // an opponent "Bet €8.00" while the whole table holds ~€2 stacks is a mis-read
    // (dropped decimal / chip-glyph noise) and must not poison pot odds or pot-type.
    // The ceiling is the largest OTHER stack on the table (a seat's own pre-bet chips
    // are stack+bet, which is circular when the bet itself is the mis-read, so we can't
    // trust it). With a 100bb buy-in cap the biggest real stack bounds every legal wager.
    const observedStacks = this.cachedStacks.filter((s): s is number => s !== null && s > 0);
    const maxPlausibleStack = observedStacks.length > 0 ? Math.max(...observedStacks) : defaultStack;
    const tableBetCeiling = Math.max(maxPlausibleStack * 1.25, options.bigBlind * 30);
    for (const s of seats) {
      if (s.isHero) continue;
      if (s.bet > tableBetCeiling + 0.01) {
        // Drop the impossible bet rather than guess: an unread/0 bet is safer than a phantom raise.
        s.bet = 0;
        if (s.lastAction === 'bet' || s.lastAction === 'raise') {
          s.lastAction = undefined;
          s.hasActedThisStreet = false;
        }
      }
    }

    const potFallback = Number(
      Math.max(
        options.smallBlind + options.bigBlind,
        seats.reduce((acc, s) => acc + s.bet, 0),
      ).toFixed(2),
    );

    // Universal POT sanity pass. The pot can never exceed the chips physically in play.
    // A pot read far above that is a gross misread (e.g. "€0.03" glyph-read as "88"); left
    // unchecked it inflates every downstream number (call/raise sizing) AND makes the
    // engine fold almost everything because toCall/pot-odds blow up. The ONLY fully
    // trustworthy scale is the big blind the user configured (shown on the table), so the
    // ceiling is anchored to it and stays valid even when stacks/bets are themselves
    // poisoned by the same misread. 6 seats × a generous 250bb cap bounds any legal pot.
    // When the pot is impossible we fall back to the chips actually wagered this street
    // (blinds + observed bets), which is far closer to truth than a divided-by-100 guess.
    if (this.cachedPot !== null && this.cachedPot > options.bigBlind * 250 * 6 + 0.01) {
      this.cachedPot = potFallback;
    }

    const snapshot: TableSnapshot = {
      timestamp: Date.now(),
      handNumber: options.handNumber,
      smallBlind: options.smallBlind,
      bigBlind: options.bigBlind,
      pot: this.cachedPot ?? potFallback,
      heroCards,
      boardCards,
      dealerSeat: options.dealerSeat,
      seats,
      actionBar: actionBarInfo.actionBar,
      source: 'screen',
    };

    return {
      snapshot,
      changedRegions: changedRois.map((r) => r.label),
      latencyMs: Math.round(performance.now() - start),
      cardDebugs: Array.from(this.cachedCardDebugs.values()),
    };
  }
}
