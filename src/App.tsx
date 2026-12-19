import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Card,
  HandRecord,
  OperationalAdvice,
  OpponentStats,
  PlayerActionEvent,
  RoiBox,
  Street,
  TableSnapshot,
  VisualPreset,
} from './types/poker';
import { HandStateMachine } from './engine/handStateMachine';
import { DEFAULT_6MAX_ROIS } from './vision/roiPresets';
import { autoAdaptRoisToFrame } from './vision/autoLayoutDetector';
import { CardReadDebug, warmupOcrWorkers } from './vision/localReader';
import { ScreenTableReader } from './vision/screenReader';
import { generateSimulatedHandScript, SimulatedHandScript } from './simulator/tableSimulator';
import { PokerTableView } from './components/PokerTableView';
import { AdvicePanel } from './components/AdvicePanel';
import { RoiCalibrator } from './components/RoiCalibrator';
import { TimelineAndStats } from './components/TimelineAndStats';
import { CardPickerModal } from './components/CardPickerModal';
import {
  Play,
  Square,
  Monitor,
  Cpu,
  Sliders,
  StepForward,
  RotateCcw,
  Radio,
  Sparkles,
  CheckCircle,
} from 'lucide-react';

type CaptureMode = 'screen' | 'simulator';

export const ROI_STORAGE_KEY = 'poker_live_advisor_rois_v8';
const PRESETS_STORAGE_KEY = 'poker_live_advisor_presets_v1';
const ACTIVE_PRESET_STORAGE_KEY = 'poker_live_advisor_active_preset_v1';

