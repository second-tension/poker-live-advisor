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
  filtered by height/position (`isShortShortcutPill`).

## Target table skin (observed real screenshots)
- PokerStars .it skins (e.g. "Ebella VI", "Benda VI"), 6-max, blinds €0.01/€0.02.
- 2-color deck (red hearts/diamonds, black spades/clubs). NOT 4-color.
- Buttons are crimson with white text, often 2-line (word on top, €amount below):
  `Fold`, `Check`, `Call €X`, `Bet €X`, `Raise to €X`, `All In`.
- Hero hole cards overlap and tilt (front card ~-6..-9°, back card ~+7..+10°).
- For ~99.9% rank accuracy, extract real glyph templates with
  `local-agent/extract_templates.py <screenshot> --hero .. --board ..`.
