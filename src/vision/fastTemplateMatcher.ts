import { Rank } from '../types/poker';

/**
 * Ultra-fast zero-OCR template matcher for playing card ranks (A..2) AND currency/stack digits (0..9, ., ,, €).
 * Renders crisp sans-serif reference glyphs once onto an offscreen canvas, normalizes
 * both reference and live binary glyph masks to a bitmap, and scores IoU + correlation.
 * Runs in < 1 ms per ROI (vs 150-350 ms for Tesseract WASM).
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

interface CharTemplate {
  char: string;
  bitmap: Uint8Array;
  aspectRatio: number;
  fillRatio: number;
}

let cachedTemplates: RankTemplate[] | null = null;
let cachedDigitTemplates: CharTemplate[] | null = null;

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

function renderGlyphTemplate(
  text: string,
  fontFamily: string,
  weight: 'bold' | 'normal' = 'bold',
  angleDeg = 0,
  scaleX = 1.0,
): {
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
  ctx.font = `${weight} 44px ${fontFamily}`;
  if (angleDeg !== 0 || scaleX !== 1.0) {
    ctx.save();
    ctx.translate(32, 32);
    if (angleDeg !== 0) ctx.rotate((angleDeg * Math.PI) / 180);
    if (scaleX !== 1.0) ctx.scale(scaleX, 1.0);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(text, 0, 0);
    ctx.restore();
  } else {
    ctx.textBaseline = 'top';
    ctx.fillText(text, 8, 8);
  }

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
      const res = renderGlyphTemplate(label, font, 'bold', 0);
      if (res) {
        templates.push({ rank, ...res });
      }
    }
    // Add PokerStars condensed sans-serif templates (scaleX 0.72) + rotated templates (-7/+7 deg) + normal weight
    const condensed = renderGlyphTemplate(label, 'Arial, sans-serif', 'bold', 0, 0.72);
    if (condensed) templates.push({ rank, ...condensed });
    for (const angle of [-7, 7]) {
      const rotBold = renderGlyphTemplate(label, 'Arial, sans-serif', 'bold', angle);
      if (rotBold) templates.push({ rank, ...rotBold });
    }
    const normRes = renderGlyphTemplate(label, 'Arial, sans-serif', 'normal', 0);
    if (normRes) templates.push({ rank, ...normRes });

    if (rank === 'T') {
      const tRes = renderGlyphTemplate('T', 'Arial, sans-serif', 'bold', 0);
      if (tRes) templates.push({ rank: 'T', ...tRes });
    }
  }

  // Add PokerStars condensed '10' template (narrower kerning where '1' and '0' nearly touch, plus rotated -7/+7 deg!)
  for (const offset of [16, 13, 19]) {
    const tight10 = renderTight10Template(offset, 0);
    if (tight10) templates.push({ rank: 'T', ...tight10 });
    for (const angle of [-7, 7]) {
      const rotTight10 = renderTight10Template(offset, angle);
      if (rotTight10) templates.push({ rank: 'T', ...rotTight10 });
    }
  }

  cachedTemplates = templates;
  return templates;
}

function renderTight10Template(
  zeroOffset = 16,
  angleDeg = 0,
): {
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
  ctx.save();
  if (angleDeg !== 0) {
    ctx.translate(32, 32);
    ctx.rotate((angleDeg * Math.PI) / 180);
    ctx.translate(-32, -32);
  }
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 44px Arial, sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText('1', 6, 8);
  ctx.fillText('0', 6 + zeroOffset, 8);
  ctx.restore();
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
  // Track the best score achieved by a DIFFERENT rank so we can measure how
  // ambiguous the winner is (small margin => easy to misread => low trust).
  let runnerUpScore = 0;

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
      if (bestRank !== null && tpl.rank !== bestRank) runnerUpScore = bestScore;
      bestScore = score;
      bestRank = tpl.rank;
    } else if (bestRank !== null && tpl.rank !== bestRank && score > runnerUpScore) {
      runnerUpScore = score;
    }
  }

  if (!bestRank) return null;
  // Confidence collapse on ambiguity: when a different rank scores almost as
  // high as the winner (margin < 0.05), the glyph is genuinely confusable
  // (6/Q/8, T/J, K/clipped-10, ...). Dampen the reported score so the caller's
  // fast-accept thresholds fail and the temporal consensus gate (screenReader)
  // demands a second agreeing frame before committing — never a single-frame guess.
  const margin = bestScore - runnerUpScore;
  let finalScore = bestScore;
  if (runnerUpScore > 0 && margin < 0.05) {
    finalScore = bestScore - (0.05 - margin) * 1.6;
  }

  return { rank: bestRank, score: Number(Math.max(0, finalScore).toFixed(3)) };
}

function getDigitTemplates(): CharTemplate[] {
  if (cachedDigitTemplates) return cachedDigitTemplates;
  const templates: CharTemplate[] = [];
  const chars = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  const fonts = ['Arial, sans-serif', 'Verdana, sans-serif', 'Roboto, Arial, sans-serif', 'Segoe UI, Arial, sans-serif'];

  for (const ch of chars) {
    for (const font of fonts) {
      const resBold = renderGlyphTemplate(ch, font, 'bold', 0);
      if (resBold) templates.push({ char: ch, ...resBold });
    }
    for (const scaleX of [0.74, 0.85]) {
      const resCondBold = renderGlyphTemplate(ch, 'Arial, sans-serif', 'bold', 0, scaleX);
      if (resCondBold) templates.push({ char: ch, ...resCondBold });
      const resCondNorm = renderGlyphTemplate(ch, 'Arial, sans-serif', 'normal', 0, scaleX);
      if (resCondNorm) templates.push({ char: ch, ...resCondNorm });
    }
    const resNorm = renderGlyphTemplate(ch, 'Arial, sans-serif', 'normal', 0);
    if (resNorm) templates.push({ char: ch, ...resNorm });
  }
  cachedDigitTemplates = templates;
  return templates;
}

/**
 * Zero-OCR sub-millisecond currency/amount reader for clean binarized PokerStars horizontal bands
 * (e.g. `€0.02`, `€0.54`, `€1.63`, `0.20`, `€2.06`, `€1,50`).
 * Segments characters by vertical column projection, detects `.` / `,` dots by compact lower-half geometry,
 * matches digits `0-9` via template correlation, and returns `{ value, confidence }` or `null` if ambiguous
 * (falling back safely to Tesseract only when needed).
 */
