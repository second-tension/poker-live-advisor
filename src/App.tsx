import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Card,
  OperationalAdvice,
  OpponentStats,
  PlayerActionEvent,
  RoiBox,
  StrategyMode,
  Street,
  TableSnapshot,
} from './types/poker';
import { HandStateMachine } from './engine/handStateMachine';
import { DEFAULT_6MAX_ROIS } from './vision/roiPresets';
import { autoAdaptRoisToFrame, detectActiveSeats, detectDealerSeatOnTable, detectTableBounds, TableBounds } from './vision/autoLayoutDetector';
import { hasCardFace } from './vision/localReader';
import { ScreenTableReader } from './vision/screenReader';
import { PokerTableView } from './components/PokerTableView';
import { AdvicePanel } from './components/AdvicePanel';
import { StrategyBreakdownPanel } from './components/StrategyBreakdownPanel';
import { TimelineAndStats } from './components/TimelineAndStats';
import { CardPickerModal } from './components/CardPickerModal';
import {
  Play,
  Square,
  Sliders,
  RotateCcw,
  Radio,
  Upload,
  Cpu,
} from 'lucide-react';

export const ROI_STORAGE_KEY = 'poker_live_advisor_rois_v9';

export function App() {
  const [isRecording, setIsRecording] = useState(false);
  const [localAgentActive, setLocalAgentActive] = useState(false);
  const [localAgentConnected, setLocalAgentConnected] = useState(false);
  const [hasStream, setHasStream] = useState(false);
  const [showOverlayBoxes, setShowOverlayBoxes] = useState(false);
  const [fourColorDeck, setFourColorDeck] = useState(false);
  const [strategyMode, setStrategyMode] = useState<StrategyMode>('standard');
  const [smallBlind, setSmallBlind] = useState(0.01);
  const [bigBlind, setBigBlind] = useState(0.02);
  const [dealerSeat, setDealerSeat] = useState(0);

  const [rois, setRois] = useState<RoiBox[]>(() => {
    try {
      const saved = localStorage.getItem(ROI_STORAGE_KEY);
      if (saved) return JSON.parse(saved) as RoiBox[];
    } catch {
      // ignore storage errors
    }
    return DEFAULT_6MAX_ROIS;
  });

  const [snapshot, setSnapshot] = useState<TableSnapshot | null>(null);
  const [advice, setAdvice] = useState<OperationalAdvice | null>(null);
  const stableAdviceHoldRef = useRef<{ sig: string; publishedAction: OperationalAdvice['action']; pendingAction: OperationalAdvice['action']; pendingCount: number }>({
    sig: '',
    publishedAction: 'WAIT',
    pendingAction: 'WAIT',
    pendingCount: 0,
  });
  const [actions, setActions] = useState<PlayerActionEvent[]>([]);
  const [street, setStreet] = useState<Street>('preflop');
  const [handNumber, setHandNumber] = useState(0);
  const [opponentStats, setOpponentStats] = useState<OpponentStats[]>([]);
  const [statusMessage, setStatusMessage] = useState<string>('Pronto. Premi Play per condividere il tavolo PokerStars.');
  const [lastScanLatencyMs, setLastScanLatencyMs] = useState<number | null>(null);

  const [cardPickerTarget, setCardPickerTarget] = useState<{
    type: 'hero' | 'board';
    index: number;
  } | null>(null);

  const stateMachineRef = useRef(new HandStateMachine());
  const screenReaderRef = useRef(new ScreenTableReader());
  const relayWsRef = useRef<WebSocket | null>(null);
  const lastKeepaliveAtRef = useRef<number>(0);
  const lastRelayedSigRef = useRef<string>('');
  const captureVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const fileVideoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hiddenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const loadedVideoUrlRef = useRef<string | null>(null);
  const [loadedVideoName, setLoadedVideoName] = useState<string | null>(null);
  const [loadedImageUrl, setLoadedImageUrl] = useState<string | null>(null);
  const [lastDiagnosticSummary, setLastDiagnosticSummary] = useState<string | null>(null);
  const lastAutoAdaptAtRef = useRef<number>(0);
  const lastTableBoundsRef = useRef<TableBounds | null>(null);
  const roisRef = useRef<RoiBox[]>(rois);
  roisRef.current = rois;
  const handNumberRef = useRef(handNumber);
  handNumberRef.current = handNumber;
  const pollIntervalMs = 45;
  const dealerSeatRef = useRef(dealerSeat);
  dealerSeatRef.current = dealerSeat;
  const dealerCandidateRef = useRef<{ seat: number | null; streak: number }>({ seat: null, streak: 0 });
  const activeSeatAbsentStreakRef = useRef<number[]>([0, 0, 0, 0, 0, 0]);
  const cardPickerOpenRef = useRef(false);
  cardPickerOpenRef.current = cardPickerTarget !== null;
  const manualOverridesRef = useRef<{
    hero: Record<number, Card | null>;
    board: Record<number, Card | null>;
    boardLenAtEdit: number;
    heroSigAtEdit: string;
    scannedBoardAtEdit: string;
    scannedHeroAtEdit: string;
    editedAt: number;
  }>({
    hero: {},
    board: {},
    boardLenAtEdit: 0,
    heroSigAtEdit: '',
    scannedBoardAtEdit: '',
    scannedHeroAtEdit: '',
    editedAt: 0,
  });
  const latestScannedRef = useRef<{ heroSig: string; boardSig: string; heroLen: number; boardLen: number }>({
    heroSig: '',
    boardSig: '',
    heroLen: 0,
    boardLen: 0,
  });

  const clearManualOverrides = useCallback(() => {
    manualOverridesRef.current = {
      hero: {},
      board: {},
      boardLenAtEdit: 0,
      heroSigAtEdit: '',
      scannedBoardAtEdit: '',
      scannedHeroAtEdit: '',
      editedAt: 0,
    };
  }, []);

  const handleStrategyChange = useCallback((nextMode: StrategyMode) => {
    setStrategyMode(nextMode);
    stateMachineRef.current.setStrategyMode(nextMode);
    const st = stateMachineRef.current.getState();
    if (st.advice) setAdvice(st.advice);
  }, []);

  // Note: live mode uses zero-OCR template matching (<15ms); Tesseract workers only load lazily if user clicks "Calibra / Test".
  // (No background WASM worker download/init stealing CPU during startup!)

  const saveRois = useCallback((next: RoiBox[]) => {
    setRois(next);
    try {
      localStorage.setItem(ROI_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  const ingestSnapshot = useCallback((nextSnap: TableSnapshot, immediateAdvice = false) => {
    const result = stateMachineRef.current.processSnapshot(nextSnap);
    setSnapshot(nextSnap);
    const cardsSig = `${nextSnap.heroCards.map((c) => c.rank + c.suit).join(',')}|${nextSnap.boardCards.map((c) => c.rank + c.suit).join(',')}`;
    const prevHold = stableAdviceHoldRef.current;
    const nextAction = result.advice.action;
    // When Hero's turn just arrived (`nextSnap.actionBar?.hasTurn` or `immediateAdvice`), update advice immediately without 2-frame lag!
    const isHeroTurnNow = Boolean(nextSnap.actionBar?.hasTurn);
    // Require 2 consecutive scans before flipping advice EVEN during Hero turn unless cards/street changed,
    // so a single-frame bet/call flicker never makes the recommendation wobble back and forth!
    if (
      immediateAdvice ||
      nextSnap.source !== 'screen' ||
      nextSnap.heroCards.length < 2 ||
      prevHold.sig !== cardsSig ||
      prevHold.publishedAction === nextAction
    ) {
      stableAdviceHoldRef.current = {
        sig: cardsSig,
        publishedAction: nextAction,
        pendingAction: nextAction,
        pendingCount: 0,
      };
      setAdvice(result.advice);
    } else if (isHeroTurnNow) {
      // It is physically Hero's turn: the clock is running and a stale/held recommendation
      // can cost real money, which is far worse than a rare one-frame flicker. Publish the
      // current best decision IMMEDIATELY for every transition (not only from WAIT). The
      // 2-frame debounce below is only for the not-my-turn pre-computation display.
      stableAdviceHoldRef.current = {
        sig: cardsSig,
        publishedAction: nextAction,
        pendingAction: nextAction,
        pendingCount: 0,
      };
      setAdvice(result.advice);
    } else {
      // Not Hero's turn (pre-computed preview): require 2 consecutive scans with the SAME new action before flipping advice color/action
      // so a single noisy frame (e.g. CALL -> FOLD -> CALL) never flashes!
      const samePending = prevHold.pendingAction === nextAction;
      const nextCount = samePending ? prevHold.pendingCount + 1 : 1;
      if (nextCount >= 2) {
        stableAdviceHoldRef.current = {
          sig: cardsSig,
          publishedAction: nextAction,
          pendingAction: nextAction,
          pendingCount: 0,
        };
        setAdvice(result.advice);
      } else {
        stableAdviceHoldRef.current = {
          sig: cardsSig,
          publishedAction: prevHold.publishedAction,
          pendingAction: nextAction,
          pendingCount: nextCount,
        };
      }
    }
    setActions(result.actions);
    setStreet(result.street);
    setHandNumber(result.handNumber);
    setOpponentStats(result.opponentStats);
  }, []);

  const stopRecording = useCallback(() => {
    setIsRecording(false);
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (captureVideoRef.current) {
      captureVideoRef.current.srcObject = null;
    }
    if (previewVideoRef.current) {
      previewVideoRef.current.srcObject = null;
    }
    if (fileVideoRef.current) {
      fileVideoRef.current.pause();
    }
    if (loadedVideoUrlRef.current) {
      URL.revokeObjectURL(loadedVideoUrlRef.current);
      loadedVideoUrlRef.current = null;
    }
    setLoadedVideoName(null);
    setLoadedImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setHasStream(false);
    setStatusMessage('Registrazione fermata. Premi Play per riprendere.');
  }, []);

  const startRecording = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        setStatusMessage('Condivisione schermo non supportata da questo browser.');
        return;
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 12, max: 30 } },
        audio: false,
      });
      mediaStreamRef.current = stream;
      if (captureVideoRef.current) {
        captureVideoRef.current.srcObject = stream;
        await captureVideoRef.current.play().catch(() => {});
      }
      if (previewVideoRef.current) {
        previewVideoRef.current.srcObject = stream;
        await previewVideoRef.current.play().catch(() => {});
      }
      setHasStream(true);
      screenReaderRef.current.resetCache();

      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        stopRecording();
      });

      setIsRecording(true);
      setStatusMessage('Lettura live attiva (Real-Time 120ms · Zero-OCR Engine).');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Permesso negato';
      setStatusMessage(`Avvio cattura schermo annullato (${msg}).`);
    }
  }, [stopRecording]);

  const runSourceScan = useCallback(
    async (source: HTMLVideoElement | HTMLImageElement, w: number, h: number, forceFullScan = false) => {
      if (w === 0 || h === 0) return;
      if (cardPickerOpenRef.current && !forceFullScan) return;
      if (!hiddenCanvasRef.current) {
        hiddenCanvasRef.current = document.createElement('canvas');
      }
      const canvas = hiddenCanvasRef.current;
      const targetScale = w > 1600 ? 1600 / w : 1;
      const scanW = Math.round(w * targetScale);
      const scanH = Math.round(h * targetScale);
      canvas.width = scanW;
      canvas.height = scanH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      ctx.drawImage(source, 0, 0, scanW, scanH);

      let activeRois = roisRef.current;
      let forceDueToAdapt = forceFullScan;
      let activeSeats: boolean[] | undefined;
      let nextDealerSeat = dealerSeatRef.current;

      const now = Date.now();
      const quickBounds = detectTableBounds(canvas);
      const prevBounds = lastTableBoundsRef.current;
      const boundsShifted =
        !prevBounds ||
        Math.abs(quickBounds.feltX - prevBounds.feltX) > 0.015 ||
        Math.abs(quickBounds.feltY - prevBounds.feltY) > 0.015 ||
        Math.abs(quickBounds.feltW - prevBounds.feltW) > 0.02 ||
        Math.abs(quickBounds.feltH - prevBounds.feltH) > 0.02;

      let activeBounds = quickBounds;
      let detectedHeroCards = 0;

      const confirmDealerCandidate = (detDealer: number | null) => {
        if (detDealer === null || detDealer === dealerSeatRef.current) {
          dealerCandidateRef.current = { seat: null, streak: 0 };
          return;
        }
        // In live play, NEVER switch dealerSeat while Hero already holds 2 cards on the current hand
        // unless the candidate persists for >= 4 consecutive scans (~400ms) OR Hero currently has 0 cards (between hands)!
        const heroInHandNow = (latestScannedRef.current.heroLen ?? 0) >= 2;
        const requiredStreak = forceFullScan ? 1 : heroInHandNow ? 5 : 2;
        if (dealerCandidateRef.current.seat === detDealer) {
          dealerCandidateRef.current.streak += 1;
        } else {
          dealerCandidateRef.current = { seat: detDealer, streak: 1 };
        }
        if (dealerCandidateRef.current.streak >= requiredStreak) {
          nextDealerSeat = detDealer;
          setDealerSeat(detDealer);
          dealerCandidateRef.current = { seat: null, streak: 0 };
        }
      };

      const h0RoiPre = activeRois.find((r) => r.id === 'hero_1');
      const h1RoiPre = activeRois.find((r) => r.id === 'hero_2');
      const heroFaceVisibleNow =
        (h0RoiPre ? hasCardFace(canvas, h0RoiPre) : false) ||
        (h1RoiPre ? hasCardFace(canvas, h1RoiPre) : false);

      if (!heroFaceVisibleNow && !forceFullScan) {
        // Hero has NO cards on table right now -> skip detectDealerSeatOnTable, detectActiveSeats, and periodic autoAdaptRoisToFrame!
        activeSeatAbsentStreakRef.current = [0, 0, 0, 0, 0, 0];
      } else if (quickBounds.confidence >= 0.7) {
        confirmDealerCandidate(detectDealerSeatOnTable(canvas, quickBounds));
        // Only scan active opponent seats when Hero actually has cards on the table!
        if ((latestScannedRef.current.heroLen ?? 0) > 0 || forceFullScan) {
          const rawActive = detectActiveSeats(canvas, quickBounds);
          activeSeats = rawActive.map((isAct, idx) => {
            if (idx === 0) return true;
            if (isAct) {
              activeSeatAbsentStreakRef.current[idx] = 0;
              return true;
            }
            activeSeatAbsentStreakRef.current[idx] += 1;
            // Require 3 consecutive absent scans before dropping a seat as folded (prevents blinking nameplates from oscillating activeOpponents!)
            return forceFullScan ? false : activeSeatAbsentStreakRef.current[idx] < 3;
          });
        } else {
          activeSeatAbsentStreakRef.current = [0, 0, 0, 0, 0, 0];
        }
      }

    const heroJustDealtOnScreen = heroFaceVisibleNow && (latestScannedRef.current.heroLen ?? 0) === 0;
    const heroNotYetRead = (latestScannedRef.current.heroLen ?? 0) < 2;
    const adaptIntervalMs = heroNotYetRead ? 700 : 12000;
    // IMPORTANT: when Hero cards JUST appeared (`heroJustDealtOnScreen`) and saved ROIs don't yet cover both cards cleanly, adapt IMMEDIATELY;
    // ALSO if Hero cards are ALREADY visible on BOTH hero_1 & hero_2 and bounds haven't shifted, skip full-table `autoAdaptRoisToFrame` so cards read in <15ms!
    const bothHeroFacesReady =
      (h0RoiPre ? hasCardFace(canvas, h0RoiPre) : false) &&
      (h1RoiPre ? hasCardFace(canvas, h1RoiPre) : false);
    if (
      forceFullScan ||
      boundsShifted ||
      (heroJustDealtOnScreen && !bothHeroFacesReady) ||
      (heroFaceVisibleNow && heroNotYetRead && now - lastAutoAdaptAtRef.current > 700) ||
      (heroFaceVisibleNow && now - lastAutoAdaptAtRef.current > adaptIntervalMs)
    ) {
        const adapted = autoAdaptRoisToFrame(canvas, activeRois);
        activeBounds = adapted.bounds;
        detectedHeroCards = adapted.detectedHeroCards;
        lastAutoAdaptAtRef.current = now;
        lastTableBoundsRef.current = adapted.bounds;
        if (adapted.bounds.confidence >= 0.7 && adapted.dealerSeat !== null) {
          confirmDealerCandidate(adapted.dealerSeat);
        }
        if (adapted.detectedHeroCards > 0 || adapted.detectedBoardCards > 0 || adapted.bounds.confidence >= 0.7) {
          const movedSignificantly = adapted.rois.some((nr, idx) => {
            const prevR = activeRois[idx];
            if (!prevR) return true;
            const threshold = nr.category === 'seat_stack' || nr.category === 'seat_bet' ? 0.030 : 0.012;
            return (
              Math.abs(nr.x - prevR.x) > threshold ||
              Math.abs(nr.y - prevR.y) > threshold ||
              (nr.category === 'hero_card' && Math.abs(nr.w - prevR.w) > threshold)
            );
          });
          if (movedSignificantly) {
            const heroOrBoardMoved = adapted.rois.some((nr, idx) => {
              if (nr.category !== 'hero_card' && nr.category !== 'board_card') return false;
              const prevR = activeRois[idx];
              return (
                !prevR ||
                Math.abs(nr.x - prevR.x) > 0.012 ||
                Math.abs(nr.y - prevR.y) > 0.012 ||
                (nr.category === 'hero_card' && Math.abs(nr.w - prevR.w) > 0.012)
              );
            });
            // Never overwrite ALREADY-READ hero_card ROIs mid-hand unless table bounds actually shifted!
            const nextRois = !heroNotYetRead && !boundsShifted
              ? adapted.rois.map((nr, idx) =>
                  nr.category === 'hero_card' && activeRois[idx] ? activeRois[idx] : nr,
                )
              : adapted.rois;
            activeRois = nextRois;
            saveRois(nextRois);
            if (boundsShifted || (heroNotYetRead && heroOrBoardMoved && !heroJustDealtOnScreen)) {
              forceDueToAdapt = true;
            }
          }
        }
      }

      const scanResult = await screenReaderRef.current.scanFrame(canvas, activeRois, {
        smallBlind,
        bigBlind,
        handNumber: Math.max(1, handNumberRef.current),
        dealerSeat: nextDealerSeat,
        fourColorDeck,
        activeSeats,
        forceFullScan: forceDueToAdapt,
        tableBounds: activeBounds,
      });
      if (scanResult) {
        setLastScanLatencyMs(scanResult.latencyMs);
        const scannedSnap = scanResult.snapshot;
        latestScannedRef.current = {
          heroSig: scannedSnap.heroCards.map((c) => `${c.rank}${c.suit}`).join(','),
          boardSig: scannedSnap.boardCards.map((c) => `${c.rank}${c.suit}`).join(','),
          heroLen: scannedSnap.heroCards.length,
          boardLen: scannedSnap.boardCards.length,
        };
        const ov = manualOverridesRef.current;
        const hasOverrides = Object.keys(ov.hero).length > 0 || Object.keys(ov.board).length > 0;
        let finalSnap = scannedSnap;

        if (hasOverrides) {
          // Only auto-clear manual overrides when a genuine NEW hand starts:
          // - Never wipe manual Hero overrides just because OCR transiently read `heroCards.length === 0`!
          // - Only clear if BOTH board cleared from >= 3 cards to 0 (new hand dealt after flop/turn/river)
          //   OR Hero cards genuinely changed to 2 DIFFERENT readable cards on a fresh preflop!
          const pastGrace = Date.now() - ov.editedAt > 1500;
          const scannedBoardCleared = ov.boardLenAtEdit >= 3 && scannedSnap.boardCards.length === 0;
          const scannedHeroDealtNewHand =
            ov.scannedHeroAtEdit !== '' &&
            scannedSnap.heroCards.length === 2 &&
            latestScannedRef.current.heroSig !== ov.scannedHeroAtEdit &&
            scannedSnap.boardCards.length === 0;
          if (pastGrace && (scannedBoardCleared || scannedHeroDealtNewHand)) {
            clearManualOverrides();
          } else {
            const mergedHero: (Card | null)[] = [
              scannedSnap.heroCards[0] ?? null,
              scannedSnap.heroCards[1] ?? null,
            ];
            for (const [k, v] of Object.entries(ov.hero)) {
              const idx = Number(k);
              if (idx === 0 || idx === 1) mergedHero[idx] = v;
            }
            // If user edited Hero #2 when Hero #1 was null, avoid collapsing Hero #2 into index 0 in UI
            // while still keeping valid Cards for decisionEngine!
            const finalHeroCards = mergedHero.filter((c): c is Card => Boolean(c));
            const mergedBoard: (Card | null)[] = [
              scannedSnap.boardCards[0] ?? null,
              scannedSnap.boardCards[1] ?? null,
              scannedSnap.boardCards[2] ?? null,
              scannedSnap.boardCards[3] ?? null,
              scannedSnap.boardCards[4] ?? null,
            ];
            for (const [k, v] of Object.entries(ov.board)) {
              const idx = Number(k);
              if (idx >= 0 && idx < 5) mergedBoard[idx] = v;
            }
            finalSnap = {
              ...scannedSnap,
              heroCards: finalHeroCards,
              boardCards: mergedBoard.filter((c): c is Card => Boolean(c)),
            };
          }
        }

        ingestSnapshot(finalSnap);
        // Throttle identical browser_snapshot relay sends unless snapshot payload changed,
        // and send immediately whenever anything changes!
        if (!localAgentActive) {
          const wsHost = window.location.hostname || '127.0.0.1';
          const snapshotSig = JSON.stringify({
            h: finalSnap.heroCards,
            b: finalSnap.boardCards,
            d: finalSnap.dealerSeat,
            p: finalSnap.pot,
            ab: finalSnap.actionBar,
            s: finalSnap.seats.map((x) => [x.bet, x.inHand, x.lastAction]),
          });
          const changedForRelay = snapshotSig !== lastRelayedSigRef.current;
          const buildRelayPayload = () => {
            lastRelayedSigRef.current = snapshotSig;
            return JSON.stringify({
              type: 'browser_snapshot',
              latencyMs: scanResult.latencyMs,
              tableConf: Number(activeBounds.confidence.toFixed(2)),
              snapshot: finalSnap,
            });
          };
          if (!relayWsRef.current || relayWsRef.current.readyState === WebSocket.CLOSED) {
            try {
              const relayWs = new WebSocket(`ws://${wsHost}:8765`);
              relayWs.onopen = () => {
                try {
                  relayWs.send(buildRelayPayload());
                } catch {
                  // ignore
                }
              };
              relayWsRef.current = relayWs;
            } catch {
              // ignore if local agent isn't running
            }
          } else if (relayWsRef.current.readyState === WebSocket.OPEN) {
            const nowR = Date.now();
            if (changedForRelay) {
              try {
                relayWsRef.current.send(buildRelayPayload());
                lastKeepaliveAtRef.current = nowR;
              } catch {
                // ignore
              }
            } else if (nowR - lastKeepaliveAtRef.current >= 500) {
              lastKeepaliveAtRef.current = nowR;
              try {
                relayWsRef.current.send('{"type":"browser_keepalive"}');
              } catch {
                // ignore
              }
            }
          }
        }
        const heroTxt = finalSnap.heroCards.map((c) => c.rank + c.suit).join(' ') || '-';
        const boardTxt = finalSnap.boardCards.map((c) => c.rank + c.suit).join(' ') || '-';
        const actBar = scanResult.snapshot.actionBar;
        const barTxt = actBar
          ? actBar.hasTurn
            ? `TurnoHero[${actBar.labels.join(',') || 'attivo'}]`
            : actBar.isBlack
              ? 'BarraNera'
              : 'Attesa'
          : '-';
        if (forceFullScan || showOverlayBoxes) {
          const cardDbg = scanResult.cardDebugs
            .filter((d) => d.roiId.startsWith('hero'))
            .map((d) => {
              const r = activeRois.find((x) => x.id === d.roiId);
              return `${d.roiId}: raw="${d.rawRankText}" (${d.confidence}%) -> ${d.detectedCard ? d.detectedCard.rank + d.detectedCard.suit : 'null'} [x=${r?.x.toFixed(3)},y=${r?.y.toFixed(3)},w=${r?.w.toFixed(3)},h=${r?.h.toFixed(3)}]`;
            })
            .join(' | ');
          setLastDiagnosticSummary(
            `Res=${w}x${h} | TableConf=${activeBounds.confidence.toFixed(2)} | HeroDet=${detectedHeroCards} | Bar=${barTxt} | ${cardDbg || 'no hero debug'}`,
          );
        }
        setStatusMessage(
          `Hero: ${heroTxt} | Board: ${boardTxt} | Pot: €${scanResult.snapshot.pot.toFixed(2)} | ${barTxt} (${scanResult.latencyMs}ms)`,
        );
      } else if (!localAgentActive) {
        const wsHost = window.location.hostname || '127.0.0.1';
        const nowKeep = Date.now();
        if (!relayWsRef.current || relayWsRef.current.readyState === WebSocket.CLOSED) {
          try {
            relayWsRef.current = new WebSocket(`ws://${wsHost}:8765`);
          } catch {
            // ignore
          }
        } else if (relayWsRef.current.readyState === WebSocket.OPEN && nowKeep - lastKeepaliveAtRef.current >= 500) {
          lastKeepaliveAtRef.current = nowKeep;
          try {
            relayWsRef.current.send('{"type":"browser_keepalive"}');
          } catch {
            // ignore
          }
        }
      }
    },
    [showOverlayBoxes, saveRois, smallBlind, bigBlind, fourColorDeck, ingestSnapshot],
  );

  const runScreenScan = useCallback(
    async (forceFullScan = false) => {
      const video = loadedVideoName ? fileVideoRef.current : captureVideoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth === 0) {
        if (forceFullScan) {
          setStatusMessage('Stream video in inizializzazione... attendo il primo frame.');
        }
        return;
      }
      await runSourceScan(video, video.videoWidth, video.videoHeight, forceFullScan);
    },
    [loadedVideoName, runSourceScan],
  );

  const handleLoadMediaFile = useCallback(
    async (file: File) => {
      stopRecording();
      screenReaderRef.current.resetCache();
      const url = URL.createObjectURL(file);
      if (file.type.startsWith('image/')) {
        const img = new Image();
        img.onload = async () => {
          setLoadedImageUrl(url);
          setHasStream(true);
          await runSourceScan(img, img.naturalWidth, img.naturalHeight, true);
        };
        img.src = url;
        return;
      }
      loadedVideoUrlRef.current = url;
      setLoadedVideoName(file.name);
      setHasStream(true);
      setIsRecording(true);
      setStatusMessage(`Riproduzione video test: ${file.name} (120ms · Zero-OCR Engine)`);
    },
    [stopRecording, runSourceScan],
  );

  // Sync MediaStream into live preview <video> whenever stream starts
  useEffect(() => {
    if (hasStream && previewVideoRef.current && mediaStreamRef.current) {
      if (previewVideoRef.current.srcObject !== mediaStreamRef.current) {
        previewVideoRef.current.srcObject = mediaStreamRef.current;
        void previewVideoRef.current.play().catch(() => {});
      }
    }
  }, [hasStream]);

  // Live Turbo polling loop (browser fallback; paused when Local Agent WS is active)
  useEffect(() => {
    if (!isRecording || localAgentActive) {
      if (relayWsRef.current && relayWsRef.current.readyState === WebSocket.OPEN) {
        try {
          relayWsRef.current.send('{"type":"browser_stop"}');
        } catch {
          // ignore
        }
        relayWsRef.current.close();
        relayWsRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;
    let inFlight = false;
    let inFlightSince = 0;

    const loop = async () => {
      if (cancelled) return;
      // Watchdog: if a previous scan is still marked in-flight but has been stuck for
      // over 2s (e.g. a hung getImageData / await that never settled), force-release it
      // so the loop can never permanently freeze during a long session.
      if (inFlight) {
        if (Date.now() - inFlightSince < 2000) {
          if (!cancelled) timerId = window.setTimeout(loop, pollIntervalMs);
          return;
        }
        inFlight = false;
      }
      inFlight = true;
      inFlightSince = Date.now();
      try {
        await runScreenScan(false);
      } finally {
        inFlight = false;
        if (!cancelled) {
          timerId = window.setTimeout(loop, pollIntervalMs);
        }
      }
    };

    timerId = window.setTimeout(loop, 80);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [isRecording, localAgentActive, pollIntervalMs, runScreenScan]);

  // Local Python Vision Agent WebSocket bridge (ws://127.0.0.1:8765)
  useEffect(() => {
    if (!localAgentActive) {
      setLocalAgentConnected(false);
      return;
    }

    let closed = false;
    let reconnectTimer: number | null = null;
    let ws: WebSocket | null = null;
    let latestMsgData: string | null = null;
    let coalesceTimer: number | null = null;

    const wsHost = window.location.hostname || '127.0.0.1';
    const wsUrl = `ws://${wsHost}:8765`;

    const processLatestMessage = () => {
      coalesceTimer = null;
      const raw = latestMsgData;
      latestMsgData = null;
      if (closed || !raw) return;
      try {
        const msg = JSON.parse(raw) as {
          type?: string;
          latencyMs?: number;
          tableConf?: number;
          snapshot?: TableSnapshot;
        };
        if (msg.type !== 'table_snapshot' || !msg.snapshot) return;
        if (typeof msg.latencyMs === 'number') {
          setLastScanLatencyMs(Math.round(msg.latencyMs));
        }
        const incoming: TableSnapshot = {
          ...msg.snapshot,
          smallBlind,
          bigBlind,
        };
        const ov = manualOverridesRef.current;
        const hasOverrides = Object.keys(ov.hero).length > 0 || Object.keys(ov.board).length > 0;
        let finalIncoming = incoming;
        if (hasOverrides) {
          const mergedHero: (Card | null)[] = [
            incoming.heroCards[0] ?? null,
            incoming.heroCards[1] ?? null,
          ];
          for (const [k, v] of Object.entries(ov.hero)) {
            const idx = Number(k);
            if (idx === 0 || idx === 1) mergedHero[idx] = v;
          }
          const mergedBoard: (Card | null)[] = [
            incoming.boardCards[0] ?? null,
            incoming.boardCards[1] ?? null,
            incoming.boardCards[2] ?? null,
            incoming.boardCards[3] ?? null,
            incoming.boardCards[4] ?? null,
          ];
          for (const [k, v] of Object.entries(ov.board)) {
            const idx = Number(k);
            if (idx >= 0 && idx < 5) mergedBoard[idx] = v;
          }
          finalIncoming = {
            ...incoming,
            heroCards: mergedHero.filter((c): c is Card => Boolean(c)),
            boardCards: mergedBoard.filter((c): c is Card => Boolean(c)),
          };
        }
        setDealerSeat(finalIncoming.dealerSeat);
        ingestSnapshot(finalIncoming);
        const heroTxt = finalIncoming.heroCards.map((c) => c.rank + c.suit).join(' ') || '-';
        const boardTxt = finalIncoming.boardCards.map((c) => c.rank + c.suit).join(' ') || '-';
        setStatusMessage(
          `Agente Locale · TableConf=${msg.tableConf ?? '-'} · Hero: ${heroTxt} | Board: ${boardTxt} | Pot: €${incoming.pot.toFixed(2)} (${msg.latencyMs ?? 0}ms)`,
        );
      } catch {
        // ignore malformed frames
      }
    };

    const connect = () => {
      if (closed) return;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        setStatusMessage(`Impossibile aprire WebSocket locale (${wsUrl}).`);
        return;
      }

      ws.onopen = () => {
        if (closed) return;
        setLocalAgentConnected(true);
        setStatusMessage(`Agente Locale connesso (OpenCV lossless · ${wsUrl}).`);
      };

      ws.onmessage = (event) => {
        if (closed) return;
        // Coalesce burst frames so we only render the newest frame without backlog.
        // Use setTimeout, NOT requestAnimationFrame: rAF is throttled/paused by the
        // browser whenever the advisor window is unfocused or backgrounded (the normal
        // case while the user is clicking in the PokerStars window). That made the
        // advisor "fall asleep" during play and only wake up when re-focused. A timer
        // keeps processing frames regardless of focus.
        latestMsgData = String(event.data);
        if (coalesceTimer === null) {
          coalesceTimer = window.setTimeout(processLatestMessage, 16);
        }
      };

      ws.onerror = () => {
        if (!closed) {
          setLocalAgentConnected(false);
        }
      };

      ws.onclose = () => {
        if (closed) return;
        setLocalAgentConnected(false);
        setStatusMessage(`Agente Locale in attesa su ${wsUrl} (avvia python local-agent/vision_agent.py)...`);
        reconnectTimer = window.setTimeout(connect, 1500);
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (coalesceTimer !== null) window.clearTimeout(coalesceTimer);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
      setLocalAgentConnected(false);
    };
  }, [localAgentActive, smallBlind, bigBlind, ingestSnapshot]);

  const handleManualCardUpdate = (newCard: Card | null) => {
    if (!cardPickerTarget) return;
    const baseSnapshot: TableSnapshot = snapshot ?? {
      timestamp: Date.now(),
      handNumber: Math.max(1, handNumber),
      smallBlind,
      bigBlind,
      pot: Number((smallBlind + bigBlind).toFixed(2)),
      heroCards: [],
      boardCards: [],
      dealerSeat,
      seats: Array.from({ length: 6 }, (_, i) => ({
        seatIndex: i,
        name: i === 0 ? 'Hero' : `Seat ${i + 1}`,
        stack: Number((bigBlind * 40).toFixed(2)),
        bet: 0,
        inHand: true,
        isHero: i === 0,
        isDealer: i === dealerSeat,
        isActiveTurn: i === 0,
        hasActedThisStreet: false,
        position: (['BTN', 'SB', 'BB', 'UTG', 'MP', 'CO'] as const)[(i - dealerSeat + 6) % 6],
      })),
      source: 'manual',
    };

    const nextHero: (Card | null)[] = [
      manualOverridesRef.current.hero[0] ?? baseSnapshot.heroCards[0] ?? null,
      manualOverridesRef.current.hero[1] ?? baseSnapshot.heroCards[1] ?? null,
    ];
    const nextBoard: (Card | null)[] = [
      manualOverridesRef.current.board[0] ?? baseSnapshot.boardCards[0] ?? null,
      manualOverridesRef.current.board[1] ?? baseSnapshot.boardCards[1] ?? null,
      manualOverridesRef.current.board[2] ?? baseSnapshot.boardCards[2] ?? null,
      manualOverridesRef.current.board[3] ?? baseSnapshot.boardCards[3] ?? null,
      manualOverridesRef.current.board[4] ?? baseSnapshot.boardCards[4] ?? null,
    ];

    if (cardPickerTarget.type === 'hero') {
      manualOverridesRef.current.hero[cardPickerTarget.index] = newCard;
      nextHero[cardPickerTarget.index] = newCard;
    } else {
      manualOverridesRef.current.board[cardPickerTarget.index] = newCard;
      nextBoard[cardPickerTarget.index] = newCard;
    }

    const filteredHero = nextHero.filter((c): c is Card => Boolean(c));
    const filteredBoard = nextBoard.filter((c): c is Card => Boolean(c));
    manualOverridesRef.current.boardLenAtEdit = filteredBoard.length;
    manualOverridesRef.current.heroSigAtEdit = filteredHero.map((c) => `${c.rank}${c.suit}`).join(',');
    manualOverridesRef.current.scannedBoardAtEdit = latestScannedRef.current.boardSig;
    manualOverridesRef.current.scannedHeroAtEdit = latestScannedRef.current.heroSig;
    manualOverridesRef.current.editedAt = Date.now();

    const updated: TableSnapshot = {
      ...baseSnapshot,
      timestamp: Date.now(),
      heroCards: filteredHero,
      boardCards: filteredBoard,
      source: 'manual',
    };
    ingestSnapshot(updated, true);
    if (!localAgentActive && relayWsRef.current && relayWsRef.current.readyState === WebSocket.OPEN) {
      try {
        relayWsRef.current.send(
          JSON.stringify({
            type: 'browser_snapshot',
            latencyMs: 0,
            tableConf: 1,
            snapshot: updated,
          }),
        );
      } catch {
        // ignore
      }
    }
  };

  const handleResetSession = () => {
    stopRecording();
    clearManualOverrides();
    dealerCandidateRef.current = { seat: null, streak: 0 };
    activeSeatAbsentStreakRef.current = [0, 0, 0, 0, 0, 0];
    stableAdviceHoldRef.current = {
      sig: '',
      publishedAction: 'WAIT',
      pendingAction: 'WAIT',
      pendingCount: 0,
    };
    stateMachineRef.current.resetSession();
    screenReaderRef.current.resetCache();
    setSnapshot(null);
    setAdvice(null);
    setActions([]);
    setOpponentStats([]);
    setHandNumber(0);
    setStreet('preflop');
    setStatusMessage('Sessione azzerata.');
  };

  const currentEditingCard: Card | null =
    cardPickerTarget
      ? cardPickerTarget.type === 'hero'
        ? manualOverridesRef.current.hero[cardPickerTarget.index] ??
          snapshot?.heroCards[cardPickerTarget.index] ??
          null
        : manualOverridesRef.current.board[cardPickerTarget.index] ??
          snapshot?.boardCards[cardPickerTarget.index] ??
          null
      : null;

  const usedCards: Card[] = snapshot
    ? [
        ...snapshot.heroCards.filter((_, i) => !(cardPickerTarget?.type === 'hero' && i === cardPickerTarget.index)),
        ...snapshot.boardCards.filter((_, i) => !(cardPickerTarget?.type === 'board' && i === cardPickerTarget.index)),
      ]
    : [];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Offscreen capture video element */}
      <video
        ref={captureVideoRef}
        autoPlay
        playsInline
        muted
        onLoadedData={() => {
          void runScreenScan(true);
        }}
        className="fixed -left-[9999px] top-0 w-16 h-9 opacity-0 pointer-events-none"
      />

      {/* Minimal Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-slate-950/90 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 font-black">
              ♠
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">Poker Live Advisor</h1>
              <div className="flex items-center gap-2 text-[11px] text-slate-400">
                <Radio className={`w-3 h-3 ${isRecording ? 'text-rose-400 animate-pulse' : 'text-slate-500'}`} />
                <span className={isRecording ? 'text-emerald-300 font-medium' : 'text-slate-400'}>
                  {isRecording ? 'LIVE TURBO 80ms' : 'IN PAUSA'}
                </span>
                <span>•</span>
                <span>{statusMessage}</span>
                {lastScanLatencyMs !== null && <span className="text-slate-500">({lastScanLatencyMs} ms)</span>}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Compact blinds & deck toggle */}
            <div className="flex items-center gap-2 bg-slate-900 border border-slate-800 rounded-xl px-2.5 py-1.5 text-xs">
              <label className="flex items-center gap-1 text-slate-400">
                SB
                <input
                  type="number"
                  min={0.01}
                  step={0.01}
                  value={smallBlind}
                  onChange={(e) => setSmallBlind(Math.max(0.01, parseFloat(e.target.value) || 0.01))}
                  className="w-14 px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                />
              </label>
              <label className="flex items-center gap-1 text-slate-400">
                BB
                <input
                  type="number"
                  min={0.02}
                  step={0.01}
                  value={bigBlind}
                  onChange={(e) => setBigBlind(Math.max(0.02, parseFloat(e.target.value) || 0.02))}
                  className="w-14 px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                />
              </label>
              <label className="flex items-center gap-1 cursor-pointer text-slate-300 pl-1 border-l border-slate-800">
                <input
                  type="checkbox"
                  checked={fourColorDeck}
                  onChange={(e) => setFourColorDeck(e.target.checked)}
                  className="accent-emerald-500"
                />
                <span>4 colori</span>
              </label>
            </div>

            {/* Strategy Mode Toggle: Standard vs Speculativa */}
            <div
              className="flex items-center bg-slate-900 border border-slate-800 rounded-xl p-0.5 text-xs"
              title="Scegli la strategia di gioco: Standard (equilibrata) o Speculativa (più flop con mani suited/connesse e semi-bluff)"
            >
              <button
                type="button"
                onClick={() => handleStrategyChange('standard')}
                className={`px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer ${
                  strategyMode === 'standard'
                    ? 'bg-emerald-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Standard
              </button>
              <button
                type="button"
                onClick={() => handleStrategyChange('speculative')}
                className={`px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer ${
                  strategyMode === 'speculative'
                    ? 'bg-amber-400 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Speculativa
              </button>
              <button
                type="button"
                onClick={() => handleStrategyChange('speculative_fast')}
                title="Speculativa Fast: come la Speculativa ma iper-aggressiva, da reg professionista — steal costanti in posizione, barrel e bluff più frequenti."
                className={`px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer ${
                  strategyMode === 'speculative_fast'
                    ? 'bg-rose-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Spec. Fast
              </button>
            </div>

            {!isRecording ? (
              <button
                type="button"
                onClick={startRecording}
                data-testid="play-button"
                className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-sm shadow-lg shadow-emerald-500/20 transition cursor-pointer"
              >
                <Play className="w-4 h-4 fill-current" />
                Play
              </button>
            ) : (
              <button
                type="button"
                onClick={stopRecording}
                data-testid="stop-button"
                className="flex items-center gap-2 px-4 py-2 rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-bold text-sm shadow-lg shadow-rose-500/25 transition cursor-pointer"
              >
                <Square className="w-4 h-4 fill-current" />
                Stop
              </button>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="video/*,image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  void handleLoadMediaFile(file);
                }
                e.currentTarget.value = '';
              }}
            />

            <button
              type="button"
              onClick={() => setLocalAgentActive((v) => !v)}
              className={`flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                localAgentActive
                  ? localAgentConnected
                    ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                    : 'bg-amber-500/20 border-amber-500/60 text-amber-300'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
              title="Collega l'agente Python locale (ws://127.0.0.1:8765) per lettura lossless OpenCV"
            >
              <Cpu className="w-3.5 h-3.5" />
              {localAgentActive
                ? localAgentConnected
                  ? 'Agente ON'
                  : 'Agente (attesa)'
                : 'Agente Locale'}
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1 px-2.5 py-2 rounded-xl text-xs font-semibold border bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800 transition cursor-pointer"
              title="Carica un video o uno screenshot locale del tavolo per testarlo direttamente nel browser"
            >
              <Upload className="w-3.5 h-3.5" />
              Test Video/Foto
            </button>

            <button
              type="button"
              onClick={() => setShowOverlayBoxes((v) => !v)}
              className={`flex items-center gap-1 px-2.5 py-2 rounded-xl text-xs font-semibold border transition ${
                showOverlayBoxes
                  ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-300'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
              title="Mostra/nascondi i riquadri di lettura sul video"
            >
              <Sliders className="w-3.5 h-3.5" />
              ROI
            </button>

            <button
              type="button"
              onClick={handleResetSession}
              className="p-2 rounded-xl bg-slate-900 border border-slate-800 text-slate-400 hover:text-white hover:bg-slate-800 transition"
              title="Azzera sessione"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content: Live Left + Parsed Table & Operational Callout Right + Strategy Breakdown Below */}
      <main className="max-w-7xl w-full mx-auto px-4 py-4 space-y-4 flex-1">
        {/* 1. Top Row: Live Stream Preview LEFT + Parsed Table & Compact Operational Callout RIGHT */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          <section className="lg:col-span-7 bg-slate-900/80 border border-slate-800 rounded-2xl p-3 flex flex-col">
            <div className={`relative w-full aspect-video flex-1 ${localAgentActive && !hasStream ? 'min-h-[110px]' : 'min-h-[300px]'} bg-slate-950 rounded-xl border border-slate-800 overflow-hidden`}>
              <video
                ref={previewVideoRef}
                autoPlay
                playsInline
                muted
                className={`w-full h-full object-contain ${hasStream && !loadedVideoName ? 'block' : 'hidden'}`}
              />
              {loadedVideoName && loadedVideoUrlRef.current && (
                <video
                  ref={fileVideoRef}
                  src={loadedVideoUrlRef.current}
                  autoPlay
                  controls
                  loop
                  playsInline
                  muted
                  onLoadedData={() => {
                    void runScreenScan(true);
                  }}
                  onSeeked={() => {
                    void runScreenScan(true);
                  }}
                  className="w-full h-full object-contain block"
                />
              )}
              {loadedImageUrl && !loadedVideoName && (
                <img src={loadedImageUrl} alt="Test frame" className="w-full h-full object-contain block" />
              )}
              {!hasStream && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-4 text-slate-400">
                  {localAgentActive ? (
                    <>
                      <p className="text-sm font-semibold text-emerald-300">
                        {localAgentConnected
                          ? 'Modalità Ricezione Live (Agente ON)'
                          : 'Connessione all’Agente sul PC in corso...'}
                      </p>
                      <p className="text-xs text-slate-400 mt-1">
                        Lo streaming è solo dati tavolo (Carte, Board, Piatto e Consiglio in tempo reale — il video resta sul PC).
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-sm font-semibold text-slate-200">
                        Riquadro Registrazione Tavolo (Turbo 80ms • Auto-Adattamento Attivo)
                      </p>
                      <p className="text-xs text-slate-500 mt-1">
                        Premi <span className="text-emerald-400 font-semibold">Play</span> e seleziona la finestra di PokerStars.
                      </p>
                    </>
                  )}
                </div>
              )}
              {hasStream && showOverlayBoxes && (
                <div className="absolute inset-0 pointer-events-none">
                  {rois.map((roi) => (
                    <div
                      key={roi.id}
                      style={{
                        left: `${roi.x * 100}%`,
                        top: `${roi.y * 100}%`,
                        width: `${roi.w * 100}%`,
                        height: `${roi.h * 100}%`,
                      }}
                      className="absolute border border-emerald-400/70 rounded text-[9px] text-emerald-300 font-semibold"
                    >
                      <span className="bg-slate-950/75 px-1 rounded">{roi.label}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {lastDiagnosticSummary && (
              <div className="mt-2 px-2.5 py-1.5 rounded-lg bg-slate-950/90 border border-slate-800 text-[11px] font-mono text-slate-300 flex items-center justify-between gap-2 overflow-x-auto">
                <span className="truncate">{lastDiagnosticSummary}</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(lastDiagnosticSummary);
                  }}
                  className="shrink-0 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] cursor-pointer"
                >
                  Copia diag
                </button>
              </div>
            )}
          </section>

          <div className="lg:col-span-5 flex flex-col gap-3">
            {/* Quick-edit bar: 1-tap instant card correction even while video/screen moves */}
            <div className="flex flex-wrap items-center justify-between gap-1.5 bg-slate-900/90 border border-slate-800 rounded-xl px-2.5 py-2">
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-[11px] font-semibold text-slate-400 mr-1">Modifica:</span>
                {[0, 1].map((idx) => {
                  const c = snapshot?.heroCards[idx];
                  const label = c ? `${c.rank === 'T' ? '10' : c.rank}${c.suit === 'h' ? '♥' : c.suit === 'd' ? '♦' : c.suit === 'c' ? '♣' : '♠'}` : `H${idx + 1}`;
                  return (
                    <button
                      key={`qh-${idx}`}
                      type="button"
                      onClick={() => setCardPickerTarget({ type: 'hero', index: idx })}
                      className={`px-2 py-1 rounded-lg text-xs font-bold border cursor-pointer transition ${
                        c
                          ? 'bg-sky-950/70 border-sky-500/50 text-sky-200 hover:border-sky-400'
                          : 'bg-slate-950 border-slate-700 text-slate-400 hover:border-slate-500'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
                <span className="text-slate-700 mx-0.5">|</span>
                {[0, 1, 2, 3, 4].map((idx) => {
                  const c = snapshot?.boardCards[idx];
                  const slot = idx < 3 ? `F${idx + 1}` : idx === 3 ? 'T' : 'R';
                  const label = c ? `${c.rank === 'T' ? '10' : c.rank}${c.suit === 'h' ? '♥' : c.suit === 'd' ? '♦' : c.suit === 'c' ? '♣' : '♠'}` : slot;
                  return (
                    <button
                      key={`qb-${idx}`}
                      type="button"
                      onClick={() => setCardPickerTarget({ type: 'board', index: idx })}
                      className={`px-1.5 py-1 rounded-lg text-xs font-bold border cursor-pointer transition ${
                        c
                          ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-200 hover:border-emerald-400'
                          : 'bg-slate-950 border-slate-700 text-slate-400 hover:border-slate-500'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              {(Object.keys(manualOverridesRef.current.hero).length > 0 || Object.keys(manualOverridesRef.current.board).length > 0) && (
                <button
                  type="button"
                  onClick={clearManualOverrides}
                  className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 cursor-pointer"
                >
                  Auto
                </button>
              )}
            </div>

            <PokerTableView
              snapshot={snapshot}
              fourColorDeck={fourColorDeck}
              onEditHeroCard={(idx) => setCardPickerTarget({ type: 'hero', index: idx })}
              onEditBoardCard={(idx) => setCardPickerTarget({ type: 'board', index: idx })}
            />
            <AdvicePanel
              advice={advice}
              street={street}
              handNumber={handNumber}
              heroHasTurn={snapshot?.source === 'screen' ? snapshot.actionBar?.hasTurn : undefined}
              compact
            />
          </div>
        </div>

        {/* 2. Full-width Strategy in Use & Analysis (Bluff, Progetto Scala, Coppie, Metrics, Reasoning) */}
        <StrategyBreakdownPanel
          advice={advice}
          street={street}
          strategyMode={strategyMode}
        />

        {/* 3. Opponent Call / Raise / Fold Feed & Stats */}
        <TimelineAndStats actions={actions} opponentStats={opponentStats} />
      </main>

      {cardPickerTarget && (
        <CardPickerModal
          key={`${cardPickerTarget.type}-${cardPickerTarget.index}`}
          title={
            cardPickerTarget.type === 'hero'
              ? `Imposta Carta Hero #${cardPickerTarget.index + 1}`
              : `Imposta Carta Board #${cardPickerTarget.index + 1}`
          }
          currentCard={currentEditingCard}
          usedCards={usedCards}
          onSelect={handleManualCardUpdate}
          onClose={() => setCardPickerTarget(null)}
        />
      )}
    </div>
  );
}

export default App;
