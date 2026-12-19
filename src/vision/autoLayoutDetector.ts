import { RoiBox } from '../types/poker';
import { DEFAULT_6MAX_ROIS } from './roiPresets';
import { hasCardFace } from './localReader';

/**
 * Fully automatic table geometry & card/text layout detector.
 * Eliminates manual ROI dragging by:
 * 1. Detecting the actual poker table felt oval bounding box inside the captured screen/window
 *    (ignoring browser chrome, chat boxes, and sidebars).
 * 2. Detecting bright/high-contrast card rectangles in the center (Board 1..5) and
 *    bottom (Hero 1..2, including half-overlapped hole cards).
 * 3. Detecting dark rounded seat nameplate boxes around the felt (Stacks) and chip bet pills (Bets),
 *    plus anchoring the Pot box directly above the Board cards.
 */

export interface TableBounds {
  x: number; // normalized 0..1
  y: number;
  w: number;
  h: number;
  feltX: number;
  feltY: number;
  feltW: number;
  feltH: number;
  confidence: number;
}

interface PixelRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  area: number;
}

/**
 * Finds the poker table felt oval & expanded table bounding box inside the full frame.
 */
export function detectTableBounds(canvas: HTMLCanvasElement): TableBounds {
  const sw = 160;
  const sh = 90;
  if (typeof document === 'undefined' || canvas.width === 0 || canvas.height === 0) {
    return { x: 0, y: 0, w: 1, h: 1, feltX: 0.08, feltY: 0.14, feltW: 0.84, feltH: 0.72, confidence: 0 };
  }
  const tmp = document.createElement('canvas');
  tmp.width = sw;
  tmp.height = sh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return { x: 0, y: 0, w: 1, h: 1, feltX: 0.08, feltY: 0.14, feltW: 0.84, feltH: 0.72, confidence: 0 };
  }

  ctx.drawImage(canvas, 0, 0, sw, sh);
  const img = ctx.getImageData(0, 0, sw, sh).data;

  const rowFelt = new Int32Array(sh);
  const colFelt = new Int32Array(sw);
  let totalFelt = 0;

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4;
      const r = img[i];
      const g = img[i + 1];
      const b = img[i + 2];

      // Require clear felt saturation so dark charcoal/olive UI & chat panels never count as felt
      const isGreenFelt = g > r + 16 && g > b + 12 && g >= 58 && g <= 200;
      const isBlueFelt = b > r + 18 && b >= 58 && g < 175;
      const isRedFelt = r > g + 20 && r > b + 18 && r >= 62 && r <= 195;

      if (isGreenFelt || isBlueFelt || isRedFelt) {
        rowFelt[y]++;
        colFelt[x]++;
        totalFelt++;
      }
    }
  }

  if (totalFelt >= sw * sh * 0.04) {
    const minFeltRow = Math.max(8, Math.floor(sw * 0.15));
    const minFeltCol = Math.max(6, Math.floor(sh * 0.14));

    // Find the largest contiguous vertical run of felt rows (ignores isolated green UI buttons below the table)
    let bestY0 = 0;
    let bestY1 = -1;
    let curY0 = -1;
    for (let y = 0; y < sh; y++) {
      if (rowFelt[y] >= minFeltRow) {
        if (curY0 === -1) curY0 = y;
      } else if (curY0 !== -1) {
        if (y - 1 - curY0 > bestY1 - bestY0) {
          bestY0 = curY0;
          bestY1 = y - 1;
        }
        curY0 = -1;
      }
    }
    if (curY0 !== -1 && sh - 1 - curY0 > bestY1 - bestY0) {
      bestY0 = curY0;
      bestY1 = sh - 1;
    }

    // Recompute horizontal felt span strictly within the contiguous table rows [bestY0..bestY1]
    const tableColFelt = new Int32Array(sw);
    for (let y = bestY0; y <= bestY1; y++) {
      for (let x = 0; x < sw; x++) {
        const i = (y * sw + x) * 4;
        const r = img[i];
        const g = img[i + 1];
        const b = img[i + 2];
        const isGreenFelt = g > r + 16 && g > b + 12 && g >= 58 && g <= 200;
        const isBlueFelt = b > r + 18 && b >= 58 && g < 175;
        const isRedFelt = r > g + 20 && r > b + 18 && r >= 62 && r <= 195;
        if (isGreenFelt || isBlueFelt || isRedFelt) tableColFelt[x]++;
      }
    }

    let fx0 = 0;
    while (fx0 < sw - 1 && tableColFelt[fx0] < Math.max(3, Math.floor((bestY1 - bestY0 + 1) * 0.15))) fx0++;
    let fx1 = sw - 1;
    while (fx1 > fx0 + 8 && tableColFelt[fx1] < Math.max(3, Math.floor((bestY1 - bestY0 + 1) * 0.15))) fx1--;

    if (bestY1 > bestY0 + 10) {
      const feltX = fx0 / sw;
      const feltY = bestY0 / sh;
      const feltW = (fx1 - fx0 + 1) / sw;
      const feltH = (bestY1 - bestY0 + 1) / sh;

      if (feltW >= 0.30 && feltH >= 0.22) {
        const padX = feltW * 0.08;
        const padTop = feltH * 0.08;
        const padBot = feltH * 0.14;
        const normX = Math.max(0, feltX - padX);
        const normY = Math.max(0, feltY - padTop);
        const normW = Math.min(1 - normX, feltW + padX * 2);
        const normH = Math.min(1 - normY, feltH + padTop + padBot);
        return {
          x: Number(normX.toFixed(4)),
          y: Number(normY.toFixed(4)),
          w: Number(normW.toFixed(4)),
          h: Number(normH.toFixed(4)),
          feltX: Number(feltX.toFixed(4)),
          feltY: Number(feltY.toFixed(4)),
          feltW: Number(feltW.toFixed(4)),
          feltH: Number(feltH.toFixed(4)),
          confidence: 0.92,
        };
      }
    }
    void minFeltCol;
  }

  return {
    x: 0,
    y: 0,
    w: 1,
    h: 1,
    feltX: 0.08,
    feltY: 0.14,
    feltW: 0.84,
    feltH: 0.72,
    confidence: 0.2,
  };
}

