import React, { useState } from 'react';
import { Card, Rank, Suit } from '../types/poker';
import { RANKS, SUITS, SUIT_SYMBOL } from '../engine/cards';
import { X } from 'lucide-react';

interface CardPickerModalProps {
  title: string;
  currentCard: Card | null;
  usedCards: Card[];
  onSelect: (card: Card | null) => void;
  onClose: () => void;
}

export const CardPickerModal: React.FC<CardPickerModalProps> = ({
  title,
  currentCard,
  usedCards,
  onSelect,
  onClose,
}) => {
  const [selectedSuit, setSelectedSuit] = useState<Suit>(currentCard?.suit ?? 's');
  const usedKeys = new Set(usedCards.map((c) => `${c.rank}${c.suit}`));

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md p-5 shadow-2xl">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-semibold text-slate-100">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-4 gap-2 mb-4">
          {SUITS.map((suit) => {
            const active = selectedSuit === suit;
            const suitColor =
              suit === 'h'
                ? 'text-rose-400'
                : suit === 'd'
                  ? 'text-sky-400'
                  : suit === 'c'
                    ? 'text-emerald-400'
                    : 'text-slate-200';
            return (
              <button
                key={suit}
                type="button"
                onClick={() => setSelectedSuit(suit)}
                className={`py-2.5 rounded-xl border font-bold text-xl transition ${
                  active
                    ? 'bg-slate-800 border-emerald-500 shadow-inner'
                    : 'bg-slate-950/60 border-slate-800 hover:border-slate-600'
                } ${suitColor}`}
              >
                {SUIT_SYMBOL[suit]}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-5 gap-2 mb-4">
          {[...RANKS].reverse().map((rank: Rank) => {
            const key = `${rank}${selectedSuit}`;
            const isCurrent = currentCard?.rank === rank && currentCard?.suit === selectedSuit;
            const isUsed = usedKeys.has(key) && !isCurrent;
            return (
              <button
                key={rank}
                type="button"
                disabled={isUsed}
                onClick={() => {
                  onSelect({ rank, suit: selectedSuit });
                  onClose();
                }}
                className={`py-2.5 rounded-lg font-bold text-sm border transition ${
                  isCurrent
                    ? 'bg-emerald-600 text-white border-emerald-400'
                    : isUsed
                      ? 'bg-slate-950 text-slate-600 border-slate-900 cursor-not-allowed'
                      : 'bg-slate-800 text-slate-100 border-slate-700 hover:border-emerald-500'
                }`}
              >
                {rank === 'T' ? '10' : rank}
              </button>
            );
          })}
        </div>

        <div className="flex justify-between items-center pt-2 border-t border-slate-800">
          <button
            type="button"
            onClick={() => {
              onSelect(null);
              onClose();
            }}
            className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:bg-rose-950 hover:text-rose-300 transition"
          >
            Rimuovi carta
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 transition"
          >
            Annulla
          </button>
        </div>
      </div>
    </div>
  );
};
