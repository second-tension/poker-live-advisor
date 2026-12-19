import React, { useEffect, useRef, useState } from 'react';
import { RoiBox, VisualPreset } from '../types/poker';
import { CardReadDebug } from '../vision/localReader';
import { Sliders, RotateCcw, ScanSearch, Save, Trash2, Download, Upload } from 'lucide-react';

interface RoiCalibratorProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  hasStream: boolean;
  rois: RoiBox[];
  onChangeRois: (rois: RoiBox[]) => void;
  onResetRois: () => void;
  onForceScan?: () => void;
  cardDebugs?: CardReadDebug[];
  presets: VisualPreset[];
  activePresetId: string | null;
  onSavePreset: (name: string) => void;
  onLoadPreset: (id: string) => void;
  onDeletePreset: (id: string) => void;
  onImportPresetJson: (jsonText: string) => void;
}

const CATEGORY_COLOR: Record<RoiBox['category'], string> = {
  hero_card: 'border-emerald-400 bg-emerald-500/15 text-emerald-200',
  board_card: 'border-sky-400 bg-sky-500/15 text-sky-200',
  pot: 'border-amber-400 bg-amber-500/15 text-amber-200',
  seat_stack: 'border-indigo-400 bg-indigo-500/15 text-indigo-200',
  seat_bet: 'border-rose-400 bg-rose-500/15 text-rose-200',
  dealer: 'border-yellow-400 bg-yellow-500/15 text-yellow-200',
};

