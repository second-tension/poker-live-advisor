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

const SUIT_LABEL_IT: Record<Suit, string> = {
  s: 'Picche',
  h: 'Cuori',
  d: 'Quadri',
  c: 'Fiori',
};

export const CardPickerModal: React.FC<CardPickerModalProps> = ({
  title,
  currentCard,
  usedCards,
  onSelect,
  onClose,
}) => {
  const [quickSuit, setQuickSuit] = useState<Suit>(currentCard?.suit ?? 's');
  const [selectedRank, setSelectedRank] = useState<Rank | null>(currentCard?.rank ?? null);
  const usedKeys = new Set(usedCards.map((c) => `${c.rank}${c.suit}`));

  const commitCard = (rank: Rank, suit: Suit) => {
    const key = `${rank}${suit}`;
    const isCurrent = currentCard?.rank === rank && currentCard?.suit === suit;
    if (usedKeys.has(key) && !isCurrent) return;
    onSelect({ rank, suit });
    onClose();
  };

  // Keyboard shortcuts on PC: A,K,Q,J,T/0,9..2 + S/H/D/C or 1-4 to pick in < 0.5s without moving mouse!
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toUpperCase();
      if (k === 'ESCAPE') {
        onClose();
        return;
      }
      if (k === 'BACKSPACE' || k === 'DELETE') {
        onSelect(null);
        onClose();
        return;
      }
      if (k === 'S') {
        if (selectedRank) commitCard(selectedRank, 's');
        else setQuickSuit('s');
        return;
      }
      if (k === 'H') {
        if (selectedRank) commitCard(selectedRank, 'h');
        else setQuickSuit('h');
        return;
      }
      if (k === 'D') {
        if (selectedRank) commitCard(selectedRank, 'd');
        else setQuickSuit('d');
        return;
      }
      if (k === 'C') {
        if (selectedRank) commitCard(selectedRank, 'c');
        else setQuickSuit('c');
        return;
      }
      const mappedRank: Rank | null =
        k === '0' || k === 'T'
          ? 'T'
          : (RANKS.includes(k as Rank) ? (k as Rank) : null);
      if (mappedRank) {
        setSelectedRank(mappedRank);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const selectedSuit = quickSuit;
  const setSelectedSuit = (suit: Suit) => {
    setQuickSuit(suit);
    // 1-tap suit flip when editing an existing card whose rank is already right (2-color deck red/black)!
    if (currentCard && selectedRank === currentCard.rank && suit !== currentCard.suit) {
      commitCard(selectedRank, suit);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-semibold text-slate-100">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-[11px] text-slate-400 mb-2">
          1) Scegli il seme{selectedRank ? ` (o clicca "Conferma" per cambiare solo il seme di ${selectedRank === 'T' ? '10' : selectedRank})` : ''}:
        </p>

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
                : 'text-slate-100';
        return (
          <button
            key={suit}
            type="button"
            onClick={() => setSelectedSuit(suit)}
            className={`py-2 px-1 rounded-xl border font-bold transition flex flex-col items-center justify-center cursor-pointer ${
              active
                ? 'bg-slate-800 border-emerald-400 ring-2 ring-emerald-500/40 shadow-inner'
                : 'bg-slate-950/60 border-slate-800 hover:border-slate-500'
            } ${suitColor}`}
          >
            <span className="text-2xl leading-none">{SUIT_SYMBOL[suit]}</span>
            <span className="text-[10px] font-medium mt-1 text-slate-300">{SUIT_LABEL_IT[suit]}</span>
          </button>
        );
      })}
        </div>

        {selectedRank && (
          <button
            type="button"
            disabled={
              usedKeys.has(`${selectedRank}${selectedSuit}`) &&
              !(currentCard?.rank === selectedRank && currentCard?.suit === selectedSuit)
            }
            onClick={() => commitCard(selectedRank, selectedSuit)}
            className="w-full mb-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-bold text-sm transition cursor-pointer"
          >
            Conferma {selectedRank === 'T' ? '10' : selectedRank} {SUIT_SYMBOL[selectedSuit]} ({SUIT_LABEL_IT[selectedSuit]})
          </button>
        )}

        <p className="text-[11px] text-slate-400 mb-2">2) Oppure scegli il valore:</p>

        <div className="grid grid-cols-5 gap-2 mb-4">
          {[...RANKS].reverse().map((rank: Rank) => {
            const key = `${rank}${selectedSuit}`;
            const isCurrent = currentCard?.rank === rank && currentCard?.suit === selectedSuit;
            const isSelectedRank = selectedRank === rank;
            const isUsed = usedKeys.has(key) && !isCurrent;
            return (
              <button
                key={rank}
                type="button"
                disabled={isUsed}
                onClick={() => {
                  setSelectedRank(rank);
                  commitCard(rank, selectedSuit);
                }}
                className={`py-2.5 rounded-lg font-bold text-sm border transition cursor-pointer ${
                  isCurrent
                    ? 'bg-emerald-600 text-white border-emerald-400'
                    : isSelectedRank
                      ? 'bg-slate-700 text-white border-emerald-400'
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
            className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:bg-rose-950 hover:text-rose-300 transition cursor-pointer"
          >
            Rimuovi carta
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 transition cursor-pointer"
          >
            Annulla
          </button>
        </div>
      </div>
    </div>
  );
};
