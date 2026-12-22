import React, { useState, useEffect } from 'react';
import {
  X, Plus, Edit2, Trash2, Check, Coins, Lock, Globe, Briefcase, Info,
  Target, CheckCircle, AlertCircle, ChevronDown, Users, ShieldCheck
} from 'lucide-react';
import type {
  IncentiveRule,
  IncentiveSlab,
  RevenueTargetSettings,
  Coordinator,
  CoordinatorTargetConfig
} from '../types.ts';

interface IncentiveRulesManagerProps {
  userRole: 'admin' | 'agent';
  onClose: () => void;
  onRulesChanged?: () => void;
  countries: string[];
  projects: string[];
}

export default function IncentiveRulesManager({
  userRole,
  onClose,
  onRulesChanged,
  countries = [],
  projects = []
}: IncentiveRulesManagerProps) {
  // New Amount-Based Revenue Target & Slab States
  const [defaultMonthlyTargetAmount, setDefaultMonthlyTargetAmount] = useState<number>(300000);
  const [slabs, setSlabs] = useState<IncentiveSlab[]>([
    { id: 'slab_2l', label: '2 Lac Milestone', minAmount: 200000, percent: 1 },
    { id: 'slab_3l', label: '3 Lac Target', minAmount: 300000, percent: 3 }
  ]);
  const [payoutMode, setPayoutMode] = useState<'percent_of_achieved' | 'percent_of_milestone'>('percent_of_milestone');
  const [coordinatorConfigs, setCoordinatorConfigs] = useState<Record<string, CoordinatorTargetConfig>>({});
  const [disableLegacyPerCandidateCredits, setDisableLegacyPerCandidateCredits] = useState<boolean>(true);
  const [coordinatorsList, setCoordinatorsList] = useState<Coordinator[]>([]);

  // New Slab Form
  const [newSlabLabel, setNewSlabLabel] = useState('');
  const [newSlabMinAmount, setNewSlabMinAmount] = useState<number | ''>('');
  const [newSlabPercent, setNewSlabPercent] = useState<number | ''>('');

  // Coordinator override form
  const [showCoordOverrides, setShowCoordOverrides] = useState(false);
  const [overrideCoordUsername, setOverrideCoordUsername] = useState('');
  const [overrideTargetAmount, setOverrideTargetAmount] = useState<number | ''>('');

  const [savingRevenueSettings, setSavingRevenueSettings] = useState(false);
  const [revenueSuccess, setRevenueSuccess] = useState<string | null>(null);
  const [revenueError, setRevenueError] = useState<string | null>(null);

  // Legacy Per-Candidate Rules (Collapsible Historical Reference)
  const [showLegacyRules, setShowLegacyRules] = useState(false);
  const [rules, setRules] = useState<IncentiveRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [confirmDeleteRuleId, setConfirmDeleteRuleId] = useState<string | null>(null);

  const [newProject, setNewProject] = useState('any');
  const [newCountry, setNewCountry] = useState('All');
  const [newAmount, setNewAmount] = useState<number | ''>('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editProject, setEditProject] = useState('');
  const [editCountry, setEditCountry] = useState('');
  const [editAmount, setEditAmount] = useState<number>(0);

  const fetchRevenueSettings = async () => {
    try {
      const [settingsRes, coordsRes] = await Promise.all([
        fetch('/api/revenue-incentive-settings'),
        fetch('/api/coordinators')
      ]);
      if (settingsRes.ok) {
        const data: RevenueTargetSettings = await settingsRes.json();
        setDefaultMonthlyTargetAmount(Number(data.defaultMonthlyTargetAmount) || 300000);
        if (Array.isArray(data.slabs) && data.slabs.length > 0) {
          setSlabs([...data.slabs].sort((a, b) => a.minAmount - b.minAmount));
        }
        setPayoutMode(data.payoutMode === 'percent_of_milestone' ? 'percent_of_milestone' : 'percent_of_achieved');
        setCoordinatorConfigs(data.coordinatorConfigs || {});
        setDisableLegacyPerCandidateCredits(data.disableLegacyPerCandidateCredits !== false);
      }
      if (coordsRes.ok) {
        const coordsData: Coordinator[] = await coordsRes.json();
        const excludedFromRace = new Set([
          'admin', 'test', 'safety-status', 'nishant', 'sachinsaha', 'sachin',
          'anjali', 'anjalim', 'monika', 'monica', 'rinzing', 'sangita', 'sangeeta', 'dechen',
          'ramesh', 'rameshsir', 'ramesh sir'
        ]);
        const activeAgents = (Array.isArray(coordsData) ? coordsData : []).filter(
          c => {
            const u = String(c.username || '').toLowerCase().trim();
            const d = String(c.displayName || '').toLowerCase().trim();
            return !c.isDeleted && c.role !== 'admin' && !excludedFromRace.has(u) && !excludedFromRace.has(d);
          }
        );
        setCoordinatorsList(activeAgents);
      }
    } catch (err: any) {
      setRevenueError(err?.message || 'Failed to load revenue incentive configuration.');
    }
  };

  const fetchRules = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/incentive-rules');
      if (res.ok) {
        const data = await res.json();
        setRules(data);
      } else {
        setError('Failed to fetch legacy incentive rules');
      }
    } catch (err) {
      console.error(err);
      setError('Network error loading legacy incentive structures');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (userRole === 'admin') {
      fetchRevenueSettings();
      fetchRules();
    }
  }, [userRole]);

  const handleAddSlab = () => {
    setRevenueError(null);
    const minAmt = Number(newSlabMinAmount);
    const pct = Number(newSlabPercent);
    if (!minAmt || minAmt <= 0 || isNaN(pct) || pct < 0) {
      setRevenueError('Enter a valid milestone amount (> 0) and incentive percentage (>= 0).');
      return;
    }
    const label = newSlabLabel.trim() || `${(minAmt / 100000).toFixed(minAmt % 100000 === 0 ? 0 : 1)} Lac Slab`;
    const nextSlabs = [
      ...slabs,
      {
        id: `slab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        label,
        minAmount: minAmt,
        percent: pct
      }
    ].sort((a, b) => a.minAmount - b.minAmount);
    setSlabs(nextSlabs);
    setNewSlabLabel('');
    setNewSlabMinAmount('');
    setNewSlabPercent('');
  };

  const handleUpdateSlabField = (id: string, field: 'label' | 'minAmount' | 'percent', val: string) => {
    setSlabs(prev =>
      prev.map(s => {
        if (s.id !== id) return s;
        if (field === 'label') return { ...s, label: val };
        if (field === 'minAmount') return { ...s, minAmount: Math.max(0, Number(val) || 0) };
        return { ...s, percent: Math.max(0, Number(val) || 0) };
      })
    );
  };

  const handleRemoveSlab = (id: string) => {
    if (slabs.length <= 1) {
      setRevenueError('At least one slab milestone must remain configured.');
      return;
    }
    setSlabs(prev => prev.filter(s => s.id !== id));
  };

  const handleAddOrUpdateCoordOverride = () => {
    setRevenueError(null);
    const cleanU = overrideCoordUsername.trim().toLowerCase();
    const amt = Number(overrideTargetAmount);
    if (!cleanU || !amt || amt <= 0) {
      setRevenueError('Select a coordinator and enter a valid monthly target amount.');
      return;
    }
    setCoordinatorConfigs(prev => ({
      ...prev,
      [cleanU]: {
        ...(prev[cleanU] || { username: cleanU }),
        username: cleanU,
        monthlyTargetAmount: amt
      }
    }));
    setOverrideCoordUsername('');
    setOverrideTargetAmount('');
  };

  const handleRemoveCoordOverride = (username: string) => {
    setCoordinatorConfigs(prev => {
      const next = { ...prev };
      delete next[username];
      return next;
    });
  };

  const handleSaveRevenueSettings = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setRevenueError(null);
    setRevenueSuccess(null);

    const cleanSlabs = slabs
      .filter(s => Number(s.minAmount) > 0)
      .sort((a, b) => a.minAmount - b.minAmount);

    if (cleanSlabs.length === 0) {
      setRevenueError('Please configure at least one milestone slab with a positive INR amount.');
      return;
    }
    if (!defaultMonthlyTargetAmount || defaultMonthlyTargetAmount <= 0) {
      setRevenueError('Monthly target amount must be greater than 0 INR.');
      return;
    }

    setSavingRevenueSettings(true);
    try {
      const res = await fetch('/api/revenue-incentive-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultMonthlyTargetAmount: Number(defaultMonthlyTargetAmount),
          slabs: cleanSlabs,
          payoutMode,
          coordinatorConfigs,
          disableLegacyPerCandidateCredits
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save revenue target settings');

      setSlabs(data.settings.slabs);
      setRevenueSuccess('Revenue target & slab structure saved and synced across the CRM!');
      if (onRulesChanged) onRulesChanged();
      setTimeout(() => setRevenueSuccess(null), 4000);
    } catch (err: any) {
      setRevenueError(err?.message || 'Error saving settings');
    } finally {
      setSavingRevenueSettings(false);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newAmount === '') {
      setError('Please enter a valid incentive amount');
      return;
    }
    try {
      const res = await fetch('/api/incentive-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName: newProject,
          country: newCountry,
          amount: Number(newAmount)
        })
      });
      if (res.ok) {
        setNewAmount('');
        setNewProject('any');
        setNewCountry('All');
        setActionMsg('Legacy rule added.');
        await fetchRules();
        if (onRulesChanged) onRulesChanged();
        setTimeout(() => setActionMsg(null), 3000);
      } else {
        const errData = await res.json();
        setError(errData.error || 'Failed to create rule.');
      }
    } catch (err) {
      console.error(err);
      setError('Failed to connect to backend server');
    }
  };

  const startEditing = (rule: IncentiveRule) => {
    setEditingId(rule.id);
    setEditProject(rule.projectName);
    setEditCountry(rule.country);
    setEditAmount(rule.amount);
  };

  const handleSaveEdit = async (id: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/incentive-rules/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName: editProject,
          country: editCountry,
          amount: Number(editAmount)
        })
      });
      if (res.ok) {
        setEditingId(null);
        await fetchRules();
        if (onRulesChanged) onRulesChanged();
      } else {
        const errData = await res.json();
        setError(errData.error || 'Failed to update rule');
      }
    } catch (err) {
      console.error(err);
      setError('Connection error saving rule updates');
    }
  };

  const handleDeleteRule = async (id: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/incentive-rules/${id}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        setConfirmDeleteRuleId(null);
        await fetchRules();
        if (onRulesChanged) onRulesChanged();
      } else {
        setError('Failed to delete rule from backend database');
      }
    } catch (err) {
      console.error(err);
      setError('Connection error deleting rule');
    }
  };

  if (userRole !== 'admin') {
    return (
      <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-slate-900 border border-slate-800 p-6 rounded-2xl max-w-sm text-center">
          <Lock className="h-10 w-10 text-red-500 mx-auto mb-3" />
          <h3 className="text-base font-bold text-slate-100">Access Denied</h3>
          <p className="text-xs text-slate-400 mt-2">
            Only administrators are permitted to configure incentive slabs and monthly revenue targets.
          </p>
          <button
            onClick={onClose}
            className="mt-4 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold rounded-xl cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-50 p-4 text-left">
      <div className="bg-slate-850 rounded-3xl shadow-2xl border border-slate-750 w-full max-w-4xl h-[88vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200 text-slate-100">
        {/* Header */}
        <div className="bg-slate-900 px-6 py-4.5 border-b border-slate-750 flex justify-between items-center">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-emerald-950 border border-emerald-800 text-emerald-400 rounded-xl">
              <Coins className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-extrabold text-slate-100 text-base">
                Revenue Target Slabs &amp; Incentive Structure
              </h3>
              <p className="text-[10px] text-slate-400 font-mono mt-0.5 uppercase">
                ADMIN CONTROL • CGP OPERATIONS AUTO-SYNCED AMOUNT MILESTONES
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 hover:bg-slate-800 text-slate-400 hover:text-slate-100 rounded-lg cursor-pointer transition-all"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Info Banner */}
        <div className="bg-emerald-950/20 border-b border-emerald-900/30 px-6 py-3 flex items-start gap-3 text-xs text-emerald-200">
          <Info className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Amount-Based Monthly Collection Policy (Active):</p>
            <p className="text-[11px] text-slate-300 mt-0.5 leading-relaxed">
              Coordinator incentives are calculated from actual monthly collections auto-fetched live from <strong>CGP Operation (cgps2o.ai.studio)</strong> based on the month each installment is marked <strong>Paid</strong>. Existing wallet balances remain 100% untouched.
            </p>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Primary Section: Amount-Based Target & Slabs */}
          <form
            onSubmit={handleSaveRevenueSettings}
            className="bg-gradient-to-br from-slate-900 via-slate-900 to-emerald-950/30 p-5 rounded-2xl border border-emerald-500/30 shadow-lg space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-emerald-500/15 border border-emerald-500/30 rounded-xl text-emerald-400">
                  <Target className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="text-xs font-black text-slate-100 uppercase tracking-wider">
                    Monthly Target &amp; Percentage Slabs
                  </h4>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Configure monthly target goal and reward % slabs (e.g. 2 Lac → 1% = INR 2,000; 3 Lac → 3% = INR 9,000).
                  </p>
                </div>
              </div>
            </div>

            {revenueError && (
              <div className="px-3.5 py-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{revenueError}</span>
              </div>
            )}

            {revenueSuccess && (
              <div className="px-3.5 py-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-bold flex items-center gap-2">
                <CheckCircle className="h-4 w-4 shrink-0" />
                <span>{revenueSuccess}</span>
              </div>
            )}

            {/* Top Controls: Monthly Goal & Calculation Mode */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-[11px] font-bold text-slate-300 mb-1.5">
                  Default Monthly Target Amount (INR)
                </label>
                <input
                  type="number"
                  min="1000"
                  step="1000"
                  value={defaultMonthlyTargetAmount}
                  onChange={(e) => setDefaultMonthlyTargetAmount(Number(e.target.value) || 0)}
                  className="w-full text-sm px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 font-mono font-bold focus:ring-1 focus:ring-emerald-500 focus:outline-none"
                  required
                />
                <p className="text-[10px] text-slate-500 mt-1">
                  Current default: INR {Number(defaultMonthlyTargetAmount || 0).toLocaleString('en-IN')} (e.g. 3,00,000 = 3 Lac)
                </p>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-300 mb-1.5">
                  Slab Percentage Calculation Basis
                </label>
                <select
                  value={payoutMode}
                  onChange={(e) =>
                    setPayoutMode(
                      e.target.value === 'percent_of_milestone'
                        ? 'percent_of_milestone'
                        : 'percent_of_achieved'
                    )
                  }
                  className="w-full text-xs px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 font-semibold focus:ring-1 focus:ring-emerald-500 focus:outline-none"
                >
                  <option value="percent_of_achieved">
                    % of Total Monthly Collection (3% at 3L = INR 9,000; scales above 3L)
                  </option>
                  <option value="percent_of_milestone">
                    Fixed % of Achieved Slab Threshold (exact INR 2,000 at 2L, INR 9,000 at 3L)
                  </option>
                </select>
                <p className="text-[10px] text-slate-500 mt-1">
                  Only the highest achieved milestone slab applies for the month (non-cumulative — e.g. upgrading from 1% to 3% pays 3% total, not 1% + 3%).
                </p>
              </div>
            </div>

            {/* Editable Slabs Table */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h5 className="text-[11px] font-black uppercase tracking-wider text-slate-300">
                  Configured Incentive Slabs ({slabs.length})
                </h5>
                <span className="text-[10px] text-slate-400 font-mono">
                  Highest matched milestone only per coordinator / month (auto top-up difference)
                </span>
              </div>

              <div className="overflow-hidden border border-slate-800 rounded-2xl bg-slate-950/60">
                <table className="w-full text-left text-xs text-slate-200 border-collapse">
                  <thead>
                    <tr className="bg-slate-900/90 text-slate-400 font-mono uppercase text-[10px] border-b border-slate-800">
                      <th className="p-3 font-black">Slab Name / Label</th>
                      <th className="p-3 font-black">Milestone Threshold (INR)</th>
                      <th className="p-3 font-black">Incentive %</th>
                      <th className="p-3 font-black">Payout at Milestone</th>
                      <th className="p-3 font-black text-right">Remove</th>
                    </tr>
                  </thead>
                  <tbody>
                    {slabs.map((slab) => {
                      const milestonePayout = Math.round((Number(slab.minAmount || 0) * Number(slab.percent || 0)) / 100);
                      return (
                        <tr key={slab.id} className="border-b border-slate-800/60 last:border-b-0">
                          <td className="p-2.5">
                            <input
                              type="text"
                              value={slab.label}
                              onChange={(e) => handleUpdateSlabField(slab.id, 'label', e.target.value)}
                              className="w-full text-xs px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-750 text-slate-100 font-semibold focus:outline-none focus:border-emerald-500"
                            />
                          </td>
                          <td className="p-2.5">
                            <input
                              type="number"
                              min="1"
                              step="1000"
                              value={slab.minAmount}
                              onChange={(e) => handleUpdateSlabField(slab.id, 'minAmount', e.target.value)}
                              className="w-36 text-xs px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-750 text-slate-100 font-mono font-bold focus:outline-none focus:border-emerald-500"
                            />
                          </td>
                          <td className="p-2.5">
                            <div className="flex items-center gap-1">
                              <input
                                type="number"
                                min="0"
                                step="0.1"
                                value={slab.percent}
                                onChange={(e) => handleUpdateSlabField(slab.id, 'percent', e.target.value)}
                                className="w-20 text-xs px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-750 text-emerald-300 font-mono font-bold focus:outline-none focus:border-emerald-500"
                              />
                              <span className="text-slate-400 font-mono font-bold">%</span>
                            </div>
                          </td>
                          <td className="p-2.5 font-mono font-black text-emerald-400">
                            INR {milestonePayout.toLocaleString('en-IN')}
                          </td>
                          <td className="p-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => handleRemoveSlab(slab.id)}
                              className="p-1.5 bg-rose-950/40 border border-rose-900/60 hover:bg-rose-900 text-rose-400 hover:text-rose-200 rounded-lg transition cursor-pointer"
                              title="Remove slab"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Add New Slab Row */}
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 pt-1 items-end bg-slate-950/50 p-3 rounded-xl border border-slate-800/80">
                <div>
                  <label className="block text-[10px] font-bold text-slate-400 mb-1">New Slab Label</label>
                  <input
                    type="text"
                    value={newSlabLabel}
                    onChange={(e) => setNewSlabLabel(e.target.value)}
                    placeholder="e.g. 4 Lac Super Slab"
                    className="w-full text-xs px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-750 text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-400 mb-1">Milestone (INR)</label>
                  <input
                    type="number"
                    min="1000"
                    step="1000"
                    value={newSlabMinAmount}
                    onChange={(e) => setNewSlabMinAmount(e.target.value !== '' ? Number(e.target.value) : '')}
                    placeholder="e.g. 400000"
                    className="w-full text-xs px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-750 text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-400 mb-1">Incentive (%)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    value={newSlabPercent}
                    onChange={(e) => setNewSlabPercent(e.target.value !== '' ? Number(e.target.value) : '')}
                    placeholder="e.g. 4"
                    className="w-full text-xs px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-750 text-slate-100 font-mono"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAddSlab}
                  className="py-1.5 px-3 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-emerald-300 text-xs font-black rounded-lg transition cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Slab</span>
                </button>
              </div>
            </div>

            {/* Coordinator-Specific Monthly Target Overrides */}
            <div className="border border-slate-800 rounded-2xl bg-slate-950/40 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowCoordOverrides(prev => !prev)}
                className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-300 hover:bg-slate-900/50 transition cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-indigo-400" />
                  <span>
                    Per-Coordinator Target Overrides ({Object.keys(coordinatorConfigs).length} custom)
                  </span>
                </span>
                <ChevronDown className={`h-4 w-4 transition-transform ${showCoordOverrides ? 'rotate-180' : ''}`} />
              </button>

              {showCoordOverrides && (
                <div className="p-4 border-t border-slate-800 space-y-3">
                  <p className="text-[11px] text-slate-400">
                    All coordinators default to INR {Number(defaultMonthlyTargetAmount || 0).toLocaleString('en-IN')}. Set a custom monthly target below if a specific coordinator has a different target.
                  </p>

                  {Object.keys(coordinatorConfigs).length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {Object.values(coordinatorConfigs).map((cfg: CoordinatorTargetConfig) => (
                        <div
                          key={cfg.username}
                          className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-xs"
                        >
                          <span className="font-bold text-indigo-200 uppercase">{cfg.username}</span>
                          <span className="font-mono font-black text-emerald-300">
                            INR {Number(cfg.monthlyTargetAmount).toLocaleString('en-IN')}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemoveCoordOverride(cfg.username)}
                            className="text-slate-400 hover:text-rose-400 cursor-pointer"
                            title="Reset to default target"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
                    <div>
                      <label className="block text-[10px] font-bold text-slate-400 mb-1">Coordinator</label>
                      <select
                        value={overrideCoordUsername}
                        onChange={(e) => setOverrideCoordUsername(e.target.value)}
                        className="w-full text-xs px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-750 text-slate-100"
                      >
                        <option value="">-- Select Coordinator --</option>
                        {coordinatorsList.map(c => (
                          <option key={c.username} value={c.username.toLowerCase()}>
                            {c.displayName} (@{c.username})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] font-bold text-slate-400 mb-1">Custom Monthly Target (INR)</label>
                      <input
                        type="number"
                        min="1000"
                        step="1000"
                        value={overrideTargetAmount}
                        onChange={(e) => setOverrideTargetAmount(e.target.value !== '' ? Number(e.target.value) : '')}
                        placeholder="e.g. 200000"
                        className="w-full text-xs px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-750 text-slate-100 font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleAddOrUpdateCoordOverride}
                      className="py-2 px-3 bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-xs font-black rounded-xl transition cursor-pointer"
                    >
                      Apply Coordinator Override
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Policy Guard + Save Button */}
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pt-2 border-t border-slate-800/80">
              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={disableLegacyPerCandidateCredits}
                  onChange={(e) => setDisableLegacyPerCandidateCredits(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950 text-emerald-500 focus:ring-emerald-500"
                />
                <span className="flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                  Disable 400 / 1000 Won per-candidate credits (keep ₹11 OV/IA live & keep existing wallet balances unchanged)
                </span>
              </label>

              <button
                type="submit"
                disabled={savingRevenueSettings}
                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black rounded-xl transition cursor-pointer flex items-center gap-1.5 disabled:opacity-50 shadow-lg shadow-emerald-900/30 shrink-0"
              >
                <Check className="h-4 w-4" />
                <span>{savingRevenueSettings ? 'Saving...' : 'Save Target & Slab Structure'}</span>
              </button>
            </div>
          </form>

          {/* Collapsible Legacy Per-Candidate Rules (Archived Reference) */}
          <div className="border border-slate-800 rounded-2xl bg-slate-900/30 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowLegacyRules(prev => !prev)}
              className="w-full px-5 py-3.5 flex items-center justify-between text-xs font-black uppercase tracking-wider text-slate-400 hover:text-slate-200 hover:bg-slate-900/50 transition cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Briefcase className="h-4 w-4 text-slate-500" />
                <span>
                  Legacy Per-Candidate Rules ({rules.length}) — {disableLegacyPerCandidateCredits ? 'Inactive / Historical' : 'Active'}
                </span>
              </span>
              <ChevronDown className={`h-4 w-4 transition-transform ${showLegacyRules ? 'rotate-180' : ''}`} />
            </button>

            {showLegacyRules && (
              <div className="p-5 border-t border-slate-800 space-y-4">
                {error && (
                  <div className="text-xs text-red-400 bg-red-950/20 border border-red-900/60 p-3 rounded-xl">
                    {error}
                  </div>
                )}
                {actionMsg && (
                  <div className="text-xs text-emerald-400 bg-emerald-950/20 border border-emerald-900/60 p-3 rounded-xl">
                    {actionMsg}
                  </div>
                )}

                <form onSubmit={handleAddRule} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end bg-slate-950/40 p-3.5 rounded-xl border border-slate-800">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1">
                      <Briefcase className="h-3 w-3" /> Target Project
                    </label>
                    <select
                      value={newProject}
                      onChange={(e) => setNewProject(e.target.value)}
                      className="w-full text-xs px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-100"
                    >
                      <option value="any">-- Any Project (Wildcard) --</option>
                      {projects.map(p => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-slate-400 mb-1 flex items-center gap-1">
                      <Globe className="h-3 w-3" /> Destination Country
                    </label>
                    <select
                      value={newCountry}
                      onChange={(e) => setNewCountry(e.target.value)}
                      className="w-full text-xs px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-100"
                    >
                      <option value="All">-- All Countries (Wildcard) --</option>
                      {countries.map(c => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-slate-400 mb-1">
                      Incentive Amount (INR)
                    </label>
                    <input
                      type="number"
                      placeholder="e.g. 500"
                      value={newAmount}
                      onChange={(e) => setNewAmount(e.target.value !== '' ? Number(e.target.value) : '')}
                      className="w-full text-xs px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 font-mono"
                      required
                    />
                  </div>

                  <button
                    type="submit"
                    className="w-full py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-black cursor-pointer flex items-center justify-center gap-1.5 transition-all"
                  >
                    <Plus className="h-4 w-4" /> Add Legacy Rule
                  </button>
                </form>

                {loading ? (
                  <p className="text-xs text-slate-500 py-4 text-center">Loading rules...</p>
                ) : rules.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">No legacy rules stored.</p>
                ) : (
                  <div className="overflow-hidden border border-slate-800 rounded-2xl bg-slate-900/10">
                    <table className="w-full text-left text-xs text-slate-200 border-collapse">
                      <thead>
                        <tr className="bg-slate-900/65 text-slate-400 font-mono uppercase text-[10px] border-b border-slate-800">
                          <th className="p-3.5 font-black">Hiring Project</th>
                          <th className="p-3.5 font-black">Destination Country</th>
                          <th className="p-3.5 font-black">Incentive Reward (INR)</th>
                          <th className="p-3.5 font-black text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rules.map((rule) => {
                          const isEditing = editingId === rule.id;
                          return (
                            <tr key={rule.id} className="border-b border-slate-800/60 hover:bg-slate-900/20">
                              <td className="p-3.5 font-semibold">
                                {isEditing ? (
                                  <select
                                    value={editProject}
                                    onChange={(e) => setEditProject(e.target.value)}
                                    className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-750 text-slate-100"
                                  >
                                    <option value="any">any</option>
                                    {projects.map(p => (
                                      <option key={p} value={p}>{p}</option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className={rule.projectName === 'any' ? 'text-slate-500 italic' : 'text-slate-200'}>
                                    {rule.projectName === 'any' ? 'Any Project (Wildcard)' : rule.projectName}
                                  </span>
                                )}
                              </td>
                              <td className="p-3.5 font-semibold">
                                {isEditing ? (
                                  <select
                                    value={editCountry}
                                    onChange={(e) => setEditCountry(e.target.value)}
                                    className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-750 text-slate-100"
                                  >
                                    <option value="All">All</option>
                                    {countries.map(c => (
                                      <option key={c} value={c}>{c}</option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className={['all', 'any', 'all countries'].includes(rule.country.toLowerCase()) ? 'text-slate-500 italic' : 'text-slate-200'}>
                                    {['all', 'any', 'all countries'].includes(rule.country.toLowerCase()) ? 'All Countries (Wildcard)' : rule.country}
                                  </span>
                                )}
                              </td>
                              <td className="p-3.5 font-bold text-emerald-400 font-mono">
                                {isEditing ? (
                                  <input
                                    type="number"
                                    value={editAmount}
                                    onChange={(e) => setEditAmount(Number(e.target.value))}
                                    className="w-24 text-xs px-2 py-1 bg-slate-950 border border-slate-750 text-slate-100 font-mono rounded"
                                  />
                                ) : (
                                  <span>INR {rule.amount.toLocaleString('en-IN')}</span>
                                )}
                              </td>
                              <td className="p-3.5 text-right">
                                {isEditing ? (
                                  <div className="flex gap-1.5 justify-end">
                                    <button
                                      type="button"
                                      onClick={() => handleSaveEdit(rule.id)}
                                      className="p-1.5 bg-emerald-950 border border-emerald-800 text-emerald-400 rounded-lg cursor-pointer"
                                    >
                                      <Check className="h-4 w-4" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingId(null)}
                                      className="p-1.5 bg-slate-800 border border-slate-700 text-slate-400 rounded-lg cursor-pointer"
                                    >
                                      <X className="h-4 w-4" />
                                    </button>
                                  </div>
                                ) : confirmDeleteRuleId === rule.id ? (
                                  <div className="flex gap-1.5 justify-end items-center">
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteRule(rule.id)}
                                      className="px-2 py-1 bg-rose-600 text-white text-[10px] font-bold rounded-lg cursor-pointer"
                                    >
                                      Confirm
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRuleId(null)}
                                      className="px-2 py-1 bg-slate-800 text-slate-300 text-[10px] font-bold rounded-lg cursor-pointer"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex gap-1.5 justify-end">
                                    <button
                                      type="button"
                                      onClick={() => startEditing(rule)}
                                      className="p-1.5 bg-slate-800 border border-slate-700 text-slate-300 rounded-lg cursor-pointer"
                                    >
                                      <Edit2 className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRuleId(rule.id)}
                                      className="p-1.5 bg-rose-950/40 border border-rose-900/60 text-rose-400 rounded-lg cursor-pointer"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="bg-slate-900 px-6 py-4 border-t border-slate-750 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold cursor-pointer transition-all border border-slate-700"
          >
            Close Manager
          </button>
        </div>
      </div>
    </div>
  );
}
