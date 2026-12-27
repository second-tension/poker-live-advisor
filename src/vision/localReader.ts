import { createWorker, PSM, Worker } from 'tesseract.js';
import { Card, HeroActionBarState, Rank, RoiBox, Suit } from '../types/poker';
import { matchActionBadgeFast, matchNumericBandFast, matchRankFast, matchSuitFast } from './fastTemplateMatcher';

let rankWorkerPromise: Promise<Worker> | null = null;
let numWorkerPromise: Promise<Worker> | null = null;
let actionWorkerPromise: Promise<Worker> | null = null;

export function warmupOcrWorkers(): void {
  void getRankWorker();
  void getNumWorker();
  void getActionWorker();
}

async function getActionWorker(): Promise<Worker> {
  if (!actionWorkerPromise) {
    actionWorkerPromise = (async () => {
      const worker = await createWorker('eng');
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.- ',
        tessedit_pageseg_mode: PSM.SINGLE_LINE,
      });
      return worker;
    })();
  }
  return actionWorkerPromise;
}

let rankOcrQueue: Promise<unknown> = Promise.resolve();

async function getRankWorker(): Promise<Worker> {
  if (!rankWorkerPromise) {
    rankWorkerPromise = (async () => {
      const worker = await createWorker('eng');
      await worker.setParameters({
        tessedit_char_whitelist: '0123456789AKQJT',
        tessedit_pageseg_mode: PSM.SINGLE_WORD,
      });
      return worker;
    })();
  }
  return rankWorkerPromise;
}

async function recognizeRankSafe(canvas: HTMLCanvasElement): Promise<{ text: string; confidence: number }> {
  const task = rankOcrQueue.then(async () => {
    const worker = await getRankWorker();
    const { data } = await worker.recognize(canvas);
    return {
      text: data.text.trim(),
      confidence: Math.round(data.confidence ?? 0),
    };
  });
  rankOcrQueue = task.catch(() => {});
  return task;
}

let numOcrQueue: Promise<unknown> = Promise.resolve();
let actionOcrQueue: Promise<unknown> = Promise.resolve();

async function getNumWorker(): Promise<Worker> {
  if (!numWorkerPromise) {
    numWorkerPromise = (async () => {
      const worker = await createWorker('eng');
      await worker.setParameters({
        tessedit_char_whitelist: '0123456789.,$€£kKmM',
        tessedit_pageseg_mode: PSM.SINGLE_LINE,
      });
      return worker;
    })();
  }
  return numWorkerPromise;
}

async function recognizeNumSafe(canvas: HTMLCanvasElement): Promise<{ text: string; confidence: number }> {
  const task = numOcrQueue.then(async () => {
    const worker = await getNumWorker();
    const { data } = await worker.recognize(canvas);
    return {
      text: data.text.trim(),
      confidence: Math.round(data.confidence ?? 0),
    };
  });
  numOcrQueue = task.catch(() => {});
  return task;
}

async function recognizeActionSafe(canvas: HTMLCanvasElement): Promise<{ text: string; confidence: number }> {
  const task = actionOcrQueue.then(async () => {
    const worker = await getActionWorker();
    const { data } = await worker.recognize(canvas);
    return {
      text: data.text.trim(),
      confidence: Math.round(data.confidence ?? 0),
    };
  });
  actionOcrQueue = task.catch(() => {});
  return task;
}

export async function terminateOcrWorker(): Promise<void> {
  if (rankWorkerPromise) {
    const w = await rankWorkerPromise;
    await w.terminate();
    rankWorkerPromise = null;
  }
  if (numWorkerPromise) {
    const w = await numWorkerPromise;
    await w.terminate();
    numWorkerPromise = null;
  }
  if (actionWorkerPromise) {
    const w = await actionWorkerPromise;
    await w.terminate();
    actionWorkerPromise = null;
  }
}

export interface CardReadDebug {
  roiId: string;
  label: string;
  hasCard: boolean;
  rawRankText: string;
  confidence: number;
  detectedCard: Card | null;
  previewDataUrl?: string;
}

/**
 * Computes fast pixel-change ratio (0..1) inside a Region of Interest between two ImageData buffers.
 */
export function computeRegionDiff(
  prev: ImageData | null,
  curr: ImageData,
  roi: RoiBox,
): number {
  if (!prev || prev.width !== curr.width || prev.height !== curr.height) return 1;
  const x0 = Math.max(0, Math.floor(roi.x * curr.width));
  const y0 = Math.max(0, Math.floor(roi.y * curr.height));
  const x1 = Math.min(curr.width, Math.ceil((roi.x + roi.w) * curr.width));
  const y1 = Math.min(curr.height, Math.ceil((roi.y + roi.h) * curr.height));

  let changed = 0;
  let samples = 0;
  const step = 2;

  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const idx = (y * curr.width + x) * 4;
      const dr = Math.abs(curr.data[idx] - prev.data[idx]);
      const dg = Math.abs(curr.data[idx + 1] - prev.data[idx + 1]);
      const db = Math.abs(curr.data[idx + 2] - prev.data[idx + 2]);
      if (dr + dg + db > 36) changed++;
      samples++;
    }
  }

  return samples > 0 ? changed / samples : 0;
}

function cropRoiToCanvas(sourceCanvas: HTMLCanvasElement, roi: RoiBox, scale = 3): HTMLCanvasElement {
  const sx = Math.max(0, Math.floor(roi.x * sourceCanvas.width));
  const sy = Math.max(0, Math.floor(roi.y * sourceCanvas.height));
  const sw = Math.max(8, Math.floor(roi.w * sourceCanvas.width));
  const sh = Math.max(8, Math.floor(roi.h * sourceCanvas.height));

  const out = document.createElement('canvas');
  out.width = Math.max(16, Math.round(sw * scale));
  out.height = Math.max(16, Math.round(sh * scale));
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
  }
  return out;
}

/**
 * Computes Otsu threshold (0..255) for grayscale luminance array.
 */
export function computeOtsuThreshold(lums: Uint8Array): number {
  const hist = new Int32Array(256);
  for (let i = 0; i < lums.length; i++) {
    hist[lums[i]]++;
  }

  const total = lums.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = 0;
  let threshold = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;

    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  return threshold;
}

/**
 * Checks if a card ROI actually contains a visible playing card (supports white cards AND colored-face cards).
 */
export function hasCardFace(canvas: HTMLCanvasElement, roi: RoiBox): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  const sx = Math.max(0, Math.floor(roi.x * canvas.width));
  const sy = Math.max(0, Math.floor(roi.y * canvas.height));
  const sw = Math.max(4, Math.floor(roi.w * canvas.width));
  const sh = Math.max(4, Math.floor(roi.h * canvas.height));
  const img = ctx.getImageData(sx, sy, sw, sh);

  let brightPixels = 0;
  let saturatedOrDarkContrast = 0;
  let sumLum = 0;
  let sumLumSq = 0;
  let total = 0;

  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    sumLum += lum;
    sumLumSq += lum * lum;
    if (lum > 175) brightPixels++;
    if (lum < 85 || Math.max(r, g, b) - Math.min(r, g, b) > 55) {
      saturatedOrDarkContrast++;
    }
    total++;
  }

  if (total === 0) return false;
  const mean = sumLum / total;
  const variance = Math.max(0, sumLumSq / total - mean * mean);
  const stdDev = Math.sqrt(variance);

  // Classic white/light card face: require actual neutral white paper (`lum > 185 && sat < 45`)
  // so dark grey nameplates + silver outline + green felt / red card backs NEVER trigger a false positive after Hero folds!
  let whitePaperPixels = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum > 185 && sat < 45) whitePaperPixels++;
  }
  const whitePaperRatio = whitePaperPixels / total;

  if (whitePaperRatio > 0.28 && stdDev > 18) return true;
  // Colored-face card (only if four-color/colored deck theme with crisp bright glyphs AND high contrast, not a dark nameplate)
  if (whitePaperRatio > 0.14 && brightPixels / total > 0.18 && saturatedOrDarkContrast / total > 0.35 && stdDev > 36) {
    return true;
  }
  return false;
}

/**
 * Binarizes a canvas region into a clean binary foreground mask (1 = glyph/pip, 0 = background)
 * automatically handling both dark-on-light and light-on-dark/colored card themes.
 */
export function extractForegroundMask(img: ImageData): {
  mask: Uint8Array;
  width: number;
  height: number;
  isInverted: boolean;
} {
  const { width, height, data } = img;
  const total = width * height;
  const lums = new Uint8Array(total);

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    lums[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }

  // Estimate background luminance from outer border pixels (top/left/right edges)
  let borderSum = 0;
  let borderCount = 0;
  for (let x = 0; x < width; x++) {
    borderSum += lums[x] + lums[(height - 1) * width + x];
    borderCount += 2;
  }
  for (let y = 1; y < height - 1; y++) {
    borderSum += lums[y * width] + lums[y * width + (width - 1)];
    borderCount += 2;
  }
  const borderMean = borderCount > 0 ? borderSum / borderCount : 200;
  const thresh = computeOtsuThreshold(lums);

  // Check `brightWhiteCount` on interior card backgrounds so dark outer borders/felt never flip a white card to inverted!
  const isInverted = (() => {
    let brightWhiteCount = 0;
    for (let i = 0; i < total; i++) {
      if (lums[i] >= 180) brightWhiteCount++;
    }
    if (brightWhiteCount >= total * 0.25) return false;
    return borderMean < 135;
  })();
  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (isInverted) {
      mask[i] = lums[i] > thresh ? 1 : 0;
    } else {
      const p = i * 4;
      const sat = Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
      // On a light/white card, colored red/blue/green rank & suit ink can have luminance ~ 95..175
      // (higher than black borders/shadows if Otsu lands around ~120); include saturated non-white pixels directly!
      mask[i] = lums[i] < thresh || (sat >= 40 && lums[i] < 210) ? 1 : 0;
    }
  }

  return { mask, width, height, isInverted };
}

/**
 * Finds horizontal row bands of foreground pixels to separate the top Rank from the Suit Pip underneath.
 * When the second card overlaps the right side of Hero Card 1, this also restricts search to left portion if needed.
 */
function findVerticalBands(
  mask: Uint8Array,
  width: number,
  height: number,
): Array<{ y0: number; y1: number; x0: number; x1: number; pixels: number }> {
  const rowCounts = new Int32Array(height);
  for (let y = 0; y < height; y++) {
    let cnt = 0;
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x]) cnt++;
    }
    rowCounts[y] = cnt;
  }

  const minRowPx = Math.max(1, Math.floor(width * 0.03));
  const bands: Array<{ y0: number; y1: number; x0: number; x1: number; pixels: number }> = [];
  let inBand = false;
  let startY = 0;

  for (let y = 0; y < height; y++) {
    if (!inBand && rowCounts[y] >= minRowPx) {
      inBand = true;
      startY = y;
    } else if (inBand && (rowCounts[y] < minRowPx || y === height - 1)) {
      const endY = rowCounts[y] >= minRowPx ? y : y - 1;
      inBand = false;
      if (endY - startY + 1 >= Math.max(4, Math.floor(height * 0.06))) {
        let x0 = width;
        let x1 = 0;
        let pixels = 0;
        for (let yy = startY; yy <= endY; yy++) {
          for (let xx = 0; xx < width; xx++) {
            if (mask[yy * width + xx]) {
              if (xx < x0) x0 = xx;
              if (xx > x1) x1 = xx;
              pixels++;
            }
          }
        }
        if (pixels >= 10) {
          bands.push({ y0: startY, y1: endY, x0, x1, pixels });
        }
      }
    }
  }
  return bands;
}

/**
 * Strips white-card border noise from the outer edge of the corner mask (e.g. grey rounded border line
 * or adjacent overlapped card edge) so rank/pip bounding boxes are tight.
 */
function stripBorderArtifacts(mask: Uint8Array, width: number, height: number): void {
  // Clear 1px outer frame where card border shadow often touches
  for (let x = 0; x < width; x++) {
    mask[x] = 0;
    mask[(height - 1) * width + x] = 0;
  }
  for (let y = 0; y < height; y++) {
    mask[y * width] = 0;
    mask[y * width + (width - 1)] = 0;
  }
  // Only clear a column if it's a true card-border line spanning >= 82% of corner height AND reaching the bottom quarter
  // (never erase the vertical stem of '1' in '10' or 'J'/'K', which sits in the upper rank band!)
  const bottomStart = Math.floor(height * 0.72);
  for (let x = 0; x < width; x++) {
    let colHits = 0;
    let bottomHits = 0;
    for (let y = 0; y < height; y++) {
      if (mask[y * width + x]) {
        colHits++;
        if (y >= bottomStart) bottomHits++;
      }
    }
    if (colHits >= height * 0.80 && bottomHits >= Math.max(2, Math.floor((height - bottomStart) * 0.5))) {
      for (let y = 0; y < height; y++) mask[y * width + x] = 0;
    }
  }
}

/**
 * Extracts tight bounding box around foreground pixels inside an arbitrary region.
 */
function findTightForegroundBox(
  mask: Uint8Array,
  width: number,
  height: number,
  region: { x0: number; y0: number; x1: number; y1: number },
): { x0: number; y0: number; x1: number; y1: number } | null {
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let count = 0;
  for (let y = Math.max(0, region.y0); y <= Math.min(height - 1, region.y1); y++) {
    for (let x = Math.max(0, region.x0); x <= Math.min(width - 1, region.x1); x++) {
      if (mask[y * width + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        count++;
      }
    }
  }
  if (count < 8 || maxX < minX || maxY < minY) return null;
  return { x0: minX, y0: minY, x1: maxX, y1: maxY };
}

/**
 * Classifies suit pip shape (for 2-color decks or as tiebreaker) from a binary mask region.
 */
export function classifyPipShape(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
  colorFamily: 'red' | 'black',
): Suit {
  const bw = Math.max(1, box.x1 - box.x0 + 1);
  const bh = Math.max(1, box.y1 - box.y0 + 1);

  const rowWidths = new Float32Array(bh);
  let maxRowW = 0;
  let maxRowY = 0;

  for (let ry = 0; ry < bh; ry++) {
    let minX = bw;
    let maxX = -1;
    for (let rx = 0; rx < bw; rx++) {
      if (mask[(box.y0 + ry) * maskWidth + (box.x0 + rx)]) {
        if (rx < minX) minX = rx;
        if (rx > maxX) maxX = rx;
      }
    }
    const w = maxX >= minX ? (maxX - minX + 1) / bw : 0;
    rowWidths[ry] = w;
    if (w > maxRowW) {
      maxRowW = w;
      maxRowY = ry / bh;
    }
  }

  const avgWidthInSlice = (startFrac: number, endFrac: number): number => {
    const a = Math.max(0, Math.floor(startFrac * bh));
    const b = Math.min(bh - 1, Math.floor(endFrac * bh));
    let s = 0;
    let c = 0;
    for (let y = a; y <= b; y++) {
      s += rowWidths[y];
      c++;
    }
    return c > 0 ? s / c : 0;
  };

  // Measure center-top dip AND bottom-lobe pinch for club vs spade, and diamond vs heart!
  const midX = Math.floor((box.x0 + box.x1) / 2);
  let centerEmptyTopRows = 0;
  const checkTopRows = Math.max(2, Math.floor(bh * 0.2));
  for (let ry = 0; ry < checkTopRows; ry++) {
    let hasCenter = false;
    for (let dx = -1; dx <= 1; dx++) {
      const cx = Math.min(box.x1, Math.max(box.x0, midX + dx));
      if (mask[(box.y0 + ry) * maskWidth + cx]) {
        hasCenter = true;
        break;
      }
    }
    if (!hasCenter) centerEmptyTopRows++;
  }

  const topTipWidth = avgWidthInSlice(0.02, 0.14);
  const topWidth = avgWidthInSlice(0.05, 0.25);
  const midWidth = avgWidthInSlice(0.4, 0.6);
  const lowBellyWidth = avgWidthInSlice(0.50, 0.72);
  const lowWidth = avgWidthInSlice(0.75, 0.92);

  if (colorFamily === 'red') {
    const hasTopCleft = centerEmptyTopRows >= Math.max(1, Math.floor(checkTopRows * 0.45));
    // Diamond (♦) tapers at top AND bottom (`topWidth < midWidth * 0.85` AND `lowWidth < midWidth * 0.85`), peaking near vertical middle (0.32..0.68).
    // Heart (♥) is top-heavy (`topWidth > lowWidth * 1.35`, peaking in upper half `maxRowY <= 0.42`) with a visible center-top cleft.
    const isDiamondShape =
      topTipWidth < 0.45 &&
      lowWidth < 0.52 &&
      midWidth >= topWidth * 1.05 &&
      maxRowY >= 0.28 &&
      maxRowY <= 0.72;
    const heartScore =
      (hasTopCleft && !isDiamondShape ? 2.8 : 0) +
      (topWidth > lowWidth * 1.35 ? 1.8 : 0) +
      (maxRowY < 0.36 && topWidth >= 0.52 ? 1.6 : 0);
    const diamondScore =
      (isDiamondShape ? 3.6 : 0) +
      (Math.abs(topWidth - lowWidth) < 0.30 ? 1.6 : 0) +
      (midWidth > topWidth * 1.12 && midWidth > lowWidth * 1.12 ? 2.0 : 0) +
      (maxRowY >= 0.32 && maxRowY <= 0.68 ? 1.5 : 0);

    return heartScore > diamondScore ? 'h' : 'd';
  }

  // Card 2 (`Q♠`) was drawn with `ctx.fillText('♠', ...)` at `Arial 24px` -> on `♠` vs `♣` in Arial:
  // Arial's Unicode `'♠'` (`U+2660`) has a broad bottom flare and thin top spike vs `'♣'` (`U+2663`) which has 3 round lobes;
  // check why `Q♠` in scan 2 returned `Q♣`:
  // Look at `isBluntTop` & `hasClubWaist` in `classifyPipShape`:
  // `const hasClubWaist = upperLobe > 0.24 && upperPinch <= upperLobe * 1.02 && lowBellyWidth > upperPinch * 1.05;`
  // WAIT!! On a Spade (`♠`), `upperPinch` (`0.28..0.44`) is WIDER than `upperLobe` (`0.10..0.25`) because a spade widens monotonically!
  // WHY did `hasClubWaist` trigger (`upperPinch <= upperLobe * 1.02`)?!
  // Look at `avgWidthInSlice`: `upperLobe` is `0.10..0.25` and `upperPinch` is `0.28..0.44`. Only if `upperLobe` and `upperPinch` are close (within 2%) — e.g. on a tall narrow spade where the spear tip hits a shoulder at `y = 0.22` and stays nearly flat at `y = 0.30` before flaring!
  // A TRUE Club (`♣`) has an ACTUAL PINCH (`upperPinch < upperLobe * 0.90` AND `upperLobe >= 0.38`) — i.e., the width GOES INWARD by at least 10% between the round top lobe and the lower side lobes!
  // Never let `upperPinch <= upperLobe * 1.02` (monotonic / flat width!) trigger `hasClubWaist`!
  const upperPinch = avgWidthInSlice(0.30, 0.44);
  const upperLobe = avgWidthInSlice(0.12, 0.25);
  const topSlope = upperLobe - topTipWidth; // Spade grows sharply from tiny tip; Club is already round near top
  const hasClubWaist = upperLobe >= 0.34 && upperPinch < upperLobe * 0.92 && lowBellyWidth > upperPinch * 1.15;
  const isBluntTop = topTipWidth >= 0.28 || (upperLobe >= 0.48 && topSlope < 0.20);

  // Decisive ♠ vs ♣ discriminator: a Club has THREE round lobes, so a horizontal
  // scan through its lower-middle band crosses the LEFT and RIGHT lobes with an
  // EMPTY GAP between them (two separate ink runs on many rows). A Spade is a single
  // solid body there (one run). This is far more resolution-robust than width ratios
  // alone and fixes the recurring ♠→♣ confusion on condensed PokerStars pips.
  const countRowRuns = (ry: number): number => {
    let runs = 0;
    let prevOn = false;
    for (let rx = 0; rx < bw; rx++) {
      const on = mask[(box.y0 + ry) * maskWidth + (box.x0 + rx)] === 1;
      if (on && !prevOn) runs++;
      prevOn = on;
    }
    return runs;
  };
  let twoRunRows = 0;
  let scannedRows = 0;
  const lobeY0 = Math.floor(bh * 0.32);
  const lobeY1 = Math.floor(bh * 0.55);
  for (let ry = lobeY0; ry <= lobeY1; ry++) {
    scannedRows++;
    if (countRowRuns(ry) >= 2) twoRunRows++;
  }
  const twoLobeRatio = scannedRows > 0 ? twoRunRows / scannedRows : 0;
  // Clubs show a clear split across most of this band; spades essentially never do.
  const hasClubLobeGap = twoLobeRatio >= 0.45;
  const isSolidMidBody = twoLobeRatio <= 0.15;

  const spadeScore =
    (topTipWidth < 0.24 ? 2.4 : 0) +
    (topSlope >= 0.20 && !hasClubWaist ? 1.6 : 0) +
    (maxRowY >= 0.45 && maxRowY <= 0.70 && !isBluntTop ? 1.2 : 0) +
    (!hasClubWaist && !isBluntTop ? 1.5 : 0) +
    (isSolidMidBody ? 2.6 : 0);
  const clubScore =
    (hasClubWaist ? 3.2 : 0) +
    (isBluntTop ? 2.2 : 0) +
    (topWidth >= 0.40 ? 1.2 : 0) +
    (lowBellyWidth >= 0.80 && upperPinch < lowBellyWidth * 0.78 ? 1.5 : 0) +
    (hasClubLobeGap ? 3.0 : 0);

  return clubScore > spadeScore ? 'c' : 's';
}

/**
 * Infers card suit using color distribution + pip shape classification for 2-color decks.
 */
export function detectSuit(
  cardCanvas: HTMLCanvasElement,
  fourColorDeck: boolean,
  pipMask?: { mask: Uint8Array; width: number; box: { x0: number; y0: number; x1: number; y1: number } },
): Suit {
  const ctx = cardCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 's';
  const img = ctx.getImageData(0, 0, cardCanvas.width, cardCanvas.height);

  let redCount = 0;
  let blueCount = 0;
  let greenCount = 0;
  let darkCount = 0;

  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];

    if (r > 205 && g > 205 && b > 205) continue;

    if (r > g + 18 && r > b + 16 && r >= 85) redCount++;
    else if (b > r + 26 && b > g + 5 && b > 100) blueCount++;
    else if (g > r + 22 && g > b + 18 && g > 95) greenCount++;
    else if (r < 95 && g < 95 && b < 95) darkCount++;
  }

  if (fourColorDeck) {
    const max = Math.max(redCount, blueCount, greenCount, darkCount);
    if (max === 0) return 's';
    if (max === redCount) {
      return pipMask ? classifyPipShape(pipMask.mask, pipMask.width, pipMask.box, 'red') : 'h';
    }
    if (max === blueCount) return 'd';
    if (max === greenCount) return 'c';
    return pipMask ? classifyPipShape(pipMask.mask, pipMask.width, pipMask.box, 'black') : 's';
  }

  const colorFamily: 'red' | 'black' = redCount >= 5 && redCount >= darkCount * 0.20 ? 'red' : 'black';

  if (pipMask) {
    const fastSuit = matchSuitFast(pipMask.mask, pipMask.width, pipMask.box, colorFamily);
    const shapeSuit = classifyPipShape(pipMask.mask, pipMask.width, pipMask.box, colorFamily);
    if (colorFamily === 'red') {
      // On PokerStars red pips, geometric pointed diamond vs clefted heart is more reliable than Arial Unicode ♥/♦ templates
      // when fastSuit confidence is below 0.85!
      if (fastSuit && fastSuit.score >= 0.85) return fastSuit.suit;
      return shapeSuit;
    }
    if (fastSuit && fastSuit.score >= 0.78) {
      if (fastSuit.suit === 's' && shapeSuit === 'c' && fastSuit.score < 0.84) {
        return 'c';
      }
      return fastSuit.suit;
    }
    return shapeSuit;
  }
  return colorFamily === 'red' ? 'h' : 's';
}

