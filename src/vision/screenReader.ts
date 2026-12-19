import { Card, Position6Max, RoiBox, SeatState, TableSnapshot } from '../types/poker';
import {
  CardReadDebug,
  computeRegionDiff,
  readCardRoiWithDebug,
  readNumericRoi,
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

    const activeSeatChanged =
      options.activeSeats !== undefined &&
      options.activeSeats.some((v, idx) => v !== this.cachedInHand[idx]);

    this.prevImageData = currImageData;

    if (changedRois.length === 0 && !activeSeatChanged && !options.forceFullScan) {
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
    // Whenever any board card changes or flop is already out, ensure Turn (idx 3) and River (idx 4) are checked
    if (this.cachedBoardCards[2] !== null || cardAndPotRois.some((r) => r.category === 'board_card')) {
      for (const r of rois) {
        if (r.category === 'board_card' && (r.cardIndex === 3 || r.cardIndex === 4)) {
          cardRoiMap.set(r.id, r);
        }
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

    // If Flop cleared (new hand), clear Turn and River immediately as well
    if (this.cachedBoardCards[0] === null && this.cachedBoardCards[1] === null && this.cachedBoardCards[2] === null) {
      this.cachedBoardCards[3] = null;
      this.cachedBoardCards[4] = null;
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

    const defaultStack = Number((options.bigBlind * 100).toFixed(2));
    const seats: SeatState[] = [];
    for (let i = 0; i < 6; i++) {
      const offset = (i - options.dealerSeat + 6) % 6;
      const position = POSITIONS_6MAX[offset];
      const stackVal = this.cachedStacks[i] ?? defaultStack;
      const isSeatInHand =
        i === 0 ? heroCards.length > 0 || stackVal > 0 : this.cachedInHand[i] && (stackVal > 0 || (this.cachedBets[i] ?? 0) > 0);
      seats.push({
        seatIndex: i,
        name: i === 0 ? 'Hero' : `Seat ${i + 1}`,
        stack: stackVal,
        bet: this.cachedBets[i] ?? 0,
        inHand: isSeatInHand,
        isHero: i === 0,
        isDealer: i === options.dealerSeat,
        isActiveTurn: i === 0,
        hasActedThisStreet: (this.cachedBets[i] ?? 0) > 0,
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