/**
 * Finds the exact normalized X fraction (0.20..0.60) of the dark dividing border line between
 * two overlapping Hero hole cards (e.g. 6♠ and 10♣ on PokerStars).
 */
function findHeroCardSeam(canvas: HTMLCanvasElement, merged: PixelRect): number | null {
  if (typeof document === 'undefined') return null;
  const dw = 100;
  const dh = 80;
  const tmp = document.createElement('canvas');
  tmp.width = dw;
  tmp.height = dh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const sx = Math.floor(merged.x0 * canvas.width);
  const sy = Math.floor(merged.y0 * canvas.height);
  const sw = Math.max(10, Math.floor(merged.w * canvas.width));
  const sh = Math.max(10, Math.floor(merged.h * canvas.height));
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;

  // Scan columns from 22% to 58% of merged card blob; a card-edge shadow/border is dark across most rows!
  let bestCol = -1;
  let bestDarkHits = -1;
  const xStart = Math.floor(dw * 0.22);
  const xEnd = Math.floor(dw * 0.58);
  for (let x = xStart; x <= xEnd; x++) {
    let darkHits = 0;
    for (let y = Math.floor(dh * 0.12); y < Math.floor(dh * 0.88); y++) {
      const idx = (y * dw + x) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      if (lum < 155) darkHits++;
    }
    if (darkHits > bestDarkHits) {
      bestDarkHits = darkHits;
      bestCol = x;
    }
  }
  if (bestCol < 0 || bestDarkHits < dh * 0.40) return null;
  return bestCol / dw;
}