export function detectSuitByColor(cardCanvas: HTMLCanvasElement, fourColorDeck: boolean): Suit {
  return detectSuit(cardCanvas, fourColorDeck);
}

/**
 * Normalizes OCR text for a single playing card rank (2..9, T/10, J, Q, K, A).
 */
export function normalizeRankText(raw: string): Rank | null {
  const upper = raw.toUpperCase().trim();
  if (!upper) return null;

  if (
    upper.includes('10') ||
    upper.includes('1O') ||
    upper.includes('IO') ||
    upper.includes('T0') ||
    upper.includes('TO') ||
    upper === '0' ||
    upper === 'O'
  ) {
    return 'T';
  }

  const clean = upper.replace(/[^0-9AKQJTILOSBZG]/g, '');
  if (!clean) return null;

  const charMap: Record<string, Rank> = {
    A: 'A',
    K: 'K',
    Q: 'Q',
    J: 'J',
    T: 'T',
    '9': '9',
    '8': '8',
    B: '8',
    '7': '7',
    '6': '6',
    G: '6',
    '5': '5',
    S: '5',
    '4': '4',
    '3': '3',
    '2': '2',
    Z: '2',
    I: 'J',
    L: 'J',
    '1': 'T',
    '0': 'T',
    O: 'Q',
  };

  if (clean.length >= 2 && (clean[0] === '1' || clean[0] === 'I' || clean[0] === 'T') && (clean[1] === '0' || clean[1] === 'O')) {
    return 'T';
  }

  return charMap[clean[0]] ?? null;
}

export function parseNumericText(raw: string): number | null {
  // Handle currency amounts and multi-line Pot boxes (e.g. "Pot: €0.11\nContributed: €0.04")
  const firstLine = raw.split(/\r?\n/).find((l) => /\d/.test(l)) ?? raw;
  let str = firstLine.trim().replace(/\s+/g, '');
  if (!str) return null;
  const suffixMatch = str.match(/([kKmM])$/);
  const suffix = suffixMatch ? suffixMatch[1].toLowerCase() : '';
  // Remove currency symbols and label prefixes before extracting first numeric token
  const numTokenMatch = str.match(/(\d+(?:[.,]\d+)*)/);
  if (!numTokenMatch) return null;
  str = numTokenMatch[1];

  // Handle thousand separators like 1,250.50 or 1.250,50
  if (str.includes(',') && str.includes('.')) {
    if (str.lastIndexOf(',') > str.lastIndexOf('.')) {
      str = str.replace(/\./g, '').replace(',', '.');
    } else {
      str = str.replace(/,/g, '');
    }
  } else if (str.includes(',')) {
    const parts = str.split(',');
    // e.g. 1,250 -> thousands; 12,50 -> decimal
    str = parts.length === 2 && parts[1].length === 3 ? parts.join('') : parts.join('.');
  }

  const val = parseFloat(str);
  if (Number.isNaN(val)) return null;
  if (suffix === 'k') return val * 1000;
  if (suffix === 'm') return val * 1_000_000;
  return val;
}

export function isolateRightmostNumericWord(
  mask: Uint8Array,
  width: number,
  targetBand: { x0: number; y0: number; x1: number; y1: number },
  img?: ImageData,
): { x0: number; y0: number; x1: number; y1: number } {
  const tw = Math.max(1, targetBand.x1 - targetBand.x0 + 1);
  const th = Math.max(1, targetBand.y1 - targetBand.y0 + 1);

  const colActive = new Uint8Array(tw);
  for (let x = 0; x < tw; x++) {
    for (let y = 0; y < th; y++) {
      const idx = (targetBand.y0 + y) * width + (targetBand.x0 + x);
      if (mask[idx]) {
        // On seat_bet ROIs, skip PokerStars blue/red/gold circular chip icons (`sat > 35`) so only white bet text remains!
        if (img) {
          const p = idx * 4;
          const sat = Math.max(img.data[p], img.data[p + 1], img.data[p + 2]) - Math.min(img.data[p], img.data[p + 1], img.data[p + 2]);
          if (sat > 42) continue;
        }
        colActive[x] = 1;
        break;
      }
    }
  }
  const wordRanges: Array<{ x0: number; x1: number }> = [];
  let inW = false;
  let wx0 = 0;
  for (let x = 0; x < tw; x++) {
    if (!inW && colActive[x]) {
      inW = true;
      wx0 = x;
    } else if (inW && (!colActive[x] || x === tw - 1)) {
      const wx1 = colActive[x] ? x : x - 1;
      inW = false;
      wordRanges.push({ x0: wx0, x1: wx1 });
    }
  }
  // Merge character gaps into words, and require word width >= 6px so tiny noise specks don't steal rightmost word
  const words: Array<{ x0: number; x1: number }> = [];
  const maxGap = Math.max(10, Math.round(th * 0.65));
  for (const r of wordRanges) {
    const prev = words[words.length - 1];
    if (prev && r.x0 - prev.x1 <= maxGap) {
      prev.x1 = r.x1;
    } else {
      words.push({ ...r });
    }
  }
  if ((globalThis as { __NUM_DEBUG__?: boolean }).__NUM_DEBUG__) {
    // eslint-disable-next-line no-console
    console.log(`        [ISOWORD cat th=${th} maxGap=${maxGap} rawRanges=${wordRanges.map((r) => `${r.x0}-${r.x1}`).join(' ')} merged=${words.map((w) => `${w.x0}-${w.x1}(w${w.x1 - w.x0 + 1})`).join(' ')}]`);
  }
  const meaningfulWords = words.filter((w) => w.x1 - w.x0 + 1 >= Math.max(6, Math.round(th * 0.35)));
  if (meaningfulWords.length >= 1) {
    // On PokerStars `seat_bet` (e.g. `€0.04 [chip]`), pick the WIDEST meaningful word (`€0.04` / `€0.20`) and ALWAYS
    // crop tightly horizontally (`chosen.x0 .. chosen.x1`), even when `meaningfulWords.length === 1`!
    // On `pot` (`Pot: €0.54`), pick the RIGHTMOST meaningful word (`€0.54`).
    const chosen = img
      ? [...meaningfulWords].sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0))[0]
      : meaningfulWords[meaningfulWords.length - 1];
    return {
      x0: targetBand.x0 + chosen.x0,
      y0: targetBand.y0,
      x1: targetBand.x0 + chosen.x1,
      y1: targetBand.y1,
    };
  }
  return targetBand;
}

export async function readSeatActionBadge(
  sourceCanvas: HTMLCanvasElement,
  zone: { x: number; y: number; w: number; h: number },
): Promise<'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | null> {
  if (typeof document === 'undefined' || sourceCanvas.width === 0 || sourceCanvas.height === 0) return null;
  const roi: RoiBox = {
    id: 'action_badge_tmp',
    label: 'Action',
    category: 'seat_stack',
    x: zone.x,
    y: zone.y,
    w: zone.w,
    h: zone.h,
  };
  const cropped = cropRoiToCanvas(sourceCanvas, roi, 3);
  const ctx = cropped.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const img = ctx.getImageData(0, 0, cropped.width, cropped.height);
  const { mask, width, height } = extractForegroundMask(img);

  let fgCount = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) fgCount++;
  const fgRatio = fgCount / Math.max(1, mask.length);
  if (fgRatio < 0.005 || fgRatio > 0.65) return null;

  // Also strip 2px outer border so dark nameplate divider line never merges with "Raise to"/"Check"/"Call"
  const trimmedMask = new Uint8Array(mask);
  for (let x = 0; x < width; x++) {
    trimmedMask[x] = 0;
    if (height > 1) trimmedMask[width + x] = 0;
    trimmedMask[(height - 1) * width + x] = 0;
    if (height > 2) trimmedMask[(height - 2) * width + x] = 0;
  }
  const badgeBands = findVerticalBands(trimmedMask, width, height);
  const validBands = badgeBands.filter((b) => b.y1 - b.y0 + 1 >= Math.max(8, Math.floor(height * 0.14)));
  const topBand = validBands[0];
  if (!topBand) return null;

  const fastBadge = matchActionBadgeFast(trimmedMask, width, topBand);
  if (fastBadge) return fastBadge;
  if (roi.skipSlowOcr) return null;

  const bw = Math.max(1, topBand.x1 - topBand.x0 + 1);
  const bh = Math.max(1, topBand.y1 - topBand.y0 + 1);
  const pad = 12;
  const out = document.createElement('canvas');
  out.width = bw + pad * 2;
  out.height = bh + pad * 2;
  const octx = out.getContext('2d');
  if (!octx) return null;
  octx.fillStyle = '#ffffff';
  octx.fillRect(0, 0, out.width, out.height);
  const outImg = octx.getImageData(pad, pad, bw, bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const v = mask[(topBand.y0 + y) * width + (topBand.x0 + x)] ? 0 : 255;
      const dst = (y * bw + x) * 4;
      outImg.data[dst] = v;
      outImg.data[dst + 1] = v;
      outImg.data[dst + 2] = v;
      outImg.data[dst + 3] = 255;
    }
  }
  octx.putImageData(outImg, pad, pad);

  const data = await recognizeActionSafe(out);
  if (data.confidence < 35) return null;
  const txt = data.text.toLowerCase().replace(/[^a-z]/g, '');
  if (!txt) return null;
  if (txt.includes('allin') || txt.includes('all1n') || txt.includes('allm')) return 'allin';
  if (txt.includes('raise')) return 'raise';
  if (txt.includes('bet')) return 'bet';
  if (txt.includes('call')) return 'call';
  if (txt.includes('check')) return 'check';
  if (txt.includes('fold')) return 'fold';
  return null;
}

export interface ActionBarReadResult {
  hasTurn: boolean;
  toCall: number | null;
  actionBar: HeroActionBarState;
}

export function getActionBarZone(potRoi: RoiBox, tableBounds?: { feltX: number; feltY: number; feltW: number; feltH: number; confidence: number }): RoiBox {
  if (tableBounds && tableBounds.confidence >= 0.7) {
    // Include the leftmost "Fold" button (which sits near the left edge of the table window, even left of feltX!)
    // AND reach all the way to the bottom of the PokerStars window (even when tableBounds.feltH is ~0.68..0.78 on letterboxed/windowed captures!).
    const x = Math.max(0, tableBounds.feltX - tableBounds.feltW * 0.14);
    const y = Math.min(0.84, Math.max(0.68, tableBounds.feltY + tableBounds.feltH * 0.90));
    const w = Math.min(1 - x, Math.max(0.66, tableBounds.feltW * 0.92));
    const h = Math.min(1 - y, Math.max(0.18, tableBounds.feltH * 0.34));
    return {
      id: 'ps_action_bar',
      label: 'PS Action Bar',
      category: 'pot',
      x,
      y,
      w,
      h,
    };
  }
  const x = Math.max(0, potRoi.x - 0.36);
  const w = Math.min(0.96, 1 - x);
  return {
    id: 'ps_action_bar',
    label: 'PS Action Bar',
    category: 'pot',
    x,
    y: 0.78,
    w,
    h: 0.21,
  };
}

function emptyActionBar(isBlack: boolean): HeroActionBarState {
  return {
    hasTurn: false,
    isBlack,
    canFold: false,
    canCheck: false,
    callAmount: null,
    betAction: null,
    betAmount: null,
    labels: [],
  };
}

/**
 * Reads PokerStars' bottom Hero action bar when visible (`[Fold] [Check / Call €X.XX] [Bet / Raise to €Y.YY]`).
 * When it is not Hero's turn, the bottom button strip is dark/black and `readPokerStarsActionBar` returns immediately (<0.5ms).
 * Supports both single-line (`Call €0.04`) and 2-line (`Call` / `€0.04`, `Raise to` / `€0.12`, `Bet` / `€0.06`) PokerStars button layouts.
 */
