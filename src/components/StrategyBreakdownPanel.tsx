import React from 'react';
import { OperationalAdvice, StrategyMode, Street } from '../types/poker';
import { Activity, CheckCircle2, Compass, Layers, Sparkles, TrendingUp } from 'lucide-react';

interface StrategyBreakdownPanelProps {
  advice: OperationalAdvice | null;
  street: Street;
  strategyMode: StrategyMode;
}

export const StrategyBreakdownPanel: React.FC<StrategyBreakdownPanelProps> = ({
  advice,
  street,
  strategyMode,
}) => {
  if (!advice) {
    return (
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 flex items-center gap-3 text-slate-400">
        <Compass className="w-5 h-5 text-slate-500 shrink-0" />
        <div className="text-xs">
          Qui appariranno in tempo reale la <span className="text-slate-200 font-semibold">strategia applicata</span> (es. Value Bet, Semi-Bluff, Progetto Scala/Colore, Coppia, C-Bet, Implied Odds) e l&apos;analisi dettagliata della mano.
        </div>
      </div>
    );
  }

  // Derive concise tactical strategy tags (Bluff / Semi-Bluff, Progetto Scala/Colore, Coppie, Valore, Pot Control, ecc.)
  const tags: Array<{ label: string; tone: 'emerald' | 'sky' | 'amber' | 'rose' | 'indigo' }> = [];
  const lowerHeadline = advice.headline.toLowerCase();
  const lowerSizing = advice.sizingLabel.toLowerCase();
  const lowerStrength = advice.handStrength.toLowerCase();

  if (lowerSizing.includes('semi-bluff') || lowerHeadline.includes('semi-bluff')) {
    tags.push({ label: 'Semi-Bluff Aggressivo', tone: 'amber' });
  } else if (lowerSizing.includes('probe bluff')) {
    tags.push({ label: 'Probe Bluff su Check Avversario', tone: 'amber' });
  } else if (lowerSizing.includes('c-bet') || lowerSizing.includes('stab')) {
    tags.push({ label: lowerSizing.includes('stab') ? 'Stab / Bluff in Posizione' : 'Continuation Bet (Pressione)', tone: 'amber' });
  } else if (advice.action === 'BET' || advice.action === 'RAISE' || advice.action === 'ALL-IN') {
    if (lowerSizing.includes('thin value')) {
      tags.push({ label: 'Thin Value Bet', tone: 'emerald' });
    } else if (lowerSizing.includes('squeeze')) {
      tags.push({ label: 'Squeeze Preflop (Dead Money)', tone: 'amber' });
    } else if (lowerSizing.includes('3-bet light')) {
      tags.push({ label: '3-Bet Light con Blocker', tone: 'amber' });
    } else if (lowerSizing.includes('3-bet') || lowerSizing.includes('4-bet')) {
      tags.push({ label: lowerSizing.includes('4-bet') ? '4-Bet Valore' : '3-Bet Aggressiva', tone: 'emerald' });
    } else if (lowerSizing.includes('iso-raise')) {
      tags.push({ label: 'Iso-Raise vs Limper', tone: 'emerald' });
    } else if (lowerSizing.includes('steal') || lowerSizing.includes('speculativa')) {
      tags.push({ label: 'Steal / Apertura Speculativa', tone: 'amber' });
    } else {
      tags.push({ label: 'Value Bet / Protezione', tone: 'emerald' });
    }
  } else if (advice.action === 'CALL') {
    if (lowerSizing.includes('float') || lowerSizing.includes('implied')) {
      tags.push({ label: 'Float / Implied Odds', tone: 'sky' });
    } else {
      tags.push({ label: 'Call / Difesa Range', tone: 'sky' });
    }
  } else if (advice.action === 'CHECK') {
    tags.push({ label: 'Pot Control / Realizza Equity', tone: 'indigo' });
  } else if (advice.action === 'FOLD') {
    tags.push({ label: 'Fold Disciplinato (-EV)', tone: 'rose' });
  }

  if (advice.draws) {
    if (advice.draws.flushDraw) tags.push({ label: 'Progetto Colore', tone: 'sky' });
    if (advice.draws.oesd) tags.push({ label: 'Progetto Scala Bilaterale (OESD)', tone: 'amber' });
    else if (advice.draws.gutshot) tags.push({ label: 'Progetto Scala Incastro (Gutshot)', tone: 'amber' });
  }

  if (lowerStrength.includes('coppia') || lowerStrength.includes('pair') || lowerStrength.includes('pocket')) {
    tags.push({ label: advice.handStrength, tone: 'emerald' });
  } else if (lowerStrength.includes('colore') || lowerStrength.includes('scala') || lowerStrength.includes('tris') || lowerStrength.includes('full')) {
    tags.push({ label: `Punto Chiuso: ${advice.handStrength}`, tone: 'emerald' });
  } else if (lowerStrength.includes('suited')) {
    tags.push({ label: 'Mano Suited (Progetto Colore)', tone: 'indigo' });
  }

  tags.push({
    label: advice.inPosition ? 'In Posizione (IP)' : 'Fuori Posizione (OOP)',
    tone: advice.inPosition ? 'emerald' : 'indigo',
  });

  const toneClass: Record<'emerald' | 'sky' | 'amber' | 'rose' | 'indigo', string> = {
    emerald: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
    sky: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
    amber: 'bg-amber-500/15 border-amber-500/40 text-amber-300',
    rose: 'bg-rose-500/15 border-rose-500/40 text-rose-300',
    indigo: 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300',
  };

  return (
    <section className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-amber-400" />
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
            Strategia in Uso &amp; Analisi della Mano
          </h2>
          <span
            className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full border ${
              strategyMode === 'speculative_fast'
                ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                : strategyMode === 'speculative'
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
            }`}
          >
            Modalità{' '}
            {strategyMode === 'speculative_fast'
              ? 'Speculativa Fast'
              : strategyMode === 'speculative'
                ? 'Speculativa'
                : 'Standard'}
          </span>
          <span className="text-[11px] font-semibold uppercase px-2 py-0.5 rounded-full bg-slate-800 text-slate-300">
            {street} • {advice.potType}
          </span>
        </div>
      </div>

      {/* Tactical Strategy Pills (Bluff, Progetto Scala, Coppie, Value, ecc.) */}
      <div className="flex flex-wrap gap-2">
        {tags.map((t, idx) => (
          <span
            key={idx}
            className={`inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full border ${toneClass[t.tone]}`}
          >
            <Layers className="w-3 h-3 opacity-80" />
            {t.label}
          </span>
        ))}
      </div>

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
                Progetti &amp; Outs ({advice.draws.outs} outs)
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

      {/* Contextual Table Dynamics + Reasoning Bullets */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
        <div className="lg:col-span-5 bg-slate-950/60 border border-slate-800 rounded-xl p-3 text-xs text-slate-300">
          <div className="font-semibold text-slate-200 mb-1">Dinamica Tavolo</div>
          {advice.tableDynamics}
        </div>
        <div className="lg:col-span-7 space-y-1.5">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Perché questa giocata
          </div>
          <ul className="space-y-1.5">
            {advice.reasoning.map((line, i) => (
              <li key={i} className="flex items-start gap-2 text-sm text-slate-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
};
