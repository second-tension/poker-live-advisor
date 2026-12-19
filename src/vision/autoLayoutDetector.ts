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

  // Scan columns from 27% to 48% of merged card blob; a card-edge shadow/border is dark continuously from near top to near bottom!
  let bestCol = -1;
  let bestDarkHits = -1;
  const xStart = Math.floor(dw * 0.27);
  const xEnd = Math.floor(dw * 0.48);
  for (let x = xStart; x <= xEnd; x++) {
    let darkHits = 0;
    for (let y = Math.floor(dh * 0.10); y < Math.floor(dh * 0.90); y++) {
      const idx = (y * dw + x) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      if (lum < 165) darkHits++;
    }
    if (darkHits > bestDarkHits) {
      bestDarkHits = darkHits;
      bestCol = x;
    }
  }
  if (bestCol < 0 || bestDarkHits < dh * 0.45) return null;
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

  // Mask pixels belonging to card faces (bright white/cream surfaces, >= 165 handles slight WebRTC compression/dimming)
  const mask = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum > 165) mask[i] = 1;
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
 * Finds the player's stack text ROI inside a seat search zone on PokerStars / standard 6-max tables.
 * Strategy:
 * 1. Prefer detecting the silver/grey rounded nameplate frame OR the horizontal white/light-grey text lines
 *    (Nickname line on top, Stack line like "€0.80" / "€2.77" directly underneath) inside `zone`.
 * 2. Specifically anchor on the Stack text line (bottom bright horizontal text band in the nameplate cluster)
 *    so dark outer table backgrounds (`#242628`) can NEVER hijack or stretch the ROI!
 */
function detectNameplateStackBox(
  canvas: HTMLCanvasElement,
  zone: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } | null {
  if (typeof document === 'undefined' || canvas.width === 0 || canvas.height === 0) return null;
  const dw = 160;
  const dh = 96;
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

  // Step A: Find horizontal neutral-bright text pixels (nickname & stack digits).
  // Lower threshold (`lum >= 76`) so dimmed folded/waiting seats like MauroEl709 (€1.96) and Vhannibal965 (€2) are still detected!
  const textMask = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (sat < 36 && lum >= 76) {
      textMask[i] = 1;
    }
  }

  // Dilate horizontally by 2px so characters in "€2.32" / "FeedBett" merge into a word bar without merging into outer border lines
  const lineMask = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      if (!textMask[y * dw + x]) continue;
      for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx;
        if (nx >= 0 && nx < dw) lineMask[y * dw + nx] = 1;
      }
    }
  }

  const visited = new Uint8Array(dw * dh);
  const queue = new Int32Array(dw * dh);
  const textLines: Array<{ x0: number; y0: number; x1: number; y1: number; w: number; h: number; area: number }> = [];

  for (let y = 2; y < dh - 2; y++) {
    for (let x = 2; x < dw - 2; x++) {
      const start = y * dw + x;
      if (!lineMask[start] || visited[start]) continue;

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
          if (n >= 0 && n < dw * dh && !visited[n] && lineMask[n]) {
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
      const fill = area / Math.max(1, bw * bh);
      // Reject thin 1-3px horizontal divider lines (`bh >= 6`) and wide table-border/chat bars (`bw <= dw * 0.62`)
      if (bw >= 14 && bw <= dw * 0.62 && bh >= 6 && bh <= 18 && bw >= bh * 1.3 && fill >= 0.32) {
        textLines.push({ x0: minX, y0: minY, x1: maxX, y1: maxY, w: bw, h: bh, area });
      }
    }
  }

  // Find a vertically stacked pair (Nickname line above, Stack line below) inside the dark nameplate:
  // If 3 lines exist (e.g. divider + nickname + stack), prefer the LOWER pair (`botCy` bias) so we ALWAYS lock onto Stack (`€0.73`), NEVER Nickname (`FeedBett`)!
  let bestStackLine: (typeof textLines)[0] | null = null;
  let bestPairScore = -1;

  for (let i = 0; i < textLines.length; i++) {
    const top = textLines[i];
    const topCx = (top.x0 + top.x1) / 2;
    const topCy = (top.y0 + top.y1) / 2;

    for (let j = 0; j < textLines.length; j++) {
      if (i === j) continue;
      const bot = textLines[j];
      const botCx = (bot.x0 + bot.x1) / 2;
      const botCy = (bot.y0 + bot.y1) / 2;
      const dy = botCy - topCy;
      const dx = Math.abs(botCx - topCx);

      if (dy >= 9 && dy <= 28 && dx <= Math.max(top.w, bot.w) * 0.45 + 6) {
        // Check dark charcoal nameplate pixels directly around both lines
        const midY = Math.round((top.y1 + bot.y0) / 2);
        const midX = Math.round((topCx + botCx) / 2);
        const midIdx = (Math.min(dh - 1, Math.max(0, midY)) * dw + Math.min(dw - 1, Math.max(0, midX))) * 4;
        const midLum = 0.299 * data[midIdx] + 0.587 * data[midIdx + 1] + 0.114 * data[midIdx + 2];
        const midSat =
          Math.max(data[midIdx], data[midIdx + 1], data[midIdx + 2]) -
          Math.min(data[midIdx], data[midIdx + 1], data[midIdx + 2]);
        if (midLum >= 12 && midLum <= 85 && midSat < 25) {
          // Prefer lower pair (`botCy`) and well-aligned centers (`- dx * 2`), rejecting super-wide top bars
          const score = bot.area + top.area * 0.4 + botCy * 3 - dx * 2;
          if (score > bestPairScore) {
            bestPairScore = score;
            bestStackLine = bot;
          }
        }
      }
    }
  }

  if (!bestStackLine) return null;

  // Give generous vertical + horizontal margin around "€2.32" / "€0.73" so characters are never clipped!
  const padX = Math.max(10, Math.round(bestStackLine.w * 0.32));
  const padY = Math.max(6, Math.round(bestStackLine.h * 0.65));
  const rx0 = Math.max(0, bestStackLine.x0 - padX);
  const ry0 = Math.max(0, bestStackLine.y0 - padY);
  const rx1 = Math.min(dw - 1, bestStackLine.x1 + padX);
  const ry1 = Math.min(dh - 1, bestStackLine.y1 + padY);

  return {
    x: Number((zone.x + (rx0 / dw) * zone.w).toFixed(4)),
    y: Number((zone.y + (ry0 / dh) * zone.h).toFixed(4)),
    w: Number((((rx1 - rx0 + 1) / dw) * zone.w).toFixed(4)),
    h: Number((Math.min(0.062, Math.max(0.036, ((ry1 - ry0 + 1) / dh) * zone.h))).toFixed(4)),
  };
}