/**
 * Connected-component bounding boxes of card-like bright/high-contrast regions inside a search window.
 */
function findCardComponentsInZone(
  canvas: HTMLCanvasElement,
  zone: { x: number; y: number; w: number; h: number },
): PixelRect[] {
  if (typeof document === 'undefined') return [];
  const dw = 320;
  const dh = 180;
  const tmp = document.createElement('canvas');
  tmp.width = dw;
  tmp.height = dh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];

  const sx = Math.floor(zone.x * canvas.width);
  const sy = Math.floor(zone.y * canvas.height);
  const sw = Math.max(8, Math.floor(zone.w * canvas.width));
  const sh = Math.max(8, Math.floor(zone.h * canvas.height));

  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;

  // Mask pixels belonging to card faces (bright white/cream or crisp colored card surfaces)
  const mask = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum > 180) mask[i] = 1;
  }

  const visited = new Uint8Array(dw * dh);
  const rects: PixelRect[] = [];
  const queue = new Int32Array(dw * dh);

  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const startIdx = y * dw + x;
      if (!mask[startIdx] || visited[startIdx]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = startIdx;
      visited[startIdx] = 1;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let area = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % dw;
        const cy = (cur - cx) / dw;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [cur - 1, cur + 1, cur - dw, cur + dw];
        for (const n of neighbors) {
          if (n >= 0 && n < dw * dh && !visited[n] && mask[n]) {
            const nx = n % dw;
            if (Math.abs(nx - cx) <= 1) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
        }
      }

      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      // Playing card aspect ratio & reasonable size filter inside search zone
      if (area >= 45 && w >= 10 && h >= 18 && h <= dh * 0.92 && w <= dw * 0.45) {
        rects.push({
          x0: zone.x + (minX / dw) * zone.w,
          y0: zone.y + (minY / dh) * zone.h,
          x1: zone.x + ((maxX + 1) / dw) * zone.w,
          y1: zone.y + ((maxY + 1) / dh) * zone.h,
          w: (w / dw) * zone.w,
          h: (h / dh) * zone.h,
          area,
        });
      }
    }
  }

  return rects.sort((a, b) => a.x0 - b.x0);
}

/**
 * Finds the best dark-grey nameplate box inside a seat search zone and returns the tight ROI
 * around its bottom text line (the player stack, e.g. "€1.33" or "€0.74").
 */