export const RoiCalibrator: React.FC<RoiCalibratorProps> = ({
  videoRef,
  hasStream,
  rois,
  onChangeRois,
  onResetRois,
  onForceScan,
  cardDebugs = [],
  presets,
  activePresetId,
  onSavePreset,
  onLoadPreset,
  onDeletePreset,
  onImportPresetJson,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [presetName, setPresetName] = useState('');
  const [selectedRoiId, setSelectedRoiId] = useState<string>(rois[0]?.id ?? '');
  const [videoBox, setVideoBox] = useState<{ left: number; top: number; width: number; height: number }>({
    left: 0,
    top: 0,
    width: 1,
    height: 1,
  });
  const [dragging, setDragging] = useState<{
    id: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const selectedRoi = rois.find((r) => r.id === selectedRoiId) ?? rois[0];

  // Measure the actual rendered video rect inside the aspect-video container (accounts for letterboxing!)
  useEffect(() => {
    const updateVideoBox = () => {
      const container = containerRef.current;
      const video = videoRef.current;
      if (!container) return;
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      if (!cw || !ch) return;

      if (!hasStream || !video || !video.videoWidth || !video.videoHeight) {
        setVideoBox({ left: 0, top: 0, width: 1, height: 1 });
        return;
      }

      const containerRatio = cw / ch;
      const videoRatio = video.videoWidth / video.videoHeight;
      let rw = cw;
      let rh = ch;
      let rx = 0;
      let ry = 0;

      if (videoRatio > containerRatio) {
        rw = cw;
        rh = cw / videoRatio;
        ry = (ch - rh) / 2;
      } else {
        rh = ch;
        rw = ch * videoRatio;
        rx = (cw - rw) / 2;
      }

      setVideoBox({
        left: rx / cw,
        top: ry / ch,
        width: rw / cw,
        height: rh / ch,
      });
    };

    updateVideoBox();
    const video = videoRef.current;
    video?.addEventListener('loadedmetadata', updateVideoBox);
    video?.addEventListener('loadeddata', updateVideoBox);
    video?.addEventListener('playing', updateVideoBox);
    video?.addEventListener('resize', updateVideoBox);
    window.addEventListener('resize', updateVideoBox);
    const timer = window.setInterval(updateVideoBox, 800);
    return () => {
      video?.removeEventListener('loadedmetadata', updateVideoBox);
      video?.removeEventListener('loadeddata', updateVideoBox);
      video?.removeEventListener('playing', updateVideoBox);
      video?.removeEventListener('resize', updateVideoBox);
      window.removeEventListener('resize', updateVideoBox);
      window.clearInterval(timer);
    };
  }, [hasStream, videoRef]);

  const handlePointerDown = (e: React.PointerEvent, roi: RoiBox) => {
    e.stopPropagation();
    setSelectedRoiId(roi.id);
    setDragging({
      id: roi.id,
      startX: e.clientX,
      startY: e.clientY,
      origX: roi.x,
      origY: roi.y,
    });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragging || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const activeW = rect.width * videoBox.width;
    const activeH = rect.height * videoBox.height;
    if (activeW <= 0 || activeH <= 0) return;

    const dx = (e.clientX - dragging.startX) / activeW;
    const dy = (e.clientY - dragging.startY) / activeH;

    onChangeRois(
      rois.map((r) => {
        if (r.id !== dragging.id) return r;
        const nx = Math.max(0, Math.min(1 - r.w, dragging.origX + dx));
        const ny = Math.max(0, Math.min(1 - r.h, dragging.origY + dy));
        return { ...r, x: Number(nx.toFixed(4)), y: Number(ny.toFixed(4)) };
      }),
    );
  };

  const handlePointerUp = () => {
    if (dragging) {
      setDragging(null);
      onForceScan?.();
    }
  };

  const updateSelectedSize = (field: 'w' | 'h', val: number) => {
    if (!selectedRoi) return;
    onChangeRois(
      rois.map((r) => (r.id === selectedRoi.id ? { ...r, [field]: val } : r)),
    );
  };

  return (
    <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sliders className="w-4 h-4 text-emerald-400" />
          <h3 className="text-sm font-semibold text-slate-100">
            Calibrazione Aree Tavolo (ROI)
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasStream && onForceScan && (
            <button
              type="button"
              onClick={onForceScan}
              className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold transition"
            >
              <ScanSearch className="w-3.5 h-3.5" />
              Rileggi Tutto Ora
            </button>
          )}
          <button
            type="button"
            onClick={onResetRois}
            className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Ripristina Preset 6-Max
          </button>
        </div>
      </div>

      {/* Visual Preset Save / Load / Export / Import Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-950/75 border border-slate-800 rounded-xl p-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-slate-300">Preset Visivi Salvati:</span>
          <select
            value={activePresetId ?? ''}
            onChange={(e) => {
              if (e.target.value) onLoadPreset(e.target.value);
            }}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 min-w-[170px]"
          >
            <option value="">-- Seleziona preset --</option>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {activePresetId && (
            <button
              type="button"
              onClick={() => onDeletePreset(activePresetId)}
              className="p-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-400 hover:text-rose-400 hover:border-rose-500/40 transition"
              title="Elimina preset selezionato"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
            placeholder="Nome tavolo (es. PokerStars 6max)"
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 placeholder:text-slate-500 w-48"
          />
          <button
            type="button"
            onClick={() => {
              const name = presetName.trim() || `Tavolo ${presets.length + 1}`;
              onSavePreset(name);
              setPresetName('');
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold transition"
          >
            <Save className="w-3.5 h-3.5" />
            Salva Preset
          </button>

          <button
            type="button"
            onClick={() => {
              const payload = JSON.stringify({ rois, exportedAt: Date.now() }, null, 2);
              const blob = new Blob([payload], { type: 'application/json' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `poker-preset-${new Date().toISOString().slice(0, 10)}.json`;
              a.click();
              URL.revokeObjectURL(url);
            }}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="Esporta preset su file JSON"
          >
            <Download className="w-3.5 h-3.5" />
            Esporta
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="Importa preset da file JSON"
          >
            <Upload className="w-3.5 h-3.5" />
            Importa
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              file.text().then((txt) => onImportPresetJson(txt));
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {/* Video / Calibration Surface */}
      <div
        ref={containerRef}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        className="relative w-full aspect-video bg-slate-950 rounded-xl border border-slate-800 overflow-hidden select-none"
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`w-full h-full object-contain ${hasStream ? 'block' : 'hidden'}`}
        />

        {!hasStream && (
          <div className="absolute top-3 left-0 right-0 flex flex-col items-center justify-center text-center px-4 text-slate-500 text-xs pointer-events-none">
            <p className="font-medium text-slate-400">
              Nessuno schermo condiviso attivo — trascina i riquadri per pre-calibrare il layout 6-max
            </p>
          </div>
        )}

        {/* Exact Video Coordinate Plane so ROIs match video pixels 1:1 regardless of aspect ratio */}
        <div
          style={{
            left: `${videoBox.left * 100}%`,
            top: `${videoBox.top * 100}%`,
            width: `${videoBox.width * 100}%`,
            height: `${videoBox.height * 100}%`,
          }}
          className="absolute"
        >
          {rois.map((roi) => {
            const isSelected = roi.id === selectedRoi?.id;
            return (
              <div
                key={roi.id}
                onPointerDown={(e) => handlePointerDown(e, roi)}
                style={{
                  left: `${roi.x * 100}%`,
                  top: `${roi.y * 100}%`,
                  width: `${roi.w * 100}%`,
                  height: `${roi.h * 100}%`,
                }}
                className={`absolute border-2 rounded cursor-move flex items-start justify-start p-0.5 text-[9px] font-bold leading-tight overflow-hidden ${
                  CATEGORY_COLOR[roi.category]
                } ${isSelected ? 'ring-2 ring-white z-20' : 'z-10 opacity-85 hover:opacity-100'}`}
              >
                <span className="bg-slate-950/80 px-1 rounded truncate">{roi.label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Fine-tuning controls for selected ROI */}
      {selectedRoi && (
        <div className="flex flex-wrap items-center gap-4 bg-slate-950/70 border border-slate-800 rounded-xl p-3 text-xs">
          <div className="font-semibold text-slate-200 min-w-[140px]">
            Selezionato: <span className="text-emerald-400">{selectedRoi.label}</span>
          </div>
          <label className="flex items-center gap-2 text-slate-400">
            Larghezza
            <input
              type="range"
              min={0.02}
              max={0.25}
              step={0.002}
              value={selectedRoi.w}
              onChange={(e) => updateSelectedSize('w', parseFloat(e.target.value))}
              className="accent-emerald-500"
            />
          </label>
          <label className="flex items-center gap-2 text-slate-400">
            Altezza
            <input
              type="range"
              min={0.02}
              max={0.20}
              step={0.002}
              value={selectedRoi.h}
              onChange={(e) => updateSelectedSize('h', parseFloat(e.target.value))}
              className="accent-emerald-500"
            />
          </label>
        </div>
      )}

      {/* OCR Diagnostic Strip showing exactly what the reader sees in each card ROI */}
      {cardDebugs.length > 0 && (
        <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3 space-y-2">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Diagnostica Lettura Carte (Crop Binarizzato → OCR)
          </div>
          <div className="flex flex-wrap gap-2">
            {cardDebugs.map((dbg) => (
              <div
                key={dbg.roiId}
                className="flex items-center gap-2 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs"
              >
                {dbg.previewDataUrl && (
                  <img
                    src={dbg.previewDataUrl}
                    alt={dbg.label}
                    className="w-7 h-7 object-contain rounded bg-white border border-slate-700"
                  />
                )}
                <div>
                  <div className="font-semibold text-slate-200">{dbg.label}</div>
                  <div className="text-[11px] text-slate-400">
                    {!dbg.hasCard
                      ? 'Vuota'
                      : dbg.detectedCard
                        ? `Letta: ${dbg.detectedCard.rank}${dbg.detectedCard.suit} (raw="${dbg.rawRankText}", ${dbg.confidence}%)`
                        : `Non letta (raw="${dbg.rawRankText}")`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