export function detectDealerSeatOnTable(
  canvas: HTMLCanvasElement,
  bounds: TableBounds,
): number | null {
  if (typeof document === 'undefined' || bounds.confidence < 0.7 || canvas.width === 0 || canvas.height === 0) {
    return null;
  }
  const dw = 180;
  const dh = 100;
  const tmp = document.createElement('canvas');
  tmp.width = dw;
  tmp.height = dh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;

  const { feltX, feltY, feltW, feltH } = bounds;
  // PokerStars Dealer button ("D" white/red disc) sits near the inner edge of the seat's felt arc
  const seatDealerSearch: Array<{ seat: number; x: number; y: number; w: number; h: number }> = [
    { seat: 0, x: feltX + feltW * 0.56, y: feltY + feltH * 0.68, w: feltW * 0.14, h: feltH * 0.22 },
    { seat: 1, x: feltX + feltW * 0.14, y: feltY + feltH * 0.54, w: feltW * 0.16, h: feltH * 0.22 },
    { seat: 2, x: feltX + feltW * 0.14, y: feltY + feltH * 0.24, w: feltW * 0.16, h: feltH * 0.22 },
    { seat: 3, x: feltX + feltW * 0.34, y: feltY + feltH * 0.12, w: feltW * 0.18, h: feltH * 0.16 },
    { seat: 4, x: feltX + feltW * 0.70, y: feltY + feltH * 0.24, w: feltW * 0.16, h: feltH * 0.22 },
    { seat: 5, x: feltX + feltW * 0.70, y: feltY + feltH * 0.50, w: feltW * 0.16, h: feltH * 0.22 },
  ];

  let bestSeat: number | null = null;
  let bestScore = 0;

  for (const z of seatDealerSearch) {
    const x0 = Math.max(0, Math.floor(z.x * dw));
    const y0 = Math.max(0, Math.floor(z.y * dh));
    const x1 = Math.min(dw - 1, Math.ceil((z.x + z.w) * dw));
    const y1 = Math.min(dh - 1, Math.ceil((z.y + z.h) * dh));

    // PokerStars dealer puck has a crisp bright-white ring/disc adjacent to a red "D" dot (`r > g + 35 && r > b + 35`)
    let redHits = 0;
    let whiteHits = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * dw + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > g + 35 && r > b + 35 && r >= 130) redHits++;
        else if (r > 205 && g > 205 && b > 205) whiteHits++;
      }
    }
    if (redHits >= 2 && whiteHits >= 4) {
      const score = redHits * 2 + whiteHits;
      if (score > bestScore) {
        bestScore = score;
        bestSeat = z.seat;
      }
    }
  }

  return bestSeat;
}

