import React from 'react';
import { X, ArrowRight } from 'lucide-react';
import type { CoordinatorRevenueProgress } from '../types';

interface TargetSummaryPopupProps {
  isOpen: boolean;
  monthLabel: string;
  coordinators: CoordinatorRevenueProgress[];
  currentCoordUsername?: string | null;
  totalAchieved?: number;
  totalTarget?: number;
  onClose: () => void;
  onOpenWallet?: () => void;
}

function formatLacLabel(amount: number): string {
  const lacs = amount / 100000;
  const formatted = Number.isInteger(lacs) ? String(lacs) : lacs.toFixed(1);
  return `${formatted} Lac`;
}

export default function TargetSummaryPopup({
  isOpen,
  monthLabel,
  coordinators,
  currentCoordUsername,
  totalAchieved = 0,
  totalTarget = 0,
  onClose,
  onOpenWallet
}: TargetSummaryPopupProps) {
  const visibleCoordinators = (coordinators || []).filter((c) => {
    const cleanU = c.username.trim().toLowerCase();
    const roleUpper = String(c.role || '').trim().toUpperCase();
    return cleanU !== 'bishwo' && roleUpper !== 'BDM';
  });

  if (!isOpen || visibleCoordinators.length === 0) return null;

  const wasFiltered = visibleCoordinators.length !== coordinators.length;
  const effectiveAchieved = wasFiltered
    ? visibleCoordinators.reduce((sum, c) => sum + (Number(c.achievedAmount) || 0), 0)
    : totalAchieved;
  const effectiveTarget = wasFiltered
    ? visibleCoordinators.reduce((sum, c) => sum + (Number(c.monthlyTargetAmount) || 0), 0)
    : totalTarget;

  const overallPercent =
    effectiveTarget > 0 ? Math.min(100, Math.round((effectiveAchieved / effectiveTarget) * 100)) : 0;

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-xs flex items-center justify-center p-4 sm:p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`${monthLabel} Monthly Target Team Progress`}
    >
      <div
        className="w-full max-w-[1720px] bg-slate-900 border border-slate-750 rounded-2xl p-6 sm:p-8 shadow-2xl space-y-6 text-left animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header: Clean Title + Breathing Room + Small Top-Right Close Button */}
        <div className="flex items-start justify-between gap-4 pb-3">
          <div className="space-y-2">
            <h2 className="text-[1.6rem] sm:text-[1.9rem] leading-tight font-black tracking-wide text-slate-100 font-display">
              Monthly Target
            </h2>
            <p className="text-sm font-medium text-slate-400">
              {monthLabel} <span aria-hidden="true">·</span> Active Team Collection Progress
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close monthly target popup"
            title="Close"
            className="p-2 -mt-1 -mr-1 rounded-lg text-slate-500 hover:text-slate-100 hover:bg-slate-800 transition cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Team Progress Bars List (Minimal lines, clean spacing) */}
        <div className="space-y-2.5 max-h-[75vh] overflow-y-auto pr-0.5 pt-1">
          {visibleCoordinators.map((coord, index) => {
            const isSelf =
              Boolean(currentCoordUsername) &&
              coord.username.trim().toLowerCase() === currentCoordUsername?.trim().toLowerCase();
            const isTargetMet = coord.pendingToTargetAmount === 0;
            const pct = Math.min(100, Math.max(0, coord.progressPercent || 0));

            const barFillClass =
              isTargetMet || pct >= 90
                ? 'bg-gradient-to-r from-emerald-600 via-emerald-500 to-green-400'
                : pct >= 75
                  ? 'bg-gradient-to-r from-sky-500 via-teal-500 to-emerald-400'
                  : pct >= 55
                    ? 'bg-gradient-to-r from-indigo-600 via-sky-500 to-teal-400'
                    : 'bg-gradient-to-r from-indigo-600 via-sky-500 to-cyan-500';

            return (
              <div
                key={coord.username}
                className={`flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-4 px-4 py-3 sm:py-3.5 rounded-xl transition-colors ${
                  isSelf
                    ? 'bg-indigo-500/12 ring-1 ring-indigo-500/35'
                    : index % 2 === 0
                      ? 'bg-slate-850/60'
                      : 'bg-transparent'
                }`}
              >
                {/* Row Number + Coordinator Name */}
                <div className="flex items-center justify-between sm:justify-start gap-3 sm:w-48 shrink-0 min-w-0">
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      className={`w-5 text-right text-sm font-mono tabular-nums font-bold shrink-0 ${
                        isSelf ? 'text-indigo-400' : 'text-slate-500'
                      }`}
                    >
                      {index + 1}
                    </span>
                    <span
                      className="text-base sm:text-[1.0625rem] font-bold tracking-wide text-slate-100 truncate"
                      title={coord.displayName}
                    >
                      {coord.displayName}
                    </span>
                    {isSelf && (
                      <span className="text-xs font-semibold text-indigo-400 shrink-0">
                        (You)
                      </span>
                    )}
                  </div>

                  {/* Mobile-only Target Label */}
                  <span className="sm:hidden text-sm font-mono tabular-nums font-bold text-slate-200 shrink-0">
                    {formatLacLabel(coord.monthlyTargetAmount)}
                  </span>
                </div>

                {/* Wide Horizontal Progress Bar with % and Achieved Collection */}
                <div
                  className="relative flex-1 h-8 sm:h-9 rounded-full bg-slate-950 overflow-hidden flex items-center"
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${coord.displayName} monthly collection ${pct}%`}
                  title={`${coord.displayName}: ₹${coord.achievedAmount.toLocaleString('en-IN')} / ₹${coord.monthlyTargetAmount.toLocaleString('en-IN')} (${pct}%)`}
                >
                  {coord.achievedAmount > 0 && (
                    <div
                      className={`absolute inset-y-0 left-0 rounded-full transition-all duration-500 ${barFillClass}`}
                      style={{ width: `${pct}%`, minWidth: '52px' }}
                    />
                  )}
                  <div className="relative z-10 w-full flex items-center justify-between px-4 text-sm font-mono tabular-nums font-bold">
                    <span className={coord.achievedAmount > 0 ? 'text-white' : 'text-slate-500'}>
                      {pct}%
                    </span>
                    <span
                      className={
                        coord.achievedAmount === 0
                          ? 'text-slate-500'
                          : pct >= 78
                            ? 'text-white'
                            : 'text-slate-200'
                      }
                    >
                      ₹{coord.achievedAmount.toLocaleString('en-IN')}
                    </span>
                  </div>
                </div>

                {/* Desktop Target Label on the Right */}
                <div className="hidden sm:flex items-center justify-end w-20 shrink-0 text-right">
                  <span
                    className="text-sm sm:text-base font-mono tabular-nums font-extrabold text-slate-200 whitespace-nowrap"
                    title={`Target: ₹${coord.monthlyTargetAmount.toLocaleString('en-IN')}`}
                  >
                    {formatLacLabel(coord.monthlyTargetAmount)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Quiet Unboxed Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1 text-sm text-slate-400">
          <span className="font-mono tabular-nums">
            Team total: <strong className="text-slate-100">₹{totalAchieved.toLocaleString('en-IN')}</strong> / ₹{totalTarget.toLocaleString('en-IN')} ({overallPercent}%)
          </span>
          {onOpenWallet && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenWallet();
              }}
              className="inline-flex items-center gap-1.5 text-sm font-semibold text-indigo-400 hover:text-indigo-300 transition whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-auto"
            >
              <span>Open Full Tracker</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