export function App() {
  const [mode, setMode] = useState<CaptureMode>('simulator');
  const [isRecording, setIsRecording] = useState(false);
  const [hasStream, setHasStream] = useState(false);
  const [showCalibrator, setShowCalibrator] = useState(false);
  const [fourColorDeck, setFourColorDeck] = useState(false);
  const [autoAdaptLayout, setAutoAdaptLayout] = useState(true);
  const [pollIntervalMs, setPollIntervalMs] = useState(350);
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

  const [presets, setPresets] = useState<VisualPreset[]>(() => {
    try {
      const saved = localStorage.getItem(PRESETS_STORAGE_KEY);
      if (saved) return JSON.parse(saved) as VisualPreset[];
    } catch {
      // ignore
    }
    return [];
  });

  const [activePresetId, setActivePresetId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(ACTIVE_PRESET_STORAGE_KEY);
    } catch {
      return null;
    }
  });

  const [snapshot, setSnapshot] = useState<TableSnapshot | null>(null);
  const [advice, setAdvice] = useState<OperationalAdvice | null>(null);
  const [actions, setActions] = useState<PlayerActionEvent[]>([]);
  const [street, setStreet] = useState<Street>('preflop');
  const [handNumber, setHandNumber] = useState(0);
  const [opponentStats, setOpponentStats] = useState<OpponentStats[]>([]);
  const [completedHands, setCompletedHands] = useState<HandRecord[]>([]);
  const [statusMessage, setStatusMessage] = useState<string>('Pronto. Premi Play per avviare la registrazione live.');
  const [lastScanLatencyMs, setLastScanLatencyMs] = useState<number | null>(null);
  const [cardDebugs, setCardDebugs] = useState<CardReadDebug[]>([]);

  const [cardPickerTarget, setCardPickerTarget] = useState<{
    type: 'hero' | 'board';
    index: number;
  } | null>(null);

  const stateMachineRef = useRef(new HandStateMachine());
  const screenReaderRef = useRef(new ScreenTableReader());
  const captureVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const hiddenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const lastAutoAdaptAtRef = useRef<number>(0);
  const roisRef = useRef<RoiBox[]>(rois);
  roisRef.current = rois;

  // Simulator script refs
  const simScriptRef = useRef<SimulatedHandScript | null>(null);
  const simStepIdxRef = useRef(0);
  const simHandCounterRef = useRef(1);

  const saveRois = useCallback((next: RoiBox[]) => {
    setRois(next);
    try {
      localStorage.setItem(ROI_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  const persistPresets = useCallback((nextPresets: VisualPreset[], nextActiveId: string | null) => {
    setPresets(nextPresets);
    setActivePresetId(nextActiveId);
    try {
      localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(nextPresets));
      if (nextActiveId) {
        localStorage.setItem(ACTIVE_PRESET_STORAGE_KEY, nextActiveId);
      } else {
        localStorage.removeItem(ACTIVE_PRESET_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }, []);

  const handleSavePreset = useCallback(
    (name: string) => {
      const existing = presets.find((p) => p.name.toLowerCase() === name.toLowerCase());
      const preset: VisualPreset = {
        id: existing?.id ?? `preset-${Date.now()}`,
        name,
        createdAt: Date.now(),
        fourColorDeck,
        smallBlind,
        bigBlind,
        dealerSeat,
        rois,
      };
      const next = existing
        ? presets.map((p) => (p.id === existing.id ? preset : p))
        : [...presets, preset];
      persistPresets(next, preset.id);
      setStatusMessage(`Preset visivo "${name}" salvato!`);
    },
    [presets, fourColorDeck, smallBlind, bigBlind, dealerSeat, rois, persistPresets],
  );

  const handleLoadPreset = useCallback(
    (id: string) => {
      const found = presets.find((p) => p.id === id);
      if (!found) return;
      saveRois(found.rois);
      setFourColorDeck(found.fourColorDeck);
      setSmallBlind(found.smallBlind);
      setBigBlind(found.bigBlind);
      setDealerSeat(found.dealerSeat);
      persistPresets(presets, found.id);
      screenReaderRef.current.resetCache();
      setStatusMessage(`Preset "${found.name}" caricato.`);
    },
    [presets, saveRois, persistPresets],
  );

  const handleDeletePreset = useCallback(
    (id: string) => {
      const next = presets.filter((p) => p.id !== id);
      const nextActive = activePresetId === id ? null : activePresetId;
      persistPresets(next, nextActive);
      setStatusMessage('Preset rimosso.');
    },
    [presets, activePresetId, persistPresets],
  );

  const handleImportPresetJson = useCallback(
    (jsonText: string) => {
      try {
        const parsed = JSON.parse(jsonText) as Partial<VisualPreset> & { rois?: RoiBox[] };
        if (!Array.isArray(parsed.rois) || parsed.rois.length === 0) {
          setStatusMessage('File preset non valido: manca la lista ROI.');
          return;
        }
        const imported: VisualPreset = {
          id: `preset-${Date.now()}`,
          name: parsed.name || `Importato ${new Date().toLocaleTimeString()}`,
          createdAt: Date.now(),
          fourColorDeck: parsed.fourColorDeck ?? fourColorDeck,
          smallBlind: parsed.smallBlind ?? smallBlind,
          bigBlind: parsed.bigBlind ?? bigBlind,
          dealerSeat: parsed.dealerSeat ?? dealerSeat,
          rois: parsed.rois,
        };
        saveRois(imported.rois);
        setFourColorDeck(imported.fourColorDeck);
        setSmallBlind(imported.smallBlind);
        setBigBlind(imported.bigBlind);
        setDealerSeat(imported.dealerSeat);
        persistPresets([...presets, imported], imported.id);
        setStatusMessage(`Preset "${imported.name}" importato e attivato!`);
      } catch {
        setStatusMessage('Errore lettura file JSON del preset.');
      }
    },
    [presets, fourColorDeck, smallBlind, bigBlind, dealerSeat, saveRois, persistPresets],
  );

  const ingestSnapshot = useCallback((nextSnap: TableSnapshot) => {
    const result = stateMachineRef.current.processSnapshot(nextSnap);
    setSnapshot(nextSnap);
    setAdvice(result.advice);
    setActions(result.actions);
    setStreet(result.street);
    setHandNumber(result.handNumber);
    setOpponentStats(result.opponentStats);
    setCompletedHands(result.completedHands);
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
    setHasStream(false);
    setStatusMessage('Registrazione fermata. I dati della sessione restano consultabili.');
  }, []);

  const advanceSimulatorStep = useCallback(() => {
    if (!simScriptRef.current || simStepIdxRef.current >= simScriptRef.current.steps.length) {
      simScriptRef.current = generateSimulatedHandScript(simHandCounterRef.current++);
      simStepIdxRef.current = 0;
    }
    const idx = simStepIdxRef.current;
    const stepSnap = simScriptRef.current.steps[idx];
    const label = simScriptRef.current.stepLabels[idx];
    simStepIdxRef.current += 1;
    ingestSnapshot(stepSnap);
    setStatusMessage(`Live Sim: ${label}`);
  }, [ingestSnapshot]);

  const startRecording = useCallback(async () => {
    if (mode === 'screen') {
      try {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          setStatusMessage('Condivisione schermo non supportata da questo browser. Passa a modalità Simulatore.');
          return;
        }
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 10, max: 30 } },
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
        setShowCalibrator(true);
        screenReaderRef.current.resetCache();
        warmupOcrWorkers();

        stream.getVideoTracks()[0]?.addEventListener('ended', () => {
          stopRecording();
        });

        setIsRecording(true);
        setStatusMessage('Registrazione Live Schermo attiva: lettura automatica avviata.');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Permesso negato';
        setStatusMessage(`Avvio cattura schermo annullato (${msg}).`);
      }
    } else {
      // Simulator live mode
      if (!simScriptRef.current || simStepIdxRef.current >= simScriptRef.current.steps.length) {
        simScriptRef.current = generateSimulatedHandScript(simHandCounterRef.current++);
        simStepIdxRef.current = 0;
      }
      setIsRecording(true);
      advanceSimulatorStep();
    }
  }, [mode, advanceSimulatorStep, stopRecording]);

  const runScreenScan = useCallback(
    async (forceFullScan = false) => {
      const video = captureVideoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth === 0) {
        if (forceFullScan) {
          setStatusMessage('Stream video in inizializzazione... attendo il primo frame.');
        }
        return;
      }

      if (!hiddenCanvasRef.current) {
        hiddenCanvasRef.current = document.createElement('canvas');
      }
      const canvas = hiddenCanvasRef.current;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      let activeRois = roisRef.current;
      let forceDueToAdapt = forceFullScan;
      const now = Date.now();
      // Periodically auto-adapt spaces to live table bounds & card blobs when enabled
      if (autoAdaptLayout && (forceFullScan || now - lastAutoAdaptAtRef.current > 1800)) {
        lastAutoAdaptAtRef.current = now;
        const adapted = autoAdaptRoisToFrame(canvas, activeRois);
        if (adapted.detectedHeroCards > 0 || adapted.detectedBoardCards > 0 || adapted.bounds.confidence >= 0.7) {
          const movedSignificantly = adapted.rois.some((nr, idx) => {
            const prevR = activeRois[idx];
            if (!prevR) return true;
            // Ignore small jitter (< 2%) and NEVER reset cache just because a folded seat's nameplate dimmed!
            const threshold = nr.category === 'seat_stack' || nr.category === 'seat_bet' ? 0.035 : 0.015;
            return Math.abs(nr.x - prevR.x) > threshold || Math.abs(nr.y - prevR.y) > threshold;
          });
          if (movedSignificantly) {
            activeRois = adapted.rois;
            saveRois(adapted.rois);
            // Force a rescan of moved regions WITHOUT wiping already-valid pot/stacks/cards!
            forceDueToAdapt = true;
          }
        }
      }

      const scanResult = await screenReaderRef.current.scanFrame(canvas, activeRois, {
        smallBlind,
        bigBlind,
        handNumber: Math.max(1, handNumber),
        dealerSeat,
        fourColorDeck,
        forceFullScan: forceDueToAdapt,
      });
      if (scanResult) {
        setLastScanLatencyMs(scanResult.latencyMs);
        setCardDebugs(scanResult.cardDebugs);
        ingestSnapshot(scanResult.snapshot);
        setStatusMessage(
          `Live: ${scanResult.snapshot.heroCards.map((c) => c.rank + c.suit).join(' ') || 'nessuna carta Hero'} | Board: ${scanResult.snapshot.boardCards.map((c) => c.rank + c.suit).join(' ') || '-'} (${scanResult.latencyMs}ms)`,
        );
      } else if (forceFullScan) {
        setStatusMessage('Scansione live completata: nessuna variazione sul tavolo.');
      }
    },
    [autoAdaptLayout, saveRois, smallBlind, bigBlind, handNumber, dealerSeat, fourColorDeck, ingestSnapshot],
  );

  // Sync MediaStream into calibrator preview <video> whenever calibrator opens or stream starts
  useEffect(() => {
    if (showCalibrator && hasStream && previewVideoRef.current && mediaStreamRef.current) {
      if (previewVideoRef.current.srcObject !== mediaStreamRef.current) {
        previewVideoRef.current.srcObject = mediaStreamRef.current;
        void previewVideoRef.current.play().catch(() => {});
      }
    }
  }, [showCalibrator, hasStream]);

  // Live polling loop when recording is active
  useEffect(() => {
    if (!isRecording) return;

    if (mode === 'simulator') {
      const id = window.setInterval(() => {
        advanceSimulatorStep();
      }, 2800);
      return () => window.clearInterval(id);
    }

    // Screen mode recursive loop (runs next scan immediately after pollIntervalMs, avoiding timer drift/backlog)
    let cancelled = false;
    let timerId: number | null = null;

    const loop = async () => {
      if (cancelled) return;
      try {
        await runScreenScan(false);
      } finally {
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
  }, [isRecording, mode, pollIntervalMs, advanceSimulatorStep, runScreenScan]);

  const handleManualCardUpdate = (newCard: Card | null) => {
    if (!cardPickerTarget || !snapshot) return;
    const nextHero = [...snapshot.heroCards];
    const nextBoard = [...snapshot.boardCards];

    if (cardPickerTarget.type === 'hero') {
      if (newCard) {
        nextHero[cardPickerTarget.index] = newCard;
      } else {
        nextHero.splice(cardPickerTarget.index, 1);
      }
    } else {
      if (newCard) {
        nextBoard[cardPickerTarget.index] = newCard;
      } else {
        nextBoard.splice(cardPickerTarget.index, 1);
      }
    }

    const updated: TableSnapshot = {
      ...snapshot,
      timestamp: Date.now(),
      heroCards: nextHero.filter((c): c is Card => Boolean(c)),
      boardCards: nextBoard.filter((c): c is Card => Boolean(c)),
      source: 'manual',
    };
    ingestSnapshot(updated);
    setStatusMessage('Carta aggiornata manualmente: analisi ricalcolata istantaneamente.');
  };

  const handleResetSession = () => {
    stopRecording();
    stateMachineRef.current.resetSession();
    screenReaderRef.current.resetCache();
    simScriptRef.current = null;
    simStepIdxRef.current = 0;
    simHandCounterRef.current = 1;
    setSnapshot(null);
    setAdvice(null);
    setActions([]);
    setOpponentStats([]);
    setCompletedHands([]);
    setHandNumber(0);
    setStreet('preflop');
    setStatusMessage('Sessione azzerata.');
  };

  const usedCards: Card[] = snapshot ? [...snapshot.heroCards, ...snapshot.boardCards] : [];
  const currentEditingCard: Card | null =
    cardPickerTarget && snapshot
      ? cardPickerTarget.type === 'hero'
        ? snapshot.heroCards[cardPickerTarget.index] ?? null
        : snapshot.boardCards[cardPickerTarget.index] ?? null
      : null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Always-mounted offscreen video element for continuous frame capture even when Calibra ROI is closed */}
      <video
        ref={captureVideoRef}
        autoPlay
        playsInline
        muted
        onLoadedData={() => {
          if (mode === 'screen') {
            void runScreenScan(true);
          }
        }}
        className="fixed -left-[9999px] top-0 w-16 h-9 opacity-0 pointer-events-none"
      />
      {/* Top Control Bar with prominent Play / Stop button */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-slate-950/90 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 font-black">
              ♠
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-bold tracking-tight text-white flex items-center gap-2">
                Poker Live Advisor
                <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  100% Locale
                </span>
              </h1>
              <p className="text-xs text-slate-400">
                Lettura live tavolo NLH 6-Max • Motore contestuale autonomo (zero API esterne)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Mode Switch */}
            <div className="flex rounded-xl bg-slate-900 border border-slate-800 p-1 text-xs">
              <button
                type="button"
                disabled={isRecording}
                onClick={() => setMode('screen')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                  mode === 'screen'
                    ? 'bg-slate-800 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                } disabled:opacity-50`}
              >
                <Monitor className="w-3.5 h-3.5" />
                Schermo Live
              </button>
              <button
                type="button"
                disabled={isRecording}
                onClick={() => setMode('simulator')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                  mode === 'simulator'
                    ? 'bg-slate-800 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                } disabled:opacity-50`}
              >
                <Cpu className="w-3.5 h-3.5" />
                Tavolo Simulato
              </button>
            </div>

            {/* PLAY / STOP Master Button */}
            {!isRecording ? (
              <button
                type="button"
                onClick={startRecording}
                data-testid="play-button"
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-sm shadow-lg shadow-emerald-500/20 transition cursor-pointer"
              >
                <Play className="w-4 h-4 fill-current" />
                Play
              </button>
            ) : (
              <button
                type="button"
                onClick={stopRecording}
                data-testid="stop-button"
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-bold text-sm shadow-lg shadow-rose-500/25 transition cursor-pointer"
              >
                <Square className="w-4 h-4 fill-current" />
                Stop
              </button>
            )}

            {mode === 'simulator' && (
              <button
                type="button"
                onClick={advanceSimulatorStep}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition"
                title="Avanza manualmente di uno step nella mano"
              >
                <StepForward className="w-3.5 h-3.5" />
                Step
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowCalibrator((v) => !v)}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition ${
                showCalibrator
                  ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-300'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Sliders className="w-3.5 h-3.5" />
              Calibra ROI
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

        {/* Live Status Strip */}
        <div className="bg-slate-900/70 border-t border-slate-800/70 px-4 py-1.5">
          <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <Radio
                className={`w-3.5 h-3.5 ${
                  isRecording ? 'text-rose-400 animate-pulse' : 'text-slate-500'
                }`}
              />
              <span className={isRecording ? 'text-emerald-300 font-medium' : 'text-slate-400'}>
                {isRecording ? 'LIVE REC' : 'IN PAUSA'}
              </span>
              <span className="text-slate-600">•</span>
              <span className="text-slate-300">{statusMessage}</span>
            </div>

            <div className="flex items-center gap-4 text-slate-400">
              {lastScanLatencyMs !== null && (
                <span>
                  Latenza lettura: <strong className="text-slate-200">{lastScanLatencyMs} ms</strong>
                </span>
              )}
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={fourColorDeck}
                  onChange={(e) => setFourColorDeck(e.target.checked)}
                  className="accent-emerald-500"
                />
                <span>Mazzo 4 colori</span>
              </label>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-7xl w-full mx-auto px-4 py-5 space-y-5 flex-1">
        {/* Quick Configuration Bar for Screen Mode */}
        {mode === 'screen' && (
          <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-3.5 flex flex-wrap items-center gap-4 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-slate-200">
              <Sparkles className="w-4 h-4 text-emerald-400" />
              Parametri Tavolo Schermo:
            </div>
            <label className="flex items-center gap-1.5 text-slate-400">
              SB:
              <input
                type="number"
                min={0.01}
                step={0.5}
                value={smallBlind}
                onChange={(e) => setSmallBlind(Math.max(0.01, parseFloat(e.target.value) || 1))}
                className="w-16 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
              />
            </label>
            <label className="flex items-center gap-1.5 text-slate-400">
              BB:
              <input
                type="number"
                min={0.02}
                step={0.5}
                value={bigBlind}
                onChange={(e) => setBigBlind(Math.max(0.02, parseFloat(e.target.value) || 2))}
                className="w-16 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
              />
            </label>
            <label className="flex items-center gap-1.5 text-slate-400">
              Dealer Seat (0-5):
              <select
                value={dealerSeat}
                onChange={(e) => setDealerSeat(Number(e.target.value))}
                className="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
              >
                {[0, 1, 2, 3, 4, 5].map((s) => (
                  <option key={s} value={s}>
                    Seat {s} {s === 0 ? '(Hero)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-slate-400">
              Frequenza Check:
              <select
                value={pollIntervalMs}
                onChange={(e) => setPollIntervalMs(Number(e.target.value))}
                className="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-100"
              >
                <option value={250}>0.25s (Turbo Live)</option>
                <option value={350}>0.35s (Live Istantaneo)</option>
                <option value={750}>0.75s (Bilanciato)</option>
                <option value={1500}>1.5s (Risparmio CPU)</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer text-emerald-300 font-medium">
              <input
                type="checkbox"
                checked={autoAdaptLayout}
                onChange={(e) => setAutoAdaptLayout(e.target.checked)}
                className="accent-emerald-500"
              />
              <span>Auto-Adatta Spazi</span>
            </label>
          </div>
        )}

        {/* ROI Calibrator (Visible on toggle or Screen mode) */}
        {showCalibrator && (
          <RoiCalibrator
            videoRef={previewVideoRef}
            hasStream={hasStream}
            rois={rois}
            onChangeRois={(next) => {
              setAutoAdaptLayout(false);
              saveRois(next);
            }}
            onResetRois={() => {
              setAutoAdaptLayout(true);
              saveRois(DEFAULT_6MAX_ROIS);
            }}
            onForceScan={() => {
              void runScreenScan(true);
            }}
            cardDebugs={cardDebugs}
            presets={presets}
            activePresetId={activePresetId}
            onSavePreset={handleSavePreset}
            onLoadPreset={(id) => {
              setAutoAdaptLayout(false);
              handleLoadPreset(id);
            }}
            onDeletePreset={handleDeletePreset}
            onImportPresetJson={handleImportPresetJson}
          />
        )}

        {/* Primary Split: Advice Panel FIRST on narrow screens + side-by-side on desktop */}
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          <div className="xl:col-span-6 xl:order-2">
            <AdvicePanel advice={advice} street={street} handNumber={handNumber} />
          </div>

          <div className="xl:col-span-6 xl:order-1 space-y-3">
            <PokerTableView
              snapshot={snapshot}
              fourColorDeck={fourColorDeck}
              onEditHeroCard={(idx) => setCardPickerTarget({ type: 'hero', index: idx })}
              onEditBoardCard={(idx) => setCardPickerTarget({ type: 'board', index: idx })}
            />
            <p className="text-[11px] text-slate-500 text-center">
              Suggerimento: clicca su qualsiasi carta sul tavolo per impostarla o correggerla istantaneamente.
            </p>
          </div>
        </div>

        {/* Timeline & Opponent Stats */}
        <TimelineAndStats actions={actions} opponentStats={opponentStats} />

        {/* Completed Hands Archive */}
        {completedHands.length > 0 && (
          <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4">
            <div className="flex items-center gap-2 mb-3">
              <CheckCircle className="w-4 h-4 text-emerald-400" />
              <h3 className="text-sm font-semibold text-slate-100">
                Mani Completate nella Sessione ({completedHands.length})
              </h3>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {completedHands.slice(0, 6).map((h) => (
                <div
                  key={`${h.handNumber}-${h.startedAt}`}
                  className="bg-slate-950/70 border border-slate-800 rounded-xl p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-200">Mano #{h.handNumber}</span>
                    <span className="uppercase text-[10px] px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                      {h.streetReached}
                    </span>
                  </div>
                  <div className="text-slate-400">
                    Pot Finale: <strong className="text-amber-300">{h.potFinal.toFixed(1)}</strong> • Azioni: {h.actions.length}
                  </div>
                  {h.finalAdvice && (
                    <div className="text-emerald-400 font-medium truncate">
                      Ultima ind.: {h.finalAdvice.headline}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* Card Picker Modal */}
      {cardPickerTarget && (
        <CardPickerModal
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