/**
 * Checks whether a seat still has live hole cards / active nameplate (not folded or sitting out).
 */
export function detectActiveSeats(
  canvas: HTMLCanvasElement,
  bounds: TableBounds,
): boolean[] {
  const active = [true, true, true, true, true, true];
  if (typeof document === 'undefined' || bounds.confidence < 0.7 || canvas.width === 0 || canvas.height === 0) {
    return active;
  }
  const dw = 180;
  const dh = 100;
  const tmp = document.createElement('canvas');
  tmp.width = dw;
  tmp.height = dh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) return active;
  ctx.drawImage(canvas, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;

  const { feltX, feltY, feltW, feltH } = bounds;
  // Opponent card-backs sit directly above each opponent's nameplate (Seat 1..5)
  const cardBackZones: Array<{ seat: number; x: number; y: number; w: number; h: number }> = [
    { seat: 1, x: feltX - feltW * 0.02, y: feltY + feltH * 0.45, w: feltW * 0.22, h: feltH * 0.20 },
    { seat: 2, x: feltX - feltW * 0.02, y: feltY + feltH * 0.12, w: feltW * 0.22, h: feltH * 0.20 },
    { seat: 3, x: feltX + feltW * 0.36, y: Math.max(0, feltY - feltH * 0.08), w: feltW * 0.24, h: feltH * 0.18 },
    { seat: 4, x: feltX + feltW * 0.76, y: feltY + feltH * 0.12, w: feltW * 0.22, h: feltH * 0.20 },
    { seat: 5, x: feltX + feltW * 0.76, y: feltY + feltH * 0.45, w: feltW * 0.22, h: feltH * 0.20 },
  ];

  for (const z of cardBackZones) {
    const x0 = Math.max(0, Math.floor(z.x * dw));
    const y0 = Math.max(0, Math.floor(z.y * dh));
    const x1 = Math.min(dw - 1, Math.ceil((z.x + z.w) * dw));
    const y1 = Math.min(dh - 1, Math.ceil((z.y + z.h) * dh));
    let redCardBackPixels = 0;
    let brightActionText = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * dw + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        // Red PokerStars card backs OR bright white/green nameplate action text (e.g. "Check", "Call", "Raise")
        if (r > g + 30 && r > b + 30 && r >= 110) redCardBackPixels++;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (sat < 35 && r >= 155) brightActionText++;
      }
    }
    active[z.seat] = redCardBackPixels >= 3 || brightActionText >= 12;
  }

  return active;
}

/**
 * Automatically adapts all ROIs (Hero cards, Board cards, Pot, Stacks, Bets)
 * to the live video frame using actual felt geometry + detected visual boxes.
 */
