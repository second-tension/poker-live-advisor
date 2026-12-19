import { Rank } from '../types/poker';

/**
 * Ultra-fast zero-OCR template matcher for playing card ranks (A, K, Q, J, T, 9..2).
 * Renders crisp sans-serif reference glyphs once onto an offscreen canvas, normalizes
 * both reference and live binary glyph masks to a 16x22 bitmap, and scores IoU + correlation.
 * Runs in < 1 ms per card (vs 150-350 ms for Tesseract WASM).
 */

const TEMPLATE_W = 16;
const TEMPLATE_H = 22;
const ALL_RANKS: Rank[] = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'];

interface RankTemplate {
  rank: Rank;
  bitmap: Uint8Array;
  aspectRatio: number; // width / height of original glyph
  fillRatio: number;
}

let cachedTemplates: RankTemplate[] | null = null;

function resampleMask(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
): { bitmap: Uint8Array; aspectRatio: number; fillRatio: number } {
  const bw = Math.max(1, box.x1 - box.x0 + 1);
  const bh = Math.max(1, box.y1 - box.y0 + 1);
  const bitmap = new Uint8Array(TEMPLATE_W * TEMPLATE_H);
  let onCount = 0;

  for (let ty = 0; ty < TEMPLATE_H; ty++) {
    const sy0 = box.y0 + Math.floor((ty * bh) / TEMPLATE_H);
    const sy1 = box.y0 + Math.max(Math.floor((ty * bh) / TEMPLATE_H), Math.ceil(((ty + 1) * bh) / TEMPLATE_H) - 1);
    for (let tx = 0; tx < TEMPLATE_W; tx++) {
      const sx0 = box.x0 + Math.floor((tx * bw) / TEMPLATE_W);
      const sx1 = box.x0 + Math.max(Math.floor((tx * bw) / TEMPLATE_W), Math.ceil(((tx + 1) * bw) / TEMPLATE_W) - 1);

      let hits = 0;
      let total = 0;
      for (let sy = sy0; sy <= sy1; sy++) {
        for (let sx = sx0; sx <= sx1; sx++) {
          if (mask[sy * maskWidth + sx]) hits++;
          total++;
        }
      }
      const val = total > 0 && hits / total >= 0.35 ? 1 : 0;
      bitmap[ty * TEMPLATE_W + tx] = val;
      if (val) onCount++;
    }
  }

  return {
    bitmap,
    aspectRatio: bw / bh,
    fillRatio: onCount / (TEMPLATE_W * TEMPLATE_H),
  };
}

function renderGlyphTemplate(text: string, fontFamily: string): {
  bitmap: Uint8Array;
  aspectRatio: number;
  fillRatio: number;
} | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = '#000000';
  ctx.font = `bold 44px ${fontFamily}`;
  ctx.textBaseline = 'top';
  ctx.fillText(text, 8, 8);

  const img = ctx.getImageData(0, 0, 64, 64);
  const mask = new Uint8Array(64 * 64);
  let x0 = 64;
  let y0 = 64;
  let x1 = -1;
  let y1 = -1;

  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      const lum = 0.299 * img.data[idx] + 0.587 * img.data[idx + 1] + 0.114 * img.data[idx + 2];
      if (lum < 150) {
        mask[y * 64 + x] = 1;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }

  if (x1 < x0 || y1 < y0) return null;
  return resampleMask(mask, 64, { x0, y0, x1, y1 });
}

function getTemplates(): RankTemplate[] {
  if (cachedTemplates) return cachedTemplates;
  const templates: RankTemplate[] = [];
  const fonts = ['Arial, sans-serif', 'Verdana, sans-serif', 'Georgia, serif'];

  for (const rank of ALL_RANKS) {
    const label = rank === 'T' ? '10' : rank;
    for (const font of fonts) {
      const res = renderGlyphTemplate(label, font);
      if (res) {
        templates.push({ rank, ...res });
      }
    }
    if (rank === 'T') {
      const tRes = renderGlyphTemplate('T', 'Arial, sans-serif');
      if (tRes) templates.push({ rank: 'T', ...tRes });
    }
  }

  // Add PokerStars condensed '10' template (narrower kerning where '1' and '0' nearly touch)
  const tight10 = renderTight10Template(16);
  if (tight10) templates.push({ rank: 'T', ...tight10 });
  const touch10 = renderTight10Template(13);
  if (touch10) templates.push({ rank: 'T', ...touch10 });

  cachedTemplates = templates;
  return templates;
}

function renderTight10Template(zeroOffset = 16): {
  bitmap: Uint8Array;
  aspectRatio: number;
  fillRatio: number;
} | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 44px Arial, sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText('1', 6, 8);
  ctx.fillText('0', 6 + zeroOffset, 8);
  const img = ctx.getImageData(0, 0, 64, 64);
  const mask = new Uint8Array(64 * 64);
  let x0 = 64;
  let y0 = 64;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      const lum = 0.299 * img.data[idx] + 0.587 * img.data[idx + 1] + 0.114 * img.data[idx + 2];
      if (lum < 150) {
        mask[y * 64 + x] = 1;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  return resampleMask(mask, 64, { x0, y0, x1, y1 });
}

export interface FastRankMatch {
  rank: Rank;
  score: number; // 0..1
}

export function matchRankFast(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
): FastRankMatch | null {
  const templates = getTemplates();
  if (templates.length === 0) return null;

  const sample = resampleMask(mask, maskWidth, box);
  let bestRank: Rank | null = null;
  let bestScore = 0;

  for (const tpl of templates) {
    let intersection = 0;
    let union = 0;
    let exactMatch = 0;
    const len = sample.bitmap.length;

    for (let i = 0; i < len; i++) {
      const a = sample.bitmap[i];
      const b = tpl.bitmap[i];
      if (a && b) intersection++;
      if (a || b) union++;
      if (a === b) exactMatch++;
    }

    const iou = union > 0 ? intersection / union : 0;
    const acc = exactMatch / len;
    // Penalize aspect ratio mismatch (critical to separate "10" from narrow ranks like "J"/"1"/"7")
    const arDiff = Math.abs(sample.aspectRatio - tpl.aspectRatio);
    const arPenalty = Math.min(0.25, arDiff * 0.22);

    const score = iou * 0.65 + acc * 0.35 - arPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestRank = tpl.rank;
    }
  }

  return bestRank ? { rank: bestRank, score: Number(bestScore.toFixed(3)) } : null;
}
