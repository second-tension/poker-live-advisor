# AGENTS.md — Poker Live Advisor

Repository-specific knowledge for the vision/advice pipeline. Keep concise and current.

## Build / test
- `npm install` then `npm test` (vitest, 13 tests), `npx tsc -b`, `npm run build` (vite).
- Dev server: `npm run dev` on port 12000. Live loop polls every 45 ms (`App.tsx`).

## Vision pipeline (data flow)
`App.tsx` capture loop → `screenReader.scanFrame` (per-ROI diff + caches) →
`localReader` (`readCardRoiWithDebug`, `readPokerStarsActionBar`, `readNumericRoi`) →
`fastTemplateMatcher` (zero-OCR glyph match <1 ms). Tesseract is a lazy fallback only.

## Card read reliability (why "wrong on first read" happened and how it's fixed)
- Live mode committed the first low-confidence `fastMatch` immediately but needed
  >=58% to replace it → a wrong first read stuck.
- Fixes:
  - `fastTemplateMatcher.matchRankFast` dampens score when runner-up margin < 0.05
    (confusable glyphs: 6/Q/8, T/J, clipped-10).
  - `screenReader.commitCardWithConsensus`: high-confidence first read commits
    instantly; otherwise require 2 consecutive agreeing frames (~1 extra poll).
    Per-slot buffers `heroPending` / `boardPending`, reset in `resetCache`.

## Red action bar (bet/raise) reliability
- `betAction` must NOT rely on "Bet" vs "Raise to" word OCR (2-line buttons, small text).
- `readPokerStarsActionBar` reconciles from button layout:
  Call-with-amount OR (no free Check + Fold) => RAISE; free Check => BET.
- Red shortcut pills (Min / 3BB / 1/2 / Pot / Max) share the button red and must be
  filtered out. Primary discriminator is BOTTOM-ALIGNMENT: the 3 main action buttons
  share the same bottom edge at the zone floor; the sizing pills float higher. See
  `isBottomAligned` (bb.y1 within `bottomBand` of `maxBtnY1`) plus `isShortShortcutPill`.
- Validate action-bar reads on `.refshots/cropped/*` (table-window-only, faithful to a
  live capture), NOT the full composite `.refshots/*` (overlay + sparse text mask).
  Red-button shots: ev00212_1 (Fold|Check|Bet €0.02), ev00355_6 / ev00440_11
  (Fold|Call €0.41|Raise to All In).

## Numeric reads: money-safety guards (fastTemplateMatcher.matchNumericBandFast)
- Word glyphs masquerade as numbers: thin strokes in "Fold"/"All In" (l, I, i) match '1',
  so "All In" => "1110" and "Fold" => "1.11". This is a money-losing hallucination
  (phantom raise amount). Guard: track `genuine` digits (wide glyph, aspectRatio > 0.45,
  score >= 0.62; structural '1' is never genuine). Reject a run with no genuine digit, or
  with 3+ digits where genuine digits are not the majority.
- Dropped decimal at low res: "€0.41" loses the leading "0." => bare "41" (read 100x too
  large). `reconstructDroppedDecimal` can't fix 2-digit integers (they can be real whole
  euros). The table-scale clamp `recoverDroppedDecimal(amount, bigBlind)` divides back a
  clean integer worth > ~150bb by 100. Applied in `screenReader` to callAmount/betAmount/
  toCall (bigBlind is available there, not inside the raw reader).

## Cascade failure: one bad number poisons everything (pot/stack sanity, screenReader)
- Symptom seen in the advisor panel: Pot €88.00 (real €0.03), Seat RAISE €88, Call/Raise
  €88, sizing 80.1/40, Hero stack €91.88 (real €0.84). A SINGLE gross misread ("€0.03"
  glyph-read as "88") propagates because call/raise sizing is derived from the pot, AND it
  makes the engine fold almost everything (huge toCall => pot-odds blow up => every
  `toCall <= bb*N` preflop gate fails). "Wrong amounts" and "too many folds" are the SAME
  bug. ALWAYS suspect a cascade before touching the strategy ranges.
- The ONLY trustworthy scale is the user-configured big blind (stacks/bets can be poisoned
  by the same artifact, so never anchor sanity checks to them). Sanity passes in
  `scanFrame`:
  - Stack: reject a read > `bigBlind*1500` (keep previous cached value).
  - Pot: if > `bigBlind*250*6`, fall back to `potFallback` (blinds + summed observed
    bets), NOT a /100 guess — the pot's true value is the chips actually wagered.
- Regression test: "Speculative preflop must not over-fold premium pairs (JJ scenario)"
  proves JJ facing a raise at €0.01/€0.02 with SANE amounts => CALL/RAISE, never FOLD.
- Root-cause glyph fix (why €0.03 -> 88) needs the REAL pixels of the offending frame;
  the sanity passes above are the safety net that stops the misread from costing money.

## Target table skin (observed real screenshots)
- PokerStars .it skins (e.g. "Ebella VI", "Benda VI"), 6-max, blinds €0.01/€0.02.
- 2-color deck (red hearts/diamonds, black spades/clubs). NOT 4-color.
- Buttons are crimson with white text, often 2-line (word on top, €amount below):
  `Fold`, `Check`, `Call €X`, `Bet €X`, `Raise to €X`, `All In`.
- Hero hole cards overlap and tilt (front card ~-6..-9°, back card ~+7..+10°).
- For ~99.9% rank accuracy, extract real glyph templates with
  `local-agent/extract_templates.py <screenshot> --hero .. --board ..`.
