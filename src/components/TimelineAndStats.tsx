import React from 'react';
import { OpponentStats, PlayerActionEvent } from '../types/poker';
import { History, Users } from 'lucide-react';

interface TimelineAndStatsProps {
  actions: PlayerActionEvent[];
  opponentStats: OpponentStats[];
}

export const TimelineAndStats: React.FC<TimelineAndStatsProps> = ({
  actions,
  opponentStats,
}) => {
  const tagColor = (tag: OpponentStats['profileTag']) => {
    switch (tag) {
      case 'Nit':
        return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
      case 'TAG':
        return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
      case 'LAG':
        return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
      case 'Calling Station':
        return 'bg-purple-500/15 text-purple-300 border-purple-500/30';
      case 'Maniac':
        return 'bg-rose-500/15 text-rose-300 border-rose-500/30';
      default:
        return 'bg-slate-800 text-slate-400 border-slate-700';
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* Hand Action Timeline */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4">
        <div className="flex items-center gap-2 mb-3">
          <History className="w-4 h-4 text-sky-400" />
          <h3 className="text-sm font-semibold text-slate-100">
            Cronologia Azioni Mano Corrente
          </h3>
        </div>
        {actions.length === 0 ? (
          <div className="text-xs text-slate-500 py-6 text-center">
            Nessuna azione registrata in questa mano.
          </div>
        ) : (
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
            {actions.map((ev) => (
              <div
                key={ev.id}
                className="flex items-center justify-between text-xs bg-slate-950/60 border border-slate-800/80 rounded-lg px-3 py-2"
              >
                <div className="flex items-center gap-2">
                  <span className="uppercase text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                    {ev.street}
                  </span>
                  <span className="font-semibold text-slate-200">
                    {ev.playerName}
                  </span>
                  <span className="text-slate-500">({ev.position})</span>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`font-bold uppercase ${
                      ev.action === 'fold'
                        ? 'text-slate-500'
                        : ev.action === 'raise' || ev.action === 'bet' || ev.action === 'allin'
                          ? 'text-emerald-400'
                          : 'text-sky-400'
                    }`}
                  >
                    {ev.action}
                    {ev.amount > 0 ? ` €${ev.amount.toFixed(2)}` : ''}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Opponent Profiling Table */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4">
        <div className="flex items-center gap-2 mb-3">
          <Users className="w-4 h-4 text-amber-400" />
          <h3 className="text-sm font-semibold text-slate-100">
            Profilazione Giocatori nella Sessione
          </h3>
        </div>
        {opponentStats.length === 0 ? (
          <div className="text-xs text-slate-500 py-6 text-center">
            Avvia la sessione per tracciare VPIP, PFR e stile degli avversari.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-56 overflow-y-auto">
            <table className="w-full text-xs text-left">
              <thead>
                <tr className="text-slate-400 border-b border-slate-800">
                  <th className="pb-2 font-medium">Giocatore</th>
                  <th className="pb-2 font-medium">Mani</th>
                  <th className="pb-2 font-medium">VPIP</th>
                  <th className="pb-2 font-medium">PFR</th>
                  <th className="pb-2 font-medium">Profilo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {opponentStats.map((st) => {
                  const vpip =
                    st.handsObserved > 0
                      ? Math.round((st.vpipCount / st.handsObserved) * 100)
                      : 0;
                  const pfr =
                    st.handsObserved > 0
                      ? Math.round((st.pfrCount / st.handsObserved) * 100)
                      : 0;
                  return (
                    <tr key={st.seatIndex} className="text-slate-200">
                      <td className="py-2 font-medium">{st.name}</td>
                      <td className="py-2 text-slate-400">{st.handsObserved}</td>
                      <td className="py-2">{vpip}%</td>
                      <td className="py-2">{pfr}%</td>
                      <td className="py-2">
                        <span
                          className={`px-2 py-0.5 rounded-full border text-[10px] font-semibold ${tagColor(
                            st.profileTag,
                          )}`}
                        >
                          {st.profileTag}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
