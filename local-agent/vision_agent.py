"""
Poker Live Advisor — Local Vision Agent (Windows 11 / 2-color PokerStars)

Captures a chosen screen/window losslessly via `mss` + OpenCV (NO WebRTC compression, NO Tesseract),
reads Hero cards, Board cards, Dealer button, Pot, Seat Bets, Active Seats, and Action Bar,
and streams clean `TableSnapshot` JSON messages over WebSocket (`ws://127.0.0.1:8765`).

Intended for offline replay/video analysis, testing, and study workflows.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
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

# Normalized 6-max PokerStars ROIs matching src/vision/roiPresets.ts (x, y, w, h)
DEFAULT_ROIS: Dict[str, Tuple[float, float, float, float]] = {
    "hero_1": (0.433, 0.678, 0.044, 0.105),
    "hero_2": (0.478, 0.675, 0.056, 0.105),
    "board_1": (0.312, 0.376, 0.068, 0.125),
    "board_2": (0.386, 0.376, 0.068, 0.125),
    "board_3": (0.460, 0.376, 0.068, 0.125),
    "board_4": (0.534, 0.376, 0.068, 0.125),
    "board_5": (0.608, 0.376, 0.068, 0.125),
    "pot": (0.425, 0.305, 0.155, 0.068),
    "seat_0_bet": (0.465, 0.600, 0.110, 0.055),
    "seat_1_bet": (0.215, 0.545, 0.110, 0.055),
    "seat_2_bet": (0.210, 0.335, 0.110, 0.055),
    "seat_3_bet": (0.465, 0.250, 0.110, 0.055),
    "seat_4_bet": (0.665, 0.335, 0.110, 0.055),
    "seat_5_bet": (0.655, 0.545, 0.110, 0.055),
    "seat_0_stack": (0.440, 0.788, 0.130, 0.050),
    "seat_1_stack": (0.050, 0.595, 0.130, 0.050),
    "seat_2_stack": (0.050, 0.250, 0.130, 0.050),
    "seat_3_stack": (0.440, 0.145, 0.130, 0.050),
    "seat_4_stack": (0.815, 0.250, 0.130, 0.050),
    "seat_5_stack": (0.815, 0.595, 0.130, 0.050),
}

DEALER_ANCHORS = [
    (0.425, 0.675),  # seat 0 (Hero)
    (0.245, 0.580),  # seat 1
    (0.245, 0.315),  # seat 2
    (0.455, 0.235),  # seat 3
    (0.755, 0.315),  # seat 4
    (0.755, 0.580),  # seat 5
]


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


def detect_table_bounds(bgr: np.ndarray) -> Tuple[float, float, float, float, float]:
    """Detects green felt bounding box in normalized 0..1 coords -> (fx, fy, fw, fh, confidence)."""
    h, w = bgr.shape[:2]
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    # Green / teal PokerStars felt
    mask = cv2.inRange(hsv, (35, 35, 35), (95, 255, 210))
    ratio = float(np.count_nonzero(mask)) / max(1, h * w)
    if ratio < 0.08:
        return 0.0, 0.0, 1.0, 1.0, 0.3

    kernel = np.ones((9, 9), np.uint8)
    cleaned = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    ys, xs = np.where(cleaned > 0)
    if len(xs) == 0:
        return 0.0, 0.0, 1.0, 1.0, 0.3

    x0, x1 = np.percentile(xs, [2, 98])
    y0, y1 = np.percentile(ys, [2, 98])
    fx = max(0.0, (x0 - w * 0.04) / w)
    fy = max(0.0, (y0 - h * 0.04) / h)
    fw = min(1.0 - fx, (x1 - x0 + w * 0.08) / w)
    fh = min(1.0 - fy, (y1 - y0 + h * 0.08) / h)
    return fx, fy, fw, fh, min(0.99, 0.6 + ratio)


def crop_norm(bgr: np.ndarray, roi: Tuple[float, float, float, float], bounds: Tuple[float, float, float, float]) -> np.ndarray:
    h, w = bgr.shape[:2]
    fx, fy, fw, fh = bounds
    rx, ry, rw, rh = roi
    x0 = max(0, int((fx + rx * fw) * w))
    y0 = max(0, int((fy + ry * fh) * h))
    x1 = min(w, int((fx + (rx + rw) * fw) * w))
    y1 = min(h, int((fy + (ry + rh) * fh) * h))
    if x1 <= x0 + 2 or y1 <= y0 + 2:
        return np.empty((0, 0, 3), dtype=np.uint8)
    return bgr[y0:y1, x0:x1]


def has_card_face(card_bgr: np.ndarray) -> bool:
    if card_bgr.size == 0:
        return False
    hsv = cv2.cvtColor(card_bgr, cv2.COLOR_BGR2HSV)
    # White card face: low saturation, high value
    white_mask = (hsv[:, :, 1] < 48) & (hsv[:, :, 2] > 185)
    return float(np.count_nonzero(white_mask)) / max(1, card_bgr.shape[0] * card_bgr.shape[1]) > 0.24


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


def detect_dealer_seat(bgr: np.ndarray, bounds: Tuple[float, float, float, float]) -> int:
    h, w = bgr.shape[:2]
    fx, fy, fw, fh = bounds
    best_seat = 0
    best_score = -1.0

    for idx, (ax, ay) in enumerate(DEALER_ANCHORS):
        cx = int((fx + ax * fw) * w)
        cy = int((fy + ay * fh) * h)
        rad = max(12, int(min(fw * w, fh * h) * 0.045))
        patch = bgr[max(0, cy - rad) : min(h, cy + rad), max(0, cx - rad) : min(w, cx + rad)]
        if patch.size == 0:
            continue
        b, g, r = cv2.split(patch)
        # Pure PokerStars crimson Dealer puck (g < 105 excludes yellow/orange timer glow!)
        crimson = np.count_nonzero((r >= 150) & (g < 105) & (b < 110) & (r.astype(int) - g.astype(int) >= 65))
        white = np.count_nonzero((r > 210) & (g > 210) & (b > 210))
        score = float(crimson + min(crimson, white) * 0.5)
        if crimson >= 12 and white >= 5 and score > best_score:
            best_score = score
            best_seat = idx
    return best_seat


def read_action_bar(bgr: np.ndarray, bounds: Tuple[float, float, float, float], ocr_engine: Any) -> Dict[str, Any]:
    h, w = bgr.shape[:2]
    fx, fy, fw, fh = bounds
    x0 = max(0, int((fx - fw * 0.08) * w))
    y0 = max(0, int((fy + fh * 0.88) * h))
    x1 = min(w, int((fx + fw * 0.96) * w))
    y1 = min(h, int(min(1.0, fy + fh * 1.18) * h))
    zone = bgr[y0:y1, x0:x1]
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

    def _select_capture_region(self, sct: mss.mss) -> Dict[str, int]:
        if self.args.window_title and gw is not None:
            wins = [w for w in gw.getWindowsWithTitle(self.args.window_title) if w.width > 200 and w.height > 200]
            if wins:
                win = wins[0]
                return {"left": int(win.left), "top": int(win.top), "width": int(win.width), "height": int(win.height)}
        mon_idx = min(self.args.monitor, len(sct.monitors) - 1)
        return dict(sct.monitors[mon_idx])

    def _read_amount(self, crop: np.ndarray) -> Optional[float]:
        if crop.size == 0 or self.ocr is None:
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
        fx, fy, fw, fh, conf = detect_table_bounds(bgr)
        bounds = (fx, fy, fw, fh)

        # Hero-only Gate: check Hero cards BEFORE doing any board/pot/bet OCR!
        h1_crop = crop_norm(bgr, DEFAULT_ROIS["hero_1"], bounds)
        h2_crop = crop_norm(bgr, DEFAULT_ROIS["hero_2"], bounds)
        if not has_card_face(h1_crop) and not has_card_face(h2_crop):
            if self.last_hero_sig == "":
                return None
            self.last_hero_sig = ""
            self.cached_bets = [0.0] * 6
            return self._build_snapshot([], [], self.last_dealer, {"hasTurn": False, "isBlack": True, "canFold": False, "canCheck": False, "callAmount": None, "betAction": None, "betAmount": None, "labels": []}, t0)

        h1 = read_card_bgr(h1_crop, self.bank, self.ocr, is_hero_left=True)
        h2 = read_card_bgr(h2_crop, self.bank, self.ocr, is_hero_left=False)
        hero_cards = [c for c in (h1, h2) if c is not None]
        hero_sig = ",".join(f"{c['rank']}{c['suit']}" for c in hero_cards)

        dealer_seat = detect_dealer_seat(bgr, bounds) if conf >= 0.6 else self.last_dealer
        if len(hero_cards) == 2 and self.last_hero_sig == "":
            self.last_dealer = dealer_seat
        elif len(hero_cards) < 2:
            self.last_dealer = dealer_seat

        board_cards: List[Dict[str, str]] = []
        for i in range(1, 6):
            bcrop = crop_norm(bgr, DEFAULT_ROIS[f"board_{i}"], bounds)
            if not has_card_face(bcrop):
                break
            bc = read_card_bgr(bcrop, self.bank, self.ocr, is_hero_left=False)
            if bc is None:
                break
            board_cards.append(bc)

        action_bar = read_action_bar(bgr, bounds, self.ocr)
        pot_val = self._read_amount(crop_norm(bgr, DEFAULT_ROIS["pot"], bounds))
        if pot_val is not None:
            self.cached_pot = pot_val

        for s in range(6):
            bet_val = self._read_amount(crop_norm(bgr, DEFAULT_ROIS[f"seat_{s}_bet"], bounds))
            if bet_val is not None:
                self.cached_bets[s] = bet_val

        self.last_hero_sig = hero_sig
        snap = self._build_snapshot(hero_cards, board_cards, self.last_dealer, action_bar, t0)
        sig = json.dumps({
            "h": hero_cards,
            "b": board_cards,
            "d": self.last_dealer,
            "p": self.cached_pot,
            "bets": self.cached_bets,
            "ab": action_bar,
        }, sort_keys=True)
        if sig == self.last_snapshot_sig:
            return None
        self.last_snapshot_sig = sig
        return snap

    def _build_snapshot(
        self,
        hero_cards: List[Dict[str, str]],
        board_cards: List[Dict[str, str]],
        dealer_seat: int,
        action_bar: Dict[str, Any],
        t0: float,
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
    pipeline = LocalVisionPipeline(args)

    async def ws_handler(ws: Any) -> None:
        clients.add(ws)
        print(f"[WS] Client connected ({len(clients)} total)")
        try:
            await ws.wait_closed()
        finally:
            clients.discard(ws)
            print(f"[WS] Client disconnected ({len(clients)} total)")

    async with websockets.serve(ws_handler, args.host, args.port):
        print(f"[Agent] WebSocket listening on ws://{args.host}:{args.port} (monitor={args.monitor}, window={args.window_title or 'full'})")
        with mss.mss() as sct:
            interval = max(0.03, args.interval_ms / 1000.0)
            while True:
                t_start = time.perf_counter()
                if clients:
                    region = pipeline._select_capture_region(sct)
                    raw = np.asarray(sct.grab(region))
                    bgr = raw[:, :, :3]
                    payload = pipeline.process_frame(bgr)
                    if payload is not None:
                        msg = json.dumps(payload)
                        await asyncio.gather(*(c.send(msg) for c in list(clients)), return_exceptions=True)
                elapsed = time.perf_counter() - t_start
                await asyncio.sleep(max(0.005, interval - elapsed))


def main() -> None:
    parser = argparse.ArgumentParser(description="Poker Live Advisor Local Vision Agent (Windows 11 / 2-color)")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--monitor", type=int, default=1)
    parser.add_argument("--window-title", default="", help="Optional partial window title of replay/video player")
    parser.add_argument("--interval-ms", type=int, default=65)
    parser.add_argument("--sb", type=float, default=0.01)
    parser.add_argument("--bb", type=float, default=0.02)
    args = parser.parse_args()
    asyncio.run(serve(args))


if __name__ == "__main__":
    main()
