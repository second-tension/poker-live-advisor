import { Card, Position6Max, RoiBox, SeatState, TableSnapshot } from '../types/poker';
import {
  CardReadDebug,
  computeRegionDiff,
  readCardRoiWithDebug,
  readNumericRoi,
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
  private stackCursor = 0;
  private lastDealerSeat: number | null = null;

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
    this.stackCursor = 0;
    this.lastDealerSeat = null;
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
    },
  ): Promise<ScreenReadResult | null> {
    const start = performance.now();
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || canvas.width === 0 || canvas.height === 0) return null;

    const currImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const threshold = options.diffThreshold ?? 0.022;
    const changedRois: RoiBox[] = [];

    for (const roi of rois) {
      if (options.forceFullScan || computeRegionDiff(this.prevImageData, currImageData, roi) >= threshold) {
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
      if (options.forceFullScan || computeRegionDiff(this.prevImageData, currImageData, badgeZone) >= 0.03) {
        changedActionBadges.push({ seatIndex: roi.seatIndex, zone: badgeZone });
      }
    }

    const activeSeatChanged =
      options.activeSeats !== undefined &&
      options.activeSeats.some((v, idx) => v !== this.cachedInHand[idx]);

    this.prevImageData = currImageData;

    if (changedRois.length === 0 && changedActionBadges.length === 0 && !activeSeatChanged && !options.forceFullScan) {
      return null;
    }

    if (options.activeSeats) {
      this.cachedInHand = [...options.activeSeats];
    }

    // Priority 1: Read changed cards, plus ALWAYS check Turn & River whenever Flop is present
    // so new street cards (Turn/River) or hand clears never lag behind!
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
    // Always recheck hero_1..2 and board_1..5 with fast hasCardFace() every scan (<1ms) so cleared cards never stay frozen!
    for (const r of rois) {
      if (r.category === 'hero_card' || r.category === 'board_card') {
        cardRoiMap.set(r.id, r);
      }
    }
    const cardRois = Array.from(cardRoiMap.values());

    await Promise.all(
      cardRois.map(async (roi) => {
        if (roi.category === 'hero_card' && roi.cardIndex !== undefined) {
          const dbg = await readCardRoiWithDebug(canvas, roi, options.fourColorDeck);
          this.cachedCardDebugs.set(roi.id, dbg);
          if (!dbg.hasCard) {
            this.cachedHeroCards[roi.cardIndex] = null;
          } else if (dbg.detectedCard) {
            this.cachedHeroCards[roi.cardIndex] = dbg.detectedCard;
          }
        } else if (roi.category === 'board_card' && roi.cardIndex !== undefined) {
          const dbg = await readCardRoiWithDebug(canvas, roi, options.fourColorDeck);
          this.cachedCardDebugs.set(roi.id, dbg);
          if (!dbg.hasCard) {
            this.cachedBoardCards[roi.cardIndex] = null;
          } else if (dbg.detectedCard) {
            this.cachedBoardCards[roi.cardIndex] = dbg.detectedCard;
          }
        }
      }),
    );

    // If Flop cleared (new hand), clear Turn, River, Pot, Bets, and flashed actions immediately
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
      this.cachedPot = null;
    }

    // Use tight, felt-relative ROIs and cap badge OCR to 1 changed seat per frame (so frame stays < 350ms!)
    for (const badge of changedActionBadges.slice(0, 1)) {
      const act = await readSeatActionBadge(canvas, badge.zone);
      if (act) {
        this.cachedActions[badge.seatIndex] = act;
        if (act === 'fold') {
          this.cachedInHand[badge.seatIndex] = false;
        }
      }
    }

    if (options.forceFullScan) {
      const ctx2 = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx2) {
        this.prevImageData = ctx2.getImageData(0, 0, canvas.width, canvas.height);
      }
    }

    // Read Pot when changed or when cards/bets changed
    const shouldReadPot =
      Boolean(potRoi) &&
      (changedRois.some((r) => r.category === 'pot' || r.category === 'board_card' || r.category === 'seat_bet') ||
        options.forceFullScan ||
        this.cachedPot === null);

    if (potRoi && shouldReadPot) {
      const val = await readNumericRoi(canvas, potRoi, options.bigBlind);
      if (val !== null) this.cachedPot = val;
    }

    // Check if the hand or street changed (board cleared, dealer moved, or Turn/River appeared) -> clear stale bets and rescan all active seat_bet ROIs!
    const boardJustChanged = changedRois.some((r) => r.category === 'board_card');
    const dealerChanged =
      this.lastDealerSeat !== null && this.lastDealerSeat !== options.dealerSeat;
    this.lastDealerSeat = options.dealerSeat;
    if (boardJustChanged || dealerChanged) {
      this.cachedActions = [undefined, undefined, undefined, undefined, undefined, undefined];
    }

    const betRois =
      boardJustChanged || dealerChanged
        ? rois.filter((r) => r.category === 'seat_bet')
        : seatRois.filter((r) => r.category === 'seat_bet');
    const stackRois = seatRois.filter((r) => r.category === 'seat_stack');

    for (const roi of betRois) {
      if (roi.seatIndex !== undefined) {
        const val = await readNumericRoi(canvas, roi, options.bigBlind);
        this.cachedBets[roi.seatIndex] = val ?? 0;
      }
    }

    const unreadStacks = stackRois.filter((r) => r.seatIndex !== undefined && this.cachedStacks[r.seatIndex] === null);
    const batchSize = options.forceFullScan ? stackRois.length : 3;
    const sourceList = unreadStacks.length > 0 && !options.forceFullScan ? unreadStacks : stackRois;
    const orderedStacks =
      sourceList.length <= batchSize
        ? sourceList
        : Array.from({ length: batchSize }, (_, k) => sourceList[(this.stackCursor + k) % sourceList.length]);
    if (sourceList.length > 0 && !options.forceFullScan) {
      this.stackCursor = (this.stackCursor + batchSize) % sourceList.length;
    }
    for (const roi of orderedStacks) {
      if (roi.seatIndex !== undefined) {
        const val = await readNumericRoi(canvas, roi, options.bigBlind);
        if (val !== null) this.cachedStacks[roi.seatIndex] = val;
      }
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
      const isSeatInHand =
        i === 0
          ? heroCards.length > 0 || stackVal > 0
          : act !== 'fold' && this.cachedInHand[i] && (stackVal > 0 || betVal > 0);
      seats.push({
        seatIndex: i,
        name: i === 0 ? 'Hero' : `Seat ${i + 1}`,
        stack: act === 'allin' ? 0 : stackVal,
        bet: betVal,
        inHand: isSeatInHand,
        isHero: i === 0,
        isDealer: i === options.dealerSeat,
        isActiveTurn: i === 0,
        hasActedThisStreet: betVal > 0 || act === 'check' || act === 'call' || act === 'raise' || act === 'bet' || act === 'allin',
        lastAction: act,
        position,
      });
    }

    const potFallback = Number(
      Math.max(
        options.smallBlind + options.bigBlind,
        this.cachedBets.reduce((acc, b) => acc + b, 0),
      ).toFixed(2),
    );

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
