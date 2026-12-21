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

  // Classify PokerStars/poker felt pixels across normal and darker table themes
  const isFeltPixel = (r: number, g: number, b: number) => {
    const isGreenFelt = g > r + 10 && g > b + 6 && g >= 38 && g <= 210 && r < 110;
    const isBlueFelt = b > r + 14 && b >= 45 && g < 175;
    const isRedFelt = r > g + 16 && r > b + 14 && r >= 48 && r <= 195;
    return isGreenFelt || isBlueFelt || isRedFelt;
  };

  // Connected-component clustering of felt pixels: finds the SINGLE largest contiguous poker table oval
  // and extracts its exact bounding box (completely immune to pillarbox bars, side windows, or dark vignettes!)
  const feltMask = new Uint8Array(sw * sh);
  for (let i = 0; i < sw * sh; i++) {
    const p = i * 4;
    if (isFeltPixel(img[p], img[p + 1], img[p + 2])) {
      feltMask[i] = 1;
    }
  }

  // Bridge small 1px gaps caused by board cards / watermark text inside the felt
  const bridged = new Uint8Array(feltMask);
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const idx = y * sw + x;
      if (!bridged[idx] && ((feltMask[idx - 1] && feltMask[idx + 1]) || (feltMask[idx - sw] && feltMask[idx + sw]))) {
        bridged[idx] = 1;
      }
    }
  }

  const visited = new Uint8Array(sw * sh);
  const queue = new Int32Array(sw * sh);
  let bestArea = 0;
  let bestBox: { x0: number; y0: number; x1: number; y1: number } | null = null;

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const start = y * sw + x;
      if (!bridged[start] || visited[start]) continue;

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
        const cx = cur % sw;
        const cy = (cur - cx) / sw;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [cur - 1, cur + 1, cur - sw, cur + sw];
        for (const n of neighbors) {
          if (n >= 0 && n < sw * sh && !visited[n] && bridged[n]) {
            const nx = n % sw;
            if (Math.abs(nx - cx) <= 1) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
        }
      }

      if (area > bestArea) {
        bestArea = area;
        bestBox = { x0: minX, y0: minY, x1: maxX, y1: maxY };
      }
    }
  }

  if (bestBox && bestArea >= sw * sh * 0.04) {
    const feltX = bestBox.x0 / sw;
    const feltY = bestBox.y0 / sh;
    const feltW = (bestBox.x1 - bestBox.x0 + 1) / sw;
    const feltH = (bestBox.y1 - bestBox.y0 + 1) / sh;

    if (feltW >= 0.25 && feltH >= 0.20) {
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
        confidence: 0.94,
      };
    }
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
 * Finds the exact normalized X fraction (0.14..0.52) of the dividing border/shadow seam between
 * two overlapping Hero hole cards (e.g. 7♦ and 4♦ or A♠ and 9♥ on PokerStars),
 * immune to bright soft grey shadows AND immune to colored rank/suit pips.
 */