interface ActionWordTemplate {
  key: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';
  bitmap: Uint8Array;
  aspectRatio: number;
}

let cachedActionWordTemplates: ActionWordTemplate[] | null = null;

function getActionWordTemplates(): ActionWordTemplate[] {
  if (cachedActionWordTemplates) return cachedActionWordTemplates;
  const words: Array<{ key: ActionWordTemplate['key']; text: string }> = [
    { key: 'fold', text: 'Fold' },
    { key: 'fold', text: 'FOLD' },
    { key: 'check', text: 'Check' },
    { key: 'check', text: 'CHECK' },
    { key: 'call', text: 'Call' },
    { key: 'call', text: 'CALL' },
    { key: 'call', text: 'Call any' },
    { key: 'bet', text: 'Bet' },
    { key: 'bet', text: 'BET' },
    { key: 'bet', text: 'Bet to' },
    { key: 'raise', text: 'Raise to' },
    { key: 'raise', text: 'Raise To' },
    { key: 'raise', text: 'RAISE TO' },
    { key: 'raise', text: 'Raise' },
    { key: 'raise', text: 'RAISE' },
    { key: 'allin', text: 'All In' },
    { key: 'allin', text: 'ALL IN' },
    { key: 'allin', text: 'All-In' },
    { key: 'allin', text: 'All in' },
  ];
  const res: ActionWordTemplate[] = [];
  for (const w of words) {
    for (const font of ['Arial, sans-serif', 'Verdana, sans-serif']) {
      const tpl = renderGlyphTemplate(w.text, font, 'bold', 0);
      if (tpl) res.push({ key: w.key, bitmap: tpl.bitmap, aspectRatio: tpl.aspectRatio });
      const tplNorm = renderGlyphTemplate(w.text, font, 'normal', 0);
      if (tplNorm) res.push({ key: w.key, bitmap: tplNorm.bitmap, aspectRatio: tplNorm.aspectRatio });
    }
    const tplCond = renderGlyphTemplate(w.text, 'Arial, sans-serif', 'bold', 0, 0.80);
    if (tplCond) res.push({ key: w.key, bitmap: tplCond.bitmap, aspectRatio: tplCond.aspectRatio });
    const tplCondNorm = renderGlyphTemplate(w.text, 'Arial, sans-serif', 'normal', 0, 0.80);
    if (tplCondNorm) res.push({ key: w.key, bitmap: tplCondNorm.bitmap, aspectRatio: tplCondNorm.aspectRatio });
  }
  cachedActionWordTemplates = res;
  return res;
}