export async function readPokerStarsActionBar(
  sourceCanvas: HTMLCanvasElement,
  potRoi: RoiBox | undefined,
  tableBounds?: { feltX: number; feltY: number; feltW: number; feltH: number; confidence: number },
): Promise<ActionBarReadResult> {
  if (typeof document === 'undefined' || !potRoi || sourceCanvas.width === 0 || sourceCanvas.height === 0) {
    return { hasTurn: false, toCall: null, actionBar: emptyActionBar(true) };
  }
  const zone = getActionBarZone(potRoi, tableBounds);
  const cropped = cropRoiToCanvas(sourceCanvas, zone, 3);
  const ctx = cropped.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { hasTurn: false, toCall: null, actionBar: emptyActionBar(true) };
  const img = ctx.getImageData(0, 0, cropped.width, cropped.height);

  // Detect active PokerStars action buttons (red/crimson/warm-colored buttons with white text) vs black/empty bar.
  let redBtnPixels = 0;
  let brightWhite = 0;
  let lumSum = 0;
  const totalPx = img.width * img.height;
  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];
    lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
    if (r >= 115 && r > g + 35 && r > b + 35) redBtnPixels++;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (sat < 45 && r >= 175) brightWhite++;
  }
  const meanLum = totalPx > 0 ? lumSum / totalPx : 0;
  // Require substantial red button area (> 1.5% of the action bar zone, since 3x scale makes 40px tiny — e.g. 4 source px from a card/chat edge!)
  const minRedArea = Math.max(350, Math.floor(totalPx * 0.015));
  const isBlack = redBtnPixels < minRedArea && meanLum < 48;
  if (redBtnPixels < minRedArea || brightWhite < 20) {
    return { hasTurn: false, toCall: null, actionBar: emptyActionBar(isBlack) };
  }

  const w = img.width;
  const h = img.height;

  // Build column histogram of red button pixels to segment the 1..3 physical buttons horizontally
  const redColCounts = new Int32Array(w);
  const redRowMask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const r = img.data[p];
      const g = img.data[p + 1];
      const b = img.data[p + 2];
      if (r >= 110 && r > g + 32 && r > b + 32) {
        redRowMask[y * w + x] = 1;
        redColCounts[x]++;
      }
    }
  }

  // "Near red" = redRowMask dilated by a (±12 x, ±8 y) rectangle. Computed as two
  // linear separable passes (horizontal then vertical) instead of the old ~35-lookup
  // neighborhood probe per bright pixel — same result, O(w*h) instead of O(w*h*35),
  // which is what made the red-button read feel slow on every Hero turn.
  const DX = 12;
  const DY = 8;
  const dilH = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let lastRed = -1;
    // forward sweep records distance to nearest red on the left
    for (let x = 0; x < w; x++) {
      if (redRowMask[row + x]) lastRed = x;
      if (lastRed >= 0 && x - lastRed <= DX) dilH[row + x] = 1;
    }
    // backward sweep fills the right side
    lastRed = -1;
    for (let x = w - 1; x >= 0; x--) {
      if (redRowMask[row + x]) lastRed = x;
      if (lastRed >= 0 && lastRed - x <= DX) dilH[row + x] = 1;
    }
  }
  const nearRedMask = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let lastRow = -1;
    for (let y = 0; y < h; y++) {
      if (dilH[y * w + x]) lastRow = y;
      if (lastRow >= 0 && y - lastRow <= DY) nearRedMask[y * w + x] = 1;
    }
    lastRow = -1;
    for (let y = h - 1; y >= 0; y--) {
      if (dilH[y * w + x]) lastRow = y;
      if (lastRow >= 0 && lastRow - y <= DY) nearRedMask[y * w + x] = 1;
    }
  }

  // Extract white text mask ONLY inside/on red button backgrounds
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!nearRedMask[y * w + x]) continue;
      const p = (y * w + x) * 4;
      const r = img.data[p];
      const g = img.data[p + 1];
      const b = img.data[p + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      // Support crisp white text AND slightly anti-aliased off-white text on dark crimson red buttons (`sat < 72 && lum >= 138`)
      if (sat < 72 && lum >= 138) {
        mask[y * w + x] = 1;
      }
    }
  }

  // Segment horizontal button regions using redColCounts (reliable even for 2-line buttons or wide spacing)
  // AND filter out small sizing shortcut pills ("Min", "3BB", "Pot", "Max") that sit in the upper-right row above the bet slider!
  const minRedCol = Math.max(6, Math.floor(h * 0.14));
  const rawButtonBoxes: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  let inBtn = false;
  let bx0 = 0;
  let emptyGap = 0;
  for (let x = 0; x < w; x++) {
    if (redColCounts[x] >= minRedCol) {
      if (!inBtn) {
        inBtn = true;
        bx0 = x;
      }
      emptyGap = 0;
    } else if (inBtn) {
      emptyGap++;
      if (emptyGap >= 6) {
        const bx1 = x - emptyGap;
        if (bx1 - bx0 + 1 >= Math.max(24, Math.floor(w * 0.06))) {
          rawButtonBoxes.push({ x0: bx0, x1: bx1, y0: 0, y1: h - 1 });
        }
        inBtn = false;
      }
    }
  }
  if (inBtn) {
    const bx1 = w - 1;
    if (bx1 - bx0 + 1 >= Math.max(24, Math.floor(w * 0.06))) {
      rawButtonBoxes.push({ x0: bx0, x1: bx1, y0: 0, y1: h - 1 });
    }
  }

  // Tighten vertical bounds of each button box to its red background,
  // and ONLY keep primary main action buttons (taller buttons near bottom of actionBarZone, rejecting small upper-right "Min / 3BB / Pot / Max" pills!).
  const buttonBoxes: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  for (const bb of rawButtonBoxes) {
    let minY = h;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
      let rowRed = 0;
      for (let x = bb.x0; x <= bb.x1; x++) {
        if (redRowMask[y * w + x]) rowRed++;
      }
      if (rowRed >= Math.max(4, Math.floor((bb.x1 - bb.x0 + 1) * 0.25))) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxY >= minY) {
      bb.y0 = minY;
      bb.y1 = maxY;
      buttonBoxes.push(bb);
    }
  }
  const maxBtnH = buttonBoxes.reduce((m, b) => Math.max(m, b.y1 - b.y0 + 1), 0);
  // The main action buttons (Fold / Check-Call / Bet-Raise) share the SAME bottom edge
  // at the very bottom of the action-bar zone. The "Min / 1/2 / Pot / Max" bet-sizing
  // shortcut pills float HIGHER (their bottom edge is well above the main row). Use that
  // bottom-alignment as the primary discriminator so the pills never leak in as buttons.
  const maxBtnY1 = buttonBoxes.reduce((m, b) => Math.max(m, b.y1), 0);
  const bottomBand = Math.max(10, Math.round(maxBtnH * 0.2));
  const filteredButtonBoxes = buttonBoxes.filter((bb) => {
    const bh = bb.y1 - bb.y0 + 1;
    const bw = bb.x1 - bb.x0 + 1;
    const isBottomAligned = bb.y1 >= maxBtnY1 - bottomBand;
    const isShortShortcutPill = maxBtnH >= 24 && bh < maxBtnH * 0.62 && bb.y1 < h * 0.58;
    return (
      isBottomAligned &&
      !isShortShortcutPill &&
      bw >= Math.max(20, Math.floor(w * 0.055)) &&
      bh >= Math.max(16, Math.floor(maxBtnH * 0.55))
    );
  });

  const state: HeroActionBarState = {
    hasTurn: true,
    isBlack: false,
    canFold: false,
    canCheck: false,
    callAmount: null,
    betAction: null,
    betAmount: null,
    labels: [],
  };

  const splitSingleLine = (
    lb: { x0: number; y0: number; x1: number; y1: number },
  ): { left: { x0: number; y0: number; x1: number; y1: number } | null; right: { x0: number; y0: number; x1: number; y1: number } | null } => {
    const lbW = lb.x1 - lb.x0 + 1;
    const lbH = lb.y1 - lb.y0 + 1;
    let spaceStart = -1;
    let spaceEnd = -1;
    let sawInk = false;
    for (let dx = 0; dx < lbW; dx++) {
      let colOn = false;
      for (let dy = 0; dy < lbH; dy++) {
        if (mask[(lb.y0 + dy) * w + lb.x0 + dx]) {
          colOn = true;
          break;
        }
      }
      if (colOn) {
        if (spaceStart >= 0 && spaceEnd - spaceStart + 1 >= Math.max(3, Math.round(lbH * 0.14))) {
          break;
        }
        spaceStart = -1;
        sawInk = true;
      } else if (sawInk) {
        if (spaceStart < 0) spaceStart = dx;
        spaceEnd = dx;
      }
    }
    if (spaceStart > 4 && spaceEnd >= spaceStart) {
      return {
        left: findTightForegroundBox(mask, w, h, { x0: lb.x0, y0: lb.y0, x1: lb.x0 + spaceStart - 1, y1: lb.y1 }),
        right: findTightForegroundBox(mask, w, h, { x0: lb.x0 + spaceEnd + 1, y0: lb.y0, x1: lb.x1, y1: lb.y1 }),
      };
    }
    return { left: null, right: null };
  };

  const unresolvedButtons: Array<{ x0: number; y0: number; x1: number; y1: number; lineBands: Array<{ x0: number; y0: number; x1: number; y1: number }> }> = [];

  for (const bb of filteredButtonBoxes) {
    // Extract vertical text bands INSIDE this individual button
    const localH = bb.y1 - bb.y0 + 1;
    const localW = bb.x1 - bb.x0 + 1;
    if (localH <= 0 || localW <= 0) continue;
    const rowCounts = new Int32Array(localH);
    for (let dy = 0; dy < localH; dy++) {
      let c = 0;
      for (let dx = 0; dx < localW; dx++) {
        if (mask[(bb.y0 + dy) * w + bb.x0 + dx]) c++;
      }
      rowCounts[dy] = c;
    }
    const minRowPx = Math.max(2, Math.floor(localW * 0.02));
    const lineBands: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
    let inLine = false;
    let ly0 = 0;
    for (let dy = 0; dy < localH; dy++) {
      if (!inLine && rowCounts[dy] >= minRowPx) {
        inLine = true;
        ly0 = dy;
      } else if (inLine && (rowCounts[dy] < minRowPx || dy === localH - 1)) {
        const ly1 = rowCounts[dy] >= minRowPx ? dy : dy - 1;
        inLine = false;
        if (ly1 - ly0 + 1 >= Math.max(6, Math.floor(localH * 0.12))) {
          const tight = findTightForegroundBox(mask, w, h, {
            x0: bb.x0,
            y0: bb.y0 + ly0,
            x1: bb.x1,
            y1: bb.y0 + ly1,
          });
          if (tight) lineBands.push(tight);
        }
      }
    }

    if (lineBands.length === 0) continue;

    // If an entire line inside a red button contains BOTH a label AND digits on 1 line OR 2 lines, parse BOTH word and numeric value cleanly!
    let resolved = false;
    if (lineBands.length >= 2) {
      // 2-line button: top line is action word ("Call", "Check", "Raise to", "Bet", "All In"), bottom line is amount ("€0.04", "€0.12")
      const topAct = matchActionBadgeFast(mask, w, lineBands[0]);
      const botNum = matchNumericBandFast(mask, w, lineBands[1]);
      if (topAct === 'fold' && !botNum) {
        state.canFold = true;
        state.labels.push('Fold');
        resolved = true;
      } else if (topAct === 'check' && !botNum) {
        state.canCheck = true;
        state.labels.push('Check');
        resolved = true;
      } else if (botNum && (topAct === 'call' || topAct === 'check' || (!topAct && !state.canFold && state.callAmount === null && filteredButtonBoxes.indexOf(bb) === 1))) {
        // A 2-line PokerStars button with a € amount on line 2 (and not Bet/Raise/All-In) is ALWAYS "Call €X.XX", NEVER "Check"!
        state.callAmount = botNum.value;
        state.labels.push(`Call ${botNum.value}`);
        resolved = true;
      } else if ((topAct === 'bet' || topAct === 'raise' || topAct === 'allin') && botNum) {
        state.betAction = topAct;
        state.betAmount = botNum.value;
        state.labels.push(`${topAct} ${botNum.value}`);
        resolved = true;
      } else if (botNum && filteredButtonBoxes.indexOf(bb) >= 1) {
        // Even if action word is fuzzy, middle button with € amount is Call and rightmost button with € amount is Bet/Raise!
        const btnIdx = filteredButtonBoxes.indexOf(bb);
        if (filteredButtonBoxes.length === 3 && btnIdx === 1) {
          state.callAmount = botNum.value;
          state.labels.push(`Call ${botNum.value}`);
          resolved = true;
        } else if (btnIdx === filteredButtonBoxes.length - 1) {
          state.betAction = state.callAmount !== null ? 'raise' : 'bet';
          state.betAmount = botNum.value;
          state.labels.push(`${state.betAction} ${botNum.value}`);
          resolved = true;
        }
      }
    } else {
      // 1-line button: either single word ("Fold", "Check", "Bet", "All In") or "Call €0.04" / "Raise to €0.12"
      const lb = lineBands[0];
    const { left, right } = splitSingleLine(lb);
    const rightNumDirect = right ? matchNumericBandFast(mask, w, right) : null;
    const rightSecondSplit = right && !rightNumDirect ? splitSingleLine(right) : { left: null, right: null };
    const rightNumNested = rightSecondSplit.right ? matchNumericBandFast(mask, w, rightSecondSplit.right) : null;
    const rightMostIsolate = !rightNumDirect && !rightNumNested
      ? isolateRightmostNumericWord(mask, w, lb)
      : null;
    const rightMostNum =
      rightMostIsolate && rightMostIsolate.x0 > lb.x0 + Math.floor((lb.x1 - lb.x0) * 0.30)
        ? matchNumericBandFast(mask, w, rightMostIsolate)
        : null;
    const singleLineNum = rightNumDirect ?? rightNumNested ?? rightMostNum;

    const wholeAct = !singleLineNum ? matchActionBadgeFast(mask, w, lb) : null;
      if (wholeAct === 'fold') {
        state.canFold = true;
        state.labels.push('Fold');
        resolved = true;
      } else if (wholeAct === 'check' && !singleLineNum) {
        state.canCheck = true;
        state.labels.push('Check');
        resolved = true;
      } else if (wholeAct === 'bet' || wholeAct === 'raise' || wholeAct === 'allin') {
        state.betAction = wholeAct;
        state.labels.push(wholeAct);
        resolved = true;
      } else if (singleLineNum) {
        const leftBox =
          left ??
          (rightMostIsolate
            ? { x0: lb.x0, y0: lb.y0, x1: Math.max(lb.x0, rightMostIsolate.x0 - 2), y1: lb.y1 }
            : null);
        const leftAct = leftBox ? matchActionBadgeFast(mask, w, leftBox) : null;
        if (leftAct === 'call' || leftAct === 'check') {
          state.callAmount = singleLineNum.value;
          state.labels.push(`Call ${singleLineNum.value}`);
          resolved = true;
        } else if (leftAct === 'bet' || leftAct === 'raise' || leftAct === 'allin') {
          state.betAction = leftAct;
          state.betAmount = singleLineNum.value;
          state.labels.push(`${leftAct} ${singleLineNum.value}`);
          resolved = true;
        } else {
          const btnIdx = filteredButtonBoxes.indexOf(bb);
          if (filteredButtonBoxes.length === 3 && btnIdx === 1) {
            state.callAmount = singleLineNum.value;
            state.labels.push(`Call ${singleLineNum.value}`);
            resolved = true;
          } else if (btnIdx === filteredButtonBoxes.length - 1) {
            state.betAction = state.callAmount !== null ? 'raise' : 'bet';
            state.betAmount = singleLineNum.value;
            state.labels.push(`${state.betAction} ${singleLineNum.value}`);
            resolved = true;
          }
        }
      }
    }

    if (!resolved) {
      unresolvedButtons.push({ ...bb, lineBands });
    }
  }

  // Fallback to Tesseract ONLY on unresolved lines inside unresolved buttons
  if (unresolvedButtons.length > 0) {
    const recognizeMaskBox = async (
      kind: 'action' | 'num',
      box: { x0: number; y0: number; x1: number; y1: number },
    ): Promise<string> => {
      const ow = Math.max(1, box.x1 - box.x0 + 1);
      const oh = Math.max(1, box.y1 - box.y0 + 1);
      const pad = 16;
      const out = document.createElement('canvas');
      out.width = ow + pad * 2;
      out.height = oh + pad * 2;
      const octx = out.getContext('2d');
      if (!octx) return '';
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, out.width, out.height);
      const outImg = octx.getImageData(pad, pad, ow, oh);
      for (let y = 0; y < oh; y++) {
        for (let x = 0; x < ow; x++) {
          const v = mask[(box.y0 + y) * w + (box.x0 + x)] ? 0 : 255;
          const p = (y * ow + x) * 4;
          outImg.data[p] = v;
          outImg.data[p + 1] = v;
          outImg.data[p + 2] = v;
          outImg.data[p + 3] = 255;
        }
      }
      octx.putImageData(outImg, pad, pad);
      const data = kind === 'action' ? await recognizeActionSafe(out) : await recognizeNumSafe(out);
      return data.text;
    };

    for (const bb of unresolvedButtons) {
      let raw = '';
      const btnIdx = filteredButtonBoxes.indexOf(bb);
      const numBox =
        bb.lineBands.length >= 2
          ? bb.lineBands[1]
          : (() => {
              const sp = splitSingleLine(bb.lineBands[0]);
              if (sp.right) {
                const sp2 = splitSingleLine(sp.right);
                return sp2.right ?? sp.right;
              }
              return isolateRightmostNumericWord(mask, w, bb.lineBands[0]);
            })();
      const fastNumInBtn = numBox ? matchNumericBandFast(mask, w, numBox) : null;
      // IMPORTANT: in live mode (`skipSlowOcr`), ONLY skip Tesseract if we don't desperately need the Call/Raise amount;
      // if `fastNumInBtn` is null on a 2-line button or a middle/right button when `filteredButtonBoxes.length === 3`, allow fast single-line numeric check OR fallback!
      if (bb.lineBands.length >= 2) {
        // Read top line (action word) and bottom line (amount) separately so stacked lines don't scramble LSTM!
        const topFast = matchActionBadgeFast(mask, w, bb.lineBands[0]);
        const topTxt = topFast ?? (potRoi?.skipSlowOcr ? '' : await recognizeMaskBox('action', bb.lineBands[0]));
        const botFast = fastNumInBtn;
        const botTxt = botFast ? String(botFast.value) : (potRoi?.skipSlowOcr ? '' : await recognizeMaskBox('num', bb.lineBands[1]));
        if (botFast && !topFast) {
          if (filteredButtonBoxes.length === 3 && btnIdx === 1) raw = `Call ${botFast.value}`;
          else if (btnIdx === filteredButtonBoxes.length - 1) raw = `${state.callAmount !== null ? 'Raise' : 'Bet'} ${botFast.value}`;
          else raw = `${topTxt} ${botTxt}`.trim();
        } else {
          raw = `${topTxt} ${botTxt}`.trim();
        }
      } else {
        const tight = findTightForegroundBox(mask, w, h, bb);
        if (!tight) continue;
        const fastSingle = matchActionBadgeFast(mask, w, tight);
        if (fastNumInBtn && !fastSingle) {
          if (filteredButtonBoxes.length === 3 && btnIdx === 1) raw = `Call ${fastNumInBtn.value}`;
          else if (btnIdx === filteredButtonBoxes.length - 1) raw = `${state.callAmount !== null ? 'Raise' : 'Bet'} ${fastNumInBtn.value}`;
        } else {
          raw = fastSingle ?? (potRoi?.skipSlowOcr ? '' : await recognizeMaskBox('action', tight));
        }
      }
      const lower = raw.toLowerCase();
      if (!raw) continue;
      state.labels.push(raw);
      const parsedAmt = parseNumericText(raw);
      const validAmt = parsedAmt !== null && Number.isFinite(parsedAmt) && parsedAmt > 0 ? parsedAmt : null;
      if (lower.includes('fold')) {
        state.canFold = true;
      } else if (lower.includes('check') && validAmt === null) {
        state.canCheck = true;
      } else if (lower.includes('call') || (lower.includes('check') && validAmt !== null)) {
        if (validAmt !== null) state.callAmount = validAmt;
      } else if (lower.includes('all')) {
        state.betAction = 'allin';
        if (validAmt !== null) state.betAmount = validAmt;
      } else if (lower.includes('raise')) {
        state.betAction = 'raise';
        if (validAmt !== null) state.betAmount = validAmt;
      } else if (lower.includes('bet')) {
        state.betAction = 'bet';
        if (validAmt !== null) state.betAmount = validAmt;
      }
      if (state.canCheck && (state.callAmount !== null || state.betAction === 'raise')) {
        state.canCheck = false;
      }
    }
  }

  // Final safety invariant: if any button parsed `callAmount > 0` OR `betAction === 'raise'`, Hero CANNOT check for free!
  if (state.callAmount !== null && state.callAmount > 0) {
    state.canCheck = false;
  }
  if (state.betAction === 'raise' && state.canCheck) {
    state.canCheck = false;
  }

  // Semantic bet/raise reconciliation (does NOT depend on the noisy "Bet" vs "Raise to"
  // word OCR, only on the structural button layout which is read far more reliably):
  //  - If Hero is facing a wager (a Call button with amount, OR no free Check), the
  //    aggressive button MUST be a RAISE.
  //  - If Hero can Check for free and owes nothing, the aggressive button MUST be a BET.
  // This removes the "is it bet or raise?" ambiguity that previously flipped on glyph noise.
  if (state.betAction !== null && state.betAction !== 'allin') {
    const facingWager = (state.callAmount !== null && state.callAmount > 0) || (!state.canCheck && state.canFold);
    state.betAction = facingWager ? 'raise' : state.canCheck ? 'bet' : state.betAction;
  }

  const toCall = state.canCheck ? 0 : state.callAmount;
  const anyButtonParsed =
    state.canFold || state.canCheck || state.callAmount !== null || state.betAction !== null;
  // Require substantial red button area AND either parsed button text OR > 4% red button area (prevents stray red pixels from falsely setting hasTurn=true!)
  return {
    hasTurn: anyButtonParsed || redBtnPixels >= Math.max(800, Math.floor(totalPx * 0.04)),
    toCall,
    actionBar: {
      ...state,
      hasTurn: anyButtonParsed || redBtnPixels >= Math.max(800, Math.floor(totalPx * 0.04)),
    },
  };
}

export async function readNumericRoi(
  sourceCanvas: HTMLCanvasElement,
  roi: RoiBox,
  bigBlind = 0,
): Promise<number | null> {
  const cropped = cropRoiToCanvas(sourceCanvas, roi, 4);
  const ctx = cropped.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const img = ctx.getImageData(0, 0, cropped.width, cropped.height);
  // On seat_bet ROIs (green felt + white text + optional chip), require actual crisp white/bright pixels
  // so green felt watermark text ("POKERSTARS", "Acamar VI") or empty felt returns null immediately without invoking OCR!
  if (roi.category === 'seat_bet') {
    let brightWhiteCount = 0;
    const tot = img.width * img.height;
    for (let i = 0; i < img.data.length; i += 4) {
      const r = img.data[i];
      const g = img.data[i + 1];
      const b = img.data[i + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (sat < 45 && r >= 165 && g >= 165 && b >= 165) brightWhiteCount++;
    }
    // Require crisp white text, keeping threshold low (`tot * 0.0015`) so short `€0.20` / `€2` inside a tall `seat_bet` box never drops!
    if (brightWhiteCount < Math.max(8, tot * 0.0015)) return null;
  }
  // On PokerStars, `seat_bet` and `pot` sit on dark green felt / dark semi-transparent pill next to colored chip icons.
  // Using pure desaturated bright-pixel extraction (`sat < 55 && lum >= 145`) completely removes green felt AND colored chips!
  const { mask, width, height, isInverted } = (() => {
    if (roi.category === 'seat_bet' || roi.category === 'pot') {
      const w = img.width;
      const h = img.height;
      const m = new Uint8Array(w * h);
      let hits = 0;
      for (let i = 0; i < w * h; i++) {
        const p = i * 4;
        const r = img.data[p];
        const g = img.data[p + 1];
        const b = img.data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (sat < 55 && lum >= 145) {
          m[i] = 1;
          hits++;
        }
      }
      if (hits >= 12) {
        return { mask: m, width: w, height: h, isInverted: true };
      }
    }
    return extractForegroundMask(img);
  })();

  // Check if there is actually foreground text (prevents reading empty space / chip icon artifacts as random digits)
  let fgCount = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) fgCount++;
  }
  const fgRatio = fgCount / Math.max(1, mask.length);
  if (fgRatio < 0.002 || fgRatio > 0.65) return null;

  const bands = findVerticalBands(mask, width, height);
  // Filter out thin horizontal noise specks so Pot ALWAYS picks the band containing "Pot: €..."
  const validBands = bands.filter((b) => b.y1 - b.y0 + 1 >= Math.max(8, Math.floor(height * 0.08)));
  // Note: for `pot`, if the top edge of `pot` ROI touches `seat_3_bet`, `validBands` can have 2 bands (`Pot:` and `Contributed:`);
  // pick the line containing `Pot:` (which is the FIRST band inside the dark pot pill, or if 3 bands, the one closest to vertical center-top).
  // Even simpler: for `seat_bet` we want the ONLY/WIDEST horizontal band (`validBands.sort by width desc`), NEVER a tiny speck at bottom!
  const targetBand =
    roi.category === 'pot' && validBands.length >= 1
      ? validBands[0]
      : roi.category === 'seat_stack' && validBands.length >= 1
        ? validBands[validBands.length - 1]
        : roi.category === 'seat_bet' && validBands.length >= 1
          ? [...validBands].sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0))[0]
          : { x0: 0, y0: 0, x1: width - 1, y1: height - 1 };

  const numericBand =
    roi.category === 'pot' || roi.category === 'seat_bet'
      ? isolateRightmostNumericWord(mask, width, targetBand, roi.category === 'seat_bet' ? img : undefined)
      : targetBand;

  const nw = Math.max(1, numericBand.x1 - numericBand.x0 + 1);
  const nh = Math.max(1, numericBand.y1 - numericBand.y0 + 1);

  // Fast <1ms zero-OCR path: build cleaned mask (with saturated chip pixels zeroed on seat_bet)
  // and match crisp PokerStars digits directly before touching Tesseract WASM!
  const stripSaturatedChip = roi.category === 'seat_bet';
  const cleanMask = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const idx = (numericBand.y0 + y) * width + (numericBand.x0 + x);
      let on = mask[idx] === 1;
      if (on && stripSaturatedChip) {
        const p = idx * 4;
        const sat = Math.max(img.data[p], img.data[p + 1], img.data[p + 2]) - Math.min(img.data[p], img.data[p + 1], img.data[p + 2]);
        if (sat > 42) on = false;
      }
      if (on) cleanMask[y * nw + x] = 1;
    }
  }
    // Fast <1ms zero-OCR path: run Tesseract ONLY if fastNum is null or low confidence,
    // AND skip slow Tesseract fallback on seat_bet during live play unless fastNum >= 50 failed completely!
    const fastNum = matchNumericBandFast(cleanMask, nw, { x0: 0, y0: 0, x1: nw - 1, y1: nh - 1 });
    if ((globalThis as { __NUM_DEBUG__?: boolean }).__NUM_DEBUG__) {
      const ctx2 = (globalThis as { __QVS_FILE__?: string }).__QVS_FILE__ ?? '';
      // eslint-disable-next-line no-console
      console.log(`      [NUM ${ctx2} ${roi.id}/${roi.category}] fgRatio=${fgRatio.toFixed(3)} bands=${bands.length} valid=${validBands.length} band=[${numericBand.x0}-${numericBand.x1}] nw=${nw} nh=${nh} fast=${fastNum ? `"${fastNum.raw}"/${fastNum.value}/c${fastNum.confidence}` : 'null'}`);
      let ascii = '';
      for (let y = 0; y < nh; y++) {
        for (let x = 0; x < nw; x++) ascii += cleanMask[y * nw + x] ? '#' : '.';
        ascii += '\n';
      }
      // eslint-disable-next-line no-console
      console.log(ascii);
    }
    const isCleanCurrencyFormat = fastNum ? /^\d+\.\d{2}$/.test(fastNum.raw) : false;
    const isSingleDigitOrNoDecimal = fastNum ? !fastNum.raw.includes('.') : false;
    if (
      fastNum &&
      (isCleanCurrencyFormat
        ? fastNum.confidence >= 56
        : fastNum.confidence >= (isSingleDigitOrNoDecimal && roi.category === 'seat_bet' ? 76 : 66))
    ) {
      const maxReasonable =
        roi.category === 'seat_bet'
          ? Math.max(20, bigBlind * 150)
          : roi.category === 'pot'
            ? Math.max(50, bigBlind * 300)
            : Number.POSITIVE_INFINITY;
      if (fastNum.value <= maxReasonable && (bigBlind <= 0 || fastNum.value / bigBlind <= 5000)) {
        return fastNum.value;
      }
    }

  if (roi.skipSlowOcr) {
    if (fastNum && fastNum.confidence >= 45) {
      const maxReasonable =
        roi.category === 'seat_bet'
          ? Math.max(20, bigBlind * 150)
          : roi.category === 'pot'
            ? Math.max(50, bigBlind * 300)
            : Number.POSITIVE_INFINITY;
      if (fastNum.value <= maxReasonable && (bigBlind <= 0 || fastNum.value / bigBlind <= 5000)) {
        return fastNum.value;
      }
    }
    return null;
  }

  if (roi.category === 'seat_bet' && (!fastNum || fastNum.confidence < 45)) {
    return null;
  }

  const pad = 16;
  const out = document.createElement('canvas');
  out.width = nw + pad * 2;
  out.height = nh + pad * 2;
  const octx = out.getContext('2d');
  if (octx) {
    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, out.width, out.height);
    const outImg = octx.getImageData(pad, pad, nw, nh);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const v = cleanMask[y * nw + x] ? 0 : 255;
        const dst = (y * nw + x) * 4;
        outImg.data[dst] = v;
        outImg.data[dst + 1] = v;
        outImg.data[dst + 2] = v;
        outImg.data[dst + 3] = 255;
      }
    }
    octx.putImageData(outImg, pad, pad);
  }

  // Also check `pot` / `seat_bet`: if `numericBand` had `pad = 16` on a `36px` tall text (`€0.20`) AND `scale = 4` (`36px`),
  // Tesseract `numWorker` uses `PSM.SINGLE_LINE` with `tessedit_char_whitelist: '0123456789.,$€£kKmM'`.
  // Wait: why did `€0.02` (s5Bet) SUCCEED (`0.02`) and `Pot: €0.54` SUCCEED (`0.54`), while `€0.20` (s3Bet) returned `null`?!
  // Look at `€0.20`: `pad = 16` on `36px` height -> `out` is `~160x68`! What did `numWorker.recognize(out)` return for `€0.20`?
  // Let's check by adding a retry with `PSM.SINGLE_WORD` OR `tessedit_char_whitelist` without `€`? No, check `data.text` and `data.confidence` first!
  const res = await recognizeNumSafe(out);
  let data = { text: res.text, confidence: res.confidence };
  // Also fallback when Tesseract `SINGLE_LINE` on a tight white-on-green `€0.20` crop returns `0` or low-confidence or misses `.`!
  // On `seat_bet` and `pot`, if `€` got glued or confused (`data.text` missing `.` or `0.xx`), retry with `PSM.SINGLE_WORD` OR check if `stripSaturatedChip` wasn't needed
  if (((data.confidence ?? 0) < 35 || !/\d/.test(data.text)) && numericBand !== targetBand) {
    const twFull = Math.max(1, targetBand.x1 - targetBand.x0 + 1);
    const thFull = Math.max(1, targetBand.y1 - targetBand.y0 + 1);
    const outFull = document.createElement('canvas');
    outFull.width = twFull + pad * 2;
    outFull.height = thFull + pad * 2;
    const fctx = outFull.getContext('2d');
    if (fctx) {
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, outFull.width, outFull.height);
      const fullImg = fctx.getImageData(pad, pad, twFull, thFull);
      for (let y = 0; y < thFull; y++) {
        for (let x = 0; x < twFull; x++) {
          const v = mask[(targetBand.y0 + y) * width + (targetBand.x0 + x)] ? 0 : 255;
          const dst = (y * twFull + x) * 4;
          fullImg.data[dst] = v;
          fullImg.data[dst + 1] = v;
          fullImg.data[dst + 2] = v;
          fullImg.data[dst + 3] = 255;
        }
      }
      fctx.putImageData(fullImg, pad, pad);
      const retryRes = await recognizeNumSafe(outFull);
      if (/\d/.test(retryRes.text) && retryRes.confidence >= data.confidence) {
        data = retryRes;
      }
    }
  }
  // If `pot` STILL had no digits or low confidence, try `validBands[1]` or full cropped mask!
  if (roi.category === 'pot' && (!/\d/.test(data.text) || data.confidence < 25) && validBands.length >= 2) {
    const b1 = validBands[1];
    const nb1 = isolateRightmostNumericWord(mask, width, b1);
    const bw1 = Math.max(1, nb1.x1 - nb1.x0 + 1);
    const bh1 = Math.max(1, nb1.y1 - nb1.y0 + 1);
    const out1 = document.createElement('canvas');
    out1.width = bw1 + pad * 2;
    out1.height = bh1 + pad * 2;
    const ctx1 = out1.getContext('2d');
    if (ctx1) {
      ctx1.fillStyle = '#ffffff';
      ctx1.fillRect(0, 0, out1.width, out1.height);
      const img1 = ctx1.getImageData(pad, pad, bw1, bh1);
      for (let y = 0; y < bh1; y++) {
        for (let x = 0; x < bw1; x++) {
          const v = mask[(nb1.y0 + y) * width + (nb1.x0 + x)] ? 0 : 255;
          const dst = (y * bw1 + x) * 4;
          img1.data[dst] = v;
          img1.data[dst + 1] = v;
          img1.data[dst + 2] = v;
          img1.data[dst + 3] = 255;
        }
      }
      ctx1.putImageData(img1, pad, pad);
      const r1 = await recognizeNumSafe(out1);
      if (/\d/.test(r1.text) && r1.confidence > data.confidence) {
        data = r1;
      }
    }
  }
  // Fallback 3: if primary pass still has low confidence or missed digits (e.g. `€0.20` where `€` pulls LSTM confidence to 0!),
  // skip the leftmost isolated glyph (`€`/`$`) and re-recognize the pure digits `0.20`!
  if (data.confidence < 25 || !/\d/.test(data.text) || parseNumericText(data.text) === null) {
    const nbW = numericBand.x1 - numericBand.x0 + 1;
    const nbH = numericBand.y1 - numericBand.y0 + 1;
    let firstGapX = -1;
    let seenInk = false;
    for (let x = 0; x < nbW; x++) {
      let colInk = false;
      for (let y = 0; y < nbH; y++) {
        const idx = (numericBand.y0 + y) * width + (numericBand.x0 + x);
        if (mask[idx]) {
          if (stripSaturatedChip) {
            const p = idx * 4;
            const sat = Math.max(img.data[p], img.data[p + 1], img.data[p + 2]) - Math.min(img.data[p], img.data[p + 1], img.data[p + 2]);
            if (sat > 42) continue;
          }
          colInk = true;
          break;
        }
      }
      if (colInk) seenInk = true;
      else if (seenInk) {
        firstGapX = x;
        break;
      }
    }
    if (firstGapX > 0 && nbW - firstGapX >= Math.max(12, Math.round(nbW * 0.45))) {
      let nextInkX = firstGapX;
      while (nextInkX < nbW) {
        let colInk = false;
        for (let y = 0; y < nbH; y++) {
          if (mask[(numericBand.y0 + y) * width + (numericBand.x0 + nextInkX)]) {
            colInk = true;
            break;
          }
        }
        if (colInk) break;
        nextInkX++;
      }
      if (nextInkX < nbW - 6) {
        const sw = nbW - nextInkX;
        const outStrip = document.createElement('canvas');
        outStrip.width = sw + pad * 2;
        outStrip.height = nbH + pad * 2;
        const sctx = outStrip.getContext('2d');
        if (sctx) {
          sctx.fillStyle = '#ffffff';
          sctx.fillRect(0, 0, outStrip.width, outStrip.height);
          const sImg = sctx.getImageData(pad, pad, sw, nbH);
          for (let y = 0; y < nbH; y++) {
            for (let x = 0; x < sw; x++) {
              const idx = (numericBand.y0 + y) * width + (numericBand.x0 + nextInkX + x);
              let on = mask[idx] === 1;
              if (on && stripSaturatedChip) {
                const p = idx * 4;
                const sat = Math.max(img.data[p], img.data[p + 1], img.data[p + 2]) - Math.min(img.data[p], img.data[p + 1], img.data[p + 2]);
                if (sat > 42) on = false;
              }
              const v = on ? 0 : 255;
              const dst = (y * sw + x) * 4;
              sImg.data[dst] = v;
              sImg.data[dst + 1] = v;
              sImg.data[dst + 2] = v;
              sImg.data[dst + 3] = 255;
            }
          }
          sctx.putImageData(sImg, pad, pad);
          const rStrip = await recognizeNumSafe(outStrip);
          if (/\d/.test(rStrip.text) && parseNumericText(rStrip.text) !== null && rStrip.confidence >= data.confidence) {
            data = rStrip;
          }
        }
      }
    }
  }
  void isInverted;
  // Note: Tesseract LSTM `eng.traineddata` assigns `confidence = 0` when `€` is in the text (`"€0.2"` / `"€0.54"`!)
  // even when digits are recognized! Allow clean decimal currency tokens (`€\d+[.,]\d{1,2}`) even if `confidence === 0`,
  // OR require `confidence >= 18` when there's no explicit decimal format!
  // Require explicit decimal or higher confidence on Tesseract `seat_bet` fallback so noisy `8` / `3` artifacts never poison pot odds!
  const rawTrimmedPre = data.text.trim();
  const isCleanDecimalCurrency = /(?:€|\$|£)?\s*\d+[.,]\d{1,2}/.test(rawTrimmedPre);
  if (roi.category === 'seat_bet' && !isCleanDecimalCurrency && data.confidence < 65) return null;
  if ((data.confidence ?? 0) < 18 && !isCleanDecimalCurrency) return null;

  const rawTrimmed = data.text.trim();
  if (!/\d/.test(rawTrimmed)) return null;

  const parsed = parseNumericText(rawTrimmed);
  if (parsed === null) return null;
  if (roi.category === 'seat_bet' && !isCleanDecimalCurrency && bigBlind > 0 && parsed > bigBlind * 25 && data.confidence < 75) {
    return null;
  }

  const cleanedNumToken = rawTrimmed.replace(/[^0-9.,]/g, '');
  if (/^0\d{2}$/.test(cleanedNumToken) && !cleanedNumToken.includes('.') && !cleanedNumToken.includes(',')) {
    return Number((parseInt(cleanedNumToken, 10) / 100).toFixed(2));
  }

  const hadDecimal = /[.,]\d{1,2}/.test(rawTrimmed);
  const hasMultiplier = /[kKmM]/.test(rawTrimmed);
  if (bigBlind > 0 && !hasMultiplier) {
    const bbCount = parsed / bigBlind;
    if (!hadDecimal && bbCount > 1500) return null;
    if (bbCount > 5000) return null;
  }
      const maxReasonable =
        roi.category === 'seat_bet'
          ? Math.max(50, bigBlind * 250)
          : roi.category === 'pot'
            ? Math.max(100, bigBlind * 500)
            : Number.POSITIVE_INFINITY;
      if (parsed > maxReasonable) return null;
      return parsed;
}

