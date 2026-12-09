import React, { useState, useMemo } from 'react';
import { X, ArrowUpDown, ArrowRight } from 'lucide-react';

export interface TeamMemberTarget {
  id: string;
  name: string;
  collected: number;
  target: number;
  role?: string;
  isSelf?: boolean;
}

interface MonthlyTargetModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  onOpenFullTracker?: () => void;
  monthLabel?: string;
  members?: TeamMemberTarget[];
}

const DEFAULT_MEMBERS: TeamMemberTarget[] = [];

const formatINR = (amount: number): string => {
  return '₹' + Math.round(Number(amount) || 0).toLocaleString('en-IN');
};

export const MonthlyTargetModal: React.FC<MonthlyTargetModalProps> = ({
  isOpen = true,
  onClose = () => {},
  onOpenFullTracker = () => {},
  monthLabel = 'December 2026',
  members = DEFAULT_MEMBERS,
}) => {
  const [sortBy, setSortBy] = useState<'progress' | 'target'>('progress');
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const visibleMembers = useMemo(() => {
    return (members || []).filter((m) => {
      const cleanId = String(m.id || '').trim().toLowerCase();
      const cleanName = String(m.name || '').trim().toLowerCase();
      const roleUpper = String(m.role || '').trim().toUpperCase();
      return cleanId !== 'bishwo' && !cleanName.includes('bishwo') && roleUpper !== 'BDM';
    });
  }, [members]);

  const sortedMembers = useMemo(() => {
    return [...visibleMembers].sort((a, b) => {
      if (sortBy === 'target') {
        if (b.target !== a.target) return b.target - a.target;
        if (b.collected !== a.collected) return b.collected - a.collected;
        return 0;
      }
      const pctA = a.target > 0 ? a.collected / a.target : 0;
      const pctB = b.target > 0 ? b.collected / b.target : 0;
      if (pctB !== pctA) return pctB - pctA;
      return b.collected - a.collected;
    });
  }, [visibleMembers, sortBy]);

  const { totalCollected, totalTarget, teamPercentage } = useMemo(() => {
    const collected = visibleMembers.reduce((sum, m) => sum + (Number(m.collected) || 0), 0);
    const target = visibleMembers.reduce((sum, m) => sum + (Number(m.target) || 0), 0);
    const pct = target > 0 ? Math.min(100, Math.round((collected / target) * 100)) : 0;
    return { totalCollected: collected, totalTarget: target, teamPercentage: pct };
  }, [visibleMembers]);

  if (!isOpen || visibleMembers.length === 0) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-[#040711]/80 p-4 sm:p-6 backdrop-blur-md"
      onClick={onClose}
    >
      {/* Main Modal Container */}
      <div
        className="relative w-full max-w-[1200px] rounded-[28px] border border-white/[0.08] bg-[#0B1020] p-6 sm:p-8 text-white text-left shadow-[0_32px_80px_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.08)] animate-in fade-in zoom-in-95 duration-150"
        role="dialog"
        aria-modal="true"
        aria-labelledby="monthly-target-title"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 pb-6">
          <div>
            <h2
              id="monthly-target-title"
              className="text-2xl sm:text-[26px] font-bold tracking-tight text-white"
            >
              Monthly Target
            </h2>
            <p className="mt-1.5 text-xs sm:text-[13px] font-medium text-slate-400">
              {monthLabel} <span className="mx-1.5 text-slate-600">•</span> Active Team Collection Progress
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            title="Close"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-white/[0.07] bg-white/[0.04] text-slate-400 transition-all hover:border-white/15 hover:bg-white/[0.09] hover:text-white active:scale-95 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Column Headers */}
        <div className="hidden md:grid md:grid-cols-[150px_1fr_92px_86px] md:items-center md:gap-4 px-5 pb-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          <div>Team Member</div>
          <div className="flex items-center justify-between">
            <span>Collection Progress</span>
            <button
              type="button"
              onClick={() => setSortBy((prev) => (prev === 'progress' ? 'target' : 'progress'))}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.06] bg-white/[0.03] px-2.5 py-0.5 text-[10px] font-medium normal-case tracking-normal text-slate-400 transition hover:border-white/15 hover:text-slate-200 cursor-pointer"
            >
              <ArrowUpDown className="h-2.5 w-2.5 text-cyan-400" />
              Sort: {sortBy === 'progress' ? 'Progress' : 'Target'}
            </button>
          </div>
          <div className="text-right">Collected</div>
          <div className="text-right">Target</div>
        </div>

        {/* Team Member Rows */}
        <div
          className={`space-y-2.5 ${
            sortedMembers.length > 8
              ? 'max-h-[65vh] overflow-y-auto pt-8 pr-0.5'
              : 'overflow-visible pt-1'
          }`}
        >
          {sortedMembers.map((member, index) => {
            const rawPct = member.target > 0 ? (member.collected / member.target) * 100 : 0;
            const displayPct = Math.round(rawPct);
            const barWidth = Math.min(100, Math.max(0, rawPct));
            const isActive = member.collected > 0;
            const isTop = index === 0 && isActive;
            const remaining = Math.max(0, member.target - member.collected);
            const isTargetMet = remaining === 0 && member.target > 0;

            const barFillClass =
              isTargetMet || rawPct >= 90
                ? 'bg-gradient-to-r from-emerald-600 via-emerald-500 to-green-400 shadow-[0_0_20px_rgba(52,211,153,0.3)]'
                : rawPct >= 75
                  ? 'bg-gradient-to-r from-[#2B8EF2] via-[#10B981] to-[#34D399] shadow-[0_0_20px_rgba(16,185,129,0.28)]'
                  : 'bg-gradient-to-r from-[#5B5CE6] via-[#2B8EF2] to-[#00C6E6] shadow-[0_0_20px_rgba(0,198,230,0.28)]';

            return (
              <div
                key={member.id}
                onMouseEnter={() => setHoveredId(member.id)}
                onMouseLeave={() => setHoveredId(null)}
                className={`group relative grid grid-cols-1 md:grid-cols-[150px_1fr_92px_86px] items-center gap-3 md:gap-4 rounded-[18px] border px-4 sm:px-5 py-3 transition-all duration-200 ${
                  hoveredId === member.id ? 'z-30' : ''
                } ${
                  member.isSelf
                    ? 'border-indigo-400/35 bg-[#131B38]/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] hover:border-indigo-400/50'
                    : isTop
                      ? 'border-indigo-500/25 bg-[#121933]/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] hover:border-indigo-400/40'
                      : 'border-white/[0.05] bg-[#10162B]/80 hover:border-white/[0.11] hover:bg-[#141C36]'
                }`}
              >
                {/* Hover Tooltip (Remaining Amount) */}
                {hoveredId === member.id && (
                  <div className="pointer-events-none absolute -top-7 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded-full border border-white/10 bg-[#070B16]/95 px-3 py-1 text-[11px] font-medium text-slate-200 shadow-xl backdrop-blur-md">
                    {remaining === 0 ? (
                      <span className="text-emerald-400">Target achieved!</span>
                    ) : (
                      <>
                        Remaining:{' '}
                        <span className="font-semibold tabular-nums text-cyan-300">
                          {formatINR(remaining)}
                        </span>
                      </>
                    )}
                  </div>
                )}

                {/* Col 1: Rank & Name */}
                <div className="flex items-center justify-between md:justify-start gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold tabular-nums ${
                        isTop
                          ? 'bg-gradient-to-br from-indigo-500/30 to-cyan-400/30 text-cyan-300 ring-1 ring-cyan-400/30'
                          : isActive
                            ? 'bg-white/[0.06] text-slate-300'
                            : 'bg-white/[0.03] text-slate-500'
                      }`}
                    >
                      {index + 1}
                    </span>
                    <span
                      className={`truncate text-[14px] font-semibold ${
                        isActive || member.isSelf ? 'text-white' : 'text-slate-300'
                      }`}
                      title={member.name}
                    >
                      {member.name}
                    </span>
                    {member.isSelf && (
                      <span className="text-[11px] font-semibold text-indigo-300 shrink-0">
                        (You)
                      </span>
                    )}
                  </div>

                  {/* Mobile-only compact amounts */}
                  <div className="flex items-baseline gap-1.5 md:hidden tabular-nums">
                    <span className={`text-[13px] font-semibold ${isActive ? 'text-white' : 'text-slate-500'}`}>
                      {formatINR(member.collected)}
                    </span>
                    <span className="text-[11px] text-slate-500">/ {formatINR(member.target)}</span>
                  </div>
                </div>

                {/* Col 2: Full-Pill Progress Bar */}
                <div
                  className="relative h-8 w-full overflow-hidden rounded-full border border-white/[0.05] bg-[#060914] p-0.5"
                  role="progressbar"
                  aria-valuenow={Math.min(100, displayPct)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${member.name} collection progress ${displayPct}%`}
                >
                  {isActive ? (
                    <div
                      style={{ width: `${Math.max(barWidth, 8)}%` }}
                      className={`flex h-full items-center rounded-full px-3 transition-all duration-500 ease-out ${barFillClass}`}
                    >
                      <span className="text-[11px] font-bold tabular-nums text-white drop-shadow-sm">
                        {displayPct}%
                      </span>
                    </div>
                  ) : (
                    <div className="flex h-full items-center px-3.5">
                      <span className="text-[11px] font-semibold tabular-nums text-slate-500">
                        0%
                      </span>
                    </div>
                  )}
                </div>

                {/* Col 3: Collected Amount */}
                <div
                  className={`hidden md:block text-right text-[13px] font-semibold tabular-nums ${
                    isActive ? 'text-white' : 'text-slate-500'
                  }`}
                >
                  {formatINR(member.collected)}
                </div>

                {/* Col 4: Target Amount */}
                <div className="hidden md:block text-right text-[12px] font-medium tabular-nums text-slate-400">
                  {formatINR(member.target)}
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer Summary */}
        <div className="mt-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-t border-white/[0.07] pt-5">
          <div className="flex flex-1 flex-col sm:flex-row sm:items-center gap-3 sm:gap-5">
            <div className="text-[13px] text-slate-400 tabular-nums">
              Team total:{' '}
              <span className="font-bold text-white">{formatINR(totalCollected)}</span>
              <span className="mx-1.5 text-slate-600">/</span>
              <span className="font-medium text-slate-300">{formatINR(totalTarget)}</span>
              <span className="ml-2 inline-flex items-center rounded-full bg-cyan-500/10 px-2 py-0.5 text-[11px] font-semibold text-cyan-300 ring-1 ring-cyan-400/20">
                {teamPercentage}%
              </span>
            </div>

            {/* Overall Team Progress Bar */}
            <div className="h-2.5 w-full sm:max-w-[280px] overflow-hidden rounded-full bg-[#060914] border border-white/[0.05]">
              <div
                style={{ width: `${Math.min(100, teamPercentage)}%` }}
                className={`h-full rounded-full transition-all duration-500 ${
                  teamPercentage >= 75
                    ? 'bg-gradient-to-r from-[#2B8EF2] to-[#34D399]'
                    : 'bg-gradient-to-r from-[#5B5CE6] to-[#00C6E6]'
                }`}
              />
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenFullTracker();
            }}
            className="group inline-flex items-center justify-center gap-2 self-start sm:self-auto rounded-full border border-indigo-400/20 bg-indigo-500/10 px-4 py-2 text-[13px] font-semibold text-indigo-300 transition-all hover:border-indigo-400/40 hover:bg-indigo-500/20 hover:text-white active:scale-95 cursor-pointer"
          >
            <span>Open Full Tracker</span>
            <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
          </button>
        </div>
      </div>
    </div>
  );
};

export default MonthlyTargetModal;
