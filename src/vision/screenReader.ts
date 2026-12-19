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
  private cachedCardDebugs = new Map<string, CardReadDebug>();
  private stackCursor = 0;

  public resetCache(): void {
    this.prevImageData = null;
    this.cachedHeroCards = [null, null];
    this.cachedBoardCards = [null, null, null, null, null];
    this.cachedPot = null;
    this.cachedStacks = [null, null, null, null, null, null];
    this.cachedBets = [0, 0, 0, 0, 0, 0];
    this.cachedCardDebugs.clear();
    this.stackCursor = 0;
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
      forceFullScan?: boolean;
      diffThreshold?: number;
    },
  ): Promise<ScreenReadResult | null> {
    const start = performance.now();
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || canvas.width === 0 || canvas.height === 0) return null;

    const currImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const threshold = options.diffThreshold ?? 0.025;
    const changedRois: RoiBox[] = [];

    for (const roi of rois) {
      if (options.forceFullScan || computeRegionDiff(this.prevImageData, currImageData, roi) >= threshold) {
        changedRois.push(roi);
      }
    }

    this.prevImageData = currImageData;

    if (changedRois.length === 0 && !options.forceFullScan) {
      return null;
    }

    // Priority 1: Read all changed cards & pot in parallel (near-instant when template-matched)
    const cardAndPotRois = changedRois.filter(
      (r) => r.category === 'hero_card' || r.category === 'board_card' || r.category === 'pot',
    );
    const seatRois = changedRois.filter(
      (r) => r.category === 'seat_stack' || r.category === 'seat_bet',
    );

    const potRoi = cardAndPotRois.find((r) => r.category === 'pot');
    const cardRois = cardAndPotRois.filter((r) => r.category !== 'pot');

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

      if (options.forceFullScan) {
        const ctx2 = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx2) {
          this.prevImageData = ctx2.getImageData(0, 0, canvas.width, canvas.height);
        }
      }
      // Run OCR numeric reads ONLY when changed, and cap per-frame OCR calls so latency stays < 500ms!
      // On slow frames (e.g. full scan with 13 numeric ROIs), run pot + hero bet + active bets first, then at most 3 stacks per frame
      // so frame latency never explodes to 4900ms!
      if (potRoi) {
        const val = await readNumericRoi(canvas, potRoi, options.bigBlind);
        if (val !== null) this.cachedPot = val;
      }

      const betRois = seatRois.filter((r) => r.category === 'seat_bet');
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
      seats.push({
        seatIndex: i,
        name: i === 0 ? 'Hero' : `Seat ${i + 1}`,
        stack: stackVal,
        bet: this.cachedBets[i] ?? 0,
        inHand: stackVal > 0 || (this.cachedBets[i] ?? 0) > 0,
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