export function autoAdaptRoisToFrame(
  canvas: HTMLCanvasElement,
  currentRois: RoiBox[],
): { rois: RoiBox[]; bounds: TableBounds; detectedHeroCards: number; detectedBoardCards: number; dealerSeat: number | null } {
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
          x: feltX + feltW * 0.36,
          y: feltY + feltH * 0.72,
          w: feltW * 0.32,
          h: Math.min(1 - (feltY + feltH * 0.72), feltH * 0.36),
        },
        fallbackStack: { x: feltX + feltW * 0.43, y: feltY + feltH * 0.87, w: feltW * 0.16, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.41, y: feltY + feltH * 0.64, w: feltW * 0.20, h: feltH * 0.095 },
      },
      {
        seat: 1,
        search: {
          x: Math.max(0, feltX - feltW * 0.08),
          y: feltY + feltH * 0.48,
          w: feltW * 0.32,
          h: feltH * 0.28,
        },
        fallbackStack: { x: Math.max(0, feltX + feltW * 0.02), y: feltY + feltH * 0.64, w: feltW * 0.16, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.19, y: feltY + feltH * 0.56, w: feltW * 0.16, h: feltH * 0.09 },
      },
      {
        seat: 2,
        search: {
          x: Math.max(0, feltX - feltW * 0.10),
          y: feltY + feltH * 0.10,
          w: feltW * 0.34,
          h: feltH * 0.34,
        },
        fallbackStack: { x: Math.max(0, feltX + feltW * 0.02), y: feltY + feltH * 0.25, w: feltW * 0.16, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.20, y: feltY + feltH * 0.27, w: feltW * 0.16, h: feltH * 0.09 },
      },
      {
        seat: 3,
        search: {
          x: feltX + feltW * 0.33,
          y: Math.max(0, feltY - feltH * 0.15),
          w: feltW * 0.34,
          h: feltH * 0.34,
        },
        fallbackStack: { x: feltX + feltW * 0.40, y: Math.max(0, feltY + feltH * 0.02), w: feltW * 0.16, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.41, y: feltY + feltH * 0.16, w: feltW * 0.18, h: feltH * 0.085 },
      },
      {
        seat: 4,
        search: {
          x: feltX + feltW * 0.72,
          y: feltY + feltH * 0.10,
          w: Math.min(1 - (feltX + feltW * 0.72), feltW * 0.36),
          h: feltH * 0.34,
        },
        fallbackStack: { x: feltX + feltW * 0.78, y: feltY + feltH * 0.25, w: feltW * 0.16, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.64, y: feltY + feltH * 0.27, w: feltW * 0.16, h: feltH * 0.09 },
      },
      {
        seat: 5,
        search: {
          x: feltX + feltW * 0.72,
          y: feltY + feltH * 0.48,
          w: Math.min(1 - (feltX + feltW * 0.72), feltW * 0.36),
          h: feltH * 0.34,
        },
        fallbackStack: { x: feltX + feltW * 0.78, y: feltY + feltH * 0.65, w: feltW * 0.16, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.64, y: feltY + feltH * 0.56, w: feltW * 0.16, h: feltH * 0.09 },
      },
    ];

    for (const sz of seatZones) {
      const detectedStack = detectNameplateStackBox(canvas, sz.search);
      const prevStack = baseList.find((r) => r.id === `seat_${sz.seat}_stack`);
      const keepPrev = !detectedStack && prevStack && prevStack.w > 0.04;
      setRoi(
        `seat_${sz.seat}_stack`,
        detectedStack ?? (keepPrev ? { x: prevStack.x, y: prevStack.y, w: prevStack.w, h: prevStack.h } : sz.fallbackStack),
      );
      setRoi(`seat_${sz.seat}_bet`, sz.bet);
    }

    // Preflop Pot sits just above the flop area (`feltY + 0.24..0.36 * feltH`)
    setRoi('pot', {
      x: feltX + feltW * 0.36,
      y: feltY + feltH * 0.24,
      w: feltW * 0.28,
      h: feltH * 0.12,
    });
  }

  const pxAspect = canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : 16 / 9;

  // Hero cards extend slightly below the bottom felt edge (`feltY + 0.58..1.08 * feltH`)!
  const heroZone = {
    x: feltX + feltW * 0.18,
    y: feltY + feltH * 0.58,
    w: feltW * 0.42,
    h: Math.min(1 - (feltY + feltH * 0.58), feltH * 0.50),
  };
  const rawHeroRects = findCardComponentsInZone(canvas, heroZone).filter(
    (rc) => rc.h >= feltH * 0.12 && rc.w >= feltW * 0.020 && rc.w <= feltW * 0.35,
  );
  // Group hero blobs whose combined bounding box fits within the Hero 2-card cluster
  // and split deterministically using true pixel dimensions!
  let detectedHeroCards = 0;
  if (rawHeroRects.length >= 1) {
    const largest = [...rawHeroRects].sort((a, b) => b.area - a.area)[0];
    const cluster = rawHeroRects.filter(
      (rc) =>
        Math.abs(rc.y0 - largest.y0) <= largest.h * 0.45 &&
        rc.x0 >= largest.x0 - (largest.h * 1.2) / pxAspect &&
        rc.x1 <= largest.x1 + (largest.h * 1.2) / pxAspect,
    );
    const ux0 = Math.min(...cluster.map((c) => c.x0));
    const uy0 = Math.min(...cluster.map((c) => c.y0));
    const ux1 = Math.max(...cluster.map((c) => c.x1));
    const uy1 = Math.max(...cluster.map((c) => c.y1));
    const uw = ux1 - ux0;
    const uh = uy1 - uy0;
    const uwPx = uw * pxAspect; // normalized in Y-units so uwPx / uh == true pixel width / height!

    if (uwPx > uh * 0.72) {
      detectedHeroCards = 2;
      const mergedBox: PixelRect = { x0: ux0, y0: uy0, x1: ux1, y1: uy1, w: uw, h: uh, area: largest.area };
      // Expected left edge of Card 2 from true card aspect ratio (`cardPxW ≈ 0.70 * cardPxH`),
      // refined by dark-seam search inside `[0.27 .. 0.48]` of the cluster!
      const geomFrac = Math.max(0.28, Math.min(0.46, (uwPx - uh * 0.70) / Math.max(0.001, uwPx)));
      const seamFrac = findHeroCardSeam(canvas, mergedBox);
      const splitFrac =
        seamFrac !== null && Math.abs(seamFrac - geomFrac) <= 0.12 ? seamFrac : geomFrac;
      const c2Start = ux0 + uw * Math.min(0.48, splitFrac + 0.015);
      // Use card1's vertical top `uy0` for hero_1, and check if Card 2 starts slightly lower (`cluster` right component `y0`)
      const rightCard = cluster.find((c) => c.x0 >= ux0 + uw * 0.25 && c.area >= largest.area * 0.35);
      const c2Y0 = rightCard ? Math.min(uy0 + uh * 0.14, Math.max(uy0, rightCard.y0)) : uy0;
      const c2H = rightCard ? Math.max(uh * 0.85, rightCard.h) : uh;

      setRoi('hero_1', {
        x: Math.max(0, ux0 - 0.004),
        y: Math.max(0, uy0 - 0.006),
        w: Math.max(0.026, uw * (splitFrac - 0.008) + 0.004),
        h: uh + 0.008,
      });
      setRoi('hero_2', {
        x: c2Start,
        y: Math.max(0, c2Y0 - 0.006),
        w: Math.max(0.036, ux1 - c2Start + 0.004),
        h: c2H + 0.008,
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
    const rcWPx = rc.w * pxAspect;
    const approxCardW = (rc.h * 0.70) / pxAspect;
    const estCards = Math.round(rc.w / Math.max(0.02, approxCardW));
    if (estCards >= 2 && estCards <= 5 && rcWPx > rc.h * 1.15) {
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
    } else if (rc.h > rcWPx * 0.85) {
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
        // Pad outward slightly (+0.004 left, +0.006 top) so rounded white corners / quantization never clip top of '4', '7', '10'!
        target.x = Number(Math.max(0, boardRects[idx].x0 - 0.004).toFixed(4));
        target.y = Number(Math.max(0, boardRects[idx].y0 - 0.006).toFixed(4));
        target.w = Number((boardRects[idx].w + 0.006).toFixed(4));
        target.h = Number((boardRects[idx].h + 0.010).toFixed(4));
      } else {
        target.x = Number(Math.max(0, Math.min(0.92, boardRects[0].x0 + stepX * idx - 0.004)).toFixed(4));
        target.y = Number(Math.max(0, avgY - 0.006).toFixed(4));
        target.w = Number((avgW + 0.006).toFixed(4));
        target.h = Number((avgH + 0.010).toFixed(4));
      }
    }

    // Pot sits immediately above the board cards ("Pot: €0.06\nContributed: €0" ends right at avgY - 0.005)
    const potH = Math.min(feltH * 0.135, Math.max(feltH * 0.095, avgH * 0.46));
    const potTop = Math.max(feltY + feltH * 0.14, avgY - potH + feltH * 0.008);
    setRoi('pot', {
      x: feltX + feltW * 0.36,
      y: potTop,
      w: feltW * 0.28,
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

  return {
    rois: adapted,
    bounds,
    detectedHeroCards,
    detectedBoardCards,
    dealerSeat: detectDealerSeatOnTable(canvas, bounds),
  };
}
