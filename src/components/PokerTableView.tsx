import React from 'react';
import { Card, TableSnapshot } from '../types/poker';
import { CardBadge } from './CardBadge';

interface PokerTableViewProps {
  snapshot: TableSnapshot | null;
  fourColorDeck: boolean;
  onEditHeroCard: (idx: number) => void;
  onEditBoardCard: (idx: number) => void;
}

const SEAT_COORDS = [
  'bottom-2 left-1/2 -translate-x-1/2', // Seat 0 (Hero)
  'bottom-14 left-3', // Seat 1
  'top-14 left-3', // Seat 2
  'top-2 left-1/2 -translate-x-1/2', // Seat 3
  'top-14 right-3', // Seat 4
  'bottom-14 right-3', // Seat 5
];

export const PokerTableView: React.FC<PokerTableViewProps> = ({
  snapshot,
  fourColorDeck,
  onEditHeroCard,
  onEditBoardCard,
}) => {
  const heroCards: (Card | null)[] = [
    snapshot?.heroCards[0] ?? null,
    snapshot?.heroCards[1] ?? null,
  ];
  const boardCards: (Card | null)[] = Array.from(
    { length: 5 },
    (_, i) => snapshot?.boardCards[i] ?? null,
  );

  return (
    <div className="relative w-full h-[360px] rounded-[28px] bg-slate-900 border border-slate-800 p-4 overflow-hidden select-none">
      {/* Hint for manual card correction */}
      <div className="absolute top-2.5 right-3 z-30 text-[10px] text-slate-400 bg-slate-950/80 border border-slate-800 rounded-full px-2.5 py-0.5 pointer-events-none">
        Clicca una carta per correggerla
      </div>
      {/* Felt */}
      <div className="absolute inset-8 rounded-[140px] bg-gradient-to-b from-emerald-900/75 to-emerald-950/90 border-[6px] border-amber-950/80 shadow-[inset_0_0_50px_rgba(0,0,0,0.65)] pointer-events-none" />

      {/* Center Pot + Board */}
      <div className="relative z-30 h-full flex flex-col items-center justify-center">
        <div className="mb-2 px-3.5 py-1 rounded-full bg-slate-950/85 border border-amber-500/40 text-amber-300 text-xs font-bold shadow">
          POT: {snapshot ? `€${snapshot.pot.toFixed(2)}` : '€0.00'}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          {boardCards.map((c, idx) => (
            <CardBadge
              key={idx}
              card={c}
              size="md"
              fourColor={fourColorDeck}
              placeholder={idx < 3 ? `F${idx + 1}` : idx === 3 ? 'T' : 'R'}
              onClick={() => onEditBoardCard(idx)}
            />
          ))}
        </div>

        {/* Hero Hole Cards */}
        <div className="mt-4 flex items-center gap-2">
          {heroCards.map((c, idx) => (
            <CardBadge
              key={idx}
              card={c}
              size="md"
              fourColor={fourColorDeck}
              placeholder={`H${idx + 1}`}
              onClick={() => onEditHeroCard(idx)}
            />
          ))}
        </div>

        {/* Bottom PokerStars Action Bar Status */}
        {snapshot?.source === 'screen' && snapshot.actionBar && (
          <div className="mt-2 flex items-center gap-1.5 text-[10px]">
            {!snapshot.actionBar.hasTurn ? (
              <span className="px-2 py-0.5 rounded bg-slate-950/80 border border-slate-800 text-slate-400">
                {snapshot.actionBar.isBlack ? 'Attesa turno Hero (barra nera)' : 'In attesa turno Hero'}
              </span>
            ) : (
              <>
                {snapshot.actionBar.canFold && (
                  <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/40 text-rose-200 font-semibold">
                    Fold
                  </span>
                )}
                {snapshot.actionBar.canCheck && (
                  <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/40 text-rose-200 font-semibold">
                    Check
                  </span>
                )}
                {snapshot.actionBar.callAmount !== null && (
                  <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/40 text-rose-200 font-semibold">
                    Call €{snapshot.actionBar.callAmount.toFixed(2)}
                  </span>
                )}
                {snapshot.actionBar.betAction && (
                  <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/40 text-rose-200 font-semibold uppercase">
                    {snapshot.actionBar.betAction}
                    {snapshot.actionBar.betAmount !== null ? ` €${snapshot.actionBar.betAmount.toFixed(2)}` : ''}
                  </span>
                )}
                {!snapshot.actionBar.canFold &&
                  !snapshot.actionBar.canCheck &&
                  snapshot.actionBar.callAmount === null &&
                  !snapshot.actionBar.betAction && (
                    <span className="px-2 py-0.5 rounded bg-amber-950/80 border border-amber-500/40 text-amber-200 font-semibold">
                      Bottoni rossi rilevati{snapshot.actionBar.labels.length > 0 ? `: ${snapshot.actionBar.labels.join(' · ')}` : ''}
                    </span>
                  )}
              </>
            )}
          </div>
        )}
      </div>

      {/* 6 Seats */}
      {snapshot?.seats.map((seat, idx) => {
        const posClass = SEAT_COORDS[idx] ?? SEAT_COORDS[0];
        return (
          <div
            key={seat.seatIndex}
            className={`absolute z-20 pointer-events-none ${posClass} min-w-[116px] max-w-[138px] rounded-xl px-2.5 py-1.5 border text-xs transition ${
              !seat.inHand
                ? 'bg-slate-950/60 border-slate-800/70 opacity-45'
                : seat.isActiveTurn
                  ? 'bg-slate-900/95 border-emerald-400 shadow-[0_0_12px_rgba(16,185,129,0.35)]'
                  : seat.isHero
                    ? 'bg-slate-900/95 border-sky-500/60'
                    : 'bg-slate-900/90 border-slate-700'
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="font-semibold text-slate-100 truncate">
                {seat.name}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                {seat.isDealer && (
                  <span className="w-4 h-4 rounded-full bg-amber-400 text-slate-950 font-black text-[10px] flex items-center justify-center">
                    D
                  </span>
                )}
                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-bold text-slate-300">
                  {seat.position}
                </span>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 mt-0.5 text-[11px]">
              <span className="text-slate-400">
                {seat.lastAction === 'allin' ? 'ALL-IN' : `€${seat.stack.toFixed(2)}`}
              </span>
              {seat.lastAction && seat.lastAction !== 'post' ? (
                <span
                  className={`font-bold uppercase ${
                    seat.lastAction === 'allin'
                      ? 'text-rose-400'
                      : seat.lastAction === 'raise' || seat.lastAction === 'bet'
                        ? 'text-emerald-400'
                        : 'text-amber-300'
                  }`}
                >
                  {seat.lastAction}
                  {seat.bet > 0 ? ` €${seat.bet.toFixed(2)}` : ''}
                </span>
              ) : (
                seat.bet > 0 && (
                  <span className="text-amber-300 font-semibold">
                    Bet €{seat.bet.toFixed(2)}
                  </span>
                )
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};
