"""
Extracts clean rank/suit template crops directly from a PokerStars replay/table screenshot
so `vision_agent.py` matches the exact pixel font of your client instead of synthetic fonts.

Usage:
  python extract_templates.py path/to/screenshot.png --hero A s Q h --board K d 7 c 2 s
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import List

import cv2
import numpy as np

from vision_agent import crop_abs_norm, detect_felt_bounds, has_card_face

DEFAULT_ROIS = {
    "hero_1": (0.433, 0.678, 0.044, 0.105),
    "hero_2": (0.478, 0.675, 0.056, 0.105),
    "board_1": (0.312, 0.376, 0.068, 0.125),
    "board_2": (0.386, 0.376, 0.068, 0.125),
    "board_3": (0.460, 0.376, 0.068, 0.125),
    "board_4": (0.534, 0.376, 0.068, 0.125),
    "board_5": (0.608, 0.376, 0.068, 0.125),
}


def extract_rank_crop(card_bgr: np.ndarray, is_hero_left: bool = False) -> np.ndarray | None:
    if not has_card_face(card_bgr):
        return None
    ch, cw = card_bgr.shape[:2]
    corner_w = cw if is_hero_left else max(12, int(cw * 0.58))
    corner_h = max(14, int(ch * 0.68))
    corner = card_bgr[:corner_h, :corner_w]
    upscaled = cv2.resize(corner, (corner_w * 3, corner_h * 3), interpolation=cv2.INTER_CUBIC)
    gray = cv2.cvtColor(upscaled, cv2.COLOR_BGR2GRAY)
    _, mask = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    uh, uw = mask.shape
    mask[0:2, :] = 0
    mask[:, 0:2] = 0

    row_counts = (mask > 0).sum(axis=1)
    bands = []
    in_band = False
    y0 = 0
    for y in range(uh):
        if not in_band and row_counts[y] >= max(2, int(uw * 0.03)):
            in_band = True
            y0 = y
        elif in_band and (row_counts[y] < max(2, int(uw * 0.03)) or y == uh - 1):
            y1 = y if row_counts[y] >= max(2, int(uw * 0.03)) else y - 1
            in_band = False
            if y1 - y0 + 1 >= max(7, int(uh * 0.14)):
                bands.append((y0, y1))
    if not bands:
        return None
    ry0, ry1 = bands[0]
    band = mask[ry0 : ry1 + 1, :]
    ys, xs = np.where(band > 0)
    if len(xs) == 0:
        return None
    crop = band[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    return cv2.resize(crop, (24, 34), interpolation=cv2.INTER_AREA)


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract real card rank templates from a screenshot")
    parser.add_argument("image", help="Path to table screenshot PNG/JPG")
    parser.add_argument("--hero", nargs="*", default=[], help="Hero cards as rank suit pairs, e.g. A s Q h")
    parser.add_argument("--board", nargs="*", default=[], help="Board cards as rank suit pairs, e.g. K d 7 c 2 s")
    args = parser.parse_args()

    bgr = cv2.imread(args.image)
    if bgr is None:
        raise SystemExit(f"Could not read image: {args.image}")

    fx, fy, fw, fh, _ = detect_felt_bounds(bgr)
    out_dir = Path(__file__).resolve().parent / "templates" / "ranks"
    out_dir.mkdir(parents=True, exist_ok=True)

    def save_pairs(pairs: List[str], prefix: str, max_count: int) -> None:
        for i in range(min(max_count, len(pairs) // 2)):
            rank = pairs[i * 2].upper()
            if rank == "10":
                rank = "T"
            roi_key = f"{prefix}_{i + 1}"
            rx, ry, rw, rh = DEFAULT_ROIS[roi_key]
            crop = crop_abs_norm(bgr, fx + rx * fw, fy + ry * fh, rw * fw, rh * fh)
            glyph = extract_rank_crop(crop, is_hero_left=(roi_key == "hero_1"))
            if glyph is not None:
                dest = out_dir / f"{rank}_{roi_key}.png"
                cv2.imwrite(str(dest), glyph)
                print(f"Saved {dest}")

    save_pairs(args.hero, "hero", 2)
    save_pairs(args.board, "board", 5)


if __name__ == "__main__":
    main()