function detectNameplateStackBox(
  canvas: HTMLCanvasElement,
  zone: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } | null {
  if (typeof document === 'undefined' || canvas.width === 0 || canvas.height === 0) return null;
  const dw = 120;
  const dh = 70;
  const tmp = document.createElement('canvas');
  tmp.width = dw;
  tmp.height = dh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const sx = Math.max(0, Math.floor(zone.x * canvas.width));
  const sy = Math.max(0, Math.floor(zone.y * canvas.height));
  const sw = Math.max(8, Math.floor(zone.w * canvas.width));
  const sh = Math.max(8, Math.floor(zone.h * canvas.height));
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;

      // Reject dark felt background / bright table edges: PokerStars nameplates are neutral charcoal (lum 20..95, low sat)
      // Wait: if we include `lum > 140` here, white/silver borders or avatar highlights merge with or beat the nameplate!
      // Instead, detect ONLY the dark neutral nameplate rectangle (`sat < 26 && lum >= 16 && lum <= 98`).
      const mask = new Uint8Array(dw * dh);
      for (let i = 0; i < dw * dh; i++) {
        const p = i * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (sat < 26 && lum >= 16 && lum <= 98) {
          mask[i] = 1;
        }
      }

  const visited = new Uint8Array(dw * dh);
  const queue = new Int32Array(dw * dh);
  let bestBox: { x0: number; y0: number; x1: number; y1: number; area: number } | null = null;

  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const start = y * dw + x;
      if (!mask[start] || visited[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let area = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % dw;
        const cy = (cur - cx) / dw;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [cur - 1, cur + 1, cur - dw, cur + dw];
        for (const n of neighbors) {
          if (n >= 0 && n < dw * dh && !visited[n] && mask[n]) {
            const nx = n % dw;
            if (Math.abs(nx - cx) <= 1) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      // Reject wide chat boxes (> 88% of search zone width or > 70% of search zone height)
      if (
        area > 180 &&
        bw >= dw * 0.24 &&
        bw <= dw * 0.88 &&
        bh >= dh * 0.18 &&
        bh <= dh * 0.72 &&
        bw > bh * 1.25
      ) {
        if (!bestBox || area > bestBox.area) {
          bestBox = { x0: minX, y0: minY, x1: maxX, y1: maxY, area };
        }
      }
    }
  }

  if (!bestBox) return null;

  const boxX = zone.x + (bestBox.x0 / dw) * zone.w;
  const boxY = zone.y + (bestBox.y0 / dh) * zone.h;
  const boxW = ((bestBox.x1 - bestBox.x0 + 1) / dw) * zone.w;
  const boxH = ((bestBox.y1 - bestBox.y0 + 1) / dh) * zone.h;

  // Stack sits in the bottom 45% of the nameplate (skipping player nickname in top half and avatar on side).
  // Clamp height strictly so chat boxes or background text below cannot leak into the ROI!
  const clampedH = Math.min(boxH * 0.44, 0.068);
  // Note: PokerStars nameplates have the avatar circle on either the left side (Seat 1, 2, 0) or right side (Seat 4, 5).
  // The text is centered inside the remaining 68% of the nameplate, so keep x inset 12% and width 76% (still inside nameplate!).
  return {
    x: Number((boxX + boxW * 0.12).toFixed(4)),
    y: Number((boxY + boxH * 0.52).toFixed(4)),
    w: Number((boxW * 0.76).toFixed(4)),
    h: Number(clampedH.toFixed(4)),
  };
}

/**
 * Automatically adapts all ROIs (Hero cards, Board cards, Pot, Stacks, Bets)
 * to the live video frame using actual felt geometry + detected visual boxes.
 */
export function autoAdaptRoisToFrame(
  canvas: HTMLCanvasElement,
  currentRois: RoiBox[],
): { rois: RoiBox[]; bounds: TableBounds; detectedHeroCards: number; detectedBoardCards: number } {
  const bounds = detectTableBounds(canvas);
  const { feltX, feltY, feltW, feltH } = bounds;

  const baseList = currentRois.length > 0 ? currentRois : DEFAULT_6MAX_ROIS;
  const adapted: RoiBox[] = baseList.map((r) => ({ ...r }));

  const setRoi = (id: string, rect: { x: number; y: number; w: number; h: number }) => {
    const target = adapted.find((r) => r.id === id);
    if (!target) return;
    target.x = Number(rect.x.toFixed(4));
    target.y = Number(rect.y.toFixed(4));
    target.w = Number(rect.w.toFixed(4));
    target.h = Number(rect.h.toFixed(4));
  };

  if (bounds.confidence >= 0.7) {
    // 6-Max PokerStars/standard seat geometry anchored to feltX/feltY/feltW/feltH:
    // IMPORTANT — Clockwise seat order matching PokerTableView (`SEAT_COORDS`):
    // Seat 0: Hero (Bottom Center)
    // Seat 1: Bottom-Left  (8rob0303 / torino40)
    // Seat 2: Top-Left     (Empty Seat / Mari6417)
    // Seat 3: Top-Center   (Hidden/Top Seat)
    // Seat 4: Top-Right    (tottifra888 / Darmatik)
    // Seat 5: Bottom-Right (Strix720 / SEBASTIAN599)
    //
    // Note on PokerStars compact tables:
    // - Left/right nameplates sit OUTSIDE or straddling the outer felt edge! If `search` only starts at `feltX + feltW*0.78`,
    //   a nameplate starting at `feltX + feltW*0.74` or extending slightly outside the felt gets clipped!
    // - And for Bets: PokerStars puts bet chips + text INWARD toward the felt center (`x` near `0.20..0.33` on left, `0.62..0.76` on right, `0.48..0.60` at bottom right of Hero cards).
    const seatZones: Array<{
      seat: number;
      search: { x: number; y: number; w: number; h: number };
      fallbackStack: { x: number; y: number; w: number; h: number };
      bet: { x: number; y: number; w: number; h: number };
    }> = [
      {
        seat: 0,
        search: {
          x: feltX + feltW * 0.34,
          y: feltY + feltH * 0.66,
          w: feltW * 0.36,
          h: Math.min(1 - (feltY + feltH * 0.66), feltH * 0.40),
        },
        fallbackStack: { x: feltX + feltW * 0.44, y: feltY + feltH * 0.85, w: feltW * 0.19, h: feltH * 0.09 },
        bet: { x: feltX + feltW * 0.44, y: feltY + feltH * 0.65, w: feltW * 0.16, h: feltH * 0.085 },
      },
      {
        seat: 1,
        search: {
          x: Math.max(0, feltX - feltW * 0.08),
          y: feltY + feltH * 0.46,
          w: feltW * 0.32,
          h: feltH * 0.34,
        },
        fallbackStack: { x: Math.max(0, feltX + feltW * 0.01), y: feltY + feltH * 0.61, w: feltW * 0.18, h: feltH * 0.09 },
        bet: { x: feltX + feltW * 0.19, y: feltY + feltH * 0.56, w: feltW * 0.15, h: feltH * 0.085 },
      },
      {
        seat: 2,
        search: {
          x: Math.max(0, feltX - feltW * 0.08),
          y: feltY + feltH * 0.06,
          w: feltW * 0.32,
          h: feltH * 0.34,
        },
        fallbackStack: { x: Math.max(0, feltX + feltW * 0.01), y: feltY + feltH * 0.21, w: feltW * 0.18, h: feltH * 0.09 },
        bet: { x: feltX + feltW * 0.19, y: feltY + feltH * 0.25, w: feltW * 0.15, h: feltH * 0.085 },
      },
      {
        seat: 3,
        search: {
          x: feltX + feltW * 0.33,
          y: Math.max(0, feltY - feltH * 0.15),
          w: feltW * 0.34,
          h: feltH * 0.34,
        },
        fallbackStack: { x: feltX + feltW * 0.40, y: Math.max(0, feltY - feltH * 0.02), w: feltW * 0.19, h: feltH * 0.09 },
        bet: { x: feltX + feltW * 0.42, y: feltY + feltH * 0.14, w: feltW * 0.16, h: feltH * 0.08 },
      },
      {
        seat: 4,
        search: {
          x: feltX + feltW * 0.72,
          y: feltY + feltH * 0.06,
          w: Math.min(1 - (feltX + feltW * 0.72), feltW * 0.34),
          h: feltH * 0.34,
        },
        fallbackStack: { x: feltX + feltW * 0.78, y: feltY + feltH * 0.21, w: feltW * 0.18, h: feltH * 0.09 },
        bet: { x: feltX + feltW * 0.64, y: feltY + feltH * 0.25, w: feltW * 0.15, h: feltH * 0.085 },
      },
      {
        seat: 5,
        search: {
          x: feltX + feltW * 0.72,
          y: feltY + feltH * 0.46,
          w: Math.min(1 - (feltX + feltW * 0.72), feltW * 0.34),
          h: feltH * 0.34,
        },
        fallbackStack: { x: feltX + feltW * 0.78, y: feltY + feltH * 0.61, w: feltW * 0.18, h: feltH * 0.09 },
        bet: { x: feltX + feltW * 0.64, y: feltY + feltH * 0.56, w: feltW * 0.15, h: feltH * 0.085 },
      },
    ];

    for (const sz of seatZones) {
      const detectedStack = detectNameplateStackBox(canvas, sz.search);
      setRoi(`seat_${sz.seat}_stack`, detectedStack ?? sz.fallbackStack);
      setRoi(`seat_${sz.seat}_bet`, sz.bet);
    }

    // Pot sits cleanly in the upper-center of the felt ABOVE the board cards (covers "Pot: €0.07\nContributed: €0.02")
    setRoi('pot', {
      x: feltX + feltW * 0.36,
      y: feltY + feltH * 0.18,
      w: feltW * 0.28,
      h: feltH * 0.14,
    });
  }

  // 2. Auto-locate Hero hole cards in bottom-center/left-of-center of felt (handles overlapped left card)
  // PokerStars Hero cards sit near the bottom edge of the felt (around y = feltY + 0.60*feltH .. 0.96*feltH)
  // and slightly left of Hero's nameplate (`x = feltX + 0.22*feltW .. 0.62*feltW`).
  // Also compute `heroZone` with a slightly lower luminance threshold inside `findCardComponentsInZone` or split merged blobs accurately:
  // Wait: in `9♣ 3♠` overlapped on PokerStars, Hero Card 2 (`3♠`) sits ~44% across the merged 2-card white rectangle,
  // and `3♠` has a LARGE central Spade pip in the card middle AND dark border shadow on the left edge of Card 2!
  const heroZone = {
    x: feltX + feltW * 0.22,
    y: feltY + feltH * 0.60,
    w: feltW * 0.45,
    h: feltH * 0.44,
  };
  const heroRects = findCardComponentsInZone(canvas, heroZone).filter(
    (rc) => rc.h >= feltH * 0.12 && rc.w >= feltW * 0.025 && rc.w <= feltW * 0.30,
  );
  let detectedHeroCards = 0;

  if (heroRects.length >= 2) {
    const sorted = [...heroRects].sort((a, b) => a.x0 - b.x0);
    let c1 = sorted[0];
    let c2 = sorted[1];
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      const gap = Math.abs(b.x0 - a.x1);
      const yDiff = Math.abs(b.y0 - a.y0);
      const score = gap + yDiff * 2;
      if (score < bestScore) {
        bestScore = score;
        c1 = a;
        c2 = b;
      }
    }
    detectedHeroCards = 2;
    // If Card 1 and Card 2 are separate rects (separated by the dark card border seam), ensure Card 1's width covers its top-left corner cleanly
    // and Card 2 starts cleanly inside its white card face (inset +2% of c2.w so its left border line never pollutes rank/pip)!
    setRoi('hero_1', {
      x: c1.x0,
      y: c1.y0,
      w: Math.max(0.024, c1.w),
      h: Math.max(0.055, c1.h),
    });
    setRoi('hero_2', {
      x: c2.x0 + c2.w * 0.03,
      y: c2.y0,
      w: Math.max(0.032, c2.w * 0.94),
      h: Math.max(0.055, c2.h),
    });
  } else if (heroRects.length === 1) {
    const merged = heroRects[0];
    if (merged.w > merged.h * 0.65) {
      detectedHeroCards = 2;
      // Split merged 2-card blob horizontally using vertical dark-seam detection between Card 1 and Card 2!
      const splitFrac = findHeroCardSeam(canvas, merged) ?? 0.38;
      // Shift Card 2 left edge +2.5% past the dark dividing seam so the border line never enters Card 2's corner crop!
      const c2Start = merged.x0 + merged.w * Math.min(0.55, splitFrac + 0.025);
      setRoi('hero_1', {
        x: merged.x0 + merged.w * 0.015,
        y: merged.y0,
        w: Math.max(0.022, merged.w * (splitFrac - 0.02)),
        h: merged.h,
      });
      setRoi('hero_2', {
        x: c2Start,
        y: merged.y0,
        w: Math.max(0.032, merged.x1 - c2Start),
        h: merged.h,
      });
    }
  }

  const boardZone = {
    x: feltX + feltW * 0.18,
    y: feltY + feltH * 0.30,
    w: feltW * 0.64,
    h: feltH * 0.36,
  };
  const rawBoardRects = findCardComponentsInZone(canvas, boardZone).filter(
    (rc) => rc.w >= feltW * 0.035 && rc.w <= feltW * 0.55 && rc.h >= feltH * 0.09,
  );
  const expandedBoardRects: PixelRect[] = [];
  for (const rc of rawBoardRects) {
    const approxCardW = rc.h * 0.68;
    const estCards = Math.round(rc.w / Math.max(0.02, approxCardW));
    if (estCards >= 2 && estCards <= 5 && rc.w > rc.h * 1.15) {
      const sliceW = rc.w / estCards;
      for (let k = 0; k < estCards; k++) {
        expandedBoardRects.push({
          x0: rc.x0 + sliceW * k,
          y0: rc.y0,
          x1: rc.x0 + sliceW * (k + 1),
          y1: rc.y1,
          w: sliceW * 0.94,
          h: rc.h,
          area: rc.area / estCards,
        });
      }
    } else if (rc.h > rc.w * 0.85) {
      expandedBoardRects.push(rc);
    }
  }
  const boardRects = expandedBoardRects;
  let detectedBoardCards = 0;

  if (boardRects.length >= 3) {
    detectedBoardCards = Math.min(5, boardRects.length);
    const avgW =
      boardRects.slice(0, detectedBoardCards).reduce((s, c) => s + c.w, 0) / detectedBoardCards;
    const avgH =
      boardRects.slice(0, detectedBoardCards).reduce((s, c) => s + c.h, 0) / detectedBoardCards;
    const avgY =
      boardRects.slice(0, detectedBoardCards).reduce((s, c) => s + c.y0, 0) / detectedBoardCards;
    const stepX =
      boardRects.length >= 2
        ? Math.max(avgW * 1.06, boardRects[1].x0 - boardRects[0].x0)
        : avgW * 1.15;

    for (let idx = 0; idx < 5; idx++) {
      const target = adapted.find((r) => r.category === 'board_card' && r.cardIndex === idx);
      if (!target) continue;
      if (idx < boardRects.length) {
        target.x = Number(boardRects[idx].x0.toFixed(4));
        target.y = Number(boardRects[idx].y0.toFixed(4));
        target.w = Number(boardRects[idx].w.toFixed(4));
        target.h = Number(boardRects[idx].h.toFixed(4));
      } else {
        target.x = Number(Math.min(0.92, boardRects[0].x0 + stepX * idx).toFixed(4));
        target.y = Number(avgY.toFixed(4));
        target.w = Number(avgW.toFixed(4));
        target.h = Number(avgH.toFixed(4));
      }
    }

    // Anchor Pot ROI cleanly ABOVE the detected Board cards (never overlapping the board card faces!)
    const potH = Math.min(feltH * 0.11, Math.max(feltH * 0.075, avgH * 0.36));
    const potTop = Math.max(feltY + feltH * 0.12, avgY - potH - feltH * 0.025);
    setRoi('pot', {
      x: boardRects[0].x0 + stepX * 0.75,
      y: potTop,
      w: Math.max(feltW * 0.22, stepX * 2.5),
      h: potH,
    });
  } else {
    detectedBoardCards = adapted.filter(
      (r) => r.category === 'board_card' && hasCardFace(canvas, r),
    ).length;
  }

  for (const r of adapted) {
    r.x = Number(Math.max(0, Math.min(0.98, r.x)).toFixed(4));
    r.y = Number(Math.max(0, Math.min(0.98, r.y)).toFixed(4));
    r.w = Number(Math.max(0.015, Math.min(1 - r.x, r.w)).toFixed(4));
    r.h = Number(Math.max(0.025, Math.min(1 - r.y, r.h)).toFixed(4));
  }

  return { rois: adapted, bounds, detectedHeroCards, detectedBoardCards };
}