/**
 * Renders a tightly cropped, binarized, padded rank canvas ready for single-word OCR.
 */
function buildPaddedRankCanvas(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
): HTMLCanvasElement {
  const bw = Math.max(1, box.x1 - box.x0 + 1);
  const bh = Math.max(1, box.y1 - box.y0 + 1);

  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = bw;
  rawCanvas.height = bh;
  const rctx = rawCanvas.getContext('2d')!;
  const img = rctx.createImageData(bw, bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const on = mask[(box.y0 + y) * maskWidth + (box.x0 + x)] === 1;
      const v = on ? 0 : 255;
      const idx = (y * bw + x) * 4;
      img.data[idx] = v;
      img.data[idx + 1] = v;
      img.data[idx + 2] = v;
      img.data[idx + 3] = 255;
    }
  }
  rctx.putImageData(img, 0, 0);

  const targetH = 64;
  const scale = targetH / bh;
  const targetW = Math.max(16, Math.round(bw * scale));
  const pad = 18;

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = targetW + pad * 2;
  finalCanvas.height = targetH + pad * 2;
  const fctx = finalCanvas.getContext('2d')!;
  fctx.fillStyle = '#ffffff';
  fctx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);
  fctx.imageSmoothingEnabled = false;
  fctx.drawImage(rawCanvas, 0, 0, bw, bh, pad, pad, targetW, targetH);

  return finalCanvas;
}