export function matchActionBadgeFast(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
): 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | null {
  if (typeof document === 'undefined') return null;
  const bw = box.x1 - box.x0 + 1;
  const bh = box.y1 - box.y0 + 1;
  if (bw < 10 || bh < 6) return null;
  const ar = bw / bh;
  const templates = getActionWordTemplates();
  if (templates.length === 0) return null;
  const sample = resampleMask(mask, maskWidth, box);
  let bestKey: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | null = null;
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
    const arPenalty = Math.min(0.24, Math.abs(ar - tpl.aspectRatio) * 0.12);
    const score = iou * 0.65 + acc * 0.35 - arPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestKey = tpl.key;
    }
  }
  // Lower threshold slightly to 0.54 (still safe against noise because it runs ONLY on tight text inside a red button!)
  return bestScore >= 0.52 ? bestKey : null;
}

export function matchActionWordFallback(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
): 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | null {
  if (typeof document === 'undefined') return null;
  const bw = box.x1 - box.x0 + 1;
  const bh = box.y1 - box.y0 + 1;
  if (bw < 8 || bh < 6) return null;
  const ar = bw / bh;
  const templates = getActionWordTemplates();
  if (templates.length === 0) return null;
  const sample = resampleMask(mask, maskWidth, box);
  let bestKey: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | null = null;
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
    const arPenalty = Math.min(0.24, Math.abs(ar - tpl.aspectRatio) * 0.12);
    const score = iou * 0.65 + acc * 0.35 - arPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestKey = tpl.key;
    }
  }
  return bestScore >= 0.42 ? bestKey : null;
}

/**
 * PokerStars shows fractional amounts with 2 decimals ("0.02", "1.86", "6.70") and
 * whole amounts as a bare integer ("2" == €2.00). The tiny decimal dot (and sometimes
 * the leading "0") is the first thing lost on low-res/compressed captures, producing a
 * DOTLESS integer that is then read 100x too large:
 *   €0.10 -> "10", €0.11 -> "11", €6.70 -> "670", €88.00 -> "8800", €1.86 -> "186".
 *
 * Only the UNAMBIGUOUS dropped-dot shapes are repaired here, because a bare "2"/"5"
 * is a legitimate whole-euro amount and must NOT become "0.02":
 *   - leading zero ("010","017","002") -> always sub-euro cents with a lost dot;
 *   - length >= 3 ("670","8800","186","209","100") -> impossible as a whole-euro amount
 *     on a micro table, so it is a fractional value with a lost dot.
 * The remaining ambiguous 1-2 digit case (e.g. "10" vs a real €10, "2" vs €0.02) is
 * resolved with field + table-scale context in screenReader, not here.
 * Strings already containing a dot are returned unchanged.
 */
export function reconstructDroppedDecimal(out: string): string {
  if (out.includes('.') || out.length === 0 || !/^\d+$/.test(out)) return out;
  const isLeadingZero = /^0\d+$/.test(out);
  if (!isLeadingZero && out.length < 3) return out;
  const cents = parseInt(out, 10);
  if (!Number.isFinite(cents)) return out;
  const whole = Math.floor(cents / 100);
  const frac = (cents % 100).toString().padStart(2, '0');
  return `${whole}.${frac}`;
}

/**
 * Table-scale decimal recovery for action-bar amounts. At low capture resolution the
 * leading "0." of a sub-euro amount ("€0.41") is sometimes lost, leaving a bare integer
 * ("41") that reconstructDroppedDecimal keeps as-is because 2-digit integers can be legal
 * whole-euro amounts. The big blind bounds reality: a clean integer worth more than ~150
 * big blinds cannot be a single legal wager at a capped-buy-in table, so it is a
 * dropped-decimal value and is divided back by 100. Non-integers and in-range amounts are
 * returned unchanged. This is the context clamp that stops the ×100 money error.
 */
