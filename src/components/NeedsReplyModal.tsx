import React, { useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Clock,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  UserCheck,
  X
} from 'lucide-react';
import { Coordinator, Lead } from '../types.ts';
import {
  formatCandidateName,
  getLeadPendingReplyInfo,
  isCoordinatorMatch,
  isLeadUnassigned,
  normalizeCoordinatorUsername
} from '../utils.ts';

interface NeedsReplyModalProps {
  isOpen: boolean;
  onClose: () => void;
  leads: Lead[];
  coordinators: Coordinator[];
  userRole: 'admin' | 'agent';
  currentAgentId: string;
  onReplyNow: (leadId: string) => void;
  onOpenLead: (lead: Lead) => void;
  onDataUpdated: () => void;
}

const STAGE_LABEL_MAP: Record<string, string> = {
  new: 'New Inbound',
  in_discussion: 'In Discussion',
  negotiating: 'In Discussion',
  strong_opportunity: 'Strong Opp',
  office_visited: 'Office Visit',
  proposal: 'Office Visit',
  won: 'Won',
  cold_leads: 'Cold Leads',
  rotations: 'Cold Leads',
  lost: 'Lost'
};

export default function NeedsReplyModal({
  isOpen,
  onClose,
  leads,
  coordinators,
  userRole,
  currentAgentId,
  onReplyNow,
  onOpenLead,
  onDataUpdated
}: NeedsReplyModalProps) {
  const [filterMode, setFilterMode] = useState<'priority' | 'overdue' | 'unassigned' | 'all'>(
    userRole === 'admin' ? 'priority' : 'all'
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [isAutoAssigning, setIsAutoAssigning] = useState(false);
  const [feedbackMsg, setFeedbackMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const activeAgents = useMemo(
    () =>
      coordinators.filter((c) => {
        if (!c || c.role === 'admin') return false;
        const norm = normalizeCoordinatorUsername(c.username || c.displayName, coordinators);
        return Boolean(norm && norm !== 'ramesh' && norm !== 'rameshsir' && norm !== 'bishwo' && norm !== 'test');
      }),
    [coordinators]
  );

  const allPendingItems = useMemo(() => {
    const nowMs = Date.now();
    return leads
      .filter((l) => l && !l.isDeleted && !l.isBlocked)
      .filter((l) =>
        userRole === 'admin'
          ? true
          : isCoordinatorMatch(l.assignedTo, currentAgentId, coordinators)
      )
      .map((lead) => {
        const sla = getLeadPendingReplyInfo(lead, nowMs);
        if (!sla.isPending) return null;
        const msgs = (lead.messages || []).filter(
          (m) => m && m.text && !m.text.includes('Lead enrolled manually in CGP system database')
        );
        const lastLeadMsg = [...msgs].reverse().find((m) => m.sender === 'lead');
        return {
          lead,
          sla,
          isUnassigned: isLeadUnassigned(lead.assignedTo),
          snippet: lastLeadMsg?.text ? String(lastLeadMsg.text).slice(0, 110) : 'Awaiting reply'
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.sla.waitMs - a.sla.waitMs); // Oldest-first
  }, [leads, coordinators, userRole, currentAgentId]);

  const counts = useMemo(() => {
    const overdue = allPendingItems.filter((i) => i.sla.severity === 'overdue').length;
    const warning = allPendingItems.filter((i) => i.sla.severity === 'warning').length;
    const unassigned = allPendingItems.filter((i) => i.isUnassigned).length;
    const priority = allPendingItems.filter((i) => i.sla.severity === 'overdue' || i.isUnassigned).length;
    return { total: allPendingItems.length, overdue, warning, unassigned, priority };
  }, [allPendingItems]);

  const visibleItems = useMemo(() => {
    if (filterMode === 'overdue') return allPendingItems.filter((i) => i.sla.severity === 'overdue');
    if (filterMode === 'unassigned') return allPendingItems.filter((i) => i.isUnassigned);
    if (filterMode === 'priority') {
      const p = allPendingItems.filter((i) => i.sla.severity === 'overdue' || i.isUnassigned);
      return p.length > 0 ? p : allPendingItems;
    }
    return allPendingItems;
  }, [allPendingItems, filterMode]);

  const handleReassignSingle = async (leadId: string, targetCoordinator: string) => {
    if (!targetCoordinator) return;
    setBusyId(leadId);
    setFeedbackMsg(null);
    try {
      const res = await fetch('/api/sla/reassign-overdue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId || 'admin'
        },
        body: JSON.stringify({ mode: 'single', leadId, targetCoordinator })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Reassignment failed');
      setFeedbackMsg({ type: 'ok', text: `Assigned to ${targetCoordinator}.` });
      onDataUpdated();
    } catch (err: any) {
      setFeedbackMsg({ type: 'err', text: err.message || 'Could not reassign lead.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleAutoAssignUnassigned = async () => {
    setIsAutoAssigning(true);
    setFeedbackMsg(null);
    try {
      const res = await fetch('/api/sla/reassign-overdue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId || 'admin'
        },
        body: JSON.stringify({ mode: 'unassigned_round_robin' })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Auto-assign failed');
      setFeedbackMsg({ type: 'ok', text: data.message || 'Unassigned chats distributed.' });
      onDataUpdated();
    } catch (err: any) {
      setFeedbackMsg({ type: 'err', text: err.message || 'Could not auto-assign.' });
    } finally {
      setIsAutoAssigning(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs">
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 12 }}
            transition={{ duration: 0.18 }}
            className="w-full max-w-3xl max-h-[85vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-left"
          >
            {/* Header */}
            <div className="px-5 py-4 border-b border-slate-800 flex items-start justify-between gap-3 bg-slate-950/60">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="h-8 w-8 rounded-xl bg-rose-500/20 border border-rose-500/40 flex items-center justify-center text-rose-300 shrink-0">
                    <AlertTriangle className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="text-base font-black text-white tracking-tight">
                      Daily Needs Reply Checklist
                    </h2>
                    <p className="text-xs text-slate-400">
                      {userRole === 'admin'
                        ? 'Candidates waiting longest across the team — clear overdue and unassigned chats first.'
                        : 'Your unanswered candidate messages, ordered oldest-first so nothing sits waiting.'}
                    </p>
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer shrink-0"
                title="Dismiss for now"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Summary Metrics & Filter Tabs */}
            <div className="px-5 py-3 border-b border-slate-800 bg-slate-900/90 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex items-center gap-1.5 flex-wrap">
                {userRole === 'admin' && (
                  <button
                    type="button"
                    onClick={() => setFilterMode('priority')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                      filterMode === 'priority'
                        ? 'bg-rose-600 text-white border-rose-400'
                        : 'bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-800'
                    }`}
                  >
                    Priority ({counts.priority})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setFilterMode('overdue')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                    filterMode === 'overdue'
                      ? 'bg-rose-600 text-white border-rose-400'
                      : 'bg-slate-800/80 text-rose-300 border-rose-500/40 hover:bg-rose-950/50'
                  }`}
                >
                  &gt;24h Overdue ({counts.overdue})
                </button>
                {userRole === 'admin' && (
                  <button
                    type="button"
                    onClick={() => setFilterMode('unassigned')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                      filterMode === 'unassigned'
                        ? 'bg-amber-600 text-white border-amber-400'
                        : 'bg-slate-800/80 text-amber-300 border-amber-500/40 hover:bg-amber-950/50'
                    }`}
                  >
                    Unassigned ({counts.unassigned})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setFilterMode('all')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                    filterMode === 'all'
                      ? 'bg-emerald-600 text-white border-emerald-400'
                      : 'bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-800'
                  }`}
                >
                  All Waiting ({counts.total})
                </button>
              </div>

              {userRole === 'admin' && counts.unassigned > 0 && activeAgents.length > 0 && (
                <button
                  type="button"
                  onClick={handleAutoAssignUnassigned}
                  disabled={isAutoAssigning}
                  className="px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50 shrink-0"
                >
                  {isAutoAssigning ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                  )}
                  <span>Auto-Assign Unassigned ({counts.unassigned})</span>
                </button>
              )}
            </div>

            {feedbackMsg && (
              <div
                className={`mx-5 mt-3 px-3 py-2 rounded-lg text-xs font-bold border ${
                  feedbackMsg.type === 'ok'
                    ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-200'
                    : 'bg-rose-950/60 border-rose-500/40 text-rose-200'
                }`}
              >
                {feedbackMsg.text}
              </div>
            )}

            {/* List */}
            <div className="flex-1 overflow-y-auto px-5 py-3 space-y-2.5">
              {visibleItems.length === 0 ? (
                <div className="py-12 text-center space-y-2">
                  <div className="h-10 w-10 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center mx-auto text-emerald-400">
                    <UserCheck className="h-5 w-5" />
                  </div>
                  <p className="text-sm font-bold text-slate-200">All caught up in this view</p>
                  <p className="text-xs text-slate-400">No candidates are waiting for a reply here.</p>
                </div>
              ) : (
                visibleItems.slice(0, 50).map(({ lead, sla, isUnassigned, snippet }) => {
                  const badgeCls =
                    sla.severity === 'overdue'
                      ? 'bg-rose-600/90 text-white border-rose-400/80'
                      : sla.severity === 'warning'
                        ? 'bg-amber-600/85 text-white border-amber-400/70'
                        : 'bg-emerald-600/30 text-emerald-200 border-emerald-500/50';
                  return (
                    <div
                      key={lead.id}
                      className="p-3 rounded-xl bg-slate-950/65 border border-slate-800 hover:border-slate-700 transition flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`text-[10px] font-mono font-black px-2 py-0.5 rounded-full border flex items-center gap-1 ${badgeCls}`}>
                            <Clock className="h-2.5 w-2.5" />
                            Waiting {sla.waitLabel}
                          </span>
                          <span className="text-xs font-black text-slate-100 truncate">
                            {formatCandidateName(lead.name)}
                          </span>
                          <span className="text-[10px] font-bold text-slate-400 bg-slate-800/90 px-1.5 py-0.5 rounded uppercase">
                            {STAGE_LABEL_MAP[lead.stage] || lead.stage}
                          </span>
                          {userRole === 'admin' && (
                            <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                              isUnassigned
                                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                : 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/30'
                            }`}>
                              {isUnassigned ? 'Unassigned' : lead.assignedTo}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-400 truncate">"{snippet}"</p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        {userRole === 'admin' && activeAgents.length > 0 && (
                          <select
                            defaultValue=""
                            disabled={busyId === lead.id}
                            onChange={(e) => {
                              const target = e.target.value;
                              e.target.value = '';
                              if (target) handleReassignSingle(lead.id, target);
                            }}
                            className="text-[10.5px] font-bold bg-slate-900 border border-slate-700 text-slate-200 rounded-lg px-2 py-1.5 cursor-pointer hover:border-slate-500 disabled:opacity-50"
                            title="Reassign this pending lead"
                          >
                            <option value="">Reassign...</option>
                            {activeAgents.map((c) => (
                              <option key={c.username} value={c.username}>
                                {c.displayName}
                              </option>
                            ))}
                          </select>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenLead(lead)}
                          className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1 cursor-pointer transition"
                        >
                          <ExternalLink className="h-3 w-3" />
                          <span>Lead</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onReplyNow(lead.id)}
                          className="px-3 py-1.5 rounded-lg text-[11px] font-black bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-1 cursor-pointer transition shadow-sm"
                        >
                          <MessageSquare className="h-3 w-3" />
                          <span>Reply Now</span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
              {visibleItems.length > 50 && (
                <p className="text-[11px] text-slate-500 text-center pt-1">
                  Showing top 50 longest-waiting threads out of {visibleItems.length}.
                </p>
              )}
            </div>

            {/* Footer */}
            <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/60 flex items-center justify-between gap-3">
              <div className="text-[11px] text-slate-400">
                <span className="font-mono font-bold text-rose-300">{counts.overdue}</span> overdue &gt;24h •{' '}
                <span className="font-mono font-bold text-amber-300">{counts.warning}</span> waiting 2–24h
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-1.5 rounded-lg text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer transition"
              >
                Dismiss for now
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
