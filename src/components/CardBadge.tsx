import React from 'react';
import { Card } from '../types/poker';
import { SUIT_SYMBOL } from '../engine/cards';

interface CardBadgeProps {
  card?: Card | null;
  size?: 'sm' | 'md' | 'lg';
  fourColor?: boolean;
  onClick?: () => void;
  placeholder?: string;
}

export const CardBadge: React.FC<CardBadgeProps> = ({
  card,
  size = 'md',
  fourColor = false,
  onClick,
  placeholder = '?',
}) => {
  const sizeClasses =
    size === 'sm'
      ? 'w-9 h-12 text-xs rounded-md'
      : size === 'lg'
        ? 'w-14 h-20 text-lg rounded-xl'
        : 'w-12 h-[68px] text-sm rounded-lg';

  if (!card) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`${sizeClasses} border border-dashed border-slate-700 bg-slate-900/70 text-slate-500 flex items-center justify-center font-semibold hover:border-emerald-500/60 transition`}
        title="Clicca per impostare o correggere la carta"
      >
        {placeholder}
      </button>
    );
  }

  const colorClass = (() => {
    if (card.suit === 'h') return 'text-rose-600';
    if (card.suit === 'd') return fourColor ? 'text-sky-600' : 'text-rose-600';
    if (card.suit === 'c') return fourColor ? 'text-emerald-600' : 'text-slate-900';
    return 'text-slate-900';
  })();

  return (
    <button
      type="button"
      onClick={onClick}
      className={`${sizeClasses} bg-white border border-slate-300 shadow-md flex flex-col items-center justify-center leading-none font-bold select-none hover:ring-2 hover:ring-emerald-400 transition cursor-pointer ${colorClass}`}
      title="Clicca per correggere manualmente"
    >
      <span className="text-[0.95em] leading-none">{card.rank === 'T' ? '10' : card.rank}</span>
      <span className="mt-0.5 text-[1.45em] leading-none">{SUIT_SYMBOL[card.suit]}</span>
    </button>
  );
};