export function recoverDroppedDecimal(amount: number | null, bigBlind: number): number | null {
  if (amount === null || !Number.isFinite(amount) || amount <= 0 || !(bigBlind > 0)) return amount;
  const isCleanInteger = Math.abs(amount - Math.round(amount)) < 1e-9;
  const maxPlausible = bigBlind * 100 * 1.5;
  if (isCleanInteger && amount > maxPlausible && amount / 100 <= maxPlausible) {
    return Number((amount / 100).toFixed(2));
  }
  return amount;
}

export function matchNumericBandFast(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
): { value: number; confidence: number; raw: string } | null {
  const templates = getDigitTemplates();
  if (templates.length === 0) return null;

  const bw = box.x1 - box.x0 + 1;
  const bh = box.y1 - box.y0 + 1;
  if (bw < 6 || bh < 8) return null;

  const colHits = new Int32Array(bw);
  for (let dx = 0; dx < bw; dx++) {
    let hits = 0;
    for (let dy = 0; dy < bh; dy++) {
      if (mask[(box.y0 + dy) * maskWidth + (box.x0 + dx)]) hits++;
    }
    colHits[dx] = hits;
  }

  const segs: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  let inSeg = false;
  let sx = 0;
  for (let dx = 0; dx < bw; dx++) {
    if (!inSeg && colHits[dx] > 0) {
      inSeg = true;
      sx = dx;
    } else if (inSeg && (colHits[dx] === 0 || dx === bw - 1)) {
      const ex = colHits[dx] > 0 ? dx : dx - 1;
      inSeg = false;
      let minY = bh;
      let maxY = -1;
      for (let x = sx; x <= ex; x++) {
        for (let dy = 0; dy < bh; dy++) {
          if (mask[(box.y0 + dy) * maskWidth + (box.x0 + x)]) {
            if (dy < minY) minY = dy;
            if (dy > maxY) maxY = dy;
          }
        }
      }
      if (maxY >= minY) {
        segs.push({
          x0: box.x0 + sx,
          x1: box.x0 + ex,
          y0: box.y0 + minY,
          y1: box.y0 + maxY,
        });
      }
    }
  }

  // Segment `numericBand` into characters and support optional leading `€`/`$`/`£`:
  // Handle tightly kerned or slightly touching currency symbols by checking both standard and €-stripped paths.
  if (segs.length === 0 || segs.length > 10) return null;

  const isDotSeg = (s: { x0: number; x1: number; y0: number; y1: number }) => {
    const sw = s.x1 - s.x0 + 1;
    const sh = s.y1 - s.y0 + 1;
    const relTop = (s.y0 - box.y0) / bh;
    const relH = sh / bh;
    return relTop >= 0.48 && relH <= 0.48 && sw <= Math.max(8, Math.round(bh * 0.48));
  };
  if ((globalThis as { __NUM_DEBUG__?: boolean }).__NUM_DEBUG__) {
    // eslint-disable-next-line no-console
    console.log(`        [SEG count=${segs.length} boxes=${segs.map((s) => `${s.x0 - box.x0}..${s.x1 - box.x0}(w${s.x1 - s.x0 + 1},h${s.y1 - s.y0 + 1})`).join(' ')} dots=${segs.map((s) => (isDotSeg(s) ? 'D' : '-')).join('')} bw=${bw} bh=${bh}]`);
  }

  // Detect leading currency glyph (`€`, `$`, `£`) when pattern is `[currency] [digit] [dot] [digit]...`!
  let startIdx = 0;
  if (segs.length >= 4 && !isDotSeg(segs[0]) && !isDotSeg(segs[1]) && isDotSeg(segs[2])) {
    startIdx = 1;
  } else if (segs.length >= 4 && !isDotSeg(segs[0]) && !isDotSeg(segs[1]) && !isDotSeg(segs[2]) && isDotSeg(segs[3])) {
    // Handles two-digit integer + decimal like `€12.50` -> segs = [€, 1, 2, ., 5, 0]
    const s0Sample = resampleMask(mask, maskWidth, segs[0]);
    let s0Best = 0;
    for (const tpl of templates) {
      let intersection = 0;
      let union = 0;
      for (let i = 0; i < s0Sample.bitmap.length; i++) {
        if (s0Sample.bitmap[i] && tpl.bitmap[i]) intersection++;
        if (s0Sample.bitmap[i] || tpl.bitmap[i]) union++;
      }
      const iou = union > 0 ? intersection / union : 0;
      if (iou > s0Best) s0Best = iou;
    }
    if (s0Best < 0.72) startIdx = 1;
  } else if (segs.length >= 2 && !isDotSeg(segs[0])) {
    // Also detect leading currency glyph on integer amounts like `€2`, `€15`, `$10`
    const s0w = segs[0].x1 - segs[0].x0 + 1;
    const s0h = segs[0].y1 - segs[0].y0 + 1;
    let rightOpenEmpty = 0;
    let rightCheckTot = 0;
    const midY0 = segs[0].y0 + Math.floor(s0h * 0.25);
    const midY1 = segs[0].y0 + Math.floor(s0h * 0.75);
    for (let y = midY0; y <= midY1; y++) {
      for (let x = segs[0].x0 + Math.floor(s0w * 0.65); x <= segs[0].x1; x++) {
        rightCheckTot++;
        if (!mask[y * maskWidth + x]) rightOpenEmpty++;
      }
    }
    const rightOpenRatio = rightCheckTot > 0 ? rightOpenEmpty / rightCheckTot : 0;
    // '€' has open right side and lower template score than digits
    if (rightOpenRatio > 0.72) {
      const s0Sample = resampleMask(mask, maskWidth, segs[0]);
      let s0Best = 0;
      for (const tpl of templates) {
        let intersection = 0;
        let union = 0;
        for (let i = 0; i < s0Sample.bitmap.length; i++) {
          if (s0Sample.bitmap[i] && tpl.bitmap[i]) intersection++;
          if (s0Sample.bitmap[i] || tpl.bitmap[i]) union++;
        }
        const iou = union > 0 ? intersection / union : 0;
        if (iou > s0Best) s0Best = iou;
      }
      if (s0Best < 0.68) startIdx = 1;
    }
  }

  // Collect recognized tokens (digits + dots) with their x-position, then anchor the
  // final amount on the decimal point. This makes the read robust to label/currency
  // leak ("Pot:", "Contributed:", "€") bleeding into the band: we keep only the
  // rightmost well-formed currency run instead of concatenating every segment.
  const tokens: Array<{ ch: string; isDot: boolean; score: number; x0: number; genuine: boolean }> = [];

  // Also detect `€` vs `0`: if `0` is matched with `bestScore >= 0.76`, check internal closed-loop / horizontal symmetry for `0` vs `6`/`8`/`9`!
  // On `0`: top-right quadrant AND bottom-left quadrant are symmetric (unlike `6` which has open top-right, or `9` which has open bottom-left, or `8` which has pinched center waist!).
  for (let idx = startIdx; idx < segs.length; idx++) {
    const s = segs[idx];
    const sh = s.y1 - s.y0 + 1;

    if (isDotSeg(s)) {
      if (tokens.length > 0) tokens.push({ ch: '.', isDot: true, score: 1, x0: s.x0, genuine: false });
      continue;
    }

    const relH = sh / bh;
    if (relH < 0.45) continue;

    const sample = resampleMask(mask, maskWidth, s);
    const sw = s.x1 - s.x0 + 1;

    // Structural '1' detector. PokerStars renders '1' as a thin vertical stroke whose
    // original aspect ratio (w/h ~0.3) is far narrower than any other digit. Forcing it
    // into the 16x22 template grid distorts it so it scores poorly (often < 0.56 as '7'),
    // which was making every €0.1x / €1.xx amount unreadable on the fast path. Detect it
    // directly: a narrow glyph that is a near-continuous vertical bar is a '1'.
    const isStructuralOne = (() => {
      if (sample.aspectRatio > 0.5) return false;
      let rowsWithCenterInk = 0;
      for (let ty = 2; ty < TEMPLATE_H - 2; ty++) {
        let ink = false;
        for (let tx = 4; tx <= 11; tx++) {
          if (sample.bitmap[ty * TEMPLATE_W + tx]) {
            ink = true;
            break;
          }
        }
        if (ink) rowsWithCenterInk++;
      }
      return rowsWithCenterInk >= TEMPLATE_H - 6;
    })();

    let bestChar = '';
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
      const arDiff = Math.abs(sample.aspectRatio - tpl.aspectRatio);
      const arPenalty = Math.min(0.26, arDiff * 0.24);
      const score = iou * 0.65 + acc * 0.35 - arPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestChar = tpl.char;
      }
    }

    if (isStructuralOne && bestChar !== '1') {
      bestChar = '1';
      bestScore = Math.max(bestScore, 0.75);
    }

    // A genuine '1' is a THIN vertical stroke (structuralOne, aspect ~0.3). A WIDE glyph
    // that only weakly matches the '1' template is almost always the '€' sign (open right
    // side, horizontal bars) bleeding in from the label — force it below threshold so it
    // is dropped as junk instead of inflating the amount 10x ("€0.10" -> "10.10").
    if (bestChar === '1' && !isStructuralOne && sample.aspectRatio > 0.5 && bestScore < 0.72) {
      bestScore = 0;
    }

    if ((globalThis as { __NUM_DEBUG__?: boolean }).__NUM_DEBUG__) {
      // eslint-disable-next-line no-console
      console.log(`          seg[${idx}] x=${s.x0 - box.x0}..${s.x1 - box.x0} w=${sw} ar=${sample.aspectRatio.toFixed(2)} one=${isStructuralOne} -> '${bestChar}' score=${bestScore.toFixed(2)} startIdx=${startIdx}`);
    }

    if (idx === startIdx && segs.length - startIdx >= 4 && bestScore < 0.78) {
      continue;
    }

    if (bestScore < 0.56) {
      // A low-scoring segment is label/currency leak ("Pot:", "€", "Contributed:") that
      // bled into the band. Drop any tokens collected so far and restart the run after
      // it: the real right-aligned amount lies to the RIGHT of the junk. The final
      // strict /^\d+(\.\d{1,2})?$/ check still rejects anything malformed.
      tokens.length = 0;
      continue;
    }

    // Disambiguate '0' vs '6'/'8'/'9' on tiny low-res currencies (€0.20, €0.02):
    // Check center-middle row ink (y = 45%..55%, x = 35%..65%): '0' is EMPTY in center-middle, '8' and '6'/'9' crossbars have ink!
    if (bestChar === '0' || bestChar === '6' || bestChar === '8' || bestChar === '9') {
      let midCenterInk = 0;
      let midCenterTot = 0;
      for (let ty = 9; ty <= 12; ty++) {
        for (let tx = 5; tx <= 10; tx++) {
          if (sample.bitmap[ty * TEMPLATE_W + tx]) midCenterInk++;
          midCenterTot++;
        }
      }
      const centerFill = midCenterTot > 0 ? midCenterInk / midCenterTot : 0;
      if (bestChar === '6' || bestChar === '8' || bestChar === '9') {
        if (centerFill < 0.14) {
          // Top-right openness check: if upper-right (ty=4..8, tx=11..14) is filled, it's '0' not '6'!
          let urInk = 0;
          for (let ty = 4; ty <= 8; ty++) {
            for (let tx = 11; tx <= 14; tx++) {
              if (sample.bitmap[ty * TEMPLATE_W + tx]) urInk++;
            }
          }
          if (urInk >= 6) {
            bestChar = '0';
          }
        }
      }
    }

    // A "genuine" digit is a WIDE glyph that confidently matches a digit template.
    // Thin vertical strokes ('1'/structuralOne) are intentionally NOT genuine: the
    // letters l/I/i/t/j in words like "Fold"/"All In" produce the same thin strokes,
    // so a run made ONLY of thin strokes must be rejected as a non-number.
    const genuine = !isStructuralOne && sample.aspectRatio > 0.45 && bestScore >= 0.62;
    tokens.push({ ch: bestChar, isDot: false, score: bestScore, x0: s.x0, genuine });
  }

  // Drop a trailing orphan dot ("12." -> "12").
  while (tokens.length > 0 && tokens[tokens.length - 1].isDot) tokens.pop();
  if (tokens.length === 0) return null;

  // Decimal anchor: PokerStars amounts are "<int>.<2 digits>". If a dot is present,
  // keep the integer run immediately LEFT of the LAST dot plus exactly its 2 fractional
  // digits, discarding anything further left (residual label/currency leak). Without a
  // dot, keep the contiguous digit run.
  let chosen = tokens;
  const lastDotIdx = tokens.map((t) => t.isDot).lastIndexOf(true);
  if (lastDotIdx >= 0) {
    let intStart = lastDotIdx;
    while (intStart - 1 >= 0 && !tokens[intStart - 1].isDot) intStart--;
    const fracEnd = Math.min(tokens.length, lastDotIdx + 3);
    chosen = tokens.slice(intStart, fracEnd);
  }

  let out = chosen
    .map((t) => t.ch)
    .join('')
    .replace(/\.+/g, '.');
  const minCharScore = Math.min(...chosen.filter((t) => !t.isDot).map((t) => t.score), 1);
  const digitCount = chosen.filter((t) => !t.isDot).length;
  const genuineCount = chosen.filter((t) => t.genuine).length;

  // Reject word-glyph runs masquerading as numbers. Words like "All In" / "Fold" turn
  // their thin strokes (A,l,l,I,n) into a string of '1's plus the odd weak digit, e.g.
  // "All In" -> "1110". A genuine amount is mostly solid, wide, high-confidence digits:
  //  - at least one genuine digit, and
  //  - when 3+ digits are present, genuine digits must be the MAJORITY (thin '1's that
  //    are really letters can only be a minority of a real amount like "1.11").
  const thinCount = digitCount - genuineCount;
  if (genuineCount === 0 || (digitCount >= 3 && genuineCount <= thinCount)) {
    if ((globalThis as { __NUM_DEBUG__?: boolean }).__NUM_DEBUG__) {
      // eslint-disable-next-line no-console
      console.log(`        [FAST reject: weak-digit run "${chosen.map((t) => t.ch).join('')}" genuine=${genuineCount}/${digitCount}]`);
    }
    return null;
  }

  if ((globalThis as { __NUM_DEBUG__?: boolean }).__NUM_DEBUG__) {
    // eslint-disable-next-line no-console
    console.log(`        [FAST segs=${segs.length} startIdx=${startIdx} tokens="${tokens.map((t) => t.ch).join('')}" out="${out}" digitCount=${digitCount} minScore=${minCharScore.toFixed(2)}]`);
  }
  if (digitCount === 0) return null;
  out = reconstructDroppedDecimal(out);
  if (!/^\d+(?:\.\d{1,2})?$/.test(out)) return null;
  const val = parseFloat(out);
  if (!Number.isFinite(val)) return null;

  return {
    value: val,
    confidence: Math.round(minCharScore * 100),
    raw: out,
  };
}