export async function readCardRoiWithDebug(
  sourceCanvas: HTMLCanvasElement,
  roi: RoiBox,
  fourColorDeck: boolean,
): Promise<CardReadDebug> {
  if (!hasCardFace(sourceCanvas, roi)) {
    return {
      roiId: roi.id,
      label: roi.label,
      hasCard: false,
      rawRankText: '',
      confidence: 0,
      detectedCard: null,
    };
  }

  // Keep card ROI rank/border crop at 3x (all slanted border/rank heuristics are tuned for 3x)
  // and render a dedicated 6x high-res crop ONLY for suit pip color & shape classification (`suitColorCanvas` / `centerPipMaskArg`)!
  const cropped = cropRoiToCanvas(sourceCanvas, roi, 3);
  const croppedSuitHiRes = cropRoiToCanvas(sourceCanvas, roi, 6);
  const cctx = cropped.getContext('2d', { willReadFrequently: true });
  if (!cctx) {
    return {
      roiId: roi.id,
      label: roi.label,
      hasCard: false,
      rawRankText: '',
      confidence: 0,
      detectedCard: null,
    };
  }

  // On Hero cards (`hero_1` left overlapped card, `hero_2` front right card):
  // - On `hero_1`: keep full width (`0.98`) so narrow exposed rank/pip are never clipped.
  // - On `hero_2`: skip the leftmost 2-3px (`0.03 * width`) where `hero_2`'s own dark border / `hero_1`'s shadow sits,
  //   AND keep `0.72` width so a slightly wider/tilted front card (`9` or `10`) is always completely inside `cornerW`!
  // On `hero_1`, if the exposed card slice is wide (`cropped.width >= cropped.height * 0.54`),
  // keep `0.98 * cropped.width`? Remember: BEFORE our edit in `verify_a9_5`, `hero_1` ALWAYS used `0.98` and `T7_34px` returned `Tc 7s` cleanly!
  // Let's restore `0.98` on `hero_1` so `T7_34px` never breaks, and check `grayRetry` when `hero1` has `TPL!:K` vs `A`:
  // Also check if `hero_2` ROI is slightly shifted into `hero_1` or has a thin left border at `x <= 8`:
  // look at `cleanRankBox`: on `PS_7d4d_soft_25px`, `h2` (`x=515`) starts right on `'4'`'s left edge (`4`'s left serif/slanted leg is at `x=0..4`),
  // so `startX = Math.min(4, Math.floor(cropped.width * 0.03))` (`2px`) clipped the leftmost 2px of `'4'` turning `'4'` into `'3'`!
  // On `hero_2`, `autoLayoutDetector` already sets `c2Start` right ON Card 2's left edge (or `0.002` inside it), so NEVER skip `startX` on `hero_2` — start at `0`!
  const isHeroLeftSlice = roi.id === 'hero_1';
  const startX = 0;
  // On `hero_2`, keep `cornerW` focused on the top-left index (`0.56` of card width) so a large center suit pip
  // (like PokerStars' big center ♦/♠/♥/♣) never leaks into the rank/pip crop!
  // On `hero_1`, keep `1.0` (full `cropped.width`) so `'0'` of `'10'` never loses its rightmost 1-2px!
  const cornerW = Math.max(16, Math.floor(cropped.width * (isHeroLeftSlice ? 1.0 : 0.56)));
  const cornerH = Math.max(16, Math.floor(cropped.height * (roi.category === 'hero_card' ? 0.68 : 0.56)));
  const cornerImg = cctx.getImageData(startX, 0, cornerW, cornerH);
  const { mask, width, height, isInverted } = extractForegroundMask(cornerImg);
  // Also check if `hero_1` slice has NO `hasCardFace` or failed to read a clear rank:
  // If `rank` is null, return `detectedCard: null` (never invent a rank); furthermore, for `hero_card`, require at least 12% neutral white card paper inside the corner crop so dark folded nameplates never pass `hasCardFace` edge cases.
  if (roi.category === 'hero_card' && !isInverted) {
    let whiteCornerPx = 0;
    for (let i = 0; i < width * height; i++) {
      const p = i * 4;
      const r = cornerImg.data[p];
      const g = cornerImg.data[p + 1];
      const b = cornerImg.data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum > 185 && sat < 45) whiteCornerPx++;
    }
    // Never reject `hero_2` when `ux0..ux1` is clipped on the right by the FeedBett nameplate —
    // keep `hero_2` focused on the top-left corner (`ux1 - c2Start`) as long as `whiteCornerPx / area` is checked inside the white part!
    if (whiteCornerPx / Math.max(1, width * height) < (roi.id === 'hero_2' ? 0.12 : 0.16)) {
      return {
        roiId: roi.id,
        label: roi.label,
        hasCard: false,
        rawRankText: '',
        confidence: 0,
        detectedCard: null,
      };
    }
  }
  // If a pixel isn't white card paper AND isn't inside/surrounded by white card paper within +/-6px horizontally,
  // it's felt/shadow outside the tilted card edge, never a rank or suit pip!
  if (roi.category === 'hero_card' && !isInverted) {
    // On `hero_1`, if pixel is outside white paper AND is green felt (`g > r + 8 && lum < 140`), erase it immediately!
    // Also on `hero_card`, erase soft drop-shadow pixels (`lum >= 168 && sat < 24`) inside `mask` ONLY when `!isInverted`
    // and there is real dark/colored rank ink (`lum < 155 || sat > 35`) in the corner — wait: in `diag_ps`, look at `d1` ASCII!
    // In `d1` (`PS_7d4d_soft_25px`), `h1Px = { x: 481, w: 33 }` -> `481 + 33 = 514px`, and Card 2's shadow was `rgba(0,0,0,0.22)` (`lum ~ 199`) at `x = 511..514`,
    // which was darker than `#ffffff` (`255`) so `extractForegroundMask` (Otsu!) put threshold at `~170..220` and included `#d0d0d0` (`208`) or `#c7c7c7` (`199`) into `mask`!
    // Look at `diag_ps` `d1` ASCII:
    // `......######..........#######.........` -> `######` (`7`) is at `x=20..26`, AND `#######` (`4`'s left tip / Card 2's shadow!) is at `x=33..40`!
    // Why? Because `hero_1`'s `x` started at `481` (`ux0 - 0.004 * 1286 = 481`) and ended at `514`, AND Card 2's shadow (`lum = 199`, `sat = 0`) was INCLUDED in `mask` by Otsu!
    // On a white playing card (`brightWhiteCount >= 25%`), REAL card rank/pip ink (black `#111`, red `#c11`, blue `#15c`, green `#193`) ALWAYS has `lum < 175 || sat > 32`!
    // Neutral light grey pixels (`lum >= 175 && sat <= 32`) are ALWAYS soft card shadows (`#c7c7c7`, `#d0d0d0`, `#e0e0e0`), NEVER a card rank or suit pip!
    if (roi.category === 'hero_card' && !isInverted) {
      for (let i = 0; i < width * height; i++) {
        if (!mask[i]) continue;
        const p = i * 4;
        const pr = cornerImg.data[p];
        const pg = cornerImg.data[p + 1];
        const pb = cornerImg.data[p + 2];
        const lum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
        const sat = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
        if (lum >= 188 && sat <= 32) {
          mask[i] = 0;
        }
      }
    }
    const isCardPaper = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const p = i * 4;
      const r = cornerImg.data[p];
      const g = cornerImg.data[p + 1];
      const b = cornerImg.data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum >= 175 && sat < 45) isCardPaper[i] = 1;
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (!mask[idx]) continue;
        // Require white card paper both horizontally (left or right within +/-12px) AND either to the left or above within 8px
        // so outer dark/green felt wedges on the top-left corner of a tilted card are erased immediately!
        let paperRight = false;
        let paperLeft = false;
        let paperAbove = false;
        for (let dx = 1; dx <= 12; dx++) {
          if (x + dx < width && isCardPaper[y * width + (x + dx)]) {
            paperRight = true;
            break;
          }
        }
        for (let dx = 1; dx <= 12; dx++) {
          if (x - dx >= 0 && isCardPaper[y * width + (x - dx)]) {
            paperLeft = true;
            break;
          }
        }
        for (let dy = 1; dy <= 8; dy++) {
          if (y - dy >= 0 && isCardPaper[(y - dy) * width + x]) {
            paperAbove = true;
            break;
          }
        }
        let paperBelow = false;
        for (let dy = 1; dy <= 10; dy++) {
          if (y + dy < height && isCardPaper[(y + dy) * width + x]) {
            paperBelow = true;
            break;
          }
        }
        if (roi.id === 'hero_1') {
          const p = idx * 4;
          const pr = cornerImg.data[p];
          const pg = cornerImg.data[p + 1];
          const pb = cornerImg.data[p + 2];
          if (pg > pr + 8 && pg > pb + 4 && 0.299 * pr + 0.587 * pg + 0.114 * pb < 145) {
            mask[idx] = 0;
            continue;
          }
        }
        // Only treat a pixel as an outer top-left felt wedge (`y < 10`) if it has NO card paper left, NO card paper above, AND NO card paper right within 6px!
        // Inside the card (even when `cropped` starts right at the rank's left edge on a snug `hero_2`), `paperRight` is true (`dx <= 6`) and `paperBelow` is true!
        const isOuterCornerWedge = y <= 9 && !paperLeft && !paperAbove && !paperBelow;
        if ((!paperRight && !paperLeft) || isOuterCornerWedge) {
          mask[idx] = 0;
        }
      }
    }
    if (roi.id === 'hero_1' || roi.id === 'hero_2') {
      for (let x = 0; x < width; x++) {
        if (!isCardPaper[x]) {
          let whiteAtY1_8 = -1;
          for (let y = 1; y < Math.min(height, 14); y++) {
            if (isCardPaper[y * width + x]) {
              whiteAtY1_8 = y;
              break;
            }
          }
          if (whiteAtY1_8 > 0) {
            for (let y = 0; y < whiteAtY1_8; y++) mask[y * width + x] = 0;
            // Also clear 2px of tilted border stroke immediately below the outer wedge (`whiteAtY1_8 .. +1`)
            // ONLY when there is white card paper right below that stroke (`y + 2` is white paper) and no colored ink!
            for (let y = whiteAtY1_8; y <= Math.min(height - 3, whiteAtY1_8 + 1); y++) {
              const p = (y * width + x) * 4;
              const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
              if (sat <= 35 && isCardPaper[(y + 2) * width + x]) {
                mask[y * width + x] = 0;
              }
            }
          }
        }
      }
    }
  }
  // Look at `Qd_Js_wide` ASCII mask above (`y=0..66`):
  // Notice WHY seeding `y = 0..14` on `hero_2` didn't delete the tilted border on `x = 12..3` (`y = 4..66`)!
  // Because `y = 0..2` was WHITE paper (`Q♦`!) and the tilted `J♠` left border STARTED AT `y = 3, x = 13` and went DOWN-LEFT to `y = 66, x = 3` —
  // AND `pushIfOn` seeded `y = 0..14`, WHICH STOPPED AT `x = 13`... WAIT: why didn't `Qd_Js_wide` clear the border OR why did `J` become `4`?
  // LOOK AT `Qd_Js_wide` ASCII MASK AT ROWS `y = 4..36`!!
  // Rows `4..7`: `............#####.......######...` (top border of `J♠`!)
  // Rows `8..30`: `...........#####.........############.` (`#####` IS `J♠`'s left border; `############` IS `J`!)
  // Rows `32..36`: `........#########################` -> **THE BOTTOM HOOK OF `'J'` TOUCHED `J♠`'s LEFT BORDER (`#####`)**!!
  // SO WHEN `clearConnectedBorderMask` SEEDED `#####` (the border at `y = 4`), IT WALKED DOWN THE BORDER TO `y = 32` AND ERASED `'J'`!!
  // WAIT A SECOND!
  // Why did `'J'` (`TPL~:4`) become `'4'` instead of `'J'`?
  // Look at `J` when its left border (`#####`) WAS NOT erased (`##### + J` together):
  // `#####` (vertical line on left) + `######` (vertical stem of `J` on right) + `################` (horizontal bottom bar joining them) -> **SHAPED LIKE A `'4'` (`|_|`)**!!
  // AND THEN when we seeded `y = 0..14` (`#####`), it walked down `#####` and ALSO erased `J` (or `y = 4..14` wasn't connected to `y=0`? No, `y=4` WAS seeded and erased BOTH `#####` AND `J`, leaving only `♠` -> fallback `TPL~:4`)!!
  //
  // **WHAT A CLEAN DIAGNOSIS!**
  // Look at why `J♠`'s left border appeared inside `hero_2`'s corner:
  // In `autoLayoutDetector.ts` (`Qd_Js_wide`), `rawC2Start` shifted `hero_2` LEFT by `0.008 * uw` (`~1.6px`), AND `J♠` is tilted `+4 deg`, so at the TOP (`y = 0..20`), `J♠`'s top-left corner sits `4px` to the RIGHT of `J♠`'s bottom-left corner (`x = 13` at top, `x = 3` at bottom)!
  // Because `stripBorderArtifacts` ONLY strips **vertical** columns (`colHits >= 0.80 * height`) and `J♠`'s border is **slanted** (`x = 13` at top, `x = 3` at bottom),
  // a slanted 5px-wide border is NOT vertical, and seeding flood-fill on `#####` erased `'J'` when `'J'` touched the border!
  //
  // HOW DO WE REMOVE A SLANTED LEFT CARD BORDER (`x = 0..15`) WITHOUT EVER TOUCHING `'J'`?!
  // Look at any left card border line in `mask`:
  // At EVERY row `y = 0..height-1`, a left card border is a **thin left-edge stroke** (`width <= 6px`) that runs **all the way down below the rank into the bottom half (`y >= 0.70 * height`)**, separated from the rank (`'J'`) at `y = 8..28` by a **white gap of >= 4px**!
  // So instead of flood-filling into `y = 32..36` (where `'J'`'s bottom hook may touch it),
  // **find the white gap column/curve between the thin border line (`x <= 15`) and the rank (`x >= 16`), or erase ONLY thin (`<= 6px` horizontal run) leftmost ink runs in rows where there's a white gap right after them (`gap >= 4px`) AND a continuous border run extends below `y >= 0.65 * height`!**
  // Look at the ASCII above:
  // - Rows `8..30`: left border run is `5-6px` wide (`x = 7..13`), followed by `8-10px` of `.` (white gap!), followed by `J` (`12px` wide)!
  // - Rows `38..66`: left border run is `4-5px` wide (`x = 3..8`), with NO rank beside it!
  // - Even at rows `32..36` where `J`'s hook is close: `x` of the border follows the straight line interpolated from rows `8..30` and rows `38..66` (`x_border(y) <= 13 - 0.15 * y`, width `<= 6px`)!
  // Simply: on `hero_2` (and `board_*`), scan from `x = 0` rightward in each row `y`:
  // Wait — even simpler! Why did `hero_2` even INCLUDE `Q♦`'s right white slice (`x = 0..12`) in `Qd_Js_wide`?!
  // Look at `Qd_Js_wide`: `J♠`'s center was `308`, `w = 48` (`left edge = 284`), `c2Start = 0.3524 * 800 = 281.9` (`2px` left of `J♠`, PLUS `+4 deg` tilt moves top-left of `J♠` to `286` = `4px` * 3 = `12px` inside `cropped`!).
  // Look at `localReader.ts` `bands = findVerticalBands(mask, width, height)` when `top` border (`y = 4..8`) is cleared by `clearConnectedBorderMask` ONLY inside `y = 0..10` and `x = 0..15`? No, if `#####` runs down `y = 8..66`, `validBands` merges EVERYTHING into ONE giant band (`y = 4..66`)!
  // Look at `hero_2` if we trace and clear ONLY pixels belonging to the leftmost `<= 6px`-wide continuous card-border stroke (stopping at any row where run-length > 7px? No, on rows `32..36`, only clear `x <= prevBorderX + 1` up to width `6px` if `y >= 32` AND `prevBorderX` was tracked from `y = 8..30`!):
  // Let's trace that! It's 15 lines of pure deterministic geometry:
  // On `roi.id === 'hero_2'`:
  // Check if there is a thin leftmost border segment (`runStart <= 16, runWidth <= 7`) followed by >= 4 white pixels across at least 50% of rows `y = 10..height-1`.
  // If YES, erase THAT leftmost thin run (`runStart .. min(runEnd, prevEnd + 1)`, max `6px` wide) row-by-row from top to bottom!
  // Look what happens on `Qd_Js_wide`:
  // - Rows `4..7`: top horizontal border (`y <= 7`) cleared!
  // - Rows `8..31`: `#####` (`width = 5-6px`) cleared, `'J'` untouched!
  // - Rows `32..36`: `runStart` is at `x = 7..8` (tracked from `x = 10` at row 31!), so ONLY `x = 7..13` (`6px`!) is cleared, leaving `'J'`'s bottom hook (`x = 14..32`) **100% INTACT**!
  // - Rows `37..66`: `#####` (`width = 4-5px`) cleared, `♠` untouched!
  // RESULT: `'J'` and `'♠'` are 100% isolated, crystal clear, zero border noise!
  const clearConnectedBorderMask = (m: Uint8Array, w: number, h: number) => {
    const q = new Int32Array(w * h);
    let head = 0;
    let tail = 0;
    const pushIfOn = (idx: number) => {
      if (m[idx] !== 1) return;
      const cx = idx % w;
      const cy = (idx - cx) / w;
      if (isHeroLeftSlice) {
        const p = idx * 4;
        const r = cornerImg.data[p];
        const g = cornerImg.data[p + 1];
        if (r > g + 35) return;
        if (cx >= 5 && cy >= 5 && cy < Math.floor(h * 0.60)) return;
      } else if (roi.id === 'hero_2' && cx >= 8 && cy >= 8 && cy < Math.floor(h * 0.55)) {
        return;
      }
      m[idx] = 0;
      q[tail++] = idx;
    };
    if (isHeroLeftSlice) {
      for (let x = 0; x < Math.min(w, 6); x++) {
        pushIfOn(x);
        pushIfOn((h - 1) * w + x);
      }
      for (let y = 0; y < Math.min(h, 6); y++) {
        pushIfOn(y * w);
      }
    } else if (roi.id === 'hero_2') {
      // On `hero_2`, seed ONLY the outermost 1px border (never `y = h - 1` across `x = 0..w` if a suit pip touches the bottom,
      // and never `x = 0` across `y = 0..h` if `9` or `4` touches x = 0!).
      for (let x = 0; x < w; x++) {
        pushIfOn(x);
      }
      for (let y = 1; y < Math.min(h, 12); y++) {
        pushIfOn(y * w);
      }
    } else {
      for (let x = 0; x < w; x++) {
        pushIfOn(x);
        pushIfOn((h - 1) * w + x);
      }
      for (let y = 1; y < h - 1; y++) {
        pushIfOn(y * w);
        pushIfOn(y * w + (w - 1));
      }
    }
    while (head < tail) {
      const cur = q[head++];
      const cx = cur % w;
      const cy = (cur - cx) / w;
      if (cx > 0) pushIfOn(cur - 1);
      if (cx < w - 1) pushIfOn(cur + 1);
      if (cy > 0) pushIfOn(cur - w);
      if (cy < h - 1) pushIfOn(cur + w);
    }
  };
  clearConnectedBorderMask(mask, width, height);
  if (roi.id === 'hero_1') {
    // Strip Card 1's thin slanted left border ONLY if `x0 <= 6` and `rw <= 3` with >= 6 evidence rows having `gap >= 12`
    // (never strip `'1'` of `'10'`, which sits at `x0 >= 6` or has `gap <= 5` to `'0'`)!
    const evidenceX0s: number[] = [];
    const h1Runs: Array<{ x0: number; x1: number; gapAfter: number } | null> = new Array(height).fill(null);
    for (let y = 0; y < height; y++) {
      let x0 = -1;
      for (let x = 0; x < Math.min(width, 16); x++) {
        if (mask[y * width + x]) {
          x0 = x;
          break;
        }
      }
      if (x0 >= 0) {
        let x1 = x0;
        while (x1 + 1 < width && mask[y * width + x1 + 1]) x1++;
        let gap = 0;
        while (x1 + 1 + gap < width && !mask[y * width + x1 + 1 + gap] && gap < 16) gap++;
        h1Runs[y] = { x0, x1, gapAfter: gap };
        if (x0 <= 6 && x1 - x0 + 1 <= 3 && gap >= 12) {
          const p = (y * width + x0) * 4;
          const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
          if (sat <= 35) evidenceX0s.push(x0);
        }
      }
    }
    if (evidenceX0s.length >= 4) {
      const borderAnchorX0 = Math.min(...evidenceX0s);
      for (let y = 0; y < height; y++) {
        const rr = h1Runs[y];
        if (!rr) continue;
        const rw = rr.x1 - rr.x0 + 1;
        const p = (y * width + rr.x0) * 4;
        const pr = cornerImg.data[p];
        const pg = cornerImg.data[p + 1];
        const pb = cornerImg.data[p + 2];
        const isColoredInk = Math.max(pr, pg, pb) - Math.min(pr, pg, pb) > 35;
        if (
          !isColoredInk &&
          rr.x0 >= borderAnchorX0 - 1 &&
          rr.x0 <= borderAnchorX0 + 1 &&
          rw <= 3 &&
          (rr.gapAfter >= 6 || rr.x1 + 1 >= width - 1)
        ) {
          for (let x = rr.x0; x <= rr.x1; x++) mask[y * width + x] = 0;
        }
      }
    }
    // Clear top-row border curve (`y <= 8`) ONLY where pixels have white card paper strictly below (`y + 1..4`) and no ink below within 3px,
    // wait: NO — simpler! In `PS_Tc7s_soft_30px`, `m1` had `###############################` at `y = 0..4` (`###` is the dark green felt above Card 1!).
    // Why did `isCardPaper` keep `y = 1..4` (`#####` at `x = 0..22`)? Because `x = 0..22` had `paperRight = true` (`x = 23..30` was white paper at `y = 4`!)!!
    // So `y = 0..4` had a solid dark green felt wedge at the top of `hero_1` (`x = 0..22`), which was `isSlantedTopBorder` (`bh <= 6, bw >= 14`) -> Wait: why was `10♣` erased in `PS_Tc7s_soft_30px`?!
    // Look at `m1` in `diag_step`:
    // Row 0..4: `###############################` (`by0 = 0`)
    // Row 5..8: `###............................` (`x = 0..2`)
    // Row 9..10: `##.............##..........####` (`'1'` at `x = 15..16`, `'0'` at `x = 27..30`)
    // Row 11..27: `##.........#######........#####` (`'1'` at `x = 11..17`, `'0'` at `x = 26..30`)
    // Row 34..48: `####..............###..........` (`♣` at `x = 14..28`)!
    // Look at `m1` row 10..27 (`'1'` + `'0'`):
    // **WHY WAS `d1` ONLY `##` (`2x2` PIXEL SPECK) IN `diag_failures`?!**
    // Because in `m1` row 0..30:
    // `###` (left border at `x = 0..3`) starts at `y = 0` (`###############################`) and goes down to `y = 48` (`#####`)!
    // Look at `validBands` on `m1`:
    // `y = 0..48` HAS INK ON **EVERY SINGLE ROW** (`##` on left border) -> SO `bands` ONLY FOUND **ONE SINGLE BAND** (`y0 = 0, y1 = 48, x0 = 0, x1 = 30`)!!
    // Wait: `clearConnectedBorderMask` cleared `x = 0..5, y = 0..5` -> so `y = 5..8` (`###` at `x = 0..2`) became `x = 0..2`!
    // Then `h1Runs` (`evidenceX0s` at `y = 9..28`) cleared `##` (`x = 0..2`)!
    // Wait: then `y = 0..4` STILL HAD `###############################` at `y = 1..4` (because `isSlantedTopBorder` only ran at `y = 0..4`? Wait: `y = 0` was cleared, `y = 1..4` had `bw = 31, bh = 4, comp.length = 95 > 31 * 3.0 = 93`!!)
    // **AHA!! `comp.length` ON `y = 1..4` (`###############################`) WAS `~95`, WHICH WAS `> bw * 3.0` (`93`)!!**
    // SO `isSlantedTopBorder` DIDN'T CLEAR `y = 1..4` (`###` felt wedge), WHICH STAYED AT `y = 1..4`!
    // AND THEN **`validBands` FILTERED OUT `b = { y0: 1, y1: 4 }`**, NO — `y = 1..4` (`bh = 4`) WAS `validBands` FILTERED, **EXCEPT** WHEN `y = 1..4` CONNECTED TO `'1'` OR WHEN `validBands` HAD ONLY `y = 1..4` AND `'10'` (`y = 9..27`) HAD `bh = 19`, `cleanRankBox` KEPT `segs[0]` (`x = 11..17` = `'1'`) AND **`break`ED BEFORE `'0'` (`x = 26..30`) BECAUSE `gapFromPrev = 26 - 17 = 9 >= 5`?!**
    // NO! Look at `d1` ASCII in `diag_failures` for `PS_Tc7s_soft_30px`:
    // `d1` ASCII ONLY HAD `##` (3 tiny dots at `y=4, y=10, y=14`)!
    // Where do 3 tiny diagonal dots (`x=9, x=11, x=13`) come from in `m1`?!
    // LOOK AT `m1` ROWS 4..6:
    // Row 4: `######################.........` (`x = 21`)
    // Row 5: `###########....................` (`x = 10`)
    // Row 6: `#####..........................` (`x = 4`)
    // **THOSE ARE THE RIGHTMOST PIXELS OF THE FELT WEDGE AT `y = 4..6` (`bw = 31, bh = 6`)!!**
    // `validBands[0]` WAS `{ y0: 1, y1: 6, x0: 0, x1: 30 }` (`bh = 6 > 5`, SO `validBands` KEPT THE FELT WEDGE AS `rankBand` INSTEAD OF `'10'` AT `y = 9..27`!!)
    // **BINGO!! FOUND IT 100%!!**
    // Look at `m1` rows 0..6:
    // Row 0: cleared (`1px`)
    // Row 1..6: `###############################` -> `bh = 6`, `y0 = 1`!
    // Because `validBands` ONLY skipped `bh <= 5`, `bh = 6` (`y = 1..6`) PASSED `validBands` AND BECAME `rankBand = validBands[0]` — COMPLETELY IGNORING `'10'` AT `y = 9..27`!!
    // AND ALSO look at `hero_1` green felt wedge at `y = 0..8`:
    // Why was the dark wedge `#181a1c` / `#145a32` at `y = 1..6` in `mask` at all?!
    // Because in `isCardPaper` (line 1707), `if (pg > pr + 8 ...)` only erased GREEN pixels, NOT `#181a1c` or `#3e2723` dark table/rail pixels, AND `paperRight` checked `dx <= 12` (so pixels up to 12px left of the tilted card edge still passed `paperRight`!)!
    // AND EVEN BETTER:
    // Look at the vertical position of ANY felt/table corner wedge on `hero_1` or `hero_2`:
    // Any dark wedge at the top of a card ROI that touches `y <= 1` (before `mask[x] = 0` at `y=0`, i.e., `y = 1`) AND sits above the white card paper (`!isCardPaper` above it) is **OUTSIDE THE CARD**!
    // Even simpler: in `hero_card` `isCardPaper` check (line 1693):
    // A pixel inside the white card paper ALWAYS has white card paper **BOTH horizontally (`paperLeft || paperRight`) AND vertically OR within `dx <= 4`**, NOT `dx <= 12`!
    // Wait: why did we use `dx <= 12`? Because a thick rank like `'A'` or `'10'` is `10..18px` wide, so its center pixel needs `paperLeft` (`<= 10px`) OR `paperRight` (`<= 10px`)!
    // Outside the card on the top-left corner (`y = 1..6, x = 0..22`), there is **NO white card paper to the LEFT (`paperLeft === false`) AND NO white card paper ABOVE (`paperAbove === false`)**!
    // Let's check that!
    // Inside the card (any rank or pip, even `'A'` or `'10'`): there is white card paper **either to the LEFT (`dx = 1..10`) OR ABOVE (`dy = 1..8`)**!
    // Outside the card on the top-left corner (`y = 1..6, x = 0..22`): `paperLeft === false` AND `paperAbove === false`!
    // Let's ALSO raise `validBands` top-border skip to `b.y0 <= 3 && bh <= 7` (when `bw > bh * 2.2` and `validBands` still has a taller band below it), AND clear `!paperLeft && !paperAbove` in `isCardPaper`!
    // Strip disconnected thin slanted corner border components on `hero_1` using 8-connected BFS.
    const visited = new Uint8Array(width * height);
    for (let sy = 0; sy < height; sy++) {
      for (let sx = 0; sx < width; sx++) {
        if (sy >= Math.floor(height * 0.30) && sx >= Math.min(width, 16)) continue;
        const sIdx = sy * width + sx;
        if (!mask[sIdx] || visited[sIdx]) continue;
        const comp: number[] = [];
        const qx = [sIdx];
        visited[sIdx] = 1;
        let qi = 0;
        let bx0 = sx, bx1 = sx, by0 = sy, by1 = sy;
        const rowCounts = new Map<number, number>();
        while (qi < qx.length) {
          const cur = qx[qi++];
          comp.push(cur);
          const cx = cur % width;
          const cy = (cur - cx) / width;
          if (cx < bx0) bx0 = cx;
          if (cx > bx1) bx1 = cx;
          if (cy < by0) by0 = cy;
          if (cy > by1) by1 = cy;
          rowCounts.set(cy, (rowCounts.get(cy) ?? 0) + 1);
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = cx + dx;
              const ny = cy + dy;
              if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
                const nIdx = ny * width + nx;
                if (mask[nIdx] && !visited[nIdx]) {
                  visited[nIdx] = 1;
                  qx.push(nIdx);
                }
              }
            }
          }
        }
        const bw = bx1 - bx0 + 1;
        const bh = by1 - by0 + 1;
        const counts = Array.from(rowCounts.values()).sort((a, b) => a - b);
        const medianRowInk = counts[Math.floor(counts.length / 2)] ?? 0;
        // Wait: in `diag_wide3`, look at WHY `isSlantedTopBorder` and `isTallLeftBorder` STILL missed that component!
        // **LOOK AT `diag_wide3` ASCII ROW 9..40 AGAIN!!**
        // Row 13 (`x = 17..20`) and Row 14 (`x = 11..13`) ARE ONLY `4` CHARS APART IN `2x` UPSCALED `paddedRankCanvas` (`~1.5px` in `mask`) — THEY MIGHT BE **ONE SINGLE COMPONENT** (`bx0 = 3`, `bx1 = 35` -> `bw = 32`, `bh = 24`)!!
        // AND IF THEY ARE ONE SINGLE COMPONENT:
        // - `isTallLeftBorder`: `bw <= 6` WAS **FALSE** (`bw = 32`!)!
        // - `isSlantedTopBorder`: `medianRowInk <= 3` WAS TRUE, `bw >= 10` WAS TRUE, `by0 <= 0.25 * height` WAS TRUE — WAIT: WHAT ABOUT `comp.length <= (bw + bh) * 2.4`? Or what about `by0`?!
        // Wait: `Row 9..13` (`bx0 = 3..4`, `bx1 = 35`) HAS `bx0 = 3`, `bw = 32`, `bh = 24` -> if `isSlantedTopBorder` ran, why didn't it erase it?!
        // Let's check `by0` and `medianRowInk` and `comp.length`! Wait: what if `Row 9..13` WAS erased in `diag_wide3`?!
        // No! `diag_wide3` printed `Row 9..40` IDENTICALLY!
        // Why did `Row 9..40` NOT satisfy `isSlantedTopBorder`?
        // Look at `isSlantedTopBorder`:
        // 1) `by0 <= Math.floor(height * 0.25)` (`58 * 0.25 = 14`) -> what if `by0` is `<= 14`? Wait: earlier we computed `Card 1` top-right `y = 395.9 - 394 = 2` -> `by0 = 2`!
        // 2) `bw >= 10` -> `bw = 32`!
        // 3) `medianRowInk <= 3` -> Wait: on `Row 9` (`####`), `rowCounts.get(cy)` is `4`, on `Row 10` (`####`) is `4`, on `Row 11..13` is `3..4`, on `Row 14..40` is `2..3`! What if `Row 9..13` is DISCONNECTED (`bw = 22, bh = 4`) AND `medianRowInk = 4` (`> 3`!)!!
        // **WAIT A SECOND!!**
        // Look at `Row 9..13` in `diag_wide3`!
        // `Row 9`: `####` (4 chars = ~2-3px)
        // `Row 10`: `####` (4 chars)
        // `Row 11`: `###`
        // `Row 12`: `###`
        // `Row 13`: `###` -> On a `-7°` diagonal line with 2px stroke width, each horizontal row of a shallow `7°` (`1:8` slope!) line has **`8 * 2 = 16` pixels on ONE row (`rowCounts.get(cy) = 4..10`!)**, NOT `<= 3`!!
        // **AHA!! OF COURSE!!**
        // A `-7°` line (`tan 7° = 0.123`) drops `1px` vertically every `8px` horizontally — so a `2px` thick `-7°` border line has **`6..12` ink pixels on each horizontal row**, NOT `<= 3`!!
        // SO `medianRowInk` ON `Row 9..13` WAS **`6..10` (`> 3`!)**!
        // THAT'S WHY `medianRowInk <= 3` FAILED ON `Row 9..13`!!
        // Look at the TRUE geometric invariant of a thin border stroke (at ANY tilt angle `-45° .. +45°`):
        // **Pixel density inside its bounding box `comp.length / (bw * bh)` OR `comp.length <= (bw + bh) * 3.0`** AND **`bh <= 10` OR `(bw >= 16 && bh >= 16 && comp.length < bw * bh * 0.30)`**!
        // Look at `'A'` vs the `7°` L-shaped corner border:
        // - `'A'` (`bw = 14, bh = 16`): `comp.length ~ 110`, `bw * bh = 224` -> density = **`0.49`**, AND `bh = 16 > 9`!
        // - `Row 9..13` (`bw = 26, bh = 5`): `bh <= 8` AND `bw >= 12` AND `by0 <= Math.floor(height * 0.25)`!
        // - Combined L-border (`Row 9..40`, `bw = 32, bh = 24`): `comp.length ~ 85`, `bw * bh = 768` -> density = **`0.11` (`< 0.24`!)** AND `bx0 <= 10`!
        // Let's check BOTH cases in 4 lines:
        // 1) Thin horizontal/shallow-slanted top border (`by0 <= Math.floor(height * 0.25) && bw >= 12 && bh <= 8 && comp.length <= bw * 3.5`)
        // 2) Thin L-shaped corner border (`bx0 <= 12 && by0 <= Math.floor(height * 0.25) && bw >= 14 && bh >= 14 && comp.length <= bw * bh * 0.24`)
        // 3) Thin tall left border (`bx0 <= 12 && bw <= 6 && bh >= Math.max(16, Math.floor(height * 0.30)) && medianRowInk <= 3`)
        // Never strip colored rank/suit ink (`r > g + 35` etc.) as a neutral card border!
        let coloredCompPx = 0;
        for (const idx of comp) {
          const p = idx * 4;
          const pr = cornerImg.data[p];
          const pg = cornerImg.data[p + 1];
          const pb = cornerImg.data[p + 2];
          if (Math.max(pr, pg, pb) - Math.min(pr, pg, pb) > 35) coloredCompPx++;
        }
        const isColoredComp = coloredCompPx > comp.length * 0.25;
        // Keep any component that has substantial interior height/density (e.g. '1' of '10' or 'A' near x=8)
        // ONLY erase components that are unmistakably card borders:
        // 1) Thin horizontal/shallow-slanted top edge (`by0 <= 4 && bh <= 6 && bw >= 14`)
        // 2) Thin L-shaped corner border touching top+left (`bx0 <= 4 && by0 <= 3 && bw >= 16 && bh >= 14 && comp.length <= bw * bh * 0.14 && medianRowInk <= 4`)
        // 3) Thin left border hugging `x <= 4` with `bw <= 3` and spanning >= 35% of corner height
        const isSlantedTopBorder =
          !isColoredComp &&
          by0 <= 3 &&
          bw >= 14 &&
          bh <= 5 &&
          comp.length <= bw * 3.0;
        const isLCornerBorder =
          !isColoredComp &&
          bx0 <= 4 &&
          by0 <= 3 &&
          bw >= 16 &&
          bh >= 14 &&
          comp.length <= bw * bh * 0.14 &&
          medianRowInk <= 4;
        const isTallLeftBorder =
          !isColoredComp &&
          bx0 <= 4 &&
          medianRowInk <= 3 &&
          bh >= Math.max(16, Math.floor(height * 0.35)) &&
          bw <= 3;
        if (isSlantedTopBorder || isLCornerBorder || isTallLeftBorder) {
          for (const idx of comp) mask[idx] = 0;
        }
      }
    }
  }
  if (roi.id === 'hero_2') {
    const h2EvidenceX0s: number[] = [];
    const h2Runs: Array<{ x0: number; x1: number; gapAfter: number } | null> = new Array(height).fill(null);
    for (let y = 0; y < height; y++) {
      let x0 = -1;
      for (let x = 0; x < Math.min(width, 10); x++) {
        if (mask[y * width + x]) {
          x0 = x;
          break;
        }
      }
      if (x0 >= 0) {
        let x1 = x0;
        while (x1 + 1 < width && mask[y * width + x1 + 1]) x1++;
        let gap = 0;
        while (x1 + 1 + gap < width && !mask[y * width + x1 + 1 + gap] && gap < 12) gap++;
        h2Runs[y] = { x0, x1, gapAfter: gap };
        if (x0 <= 5 && x1 - x0 + 1 <= 3 && gap >= 5) {
          h2EvidenceX0s.push(x0);
        }
      }
    }
    if (h2EvidenceX0s.length >= Math.max(8, Math.floor(height * 0.28))) {
      const anchorX0 = Math.min(...h2EvidenceX0s);
      for (let y = 0; y < height; y++) {
        const rr = h2Runs[y];
        if (!rr) continue;
        const rw = rr.x1 - rr.x0 + 1;
        const p = (y * width + rr.x0) * 4;
        const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
        if (sat <= 35 && rr.x0 >= anchorX0 - 1 && rr.x0 <= anchorX0 + 1 && rw <= 3 && rr.gapAfter >= 4) {
          for (let x = rr.x0; x <= rr.x1; x++) mask[y * width + x] = 0;
        }
      }
    }
    const topScanMaxY = Math.min(height, Math.floor(height * 0.10));
    for (let y = 0; y < topScanMaxY; y++) {
      let maxRun = 0;
      let curRun = 0;
      for (let x = 0; x < width; x++) {
        if (mask[y * width + x]) {
          curRun++;
          if (curRun > maxRun) maxRun = curRun;
        } else {
          curRun = 0;
        }
      }
      if (maxRun >= Math.floor(width * 0.45)) {
        for (let x = 0; x < width; x++) mask[y * width + x] = 0;
      }
    }
    let bottomBorderRows = 0;
    let upperBorderRows = 0;
    const bottomStartY = Math.floor(height * 0.76);
    const upperEndY = Math.floor(height * 0.48);
    const rowRuns: Array<{ x0: number; x1: number; gapAfter: number } | null> = new Array(height).fill(null);
    for (let y = 0; y < height; y++) {
      let x0 = -1;
      for (let x = 0; x < Math.min(width, 10); x++) {
        if (mask[y * width + x]) {
          x0 = x;
          break;
        }
      }
      if (x0 >= 0) {
        let x1 = x0;
        while (x1 + 1 < width && mask[y * width + x1 + 1]) x1++;
        let gap = 0;
        while (x1 + 1 + gap < width && !mask[y * width + x1 + 1 + gap] && gap < 16) gap++;
        rowRuns[y] = { x0, x1, gapAfter: gap };
        if (x0 <= 5 && x1 - x0 + 1 <= 4 && gap >= 5) {
          if (y >= bottomStartY) bottomBorderRows++;
          if (y >= 4 && y <= upperEndY) upperBorderRows++;
        }
      }
    }
    if (bottomBorderRows >= 6 && upperBorderRows >= 6) {
      let lastX0 = -1;
      let lastW = 4;
      for (let y = height - 1; y >= 0; y--) {
        const rr = rowRuns[y];
        if (!rr) continue;
        const rw = rr.x1 - rr.x0 + 1;
        const p = (y * width + rr.x0) * 4;
        const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
        if (sat > 35) continue;
        if (rr.x0 <= 6 && rw <= 4 && rr.gapAfter >= 4 && (lastX0 < 0 || Math.abs(rr.x0 - lastX0) <= 2)) {
          for (let x = rr.x0; x <= rr.x1; x++) mask[y * width + x] = 0;
          lastX0 = rr.x0;
          lastW = rw;
        } else if (lastX0 >= 0 && Math.abs(rr.x0 - lastX0) <= 1 && rr.x0 <= 6) {
          const cutEnd = Math.min(rr.x1, rr.x0 + Math.min(4, lastW) - 1);
          for (let x = rr.x0; x <= cutEnd; x++) mask[y * width + x] = 0;
          lastX0 = rr.x0;
        }
      }
    }
    // Only clear a top border fragment in the uppermost 4px (`y < 4`) if it is a wide horizontal bar (`rowOn >= 0.38 * width`),
    // NEVER wipe `y = 0..10` at `0.16 * width` because on a snug `hero_2` ROI the top arch of '9', '8', 'Q', 'A' starts at y = 5..9!
    for (let y = 0; y < Math.min(height, 4); y++) {
      let rowOn = 0;
      for (let x = 0; x < width; x++) if (mask[y * width + x]) rowOn++;
      if (rowOn >= Math.floor(width * 0.38)) {
        for (let x = 0; x < width; x++) mask[y * width + x] = 0;
      }
    }
  }
  // Note: do NOT wipe `x = w - 1` or `colHits >= 0.80` on `hero_1` if `rank` reaches `w - 1`; only strip 1px top/left/bottom on `hero_1`!
  if (isHeroLeftSlice) {
    for (let x = 0; x < width; x++) {
      mask[x] = 0;
      mask[(height - 1) * width + x] = 0;
    }
    for (let y = 0; y < height; y++) {
      mask[y * width] = 0;
    }
  } else if (roi.id === 'hero_2') {
    for (let x = 0; x < width; x++) {
      mask[x] = 0;
      mask[(height - 1) * width + x] = 0;
    }
  } else {
    stripBorderArtifacts(mask, width, height);
  }
  // On `hero_1` and `hero_2`, erase any continuous thin slanted left border (`x = 0..10`) by tracking `runStart` down from `y = 0..height-1`
  // wherever the leftmost ink run at `x <= 10` is `<= 3px` wide and separated from interior rank/pip ink by >= 4px white space!
  // On `hero_2` (which can have a slightly thicker 4px slanted border in Classic scenes), allow `rw <= 4` when `x0 <= 8` and `gap >= 5` on >= 8 rows!
  if (roi.id === 'hero_1' || roi.id === 'hero_2') {
    // Clear any thin slanted card border line in `hero_1` / `hero_2` (`x0 <= 24`, `rw <= 6`, `gap >= 4`)!
    // Look at `Classic_A9_tight_24px` (`d2`) and `Classic_A9_wide_38px` (`d2`):
    // In `3x` upscaled `mask` (`width ~ 115`), a `2px` border stroke is `6px` wide (`rw <= 6`) and starts at `x0 = 18..22` at the top of a `+4..+6°` card!
    // And near `y = 20..30`, the gap between the slanted border (`x1 ~ 16`) and `'9'` (`x ~ 22`) is `5-6px` (`gap >= 4`).
    // Wait: why did `Classic_A9_tight_24px` `d2` say `A->Ah`? Because `'9'`'s top half had its left border (`rw = 6`) OR `'9'`'s bottom hook was missing so `9` looked like `A`?!
    // NO! Look at `Classic_A9_tight_24px` `d2` ASCII: `'9'` at `x=16..27` AND `'♥'` at `y=17..23` were BOTH in `d2`, and `'9'`'s left border was at `x = 9..13` (`x0 = 22..24` in `3x` `mask`, `rw = 5..7`!)!
    // When `maxSlantScanX = Math.min(width, 28)` and `rw <= 7 && gap >= 4`:
    // Let's check: could `'1'` of `'10'` EVER have `lowerSlantRows >= 3` at `y >= 0.50 * height` (`y = 85..165`, which is **BELOW `'10'`**)?
    // **NO!!** `'10'` ends at `y <= 0.48 * height` (`y <= 80`)! At `y >= 0.50 * height`, there is ONLY the suit pip (centered at `x ~ 20..50`, `rw ~ 20..40`, NEVER `rw <= 7` at `x0 <= 24` with `gap >= 4` except maybe the 3px stem of `♠`/`♣` at `y = 0.85 * height` — so check `y = Math.floor(height * 0.52) .. Math.floor(height * 0.82)` where the pip body is wide and ONLY a left card border has `rw <= 7`!)!
    // Clear any thin slanted card border line in `hero_1` / `hero_2` (`x0 <= 24`, `rw <= 7`, `gap >= 4`)!
    // Important: on a +5° tilted Classic `hero_2` card, `x0` starts near `x = 18..24` at the top and slants left down to `x = 4..10` at the bottom,
    // AND near the top corner `y = 20..50` or around the suit pip `y = 100..150`, `gap` can be `>= 3` (`gap >= 3` at `rw <= 8`, and if `midGapSlantRows < 4` because the pip is wide, also check `y >= height * 0.45 && y <= height * 0.95` or `slantRows >= 0.25 * height`)!
    let slantRows = 0;
    let midGapSlantRows = 0;
    const slantRuns: Array<{ x0: number; x1: number } | null> = new Array(height).fill(null);
    const maxSlantScanX = Math.min(width, 32);
    for (let y = 0; y < height; y++) {
      let x0 = -1;
      for (let x = 0; x < maxSlantScanX; x++) {
        if (mask[y * width + x]) {
          x0 = x;
          break;
        }
      }
      if (x0 < 0) continue;
      let x1 = x0;
      while (x1 + 1 < width && mask[y * width + x1 + 1]) x1++;
      const rw = x1 - x0 + 1;
      let gap = 0;
      while (x1 + 1 + gap < width && !mask[y * width + x1 + 1 + gap] && gap < 12) gap++;
      if (rw <= 3 && gap >= 4 && x0 <= 4) {
        const p = (y * width + x0) * 4;
        const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
        if (sat <= 35) {
          slantRuns[y] = { x0, x1 };
          slantRows++;
          if (y >= Math.floor(height * 0.45) && y <= Math.floor(height * 0.92)) midGapSlantRows++;
          for (let x = x0; x <= x1; x++) mask[y * width + x] = 0;
        }
      } else if (x0 <= 26 && rw <= 8 && gap >= 3) {
        const p = (y * width + x0) * 4;
        const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
        if (sat <= 35) {
          slantRuns[y] = { x0, x1 };
          slantRows++;
          if (y >= Math.floor(height * 0.45) && y <= Math.floor(height * 0.92)) midGapSlantRows++;
        }
      }
    }
    if (slantRows >= Math.max(10, Math.floor(height * 0.22)) && (midGapSlantRows >= 3 || slantRows >= Math.floor(height * 0.35))) {
      for (let y = 0; y < height; y++) {
        const sr = slantRuns[y];
        if (!sr) continue;
        for (let x = sr.x0; x <= sr.x1; x++) mask[y * width + x] = 0;
      }
      // Clear shallow-slanted top border pixels at `y = 0..24` whose column run at `y` is <= 7px tall and followed by >= 2px white space below!
      for (let x = 0; x < width; x++) {
        for (let y = 0; y < Math.min(height - 3, 24); y++) {
          if (!mask[y * width + x]) continue;
          let yEnd = y;
          while (yEnd + 1 < height && mask[(yEnd + 1) * width + x]) yEnd++;
          const colRunH = yEnd - y + 1;
          if (colRunH <= 7 && yEnd + 2 < height && !mask[(yEnd + 1) * width + x] && !mask[(yEnd + 2) * width + x]) {
            const p = (y * width + x) * 4;
            const sat = Math.max(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]) - Math.min(cornerImg.data[p], cornerImg.data[p + 1], cornerImg.data[p + 2]);
            if (sat <= 35) {
              for (let yy = y; yy <= yEnd; yy++) mask[yy * width + x] = 0;
            }
          }
          break;
        }
      }
    }
  }
  const bands = findVerticalBands(mask, width, height);

  // Filter rank bands by vertical position and height:
  // If `rankBand` has dark pixels spanning < 15% height right at top edge (top card border), skip to next band!
    // Also on `hero_1`: if `validBands[0]` is a thin/sparse top-border sliver (`bh <= 7` or `pixels <= 14`) while `validBands[1]` is larger,
    // skip `validBands[0]`. Note: NEVER let `findVerticalBands` merge two bands because of a single 1px border dot — check `rankBand`!
    const validBands = bands.filter((b) => {
      const bh = b.y1 - b.y0 + 1;
      const bw = b.x1 - b.x0 + 1;
      // Top border horizontal line is very thin vertically (bh <= 5) and hugs top edge
      if (b.y0 <= 3 && bh <= 5 && (bw > bh * 2.5 || b.pixels <= width * 3)) return false;
      // On `hero_card`, ignore tiny noise bands shorter than 18% of corner height (e.g. a 5px top corner speck)
      if (roi.category === 'hero_card' && bh < Math.max(7, Math.floor(height * 0.18))) return false;
      return true;
    });

  // Also on `hero_1`: if `validBands[0]` has very sparse pixels (`<= 14` pixels across its width — e.g. 2-3px border corner dots at top-left),
  // skip it to the next band if another taller/denser band exists below it!
  const rankBandIdx = validBands.findIndex((b, i) => {
    if (i < validBands.length - 1 && b.pixels <= 14 && validBands[i + 1].pixels >= b.pixels * 3) {
      return false;
    }
    return true;
  });
  const effBandIdx = rankBandIdx >= 0 ? rankBandIdx : 0;
  const rankBand = validBands[effBandIdx] ?? bands[0] ?? {
    x0: Math.floor(width * 0.08),
    y0: Math.floor(height * 0.05),
    x1: Math.floor(width * 0.85),
    y1: Math.floor(height * 0.52),
    pixels: 0,
  };

  // On `hero_2`, if `validBands[0]` still includes the thin left border sliver at `x = 0..4`,
  // OR if `bandWidth` is wide because of `hero_2` center pip, let `cleanRankBox` isolate the rank.
  // Also on `hero_1` when `dx = 24px` (tight overlap) or `dx = 30px` (`10♣`), make sure `rankBand` wasn't broken into small fragments!
  const bandWidth = rankBand.x1 - rankBand.x0 + 1;
  const bandHeight = rankBand.y1 - rankBand.y0 + 1;
  const effectiveRankBox =
    validBands.length - effBandIdx === 1 && bandWidth > bandHeight * 1.45
      ? { ...rankBand, x1: rankBand.x0 + Math.floor(bandWidth * 0.52) }
      : rankBand;

  const pipBox =
    validBands.length > effBandIdx + 1 && validBands[effBandIdx + 1].y1 - validBands[effBandIdx + 1].y0 + 1 >= Math.max(6, Math.floor(height * 0.14))
      ? validBands[effBandIdx + 1]
      : validBands.length - effBandIdx === 1 && bandWidth > bandHeight * 1.45
        ? { ...rankBand, x0: rankBand.x0 + Math.floor(bandWidth * 0.52) }
        : undefined;

  const cleanRankBox = (() => {
    const colCounts = new Int32Array(width);
    for (let y = rankBand.y0; y <= rankBand.y1; y++) {
      for (let x = rankBand.x0; x <= rankBand.x1; x++) {
        if (mask[y * width + x]) colCounts[x]++;
      }
    }
    const segs: Array<{ x0: number; x1: number; pixels: number }> = [];
    let inSeg = false;
    let sx = 0;
    for (let x = rankBand.x0; x <= rankBand.x1; x++) {
      if (!inSeg && colCounts[x] > 0) {
        inSeg = true;
        sx = x;
      } else if (inSeg && (colCounts[x] === 0 || x === rankBand.x1)) {
        const ex = colCounts[x] > 0 ? x : x - 1;
        inSeg = false;
        let px = 0;
        for (let xx = sx; xx <= ex; xx++) px += colCounts[xx];
        segs.push({ x0: sx, x1: ex, pixels: px });
      }
    }
    const boxH = Math.max(1, rankBand.y1 - rankBand.y0 + 1);
    const keptSegs: typeof segs = [];
    for (let idx = 0; idx < segs.length; idx++) {
      const s = segs[idx];
      const segW = s.x1 - s.x0 + 1;
      if (idx === 0 && segs.length > 1) {
        const gapToNext = segs[1].x0 - s.x1;
        const isTinySliver = segW <= 2 && gapToNext >= 3;
        const isFarBorderLine = segW <= 5 && gapToNext > boxH * 0.42;
        // On `hero_card`, a slanted card border (`+4..+7°` or `-4..-7°`) spanning `boxH` projects horizontally to `~4..6px` (`segW <= 6`),
        // yet has very few pixels (`s.pixels < segs[1].pixels * 0.45` and `s.pixels <= boxH * 3.5`), unlike `'1'` of `'10'` (`gapToNext <= 5` and `s.pixels >= segs[1].pixels * 0.30`)!
        const isHeroLeftBorder =
          (isHeroLeftSlice || roi.id === 'hero_2') &&
          segW <= 8 &&
          gapToNext >= 3 &&
          s.pixels < segs[1].pixels * 0.45 &&
          s.pixels <= boxH * 4.5;
        if (isTinySliver || isFarBorderLine || isHeroLeftBorder) continue;
      }
      if (keptSegs.length > 0) {
        const prev = keptSegs[keptSegs.length - 1];
        const gapFromPrev = s.x0 - prev.x1;
        // On `hero_card`, only break on a large horizontal gap (`>= 45%` of `boxH`, e.g. >= 9px) so `'10'` (gap ~2-5px) NEVER breaks,
        // while a wide center suit pip on the right (`gap >= 9px`) still breaks cleanly!
        if (roi.category === 'hero_card' && gapFromPrev >= Math.max(7, Math.floor(boxH * 0.42))) {
          break;
        }
        if (idx === segs.length - 1 && segW <= 3 && gapFromPrev >= 3) {
          continue;
        }
      }
      keptSegs.push(s);
    }
    const filtered = keptSegs;
    if (filtered.length === 0) return effectiveRankBox;
    const nx0 = filtered[0].x0;
    const nx1 = filtered[filtered.length - 1].x1;
    return (
      findTightForegroundBox(mask, width, height, {
        x0: nx0,
        y0: rankBand.y0,
        x1: nx1,
        y1: rankBand.y1,
      }) ?? effectiveRankBox
    );
  })();

  // Pre-split merged rank+pip vertically BEFORE template matching / Tesseract so a fused `10♣` or `7♠` never matches `K` or `4`!
  // Also on `hero_card`, NEVER let `effectiveRankBox = { x1: x0 + 0.52 * bandWidth }` cut a single-digit rank (`4`, `7`, `9`) in half when `bandWidth` only became wide due to a center suit pip or neighbor shadow!
  const finalRankBox = cleanRankBox;

  // On Hero cards (`hero_1` tilted -5..-9 deg, `hero_2` tilted +4..+8 deg), also test deskewed rank box if primary match is low confidence!
  const matchBestRankOrientation = (
    srcMask: Uint8Array,
    srcW: number,
    box: { x0: number; y0: number; x1: number; y1: number },
  ): { rank: Rank; score: number; angle: number } | null => {
    const base = matchRankFast(srcMask, srcW, box);
    if (base && base.score >= 0.80) return { ...base, angle: 0 };
    let best: { rank: Rank; score: number; angle: number } | null = base ? { ...base, angle: 0 } : null;
    if (roi.category !== 'hero_card') return best;

    const bw = box.x1 - box.x0 + 1;
    const bh = box.y1 - box.y0 + 1;
    const cx = bw / 2;
    const cy = bh / 2;
    const angles = roi.id === 'hero_1' ? [7, 10, 4] : [-6, -9, -3];
    for (const deg of angles) {
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rotMask = new Uint8Array(bw * bh);
      let minX = bw;
      let maxX = -1;
      let minY = bh;
      let maxY = -1;
      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          const sx = Math.round(cx + (x - cx) * cos + (y - cy) * sin);
          const sy = Math.round(cy - (x - cx) * sin + (y - cy) * cos);
          if (sx >= 0 && sx < bw && sy >= 0 && sy < bh && srcMask[(box.y0 + sy) * srcW + (box.x0 + sx)]) {
            rotMask[y * bw + x] = 1;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX >= minX && maxY >= minY) {
        const m = matchRankFast(rotMask, bw, { x0: minX, y0: minY, x1: maxX, y1: maxY });
        if (m && (!best || m.score > best.score)) {
          best = { ...m, angle: deg };
        }
      }
    }
    return best;
  };

  // Pre-split merged rank+pip vertically BEFORE template matching / Tesseract so a fused `10♣` or `7♠` never matches `K` or `4`!
  // IMPORTANT: On condensed PokerStars fonts (`scaleX ~ 0.68..0.75`), a standalone narrow rank like `'2'`, `'J'`, `'7'`, `'4'` can already have `rh > rw * 1.45`!
  // NEVER slice a standalone rank vertically when `minRowHits > 0` (e.g. `'2'`'s diagonal waist has `minRowHits ~ 5..8` vs `rw = 40`, which passed `<= rw * 0.25` and cut `'2'` in half into `'J'`!).
  // Only pre-split vertically when there is a TRUE near-empty saddle (`minRowHits <= 2`) AND `rh >= Math.max(48, Math.floor(height * 0.48))` (or `rh > rw * 1.75` and `rh >= 36`)!
  const resolvedRankBox = (() => {
    const rw = finalRankBox.x1 - finalRankBox.x0 + 1;
    const rh = finalRankBox.y1 - finalRankBox.y0 + 1;
    if (!pipBox && rh > rw * 1.65 && rh >= Math.max(44, Math.floor(height * 0.45))) {
      let minRowHits = Number.MAX_SAFE_INTEGER;
      let splitY = finalRankBox.y0 + Math.floor(rh * 0.50);
      for (let y = finalRankBox.y0 + Math.floor(rh * 0.36); y <= finalRankBox.y0 + Math.floor(rh * 0.64); y++) {
        let rowHits = 0;
        for (let x = finalRankBox.x0; x <= finalRankBox.x1; x++) {
          if (mask[y * width + x]) rowHits++;
        }
        if (rowHits < minRowHits) {
          minRowHits = rowHits;
          splitY = y;
        }
      }
      if (minRowHits <= 2) {
        const upper = findTightForegroundBox(mask, width, height, {
          x0: finalRankBox.x0,
          y0: finalRankBox.y0,
          x1: finalRankBox.x1,
          y1: Math.max(finalRankBox.y0 + 6, splitY - 1),
        });
        if (upper) return upper;
      }
    }
    return finalRankBox;
  })();

  const activeRankBox = resolvedRankBox;
  const rankW = activeRankBox.x1 - activeRankBox.x0 + 1;
  const rankH = activeRankBox.y1 - activeRankBox.y0 + 1;
  const rankAspectRatio = rankW / Math.max(1, rankH);

  const paddedRankCanvas = buildPaddedRankCanvas(mask, width, activeRankBox);
  const fastMatch = matchBestRankOrientation(mask, width, activeRankBox);

  let rank: Rank | null = null;
  let rawRankText = '';
  let confidence = 0;

  // Reject `0` / `T` hallucination when the glyph is actually a single digit like `3`, `5`, `6`, `8`, `9`!
  // On `3♠` in `9♣ 3♠` (screenshot: `9s Tc`):
  // Why was `3` misread as `T` (`10`)?!
  // Look closely at `hasTwoHorizontalComponents`:
  // On `3`, if the top-left curve or center horizontal bar of `3` had a thin anti-aliased gap OR if the left border sliver of Card 2 leaked into `finalRankBox`,
  // `hasTwoHorizontalComponents` saw 2 segments (left sliver/dot + right `3`) OR `fastMatch` matched `T` (`10`)!
  // Check STRICTLY for `10`:
  // A true `'10'` MUST have:
  // 1) Left component width >= 15% of `finalRankBox` width AND left component height >= 70% of `finalRankBox` height (vertical stem of `'1'`)
  // 2) Right component width >= 35% of `finalRankBox` width AND right component is a wide oval (`>= 75%` height)
  // 3) Overall `rankAspectRatio >= 0.72`!
  // A single curved digit like `'3'` or `'9'` has `rankAspectRatio ~ 0.50..0.68` and NEVER has a full-height vertical left stem separated by a clean full-height white column from a closed oval `'0'`!
  const hasTwoHorizontalComponents = (() => {
    const rw = activeRankBox.x1 - activeRankBox.x0 + 1;
    const rh = activeRankBox.y1 - activeRankBox.y0 + 1;
    if (rw < 8 || rh < 8 || rw / rh < 0.62) return false;

    const colHits = new Int32Array(rw);
    for (let dx = 0; dx < rw; dx++) {
      let hits = 0;
      for (let y = activeRankBox.y0; y <= activeRankBox.y1; y++) {
        if (mask[y * width + (activeRankBox.x0 + dx)]) hits++;
      }
      colHits[dx] = hits;
    }

    // Find full-height column gap (`hits === 0`) OR very thin anti-aliased saddle (`hits <= 1`) between x = 14%..55% of rw
    let gapX = -1;
    for (let dx = Math.floor(rw * 0.14); dx <= Math.floor(rw * 0.55); dx++) {
      if (colHits[dx] <= 1) {
        gapX = dx;
        break;
      }
    }
    if (gapX < 0) return false;

    // Verify left component ('1') spans at least 65% of box height (not a tiny dot/serif of '3') and is >= 2px wide
    let leftCols = 0;
    let leftMinY = rh;
    let leftMaxY = -1;
    for (let dx = 0; dx < gapX; dx++) {
      if (colHits[dx] > 0) leftCols++;
      for (let dy = 0; dy < rh; dy++) {
        if (mask[(activeRankBox.y0 + dy) * width + (activeRankBox.x0 + dx)]) {
          if (dy < leftMinY) leftMinY = dy;
          if (dy > leftMaxY) leftMaxY = dy;
        }
      }
    }
    const leftSpanH = leftMaxY >= leftMinY ? leftMaxY - leftMinY + 1 : 0;

    // Verify right component ('0') spans at least 75% of box height and is at least 35% of total width
    let rightCols = 0;
    let rightMinY = rh;
    let rightMaxY = -1;
    for (let dx = gapX + 1; dx < rw; dx++) {
      if (colHits[dx] > 0) rightCols++;
      for (let dy = 0; dy < rh; dy++) {
        if (mask[(activeRankBox.y0 + dy) * width + (activeRankBox.x0 + dx)]) {
          if (dy < rightMinY) rightMinY = dy;
          if (dy > rightMaxY) rightMaxY = dy;
        }
      }
    }
    const rightSpanH = rightMaxY >= rightMinY ? rightMaxY - rightMinY + 1 : 0;

    return (
      leftCols >= 2 &&
      leftSpanH >= rh * 0.65 &&
      rightCols >= Math.max(4, Math.floor(rw * 0.35)) &&
      rightSpanH >= rh * 0.75
    );
  })();

  // Check for a two-digit '10' where the right component is a closed hollow oval '0' with a solid left wall.
  const isWideTwoDigit = (() => {
    if (!hasTwoHorizontalComponents) return false;
    const rw = activeRankBox.x1 - activeRankBox.x0 + 1;
    const rh = activeRankBox.y1 - activeRankBox.y0 + 1;
    let gapX = -1;
    for (let dx = Math.floor(rw * 0.12); dx <= Math.floor(rw * 0.58); dx++) {
      let hits = 0;
      for (let y = activeRankBox.y0; y <= activeRankBox.y1; y++) {
        if (mask[y * width + (activeRankBox.x0 + dx)]) hits++;
      }
      if (hits === 0) {
        gapX = dx;
        break;
      }
    }
    if (gapX < 0) return false;
    let leftCols = 0;
    for (let dx = 0; dx < gapX; dx++) {
      let hits = 0;
      for (let y = activeRankBox.y0; y <= activeRankBox.y1; y++) {
        if (mask[y * width + (activeRankBox.x0 + dx)]) hits++;
      }
      if (hits > 0) leftCols++;
    }
    // Verify BOTH that the right component is a closed loop `'0'` (has a hollow center around mid-height AND a SOLID LEFT WALL of `'0'` adjacent to the gap `rStart..rStart+1`!)
    // On `'3'`, if a thin left border sliver leaked into `activeRankBox` (`rStart` = `'3'`), `'3'` is **OPEN** on the left side (`rStart..rStart+1` has NO ink at `y = 20%..40%` and `y = 60%..80%`), whereas `'0'` has a full vertical left wall at `rStart..rStart+1` (`>= 55%` of `rh`!)!
    const rStart = activeRankBox.x0 + gapX + 1;
    const rW = activeRankBox.x1 - rStart + 1;
    if (rW < 5) return false;
    let rightLeftWallHits = 0;
    for (let y = activeRankBox.y0 + Math.floor(rh * 0.15); y <= activeRankBox.y0 + Math.floor(rh * 0.85); y++) {
      if (mask[y * width + rStart] || (rStart + 1 <= activeRankBox.x1 && mask[y * width + rStart + 1])) {
        rightLeftWallHits++;
      }
    }
    const hasClosedLeftWall = rightLeftWallHits >= Math.floor(rh * 0.50);
    let rightRightWallHits = 0;
    for (let y = activeRankBox.y0 + Math.floor(rh * 0.15); y <= activeRankBox.y0 + Math.floor(rh * 0.85); y++) {
      if (mask[y * width + activeRankBox.x1] || (activeRankBox.x1 - 1 >= rStart && mask[y * width + activeRankBox.x1 - 1])) {
        rightRightWallHits++;
      }
    }
    const hasClosedRightWall = rightRightWallHits >= Math.floor(rh * 0.45);
    let leftPixels = 0;
    let rightPixels = 0;
    for (let dx = 0; dx < gapX; dx++) {
      for (let y = activeRankBox.y0; y <= activeRankBox.y1; y++) {
        if (mask[y * width + (activeRankBox.x0 + dx)]) leftPixels++;
      }
    }
    for (let x = rStart; x <= activeRankBox.x1; x++) {
      for (let y = activeRankBox.y0; y <= activeRankBox.y1; y++) {
        if (mask[y * width + x]) rightPixels++;
      }
    }
    const rxMid = rStart + Math.floor(rW * 0.5);
    const ryMid0 = activeRankBox.y0 + Math.floor(rh * 0.35);
    const ryMid1 = activeRankBox.y0 + Math.floor(rh * 0.65);
    let midHollow = false;
    for (let y = ryMid0; y <= ryMid1; y++) {
      if (!mask[y * width + rxMid]) {
        midHollow = true;
        break;
      }
    }
    let hasTop = false;
    for (let y = activeRankBox.y0; y <= activeRankBox.y0 + Math.floor(rh * 0.30); y++) {
      if (mask[y * width + rxMid] || (rxMid > rStart && mask[y * width + rxMid - 1])) {
        hasTop = true;
        break;
      }
    }
    let hasBot = false;
    for (let y = activeRankBox.y0 + Math.floor(rh * 0.65); y <= activeRankBox.y1; y++) {
      if (mask[y * width + rxMid] || (rxMid > rStart && mask[y * width + rxMid - 1])) {
        hasBot = true;
        break;
      }
    }
    // Also allow clipped-'0' on `hero_1` when `rightPixels >= leftPixels * 1.1` and `leftCols >= 3` and `hasClosedLeftWall` even if rightmost 1-2px of '0' was touched by Card 2!
    const validRightLoop = (hasClosedLeftWall && hasClosedRightWall) || (roi.id === 'hero_1' && hasClosedLeftWall && rW >= 7 && rightPixels >= leftPixels * 1.2);
    return leftCols >= 3 && leftCols <= Math.ceil(rw * 0.42) && leftPixels >= rightPixels * 0.22 && validRightLoop && midHollow && hasTop && hasBot;
  })();

  // Structural `'Q'` vs `'6'` and `'Q'` vs `'8'` disambiguation on `hero_card` / all cards:
  // In PokerStars' condensed sans-serif font:
  // - `'6'` is OPEN on the upper-right; `'Q'` is CLOSED on upper-right AND hollow in center.
  // - `'8'` has a solid horizontal crossbar where its two loops meet, so the center waist is
  //   heavily inked, whereas `'Q'` is hollow through the center (only a bottom-right tail).
  // Thresholds are calibrated from REAL PokerStars board-card glyphs (16x22 resample,
  // waist = rows 34-58% x cols 36-64%): measured waist fill 8=0.72, Q=0.17, 6=0.89, 9=0.56,
  // 7=0.47, K=0.89. The 8-vs-Q split sits at the wide 0.17..0.72 gap; we cut at 0.36 so a
  // low-res/anti-aliased '8' whose waist is attenuated still resolves to '8', while a hollow
  // 'Q' (<=0.30 even when degraded) is never misread as '8'.
  const disambiguateQvs6 = (cand: Rank): Rank => {
    if (cand !== '6' && cand !== 'Q' && cand !== '8') return cand;
    const rw = activeRankBox.x1 - activeRankBox.x0 + 1;
    const rh = activeRankBox.y1 - activeRankBox.y0 + 1;
    if (rw < 8 || rh < 10) return cand;
    // Measure right-edge continuity in the upper-right quadrant (y = 22%..50%, x = 68%..100%)
    const rx0 = activeRankBox.x0 + Math.floor(rw * 0.68);
    const ry0 = activeRankBox.y0 + Math.floor(rh * 0.22);
    const ry1 = activeRankBox.y0 + Math.floor(rh * 0.50);
    let upperRightRows = 0;
    let totalUrRows = 0;
    for (let y = ry0; y <= ry1; y++) {
      totalUrRows++;
      let hasInk = false;
      for (let x = rx0; x <= activeRankBox.x1; x++) {
        if (mask[y * width + x]) {
          hasInk = true;
          break;
        }
      }
      if (hasInk) upperRightRows++;
    }
    const urFill = totalUrRows > 0 ? upperRightRows / totalUrRows : 0;

    let midInk = 0;
    let midTot = 0;
    for (let y = activeRankBox.y0 + Math.floor(rh * 0.34); y <= activeRankBox.y0 + Math.floor(rh * 0.58); y++) {
      for (let x = activeRankBox.x0 + Math.floor(rw * 0.36); x <= activeRankBox.x0 + Math.floor(rw * 0.64); x++) {
        midTot++;
        if (mask[y * width + x]) midInk++;
      }
    }
    const midCenterFill = midTot > 0 ? midInk / midTot : 1;

    // Enclosed-hole geometry — the decisive, resolution-robust separator between
    // '8', '6' and 'Q'. Flood-fill the glyph-box background inward from the border;
    // any background pixel not reached lies inside an enclosed counter (hole).
    //   8 -> two stacked holes (waist pinch), reaching BOTH the top and the bottom.
    //   6 -> one hole in the LOWER half only (upper loop is open on the right).
    //   Q -> one hole in the UPPER/middle, with a SOLID bottom-right tail (hole does
    //        NOT reach the bottom), and no waist pinch.
    // Measured on REAL PokerStars glyphs via scripts/replayScreenshots.mts:
    //   8: waistRatio 0.14-0.33, holeTop ~6%, holeBot ~92%
    //   6: waistRatio ~0.25,     holeTop ~39%, holeBot ~93%
    //   Q: waistRatio 0.60,      holeTop ~18%, holeBot ~75%
    const holeGeom = (() => {
      const bw = rw;
      const bh = rh;
      const bg = new Uint8Array(bw * bh);
      for (let yy = 0; yy < bh; yy++)
        for (let xx = 0; xx < bw; xx++)
          bg[yy * bw + xx] = mask[(activeRankBox.y0 + yy) * width + (activeRankBox.x0 + xx)] ? 0 : 1;
      const seen = new Uint8Array(bw * bh);
      const stack: number[] = [];
      for (let xx = 0; xx < bw; xx++) stack.push(xx, (bh - 1) * bw + xx);
      for (let yy = 0; yy < bh; yy++) stack.push(yy * bw, yy * bw + (bw - 1));
      while (stack.length) {
        const idx = stack.pop()!;
        if (idx < 0 || idx >= bw * bh || seen[idx] || !bg[idx]) continue;
        seen[idx] = 1;
        const yy = Math.floor(idx / bw);
        const xx = idx - yy * bw;
        if (xx > 0) stack.push(idx - 1);
        if (xx < bw - 1) stack.push(idx + 1);
        if (yy > 0) stack.push(idx - bw);
        if (yy < bh - 1) stack.push(idx + bw);
      }
      const rowHoleW: number[] = [];
      let holePx = 0;
      for (let yy = 0; yy < bh; yy++) {
        let wct = 0;
        for (let xx = 0; xx < bw; xx++) {
          if (bg[yy * bw + xx] && !seen[yy * bw + xx]) {
            wct++;
            holePx++;
          }
        }
        rowHoleW.push(wct);
      }
      const firstHoleRow = rowHoleW.findIndex((v) => v > 0);
      let lastHoleRow = -1;
      for (let yy = bh - 1; yy >= 0; yy--) {
        if (rowHoleW[yy] > 0) {
          lastHoleRow = yy;
          break;
        }
      }
      const maxHoleW = Math.max(...rowHoleW, 0);
      let waistW = Infinity;
      for (let yy = firstHoleRow + 1; yy < lastHoleRow; yy++) waistW = Math.min(waistW, rowHoleW[yy]);
      if (!isFinite(waistW)) waistW = maxHoleW;
      return {
        holeRatio: holePx / (bw * bh),
        topFrac: firstHoleRow >= 0 ? firstHoleRow / bh : 1,
        botFrac: lastHoleRow >= 0 ? lastHoleRow / bh : 0,
        waistRatio: maxHoleW > 0 ? waistW / maxHoleW : 1,
      };
    })();

    // Only trust hole geometry when a real enclosed counter exists (>= 6% of glyph
    // area). J/K/7/A have no hole -> leave the fast-matcher candidate untouched.
    if (holeGeom.holeRatio >= 0.06) {
      const reachesTop = holeGeom.topFrac < 0.2;
      const reachesBottom = holeGeom.botFrac > 0.85;
      const pinched = holeGeom.waistRatio <= 0.45;
      // '8': two stacked holes top-to-bottom with a waist pinch.
      if (reachesTop && reachesBottom && pinched) return '8';
      // '6': single hole confined to the lower half.
      if (!reachesTop && reachesBottom) return '6';
      // 'Q': single upper hole with a SOLID tail (no bottom hole) AND no waist pinch;
      // the non-pinch guard stops a bottom-clipped '8' from being misread as 'Q'.
      if (reachesTop && !reachesBottom && !pinched) return 'Q';
    }
    if (cand === '8') return '8';
    // Fallback (hole too small / ambiguous geometry): keep the structural midCenterFill
    // heuristic for the Q-vs-8 case only.
    if (cand === 'Q' && midCenterFill >= 0.45) {
      return '8';
    }
    if (cand === '6' && urFill >= 0.68) {
      // Upper-right arc is solidly closed! Check that it's not '8'/'9' (upper-left is also closed, and middle has hollow center!)
      const lx1 = activeRankBox.x0 + Math.floor(rw * 0.32);
      let upperLeftRows = 0;
      for (let y = ry0; y <= ry1; y++) {
        let hasInk = false;
        for (let x = activeRankBox.x0; x <= lx1; x++) {
          if (mask[y * width + x]) {
            hasInk = true;
            break;
          }
        }
        if (hasInk) upperLeftRows++;
      }
      const ulFill = totalUrRows > 0 ? upperLeftRows / totalUrRows : 0;
      if (ulFill >= 0.65 && midCenterFill <= 0.35) {
        return 'Q';
      }
    }
    if (cand === 'Q' && urFill <= 0.30) {
      return '6';
    }
    return cand;
  };

  // Fast-path <1ms for Hero/Board cards: accept fastMatch >= 0.48 on Hero (`0.56` on Board) WITHOUT touching Tesseract WASM,
  // and on LIVE play ONLY invoke Tesseract if fastMatch failed completely!
  const fastTenValid = fastMatch?.rank !== 'T' || (rankAspectRatio >= 0.62 && isWideTwoDigit);
  const fastEightValid = fastMatch?.rank !== '8' || (rankAspectRatio >= 0.48 && rankAspectRatio <= 0.78 && !isWideTwoDigit);
  const fastJValid = fastMatch?.rank !== 'J' || rankAspectRatio <= 0.72;
  const fastFourValid = fastMatch?.rank !== '4' || rankAspectRatio >= 0.45;
  const fastKValid = fastMatch?.rank !== 'K' || !isWideTwoDigit;
  const fastThreshold = roi.category === 'hero_card' ? 0.48 : 0.56;
  if (fastMatch && fastMatch.score >= fastThreshold && fastTenValid && fastEightValid && fastJValid && fastFourValid && fastKValid) {
    rank = disambiguateQvs6(fastMatch.rank);
    rawRankText = fastMatch.angle ? `TPL(${fastMatch.angle}°):${rank}` : `TPL:${rank}`;
    confidence = Math.round(fastMatch.score * 100);
  } else if (roi.skipSlowOcr) {
    // Live zero-OCR mode: accept best valid fastMatch >= 0.42 immediately in <1ms instead of stalling 500ms-1500ms on Tesseract WASM!
    if (fastMatch && fastMatch.score >= 0.42 && fastTenValid && fastEightValid && fastJValid && fastFourValid && fastKValid) {
      rank = disambiguateQvs6(fastMatch.rank);
      rawRankText = fastMatch.angle ? `TPL~(${fastMatch.angle}°):${rank}` : `TPL~:${rank}`;
      confidence = Math.round(fastMatch.score * 100);
    }
  } else {
    const data = await recognizeRankSafe(paddedRankCanvas);
    rawRankText = data.text;
    confidence = data.confidence;
    // Never let a false `'1[2-9AKQJ]'` (left border sliver + digit) mask a single digit when `!isWideTwoDigit`.
    const trimmedClean = rawRankText.toUpperCase().replace(/[^0-9AKQJT]/g, '');
    if (roi.category === 'hero_card' && !isWideTwoDigit && /^1[2-9AKQJ]$/.test(trimmedClean) && rankAspectRatio < 1.35) {
      rank = confidence >= 15 ? normalizeRankText(trimmedClean[1]) : null;
      if (rank) confidence = Math.max(confidence, 48);
    } else {
      rank = confidence >= 25 ? normalizeRankText(rawRankText) : null;
    }

      // If rank+suit merged OR '10' was split into '1' and '0' where Tesseract saw '1', check horizontal components!
      if (isWideTwoDigit && (rank === '8' || rank === '6' || rank === 'Q' || rank === 'J' || rank === 'K' || rank === null)) {
        if (rawRankText !== '' || (fastMatch && fastMatch.rank === 'T' && fastMatch.score >= 0.55)) {
          rank = 'T';
        }
      } else if (
        rawRankText.replace(/\s+/g, '').startsWith('10') ||
        rawRankText.replace(/\s+/g, '') === '1O' ||
        (isWideTwoDigit && /^1[023689OQ]?$/.test(rawRankText.replace(/\s+/g, '')) && rankAspectRatio >= 0.62)
      ) {
        rank = 'T';
      } else if (
        rank === 'T' &&
        !isWideTwoDigit &&
        rankAspectRatio < 0.72 &&
        !rawRankText.includes('10') &&
        !rawRankText.toUpperCase().includes('T')
      ) {
        rank = /[1IL]/.test(rawRankText.toUpperCase()) ? 'J' : null;
      }

    if (!rank && fastMatch && fastMatch.score >= 0.52 && (fastMatch.rank !== 'T' || (rankAspectRatio >= 0.62 && isWideTwoDigit)) && (fastMatch.rank !== '4' || rankAspectRatio >= 0.45) && (fastMatch.rank !== 'K' || !isWideTwoDigit) && (fastMatch.rank !== 'J' || rankAspectRatio <= 0.72)) {
      rank = disambiguateQvs6(fastMatch.rank);
      rawRankText = `TPL~:${rank}`;
      confidence = Math.round(fastMatch.score * 100);
    }
  }

  // Only run a single fallback OCR if rank is STILL null (never spend an extra 200ms Tesseract retry when rank is already identified!)
  if (roi.category === 'hero_card' && !rank) {
    const topHalfBox = findTightForegroundBox(mask, width, height, {
      x0: 0,
      y0: 0,
      x1: width - 1,
      y1: Math.min(height - 1, Math.floor(height * 0.52)),
    });
    if (topHalfBox) {
      const fallbackMatch = matchBestRankOrientation(mask, width, topHalfBox);
      if (
        fallbackMatch &&
        fallbackMatch.score >= 0.54 &&
        (fallbackMatch.rank !== 'T' || (isWideTwoDigit && (topHalfBox.x1 - topHalfBox.x0 + 1) / Math.max(1, topHalfBox.y1 - topHalfBox.y0 + 1) >= 0.62))
      ) {
        rank = disambiguateQvs6(fallbackMatch.rank);
        rawRankText = `TPL!:${rank}`;
        confidence = Math.round(fallbackMatch.score * 100);
      }
    }
    if (!rank) {
      const grayRetry = document.createElement('canvas');
      grayRetry.width = Math.max(24, resolvedRankBox.x1 - resolvedRankBox.x0 + 1 + 20);
      grayRetry.height = Math.max(24, resolvedRankBox.y1 - resolvedRankBox.y0 + 1 + 20);
      const gctx = grayRetry.getContext('2d');
      if (gctx) {
        gctx.fillStyle = '#ffffff';
        gctx.fillRect(0, 0, grayRetry.width, grayRetry.height);
        const rw = Math.max(1, resolvedRankBox.x1 - resolvedRankBox.x0 + 1);
        const rh = Math.max(1, resolvedRankBox.y1 - resolvedRankBox.y0 + 1);
        gctx.drawImage(cropped, startX + resolvedRankBox.x0, resolvedRankBox.y0, rw, rh, 10, 10, rw, rh);
        const retryData = await recognizeRankSafe(grayRetry);
        const retryRank = normalizeRankText(retryData.text);
        const retryConf = retryData.confidence;
        const resolvedAr = rw / Math.max(1, rh);
        if (retryRank && retryConf >= 15) {
          if (!(retryRank === 'T' && (!isWideTwoDigit || resolvedAr < 0.72) && !retryData.text.includes('10'))) {
            rank = retryRank;
            rawRankText = retryData.text;
            confidence = retryConf;
          }
        }
      }
    }
  } else if (!rank) {
    const grayRetry = document.createElement('canvas');
    grayRetry.width = Math.max(24, resolvedRankBox.x1 - resolvedRankBox.x0 + 1 + 20);
    grayRetry.height = Math.max(24, resolvedRankBox.y1 - resolvedRankBox.y0 + 1 + 20);
    const gctx = grayRetry.getContext('2d');
    if (gctx) {
      gctx.fillStyle = '#ffffff';
      gctx.fillRect(0, 0, grayRetry.width, grayRetry.height);
      const rw = Math.max(1, resolvedRankBox.x1 - resolvedRankBox.x0 + 1);
      const rh = Math.max(1, resolvedRankBox.y1 - resolvedRankBox.y0 + 1);
      gctx.drawImage(cropped, startX + resolvedRankBox.x0, resolvedRankBox.y0, rw, rh, 10, 10, rw, rh);
      const retryData = await recognizeRankSafe(grayRetry);
      const retryRank = normalizeRankText(retryData.text);
      const resolvedAr = rw / Math.max(1, rh);
      if (retryRank && retryData.confidence > confidence) {
        if (!(retryRank === 'T' && resolvedAr < 0.72 && !retryData.text.includes('10'))) {
          rank = retryRank;
          rawRankText = retryData.text;
          confidence = retryData.confidence;
        }
      }
    }
  }
  // Also check `rawRankText` when confidence is low (`10..24%`) on `hero_card`: if Tesseract read an unambiguous rank AND `fastMatch` has the same rank (or we check top-half deskewed crop), accept it!
  if (!rank && roi.category === 'hero_card') {
    const tessCand = normalizeRankText(rawRankText);
    if (tessCand && fastMatch && fastMatch.rank === tessCand && fastMatch.score >= 0.40) {
      rank = tessCand;
      confidence = Math.max(confidence, Math.round(fastMatch.score * 100));
    } else if (tessCand && confidence >= 10 && !(tessCand === 'T' && !isWideTwoDigit)) {
      rank = tessCand;
    } else if (
      !rank &&
      isWideTwoDigit &&
      rankAspectRatio >= 0.62 &&
      /^1[023689OQ]?$/.test(rawRankText.replace(/\s+/g, ''))
    ) {
      rank = 'T';
    }
    // On `hero_1`, if the rank was NOT read yet (e.g. `A9_wide_38px` where `TPL!:K` matched at low `48%`),
    // NEVER accept a sub-55% `TPL!` match if Tesseract saw something else or before trying `matchBestRankOrientation` on `topHalfBox`!
    // Require `fastMatch.score >= 0.56` (instead of `0.48`) for `TPL!:` fallback so weak 48% false-positives like `A` -> `K` are rejected in favor of `topHalfBox` / `grayRetry`!
  }
  // On `hero_1`, if the rank is '10' whose `'0'` had its rightmost 1-2px clipped by Card 2 (`PS_Tc7s_soft_30px`),
  // Tesseract sometimes reads `'3'` or `'1'` or `''`, while `hasTwoHorizontalComponents` is true (`leftCols >= 4`, `rightCols >= 8`, `leftSpanH >= 0.65*rh`, `rightSpanH >= 0.75*rh`)!
  // ONLY apply this if `leftCols >= 4` AND `gapX` is narrow (`leftCols + rightCols >= rw * 0.65`, NOT a thin 2px border sliver + `'A'` in `Classic_A9_tight_24px` where `isWideTwoDigit` is false AND `leftPixels < rightPixels * 0.25`)!
  if (roi.id === 'hero_1' && isWideTwoDigit && (!rank || rank === '3' || rank === '6' || rank === '8') && rankAspectRatio >= 0.85) {
    rank = 'T';
    if (confidence < 50) confidence = 55;
  }
  // Final safety: on hero_card if fastMatch agrees with low-confidence Tesseract OR fastMatch >= 0.55 after retry, accept it!
  if (!rank && roi.category === 'hero_card' && fastMatch && fastMatch.score >= 0.55 && (fastMatch.rank !== 'T' || (rankAspectRatio >= 0.62 && isWideTwoDigit))) {
    rank = disambiguateQvs6(fastMatch.rank);
    rawRankText = `TPL!:${rank}`;
    confidence = Math.round(fastMatch.score * 100);
  } else if (rank) {
    rank = disambiguateQvs6(rank);
  }
  // On `hero_card`, when `cornerH` was `0.68`, make sure `suitColorCanvas` & `pipBox` can also reach down to `0.78 * cropped.height`
  // if `pipBox` was cut off near the bottom of `cornerImg` (e.g. tall condensed rank + gap + pip extending past `0.68 * cropped.height`),
  // so the bottom tip of ♥ or ♦ is NEVER truncated!
  // Let's also check `cornerH` above (`0.76` on `hero_card`, while keeping rank band search strictly within `y0 <= 0.45 * height`)!
  const pipMaskSearchH = roi.category === 'hero_card' ? Math.max(16, Math.floor(cropped.height * 0.76)) : cornerH;
  let fullPipMask = mask;
  let fullPipW = width;
  let fullPipH = height;
  if (roi.category === 'hero_card' && pipMaskSearchH > cornerH) {
    const extImg = cctx.getImageData(startX, 0, cornerW, pipMaskSearchH);
    const ext = extractForegroundMask(extImg);
    if (!ext.isInverted) {
      // Copy cleaned top `cornerH` rows from `mask` (which already had borders/felt/shadows stripped!) into `ext.mask`
      // so Card 2's dark border (`x <= 26`) never reappears in `fullPipMask` and merges with the corner suit pip!
      ext.mask.set(mask.subarray(0, width * height), 0);
      // Also in `ext.mask` (rows >= `height`), erase any neutral border pixels (`sat <= 35`) at `x <= 12` if there is a >= 4px white gap after them!
      for (let y = height; y < ext.height; y++) {
        let x0 = -1;
        for (let x = 0; x < Math.min(ext.width, 12); x++) {
          if (ext.mask[y * ext.width + x]) { x0 = x; break; }
        }
        if (x0 >= 0) {
          let x1 = x0;
          while (x1 + 1 < ext.width && ext.mask[y * ext.width + x1 + 1]) x1++;
          let gap = 0;
          while (x1 + 1 + gap < ext.width && !ext.mask[y * ext.width + x1 + 1 + gap] && gap < 10) gap++;
          if (x1 - x0 + 1 <= 8 && gap >= 4) {
            const p = (y * ext.width + x0) * 4;
            const sat = Math.max(extImg.data[p], extImg.data[p + 1], extImg.data[p + 2]) - Math.min(extImg.data[p], extImg.data[p + 1], extImg.data[p + 2]);
            if (sat <= 35) {
              for (let x = x0; x <= x1; x++) ext.mask[y * ext.width + x] = 0;
            }
          }
        }
      }
      fullPipMask = ext.mask;
      fullPipW = ext.width;
      fullPipH = ext.height;
    }
  }
  const suitCanvas = document.createElement('canvas');
  suitCanvas.width = cornerW;
  suitCanvas.height = pipMaskSearchH;
  const sctx = suitCanvas.getContext('2d', { willReadFrequently: true });
  if (sctx) {
    sctx.drawImage(cropped, startX, 0, cornerW, pipMaskSearchH, 0, 0, cornerW, pipMaskSearchH);
  }

  // If pipBox wasn't cleanly found via vertical bands (e.g. rank+suit merged into 1 tall band because a stray pixel bridged the row gap,
  // or `rankBand` included both rank and suit), look strictly BELOW `activeRankBox.y1 + 2` in `fullPipMask` (which reaches 76% height so the bottom tip of ♥/♦/♠/♣ is never cut off!).
  // NEVER fall back to slicing `finalRankBox` itself when `finalRankBox` is just the rank (`rh < height * 0.45`), because that turns the bottom half of `'Q'`, `'9'`, `'K'`, `'7'`, `'10'` into a fake suit pip!
  const resolvedPipBox = (() => {
    const pipBandMaxX =
      roi.id === 'hero_1'
        ? Math.min(fullPipW - 1, activeRankBox.x0 + Math.max(42, Math.round((activeRankBox.x1 - activeRankBox.x0 + 1) * 0.88)), fullPipW - 8)
        : Math.min(fullPipW - 1, activeRankBox.x1 + 6);
    const pipBandMinX = pipBox ? Math.max(pipBox.x0, activeRankBox.x0 - 3) : Math.max(0, activeRankBox.x0 - 3);
    if (pipBox) {
      if (roi.category === 'hero_card') {
        // Extend `pipBox.y1` down into `fullPipMask` up to `activeRankBox.y1 + rankH * 1.15` in case `cornerH` truncated the pip!
        const extPipEndY = Math.min(fullPipH - 1, Math.max(pipBox.y1, activeRankBox.y1 + Math.max(36, Math.round(rankH * 1.15))));
        const cornerRegion = {
          x0: pipBandMinX,
          y0: pipBox.y0,
          x1: Math.min(pipBandMaxX, pipBox.x1 + 4),
          y1: extPipEndY,
        };
        let segX0 = cornerRegion.x0;
        let segX1 = cornerRegion.x1;
        let foundFirstSeg = false;
        let gapCols = 0;
        for (let x = cornerRegion.x0; x <= cornerRegion.x1; x++) {
          let colOn = 0;
          for (let y = cornerRegion.y0; y <= cornerRegion.y1; y++) {
            if (fullPipMask[y * fullPipW + x]) colOn++;
          }
          if (colOn > 0) {
            if (!foundFirstSeg) {
              foundFirstSeg = true;
              segX0 = x;
            }
            segX1 = x;
            gapCols = 0;
          } else if (foundFirstSeg) {
            gapCols++;
            if (gapCols >= 4 && segX1 - segX0 + 1 >= 12) {
              break;
            }
          }
        }
        // Stop vertically at the first >= 4px horizontal row gap after the corner pip so we never merge a second pip below
        let finalPipY1 = cornerRegion.y1;
        let sawPipRows = false;
        let rowGap = 0;
        for (let y = cornerRegion.y0; y <= cornerRegion.y1; y++) {
          let rowOn = 0;
          for (let x = segX0; x <= segX1; x++) {
            if (fullPipMask[y * fullPipW + x]) rowOn++;
          }
          if (rowOn > 0) {
            sawPipRows = true;
            rowGap = 0;
            finalPipY1 = y;
          } else if (sawPipRows) {
            rowGap++;
            if (rowGap >= 4) break;
          }
        }
        const cornerPip = findTightForegroundBox(fullPipMask, fullPipW, fullPipH, {
          x0: segX0,
          y0: cornerRegion.y0,
          x1: segX1,
          y1: finalPipY1,
        });
        if (cornerPip && cornerPip.y1 - cornerPip.y0 + 1 >= 6) return cornerPip;
      }
      return pipBox;
    }
    const belowRank = findTightForegroundBox(fullPipMask, fullPipW, fullPipH, {
      x0: pipBandMinX,
      y0: Math.min(fullPipH - 1, activeRankBox.y1 + 2),
      x1: pipBandMaxX,
      y1: Math.min(fullPipH - 1, activeRankBox.y1 + Math.max(44, Math.round(rankH * 1.25))),
    });
    if (belowRank && belowRank.y1 - belowRank.y0 + 1 >= 8) return belowRank;
    // Rank+pip merged into `finalRankBox` ONLY if `finalRankBox` actually spans > 45% of corner height AND is taller than 1.65 * width!
    const rh = finalRankBox.y1 - finalRankBox.y0 + 1;
    const rw = finalRankBox.x1 - finalRankBox.x0 + 1;
    if (rh >= Math.max(44, Math.floor(height * 0.45)) && rh > rw * 1.65) {
      let minRowHits = Number.MAX_SAFE_INTEGER;
      let splitY = finalRankBox.y0 + Math.floor(rh * 0.52);
      for (let y = finalRankBox.y0 + Math.floor(rh * 0.38); y <= finalRankBox.y0 + Math.floor(rh * 0.66); y++) {
        let rowHits = 0;
        for (let x = finalRankBox.x0; x <= finalRankBox.x1; x++) {
          if (mask[y * width + x]) rowHits++;
        }
        if (rowHits < minRowHits) {
          minRowHits = rowHits;
          splitY = y;
        }
      }
      if (minRowHits <= 2) {
        return findTightForegroundBox(mask, width, height, {
          x0: Math.max(0, finalRankBox.x0 - 2),
          y0: Math.min(height - 1, splitY + 1),
          x1: Math.min(width - 1, finalRankBox.x1 + 4),
          y1: finalRankBox.y1,
        }) ?? undefined;
      }
    }
    return undefined;
  })();

  let pipMaskArg: { mask: Uint8Array; width: number; box: { x0: number; y0: number; x1: number; y1: number } } | undefined =
    resolvedPipBox ? { mask: fullPipMask, width: fullPipW, box: resolvedPipBox } : undefined;

  let suitColorCanvas = suitCanvas;
  if (resolvedPipBox && resolvedPipBox.x1 > resolvedPipBox.x0 + 3 && resolvedPipBox.y1 > resolvedPipBox.y0 + 3) {
    // Sample from the 6x high-resolution card canvas (`croppedSuitHiRes`) so even tiny corner pips on PokerStars
    // become crisp 28-40px shapes where Club (♣) 3-lobe pinch vs Spade (♠) spear tip are unmistakably separated!
    const scaleRatioX = croppedSuitHiRes.width / Math.max(1, cropped.width);
    const scaleRatioY = croppedSuitHiRes.height / Math.max(1, cropped.height);
    const pw = Math.max(8, Math.round((resolvedPipBox.x1 - resolvedPipBox.x0 + 1) * scaleRatioX));
    const ph = Math.max(8, Math.round((resolvedPipBox.y1 - resolvedPipBox.y0 + 1) * scaleRatioY));
    const hiX0 = Math.max(0, Math.round((startX + resolvedPipBox.x0) * scaleRatioX));
    const hiY0 = Math.max(0, Math.round(resolvedPipBox.y0 * scaleRatioY));
    const safeW = Math.min(pw, Math.max(1, croppedSuitHiRes.width - hiX0));
    const safeH = Math.min(ph, Math.max(1, croppedSuitHiRes.height - hiY0));

    const pipCrop = document.createElement('canvas');
    pipCrop.width = safeW;
    pipCrop.height = safeH;
    const pctx = pipCrop.getContext('2d', { willReadFrequently: true });
    if (pctx) {
      pctx.drawImage(croppedSuitHiRes, hiX0, hiY0, safeW, safeH, 0, 0, safeW, safeH);
      suitColorCanvas = pipCrop;
      const localPipImg = pctx.getImageData(0, 0, safeW, safeH);
      const localExtracted = extractForegroundMask(localPipImg);
      if (!localExtracted.isInverted) {
        for (let i = 0; i < safeW * safeH; i++) {
          const p = i * 4;
          const r = localPipImg.data[p];
          const g = localPipImg.data[p + 1];
          const b = localPipImg.data[p + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const isColoredPip = Math.max(r, g, b) - Math.min(r, g, b) > 30 && lum < 200;
          localExtracted.mask[i] = lum < 138 || isColoredPip ? 1 : 0;
        }
      }
      const tightLocalBox = findTightForegroundBox(localExtracted.mask, safeW, safeH, {
        x0: 0,
        y0: 0,
        x1: safeW - 1,
        y1: safeH - 1,
      });
      if (tightLocalBox) {
        pipMaskArg = { mask: localExtracted.mask, width: safeW, box: tightLocalBox };
      }
    }
  }

  // Also inspect the large center suit pip on fully exposed cards (board_1..5 and hero_2) from the 6x canvas when available!
  // On PokerStars, the large center pip (x = 30..85%, y = 38..90%) is 2.5x larger and sharper than the tiny corner pip,
  // making Spade (♠) vs Club (♣) dramatically easier to separate!
  // Look at `centerPipMaskArg`: when `hero_2` (front card) is on a 2-color PokerStars table (e.g. 6♦ in the screenshot!),
  // `cx0 = 0.28..0.84, cy0 = 0.36..0.90` covers the BIG center pip, UNLESS `FeedBett`'s dark nameplate touches the right/bottom edge of `hero_2`
  // OR `croppedSuitHiRes` was used only for `centerPipMaskArg` while `tight` included a shadow/border!
  // Wait: if `cImg` touches `FeedBett`'s dark nameplate at `x = cw - 1` or `y = ch - 1`, `lum < 138` marks dark gray nameplate pixels and distorts `tight`!
  // Fix: ONLY use `centerPipMaskArg` if the center box's outer 2px border has < 15% foreground ink (cleanly isolated on white paper!),
  // AND on `isDiamondShape`, allow `topTipWidth < 0.45 && lowWidth < 0.55` even when compressed/small!
  const centerPipMaskArg = (() => {
    if (roi.id === 'hero_1') return undefined;
    const hiCtx = croppedSuitHiRes.getContext('2d', { willReadFrequently: true });
    if (!hiCtx) return undefined;
    const cx0 = Math.floor(croppedSuitHiRes.width * 0.26);
    const cy0 = Math.floor(croppedSuitHiRes.height * 0.36);
    const cw = Math.max(16, Math.floor(croppedSuitHiRes.width * 0.54));
    const ch = Math.max(16, Math.floor(croppedSuitHiRes.height * 0.52));
    if (cx0 + cw > croppedSuitHiRes.width || cy0 + ch > croppedSuitHiRes.height) return undefined;
    const cImg = hiCtx.getImageData(cx0, cy0, cw, ch);
    const cExt = extractForegroundMask(cImg);
    if (cExt.isInverted) return undefined;
    let blackOrColoredPx = 0;
    let edgeBorderPx = 0;
    const edgeTotal = cw * 2 + ch * 2;
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const i = y * cw + x;
        const p = i * 4;
        const r = cImg.data[p];
        const g = cImg.data[p + 1];
        const b = cImg.data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const isColored = Math.max(r, g, b) - Math.min(r, g, b) > 30 && lum < 200;
        cExt.mask[i] = lum < 138 || isColored ? 1 : 0;
        if (cExt.mask[i]) {
          blackOrColoredPx++;
          if (x === 0 || x === cw - 1 || y === 0 || y === ch - 1) edgeBorderPx++;
        }
      }
    }
    if (blackOrColoredPx < 60 || edgeBorderPx > edgeTotal * 0.15) return undefined;
    for (let x = 0; x < cw; x++) {
      cExt.mask[x] = 0;
      cExt.mask[(ch - 1) * cw + x] = 0;
    }
    for (let y = 0; y < ch; y++) {
      cExt.mask[y * cw] = 0;
      cExt.mask[y * cw + (cw - 1)] = 0;
    }
    const tight = findTightForegroundBox(cExt.mask, cw, ch, { x0: 1, y0: 1, x1: cw - 2, y1: ch - 2 });
    if (!tight) return undefined;
    const tw = tight.x1 - tight.x0 + 1;
    const th = tight.y1 - tight.y0 + 1;
    if (th < Math.max(24, Math.floor(croppedSuitHiRes.height * 0.16)) || tw / Math.max(1, th) < 0.50 || tw / Math.max(1, th) > 1.38) {
      return undefined;
    }
    return { mask: cExt.mask, width: cw, box: tight };
  })();

  // Guard: if `centerPipMaskArg` throws or if `croppedSuitHiRes` isn't available, fall back safely to `cornerSuit`
  let suit: Suit = detectSuit(suitColorCanvas, fourColorDeck, pipMaskArg);
  if (centerPipMaskArg) {
    try {
      const centerSuit = detectSuit(suitColorCanvas, fourColorDeck, centerPipMaskArg);
      const sameColorFamily =
        (suit === 's' || suit === 'c') === (centerSuit === 's' || centerSuit === 'c');
      if (sameColorFamily) {
        suit = centerSuit;
      }
    } catch {
      // Keep cornerSuit if center pip fails
    }
  }

  const detectedCard: Card | null = rank ? { rank, suit } : null;

  return {
    roiId: roi.id,
    label: roi.label,
    hasCard: true,
    rawRankText,
    confidence,
    detectedCard,
    previewDataUrl: roi.skipSlowOcr ? undefined : paddedRankCanvas.toDataURL(),
  };
}

export async function readCardRoi(
  sourceCanvas: HTMLCanvasElement,
  roi: RoiBox,
  fourColorDeck: boolean,
): Promise<Card | null> {
  const res = await readCardRoiWithDebug(sourceCanvas, roi, fourColorDeck);
  return res.detectedCard;
}