function findHeroCardSeam(canvas: HTMLCanvasElement, merged: PixelRect): number | null {
  if (typeof document === 'undefined') return null;
  const dw = 120;
  const dh = 90;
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

  // Card 2's left border/drop-shadow sits between x = 0.14..0.50 of the merged Hero cluster and runs
  // continuously down the LOWER half (y = 0.54..0.92), where Card 1 has NO corner rank/suit ink!
  // On PokerStars, Card 2's left edge can be a soft neutral grey shadow (lum ~ 160..228, sat < 28)
  // immediately followed on the right (x+2..x+5) by bright white Card 2 paper (lum >= 235, sat < 24).
  // Meanwhile, Card 2's large center suit pip (e.g. big ♦/♥/♠/♣ at x ~ 0.42..0.75) is either HIGH-SATURATION
  // (red/blue/green) or NOT preceded by white paper at x-2..x-4 and NOT a thin vertical 1-5px neutral seam!
  const pxAspect = canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : 16 / 9;
  const uwPx = merged.w * pxAspect;
  // Estimate expected Card 1 exposed fraction from full card height (`cardW ~ 0.68..0.72 * uh`):
  // Note: when FeedBett's nameplate overlaps the right side of Card 2, `uwPx` can be narrower than 2 full cards,
  // so allow `x` up to `0.50`, but strongly prefer `x` near `(uwPx - uh * 0.70) / uwPx` when unclipped,
  // or `~ 0.25..0.44 * (uh / uwPx)` (exposed Card 1 strip is consistently ~22..38% of card height!).
  const expectedExposedW = (merged.h * 0.30) / Math.max(0.001, uwPx);
  const minSeamFrac = Math.max(0.14, Math.min(0.28, expectedExposedW * 0.48));
  // Cap `maxSeamFrac` at `0.42` so a clipped right-side Card 2 (`A♠` overlapped on the right by FeedBett's nameplate)
  // never lets `findHeroCardSeam` lock onto the big center `♠` pip (`x ~ 0.45..0.52`) instead of the true seam (`x ~ 0.25..0.38`)!
  const maxSeamFrac = Math.min(0.42, Math.max(0.32, (merged.h * 0.48) / Math.max(0.001, uwPx)));

  let bestCol = -1;
  let bestScore = -Infinity;
  const xStart = Math.floor(dw * minSeamFrac);
  const xEnd = Math.floor(dw * maxSeamFrac);

  // Measure per-column neutral shadow & brightness step in lower half (y = 0.52..0.92) + upper half (y = 0.08..0.48)
  for (let x = xStart; x <= xEnd; x++) {
    let lowerShadowHits = 0;
    let upperShadowHits = 0;
    let lowerStepSum = 0;
    let upperStepSum = 0;
    let lowerWhiteRight = 0;
    let lowerColoredPenalty = 0;

    for (let y = Math.floor(dh * 0.08); y < Math.floor(dh * 0.92); y++) {
      const idx = (y * dw + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);

      // Look 3px and 8px to the right for bright white Card 2 paper (in case a drop shadow is 3-4px wide!)
      const rx = Math.min(dw - 1, x + 3);
      const rIdx = (y * dw + rx) * 4;
      const rr = data[rIdx];
      const rg = data[rIdx + 1];
      const rb = data[rIdx + 2];
      const rLum = 0.299 * rr + 0.587 * rg + 0.114 * rb;
      const rSat = Math.max(rr, rg, rb) - Math.min(rr, rg, rb);

      const rxFar = Math.min(dw - 1, x + 7);
      const rfIdx = (y * dw + rxFar) * 4;
      const rfLum = 0.299 * data[rfIdx] + 0.587 * data[rfIdx + 1] + 0.114 * data[rfIdx + 2];
      const rfSat = Math.max(data[rfIdx], data[rfIdx + 1], data[rfIdx + 2]) - Math.min(data[rfIdx], data[rfIdx + 1], data[rfIdx + 2]);

      // Look 3px and 7px to the left for Card 1 paper (not dark felt, and not inside a giant pip)
      const lx = Math.max(0, x - 3);
      const lIdx = (y * dw + lx) * 4;
      const lr = data[lIdx];
      const lg = data[lIdx + 1];
      const lb = data[lIdx + 2];
      const lLum = 0.299 * lr + 0.587 * lg + 0.114 * lb;

      const isLower = y >= dh * 0.52;
      if (sat > 35 && lum < 200) {
        if (isLower) lowerColoredPenalty += 3;
        continue;
      }

      let lowerCenterPipPenalty = 0;
      if (isLower && lum < 120 && (lLum < 165 || rfLum < 165)) {
        lowerCenterPipPenalty = 4;
      }

      const rightPaperLum = Math.max(rLum, rfLum);
      const rightPaperSat = rLum >= rfLum ? rSat : rfSat;
      const stepRight = rightPaperLum - lum;
      const isNeutralBorderOrShadow =
        sat < 30 &&
        lum < 236 &&
        lLum >= 155 &&
        rfLum >= 195 &&
        (lum < 185 || (stepRight >= 12 && rightPaperLum >= 225 && rightPaperSat < 25));
      if (isNeutralBorderOrShadow) {
        if (isLower) {
          lowerShadowHits++;
          if (stepRight > 0) lowerStepSum += Math.min(80, stepRight);
        } else {
          upperShadowHits++;
          if (stepRight > 0) upperStepSum += Math.min(80, stepRight);
        }
      }
      if (isLower && rightPaperLum >= 225 && rightPaperSat < 25 && lLum >= 165) {
        lowerWhiteRight++;
      }
      lowerColoredPenalty += lowerCenterPipPenalty;
    }

    // Must have genuine continuity in the lower half (where Card 1's corner glyphs NEVER exist!)
    // AND must NOT be a wide center black pip (e.g. giant ♠/♣ in the middle of Card 2, which also has dark pixels at x+3, not white right!)
    if (lowerShadowHits < dh * 0.14 || lowerWhiteRight < dh * 0.14) continue;

    // Bonus if the seam has a top-edge step (Card 2's top corner shifted relative to Card 1)
    let topEdgeBonus = 0;
    for (let y = 0; y < Math.floor(dh * 0.14); y++) {
      const idx = (y * dw + x) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      const sat = Math.max(data[idx], data[idx + 1], data[idx + 2]) - Math.min(data[idx], data[idx + 1], data[idx + 2]);
      if (sat < 30 && lum < 225) topEdgeBonus += 1.5;
    }

    const totalHits = lowerShadowHits * 1.6 + upperShadowHits;
    const score = totalHits * 3 + (lowerStepSum + upperStepSum) * 0.12 + lowerWhiteRight * 1.2 + topEdgeBonus - lowerColoredPenalty * 4;
    if (score > bestScore) {
      bestScore = score;
      bestCol = x;
    }
  }

  if (bestCol < 0) return null;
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

  // Mask pixels belonging to card faces: white/cream/neutral paper ONLY (low saturation so green felt or colored avatars/logos never merge, >= 182 lum so bright grey nameplate text/icons on folded seats are never mistaken for white cards!)
  const mask = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum > 182 && sat < 42) mask[i] = 1;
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
      // Filter out non-card bright patches (nameplate borders/text): real playing cards have substantial white fill (`area / bbox >= 0.45`) and height >= 20px
      const fillRatio = area / Math.max(1, w * h);
      if (area >= 40 && w >= 5 && h >= 20 && h <= dh * 0.92 && w <= dw * 0.45 && fillRatio >= 0.45) {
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
      // Reject thin 1-3px horizontal divider lines (`bh >= 5`) and wide table-border/chat bars (`bw <= dw * 0.68`)
      // Also allow shorter stacks like "€2" (`bw >= 8`)
      if (bw >= 8 && bw <= dw * 0.68 && bh >= 5 && bh <= 18 && bw >= bh * 1.1 && fill >= 0.30) {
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
          // and rejecting green-felt text like "Pot: €0.03 / Contributed: €0.02" (where midSat or outer background is green)
          const leftIdx = (Math.min(dh - 1, Math.max(0, midY)) * dw + Math.max(0, Math.min(dw - 1, bot.x0 - 3))) * 4;
          const leftLum = 0.299 * data[leftIdx] + 0.587 * data[leftIdx + 1] + 0.114 * data[leftIdx + 2];
          const leftSat =
            Math.max(data[leftIdx], data[leftIdx + 1], data[leftIdx + 2]) -
            Math.min(data[leftIdx], data[leftIdx + 1], data[leftIdx + 2]);
          if (leftLum > 75 || leftSat > 28) continue;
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

  // Keep a solid horizontal span (`>= 0.055`) around the stack text so `€2` / `€2.59` / `€12.50` never clip on short stacks!
  const padX = Math.max(14, Math.round(bestStackLine.w * 0.45));
  const padY = Math.max(6, Math.round(bestStackLine.h * 0.65));
  const rx0 = Math.max(0, bestStackLine.x0 - padX);
  const ry0 = Math.max(0, bestStackLine.y0 - padY);
  const rx1 = Math.min(dw - 1, bestStackLine.x1 + padX);
  const ry1 = Math.min(dh - 1, bestStackLine.y1 + padY);
  const rawW = ((rx1 - rx0 + 1) / dw) * zone.w;
  const finalW = Math.min(0.14, Math.max(0.055, rawW));
  const centerOffset = (rawW - finalW) / 2;

  return {
    x: Number(Math.max(0, zone.x + (rx0 / dw) * zone.w + centerOffset).toFixed(4)),
    y: Number((zone.y + (ry0 / dh) * zone.h).toFixed(4)),
    w: Number(finalW.toFixed(4)),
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
  // 1) In `detectDealerSeatOnTable`, note that PokerStars places Seat 2 (Top-Left) Dealer button at `y = feltY + 0.30..0.44`
  //    AND Seat 3 (Top-Center) Dealer button at `x = feltX + 0.32..0.44, y = feltY + 0.08..0.24` (see Trispesso in screenshot!).
  //    Why did `Seat 6` (`Seat 5`) get Dealer in screenshot? Because `Seat 5` zone had `x: feltX + 0.70, y: feltY + 0.50` and hit the bright-white/red `marco365908` avatar/clover/red-card-backs!
  //    Fix: Check that the white+red dealer puck is INSIDE a small 14x14px compact disc (NOT scattered white+red card backs!), AND tighten `seatDealerSearch` zones to the inner felt arc!
  const seatDealerSearch: Array<{ seat: number; x: number; y: number; w: number; h: number }> = [
    { seat: 0, x: feltX + feltW * 0.56, y: feltY + feltH * 0.70, w: feltW * 0.14, h: feltH * 0.22 },
    { seat: 1, x: feltX + feltW * 0.14, y: feltY + feltH * 0.58, w: feltW * 0.15, h: feltH * 0.20 },
    { seat: 2, x: feltX + feltW * 0.14, y: feltY + feltH * 0.24, w: feltW * 0.15, h: feltH * 0.20 },
    { seat: 3, x: feltX + feltW * 0.28, y: Math.max(0, feltY - feltH * 0.08), w: feltW * 0.20, h: feltH * 0.24 },
    { seat: 4, x: feltX + feltW * 0.72, y: Math.max(0, feltY - feltH * 0.04), w: feltW * 0.20, h: feltH * 0.26 },
    { seat: 5, x: feltX + feltW * 0.68, y: feltY + feltH * 0.52, w: feltW * 0.16, h: feltH * 0.22 },
  ];

  let bestSeat: number | null = null;
  let bestScore = 0;

  for (const z of seatDealerSearch) {
    const x0 = Math.max(0, Math.floor(z.x * dw));
    const y0 = Math.max(0, Math.floor(z.y * dh));
    const x1 = Math.min(dw - 1, Math.ceil((z.x + z.w) * dw));
    const y1 = Math.min(dh - 1, Math.ceil((z.y + z.h) * dh));

    // PokerStars dealer puck is a compact white+red disc (`redHits >= 1 && whiteHits >= 2`), rejecting huge bright areas (cards/avatars)
    let redHits = 0;
    let whiteHits = 0;
    let sumRedX = 0;
    let sumRedY = 0;
    let sumWhiteX = 0;
    let sumWhiteY = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * dw + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > g + 35 && r > b + 35 && r >= 120) {
          redHits++;
          sumRedX += x;
          sumRedY += y;
        } else if (r > 190 && g > 190 && b > 190) {
          whiteHits++;
          sumWhiteX += x;
          sumWhiteY += y;
        }
      }
    }
    if (redHits >= 1 && redHits <= 18 && whiteHits >= 2 && whiteHits <= 28) {
      // Ensure white and red centroids are close together (a single Dealer puck, not red card back + white bet text far apart)
      const rCx = sumRedX / redHits;
      const rCy = sumRedY / redHits;
      const wCx = sumWhiteX / whiteHits;
      const wCy = sumWhiteY / whiteHits;
      const dist = Math.hypot(rCx - wCx, rCy - wCy);
      if (dist <= 4.5) {
        const score = redHits * 3 + whiteHits - dist * 2;
        if (score > bestScore) {
          bestScore = score;
          bestSeat = z.seat;
        }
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
    { seat: 1, x: Math.max(0, feltX - feltW * 0.12), y: feltY + feltH * 0.45, w: feltW * 0.30, h: feltH * 0.25 },
    { seat: 2, x: Math.max(0, feltX - feltW * 0.12), y: feltY + feltH * 0.04, w: feltW * 0.30, h: feltH * 0.25 },
    { seat: 3, x: feltX + feltW * 0.34, y: Math.max(0, feltY - feltH * 0.24), w: feltW * 0.32, h: feltH * 0.26 },
    { seat: 4, x: feltX + feltW * 0.78, y: feltY + feltH * 0.04, w: Math.min(1 - (feltX + feltW * 0.78), feltW * 0.34), h: feltH * 0.25 },
    { seat: 5, x: feltX + feltW * 0.78, y: feltY + feltH * 0.45, w: Math.min(1 - (feltX + feltW * 0.78), feltW * 0.34), h: feltH * 0.25 },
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
  const heroActionBtnZone = null;
  void heroActionBtnZone;
  // In PokerStars Acamar VI (and standard 6-max):
  // - Seat 1 (Bottom-Left, e.g. Horseblak70) sits around `x = feltX - 0.14*feltW .. feltX + 0.16*feltW`, `y = feltY + 0.56*feltH .. feltY + 0.92*feltH`!
  // - Seat 2 (Top-Left, e.g. VC_kings) sits around `x = feltX - 0.14*feltW .. feltX + 0.18*feltW`, `y = feltY + 0.08*feltH .. feltY + 0.44*feltH`!
  // - Seat 3 (Top-Center, e.g. Trispesso) sits around `y = feltY - 0.18*feltH .. feltY + 0.16*feltH`!
  // - Seat 4 (Top-Right, e.g. Empty Seat) sits around `x = feltX + 0.80*feltW .. feltX + 1.16*feltW`, `y = feltY + 0.08*feltH .. feltY + 0.44*feltH`!
  // - Seat 5 (Bottom-Right, e.g. marco365908) sits around `x = feltX + 0.78*feltW .. feltX + 1.16*feltW`, `y = feltY + 0.52*feltH .. feltY + 0.92*feltH`!
    // PokerStars Seat 0 bet (`€0.02` + blue chip) sits ABOVE-LEFT of FeedBett nameplate (`x = feltX + 0.40..0.62`, `y = feltY + 0.64..0.78`)
    // Opponent bets sit INWARD on the green felt:
    // - Seat 1 (`ABO3HIRO1`, bottom-left): `x = feltX + 0.14..0.34, y = feltY + 0.56..0.72`
    // - Seat 2 (`Vechooo`, top-left): `x = feltX + 0.14..0.34, y = feltY + 0.28..0.44`
    // - Seat 3 (`MecciuMecciu`, top-center): `x = feltX + 0.39..0.59, y = feltY + 0.08..0.22`
    // - Seat 4 (`pitbull6927`, top-right): `x = feltX + 0.63..0.83, y = feltY + 0.28..0.44`
    // - Seat 5 (`Panda9502`, bottom-right): `x = feltX + 0.62..0.83, y = feltY + 0.58..0.74`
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
          y: feltY + feltH * 0.72,
          w: feltW * 0.34,
          h: Math.min(1 - (feltY + feltH * 0.72), feltH * 0.42),
        },
        fallbackStack: { x: feltX + feltW * 0.42, y: feltY + feltH * 0.90, w: feltW * 0.18, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.38, y: feltY + feltH * 0.66, w: feltW * 0.24, h: feltH * 0.18 },
      },
      {
        seat: 1,
        search: {
          x: Math.max(0, feltX - feltW * 0.14),
          y: feltY + feltH * 0.54,
          w: feltW * 0.34,
          h: feltH * 0.36,
        },
        fallbackStack: { x: Math.max(0, feltX - feltW * 0.04), y: feltY + feltH * 0.68, w: feltW * 0.17, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.12, y: feltY + feltH * 0.52, w: feltW * 0.23, h: feltH * 0.17 },
      },
      {
        seat: 2,
        search: {
          x: Math.max(0, feltX - feltW * 0.14),
          y: feltY + feltH * 0.06,
          w: feltW * 0.36,
          h: feltH * 0.38,
        },
        fallbackStack: { x: Math.max(0, feltX - feltW * 0.04), y: feltY + feltH * 0.24, w: feltW * 0.17, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.14, y: feltY + feltH * 0.28, w: feltW * 0.21, h: feltH * 0.14 },
      },
      {
        seat: 3,
        search: {
          x: feltX + feltW * 0.31,
          y: Math.max(0, feltY - feltH * 0.22),
          w: feltW * 0.38,
          h: feltH * 0.38,
        },
        fallbackStack: { x: feltX + feltW * 0.40, y: Math.max(0, feltY - feltH * 0.04), w: feltW * 0.18, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.39, y: feltY + feltH * 0.08, w: feltW * 0.20, h: feltH * 0.13 },
      },
      {
        seat: 4,
        search: {
          x: feltX + feltW * 0.78,
          y: feltY + feltH * 0.06,
          w: Math.min(1 - (feltX + feltW * 0.78), feltW * 0.38),
          h: feltH * 0.36,
        },
        fallbackStack: { x: Math.min(0.84, feltX + feltW * 0.84), y: feltY + feltH * 0.24, w: feltW * 0.17, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.63, y: feltY + feltH * 0.28, w: feltW * 0.20, h: feltH * 0.14 },
      },
      {
        seat: 5,
        search: {
          x: feltX + feltW * 0.74,
          y: feltY + feltH * 0.50,
          w: Math.min(1 - (feltX + feltW * 0.74), feltW * 0.42),
          h: feltH * 0.38,
        },
        fallbackStack: { x: Math.min(0.84, feltX + feltW * 0.84), y: feltY + feltH * 0.64, w: feltW * 0.17, h: feltH * 0.065 },
        bet: { x: feltX + feltW * 0.62, y: feltY + feltH * 0.56, w: feltW * 0.22, h: feltH * 0.22 },
      },
    ];

    for (const sz of seatZones) {
      const detectedStack = detectNameplateStackBox(canvas, sz.search);
      setRoi(`seat_${sz.seat}_stack`, detectedStack ?? sz.fallbackStack);
      setRoi(`seat_${sz.seat}_bet`, sz.bet);
    }

    const potRect = {
      x: feltX + feltW * 0.36,
      y: feltY + feltH * 0.24,
      w: feltW * 0.28,
      h: feltH * 0.12,
    };
    setRoi('pot', potRect);
  }

  const pxAspect = canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : 16 / 9;

  // On PokerStars, Hero cards sit around `x = feltX + 0.24..0.58 * feltW`, `y = feltY + 0.62..1.02 * feltH`.
  // Keeping y >= feltY + 0.62 prevents the Flop board cards (which sit at y ~ feltY + 0.35..0.58) from ever leaking into heroZone when Hero has folded!
  const heroZone = {
    x: feltX + feltW * 0.24,
    y: feltY + feltH * 0.62,
    w: feltW * 0.34,
    h: Math.min(1 - (feltY + feltH * 0.62), feltH * 0.42),
  };
  const rawHeroRects = findCardComponentsInZone(canvas, heroZone).filter(
    (rc) => rc.h >= feltH * 0.07 && rc.w >= feltW * 0.008 && rc.w <= feltW * 0.35,
  );
  let detectedHeroCards = 0;
  if (rawHeroRects.length >= 1) {
    const largest = [...rawHeroRects].sort((a, b) => b.area - a.area)[0];
    const cluster = rawHeroRects.filter(
      (rc) =>
        rc.y1 >= largest.y0 - largest.h * 0.35 &&
        rc.y0 <= largest.y1 + largest.h * 0.35 &&
        rc.x0 >= largest.x0 - (largest.h * 1.4) / pxAspect &&
        rc.x1 <= largest.x1 + (largest.h * 1.4) / pxAspect,
    );
    const ux0 = Math.min(...cluster.map((c) => c.x0));
    const uy0 = Math.min(...cluster.map((c) => c.y0));
    const ux1 = Math.max(...cluster.map((c) => c.x1));
    const uy1 = Math.max(...cluster.map((c) => c.y1));
    const uw = ux1 - ux0;
    const uh = uy1 - uy0;
    const uwPx = uw * pxAspect;

    if (uwPx >= uh * 0.78) {
      detectedHeroCards = 2;
      const mergedBox: PixelRect = { x0: ux0, y0: uy0, x1: ux1, y1: uy1, w: uw, h: uh, area: largest.area };
      const card2MinW = (uh * 0.44) / pxAspect;
      const rightCard = cluster.find(
        (c) => c.x0 >= ux0 + uw * 0.14 && c.x0 <= ux0 + uw * 0.44 && c.h >= uh * 0.65 && c.area >= largest.area * 0.30,
      );
      // Estimate exposed Card 1 width from `uh` (~28% of card height on PokerStars) as well as unclipped `uwPx - 0.70*uh`.
      // When FeedBett's nameplate clips Card 2's right edge, `uwPx - 0.70*uh` underestimates Card 1 (`geomFrac` ~0.18),
      // while `(uh * 0.28) / uwPx` stays accurate (~0.27..0.34).
      const unclippedFrac = (uwPx - uh * 0.62) / Math.max(0.001, uwPx);
      const heightBasedFrac = (uh * 0.28) / Math.max(0.001, uwPx);
      const geomFrac = Math.max(0.18, Math.min(0.42, Math.min(Math.max(unclippedFrac, heightBasedFrac), 0.36)));
      const seamFrac = findHeroCardSeam(canvas, mergedBox);
      const rightCardFrac = rightCard ? (rightCard.x0 - ux0) / Math.max(0.001, uw) : null;
      const rawSplitFrac =
        rightCardFrac !== null && rightCardFrac >= 0.14 && rightCardFrac <= 0.44
          ? rightCardFrac
          : seamFrac !== null
            ? seamFrac
            : geomFrac;
      const rawC2Start = ux0 + uw * Math.max(0.14, Math.min(0.46, rawSplitFrac + (rawSplitFrac === rightCardFrac ? 0.002 : 0.003)));
      const c2Start = Math.max(ux0 + uw * 0.14, Math.min(ux1 - card2MinW, rawC2Start));
      const c2Y0 = rightCard ? rightCard.y0 : uy0;
      const c2H = rightCard ? rightCard.h : uh;

      // On `hero_1`, NEVER spill past `c2Start` into Card 2 when `rightCard` was already separated by a dark border (`rawSplitFrac === rightCardFrac`),
      // AND subtract 2px (`-0.0015`) when `rawSplitFrac === rightCardFrac` so Card 2's dark border (`~2px` left of `rightCard.x0`) isn't inside `hero_1`!
      const h1X = Math.max(0, ux0 - 0.004);
      const h1RightPad = rawSplitFrac === rightCardFrac ? -0.0015 : 0.0015;
      setRoi('hero_1', {
        x: h1X,
        y: Math.max(0, uy0 - 0.008),
        w: Math.max(0.016, c2Start - h1X + h1RightPad),
        h: uh + 0.012,
      });
      // When FeedBett's nameplate clips Card 2's right edge (`ux1 - c2Start < 0.65 * uh / pxAspect`),
      // `hero_2` width still only needs Card 2's top-left corner (`~0.66 * uh / pxAspect`) to read rank + pip cleanly!
      setRoi('hero_2', {
        x: c2Start,
        y: Math.max(0, c2Y0 - 0.004),
        w: Math.max(0.036, Math.min(0.10, Math.max(ux1 - c2Start + 0.004, (uh * 0.66) / pxAspect))),
        h: c2H + 0.008,
      });
    } else if (uwPx >= uh * 0.45 && uh >= feltH * 0.12) {
      // Check if `ux0..ux1` actually contains a Card 1/Card 2 seam inside it (when FeedBett's nameplate overlaps Card 2's right half,
      // the total visible white cluster `uwPx` can be ~0.68..0.77 * uh even with BOTH cards visible!).
      const singleClusterBox: PixelRect = { x0: ux0, y0: uy0, x1: ux1, y1: uy1, w: uw, h: uh, area: largest.area };
      const innerSeam = findHeroCardSeam(canvas, singleClusterBox);
      if (innerSeam !== null && innerSeam >= 0.18 && innerSeam <= 0.46) {
        detectedHeroCards = 2;
        const c2Start = ux0 + uw * innerSeam;
        setRoi('hero_1', {
          x: Math.max(0, ux0 - 0.004),
          y: Math.max(0, uy0 - 0.008),
          w: Math.max(0.018, c2Start - ux0 + 0.004),
          h: uh + 0.012,
        });
        setRoi('hero_2', {
          x: c2Start,
          y: Math.max(0, uy0 - 0.004),
          w: Math.max(0.036, Math.min(0.10, (uh * 0.66) / pxAspect)),
          h: uh + 0.008,
        });
      } else {
        detectedHeroCards = 2;
        const leftStripW = (uh * 0.34) / pxAspect;
        const c1X = Math.max(0, ux0 - leftStripW);
        setRoi('hero_1', {
          x: c1X,
          y: Math.max(0, uy0 - 0.010),
          w: Math.max(0.018, ux0 - c1X + 0.002),
          h: uh + 0.012,
        });
        setRoi('hero_2', {
          x: Math.max(0, ux0 - 0.004),
          y: Math.max(0, uy0 - 0.006),
          w: Math.max(0.036, Math.max(uw + 0.008, (uh * 0.66) / pxAspect)),
          h: uh + 0.008,
        });
      }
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

    // Pot sits immediately above the board cards ("Pot: €0.06\nContributed: €0" ends right at avgY - 0.004)
    const potH = Math.min(feltH * 0.18, Math.max(feltH * 0.12, avgH * 0.56));
    const potTop = Math.max(feltY + feltH * 0.12, avgY - potH - 0.015);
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