export interface SuitTemplate {
  suit: 's' | 'h' | 'd' | 'c';
  bitmap: Uint8Array;
  aspectRatio: number;
}

let cachedSuitTemplates: SuitTemplate[] | null = null;

function getSuitTemplates(): SuitTemplate[] {
  if (cachedSuitTemplates) return cachedSuitTemplates;
  const glyphs: Array<{ suit: 's' | 'h' | 'd' | 'c'; text: string }> = [
    { suit: 's', text: '♠' },
    { suit: 'h', text: '♥' },
    { suit: 'd', text: '♦' },
    { suit: 'c', text: '♣' },
  ];
  const res: SuitTemplate[] = [];
  for (const g of glyphs) {
    for (const font of ['Arial, sans-serif', 'Verdana, sans-serif']) {
      for (const angle of [0, -7, 7]) {
        const tpl = renderGlyphTemplate(g.text, font, 'normal', angle);
        if (tpl) res.push({ suit: g.suit, bitmap: tpl.bitmap, aspectRatio: tpl.aspectRatio });
      }
    }
  }
  cachedSuitTemplates = res;
  return res;
}

export function matchSuitFast(
  mask: Uint8Array,
  maskWidth: number,
  box: { x0: number; y0: number; x1: number; y1: number },
  colorFamily: 'red' | 'black',
): { suit: 's' | 'h' | 'd' | 'c'; score: number } | null {
  const templates = getSuitTemplates().filter((t) =>
    colorFamily === 'red' ? t.suit === 'h' || t.suit === 'd' : t.suit === 's' || t.suit === 'c',
  );
  if (templates.length === 0) return null;
  const sample = resampleMask(mask, maskWidth, box);
  let bestSuit: 's' | 'h' | 'd' | 'c' | null = null;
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
    const arPenalty = Math.min(0.20, Math.abs(sample.aspectRatio - tpl.aspectRatio) * 0.16);
    const score = iou * 0.65 + acc * 0.35 - arPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestSuit = tpl.suit;
    }
  }

  return bestSuit ? { suit: bestSuit, score: Number(bestScore.toFixed(3)) } : null;
}
