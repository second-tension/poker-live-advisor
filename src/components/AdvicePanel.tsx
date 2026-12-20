import React from 'react';
import { OperationalAdvice, Street } from '../types/poker';
import { Activity, AlertTriangle, CheckCircle2, Compass, Shield, TrendingUp } from 'lucide-react';

interface AdvicePanelProps {
  advice: OperationalAdvice | null;
  street: Street;
  handNumber: number;
  heroHasTurn?: boolean;
  compact?: boolean;
}

export const AdvicePanel: React.FC<AdvicePanelProps> = ({
  advice,
  street,
  handNumber,
  heroHasTurn,
  compact = false,
}) => {
  if (!advice) {
    return (
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 flex flex-col items-center justify-center text-center min-h-[110px]">
        <Compass className="w-7 h-7 text-slate-600 mb-2" />
        <h3 className="text-sm font-semibold text-slate-200">Indicazione Operativa in Attesa</h3>
        <p className="text-xs text-slate-400 mt-1 max-w-sm">
          Premi <span className="text-emerald-400 font-semibold">Play</span> in alto e condividi la finestra del tavolo per ricevere le azioni in tempo reale.
        </p>
      </div>
    );
  }

  const badgeStyle = (() => {
    switch (advice.action) {
      case 'RAISE':
      case 'BET':
      case 'ALL-IN':
        return 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300';
      case 'CALL':
        return 'bg-sky-500/15 border-sky-500/50 text-sky-300';
      case 'CHECK':
        return 'bg-amber-500/15 border-amber-500/50 text-amber-300';
      case 'FOLD':
        return 'bg-rose-500/15 border-rose-500/50 text-rose-300';
      case 'WAIT':
        return 'bg-slate-800/70 border-slate-600/60 text-slate-300';
    }
  })();

  const confidenceColor =
    advice.confidence === 'Alta'
      ? 'text-emerald-400'
      : advice.confidence === 'Media'
        ? 'text-amber-400'
        : 'text-slate-400';

  return (
    <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider px-2.5 py-1 rounded-full bg-slate-800 text-slate-300">
            Mano #{handNumber || 1}
          </span>
          <span className="text-xs font-semibold uppercase tracking-wider px-2.5 py-1 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
            {street}
          </span>
          <span className="text-xs font-medium px-2.5 py-1 rounded-full bg-slate-800/80 text-slate-300">
            {advice.potType}
          </span>
          {heroHasTurn !== undefined && (
            <span
              className={`text-xs font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border ${
                heroHasTurn
                  ? 'bg-rose-500/20 text-rose-300 border-rose-500/50 animate-pulse'
                  : 'bg-slate-900 text-slate-400 border-slate-700'
              }`}
            >
              {heroHasTurn ? 'TUO TURNO' : 'Attesa turno'}
            </span>
          )}
        </div>
        <div className="text-xs flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5 text-slate-400" />
          <span className="text-slate-400">Confidenza:</span>
          <span className={`font-semibold ${confidenceColor}`}>{advice.confidence}</span>
        </div>
      </div>

      {/* Main Action Callout — ultra-clear practical command (BET / CHECK / CALL / RAISE / FOLD) */}
      <div className={`border-2 rounded-xl p-4 shadow-lg ${badgeStyle}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="px-3.5 py-2 rounded-xl bg-slate-950/70 border border-current text-2xl sm:text-3xl font-black tracking-wide">
              {advice.action}
            </span>
            <div>
              <div className="text-[11px] uppercase tracking-widest opacity-80 font-semibold">
                Indicazione Operativa
              </div>
              <div className="text-xl sm:text-2xl font-extrabold tracking-tight mt-0.5">
                {advice.headline}
              </div>
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs opacity-80">Forza Mano</div>
            <div className="text-sm font-bold">{advice.handStrength}</div>
          </div>
        </div>
      </div>

      {!compact && (
        <>
          {/* Key Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="bg-slate-950/70 border border-slate-800/90 rounded-xl p-3">
          <div className="text-[11px] text-slate-400 uppercase tracking-wide">Equity vs Range</div>
          <div className="text-lg font-bold text-emerald-400 mt-0.5">{advice.equityPct}%</div>
        </div>
        <div className="bg-slate-950/70 border border-slate-800/90 rounded-xl p-3">
          <div className="text-[11px] text-slate-400 uppercase tracking-wide">Pot Odds</div>
          <div className="text-lg font-bold text-slate-100 mt-0.5">
            {advice.potOddsPct > 0 ? `${advice.potOddsPct}%` : 'Free'}
          </div>
        </div>
        <div className="bg-slate-950/70 border border-slate-800/90 rounded-xl p-3">
          <div className="text-[11px] text-slate-400 uppercase tracking-wide">SPR Effettivo</div>
          <div className="text-lg font-bold text-slate-100 mt-0.5">{advice.spr}</div>
        </div>
        <div className="bg-slate-950/70 border border-slate-800/90 rounded-xl p-3">
          <div className="text-[11px] text-slate-400 uppercase tracking-wide">EV Stimato</div>
          <div
            className={`text-lg font-bold mt-0.5 ${
              (advice.evEstimateEur ?? advice.evEstimateBB) >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {advice.evEstimateEur !== undefined
              ? `${advice.evEstimateEur >= 0 ? '+' : '-'}€${Math.abs(advice.evEstimateEur).toFixed(2)}`
              : `${advice.evEstimateBB >= 0 ? `+${advice.evEstimateBB}` : advice.evEstimateBB} BB`}
          </div>
        </div>
      </div>

      {/* Board Texture & Draws */}
      {(advice.boardTexture || (advice.draws && advice.draws.labels.length > 0)) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          {advice.boardTexture && (
            <div className="bg-slate-950/50 border border-slate-800 rounded-xl p-3">
              <div className="text-slate-400 font-semibold mb-1 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-amber-400" />
                Texture Board
              </div>
              <div className="text-slate-200">{advice.boardTexture.summary}</div>
            </div>
          )}
          {advice.draws && (
            <div className="bg-slate-950/50 border border-slate-800 rounded-xl p-3">
              <div className="text-slate-400 font-semibold mb-1 flex items-center gap-1.5">
                <TrendingUp className="w-3.5 h-3.5 text-sky-400" />
                Progetti & Outs ({advice.draws.outs} outs)
              </div>
              <div className="text-slate-200">
                {advice.draws.labels.length > 0
                  ? advice.draws.labels.join(' • ')
                  : 'Nessun progetto attivo'}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Contextual Table Dynamics */}
      <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3 text-xs text-slate-300">
        <span className="font-semibold text-slate-200">Dinamica Tavolo: </span>
        {advice.tableDynamics}
      </div>

      {/* Reasoning Bullets */}
      <div className="space-y-1.5">
        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Analisi Contestuale
        </div>
        <ul className="space-y-1.5">
          {advice.reasoning.map((line, i) => (
            <li key={i} className="flex items-start gap-2 text-sm text-slate-200">
              {advice.action === 'FOLD' ? (
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              )}
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </div>
        </>
      )}
    </div>
  );
};
