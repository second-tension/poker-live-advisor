"""
Poker Live Advisor — Local Vision Agent (Windows 11 / 2-color PokerStars)

Captures a chosen screen/window losslessly via `mss` + OpenCV (NO WebRTC compression, NO Tesseract),
auto-detects the PokerStars green/blue/red felt oval AND dynamically locates Hero cards, Board cards,
Dealer button, Pot, Seat Bets, and Action Bar — matching the exact geometry of `autoLayoutDetector.ts`.

Streams clean `TableSnapshot` JSON messages over WebSocket (`ws://127.0.0.1:8765`).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import mss
import numpy as np
import websockets

try:
    import pygetwindow as gw
except Exception:  # pragma: no cover
    gw = None

try:
    from rapidocr_onnxruntime import RapidOCR
except Exception:  # pragma: no cover
    RapidOCR = None


RANKS = ["A", "K", "Q", "J", "T", "9", "8", "7", "6", "5", "4", "3", "2"]
SUITS = ["s", "h", "d", "c"]
POSITIONS_6MAX = ["BTN", "SB", "BB", "UTG", "MP", "CO"]


class TemplateBank:
    """Loads real PNG templates if extracted from the client, otherwise generates crisp fallback glyph templates."""

    def __init__(self, templates_dir: Path) -> None:
        self.rank_templates: List[Tuple[str, np.ndarray]] = []
        self.suit_templates: List[Tuple[str, np.ndarray]] = []
        self.templates_dir = templates_dir
        self._load()

    def _load(self) -> None:
        ranks_dir = self.templates_dir / "ranks"
        suits_dir = self.templates_dir / "suits"

        loaded_ranks = 0
        if ranks_dir.exists():
            for p in sorted(ranks_dir.glob("*.png")):
                rank = p.stem.split("_")[0].upper()
                if rank == "10":
                    rank = "T"
                if rank in RANKS:
                    img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
                    if img is not None:
                        img = cv2.resize(img, (24, 34), interpolation=cv2.INTER_AREA)
                        _, bw = cv2.threshold(img, 128, 255, cv2.THRESH_BINARY)
                        self.rank_templates.append((rank, bw))
                        loaded_ranks += 1

        if loaded_ranks == 0:
            self._build_synthetic_rank_templates()

        loaded_suits = 0
        if suits_dir.exists():
            for p in sorted(suits_dir.glob("*.png")):
                suit = p.stem.split("_")[0].lower()
                if suit in SUITS:
                    img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
                    if img is not None:
                        img = cv2.resize(img, (24, 24), interpolation=cv2.INTER_AREA)
                        _, bw = cv2.threshold(img, 128, 255, cv2.THRESH_BINARY)
                        self.suit_templates.append((suit, bw))
                        loaded_suits += 1

    def _build_synthetic_rank_templates(self) -> None:
        for rank in RANKS:
            label = "10" if rank == "T" else rank
            for font in (cv2.FONT_HERSHEY_SIMPLEX, cv2.FONT_HERSHEY_DUPLEX):
                for angle in (0, -7, 7):
                    canvas = np.full((64, 64), 255, dtype=np.uint8)
                    scale = 1.25 if label != "10" else 1.05
                    thickness = 3
                    (tw, th), _ = cv2.getTextSize(label, font, scale, thickness)
                    org = ((64 - tw) // 2, (64 + th) // 2)
                    cv2.putText(canvas, label, org, font, scale, (0,), thickness, cv2.LINE_AA)
                    if angle != 0:
                        M = cv2.getRotationMatrix2D((32, 32), angle, 1.0)
                        canvas = cv2.warpAffine(canvas, M, (64, 64), borderValue=255)
                    ys, xs = np.where(canvas < 150)
                    if len(xs) == 0 or len(ys) == 0:
                        continue
                    crop = canvas[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
                    resized = cv2.resize(crop, (24, 34), interpolation=cv2.INTER_AREA)
                    _, bw = cv2.threshold(resized, 150, 255, cv2.THRESH_BINARY_INV)
                    self.rank_templates.append((rank, bw))

    def match_rank(self, mask: np.ndarray) -> Tuple[Optional[str], float]:
        if mask.size == 0 or not self.rank_templates:
            return None, 0.0
        resized = cv2.resize(mask, (24, 34), interpolation=cv2.INTER_AREA)
        _, sample = cv2.threshold(resized, 127, 255, cv2.THRESH_BINARY)

        best_rank: Optional[str] = None
        best_score = 0.0
        sample_f = (sample > 0).astype(np.float32)

        for rank, tpl in self.rank_templates:
            tpl_f = (tpl > 0).astype(np.float32)
            inter = float(np.sum((sample_f > 0) & (tpl_f > 0)))
            union = float(np.sum((sample_f > 0) | (tpl_f > 0)))
            iou = inter / union if union > 0 else 0.0
            acc = float(np.mean(sample_f == tpl_f))
            score = 0.68 * iou + 0.32 * acc
            if score > best_score:
                best_score = score
                best_rank = rank
        return best_rank, best_score


def detect_felt_bounds(bgr: np.ndarray) -> Tuple[float, float, float, float, float]:
    """
    Matches `detectTableBounds` in src/vision/autoLayoutDetector.ts:
    Finds the single largest contiguous green/blue/red felt oval in normalized 0..1 coords.
    Returns (feltX, feltY, feltW, feltH, confidence).
    """
    small = cv2.resize(bgr, (160, 90), interpolation=cv2.INTER_AREA)
    b = small[:, :, 0].astype(np.int16)
    g = small[:, :, 1].astype(np.int16)
    r = small[:, :, 2].astype(np.int16)

    is_green = (g > r + 10) & (g > b + 6) & (g >= 38) & (g <= 210) & (r < 110)
    is_blue = (b > r + 14) & (b >= 45) & (g < 175)
    is_red = (r > g + 16) & (r > b + 14) & (r >= 48) & (r <= 195)
    mask = (is_green | is_blue | is_red).astype(np.uint8) * 255

    kernel = np.ones((3, 3), np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)

    num_labels, _, stats, _ = cv2.connectedComponentsWithStats(mask)
    if num_labels <= 1:
        return 0.08, 0.14, 0.84, 0.72, 0.2

    best_idx = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    area = int(stats[best_idx, cv2.CC_STAT_AREA])
    if area < 160 * 90 * 0.04:
        return 0.08, 0.14, 0.84, 0.72, 0.2

    fx = float(stats[best_idx, cv2.CC_STAT_LEFT]) / 160.0
    fy = float(stats[best_idx, cv2.CC_STAT_TOP]) / 90.0
    fw = float(stats[best_idx, cv2.CC_STAT_WIDTH]) / 160.0
    fh = float(stats[best_idx, cv2.CC_STAT_HEIGHT]) / 90.0
    if fw < 0.25 or fh < 0.20:
        return 0.08, 0.14, 0.84, 0.72, 0.2

    return fx, fy, fw, fh, min(0.99, 0.72 + area / (160.0 * 90.0))


def crop_abs_norm(bgr: np.ndarray, x: float, y: float, w: float, h: float) -> np.ndarray:
    ih, iw = bgr.shape[:2]
    x0 = max(0, int(x * iw))
    y0 = max(0, int(y * ih))
    x1 = min(iw, int((x + w) * iw))
    y1 = min(ih, int((y + h) * ih))
    if x1 <= x0 + 2 or y1 <= y0 + 2:
        return np.empty((0, 0, 3), dtype=np.uint8)
    return bgr[y0:y1, x0:x1]


def find_card_rects_in_zone(
    bgr: np.ndarray, zx: float, zy: float, zw: float, zh: float
) -> List[Tuple[float, float, float, float, int]]:
    zone = crop_abs_norm(bgr, zx, zy, zw, zh)
    if zone.size == 0:
        return []
    dw, dh = 240, 140
    small = cv2.resize(zone, (dw, dh), interpolation=cv2.INTER_AREA)
    b = small[:, :, 0].astype(np.int16)
    g = small[:, :, 1].astype(np.int16)
    r = small[:, :, 2].astype(np.int16)
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    mask = ((lum > 180) & (sat < 45)).astype(np.uint8) * 255

    num_labels, _, stats, _ = cv2.connectedComponentsWithStats(mask)
    rects: List[Tuple[float, float, float, float, int]] = []
    for lbl in range(1, num_labels):
        rx = int(stats[lbl, cv2.CC_STAT_LEFT])
        ry = int(stats[lbl, cv2.CC_STAT_TOP])
        rw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        rh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        fill = area / max(1, rw * rh)
        if area >= 40 and rw >= 5 and rh >= 18 and rh <= dh * 0.92 and rw <= dw * 0.55 and fill >= 0.42:
            rects.append((
                zx + (rx / dw) * zw,
                zy + (ry / dh) * zh,
                (rw / dw) * zw,
                (rh / dh) * zh,
                area,
            ))
    rects.sort(key=lambda item: item[0])
    return rects


def detect_hero_card_boxes(
    bgr: np.ndarray, felt: Tuple[float, float, float, float]
) -> List[Tuple[float, float, float, float, bool]]:
    fx, fy, fw, fh = felt
    zx = fx + fw * 0.24
    zy = fy + fh * 0.62
    zw = fw * 0.34
    zh = min(1.0 - zy, fh * 0.42)
    rects = [
        rc for rc in find_card_rects_in_zone(bgr, zx, zy, zw, zh)
        if rc[3] >= fh * 0.07 and fw * 0.008 <= rc[2] <= fw * 0.35
    ]
    if not rects:
        return []

    ih, iw = bgr.shape[:2]
    px_aspect = iw / max(1, ih)
    largest = max(rects, key=lambda r: r[4])
    cluster = [
        rc for rc in rects
        if (rc[1] + rc[3]) >= largest[1] - largest[3] * 0.35
        and rc[1] <= (largest[1] + largest[3]) + largest[3] * 0.35
        and rc[0] >= largest[0] - (largest[3] * 1.4) / px_aspect
        and (rc[0] + rc[2]) <= (largest[0] + largest[2]) + (largest[3] * 1.4) / px_aspect
    ]
    ux0 = min(c[0] for c in cluster)
    uy0 = min(c[1] for c in cluster)
    ux1 = max(c[0] + c[2] for c in cluster)
    uy1 = max(c[1] + c[3] for c in cluster)
    uw = ux1 - ux0
    uh = uy1 - uy0
    uw_px = uw * px_aspect

    if uw_px >= uh * 0.78:
        right_card = next(
            (c for c in cluster if ux0 + uw * 0.14 <= c[0] <= ux0 + uw * 0.48 and c[3] >= uh * 0.65 and c[4] >= largest[4] * 0.30),
            None,
        )
        if right_card is not None:
            c2_x = right_card[0]
            h1_box = (max(0.0, ux0 - 0.004), max(0.0, uy0 - 0.008), max(0.016, c2_x - ux0 + 0.002), uh + 0.012, True)
            h2_box = (c2_x, max(0.0, right_card[1] - 0.004), max(0.028, right_card[2] + 0.004), right_card[3] + 0.008, False)
            return [h1_box, h2_box]
        split_x = ux0 + uw * max(0.24, min(0.38, (uh * 0.30) / max(0.001, uw_px)))
        h1_box = (max(0.0, ux0 - 0.004), max(0.0, uy0 - 0.008), max(0.016, split_x - ux0 + 0.004), uh + 0.012, True)
        h2_box = (split_x, max(0.0, uy0 - 0.004), max(0.028, ux1 - split_x + 0.004), uh + 0.008, False)
        return [h1_box, h2_box]

    if uw_px >= uh * 0.45 and uh >= fh * 0.12:
        left_strip_w = (uh * 0.34) / px_aspect
        c1_x = max(0.0, ux0 - left_strip_w)
        h1_box = (c1_x, max(0.0, uy0 - 0.010), max(0.018, ux0 - c1_x + 0.002), uh + 0.012, True)
        h2_box = (max(0.0, ux0 - 0.004), max(0.0, uy0 - 0.006), max(0.036, uw + 0.008), uh + 0.008, False)
        return [h1_box, h2_box]

    return []


def detect_board_card_boxes(
    bgr: np.ndarray, felt: Tuple[float, float, float, float]
) -> List[Tuple[float, float, float, float]]:
    fx, fy, fw, fh = felt
    zx = fx + fw * 0.18
    zy = fy + fh * 0.30
    zw = fw * 0.64
    zh = fh * 0.36
    rects = [
        rc for rc in find_card_rects_in_zone(bgr, zx, zy, zw, zh)
        if fw * 0.035 <= rc[2] <= fw * 0.55 and rc[3] >= fh * 0.09
    ]
    ih, iw = bgr.shape[:2]
    px_aspect = iw / max(1, ih)
    expanded: List[Tuple[float, float, float, float]] = []
    for x, y, w, h, _ in rects:
        w_px = w * px_aspect
        approx_w = (h * 0.70) / px_aspect
        est = round(w / max(0.02, approx_w))
        if 2 <= est <= 5 and w_px > h * 1.15:
            slice_w = w / est
            for k in range(est):
                expanded.append((x + slice_w * k, y, slice_w, h))
        else:
            expanded.append((x, y, w, h))
    expanded.sort(key=lambda r: r[0])
    return expanded[:5]


def has_card_face(card_bgr: np.ndarray) -> bool:
    if card_bgr.size == 0:
        return False
    b = card_bgr[:, :, 0].astype(np.int16)
    g = card_bgr[:, :, 1].astype(np.int16)
    r = card_bgr[:, :, 2].astype(np.int16)
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    white_px = np.count_nonzero((lum > 180) & (sat < 46))
    return white_px / max(1, card_bgr.shape[0] * card_bgr.shape[1]) > 0.22


def classify_2color_suit(corner_bgr: np.ndarray, pip_mask: Optional[np.ndarray]) -> str:
    """2-color PokerStars deck: Red = Heart/Diamond, Black = Spade/Club."""
    b, g, r = cv2.split(corner_bgr)
    non_white = ~((r > 205) & (g > 205) & (b > 205))
    red_px = np.count_nonzero(non_white & (r.astype(int) - g.astype(int) > 22) & (r.astype(int) - b.astype(int) > 22) & (r >= 90))
    dark_px = np.count_nonzero(non_white & (r < 95) & (g < 95) & (b < 95))
    is_red = red_px >= 6 and red_px >= dark_px * 0.20

    if pip_mask is None or pip_mask.size == 0:
        return "h" if is_red else "s"

    ys, xs = np.where(pip_mask > 0)
    if len(xs) < 6 or len(ys) < 6:
        return "h" if is_red else "s"
    sub = (pip_mask[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1] > 0).astype(np.uint8)
    ph, pw = sub.shape
    row_widths = sub.sum(axis=1) / max(1.0, float(pw))

    if is_red:
        # Heart: wide top lobes with center cleft; Diamond: widest in exact center, narrow top tip
        top_w = float(np.mean(row_widths[: max(1, ph // 4)]))
        mid_w = float(np.mean(row_widths[max(0, ph // 2 - 1) : min(ph, ph // 2 + 2)]))
        cleft_cols = sub[: max(2, ph // 4), max(0, pw // 2 - 1) : min(pw, pw // 2 + 2)]
        has_cleft = float(np.mean(cleft_cols)) < 0.45 and top_w >= 0.45
        return "h" if (has_cleft or top_w > mid_w * 0.72) else "d"
    else:
        # Club: pinched waist in upper-mid + blunt top lobe; Spade: pointed tip + smooth teardrop
        top_w = float(np.mean(row_widths[: max(1, ph // 5)]))
        upper_mid = float(np.min(row_widths[max(1, ph // 4) : max(2, (ph * 2) // 3)]))
        low_belly = float(np.max(row_widths[max(1, ph // 2) : max(2, (ph * 4) // 5)]))
        has_waist = upper_mid <= low_belly * 0.65 and top_w >= 0.30
        return "c" if has_waist else "s"


def read_card_bgr(
    card_bgr: np.ndarray,
    bank: TemplateBank,
    ocr_engine: Any,
    is_hero_left: bool = False,
) -> Optional[Dict[str, str]]:
    if not has_card_face(card_bgr):
        return None

    ch, cw = card_bgr.shape[:2]
    corner_w = cw if is_hero_left else max(12, int(cw * 0.58))
    corner_h = max(14, int(ch * 0.68))
    corner = card_bgr[:corner_h, :corner_w]
    upscaled = cv2.resize(corner, (corner_w * 3, corner_h * 3), interpolation=cv2.INTER_CUBIC)
    gray = cv2.cvtColor(upscaled, cv2.COLOR_BGR2GRAY)
    _, mask = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)

    # Clear thin outer border artifacts touching top/left edge
    uh, uw = mask.shape
    mask[0:2, :] = 0
    mask[:, 0:2] = 0

    # Find vertical bands (top = rank, bottom = suit pip)
    row_counts = (mask > 0).sum(axis=1)
    bands: List[Tuple[int, int]] = []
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
    rank_band = mask[ry0 : ry1 + 1, :]
    ys, xs = np.where(rank_band > 0)
    if len(xs) == 0:
        return None
    rank_crop = rank_band[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]

    rank, score = bank.match_rank(rank_crop)
    if (rank is None or score < 0.62) and ocr_engine is not None:
        padded = cv2.copyMakeBorder(255 - rank_crop, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=255)
        res, _ = ocr_engine(padded)
        if res:
            txt = "".join(item[1] for item in res).upper().strip()
            if "10" in txt or "1O" in txt or txt in ("0", "O"):
                rank = "T"
            else:
                for ch_tok in txt:
                    if ch_tok in RANKS:
                        rank = ch_tok
                        break

    if rank is None:
        return None

    pip_mask: Optional[np.ndarray] = None
    if len(bands) >= 2:
        py0, py1 = bands[1]
        pip_mask = mask[py0 : py1 + 1, :]
    elif ry1 + 4 < uh:
        pip_mask = mask[ry1 + 2 :, :]

    suit = classify_2color_suit(upscaled, pip_mask)
    return {"rank": rank, "suit": suit}


def parse_eur(text: str) -> Optional[float]:
    m = re.search(r"(\d+(?:[.,]\d{1,2})?)", text.replace(" ", ""))
    if not m:
        return None
    try:
        return round(float(m.group(1).replace(",", ".")), 2)
    except ValueError:
        return None


def detect_dealer_seat(bgr: np.ndarray, felt: Tuple[float, float, float, float]) -> int:
    fx, fy, fw, fh = felt
    small = cv2.resize(bgr, (180, 100), interpolation=cv2.INTER_AREA)
    zones = [
        (0, fx + fw * 0.56, fy + fh * 0.70, fw * 0.14, fh * 0.22),
        (1, fx + fw * 0.14, fy + fh * 0.58, fw * 0.15, fh * 0.20),
        (2, fx + fw * 0.14, fy + fh * 0.24, fw * 0.15, fh * 0.20),
        (3, fx + fw * 0.28, max(0.0, fy - fh * 0.08), fw * 0.20, fh * 0.24),
        (4, fx + fw * 0.72, max(0.0, fy - fh * 0.04), fw * 0.20, fh * 0.26),
        (5, fx + fw * 0.68, fy + fh * 0.52, fw * 0.16, fh * 0.22),
    ]
    best_seat = 0
    best_score = 0.0
    for seat, zx, zy, zw, zh in zones:
        x0 = max(0, int(zx * 180))
        y0 = max(0, int(zy * 100))
        x1 = min(180, int((zx + zw) * 180))
        y1 = min(100, int((zy + zh) * 100))
        patch = small[y0:y1, x0:x1]
        if patch.size == 0:
            continue
        b, g, r = cv2.split(patch)
        crimson = np.count_nonzero((r >= 135) & (r.astype(int) - g.astype(int) > 55) & (r.astype(int) - b.astype(int) > 55) & (g < 105))
        white = np.count_nonzero((r > 205) & (g > 205) & (b > 205))
        if 2 <= crimson <= 18 and 2 <= white <= 24:
            score = crimson * 3.0 + white
            if score > best_score:
                best_score = score
                best_seat = seat
    return best_seat


def read_action_bar(bgr: np.ndarray, felt: Tuple[float, float, float, float], ocr_engine: Any) -> Dict[str, Any]:
    fx, fy, fw, fh = felt
    zone = crop_abs_norm(bgr, max(0.0, fx - fw * 0.06), min(0.95, fy + fh * 0.88), min(1.0, fw * 1.12), min(0.30, fh * 0.34))
    if zone.size == 0:
        return {"hasTurn": False, "isBlack": True, "canFold": False, "canCheck": False, "callAmount": None, "betAction": None, "betAmount": None, "labels": []}

    b, g, r = cv2.split(zone)
    red_px = np.count_nonzero((r >= 115) & (r.astype(int) - g.astype(int) > 35) & (r.astype(int) - b.astype(int) > 35))
    mean_lum = float(np.mean(cv2.cvtColor(zone, cv2.COLOR_BGR2GRAY)))
    if red_px < 40:
        return {"hasTurn": False, "isBlack": mean_lum < 48, "canFold": False, "canCheck": False, "callAmount": None, "betAction": None, "betAmount": None, "labels": []}

    state: Dict[str, Any] = {
        "hasTurn": True,
        "isBlack": False,
        "canFold": False,
        "canCheck": False,
        "callAmount": None,
        "betAction": None,
        "betAmount": None,
        "labels": [],
    }
    if ocr_engine is not None:
        res, _ = ocr_engine(zone)
        if res:
            for item in res:
                txt = str(item[1]).strip()
                low = txt.lower()
                amt = parse_eur(txt)
                state["labels"].append(txt)
                if "fold" in low:
                    state["canFold"] = True
                elif "check" in low and amt is None:
                    state["canCheck"] = True
                elif "call" in low or ("check" in low and amt is not None):
                    if amt is not None:
                        state["callAmount"] = amt
                elif "all" in low:
                    state["betAction"] = "allin"
                    if amt is not None:
                        state["betAmount"] = amt
                elif "raise" in low:
                    state["betAction"] = "raise"
                    if amt is not None:
                        state["betAmount"] = amt
                elif "bet" in low:
                    state["betAction"] = "bet"
                    if amt is not None:
                        state["betAmount"] = amt
    return state


class LocalVisionPipeline:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.bank = TemplateBank(Path(__file__).resolve().parent / "templates")
        self.ocr = RapidOCR() if RapidOCR is not None else None
        self.hand_number = 1
        self.last_hero_sig = ""
        self.last_dealer = 0
        self.last_snapshot_sig = ""
        self.cached_pot: float = round(args.sb + args.bb, 2)
        self.cached_stacks: List[float] = [round(args.bb * 100, 2)] * 6
        self.cached_bets: List[float] = [0.0] * 6
        self.last_felt: Tuple[float, float, float, float, float] = (0.08, 0.14, 0.84, 0.72, 0.2)
        self.last_heartbeat_at = 0.0
        self.cached_action_bar: Dict[str, Any] = {"hasTurn": False, "isBlack": True, "canFold": False, "canCheck": False, "callAmount": None, "betAction": None, "betAmount": None, "labels": []}
        self.last_ocr_at: Dict[str, float] = {}
        self.prev_zone_hashes: Dict[str, int] = {}
        self.selected_monitor_cache: Optional[Dict[str, int]] = None
        self.last_monitor_scan_at: float = 0.0
        self.last_payload: Optional[Dict[str, Any]] = None
        self.cached_hero_boxes: Dict[Tuple[int, int, int, int], Dict[str, str]] = {}
        self.cached_board_boxes: Dict[Tuple[int, int, int, int], Dict[str, str]] = {}
        self.prev_frame_tiny: Optional[np.ndarray] = None

    def _select_capture_region(self, sct: mss.mss) -> Dict[str, int]:
        if self.args.window_title and gw is not None:
            wins = [w for w in gw.getWindowsWithTitle(self.args.window_title) if w.width > 200 and w.height > 200]
            if wins:
                win = wins[0]
                return {"left": int(win.left), "top": int(win.top), "width": int(win.width), "height": int(win.height)}
        if self.args.monitor == 0:
            now_m = time.time()
            # Re-scan all monitors at most once every 6 seconds (not on every 65ms frame!)
            if self.selected_monitor_cache is not None and (now_m - self.last_monitor_scan_at) < 6.0:
                return self.selected_monitor_cache
            # Auto-scan all monitors to find the one with the poker felt!
            best_mon = dict(sct.monitors[1])
            best_conf = 0.0
            for m in sct.monitors[1:]:
                raw = np.asarray(sct.grab(m))
                _, _, _, _, c = detect_felt_bounds(raw[:, :, :3])
                if c > best_conf:
                    best_conf = c
                    best_mon = dict(m)
            self.selected_monitor_cache = best_mon
            self.last_monitor_scan_at = now_m
            return best_mon
        mon_idx = min(self.args.monitor, len(sct.monitors) - 1)
        return dict(sct.monitors[mon_idx])

    def _zone_changed(self, key: str, crop: np.ndarray, min_interval: float = 0.35) -> bool:
        if crop.size == 0:
            return False
        now_z = time.time()
        last_t = self.last_ocr_at.get(key, 0.0)
        if now_z - last_t < min_interval:
            return False
        tiny = cv2.resize(crop, (24, 10), interpolation=cv2.INTER_AREA)
        sig = int(np.mean(tiny) * 100) + int(np.std(tiny) * 100) * 10000
        prev = self.prev_zone_hashes.get(key)
        if prev is not None and abs(sig - prev) < 350:
            return False
        self.prev_zone_hashes[key] = sig
        self.last_ocr_at[key] = now_z
        return True

    def _read_amount(self, crop: np.ndarray, key: str = "") -> Optional[float]:
        if crop.size == 0 or self.ocr is None:
            return None
        # Skip expensive RapidOCR when there are almost no bright/white text pixels in the crop!
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        if int(np.count_nonzero(gray > 155)) < 8:
            return None
        if key and not self._zone_changed(key, crop, 0.4):
            return None
        res, _ = self.ocr(crop)
        if not res:
            return None
        for item in res:
            val = parse_eur(str(item[1]))
            if val is not None:
                return val
        return None

    def process_frame(self, bgr: np.ndarray) -> Optional[Dict[str, Any]]:
        t0 = time.perf_counter()
        tiny = cv2.resize(bgr, (160, 90), interpolation=cv2.INTER_AREA)
        now_f = time.time()
        if self.prev_frame_tiny is not None and (now_f - self.last_heartbeat_at) < 1.5:
            diff_val = float(np.mean(cv2.absdiff(tiny, self.prev_frame_tiny)))
            if diff_val < 0.8:
                return None
        self.prev_frame_tiny = tiny

        fx, fy, fw, fh, conf = detect_felt_bounds(bgr)
        if conf >= 0.7:
            self.last_felt = (fx, fy, fw, fh, conf)
        else:
            fx, fy, fw, fh, _ = self.last_felt
        felt = (fx, fy, fw, fh)

        hero_boxes = detect_hero_card_boxes(bgr, felt) if conf >= 0.7 else []
        board_boxes = detect_board_card_boxes(bgr, felt) if conf >= 0.7 else []
        if not hero_boxes and not board_boxes:
            now = time.time()
            if self.last_hero_sig != "" or now - self.last_heartbeat_at >= 1.5:
                self.last_hero_sig = ""
                self.cached_bets = [0.0] * 6
                self.last_heartbeat_at = now
                return self._build_snapshot(
                    [],
                    [],
                    self.last_dealer,
                    {"hasTurn": False, "isBlack": True, "canFold": False, "canCheck": False, "callAmount": None, "betAction": None, "betAmount": None, "labels": []},
                    t0,
                    conf,
                )
            return None

        hero_cards: List[Dict[str, str]] = []
        for hx, hy, hw, hh, is_left in hero_boxes:
            hcrop = crop_abs_norm(bgr, hx, hy, hw, hh)
            card = read_card_bgr(hcrop, self.bank, self.ocr, is_hero_left=is_left)
            if card is not None:
                hero_cards.append(card)

        hero_sig = ",".join(f"{c['rank']}{c['suit']}" for c in hero_cards)
        dealer_seat = detect_dealer_seat(bgr, felt) if conf >= 0.7 else self.last_dealer
        if len(hero_cards) == 2 and self.last_hero_sig == "":
            self.last_dealer = dealer_seat
        elif len(hero_cards) < 2:
            self.last_dealer = dealer_seat

        board_cards: List[Dict[str, str]] = []
        for bx, by, bw, bh in board_boxes:
            bcrop = crop_abs_norm(bgr, bx, by, bw, bh)
            bc = read_card_bgr(bcrop, self.bank, self.ocr, is_hero_left=False)
            if bc is not None:
                board_cards.append(bc)

        action_bar_crop = crop_abs_norm(bgr, max(0.0, fx - fw * 0.06), min(0.95, fy + fh * 0.88), min(1.0, fw * 1.12), min(0.30, fh * 0.34))
        b_ab, g_ab, r_ab = cv2.split(action_bar_crop) if action_bar_crop.size else (None, None, None)
        red_px_ab = int(np.count_nonzero((r_ab >= 115) & (r_ab.astype(int) - g_ab.astype(int) > 35) & (r_ab.astype(int) - b_ab.astype(int) > 35))) if r_ab is not None else 0
        if red_px_ab < 40:
            mean_lum_ab = float(np.mean(cv2.cvtColor(action_bar_crop, cv2.COLOR_BGR2GRAY))) if action_bar_crop.size else 0.0
            action_bar = {"hasTurn": False, "isBlack": mean_lum_ab < 48, "canFold": False, "canCheck": False, "callAmount": None, "betAction": None, "betAmount": None, "labels": []}
            self.cached_action_bar = action_bar
        elif self._zone_changed("action_bar", action_bar_crop, 0.35):
            action_bar = read_action_bar(bgr, felt, self.ocr)
            self.cached_action_bar = action_bar
        else:
            action_bar = self.cached_action_bar

        hero_cards_changed = hero_sig != self.last_hero_sig
        if self.ocr is not None and not hero_cards_changed:
            # Only read pot/bets when hero cards are already settled, NEVER blocking the initial card-deal frame!
            pot_val = self._read_amount(crop_abs_norm(bgr, fx + fw * 0.36, fy + fh * 0.24, fw * 0.28, fh * 0.12), "pot")
            if pot_val is not None:
                self.cached_pot = pot_val

            bet_zones = [
                (0, fx + fw * 0.38, fy + fh * 0.66, fw * 0.24, fh * 0.18),
                (1, fx + fw * 0.12, fy + fh * 0.52, fw * 0.23, fh * 0.17),
                (2, fx + fw * 0.14, fy + fh * 0.28, fw * 0.21, fh * 0.14),
                (3, fx + fw * 0.39, fy + fh * 0.08, fw * 0.20, fh * 0.13),
                (4, fx + fw * 0.63, fy + fh * 0.28, fw * 0.20, fh * 0.14),
                (5, fx + fw * 0.62, fy + fh * 0.56, fw * 0.22, fh * 0.22),
            ]
            for s, bzx, bzy, bzw, bzh in bet_zones:
                bet_val = self._read_amount(crop_abs_norm(bgr, bzx, bzy, bzw, bzh), f"bet_{s}")
                if bet_val is not None:
                    self.cached_bets[s] = bet_val

        self.last_hero_sig = hero_sig
        snap = self._build_snapshot(hero_cards, board_cards, self.last_dealer, action_bar, t0, conf)
        sig = json.dumps({
            "h": hero_cards,
            "b": board_cards,
            "d": self.last_dealer,
            "p": self.cached_pot,
            "bets": self.cached_bets,
            "ab": action_bar,
        }, sort_keys=True)
        # Send ONLY when card/pot/bet/action state actually changed; otherwise heartbeat at most once every 3s
        now = time.time()
        if sig == self.last_snapshot_sig and now - self.last_heartbeat_at < 3.0:
            return None
        self.last_snapshot_sig = sig
        self.last_heartbeat_at = now
        return snap

    def _build_snapshot(
        self,
        hero_cards: List[Dict[str, str]],
        board_cards: List[Dict[str, str]],
        dealer_seat: int,
        action_bar: Dict[str, Any],
        t0: float,
        table_conf: float,
    ) -> Dict[str, Any]:
        seats = []
        for i in range(6):
            offset = (i - dealer_seat + 6) % 6
            seats.append({
                "seatIndex": i,
                "name": "Hero" if i == 0 else f"Seat {i + 1}",
                "stack": self.cached_stacks[i],
                "bet": self.cached_bets[i],
                "inHand": True if i > 0 else len(hero_cards) > 0,
                "isHero": i == 0,
                "isDealer": i == dealer_seat,
                "isActiveTurn": bool(i == 0 and action_bar.get("hasTurn")),
                "hasActedThisStreet": False,
                "position": POSITIONS_6MAX[offset],
            })
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)
        return {
            "type": "table_snapshot",
            "latencyMs": latency_ms,
            "tableConf": round(table_conf, 2),
            "snapshot": {
                "timestamp": int(time.time() * 1000),
                "handNumber": self.hand_number,
                "smallBlind": self.args.sb,
                "bigBlind": self.args.bb,
                "pot": self.cached_pot,
                "heroCards": hero_cards,
                "boardCards": board_cards,
                "dealerSeat": dealer_seat,
                "seats": seats,
                "actionBar": action_bar,
                "source": "screen",
            },
        }


async def serve(args: argparse.Namespace) -> None:
    clients: set[Any] = set()
    browser_publishers: set[Any] = set()
    last_browser_relay_at = 0.0
    pipeline = LocalVisionPipeline(args)

    async def ws_handler(ws: Any) -> None:
        nonlocal last_browser_relay_at
        # Disable Nagle's algorithm so small JSON snapshot packets flush immediately over Wi-Fi without 200ms+ TCP delay!
        try:
            sock = ws.transport.get_extra_info("socket") if ws.transport else None
            if sock is not None:
                import socket as _socket
                sock.setsockopt(_socket.IPPROTO_TCP, _socket.TCP_NODELAY, 1)
        except Exception:
            pass
        clients.add(ws)
        print(f"[WS] Client connected ({len(clients)} total)")
        if pipeline.last_payload is not None:
            try:
                await ws.send(json.dumps(pipeline.last_payload))
            except Exception:
                pass
        try:
            async for raw_msg in ws:
                try:
                    data = json.loads(raw_msg)
                except Exception:
                    data = None
                if isinstance(data, dict):
                    mtype = data.get("type")
                    if mtype == "browser_keepalive":
                        browser_publishers.add(ws)
                        last_browser_relay_at = time.time()
                    elif mtype == "browser_stop":
                        browser_publishers.discard(ws)
                    elif mtype == "browser_snapshot":
                        browser_publishers.add(ws)
                        last_browser_relay_at = time.time()
                        payload_fwd = {
                            "type": "table_snapshot",
                            "latencyMs": data.get("latencyMs", 0),
                            "tableConf": data.get("tableConf", 1.0),
                            "snapshot": data.get("snapshot"),
                        }
                        pipeline.last_payload = payload_fwd
                        fwd = json.dumps(payload_fwd)
                        targets = [c for c in list(clients) if c is not ws]
                        if targets:
                            print(f"[Relay] PC -> {len(targets)} phone(s) hero={data.get('snapshot', {}).get('heroCards', [])} board={data.get('snapshot', {}).get('boardCards', [])} ({data.get('latencyMs', 0)}ms)")
                            await asyncio.gather(*(c.send(fwd) for c in targets), return_exceptions=True)
        except Exception:
            pass
        finally:
            clients.discard(ws)
            browser_publishers.discard(ws)
            print(f"[WS] Client disconnected ({len(clients)} total)")

    async with websockets.serve(ws_handler, args.host, args.port, ping_interval=None, compression=None):
        print(f"[Agent] WebSocket listening on ws://{args.host}:{args.port} (monitor={args.monitor}, window={args.window_title or 'full'}, ocr={'ON' if pipeline.ocr else 'OFF'})")
        with mss.mss() as sct:
            print(f"[Agent] Available monitors ({len(sct.monitors) - 1}): {sct.monitors[1:]}")
            interval = max(0.03, args.interval_ms / 1000.0)
            last_log = 0.0
            from concurrent.futures import ThreadPoolExecutor
            capture_executor = ThreadPoolExecutor(max_workers=1)
            loop = asyncio.get_running_loop()
            thread_sct: Optional[Any] = None
            def _capture_and_process() -> Optional[Dict[str, Any]]:
                nonlocal thread_sct
                if thread_sct is None:
                    thread_sct = mss.mss()
                region = pipeline._select_capture_region(thread_sct)
                raw = np.asarray(thread_sct.grab(region))
                bgr = raw[:, :, :3]
                return pipeline.process_frame(bgr)

            while True:
                t_start = time.perf_counter()
                # If PC browser Play/Video mode is actively streaming snapshots, pause Python screen-grabbing so phone sees exact PC engine output!
                # Also: ONLY run Python screen-grabbing if NO browser publisher is connected at all OR keepalive expired (> 3.0s).
                browser_streaming = len(browser_publishers) > 0 and (time.time() - last_browser_relay_at) < 3.0
                if clients and not browser_streaming:
                    payload = await loop.run_in_executor(capture_executor, _capture_and_process)
                    if payload is not None:
                        pipeline.last_payload = payload
                        snap = payload["snapshot"]
                        now_log = time.time()
                        if now_log - last_log >= 1.5 or snap["heroCards"] or snap["boardCards"]:
                            print(f"[Scan] conf={payload.get('tableConf')} hero={snap['heroCards']} board={snap['boardCards']} pot={snap['pot']} ({payload['latencyMs']}ms)")
                            last_log = now_log
                        msg = json.dumps(payload)
                        await asyncio.gather(*(c.send(msg) for c in list(clients)), return_exceptions=True)
                elapsed = time.perf_counter() - t_start
                await asyncio.sleep(max(0.005, interval - elapsed))


def main() -> None:
    parser = argparse.ArgumentParser(description="Poker Live Advisor Local Vision Agent (Windows 11 / 2-color)")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--monitor", type=int, default=0, help="0 = auto-detect monitor with table, 1/2/... = specific monitor")
    parser.add_argument("--window-title", default="", help="Optional partial window title of replay/video player")
    parser.add_argument("--interval-ms", type=int, default=65)
    parser.add_argument("--sb", type=float, default=0.01)
    parser.add_argument("--bb", type=float, default=0.02)
    args = parser.parse_args()
    asyncio.run(serve(args))


if __name__ == "__main__":
    main()
