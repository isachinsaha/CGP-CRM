import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Lead, LeadStage, FitScore, Coordinator, LeadAuditEntry } from '../types.ts';
import { 
  X, Info, Sparkles, CheckCircle2, RefreshCw, AlertTriangle, 
  Calendar, Clipboard, Check, Star, ListTodo, History, 
  Send, Trash2, ArrowRight, CheckSquare, Square, MessageSquare, ExternalLink, Plus, PhoneCall, PhoneOff, Search, Copy, FileText, Ban, ShieldAlert, ShieldCheck, Archive
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { getCountryFlagUrl, formatCandidateName, isDefaultExperience, extractExperienceFromRemarks, getEffectiveExperience, getEffectiveIntake } from '../utils';
import { SearchableSelect } from './SearchableSelect.tsx';
import LeadWhatsAppChat from './LeadWhatsAppChat.tsx';
import {
  LeadDraft,
  loadLeadDraft,
  saveLeadDraft,
  clearLeadDraft,
  enqueueOutboxSave,
  isRetryableHttpStatus
} from '../utils/syncOutbox.ts';

interface LeadModalProps {
  lead: Lead;
  onClose: () => void;
  onLeadUpdated: (updated?: Lead) => void;
  userRole: 'admin' | 'agent';
  currentAgentId: string;
  allLeads?: Lead[];
  coordinators?: Coordinator[];
  projects?: string[];
  countries?: string[];
  positions?: string[];
  tagsList?: string[];
}

// Helper to check if a timeline log is a remark change and extract its field and value for restoration
const getRestoreAction = (text: string) => {
  const lowerText = text.toLowerCase();
  let field: 'remarks1' | 'remarks2' | 'remarks3' | 'adminRemarks' | null = null;
  if (lowerText.includes('1st remark')) field = 'remarks1';
  else if (lowerText.includes('2nd remark')) field = 'remarks2';
  else if (lowerText.includes('3rd remark')) field = 'remarks3';
  else if (lowerText.includes('admin remark')) field = 'adminRemarks';

  if (!field) return null;

  // Extract content between first and last double quotes
  const firstQuote = text.indexOf('"');
  const lastQuote = text.lastIndexOf('"');
  if (firstQuote !== -1 && lastQuote > firstQuote) {
    const content = text.substring(firstQuote + 1, lastQuote);
    if (content !== 'cleared') {
      return { field, content };
    }
  }
  return null;
};

export default function LeadModal({ 
  lead: initialLead, 
  onClose, 
  onLeadUpdated, 
  userRole, 
  currentAgentId,
  allLeads = [],
  coordinators = [],
  projects: propProjects,
  countries: propCountries,
  positions: propPositions,
  tagsList
}: LeadModalProps) {
  const [lead, setLead] = useState<Lead>(initialLead);
  const [activeLeftTab, setActiveLeftTab] = useState<'ai' | 'profile' | 'tasks' | 'timeline'>('ai');
  
  // Activity Timeline filters & search
  const [timelineFilter, setTimelineFilter] = useState<'all' | 'status' | 'remark' | 'assignment' | 'task' | 'message'>('all');
  const [timelineSearch, setTimelineSearch] = useState('');
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null);

  // Skeleton loading state for fetching historical remarks & timeline data
  const [isTimelineLoading, setIsTimelineLoading] = useState(false);
  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  const [pendingDraft, setPendingDraft] = useState<LeadDraft | null>(null);
  const [draftSavedNotice, setDraftSavedNotice] = useState(false);
  const [cloudAuditLogs, setCloudAuditLogs] = useState<LeadAuditEntry[]>([]);
  const [showAuditLedger, setShowAuditLedger] = useState(false);
  const [leadArchives, setLeadArchives] = useState<any[]>([]);
  const [showArchivesPanel, setShowArchivesPanel] = useState(false);

  // Fetch fresh activity timeline, historical remarks, audit logs, and archives directly from server/cloud
  const fetchTimelineData = async (showSkeleton = true) => {
    const targetId = lead?.id || initialLead.id;
    if (!targetId) return;
    if (showSkeleton) setIsTimelineLoading(true);
    const start = Date.now();
    try {
      const [leadRes, auditRes] = await Promise.all([
        fetch(`/api/leads/${encodeURIComponent(targetId)}?fresh=1`, { cache: 'no-store' }),
        fetch(`/api/leads/${encodeURIComponent(targetId)}/audit-logs`, { cache: 'no-store' }).catch(() => null)
      ]);
      if (leadRes.ok) {
        const freshLead = await leadRes.json();
        if (freshLead) {
          setLead(prev => ({
            ...prev,
            ...freshLead,
            timeline: freshLead.timeline || prev.timeline || []
          }));
          // Hydrate non-dirty formFields so compacted/stale list data never hides existing remarks
          setFormFields(prev => {
            const dirty = dirtyFieldsRef.current;
            return {
              ...prev,
              remarks1: dirty.has('remarks1') ? prev.remarks1 : (freshLead.remarks1 || ''),
              remarks2: dirty.has('remarks2') ? prev.remarks2 : (freshLead.remarks2 || ''),
              remarks3: dirty.has('remarks3') ? prev.remarks3 : (freshLead.remarks3 || ''),
              adminRemarks: dirty.has('adminRemarks')
                ? prev.adminRemarks
                : (String(freshLead.adminRemarks || '').trim().toLowerCase() === 'inbound whatsapp ad enquiry' ? '' : (freshLead.adminRemarks || '')),
              notes: dirty.has('notes') ? prev.notes : (freshLead.notes || ''),
              stage: dirty.has('stage') ? prev.stage : (freshLead.stage || prev.stage),
              assignedTo: dirty.has('assignedTo') ? prev.assignedTo : (freshLead.assignedTo ?? prev.assignedTo),
              callConnected: dirty.has('callConnected')
                ? prev.callConnected
                : (freshLead.callConnected || (freshLead.remarks1 ? 'connected' : prev.callConnected)),
              cvTextContent: freshLead.cvTextContent ?? prev.cvTextContent,
              deletedDocuments: (freshLead as any).deletedDocuments ?? prev.deletedDocuments
            };
          });
          if (freshLead.hasArchivedHistory || activeLeftTab === 'timeline') {
            fetch(`/api/leads/${encodeURIComponent(targetId)}/archives`, { cache: 'no-store' })
              .then(r => (r.ok ? r.json() : null))
              .then(arcData => {
                if (arcData && Array.isArray(arcData.chunks)) {
                  setLeadArchives(arcData.chunks);
                }
              })
              .catch(() => {});
          }
        }
      }
      if (auditRes && auditRes.ok) {
        const auditData = await auditRes.json().catch(() => null);
        if (auditData && Array.isArray(auditData.logs)) {
          setCloudAuditLogs(auditData.logs);
        }
      }
    } catch (err) {
      console.error('Error fetching timeline data:', err);
    } finally {
      if (showSkeleton) {
        const elapsed = Date.now() - start;
        const remaining = Math.max(0, 350 - elapsed);
        setTimeout(() => setIsTimelineLoading(false), remaining);
      }
    }
  };

  // Fetch full lead record once on lead change (timeline + uncompacted remarks/docs) and on timeline tab switch
  useEffect(() => {
    fetchTimelineData(activeLeftTab === 'timeline');
  }, [activeLeftTab, initialLead.id]);

  // Computed timeline items filtered by category and search query
  const timelineCounts = useMemo(() => {
    const list = lead.timeline || [];
    return {
      total: list.length,
      status: list.filter(e => e.type === 'status').length,
      remark: list.filter(e => e.type === 'remark').length,
      assignment: list.filter(e => e.type === 'assignment').length,
      task: list.filter(e => e.type === 'task').length,
      message: list.filter(e => e.type === 'message').length,
    };
  }, [lead.timeline]);

  const filteredTimeline = useMemo(() => {
    if (!lead.timeline || !Array.isArray(lead.timeline)) return [];
    let list = lead.timeline.slice().reverse();
    if (timelineFilter !== 'all') {
      list = list.filter(e => e.type === timelineFilter);
    }
    if (timelineSearch.trim()) {
      const q = timelineSearch.trim().toLowerCase();
      list = list.filter(e => 
        (e.text && e.text.toLowerCase().includes(q)) ||
        (e.actor && e.actor.toLowerCase().includes(q))
      );
    }
    return list;
  }, [lead.timeline, timelineFilter, timelineSearch]);
  
  // Custom Task builder inputs
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDueDate, setNewTaskDueDate] = useState(new Date().toISOString().split('T')[0]);
  const [isCopiedId, setIsCopiedId] = useState<string | null>(null);

  const [isRequalifying, setIsRequalifying] = useState(false);
  const [tags, setTags] = useState<string[]>(initialLead.tags || []);
  const [tagInputVal, setTagInputVal] = useState('');
  const [tagError, setTagError] = useState<string | null>(null);

  // Block Candidate States & Handlers
  const [isBlockModalOpen, setIsBlockModalOpen] = useState(false);
  const [blockReasonOption, setBlockReasonOption] = useState('No passport / Not eligible');
  const [customBlockReason, setCustomBlockReason] = useState('');
  const [isBlocking, setIsBlocking] = useState(false);

  const handleBlockCandidate = async () => {
    try {
      setIsBlocking(true);
      const finalReason = blockReasonOption === 'Custom' 
        ? (customBlockReason.trim() || 'Blocked by Coordinator') 
        : blockReasonOption;

      const res = await fetch(`/api/leads/${lead.id}/block`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId
        },
        body: JSON.stringify({ reason: finalReason })
      });

      if (res.ok) {
        const data = await res.json();
        setIsBlockModalOpen(false);
        setCustomBlockReason('');
        if (data.lead) {
          setLead(data.lead);
          onLeadUpdated(data.lead);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setSaveError(err.error || 'Failed to block candidate.');
      }
    } catch (e: any) {
      setSaveError(e?.message || 'Error blocking candidate.');
    } finally {
      setIsBlocking(false);
    }
  };

  const handleUnblockCandidate = async () => {
    if (!confirm(`Are you sure you want to UNBLOCK ${lead.name || 'this candidate'}? Incoming messages will be re-enabled.`)) {
      return;
    }
    try {
      setIsBlocking(true);
      const res = await fetch(`/api/leads/${lead.id}/unblock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId
        }
      });

      if (res.ok) {
        const data = await res.json();
        if (data.lead) {
          setLead(data.lead);
          onLeadUpdated(data.lead);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setSaveError(err.error || 'Failed to unblock candidate.');
      }
    } catch (e: any) {
      setSaveError(e?.message || 'Error unblocking candidate.');
    } finally {
      setIsBlocking(false);
    }
  };

  // Collect all unique existing tags dynamically from all current leads + bootstrap defaults (case-insensitive deduplicated)
  const allExistingTags = useMemo(() => {
    const uniqueMap = new Map<string, string>(); // lowercase -> original case
    const defaults = tagsList && tagsList.length > 0 ? tagsList : [
      'Chef', 'Nurse', 'Waiter', 'Waitress', 'Driver', 'Accountant', 
      'Manager', 'Sales', 'Developer', 'Electrician', 'Plumber', 
      'Receptionist', 'Housekeeper', 'Security', 'Painter', 'Mechanic', 'Operator'
    ];
    defaults.forEach(t => {
      const trimmed = t.trim();
      if (trimmed) {
        uniqueMap.set(trimmed.toLowerCase(), trimmed);
      }
    });
    
    if (Array.isArray(allLeads)) {
      allLeads.forEach(l => {
        if (l.tags && Array.isArray(l.tags)) {
          l.tags.forEach(t => {
            if (t && typeof t === 'string' && t.trim()) {
              const trimmed = t.trim();
              const lower = trimmed.toLowerCase();
              if (!uniqueMap.has(lower)) {
                uniqueMap.set(lower, trimmed);
              }
            }
          });
        }
      });
    }
    return Array.from(uniqueMap.values()).sort((a, b) => a.localeCompare(b));
  }, [allLeads, tagsList]);

  // Filter matched suggestions based on what the user is typing
  const suggestedTags = useMemo(() => {
    const val = tagInputVal.trim().toLowerCase();
    if (val.length < 1) return []; // Auto-suggest after typing 1 or more characters
    return allExistingTags.filter(
      t => t.toLowerCase().includes(val) && !tags.some(existing => existing.toLowerCase() === t.toLowerCase())
    ).slice(0, 8); // Limit to top 8 suggestions matching anywhere in string
  }, [tagInputVal, allExistingTags, tags]);

  const handleAddTag = (rawVal: string) => {
    setTagError(null);
    const val = rawVal.trim();
    if (!val) return;

    const lowerVal = val.toLowerCase();
    
    // Check if it is already assigned to this candidate
    if (tags.some(t => t.toLowerCase() === lowerVal)) {
      setTagError(`Tag "${val}" already exists on this candidate.`);
      setTimeout(() => setTagError(null), 4000);
      return;
    }

    // Match case-insensitively with allExistingTags
    const existingMatch = allExistingTags.find(t => t.toLowerCase() === lowerVal);
    const finalTag = existingMatch || val; // Reuse existing casing if matched, otherwise keep as typed

    dirtyFieldsRef.current.add('tags');
    setTags([...tags, finalTag]);
    setTagInputVal('');
  };

  const [projects, setProjects] = useState<string[]>(() => {
    if (propProjects && propProjects.length > 0) return propProjects;
    const saved = localStorage.getItem('crm_projects');
    return saved ? JSON.parse(saved) : ['Napkin affairs', 'Alltoobi', 'Lulu hypermarket', 'General Intake'];
  });
  const [isAddingProject, setIsAddingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');

  useEffect(() => {
    if (propProjects && propProjects.length > 0) {
      setProjects(propProjects);
    }
  }, [propProjects]);

  useEffect(() => {
    localStorage.setItem('crm_projects', JSON.stringify(projects));
  }, [projects]);

  // Editable Form fields supporting entire spreadsheet columns of Career Growth Placement
  const [formFields, setFormFields] = useState({
    name: initialLead.name,
    phone: initialLead.phone,
    alternateNo: initialLead.alternateNo || '',
    email: initialLead.email || '',
    campaign: initialLead.campaign || '',
    budget: initialLead.budget,
    budgetRaw: initialLead.budgetRaw,
    fitScore: initialLead.fitScore,
    stage: initialLead.stage,
    notes: initialLead.notes || '',
    
    serialNo: initialLead.serialNo || '',
    entryDate: initialLead.entryDate || '',
    assignDate: initialLead.assignDate || '',
    gender: initialLead.gender || 'Not defined',
    age: (initialLead.age !== undefined && initialLead.age !== null) ? String(initialLead.age) : '',
    origin: initialLead.origin || '',
    country: initialLead.country || '',
    position: initialLead.position || '',
    experience: initialLead.experience || '',
    qualification: initialLead.qualification || '',
    adminRemarks:
      String(initialLead.adminRemarks || '').trim().toLowerCase() === 'inbound whatsapp ad enquiry'
        ? ''
        : initialLead.adminRemarks || '',
    assignedTo: initialLead.assignedTo || '',
    importance: initialLead.importance !== undefined ? Number(initialLead.importance) : 3,
    remarks1: initialLead.remarks1 || '',
    remarks2: initialLead.remarks2 || '',
    remarks3: initialLead.remarks3 || '',
    callConnected: initialLead.callConnected || (initialLead.remarks1 ? 'connected' : 'not_connected'),
    source: initialLead.source || '',
    project: initialLead.project || '',
    docPassportCopy: initialLead.docPassportCopy === true,
    passportCopyUrl: initialLead.passportCopyUrl || '',
    passportCopyName: initialLead.passportCopyName || '',
    docResume: initialLead.docResume === true,
    resumeUrl: initialLead.resumeUrl || '',
    resumeName: initialLead.resumeName || '',
    cvTextContent: initialLead.cvTextContent || '',
    deletedDocuments: (initialLead as any).deletedDocuments || [],
    docOfficeVisited: initialLead.docOfficeVisited === true,
    docOthers: initialLead.docOthers === true,
    docInterviewAttended: initialLead.docInterviewAttended === true,
    docEcrPassport: initialLead.docEcrPassport === true,
    reminderEnabled: !!initialLead.reminderEnabled,
    autoReplySent: initialLead.autoReplySent === true,
    intake: getEffectiveIntake(initialLead)
  });

  const [savingForm, setSavingForm] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [passportUploading, setPassportUploading] = useState(false);
  const [resumeUploading, setResumeUploading] = useState(false);
  const [passportError, setPassportError] = useState<string | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [isGeneratingCv, setIsGeneratingCv] = useState(false);
  
  // Call connection verification popup state variables
  const [showConnectionCheckModal, setShowConnectionCheckModal] = useState(false);
  const [isNotConnectedMode, setIsNotConnectedMode] = useState(false);
  const [popupTaskTitle, setPopupTaskTitle] = useState('Follow-up Callback');
  const [popupTaskDueDate, setPopupTaskDueDate] = useState(() => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return tomorrow.toISOString().split('T')[0];
  });
  const [popupError, setPopupError] = useState<string | null>(null);

  // Compute remarks changes and active tasks; never block Save when remarks are being committed
  const remarksChanged =
    (formFields.remarks1 || '').trim() !== (lead.remarks1 || '').trim() ||
    (formFields.remarks2 || '').trim() !== (lead.remarks2 || '').trim() ||
    (formFields.remarks3 || '').trim() !== (lead.remarks3 || '').trim();
  const activeTasksCount = (lead.tasks || []).filter((t: any) => !t.completed).length;
  const isSaveButtonDisabled = !remarksChanged && formFields.callConnected === 'not_connected' && activeTasksCount === 0;
  const isFirstMountOrChangeRef = useRef<boolean>(true);

  // Sync state on lead changes & check for any recoverable unsaved local draft
  useEffect(() => {
    dirtyFieldsRef.current = new Set();
    setSaveError(null);
    setSaveSuccess(false);
    setDraftSavedNotice(false);
    setCloudAuditLogs([]);
    setLeadArchives([]);
    setShowAuditLedger(false);
    setShowArchivesPanel(false);
    setLead(initialLead);
    setTags(initialLead.tags || []);
    const baseFields = {
      name: initialLead.name,
      phone: initialLead.phone,
      alternateNo: initialLead.alternateNo || '',
      email: initialLead.email || '',
      campaign: initialLead.campaign || '',
      budget: initialLead.budget,
      budgetRaw: initialLead.budgetRaw,
      fitScore: initialLead.fitScore,
      stage: initialLead.stage,
      notes: initialLead.notes || '',
      
      serialNo: initialLead.serialNo || '',
      entryDate: initialLead.entryDate || '',
      assignDate: initialLead.assignDate || '',
      gender: initialLead.gender || 'Not defined',
      age: (initialLead.age !== undefined && initialLead.age !== null) ? String(initialLead.age) : '',
      origin: initialLead.origin || '',
      country: initialLead.country || '',
      position: initialLead.position || '',
      experience: initialLead.experience || '',
      qualification: initialLead.qualification || '',
      adminRemarks:
        String(initialLead.adminRemarks || '').trim().toLowerCase() === 'inbound whatsapp ad enquiry'
          ? ''
          : initialLead.adminRemarks || '',
      assignedTo: initialLead.assignedTo || '',
      importance: initialLead.importance !== undefined ? Number(initialLead.importance) : 3,
      remarks1: initialLead.remarks1 || '',
      remarks2: initialLead.remarks2 || '',
      remarks3: initialLead.remarks3 || '',
      callConnected: initialLead.callConnected || (initialLead.remarks1 ? 'connected' : 'not_connected'),
      source: initialLead.source || '',
      project: initialLead.project || '',
      docPassportCopy: initialLead.docPassportCopy === true,
      passportCopyUrl: initialLead.passportCopyUrl || '',
      passportCopyName: initialLead.passportCopyName || '',
      docResume: initialLead.docResume === true,
      resumeUrl: initialLead.resumeUrl || '',
      resumeName: initialLead.resumeName || '',
      cvTextContent: initialLead.cvTextContent || '',
      deletedDocuments: (initialLead as any).deletedDocuments || [],
      docOfficeVisited: initialLead.docOfficeVisited === true,
      docOthers: initialLead.docOthers === true,
      docInterviewAttended: initialLead.docInterviewAttended === true,
      docEcrPassport: initialLead.docEcrPassport === true,
      reminderEnabled: !!initialLead.reminderEnabled,
      autoReplySent: initialLead.autoReplySent === true,
      intake: getEffectiveIntake(initialLead)
    };
    setFormFields(baseFields);

    const existingDraft = loadLeadDraft(initialLead.id);
    if (existingDraft && Array.isArray(existingDraft.dirtyFields) && existingDraft.dirtyFields.length > 0) {
      const hasDifference = existingDraft.dirtyFields.some((fieldKey) => {
        if (fieldKey === 'tags') {
          return JSON.stringify(existingDraft.tags || []) !== JSON.stringify(initialLead.tags || []);
        }
        return String(existingDraft.fields?.[fieldKey] ?? '') !== String((baseFields as any)[fieldKey] ?? '');
      });
      if (hasDifference) {
        setPendingDraft(existingDraft);
      } else {
        clearLeadDraft(initialLead.id);
        setPendingDraft(null);
      }
    } else {
      setPendingDraft(null);
    }

    isFirstMountOrChangeRef.current = true;
  }, [initialLead.id]);

  // Dynamically synthesize extracted skills from lead position, experience, qualification, requirements, and tags
  const extractedSkills = useMemo(() => {
    const list: string[] = [];
    const seen = new Set<string>();

    const add = (val?: string) => {
      if (!val) return;
      const cleaned = val.trim();
      if (!cleaned) return;
      const lower = cleaned.toLowerCase();
      if (lower === 'whatsapp inbound' || lower === 'general openings' || lower === 'fresh criteria' || lower === 'not defined' || lower === 'fresher' || lower === 'none') return;
      if (!seen.has(lower)) {
        seen.add(lower);
        list.push(cleaned);
      }
    };

    if (lead.position) add(lead.position);
    if (lead.experience) add(lead.experience);
    if (lead.qualification) add(lead.qualification);

    if (Array.isArray(lead.requirements)) {
      lead.requirements.forEach(r => add(r));
    }

    if (Array.isArray(lead.tags)) {
      lead.tags.forEach(t => add(t));
    }

    return list;
  }, [lead.position, lead.experience, lead.qualification, lead.requirements, lead.tags]);

  // Zero-Data-Loss Local Draft Auto-Save (debounced ~300ms whenever fields are dirty; only saved to cloud on explicit Submit)
  useEffect(() => {
    if (isFirstMountOrChangeRef.current) {
      isFirstMountOrChangeRef.current = false;
      return;
    }
    if (dirtyFieldsRef.current.size === 0) return;
    const targetLeadId = lead?.id || initialLead.id;
    if (!targetLeadId) return;
    const timer = setTimeout(() => {
      saveLeadDraft({
        leadId: targetLeadId,
        leadName: formFields.name || lead?.name || 'Candidate',
        fields: formFields,
        tags,
        dirtyFields: Array.from(dirtyFieldsRef.current),
        updatedAt: new Date().toISOString()
      });
      setDraftSavedNotice(true);
    }, 300);
    return () => clearTimeout(timer);
  }, [formFields, tags, lead?.id, initialLead.id]);

  const handleFieldChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    dirtyFieldsRef.current.add(name);
    setFormFields(prev => {
      const updated = {
        ...prev,
        [name]: value
      };
      
      // Auto-move stage from 'new' to 'negotiating' when the 1'st remark is logged
      if (
        prev.stage === 'new' &&
        ['remarks1', 'remarks2', 'remarks3'].includes(name) &&
        value.trim() !== ''
      ) {
        updated.stage = 'negotiating';
        dirtyFieldsRef.current.add('stage');
      }

      // Automatically extract experience from remarks if experience is not explicitly filled
      if (
        ['remarks1', 'remarks2', 'remarks3', 'adminRemarks'].includes(name) &&
        isDefaultExperience(prev.experience)
      ) {
        const autoExtracted = extractExperienceFromRemarks(value);
        if (autoExtracted) {
          updated.experience = autoExtracted;
          dirtyFieldsRef.current.add('experience');
        }
      }
      
      return updated;
    });
  };

  // Reusable document file uploader supporting Base64 upload with 3MB restriction
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>, type: 'passport' | 'resume') => {
    const file = e.target.files?.[0];
    if (!file) return;

    const setError = type === 'passport' ? setPassportError : setResumeError;
    const setUploading = type === 'passport' ? setPassportUploading : setResumeUploading;

    setError(null);

    // Strict 3MB size limit check
    const MAX_SIZE = 3 * 1024 * 1024; // 3MB in bytes
    if (file.size > MAX_SIZE) {
      setError(`File too large (${(file.size / (1024 * 1024)).toFixed(2)} MB). Max limit is 3.00 MB.`);
      return;
    }

    setUploading(true);

    try {
      const reader = new FileReader();
      reader.onload = async () => {
        const base64Data = reader.result as string;
        try {
          const response = await fetch('/api/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              fileName: file.name,
              fileType: file.type,
              base64Data
            })
          });

          const data = await response.json();
          if (response.ok && data.success) {
            dirtyFieldsRef.current.add(type === 'passport' ? 'passportCopyUrl' : 'resumeUrl');
            setFormFields(prev => ({
              ...prev,
              [type === 'passport' ? 'passportCopyUrl' : 'resumeUrl']: data.url,
              [type === 'passport' ? 'passportCopyName' : 'resumeName']: file.name,
              [type === 'passport' ? 'docPassportCopy' : 'docResume']: true
            }));
          } else {
            setError(data.error || 'Failed to upload file to server');
          }
        } catch (uploadErr) {
          setError('Server connection failed. Could not upload file.');
        } finally {
          setUploading(false);
        }
      };

      reader.onerror = () => {
        setError('Failed to read the file local content.');
        setUploading(false);
      };

      reader.readAsDataURL(file);
    } catch (err) {
      setError('An unexpected error occurred.');
      setUploading(false);
    }
  };

  const handleGenerateDigitalCv = async () => {
    setIsGeneratingCv(true);
    setResumeError(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}/generate-cv`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setFormFields(prev => ({
          ...prev,
          resumeUrl: data.resumeUrl,
          resumeName: data.resumeName,
          docResume: true
        }));
        const nextLead = data.lead || {
          ...lead,
          resumeUrl: data.resumeUrl,
          resumeName: data.resumeName,
          docResume: true
        };
        setLead(nextLead);
        onLeadUpdated(nextLead);
      } else {
        setResumeError(data.error || 'Failed to generate digital CV');
      }
    } catch (err) {
      setResumeError('Network connection failed. Could not generate CV.');
    } finally {
      setIsGeneratingCv(false);
    }
  };

  // Securely backups a document to candidate's deletedDocuments Recycle Bin before removing active pointers
  const deleteDocumentSecurely = (type: 'passport' | 'resume') => {
    const docUrl = type === 'passport' ? formFields.passportCopyUrl : formFields.resumeUrl;
    const docName = type === 'passport' ? formFields.passportCopyName : formFields.resumeName;
    if (!docUrl) return;

    const backupDoc = {
      id: Math.random().toString(36).substring(2, 9),
      type,
      url: docUrl,
      name: docName || (type === 'passport' ? 'passport_copy' : 'resume_cv'),
      deletedAt: new Date().toISOString(),
      deletedBy: userRole === 'admin' ? 'Administrator' : `Agent (${currentAgentId})`
    };

    dirtyFieldsRef.current.add('deletedDocuments');
    setFormFields(prev => ({
      ...prev,
      [type === 'passport' ? 'passportCopyUrl' : 'resumeUrl']: '',
      [type === 'passport' ? 'passportCopyName' : 'resumeName']: '',
      deletedDocuments: [...((prev as any).deletedDocuments || []), backupDoc]
    }));
  };

  // Restores a previously soft-deleted document from the candidate's custom Recycle Bin
  const restoreDocumentSecurely = (backupId: string) => {
    const backups = (formFields as any).deletedDocuments || [];
    const backupDoc = backups.find((d: any) => d.id === backupId);
    if (!backupDoc) return;

    dirtyFieldsRef.current.add('deletedDocuments');
    setFormFields(prev => {
      const filteredBackups = ((prev as any).deletedDocuments || []).filter((d: any) => d.id !== backupId);
      return {
        ...prev,
        [backupDoc.type === 'passport' ? 'passportCopyUrl' : 'resumeUrl']: backupDoc.url,
        [backupDoc.type === 'passport' ? 'passportCopyName' : 'resumeName']: backupDoc.name,
        [backupDoc.type === 'passport' ? 'docPassportCopy' : 'docResume']: true,
        deletedDocuments: filteredBackups
      };
    });
  };

  // Permanently purges a backup from the candidate's custom Recycle Bin
  const purgeBackupSecurely = (backupId: string) => {
    dirtyFieldsRef.current.add('deletedDocuments');
    setFormFields(prev => ({
      ...prev,
      deletedDocuments: ((prev as any).deletedDocuments || []).filter((d: any) => d.id !== backupId)
    }));
  };

  // Submit profile updates to backend server
  const saveProfileEdits = async (
    e?: React.FormEvent,
    isBypassed?: boolean,
    overrideCallConnected?: string,
    customTasks?: any[],
    customTimeline?: any[]
  ) => {
    if (e) e.preventDefault();
    if (savingForm) return;

    // Check if any of the three remarks was changed (entered or edited)
    const hasRemarkEdits =
      (formFields.remarks1 || '').trim() !== (lead.remarks1 || '').trim() ||
      (formFields.remarks2 || '').trim() !== (lead.remarks2 || '').trim() ||
      (formFields.remarks3 || '').trim() !== (lead.remarks3 || '').trim();

    // Intercept with the connection popup modal if a remark changed and we aren't bypassed
    if (hasRemarkEdits && !isBypassed) {
      setPopupError(null);
      setIsNotConnectedMode(false);
      setShowConnectionCheckModal(true);
      return;
    }

    // Validation for "Not Connected" calls - Callback task must be scheduled
    const effectiveCallConnected = overrideCallConnected || formFields.callConnected;
    if (effectiveCallConnected === 'not_connected') {
      const activeTasks = customTasks || lead.tasks || [];
      const remainingTasks = activeTasks.filter(t => !t.completed).length;
      if (remainingTasks === 0) {
        setSaveError("Action Required: When the call is marked as 'Not Connected', you must schedule a callback task/reminder before saving.");
        return;
      }
    }

    // Strict rule: Moving a lead into Strong Opportunity requires an uploaded CV/Resume file
    const effectiveResumeUrl = String(formFields.resumeUrl ?? lead.resumeUrl ?? '').trim();
    if (
      formFields.stage === 'strong_opportunity' &&
      lead.stage !== 'strong_opportunity' &&
      !effectiveResumeUrl
    ) {
      setSaveError("CV/Resume must be uploaded before moving this lead to Strong Opportunity.");
      return;
    }

    setSavingForm(true);
    setSaveSuccess(false);
    setSaveError(null);

    try {
      const actorRole = userRole;
      const actorId = currentAgentId;

      // Compute effective experience if default or blank
      let finalExp = formFields.experience;
      if (isDefaultExperience(finalExp)) {
        const autoExp = getEffectiveExperience(formFields);
        if (!isDefaultExperience(autoExp)) {
          finalExp = autoExp;
        }
      }

      // Only authorize clearing a remark when it was non-empty on lead, is now blank, and was explicitly edited
      const remarkFieldNames = ['remarks1', 'remarks2', 'remarks3', 'adminRemarks', 'notes'] as const;
      const clearedRemarks = remarkFieldNames.filter((key) => {
        const prevVal = String((lead as any)[key] || '').trim();
        const nextVal = String((formFields as any)[key] || '').trim();
        return prevVal !== '' && nextVal === '' && dirtyFieldsRef.current.has(key);
      });

      const prevCoordClean = String(lead.assignedTo || '').trim().toLowerCase();
      const prevHasRealCoord = prevCoordClean !== '' && prevCoordClean !== 'unassigned' && prevCoordClean !== 'all';
      const nextCoordClean = String(formFields.assignedTo || '').trim().toLowerCase();
      const nextHasRealCoord = nextCoordClean !== '' && nextCoordClean !== 'unassigned' && nextCoordClean !== 'all';
      const explicitAssignedChange = dirtyFieldsRef.current.has('assignedTo');

      // Build fields payload with optional overrides
      const payload: any = {
        ...formFields,
        assignedTo: (!explicitAssignedChange && prevHasRealCoord && !nextHasRealCoord)
          ? lead.assignedTo
          : formFields.assignedTo,
        allowUnassign: Boolean(explicitAssignedChange && prevHasRealCoord && !nextHasRealCoord),
        experience: finalExp,
        age: Number(formFields.age) || 0,
        importance: Number(formFields.importance) || 3,
        tags,
        clearedRemarks,
        allowClearRemarks: clearedRemarks.length > 0
      };

      if (overrideCallConnected) {
        payload.callConnected = overrideCallConnected;
      }
      if (customTasks) {
        payload.tasks = customTasks;
      } else if (payload.callConnected === 'connected' && Array.isArray(lead.tasks)) {
        const todayStr = new Date().toISOString().split('T')[0];
        const hasPastTasks = lead.tasks.some(t => !t.completed && t.dueDate <= todayStr);
        if (hasPastTasks) {
          const nowIso = new Date().toISOString();
          const resolvedTasks = lead.tasks.map(t => {
            if (!t.completed && t.dueDate <= todayStr) {
              return { ...t, completed: true, completedAt: nowIso };
            }
            return t;
          });
          payload.tasks = resolvedTasks;
        }
      }
      if (customTimeline) {
        payload.timeline = customTimeline;
      }

      try {
        const res = await fetch(`/api/leads/${lead.id}`, {
          method: 'PUT',
          headers: { 
            'Content-Type': 'application/json',
            'x-user-role': actorRole,
            'x-agent-id': actorId,
            'x-source-view': 'lead_modal'
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          clearLeadDraft(lead.id);
          setPendingDraft(null);
          setDraftSavedNotice(false);
          setLead(data);
          setTags(data.tags || []);
          dirtyFieldsRef.current.clear();
          setFormFields(prev => ({
            ...prev,
            name: data.name ?? prev.name,
            phone: data.phone ?? prev.phone,
            alternateNo: data.alternateNo ?? '',
            stage: data.stage ?? prev.stage,
            callConnected: data.callConnected || prev.callConnected,
            remarks1: data.remarks1 || '',
            remarks2: data.remarks2 || '',
            remarks3: data.remarks3 || '',
            adminRemarks:
              String(data.adminRemarks || '').trim().toLowerCase() === 'inbound whatsapp ad enquiry'
                ? ''
                : data.adminRemarks || '',
            notes: data.notes || '',
            experience: data.experience ?? prev.experience,
            assignDate: data.assignDate ?? prev.assignDate,
            serialNo: data.serialNo ?? prev.serialNo,
            intake: getEffectiveIntake(data)
          }));
          onLeadUpdated(data);
          setSaveSuccess(true);
          setSaveError(null);
          // Refresh immutable cloud audit ledger
          fetch(`/api/leads/${encodeURIComponent(lead.id)}/audit-logs`, { cache: 'no-store' })
            .then(r => (r.ok ? r.json() : null))
            .then(a => { if (a?.logs) setCloudAuditLogs(a.logs); })
            .catch(() => {});
          setTimeout(() => setSaveSuccess(false), 2500);
        } else {
          const errMsg = data.error || `Server error (HTTP ${res.status})`;
          if (isRetryableHttpStatus(res.status)) {
            enqueueOutboxSave({
              leadId: lead.id,
              leadName: formFields.name || lead.name,
              phone: formFields.phone || lead.phone,
              payload,
              headers: { role: actorRole, agentId: actorId, sourceView: 'lead_modal' },
              lastError: errMsg
            });
            setSaveError(`Cloud unavailable (${errMsg}). Your edits are safely queued in Pending Cloud Sync and will auto-retry.`);
          } else {
            setSaveError(errMsg);
          }
        }
      } catch (networkErr: any) {
        const errMsg = networkErr?.message || 'Network offline';
        enqueueOutboxSave({
          leadId: lead.id,
          leadName: formFields.name || lead.name,
          phone: formFields.phone || lead.phone,
          payload,
          headers: { role: actorRole, agentId: actorId, sourceView: 'lead_modal' },
          lastError: errMsg
        });
        setSaveError(`Offline / connection dropped (${errMsg}). Your edits are safely queued in Pending Cloud Sync and will auto-retry.`);
      }
    } catch (err: any) {
      console.error('Failed to update lead fields', err);
      setSaveError(err?.message || 'Unexpected error while preparing lead update. Your edits are still in the box.');
    } finally {
      setSavingForm(false);
    }
  };

  // Trigger Gemini dynamic AI qualifications re-parsing
  const triggerRequalification = async () => {
    setIsRequalifying(true);
    try {
      const res = await fetch(`/api/leads/${lead.id}/ai-requalify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (res.ok) {
        setLead(data);
        onLeadUpdated(data);
      }
    } catch (err) {
      console.error('AI Requalification query failed', err);
    } finally {
      setIsRequalifying(false);
    }
  };

  // Add a task & log it to timeline
  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTaskTitle.trim()) return;

    const newTask = {
      id: `task_${Date.now()}`,
      title: newTaskTitle.trim(),
      dueDate: newTaskDueDate || new Date().toISOString().split('T')[0],
      completed: false,
      createdAt: new Date().toISOString()
    };

    const updatedTasks = [...(lead.tasks || []), newTask];
    
    const actor = userRole === 'admin' ? 'Administrator' : `Agent (${currentAgentId})`;
    const updatedTimeline = [
      ...(lead.timeline || []),
      {
        id: `tl_${Date.now()}_task`,
        type: 'task' as const,
        text: `Scheduled new telecaller task: "${newTaskTitle.trim()}" (Due: ${newTaskDueDate})`,
        actor,
        timestamp: new Date().toISOString()
      }
    ];

    setSaveError(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}`, {
        method: 'PUT',
        headers: { 
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId,
          'x-source-view': 'lead_modal'
        },
        body: JSON.stringify({ tasks: updatedTasks, timeline: updatedTimeline })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setLead(data);
        setNewTaskTitle('');
        onLeadUpdated(data);
      } else {
        setSaveError(data.error || 'Failed to save new task to cloud database.');
      }
    } catch (err: any) {
      console.error('Failed to save new task', err);
      setSaveError(err?.message || 'Network error while saving new task.');
    }
  };

  // Toggle task status & log to timeline
  const handleToggleTask = async (taskId: string) => {
    const nowIso = new Date().toISOString();
    const updatedTasks = (lead.tasks || []).map(t => {
      if (t.id === taskId) {
        const nextCompleted = !t.completed;
        return {
          ...t,
          completed: nextCompleted,
          completedAt: nextCompleted ? nowIso : t.completedAt,
          reopenedAt: !nextCompleted ? nowIso : t.reopenedAt
        };
      }
      return t;
    });

    const targetTask = (lead.tasks || []).find(t => t.id === taskId);
    const actionText = targetTask?.completed ? 'Reopened follow-up task' : 'Completed follow-up task';
    const actor = userRole === 'admin' ? 'Administrator' : `Agent (${currentAgentId})`;

    const updatedTimeline = [
      ...(lead.timeline || []),
      {
        id: `tl_${Date.now()}_task_toggle`,
        type: 'task' as const,
        text: `${actionText}: "${targetTask?.title}"`,
        actor,
        timestamp: new Date().toISOString()
      }
    ];

    setSaveError(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}`, {
        method: 'PUT',
        headers: { 
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId,
          'x-source-view': 'lead_modal'
        },
        body: JSON.stringify({ 
          tasks: updatedTasks, 
          timeline: updatedTimeline
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setLead(data);
        onLeadUpdated(data);
      } else {
        setSaveError(data.error || 'Failed to update task status in cloud database.');
      }
    } catch (err: any) {
      console.error('Failed to toggle task status', err);
      setSaveError(err?.message || 'Network error while updating task status.');
    }
  };

  // Delete a task
  const handleDeleteTask = async (taskId: string) => {
    const targetTask = (lead.tasks || []).find(t => t.id === taskId);
    const updatedTasks = (lead.tasks || []).filter(t => t.id !== taskId);
    const actor = userRole === 'admin' ? 'Administrator' : `Agent (${currentAgentId})`;

    const updatedTimeline = [
      ...(lead.timeline || []),
      {
        id: `tl_${Date.now()}_task_delete`,
        type: 'task' as const,
        text: `Deleted follow-up task: "${targetTask?.title || 'Unknown Task'}"`,
        actor,
        timestamp: new Date().toISOString()
      }
    ];

    setSaveError(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}`, {
        method: 'PUT',
        headers: { 
          'Content-Type': 'application/json',
          'x-user-role': userRole,
          'x-agent-id': currentAgentId,
          'x-source-view': 'lead_modal'
        },
        body: JSON.stringify({ 
          tasks: updatedTasks, 
          timeline: updatedTimeline
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setLead(data);
        onLeadUpdated(data);
      } else {
        setSaveError(data.error || 'Failed to delete task from cloud database.');
      }
    } catch (err: any) {
      console.error('Failed to remove task', err);
      setSaveError(err?.message || 'Network error while deleting task.');
    }
  };

  const copyToClipboard = (text: string, templateId: string) => {
    navigator.clipboard.writeText(text);
    setIsCopiedId(templateId);
    setTimeout(() => setIsCopiedId(null), 2500);
  };

  const getFitStyle = (score: FitScore) => {
    switch (score) {
      case 'high': return 'bg-emerald-500 text-white border-emerald-600';
      case 'medium': return 'bg-teal-500 text-white border-teal-600';
      case 'low': return 'bg-amber-500 text-white border-amber-600';
      case 'unqualified': return 'bg-slate-400 text-white border-slate-500';
      default: return 'bg-slate-400 text-white border-slate-500';
    }
  };

  const isSubAgent = userRole === 'agent';

  return (
    <motion.div 
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.2 }}
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4 text-left" 
      id="cgp-leads-modal"
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95, y: 15 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 380, damping: 26 }}
        className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-[1560px] h-[95vh] flex flex-col overflow-hidden text-slate-100 dark:text-slate-100 text-sm"
      >
        
        {/* Header ribbon */}
        <div className="bg-white dark:bg-slate-900 text-slate-100 dark:text-slate-100 px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row gap-3 justify-between lg:items-center shrink-0 shadow-2xs">
          <div className="flex items-center gap-3">
            <div className="p-2 border border-slate-200 dark:border-slate-700 rounded-full text-slate-700 dark:text-slate-300 shrink-0">
              <Info className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-black text-slate-100 dark:text-white text-xl tracking-tight uppercase">{formatCandidateName(lead.name)}</h3>
                {lead.isBlocked && (
                  <span className="text-xs bg-red-600 text-white font-black px-3 py-0.5 rounded-full uppercase flex items-center gap-1 shadow-sm tracking-wider">
                    <Ban className="h-3.5 w-3.5 stroke-[2.5]" />
                    BLOCKED
                  </span>
                )}
                <span className={`text-xs font-black px-3 py-0.5 rounded-full uppercase border ${getFitStyle(lead.fitScore)}`}>
                  {lead.fitScore} Fit
                </span>
                {lead.country && (
                  <span className="text-xs bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800 rounded-full px-3 py-0.5 font-extrabold uppercase flex items-center gap-1.5">
                    {getCountryFlagUrl(lead.country) ? (
                      <img 
                        src={getCountryFlagUrl(lead.country)} 
                        alt="" 
                        className="w-4 h-3 object-cover rounded-2xs"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <span className="text-xs">🟢</span>
                    )}
                    Target: {lead.country}
                  </span>
                )}
              </div>
              <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 text-xs sm:text-[13px] text-slate-600 dark:text-slate-300 font-mono mt-1">
                <span className="flex items-center gap-1">
                  Serial No: <strong className="text-slate-100 dark:text-white font-bold">{lead.serialNo || 'Pending'}</strong> 
                </span>
                <span className="text-slate-300 dark:text-slate-700 select-none">•</span>
                <span className="flex items-center gap-1">
                  Phone: <strong className="text-slate-100 dark:text-white font-bold">{lead.phone}</strong> 
                </span>
                {lead.alternateNo && (
                  <>
                    <span className="text-slate-300 dark:text-slate-700 select-none">•</span>
                    <span className="flex items-center gap-1">
                      Alt: <strong className="text-slate-100 dark:text-white font-bold">{lead.alternateNo}</strong>
                    </span>
                  </>
                )}
                {lead.assignedTo && (
                  <>
                    <span className="text-slate-300 dark:text-slate-700 select-none">•</span>
                    <span className="flex items-center gap-1">
                      Coordinator:{' '}
                      <span className="text-purple-700 dark:text-purple-300 font-extrabold bg-purple-50 dark:bg-purple-950/80 px-2 py-0.5 rounded border border-purple-200 dark:border-purple-800">
                        {lead.assignedTo}
                      </span>
                    </span>
                  </>
                )}
                {lead.source && (
                  <>
                    <span className="text-slate-300 dark:text-slate-700 select-none">•</span>
                    <span className="flex items-center gap-1">
                      Source:{' '}
                      <span className="text-purple-700 dark:text-purple-300 font-bold bg-purple-50 dark:bg-purple-950/80 px-2 py-0.5 rounded border border-purple-200 dark:border-purple-800 uppercase">
                        {lead.source}
                      </span>
                    </span>
                  </>
                )}
                {lead.project && (
                  <>
                    <span className="text-slate-300 dark:text-slate-700 select-none">•</span>
                    <span className="flex items-center gap-1">
                      Project:{' '}
                      <span className="text-emerald-700 dark:text-emerald-300 font-bold bg-emerald-50 dark:bg-emerald-950/80 px-2 py-0.5 rounded border border-emerald-200 dark:border-emerald-800 uppercase">
                        {lead.project}
                      </span>
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            {/* Live Telecaller Call Status Quick Toggle in Header */}
            <div className="flex items-center gap-1.5 bg-white dark:bg-slate-950 py-1 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 shadow-2xs shrink-0">
              <span className="text-xs uppercase font-extrabold text-slate-500 dark:text-slate-400 font-mono tracking-wider flex items-center gap-1">
                <PhoneCall className="h-3.5 w-3.5 text-purple-600 dark:text-purple-400" />
                <span>CALL:</span>
              </span>
              <button
                type="button"
                onClick={() => {
                  dirtyFieldsRef.current.add('callConnected');
                  const nextVal = formFields.callConnected === 'connected' ? 'not_connected' : 'connected';
                  setFormFields(prev => ({ ...prev, callConnected: nextVal }));
                }}
                className={`text-xs font-black focus:outline-none cursor-pointer font-sans transition-all whitespace-nowrap flex items-center gap-1 px-2 py-0.5 rounded ${
                  formFields.callConnected === 'connected'
                    ? 'text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60 font-extrabold'
                    : 'text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/60 font-extrabold'
                }`}
                title="Toggle Telecaller Call Status"
              >
                <span>{formFields.callConnected === 'connected' ? '🟢 CONNECTED' : '🔴 NOT CONNECTED'}</span>
              </button>
            </div>

            {/* Shorter, Thicker, Bolder and More Attractive Stage selection */}
            <div className="flex items-center gap-1.5 bg-white dark:bg-slate-950 py-1 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 shadow-2xs">
              <span className="text-xs uppercase font-extrabold text-slate-500 dark:text-slate-400 font-mono tracking-wider">STAGE:</span>
              <select
                value={formFields.stage === 'negotiating' ? 'in_discussion' : formFields.stage === 'proposal' ? 'office_visited' : formFields.stage === 'rotations' ? 'cold_leads' : formFields.stage}
                name="stage"
                onChange={handleFieldChange}
                className="text-xs sm:text-[13px] font-extrabold bg-transparent text-slate-100 dark:text-slate-100 px-1 py-0.5 focus:outline-none cursor-pointer max-w-[160px] font-sans"
              >
                <option value="new" className="font-extrabold bg-white dark:bg-slate-900 text-slate-100 dark:text-slate-100">1. NEW INBOUND</option>
                <option value="in_discussion" className="font-extrabold bg-white dark:bg-slate-900 text-amber-600">2. IN DISCUSSION</option>
                <option value="strong_opportunity" className="font-extrabold bg-white dark:bg-slate-900 text-sky-600">
                  {lead.stage !== 'strong_opportunity' && !String(formFields.resumeUrl ?? lead.resumeUrl ?? '').trim()
                    ? '3. STRONG OPPORTUNITY (CV Required)'
                    : '3. STRONG OPPORTUNITY'}
                </option>
                <option value="office_visited" className="font-extrabold bg-white dark:bg-slate-900 text-purple-600">4. OFFICE VISITED / INTERVIEW</option>
                <option value="won" className="font-extrabold bg-white dark:bg-slate-900 text-emerald-600">5. WON ✅</option>
                <option value="cold_leads" className="font-extrabold bg-white dark:bg-slate-900 text-blue-600">6. COLD LEADS</option>
                <option value="lost" className="font-extrabold bg-white dark:bg-slate-900 text-rose-600">7. LOST ❌</option>
              </select>
            </div>

            {/* Block / Unblock Action Button */}
            {lead.isBlocked ? (
              <button
                type="button"
                onClick={handleUnblockCandidate}
                disabled={isBlocking}
                className="flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-xl border border-red-500/60 bg-red-500/10 hover:bg-red-500/20 text-red-600 dark:text-red-400 font-black text-xs uppercase tracking-wider transition-all duration-200 select-none shrink-0 cursor-pointer"
                title="Unblock candidate to allow incoming messages"
              >
                <Ban className="h-4 w-4" />
                <span>UNBLOCK</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setIsBlockModalOpen(true)}
                disabled={isBlocking}
                className="flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:border-red-500 bg-slate-100 hover:bg-red-50 dark:bg-slate-800 dark:hover:bg-red-950/30 text-slate-700 hover:text-red-600 dark:text-slate-300 dark:hover:text-red-400 font-black text-xs uppercase tracking-wider transition-all duration-200 select-none shrink-0 cursor-pointer"
                title="Block candidate from sending incoming WhatsApp messages"
              >
                <Ban className="h-4 w-4" />
                <span>BLOCK</span>
              </button>
            )}

            {/* Top-Right Save Changes Button */}
            <button
              type="button"
              onClick={() => {
                if (isSaveButtonDisabled) return;
                saveProfileEdits();
              }}
              disabled={savingForm || isSaveButtonDisabled}
              className={`flex items-center justify-center gap-1.5 py-2 px-5 rounded-xl shadow-xs font-black text-xs sm:text-sm uppercase tracking-wider transition-all duration-200 select-none shrink-0 border ${
                isSaveButtonDisabled
                  ? 'bg-slate-300 dark:bg-slate-800 text-slate-400 dark:text-slate-500 border-slate-300 dark:border-slate-800 cursor-not-allowed opacity-60'
                  : saveSuccess 
                    ? 'bg-emerald-600 text-white border-emerald-600' 
                    : 'bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white border-emerald-600 cursor-pointer'
              }`}
            >
              {savingForm ? (
                <>
                  <RefreshCw className="h-4 w-4 animate-spin text-white" />
                  <span className="text-white font-black">Saving</span>
                </>
              ) : saveSuccess ? (
                <>
                  <Check className="h-4 w-4 text-white stroke-[3.5px]" />
                  <span className="text-white font-black">Saved</span>
                </>
              ) : (
                <>
                  <Check className="h-4 w-4 text-white stroke-[3.5px]" />
                  <span className="text-white font-black">SAVE</span>
                </>
              )}
            </button>

            <button
              onClick={onClose}
              className="p-1.5 hover:bg-slate-800 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg transition-all cursor-pointer"
            >
              <X className="h-6 w-6" />
            </button>
          </div>
        </div>

        {/* Prominent Blocked Banner */}
        {lead.isBlocked && (
          <div className="bg-red-500/15 border-b border-red-500/30 px-6 py-2.5 flex items-center justify-between gap-3 text-red-700 dark:text-red-300 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <ShieldAlert className="h-5 w-5 text-red-500 shrink-0" />
              <div className="text-xs">
                <span className="font-black uppercase tracking-wider text-red-600 dark:text-red-400">Candidate is Blocked: </span>
                <span className="font-medium text-slate-800 dark:text-slate-200">{lead.blockedReason || 'Blocked by Coordinator'}</span>
                {lead.blockedAt && (
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 ml-2">
                    ({new Date(lead.blockedAt).toLocaleDateString()})
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handleUnblockCandidate}
              disabled={isBlocking}
              className="text-xs font-black uppercase tracking-wider text-red-700 dark:text-red-300 bg-red-100 hover:bg-red-200 dark:bg-red-950/80 dark:hover:bg-red-900 border border-red-300 dark:border-red-800 px-3 py-1 rounded-lg transition shrink-0 cursor-pointer"
            >
              Unblock Candidate
            </button>
          </div>
        )}

        {/* Draft Recovered Banner */}
        {pendingDraft && (
          <div className="bg-amber-950/90 border-b border-amber-500/60 px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-amber-100 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0 text-xs font-bold">
              <History className="h-4 w-4 text-amber-400 shrink-0" />
              <span>
                Unsaved Local Draft Recovered ({pendingDraft.dirtyFields.length} field{pendingDraft.dirtyFields.length === 1 ? '' : 's'} edited{' '}
                {pendingDraft.updatedAt ? `at ${new Date(pendingDraft.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'earlier'}).
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  pendingDraft.dirtyFields.forEach(f => dirtyFieldsRef.current.add(f));
                  setFormFields(prev => ({ ...prev, ...pendingDraft.fields }));
                  if (pendingDraft.dirtyFields.includes('tags') && Array.isArray(pendingDraft.tags)) {
                    setTags(pendingDraft.tags);
                  }
                  setPendingDraft(null);
                  setDraftSavedNotice(true);
                }}
                className="text-[11px] font-black uppercase tracking-wider text-slate-950 bg-amber-400 hover:bg-amber-300 px-3 py-1 rounded-lg transition cursor-pointer"
              >
                Apply Draft
              </button>
              <button
                type="button"
                onClick={() => {
                  clearLeadDraft(lead.id);
                  setPendingDraft(null);
                  setDraftSavedNotice(false);
                }}
                className="text-[11px] font-black uppercase tracking-wider text-amber-200 hover:text-white bg-amber-900/70 px-2.5 py-1 rounded-lg transition cursor-pointer"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        {/* Prominent Save Error Banner (visible across all tabs & never suppressed by iframe) */}
        {saveError && (
          <div className="bg-rose-950/90 border-b border-rose-500/60 px-6 py-2.5 flex items-center justify-between gap-3 text-rose-100 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0 text-xs font-bold">
              <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0" />
              <span>{saveError}</span>
            </div>
            <button
              type="button"
              onClick={() => setSaveError(null)}
              className="text-[11px] font-black uppercase tracking-wider text-rose-200 hover:text-white bg-rose-900/70 px-2.5 py-1 rounded-lg transition shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Double Column Area */}
        <div className="flex-1 flex overflow-hidden">
          
          {/* Left Column: Form Details / Smart Metadata / Tasks / Activity Timeline */}
          <div className="w-[48%] xl:w-[46%] 2xl:w-[44%] border-r border-slate-200 dark:border-slate-800 flex flex-col bg-slate-50/50 dark:bg-slate-900/10 overflow-y-auto shrink-0">
            
            {/* Left Tabs (4 Full Tabs: AI Classification, Office Form Sheet, Tasks, Timeline) */}
            <div className="flex p-2 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 shrink-0 sticky top-0 z-20 gap-1.5 overflow-x-auto">
              <button
                type="button"
                onClick={() => setActiveLeftTab('ai')}
                className={`group flex-1 py-2 px-2 text-[11px] font-black tracking-wider uppercase transition-all duration-200 rounded-xl flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap ${
                  activeLeftTab === 'ai'
                    ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                    : 'bg-white text-emerald-800 border-emerald-200 hover:bg-emerald-50 hover:border-emerald-500 dark:bg-slate-800 dark:text-emerald-400 dark:border-slate-700 dark:hover:bg-[#1f293d]'
                }`}
              >
                <Sparkles className={`h-3.5 w-3.5 shrink-0 ${activeLeftTab === 'ai' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}`} />
                <span className="truncate">AI Profile</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveLeftTab('profile')}
                className={`group flex-1 py-2 px-2 text-[11px] font-black tracking-wider uppercase transition-all duration-200 rounded-xl flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap ${
                  activeLeftTab === 'profile'
                    ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                    : 'bg-white text-emerald-800 border-emerald-200 hover:bg-emerald-50 hover:border-emerald-500 dark:bg-slate-800 dark:text-emerald-400 dark:border-slate-700 dark:hover:bg-[#1f293d]'
                }`}
              >
                <Clipboard className={`h-3.5 w-3.5 shrink-0 ${activeLeftTab === 'profile' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}`} />
                <span className="truncate">Form Sheet</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveLeftTab('tasks')}
                className={`group flex-1 py-2 px-2 text-[11px] font-black tracking-wider uppercase transition-all duration-200 rounded-xl flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap ${
                  activeLeftTab === 'tasks'
                    ? 'bg-violet-700 text-white border-violet-700 shadow-xs'
                    : 'bg-white text-violet-800 border-violet-200 hover:bg-violet-50 hover:border-violet-500 dark:bg-slate-800 dark:text-violet-400 dark:border-slate-700 dark:hover:bg-[#1f293d]'
                }`}
              >
                <ListTodo className={`h-3.5 w-3.5 shrink-0 ${activeLeftTab === 'tasks' ? 'text-white' : 'text-violet-600 dark:text-violet-400'}`} />
                <span className="truncate">Tasks ({ (lead.tasks || []).filter(t => !t.completed).length })</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveLeftTab('timeline')}
                className={`group flex-1 py-2 px-2 text-[11px] font-black tracking-wider uppercase transition-all duration-200 rounded-xl flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap ${
                  activeLeftTab === 'timeline'
                    ? 'bg-indigo-700 text-white border-indigo-700 shadow-xs'
                    : 'bg-white text-indigo-800 border-indigo-200 hover:bg-indigo-50 hover:border-indigo-500 dark:bg-slate-800 dark:text-indigo-400 dark:border-slate-700 dark:hover:bg-[#1f293d]'
                }`}
              >
                <History className={`h-3.5 w-3.5 shrink-0 ${activeLeftTab === 'timeline' ? 'text-white' : 'text-indigo-600 dark:text-indigo-400'}`} />
                <span className="truncate">Timeline ({ lead.timeline?.length || 0 })</span>
              </button>
            </div>

            <div className="p-5 space-y-5 flex-1 text-left">
              {/* TAB 1: AI PROFILE */}
              {activeLeftTab === 'ai' && (
                <div className="space-y-5 animate-in fade-in duration-200">
                  
                  {/* AI Profiling Highlights block */}
                  <div className="bg-emerald-500/5 dark:bg-emerald-950/20 p-4 rounded-2xl border border-emerald-500/20 dark:border-emerald-900/40 relative space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-black text-emerald-800 dark:text-emerald-400 tracking-wider">
                        <Sparkles className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                        <span className="text-emerald-800 dark:text-emerald-400 font-black">AI PLACEMENT INTERPRETER</span>
                      </div>
                      <button
                        type="button"
                        onClick={triggerRequalification}
                        disabled={isRequalifying}
                        className="px-2.5 py-1 bg-white dark:bg-slate-800 hover:bg-emerald-600 hover:text-white border border-slate-200 dark:border-slate-700 text-emerald-800 dark:text-emerald-400 font-bold text-[10px] rounded-lg transition-all flex items-center gap-1 cursor-pointer shadow-2xs"
                      >
                        <RefreshCw className={`h-2.5 w-2.5 ${isRequalifying ? 'animate-spin' : ''}`} />
                        {isRequalifying ? 'Analyzing...' : 'Re-Analyze Profile'}
                      </button>
                    </div>

                    <div className="space-y-3 text-xs">
                      {/* Extracted Target Details */}
                      <div className="grid grid-cols-2 gap-3 bg-white dark:bg-slate-900/80 p-3 rounded-xl border border-slate-200 dark:border-slate-800 shadow-3xs">
                        <div>
                          <span className="text-slate-500 dark:text-slate-400 font-bold block text-[11px]">Extracted Target Country:</span>
                          <span className="text-slate-100 dark:text-slate-100 font-extrabold flex items-center gap-1.5 mt-0.5 text-xs">
                            {lead.country && getCountryFlagUrl(lead.country) ? (
                              <img 
                                src={getCountryFlagUrl(lead.country)} 
                                alt="" 
                                className="w-4 h-3 object-cover rounded-2xs inline-block shadow-2xs"
                                referrerPolicy="no-referrer"
                              />
                            ) : (
                              <span>🌐</span>
                            )}
                            {lead.country || 'Not Confirmed'}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500 dark:text-slate-400 font-bold block text-[11px]">Placement Target Position:</span>
                          <span className="text-slate-100 dark:text-slate-100 font-extrabold block mt-0.5 text-xs">
                            💼 {lead.position || 'General Openings'}
                          </span>
                        </div>
                      </div>

                      {/* CANDIDATE KEY DETAILS LIST-WISE CONTAINER */}
                      <div className="space-y-2">
                        <span className="text-[10.5px] font-black text-emerald-800 dark:text-emerald-400 uppercase tracking-wider block">
                          Candidate Key Profile Details:
                        </span>
                        <div className="bg-white dark:bg-slate-900/80 rounded-2xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden shadow-xs">
                          <div className="flex items-center justify-between px-3.5 py-2.5 gap-3">
                            <span className="text-slate-500 dark:text-slate-400 font-extrabold text-[11px] shrink-0 flex items-center gap-2">
                              <span>⏱️</span> Experience
                            </span>
                            <span className="text-slate-100 dark:text-slate-100 font-extrabold text-xs text-right break-words">
                              {getEffectiveExperience(lead)}
                            </span>
                          </div>

                          <div className="flex items-center justify-between px-3.5 py-2.5 gap-3">
                            <span className="text-slate-500 dark:text-slate-400 font-extrabold text-[11px] shrink-0 flex items-center gap-2">
                              <span>🎓</span> Qualification
                            </span>
                            <span className="text-slate-100 dark:text-slate-100 font-extrabold text-xs text-right break-words">
                              {lead.qualification || 'Not Specified'}
                            </span>
                          </div>

                          <div className="flex items-center justify-between px-3.5 py-2.5 gap-3">
                            <span className="text-slate-500 dark:text-slate-400 font-extrabold text-[11px] shrink-0 flex items-center gap-2">
                              <span>🎂</span> Age
                            </span>
                            <span className="text-slate-100 dark:text-slate-100 font-extrabold text-xs text-right break-words">
                              {lead.age ? `${lead.age} Yrs` : 'Not Specified'}
                            </span>
                          </div>

                          <div className="flex items-center justify-between px-3.5 py-2.5 gap-3">
                            <span className="text-slate-500 dark:text-slate-400 font-extrabold text-[11px] shrink-0 flex items-center gap-2">
                              <span>📍</span> Origin / State
                            </span>
                            <span className="text-slate-100 dark:text-slate-100 font-extrabold text-xs text-right break-words">
                              {lead.origin || 'Not Specified'}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Live Telecaller Remarks (Primary) */}
                  <div className="bg-white dark:bg-slate-900/60 p-4.5 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 shadow-xs">
                    <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 uppercase tracking-wider border-b border-slate-100 dark:border-slate-800 pb-2 flex items-center justify-between">
                      <span>Live Telecaller Remarks</span>
                    </h4>

                    <div className="space-y-3 text-xs">
                      <div className="grid grid-cols-1 gap-3">
                        <div className="p-3 bg-slate-50 dark:bg-slate-950/60 rounded-xl border border-slate-200 dark:border-slate-800 text-left focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/10 transition-all">
                          <span className="text-[10px] font-black text-slate-500 dark:text-slate-200 block uppercase tracking-wider">Remarks 1 (First Contact Outcome)</span>
                          <textarea
                            rows={2}
                            name="remarks1"
                            placeholder="— No remarks logged yet."
                            value={formFields.remarks1 || ''}
                            onChange={handleFieldChange}
                            className="w-full bg-transparent border-none p-0 text-slate-100 dark:text-slate-100 placeholder-slate-600 dark:placeholder-slate-400 font-mono italic mt-1 leading-relaxed focus:outline-none focus:ring-0 resize-none font-extrabold text-xs"
                          />
                        </div>
                        <div className="p-3 bg-slate-50 dark:bg-slate-950/60 rounded-xl border border-slate-200 dark:border-slate-800 text-left focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/10 transition-all">
                          <span className="text-[10px] font-black text-slate-500 dark:text-slate-200 block uppercase tracking-wider">Remarks 2 (Follow-up Call Comments)</span>
                          <textarea
                            rows={2}
                            name="remarks2"
                            placeholder="— No remarks logged yet."
                            value={formFields.remarks2 || ''}
                            onChange={handleFieldChange}
                            className="w-full bg-transparent border-none p-0 text-slate-100 dark:text-slate-100 placeholder-slate-600 dark:placeholder-slate-400 font-mono italic mt-1 leading-relaxed focus:outline-none focus:ring-0 resize-none font-extrabold text-xs"
                          />
                        </div>
                        <div className="p-3.5 bg-amber-100/90 dark:bg-amber-950/40 rounded-xl border-2 border-amber-400 dark:border-amber-700 text-left focus-within:border-amber-500 focus-within:ring-2 focus-within:ring-amber-500/20 transition-all shadow-2xs">
                          <span className="text-[11px] font-black text-black dark:text-amber-200 block uppercase tracking-wider flex items-center gap-1.5 mb-1">
                            <span className="inline-block w-2 h-2 bg-amber-600 dark:bg-amber-400 rounded-full animate-pulse" />
                            Remarks 3 (Final Decision Remarks)
                          </span>
                          <textarea
                            rows={2}
                            name="remarks3"
                            placeholder="— No remarks logged yet."
                            value={formFields.remarks3 || ''}
                            onChange={handleFieldChange}
                            className="w-full bg-transparent border-none p-0 text-black dark:text-amber-100 placeholder-slate-600 dark:placeholder-amber-400/60 font-mono italic leading-relaxed focus:outline-none focus:ring-0 resize-none font-extrabold text-xs"
                          />
                        </div>
                      </div>

                      {saveError && (
                        <div className="p-3 bg-rose-950/80 border border-rose-500/60 rounded-xl text-xs font-bold text-rose-100 flex items-start gap-2">
                          <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
                          <span>{saveError}</span>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          if (isSaveButtonDisabled) return;
                          saveProfileEdits();
                        }}
                        disabled={savingForm || isSaveButtonDisabled}
                        className={`w-full py-3 font-extrabold rounded-xl text-xs uppercase tracking-wider flex items-center justify-center gap-2 transition-all shadow-sm shrink-0 border ${
                          isSaveButtonDisabled
                            ? 'bg-slate-300 dark:bg-slate-800 text-slate-400 dark:text-slate-500 border-slate-300 dark:border-slate-800 cursor-not-allowed opacity-60'
                            : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-600 cursor-pointer'
                        }`}
                      >
                        {savingForm ? 'Saving Updates to cloud DB...' : 'Commit Remarks & Profile Changes'}
                        {saveSuccess && <CheckCircle2 className="h-4 w-4 text-white animate-bounce" />}
                      </button>

                      {lead.adminRemarks && String(lead.adminRemarks).trim().toLowerCase() !== 'inbound whatsapp ad enquiry' && (
                        <div className="mt-2 p-2.5 bg-red-50 dark:bg-red-950/90 border border-red-200 dark:border-red-800/80 rounded-lg text-left shadow-xs">
                          <span className="text-[9px] font-bold text-red-700 dark:text-red-400 block uppercase">Admin Placement Instructions Directive</span>
                          <p className="font-bold text-red-950 dark:text-red-200 leading-relaxed mt-0.5">{lead.adminRemarks}</p>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Interactive Candidate Document Checklist - Verification Desk Clickable and Light-Mode Adaptive */}
                  <div className="bg-white dark:bg-slate-900/40 p-4.5 rounded-xl border border-slate-200 dark:border-slate-750 text-left shadow-xs">
                    <h4 className="text-xs font-black text-slate-100 dark:text-slate-200 uppercase tracking-wider border-b border-slate-200 dark:border-slate-750 pb-2 mb-3 flex items-center justify-between">
                      <span className="text-slate-100 dark:text-slate-200 font-extrabold flex items-center gap-1.5">Candidate Document Checklist</span>
                      <span className="text-[10px] font-black text-white bg-indigo-600 dark:bg-indigo-700 px-3 py-1 rounded-lg uppercase font-mono tracking-wider shadow-2xs">
                        Verification Desk
                      </span>
                    </h4>
                    
                    <div className="grid grid-cols-2 gap-3.5 text-xs">
                      {/* Passport Copy Checkbox */}
                      <button
                        type="button"
                        onClick={() => {
                          dirtyFieldsRef.current.add('docPassportCopy');
                          setFormFields(prev => ({ ...prev, docPassportCopy: !prev.docPassportCopy }));
                        }}
                        className={`flex items-center gap-2.5 p-2 px-3 rounded-xl transition-all text-left cursor-pointer select-none border ${
                          formFields.docPassportCopy
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                        }`}
                        title="Toggle Passport Copy Received"
                      >
                        <span className={`h-5 w-5 rounded-md flex items-center justify-center border text-[11px] font-black shrink-0 transition-all ${
                          formFields.docPassportCopy 
                            ? 'bg-emerald-600 border-emerald-600 text-white shadow-2xs' 
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}>
                          {formFields.docPassportCopy && '✓'}
                        </span>
                        <span className={`text-xs transition-all ${
                          formFields.docPassportCopy 
                            ? 'text-emerald-800 dark:text-emerald-300 font-extrabold' 
                            : 'text-slate-100 dark:text-slate-300 font-bold'
                        }`}>
                          Passport Copy
                        </span>
                      </button>

                      {/* Resume / CV Checkbox */}
                      <button
                        type="button"
                        onClick={() => {
                          dirtyFieldsRef.current.add('docResume');
                          setFormFields(prev => ({ ...prev, docResume: !prev.docResume }));
                        }}
                        className={`flex items-center gap-2.5 p-2 px-3 rounded-xl transition-all text-left cursor-pointer select-none border ${
                          formFields.docResume
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                        }`}
                        title="Toggle Resume Received"
                      >
                        <span className={`h-5 w-5 rounded-md flex items-center justify-center border text-[11px] font-black shrink-0 transition-all ${
                          formFields.docResume 
                            ? 'bg-emerald-600 border-emerald-600 text-white shadow-2xs' 
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}>
                          {formFields.docResume && '✓'}
                        </span>
                        <span className={`text-xs transition-all ${
                          formFields.docResume 
                            ? 'text-emerald-800 dark:text-emerald-300 font-extrabold' 
                            : 'text-slate-100 dark:text-slate-300 font-bold'
                        }`}>
                          Resume / CV
                        </span>
                      </button>

                      {/* Office Visited Checkbox */}
                      <button
                        type="button"
                        onClick={() => {
                          dirtyFieldsRef.current.add('docOfficeVisited');
                          setFormFields(prev => ({ ...prev, docOfficeVisited: !prev.docOfficeVisited }));
                        }}
                        className={`flex items-center gap-2.5 p-2 px-3 rounded-xl transition-all text-left cursor-pointer select-none border ${
                          formFields.docOfficeVisited
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                        }`}
                        title="Toggle Office Visited"
                      >
                        <span className={`h-5 w-5 rounded-md flex items-center justify-center border text-[11px] font-black shrink-0 transition-all ${
                          formFields.docOfficeVisited 
                            ? 'bg-emerald-600 border-emerald-600 text-white shadow-2xs' 
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}>
                          {formFields.docOfficeVisited && '✓'}
                        </span>
                        <span className={`text-xs transition-all ${
                          formFields.docOfficeVisited 
                            ? 'text-emerald-800 dark:text-emerald-300 font-extrabold' 
                            : 'text-slate-100 dark:text-slate-300 font-bold'
                        }`}>
                          Office Visited
                        </span>
                      </button>

                      {/* Other Documents Checkbox */}
                      <button
                        type="button"
                        onClick={() => {
                          dirtyFieldsRef.current.add('docOthers');
                          setFormFields(prev => ({ ...prev, docOthers: !prev.docOthers }));
                        }}
                        className={`flex items-center gap-2.5 p-2 px-3 rounded-xl transition-all text-left cursor-pointer select-none border ${
                          formFields.docOthers
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                        }`}
                        title="Toggle Other Documents Received"
                      >
                        <span className={`h-5 w-5 rounded-md flex items-center justify-center border text-[11px] font-black shrink-0 transition-all ${
                          formFields.docOthers 
                            ? 'bg-emerald-600 border-emerald-600 text-white shadow-2xs' 
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}>
                          {formFields.docOthers && '✓'}
                        </span>
                        <span className={`text-xs transition-all ${
                          formFields.docOthers 
                            ? 'text-emerald-800 dark:text-emerald-300 font-extrabold' 
                            : 'text-slate-100 dark:text-slate-300 font-bold'
                        }`}>
                          Other Documents
                        </span>
                      </button>

                      {/* Interview Attended Checkbox */}
                      <button
                        type="button"
                        onClick={() => {
                          dirtyFieldsRef.current.add('docInterviewAttended');
                          setFormFields(prev => ({ ...prev, docInterviewAttended: !prev.docInterviewAttended }));
                        }}
                        className={`flex items-center gap-2.5 p-2 px-3 rounded-xl transition-all text-left cursor-pointer select-none border ${
                          formFields.docInterviewAttended
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                        }`}
                        title="Toggle Interview Attended"
                      >
                        <span className={`h-5 w-5 rounded-md flex items-center justify-center border text-[11px] font-black shrink-0 transition-all ${
                          formFields.docInterviewAttended 
                            ? 'bg-emerald-600 border-emerald-600 text-white shadow-2xs' 
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}>
                          {formFields.docInterviewAttended && '✓'}
                        </span>
                        <span className={`text-xs transition-all ${
                          formFields.docInterviewAttended 
                            ? 'text-emerald-800 dark:text-emerald-300 font-extrabold' 
                            : 'text-slate-100 dark:text-slate-300 font-bold'
                        }`}>
                          Interview Attended
                        </span>
                      </button>

                      {/* ECR Passport Checkbox */}
                      <button
                        type="button"
                        onClick={() => {
                          dirtyFieldsRef.current.add('docEcrPassport');
                          setFormFields(prev => ({ ...prev, docEcrPassport: !prev.docEcrPassport }));
                        }}
                        className={`flex items-center gap-2.5 p-2 px-3 rounded-xl transition-all text-left cursor-pointer select-none border ${
                          formFields.docEcrPassport
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                        }`}
                        title="Toggle ECR Passport"
                      >
                        <span className={`h-5 w-5 rounded-md flex items-center justify-center border text-[11px] font-black shrink-0 transition-all ${
                          formFields.docEcrPassport 
                            ? 'bg-emerald-600 border-emerald-600 text-white shadow-2xs' 
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}>
                          {formFields.docEcrPassport && '✓'}
                        </span>
                        <span className={`text-xs transition-all ${
                          formFields.docEcrPassport 
                            ? 'text-emerald-800 dark:text-emerald-300 font-extrabold' 
                            : 'text-slate-100 dark:text-slate-300 font-bold'
                        }`}>
                          ECR Passport
                        </span>
                      </button>
                    </div>

                    {/* Upload Segment for Checked Passport / Resume documents */}
                    {(formFields.docPassportCopy || formFields.docResume) && (
                      <div className="mt-4 pt-3.5 border-t border-slate-200 dark:border-slate-800/80 space-y-3 animate-in fade-in slide-in-from-top-1 duration-250">
                        <span className="text-[10px] font-black uppercase text-indigo-600 dark:text-indigo-400 tracking-wider block">
                          Document Upload Centre (3MB Max)
                        </span>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                          {/* Passport Copy Uploader */}
                          {formFields.docPassportCopy && (
                            <div className="p-3 bg-slate-50 dark:bg-slate-900/60 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 text-left">
                              <div className="flex items-center justify-between">
                                <span className="font-extrabold text-[11px] text-slate-700 dark:text-slate-300 uppercase tracking-wide">
                                  Passport Scan Copy
                                </span>
                                {formFields.passportCopyUrl ? (
                                  <span className="text-[10px] font-black text-emerald-600 dark:text-emerald-400 uppercase bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 rounded-md">
                                    Uploaded ✓
                                  </span>
                                ) : (
                                  <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 px-2 py-0.5 rounded-md">
                                    Pending Upload
                                  </span>
                                )}
                              </div>

                              {formFields.passportCopyUrl ? (
                                <div className="space-y-2">
                                  <div className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-850 rounded-lg flex items-center justify-between text-xs gap-1.5">
                                    <span className="truncate font-semibold text-slate-600 dark:text-slate-400 flex-1 max-w-[130px] text-[11px]" title={formFields.passportCopyName || 'passport_copy'}>
                                      {formFields.passportCopyName || 'passport_copy'}
                                    </span>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <a
                                        href={formFields.passportCopyUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        referrerPolicy="no-referrer"
                                        className="px-2 py-1 bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 rounded-md font-extrabold uppercase text-[9px] tracking-wider transition-all"
                                      >
                                        View
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => deleteDocumentSecurely('passport')}
                                        className="px-2 py-1 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/40 rounded-md font-extrabold uppercase text-[9px] tracking-wider transition-all"
                                      >
                                        Delete
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              ) : (
                                <label className="flex flex-col items-center justify-center py-4 bg-white dark:bg-slate-900 hover:bg-slate-100/50 dark:hover:bg-slate-800/40 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-xl cursor-pointer transition-all">
                                  {passportUploading ? (
                                    <div className="flex flex-col items-center gap-1.5 text-slate-500">
                                      <RefreshCw className="h-4 w-4 animate-spin text-indigo-500" />
                                      <span className="text-[10px] font-bold uppercase tracking-wider">Uploading...</span>
                                    </div>
                                  ) : (
                                    <div className="flex flex-col items-center gap-1 text-center px-2">
                                      <span className="text-indigo-600 dark:text-indigo-400 font-extrabold text-[10px] uppercase tracking-wider">
                                        Select Passport File
                                      </span>
                                      <span className="text-[9px] text-slate-400 font-medium">PDF, JPG, PNG up to 3MB</span>
                                    </div>
                                  )}
                                  <input
                                    type="file"
                                    accept=".pdf,image/*"
                                    className="hidden"
                                    disabled={passportUploading}
                                    onChange={(e) => handleFileUpload(e, 'passport')}
                                  />
                                </label>
                              )}

                              {passportError && (
                                <p className="text-[10px] font-bold text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/20 p-2 rounded-lg border border-rose-100 dark:border-rose-950/50 leading-relaxed">
                                  ⚠️ {passportError}
                                </p>
                              )}
                            </div>
                          )}

                          {/* Resume Uploader */}
                          {formFields.docResume && (
                            <div className="p-3 bg-slate-50 dark:bg-slate-900/60 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 text-left">
                              <div className="flex items-center justify-between">
                                <span className="font-extrabold text-[11px] text-slate-700 dark:text-slate-300 uppercase tracking-wide">
                                  Resume / CV File
                                </span>
                                {formFields.resumeUrl ? (
                                  <span className="text-[10px] font-black text-emerald-600 dark:text-emerald-400 uppercase bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 rounded-md">
                                    Uploaded ✓
                                  </span>
                                ) : (
                                  <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 px-2 py-0.5 rounded-md">
                                    Pending Upload
                                  </span>
                                )}
                              </div>

                              {formFields.resumeUrl ? (
                                <div className="space-y-2.5">
                                  <div className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-850 rounded-lg flex items-center justify-between text-xs gap-1.5">
                                    <span className="truncate font-semibold text-slate-600 dark:text-slate-400 flex-1 max-w-[130px] text-[11px]" title={formFields.resumeName || 'resume_cv'}>
                                      {formFields.resumeName || 'resume_cv'}
                                    </span>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <a
                                        href={formFields.resumeUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        referrerPolicy="no-referrer"
                                        className="px-2 py-1 bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 rounded-md font-extrabold uppercase text-[9px] tracking-wider transition-all"
                                      >
                                        View
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => deleteDocumentSecurely('resume')}
                                        className="px-2 py-1 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/40 rounded-md font-extrabold uppercase text-[9px] tracking-wider transition-all"
                                      >
                                        Delete
                                      </button>
                                    </div>
                                  </div>

                                  {lead.cvTextContent && (
                                    <div className="p-3 bg-indigo-50/50 dark:bg-slate-950/40 border border-indigo-100/60 dark:border-slate-800 rounded-xl text-xs space-y-1.5 text-left">
                                      <div className="flex items-center gap-1.5 text-indigo-600 dark:text-indigo-400 font-extrabold text-[10px] uppercase tracking-wider">
                                        <Sparkles className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                                        AI Scanned CV Highlights
                                      </div>
                                      <div className="text-[10px] text-slate-600 dark:text-slate-300 leading-relaxed font-mono whitespace-pre-wrap max-h-40 overflow-y-auto pr-1">
                                        {lead.cvTextContent}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="space-y-2">
                                  <label className="flex flex-col items-center justify-center py-3 bg-white dark:bg-slate-900 hover:bg-slate-100/50 dark:hover:bg-slate-800/40 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-xl cursor-pointer transition-all">
                                    {resumeUploading ? (
                                      <div className="flex flex-col items-center gap-1.5 text-slate-500">
                                        <RefreshCw className="h-4 w-4 animate-spin text-indigo-500" />
                                        <span className="text-[10px] font-bold uppercase tracking-wider">Uploading...</span>
                                      </div>
                                    ) : (
                                      <div className="flex flex-col items-center gap-1 text-center px-2">
                                        <span className="text-indigo-600 dark:text-indigo-400 font-extrabold text-[10px] uppercase tracking-wider">
                                          Select Resume/CV File
                                        </span>
                                        <span className="text-[9px] text-slate-400 font-medium">PDF, Word, Images up to 3MB</span>
                                      </div>
                                    )}
                                    <input
                                      type="file"
                                      accept=".pdf,.doc,.docx,image/*"
                                      className="hidden"
                                      disabled={resumeUploading || isGeneratingCv}
                                      onChange={(e) => handleFileUpload(e, 'resume')}
                                    />
                                  </label>

                                  <button
                                    type="button"
                                    onClick={handleGenerateDigitalCv}
                                    disabled={resumeUploading || isGeneratingCv}
                                    className="w-full py-2 px-3 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 rounded-xl text-[10px] font-extrabold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-3xs disabled:opacity-50"
                                    title="Generate an official CGP Candidate CV PDF from this candidate's credentials"
                                  >
                                    {isGeneratingCv ? (
                                      <>
                                        <RefreshCw className="h-3 w-3 animate-spin text-indigo-500" />
                                        <span>Synthesizing Official CV PDF...</span>
                                      </>
                                    ) : (
                                      <>
                                        <Sparkles className="h-3 w-3 text-indigo-500 shrink-0" />
                                        <span>Generate Digital CV from Profile</span>
                                      </>
                                    )}
                                  </button>
                                </div>
                              )}

                              {resumeError && (
                                <p className="text-[10px] font-bold text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/20 p-2 rounded-lg border border-rose-100 dark:border-rose-950/50 leading-relaxed">
                                  ⚠️ {resumeError}
                                </p>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Safeguarded Document Recycle Bin */}
                        {((formFields as any).deletedDocuments || []).length > 0 && (
                          <div className="mt-4 p-3 bg-amber-50/50 dark:bg-amber-950/10 border border-amber-200/60 dark:border-amber-900/35 rounded-xl space-y-2.5">
                            <div className="flex items-center gap-2 text-amber-800 dark:text-amber-400">
                              <History className="h-4 w-4 shrink-0 animate-pulse text-amber-600 dark:text-amber-500" />
                              <span className="text-[11px] font-black uppercase tracking-wider">
                                Document Recycle Bin (Safeguarded)
                              </span>
                            </div>
                            <p className="text-[10px] text-amber-700/90 dark:text-amber-400/80 leading-relaxed font-semibold text-left">
                              System automatic backups prevent any loss of candidate files. If a file was deleted accidentally, click <strong className="text-emerald-700 dark:text-emerald-400">Restore</strong> to retrieve it instantly.
                            </p>
                            
                            <div className="space-y-1.5 max-h-[160px] overflow-y-auto pr-1">
                              {((formFields as any).deletedDocuments || []).map((doc: any) => (
                                <div 
                                  key={doc.id} 
                                  className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg flex items-center justify-between gap-2 shadow-3xs hover:border-amber-300 dark:hover:border-amber-900 transition-all text-left"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="text-[9px] font-black uppercase px-1.5 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400">
                                        {doc.type === 'passport' ? 'Passport' : 'CV / Resume'}
                                      </span>
                                      <span className="text-[10px] text-slate-500 dark:text-slate-450 font-bold truncate max-w-[120px]" title={doc.name}>
                                        {doc.name}
                                      </span>
                                    </div>
                                    <div className="text-[9px] text-slate-400 dark:text-slate-500 font-semibold mt-0.5">
                                      Deleted: {new Date(doc.deletedAt).toLocaleString()} by {doc.deletedBy || 'System'}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-1 shrink-0">
                                    <a
                                      href={doc.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      referrerPolicy="no-referrer"
                                      className="px-2 py-1 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 text-slate-600 dark:text-slate-300 rounded-md font-extrabold uppercase text-[9px] tracking-wider transition-all"
                                    >
                                      View
                                    </a>
                                    <button
                                      type="button"
                                      onClick={() => restoreDocumentSecurely(doc.id)}
                                      className="px-2 py-1 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/40 rounded-md font-extrabold uppercase text-[9px] tracking-wider transition-all"
                                    >
                                      Restore
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => purgeBackupSecurely(doc.id)}
                                      className="p-1 hover:text-rose-500 text-slate-300 dark:text-slate-600 transition-all"
                                      title="Purge Permanently"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Manual Observations (Editable Notes) */}
                  <div className="bg-white dark:bg-slate-900 p-4.5 rounded-2xl border border-slate-200 dark:border-slate-800 text-left shadow-2xs">
                    <div className="flex justify-between items-center mb-2">
                      <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 block uppercase tracking-wider">Manual General Notes</h4>
                      <span className="text-[10px] text-slate-500 dark:text-slate-450 font-bold">Quick-save notes directly</span>
                    </div>
                    <textarea
                      placeholder="Type custom notes, documentation status, candidate preferences here..."
                      value={formFields.notes}
                      onChange={(e) => {
                        const val = e.target.value;
                        dirtyFieldsRef.current.add('notes');
                        setFormFields(prev => ({ ...prev, notes: val }));
                      }}
                      className="w-full text-xs p-3 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 focus:outline-none focus:ring-1 focus:ring-indigo-500 transition-all font-bold font-sans min-h-[100px] text-slate-100 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-500"
                    />
                    <div className="flex justify-end mt-2">
                      <button
                        type="button"
                        onClick={async () => {
                          setSaveError(null);
                          const notesCleared = String(lead.notes || '').trim() !== '' && formFields.notes.trim() === '' && dirtyFieldsRef.current.has('notes');
                          const notesPayload = {
                            notes: formFields.notes,
                            ...(notesCleared ? { clearedRemarks: ['notes'], allowClearRemarks: true } : {})
                          };
                          try {
                            const res = await fetch(`/api/leads/${lead.id}`, {
                              method: 'PUT',
                              headers: { 
                                'Content-Type': 'application/json',
                                'x-user-role': userRole,
                                'x-agent-id': currentAgentId,
                                'x-source-view': 'lead_modal_notes'
                              },
                              body: JSON.stringify(notesPayload)
                            });
                            const data = await res.json().catch(() => ({}));
                            if (res.ok) {
                              setLead(data);
                              dirtyFieldsRef.current.delete('notes');
                              if (dirtyFieldsRef.current.size === 0) {
                                clearLeadDraft(lead.id);
                                setDraftSavedNotice(false);
                              }
                              setFormFields(prev => ({
                                ...prev,
                                notes: data.notes || '',
                                remarks1: data.remarks1 || prev.remarks1,
                                remarks2: data.remarks2 || prev.remarks2,
                                remarks3: data.remarks3 || prev.remarks3
                              }));
                              onLeadUpdated(data);
                              const btn = document.getElementById('quick-save-notes-btn');
                              if (btn) {
                                const oldText = btn.innerHTML;
                                btn.innerHTML = 'Saved ✓';
                                btn.classList.add('bg-emerald-600');
                                setTimeout(() => {
                                  btn.innerHTML = oldText;
                                  btn.classList.remove('bg-emerald-600');
                                }, 1500);
                              }
                            } else {
                              const errMsg = data.error || `HTTP ${res.status}`;
                              if (isRetryableHttpStatus(res.status)) {
                                enqueueOutboxSave({
                                  leadId: lead.id,
                                  leadName: formFields.name || lead.name,
                                  phone: formFields.phone || lead.phone,
                                  payload: notesPayload,
                                  headers: { role: userRole, agentId: currentAgentId, sourceView: 'lead_modal_notes' },
                                  lastError: errMsg
                                });
                                setSaveError(`Cloud busy (${errMsg}). Notes queued in Pending Cloud Sync and will auto-retry.`);
                              } else {
                                setSaveError(errMsg);
                              }
                            }
                          } catch (err: any) {
                            console.error(err);
                            const errMsg = err?.message || 'Network error while saving notes.';
                            enqueueOutboxSave({
                              leadId: lead.id,
                              leadName: formFields.name || lead.name,
                              phone: formFields.phone || lead.phone,
                              payload: notesPayload,
                              headers: { role: userRole, agentId: currentAgentId, sourceView: 'lead_modal_notes' },
                              lastError: errMsg
                            });
                            setSaveError(`Offline (${errMsg}). Notes queued in Pending Cloud Sync and will auto-retry.`);
                          }
                        }}
                        id="quick-save-notes-btn"
                        className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-extrabold transition-all cursor-pointer shadow-2xs uppercase tracking-wider"
                      >
                        Save Notes
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 2: OFFICE FORM SHEET */}
              {activeLeftTab === 'profile' && (
                <form onSubmit={saveProfileEdits} className="space-y-4 animate-in fade-in duration-200 text-left">
                  {isSubAgent && (
                    <div className="p-3 bg-amber-50 dark:bg-amber-950/20 border border-amber-300 dark:border-amber-900/30 text-amber-800 dark:text-amber-400 text-[11px] rounded-lg flex items-center gap-1.5 leading-relaxed font-semibold">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
                      <span>Seat Restriction: Sensitive fields (Name, Phone, Target country, Serial) are locked. Telecaller comments below are fully editable!</span>
                    </div>
                  )}

                  {/* 1. SPREADSHEET INDICES */}
                  <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 uppercase tracking-wider border-b border-slate-200 dark:border-slate-750 pb-1">1. Spreadsheet Ingestion Identifiers</h4>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Serial No</label>
                      <input
                        type="text"
                        name="serialNo"
                        disabled={isSubAgent}
                        value={formFields.serialNo}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none font-mono disabled:bg-slate-850 disabled:text-slate-500 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Entry Date</label>
                      <input
                        type="text"
                        name="entryDate"
                        disabled={isSubAgent}
                        value={formFields.entryDate}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none font-mono disabled:bg-slate-850 disabled:text-slate-500 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Star Importance</label>
                      <select
                        name="importance"
                        disabled={isSubAgent}
                        value={formFields.importance}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 cursor-pointer font-semibold"
                      >
                        <option value="1">⭐ Star Low (1)</option>
                        <option value="2">⭐⭐ Star Fair (2)</option>
                        <option value="3">⭐⭐⭐ Star Normal (3)</option>
                        <option value="4">⭐⭐⭐⭐ Star High (4)</option>
                        <option value="5">⭐⭐⭐⭐⭐ Star Urgent (5)</option>
                      </select>
                    </div>
                  </div>

                  {/* 2. DEMOGRAPHICS */}
                  <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 uppercase tracking-wider border-b border-slate-200 dark:border-slate-750 pb-1 pt-2">2. Candidate Information</h4>
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Candidate Name</label>
                      <input
                        type="text"
                        name="name"
                        value={formFields.name}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-semibold uppercase"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Candidate Mobile No</label>
                      <input
                        type="text"
                        name="phone"
                        disabled={isSubAgent}
                        value={formFields.phone}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-mono font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Alternative No (Optional)</label>
                      <input
                        type="text"
                        name="alternateNo"
                        value={formFields.alternateNo}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-mono font-semibold"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Gender</label>
                      <SearchableSelect
                        value={formFields.gender}
                        onChange={(val) => {
                          dirtyFieldsRef.current.add('gender');
                          setFormFields(prev => ({ ...prev, gender: val }));
                        }}
                        options={[
                          { value: 'MALE', label: '👱‍♂️ MALE' },
                          { value: 'M', label: '👨 M' },
                          { value: 'FEMALE', label: '👩‍🦰 FEMALE' },
                          { value: 'F', label: '👩 F' },
                          { value: 'Not defined', label: '❓ NOT DEFINED' }
                        ]}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 font-semibold uppercase cursor-pointer"
                        dropdownClassName="w-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Age</label>
                      <input
                        type="number"
                        name="age"
                        value={formFields.age}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-mono font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">Origin / State</label>
                      <input
                        type="text"
                        name="origin"
                        placeholder="e.g. DARJEELING"
                        value={formFields.origin}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-semibold uppercase"
                      />
                    </div>
                  </div>

                  {/* 3. JOB SECTOR */}
                  <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 uppercase tracking-wider border-b border-slate-200 dark:border-slate-750 pb-1 pt-2">3. Job Applied Profile</h4>
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Target Country</label>
                      <SearchableSelect
                        value={formFields.country}
                        onChange={(val) => {
                          dirtyFieldsRef.current.add('country');
                          setFormFields(prev => ({ ...prev, country: val }));
                        }}
                        options={[
                          { value: '', label: '✈️ SELECT COUNTRY' },
                          ...(propCountries && propCountries.length > 0 ? propCountries : ['Kuwait', 'Dubai', 'Qatar', 'Germany', 'Japan', 'Albania']).map(c => ({
                            value: c,
                            label: `✈️ ${c.toUpperCase()}`
                          }))
                        ]}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 text-slate-100 font-semibold uppercase cursor-pointer"
                        dropdownClassName="w-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Coordinator</label>
                      <SearchableSelect
                        value={(() => {
                          const raw = String(formFields.assignedTo || '').trim();
                          if (!raw || raw.toLowerCase() === 'unassigned') return '';
                          const lower = raw.toLowerCase();
                          const activeCoords = (coordinators || []).filter(c => !c.isDeleted);
                          const hit = activeCoords.find(c => c.username.toLowerCase() === lower || (c.displayName && c.displayName.toLowerCase() === lower));
                          return hit ? hit.username : raw;
                        })()}
                        onChange={(val) => {
                          const hasRealCoordinator = val && val.trim() !== '' && val.toLowerCase() !== 'unassigned';
                          dirtyFieldsRef.current.add('assignedTo');
                          if (hasRealCoordinator) dirtyFieldsRef.current.add('intake');
                          setFormFields(prev => ({
                            ...prev,
                            assignedTo: val,
                            ...(hasRealCoordinator ? { intake: true } : {})
                          }));
                        }}
                        options={[
                          { value: '', label: '👤 UNASSIGNED' },
                          ...(coordinators || [])
                            .filter(c => !c.isDeleted)
                            .map(coord => ({
                              value: coord.username,
                              label: `👤 ${coord.displayName.toUpperCase()} (${coord.role === 'admin' ? 'ADMIN' : 'TELECALLER'})`
                            }))
                        ]}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 text-emerald-800 dark:text-emerald-400 font-semibold cursor-pointer"
                        dropdownClassName="w-64 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Assign Date</label>
                      <input
                        type="text"
                        name="assignDate"
                        disabled={isSubAgent}
                        placeholder="yyyy-mm-dd"
                        value={formFields.assignDate}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none font-mono disabled:bg-slate-850 disabled:text-slate-500 font-semibold"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Target Position / Line</label>
                      <SearchableSelect
                        value={formFields.position}
                        onChange={(val) => {
                          dirtyFieldsRef.current.add('position');
                          setFormFields(prev => ({ ...prev, position: val }));
                        }}
                        options={[
                          { value: '', label: '💼 SELECT POSITION' },
                          ...(propPositions && propPositions.length > 0 ? propPositions : ['Waiter', 'Waitress', 'Chef', 'Nurse', 'Cleaner', 'Driver', 'Electrician']).map(p => ({
                            value: p,
                            label: `💼 ${p.toUpperCase()}`
                          }))
                        ]}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-semibold uppercase cursor-pointer"
                        dropdownClassName="w-60 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Experience Criteria</label>
                      <input
                        type="text"
                        name="experience"
                        placeholder="e.g. FRESHER"
                        value={formFields.experience}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-semibold"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Qualification</label>
                      <input
                        type="text"
                        name="qualification"
                        placeholder="e.g. 10th Pass, 12th, Graduate, ITI"
                        value={formFields.qualification || ''}
                        onChange={handleFieldChange}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-semibold"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1">Lead Source</label>
                      <SearchableSelect
                        value={formFields.source}
                        onChange={(val) => {
                          dirtyFieldsRef.current.add('source');
                          setFormFields(prev => ({ ...prev, source: val }));
                        }}
                        options={[
                          { value: '', label: '📣 UNKNOWN' },
                          { value: 'Ads', label: '📣 ADS' },
                          { value: 'Organic', label: '🌱 ORGANIC' },
                          { value: 'Website', label: '🌐 WEBSITE' },
                          { value: 'Instagram', label: '📸 INSTAGRAM' },
                          { value: 'Referral', label: '🤝 REFERRAL' },
                          { value: 'Other', label: '❓ OTHER' }
                        ]}
                        className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-850 disabled:text-slate-500 font-semibold uppercase cursor-pointer"
                        dropdownClassName="w-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between items-center mb-1">
                        <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300">Hiring Project</label>
                        <button
                          type="button"
                          onClick={() => setIsAddingProject(!isAddingProject)}
                          className="text-[10px] font-extrabold text-emerald-600 dark:text-emerald-500 hover:text-emerald-700 dark:hover:text-emerald-400 cursor-pointer"
                        >
                          {isAddingProject ? 'Cancel' : '+ Add Project'}
                        </button>
                      </div>
                      {isAddingProject ? (
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            value={newProjectName}
                            onChange={(e) => setNewProjectName(e.target.value)}
                            placeholder="Project..."
                            className="flex-1 text-xs sm:text-[13px] px-2 py-1 rounded border border-slate-200 dark:border-slate-700 focus:outline-none focus:ring-1 focus:ring-emerald-500 bg-white dark:bg-slate-900 text-slate-100 dark:text-slate-100 font-semibold"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              if (newProjectName.trim()) {
                                const trimmed = newProjectName.trim();
                                if (!projects.includes(trimmed)) {
                                  setProjects([...projects, trimmed]);
                                }
                                dirtyFieldsRef.current.add('project');
                                setFormFields(prev => ({ ...prev, project: trimmed }));
                                setNewProjectName('');
                                setIsAddingProject(false);
                              }
                            }}
                            className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-xs font-bold shrink-0 cursor-pointer"
                          >
                            Add
                          </button>
                        </div>
                      ) : (
                        <SearchableSelect
                          value={formFields.project}
                          onChange={(val) => {
                            dirtyFieldsRef.current.add('project');
                            setFormFields(prev => ({ ...prev, project: val }));
                          }}
                          options={[
                            { value: '', label: '📁 UNKNOWN / GENERAL' },
                            ...projects.map(proj => ({
                              value: proj,
                              label: `📁 ${proj.toUpperCase()}`
                            }))
                          ]}
                          className="w-full text-xs sm:text-[13px] px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-100 dark:text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none disabled:bg-slate-100 dark:disabled:bg-slate-950 disabled:text-slate-600 dark:disabled:text-slate-400 font-semibold uppercase cursor-pointer"
                          dropdownClassName="w-56 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                        />
                      )}
                    </div>
                  </div>

                  {/* 4. ADMIN PLACEMENT & NOTES */}
                  <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 uppercase tracking-widest border-b border-slate-200 dark:border-slate-750 pb-1 pt-2">4. Admin Placement & Notes</h4>
                  <div className="space-y-3">

                    <div>
                      <label className="block text-xs font-semibold text-rose-700 dark:text-rose-400 mb-1">Admin Placement instructions (Admins Only)</label>
                      <textarea
                        name="adminRemarks"
                        placeholder="Admin instructions only..."
                        disabled={isSubAgent}
                        value={formFields.adminRemarks}
                        onChange={handleFieldChange}
                        rows={2}
                        className="w-full text-xs sm:text-[13px] p-3 rounded-lg bg-rose-50 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900/30 text-rose-700 dark:text-rose-400 focus:ring-1 focus:ring-rose-500 focus:outline-none disabled:bg-slate-100 dark:disabled:bg-slate-950 disabled:text-slate-600 dark:disabled:text-slate-400 font-semibold"
                      />
                    </div>

                    {/* Interactive tags creator section */}
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-750">
                      <label className="block text-xs font-semibold text-slate-500 dark:text-slate-300 mb-1 flex items-center gap-1.5 uppercase tracking-wider">
                        <span>🏷️ Candidate Category Tags</span>
                        <span className="text-[10px] font-medium text-slate-600 dark:text-slate-400 capitalize">(Enter or click Add to save)</span>
                      </label>
                      <div className="flex flex-wrap gap-1.5 mb-2 p-2 bg-white dark:bg-slate-900/40 rounded-xl border border-slate-200 dark:border-slate-750 min-h-[44px]">
                        {tags.length > 0 ? (
                          tags.map((tag, idx) => (
                            <span key={idx} className="bg-slate-800 dark:bg-slate-800 text-slate-100 dark:text-slate-200 text-[10px] font-extrabold px-2 py-1 rounded-lg flex items-center gap-1 border border-slate-700 dark:border-slate-700">
                              {tag}
                              <button
                                type="button"
                                onClick={() => {
                                  dirtyFieldsRef.current.add('tags');
                                  setTags(tags.filter(t => t !== tag));
                                }}
                                className="text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer text-[12px] font-bold leading-none inline-block ml-1"
                              >
                                ×
                              </button>
                            </span>
                          ))
                        ) : (
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 italic self-center pl-1">No tags assigned. (e.g. Waiter, Waitress, Chef, Nurse)</span>
                        )}
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          id="new-tag-input"
                          value={tagInputVal}
                          onChange={(e) => {
                            setTagInputVal(e.target.value);
                            setTagError(null);
                          }}
                          placeholder="Add tag (e.g. Chef, Nurse, Waiter)..."
                          className="flex-1 text-xs sm:text-[13px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-750 text-slate-100 focus:ring-1 focus:ring-accent-purple focus:outline-none font-semibold transition-all"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddTag(tagInputVal);
                            }
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => handleAddTag(tagInputVal)}
                          className="px-3.5 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-xl text-xs font-extrabold transition-all cursor-pointer shadow-2xs"
                        >
                          Add Tag
                        </button>
                      </div>

                      {tagError && (
                        <p className="text-[11px] text-rose-500 font-bold mt-1 flex items-center gap-1">
                          <span>⚠️</span> {tagError}
                        </p>
                      )}

                      {/* Auto-suggest dropdown matches */}
                      {suggestedTags.length > 0 && (
                        <div className="mt-2 p-2 bg-purple-50 dark:bg-purple-950/20 border border-purple-200 dark:border-purple-900/30 rounded-xl animate-in fade-in slide-in-from-top-1 text-left">
                          <p className="text-[9px] uppercase font-bold text-indigo-700 dark:text-indigo-400 mb-1 tracking-wider">
                            💡 Matches from earlier candidate records (Click to add):
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {suggestedTags.map((sTag, sIdx) => (
                              <button
                                key={sIdx}
                                type="button"
                                onClick={() => handleAddTag(sTag)}
                                className="bg-slate-100 dark:bg-slate-900 hover:bg-indigo-600 text-slate-800 dark:text-slate-200 hover:text-white text-[10px] font-extrabold px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 hover:border-indigo-600 transition-all cursor-pointer flex items-center gap-1 shadow-3xs"
                              >
                                <Plus className="h-2.5 w-2.5 text-indigo-600 dark:text-indigo-400 hover:text-white" />
                                <span>{sTag}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={savingForm || isSaveButtonDisabled}
                    className={`w-full py-3 font-extrabold rounded-xl text-xs flex items-center justify-center gap-2 transition-all shadow-xs shrink-0 uppercase tracking-wider border ${
                      isSaveButtonDisabled
                        ? 'bg-slate-300 dark:bg-slate-800 text-slate-400 dark:text-slate-500 border-slate-300 dark:border-slate-800 cursor-not-allowed opacity-60'
                        : 'bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600 cursor-pointer'
                    }`}
                  >
                    {savingForm ? 'Saving Updates to cloud DB...' : 'Commit Remarks & Profile Changes'}
                    {saveSuccess && <CheckCircle2 className="h-4 w-4 text-white animate-bounce" />}
                  </button>
                </form>
              )}

              {/* TAB 3: TASKS & TELECALLER REMINDERS */}
              {activeLeftTab === 'tasks' && (
                <div className="space-y-4 animate-in fade-in duration-200">
                  <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
                    <h4 className="text-xs font-black text-slate-100 dark:text-slate-100 uppercase tracking-wider mb-3 flex items-center gap-2">
                      <ListTodo className="h-4 w-4 text-violet-600 dark:text-violet-400" /> Schedule Telecaller Action Item
                    </h4>

                    <form onSubmit={handleAddTask} className="space-y-3">
                      <div>
                        <label className="block text-xs font-extrabold text-slate-100 dark:text-slate-300 uppercase tracking-wider">Action Description</label>
                        <input
                          type="text"
                          required
                          placeholder="e.g. Callback to request passport scan..."
                          value={newTaskTitle}
                          onChange={(e) => setNewTaskTitle(e.target.value)}
                          className="w-full text-xs sm:text-[13px] px-3 py-2 rounded-lg bg-slate-800 border border-slate-750 focus:outline-none focus:ring-1 focus:ring-violet-500 text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 transition-all mt-1 font-bold"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs font-extrabold text-slate-100 dark:text-slate-300 uppercase tracking-wider mb-1">Follow-up Due Date</label>
                          <div className="relative">
                            <input
                              type="date"
                              required
                              value={newTaskDueDate}
                              onChange={(e) => setNewTaskDueDate(e.target.value)}
                              className="w-full text-xs sm:text-[13px] pl-8 pr-3 py-2 rounded-lg bg-slate-800 border border-slate-750 focus:outline-none focus:ring-1 focus:ring-violet-500 text-slate-100 font-bold cursor-pointer dark:[color-scheme:dark] [color-scheme:light]"
                            />
                            <Calendar className="absolute left-2.5 top-2.5 h-4 w-4 text-violet-600 dark:text-violet-400 pointer-events-none" />
                          </div>
                        </div>
                        <div className="flex items-end">
                          <button
                            type="submit"
                            className="w-full py-2 bg-violet-700 hover:bg-violet-800 text-white text-xs font-extrabold rounded-lg transition-all shadow-2xs cursor-pointer flex items-center justify-center gap-1.5 uppercase tracking-wider"
                          >
                            <ArrowRight className="h-3.5 w-3.5" />
                            Schedule Task
                          </button>
                        </div>
                      </div>
                    </form>
                  </div>

                  <div className="space-y-2">
                    <h4 className="text-xs font-black text-slate-100 dark:text-slate-300 uppercase tracking-wider">Scheduled Tasks list</h4>
                    
                    {lead.tasks && lead.tasks.length > 0 ? (
                      <div className="space-y-2">
                        {lead.tasks.map((task) => (
                          <div 
                            key={task.id}
                            className={`flex items-center justify-between p-3.5 rounded-xl border transition-all ${
                              task.completed 
                                ? 'bg-slate-50 dark:bg-slate-950/60 border-slate-200 dark:border-slate-800 line-through shadow-2xs' 
                                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 shadow-2xs'
                            }`}
                          >
                            <div className="flex items-start gap-2.5 flex-1 pr-4">
                              <button
                                type="button"
                                onClick={() => handleToggleTask(task.id)}
                                className="p-0.5 hover:text-slate-900 dark:hover:text-slate-100 transition-colors shrink-0 mt-0.5 cursor-pointer"
                              >
                                {task.completed ? (
                                  <CheckSquare className="h-4.5 w-4.5 text-emerald-600 dark:text-emerald-400" />
                                ) : (
                                  <Square className="h-4.5 w-4.5 text-slate-500 dark:text-slate-400" />
                                )}
                              </button>
                              <div className="text-xs text-left">
                                <p className={`font-black uppercase tracking-wide ${task.completed ? 'text-slate-500 dark:text-slate-400' : 'text-slate-900 dark:text-slate-100'}`}>
                                  {task.title}
                                </p>
                                <span className="text-[10px] text-slate-600 dark:text-slate-400 font-mono flex items-center gap-1 mt-0.5 font-bold">
                                  <Calendar className="h-3 w-3 text-slate-500 dark:text-slate-400" /> 
                                  <span>Due:</span> 
                                  <strong className={task.completed ? 'text-slate-500 dark:text-slate-400' : 'text-rose-600 dark:text-rose-400 font-black'}>{task.dueDate}</strong>
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleDeleteTask(task.id)}
                              className="p-1.5 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 rounded-lg transition-colors shrink-0 cursor-pointer"
                              title="Delete task item"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-center py-10 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-400 space-y-1.5 shadow-2xs">
                        <ListTodo className="h-8 w-8 text-slate-400 dark:text-slate-600 mx-auto stroke-[1.5]" />
                        <p className="text-xs font-black text-slate-900 dark:text-slate-300">No active follow-up tasks scheduled.</p>
                        <p className="text-[10px] text-slate-600 dark:text-slate-400 font-semibold">Add tasks above to assign action items for this candidate.</p>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* TAB 4: ACTIVITY TIMELINE */}
              {activeLeftTab === 'timeline' && (
                <div className="space-y-4 animate-in fade-in duration-200">
                  {/* Timeline Header & Count */}
                  <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 shadow-xs">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <History className="h-4.5 w-4.5 text-indigo-600 dark:text-indigo-400" />
                        <h4 className="text-xs font-black text-slate-100 dark:text-slate-100 uppercase tracking-wider">
                          Activity Timeline & Audit Trail
                        </h4>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-extrabold text-indigo-700 dark:text-indigo-400 font-mono bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800/40 px-2.5 py-0.5 rounded-full">
                          {timelineCounts.total} Events
                        </span>
                        <button
                          type="button"
                          onClick={() => fetchTimelineData(true)}
                          disabled={isTimelineLoading}
                          className="text-[10px] font-extrabold text-white bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 border border-slate-800 dark:border-slate-700 px-2.5 py-0.5 rounded-full transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs active:scale-95 disabled:opacity-50"
                          title="Refresh historical call remarks & activity timeline"
                        >
                          <RefreshCw className={`h-3 w-3 text-white ${isTimelineLoading ? 'animate-spin' : ''}`} />
                          <span>Sync</span>
                        </button>
                      </div>
                    </div>

                    {/* Filter Pills */}
                    <div className="flex items-center gap-1.5 flex-wrap pt-2 border-t border-slate-100 dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => setTimelineFilter('all')}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg transition-all cursor-pointer border ${
                          timelineFilter === 'all'
                            ? 'bg-indigo-700 text-white border-indigo-700 shadow-xs'
                            : 'bg-slate-800 text-slate-100 border-slate-750 hover:bg-slate-750'
                        }`}
                      >
                        All ({timelineCounts.total})
                      </button>
                      <button
                        type="button"
                        onClick={() => setTimelineFilter('status')}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg transition-all cursor-pointer border ${
                          timelineFilter === 'status'
                            ? 'bg-purple-600 text-white border-purple-600 shadow-xs'
                            : 'bg-slate-800 text-slate-100 border-slate-750 hover:bg-slate-750'
                        }`}
                      >
                        📈 Stage ({timelineCounts.status})
                      </button>
                      <button
                        type="button"
                        onClick={() => setTimelineFilter('remark')}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg transition-all cursor-pointer border ${
                          timelineFilter === 'remark'
                            ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                            : 'bg-slate-800 text-slate-100 border-slate-750 hover:bg-slate-750'
                        }`}
                      >
                        📞 Remarks ({timelineCounts.remark})
                      </button>
                      <button
                        type="button"
                        onClick={() => setTimelineFilter('assignment')}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg transition-all cursor-pointer border ${
                          timelineFilter === 'assignment'
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                            : 'bg-slate-800 text-slate-100 border-slate-750 hover:bg-slate-750'
                        }`}
                      >
                        👤 Coord ({timelineCounts.assignment})
                      </button>
                      <button
                        type="button"
                        onClick={() => setTimelineFilter('task')}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg transition-all cursor-pointer border ${
                          timelineFilter === 'task'
                            ? 'bg-teal-600 text-white border-teal-600 shadow-xs'
                            : 'bg-slate-800 text-slate-100 border-slate-750 hover:bg-slate-750'
                        }`}
                      >
                        📝 Tasks ({timelineCounts.task})
                      </button>
                      <button
                        type="button"
                        onClick={() => setTimelineFilter('message')}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg transition-all cursor-pointer border ${
                          timelineFilter === 'message'
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                            : 'bg-slate-800 text-slate-100 border-slate-750 hover:bg-slate-750'
                        }`}
                      >
                        💬 Chat ({timelineCounts.message})
                      </button>
                    </div>

                    {/* Search Input Box */}
                    <div className="relative mt-1">
                      <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                      <input
                        type="text"
                        placeholder="Search timeline events..."
                        value={timelineSearch}
                        onChange={(e) => setTimelineSearch(e.target.value)}
                        className="w-full text-xs pl-8.5 pr-7 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-100 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 font-semibold"
                      />
                      {timelineSearch && (
                        <button
                          type="button"
                          onClick={() => setTimelineSearch('')}
                          className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 text-xs font-bold"
                        >
                          ✕
                        </button>
                      )}
                    </div>

                    {/* Immutable Cloud Audit Trail & Archived History Badges */}
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => setShowAuditLedger(prev => !prev)}
                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg border flex items-center gap-1.5 transition cursor-pointer ${
                          showAuditLedger
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-emerald-950/50 text-emerald-300 border-emerald-800/70 hover:bg-emerald-900/50'
                        }`}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        <span>Cloud Audit Ledger ({cloudAuditLogs.length})</span>
                      </button>

                      {(leadArchives.length > 0 || lead.hasArchivedHistory) && (
                        <button
                          type="button"
                          onClick={() => setShowArchivesPanel(prev => !prev)}
                          className={`text-[10px] font-black px-2.5 py-1 rounded-lg border flex items-center gap-1.5 transition cursor-pointer ${
                            showArchivesPanel
                              ? 'bg-amber-600 text-white border-amber-600'
                              : 'bg-amber-950/50 text-amber-300 border-amber-800/70 hover:bg-amber-900/50'
                          }`}
                        >
                          <Archive className="h-3.5 w-3.5" />
                          <span>Archived History ({leadArchives.length || lead.archivedChunksCount || 1})</span>
                        </button>
                      )}
                    </div>

                    {showAuditLedger && (
                      <div className="p-3 rounded-xl bg-slate-950/80 border border-emerald-800/50 space-y-2 max-h-56 overflow-y-auto text-left">
                        <div className="flex items-center justify-between text-[10px] font-black uppercase tracking-wider text-emerald-400">
                          <span>Append-Only Firestore Field Audit Log</span>
                          <span>{cloudAuditLogs.length} Records</span>
                        </div>
                        {cloudAuditLogs.length === 0 ? (
                          <p className="text-[11px] text-slate-400">No field-level audit mutations logged yet for this lead.</p>
                        ) : (
                          cloudAuditLogs.map((entry) => (
                            <div key={entry.id} className="p-2 rounded-lg bg-slate-900/90 border border-slate-800 text-[11px] space-y-1">
                              <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400 font-mono">
                                <span className="font-black text-emerald-300 uppercase">{entry.field}</span>
                                <span>{entry.actor} • {entry.sourceView}</span>
                              </div>
                              <div className="text-slate-300 break-words">
                                <span className="text-rose-300 line-through mr-1.5">{entry.previousValue || '(empty)'}</span>
                                <span className="text-slate-500 mr-1.5">→</span>
                                <span className="text-emerald-300 font-bold">{entry.newValue || '(cleared)'}</span>
                              </div>
                              <div className="text-[9px] text-slate-500 font-mono">
                                {entry.timestamp ? new Date(entry.timestamp).toLocaleString() : ''}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}

                    {showArchivesPanel && (
                      <div className="p-3 rounded-xl bg-slate-950/80 border border-amber-800/50 space-y-2 max-h-56 overflow-y-auto text-left">
                        <div className="flex items-center justify-between text-[10px] font-black uppercase tracking-wider text-amber-400">
                          <span>Archived Chat & System Logs (Size-Guard Overflow)</span>
                          <span>{leadArchives.length} Chunks</span>
                        </div>
                        {leadArchives.length === 0 ? (
                          <p className="text-[11px] text-slate-400">Loading archived history chunks...</p>
                        ) : (
                          leadArchives.map((chunk: any) => (
                            <div key={chunk.id} className="p-2 rounded-lg bg-slate-900/90 border border-slate-800 text-[11px] space-y-1">
                              <div className="flex items-center justify-between text-[10px] text-amber-300 font-mono">
                                <span>Archive {chunk.id}</span>
                                <span>{(chunk.messages?.length || 0)} msgs • {(chunk.timeline?.length || 0)} logs</span>
                              </div>
                              {Array.isArray(chunk.messages) && chunk.messages.slice(-5).map((m: any, idx: number) => (
                                <div key={m.id || idx} className="text-[10px] text-slate-300 truncate">
                                  <strong className="text-slate-400">{m.sender === 'lead' ? 'Candidate' : 'CGP'}:</strong> {m.text || m.mediaName || '(media)'}
                                </div>
                              ))}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>

                  {/* Activity Timeline Content or Skeleton Loader */}
                  {isTimelineLoading ? (
                    <div className="space-y-4 pt-1 text-left animate-in fade-in duration-150">
                      <div className="flex items-center gap-2 py-2 px-3 bg-indigo-50/80 dark:bg-indigo-950/40 border border-indigo-200/80 dark:border-indigo-800/60 text-indigo-700 dark:text-indigo-300 rounded-xl text-xs font-extrabold shadow-2xs">
                        <RefreshCw className="h-3.5 w-3.5 animate-spin text-indigo-600 dark:text-indigo-400 shrink-0" />
                        <span>Fetching historical remarks & activity timeline...</span>
                      </div>

                      {/* Skeleton Timeline Items */}
                      <div className="relative pl-5 border-l-2 border-slate-200 dark:border-slate-800 ml-2 space-y-4">
                        {[1, 2, 3].map((idx) => (
                          <div key={idx} className="relative text-left">
                            <div className="absolute -left-7 top-1 h-5 w-5 rounded-full bg-slate-200 dark:bg-slate-800 animate-pulse border-2 border-slate-300 dark:border-slate-700 shadow-2xs" />
                            <div className="bg-white dark:bg-slate-900 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2.5 shadow-2xs animate-pulse">
                              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-slate-800">
                                <div className="flex items-center gap-2">
                                  <div className="h-4 w-20 bg-slate-200 dark:bg-slate-800 rounded-md" />
                                  <div className="h-4 w-28 bg-purple-100 dark:bg-purple-950/80 rounded-md" />
                                </div>
                                <div className="h-3 w-28 bg-slate-200 dark:bg-slate-800 rounded" />
                              </div>
                              <div className="space-y-1.5 pt-1">
                                <div className="h-3 bg-slate-200 dark:bg-slate-800 rounded w-11/12" />
                                <div className="h-3 bg-slate-200 dark:bg-slate-800 rounded w-3/4" />
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : filteredTimeline && filteredTimeline.length > 0 ? (
                    <div className="relative pl-5 border-l-2 border-slate-200 dark:border-slate-800 ml-2 space-y-4">
                      {filteredTimeline.map((event) => {
                        const isStage = event.type === 'status';
                        const isRemark = event.type === 'remark';
                        const isAssign = event.type === 'assignment';
                        const isTask = event.type === 'task';
                        const isCreation = event.type === 'creation';
                        const isMessage = event.type === 'message';

                        const formattedDate = event.timestamp
                          ? `${new Date(event.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} at ${new Date(event.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
                          : 'Recent';

                        return (
                          <div key={event.id} className="relative group text-left">
                            <div className={`absolute -left-7 top-1 h-5 w-5 rounded-full border-2 flex items-center justify-center text-[10px] shadow-xs ${
                              isMessage ? 'bg-emerald-100 dark:bg-emerald-950 border-emerald-500 text-emerald-700 dark:text-emerald-300' :
                              isStage ? 'bg-purple-100 dark:bg-purple-950 border-purple-500 text-purple-700 dark:text-purple-300' :
                              isRemark ? 'bg-amber-100 dark:bg-amber-950 border-amber-500 text-amber-700 dark:text-amber-300' :
                              isAssign ? 'bg-emerald-100 dark:bg-emerald-950 border-emerald-500 text-emerald-700 dark:text-emerald-300' :
                              isTask ? 'bg-teal-100 dark:bg-teal-950 border-teal-500 text-teal-700 dark:text-teal-300' :
                              isCreation ? 'bg-indigo-100 dark:bg-indigo-950 border-indigo-500 text-indigo-700 dark:text-indigo-300' :
                              'bg-slate-100 dark:bg-slate-900 border-slate-400 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                            }`}>
                              {isMessage && '💬'}
                              {isStage && '📈'}
                              {isRemark && '📞'}
                              {isAssign && '👤'}
                              {isTask && '📝'}
                              {isCreation && '✨'}
                              {!isMessage && !isStage && !isRemark && !isAssign && !isTask && !isCreation && '⚙️'}
                            </div>

                            <div className="bg-white dark:bg-slate-900 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 transition-all text-xs shadow-xs space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-1.5 pb-1.5 border-b border-slate-100 dark:border-slate-800">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className={`text-[9px] font-black uppercase px-2 py-0.5 rounded-md tracking-wider border ${
                                    isMessage ? 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60' :
                                    isStage ? 'bg-purple-50 dark:bg-purple-950/80 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800/60' :
                                    isRemark ? 'bg-amber-50 dark:bg-amber-950/80 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/60' :
                                    isAssign ? 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60' :
                                    isTask ? 'bg-teal-50 dark:bg-teal-950/80 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-800/60' :
                                    isCreation ? 'bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/60' :
                                    'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                  }`}>
                                    {isMessage && 'WhatsApp Message'}
                                    {isStage && 'Stage Change'}
                                    {isRemark && 'Call Remark'}
                                    {isAssign && 'Coordinator Reassigned'}
                                    {isTask && 'Action Item'}
                                    {isCreation && 'Inbound Lead'}
                                    {!isMessage && !isStage && !isRemark && !isAssign && !isTask && !isCreation && 'System Log'}
                                  </span>

                                  <span className="text-[10px] font-black bg-purple-100 dark:bg-purple-950/80 border border-purple-300 dark:border-purple-800 px-2.5 py-0.5 rounded-md inline-flex items-center gap-1 shadow-2xs">
                                    <span className="text-purple-900 dark:text-purple-300 font-black">By:</span>
                                    <span className="text-black dark:text-slate-100 font-black">
                                      {event.actor || 'System Administrator'}
                                    </span>
                                  </span>
                                </div>

                                <div className="flex items-center gap-2">
                                  {isRemark && (() => {
                                    const restoreAction = getRestoreAction(event.text);
                                    if (restoreAction) {
                                      const fieldLabel = restoreAction.field === 'adminRemarks' ? 'Admin' : restoreAction.field === 'remarks1' ? '1st' : restoreAction.field === 'remarks2' ? '2nd' : '3rd';
                                      return (
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            const confirmText = `Are you sure you want to restore this ${fieldLabel} Remark to:\n\n"${restoreAction.content}"?`;
                                            if (!window.confirm(confirmText)) return;
                                            
                                            try {
                                              setFormFields(prev => ({
                                                ...prev,
                                                [restoreAction.field]: restoreAction.content
                                              }));
                                              
                                              const res = await fetch(`/api/leads/${lead.id}`, {
                                                method: 'PUT',
                                                headers: {
                                                  'Content-Type': 'application/json',
                                                  'x-user-role': userRole,
                                                  'x-agent-id': currentAgentId,
                                                  'x-source-view': 'lead_modal_restore'
                                                },
                                                body: JSON.stringify({ [restoreAction.field]: restoreAction.content })
                                              });
                                              setSaveError(null);
                                              if (res.ok) {
                                                const freshLead = await res.json();
                                                setLead(freshLead);
                                                dirtyFieldsRef.current.delete(restoreAction.field);
                                                setFormFields(prev => ({
                                                  ...prev,
                                                  [restoreAction.field]: (freshLead as any)[restoreAction.field] || restoreAction.content
                                                }));
                                                onLeadUpdated(freshLead);
                                                setSaveSuccess(true);
                                                setTimeout(() => setSaveSuccess(false), 2500);
                                              } else {
                                                const errJson = await res.json().catch(() => ({}));
                                                const errMsg = errJson.error || `HTTP ${res.status}`;
                                                if (isRetryableHttpStatus(res.status)) {
                                                  enqueueOutboxSave({
                                                    leadId: lead.id,
                                                    leadName: formFields.name || lead.name,
                                                    phone: formFields.phone || lead.phone,
                                                    payload: { [restoreAction.field]: restoreAction.content },
                                                    headers: { role: userRole, agentId: currentAgentId, sourceView: 'lead_modal_restore' },
                                                    lastError: errMsg
                                                  });
                                                  setSaveError(`Cloud busy (${errMsg}). Restored remark queued in Pending Cloud Sync.`);
                                                } else {
                                                  setSaveError(errMsg);
                                                }
                                              }
                                            } catch (err: any) {
                                              console.error('Error restoring remark:', err);
                                              const errMsg = err?.message || 'Failed to restore remark.';
                                              enqueueOutboxSave({
                                                leadId: lead.id,
                                                leadName: formFields.name || lead.name,
                                                phone: formFields.phone || lead.phone,
                                                payload: { [restoreAction.field]: restoreAction.content },
                                                headers: { role: userRole, agentId: currentAgentId, sourceView: 'lead_modal_restore' },
                                                lastError: errMsg
                                              });
                                              setSaveError(`Offline (${errMsg}). Restored remark queued in Pending Cloud Sync.`);
                                            }
                                          }}
                                          className="text-[10px] bg-amber-500/10 hover:bg-amber-500/25 text-amber-700 dark:text-amber-400 border border-amber-500/20 px-2.5 py-0.5 rounded-md cursor-pointer transition-colors font-bold flex items-center gap-1 shadow-2xs"
                                          title={`Restore this historical value to ${fieldLabel} Remarks`}
                                        >
                                          <span>↩️ Restore</span>
                                        </button>
                                      );
                                    }
                                  })()}
                                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">
                                    {formattedDate}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard.writeText(`${event.actor}: ${event.text} (${formattedDate})`);
                                      setCopiedLogId(event.id);
                                      setTimeout(() => setCopiedLogId(null), 2000);
                                    }}
                                    className="text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors cursor-pointer"
                                    title="Copy log entry"
                                  >
                                    {copiedLogId === event.id ? (
                                      <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                                    ) : (
                                      <Copy className="h-3 w-3" />
                                    )}
                                  </button>
                                </div>
                              </div>

                              <p className="text-slate-100 dark:text-slate-200 leading-relaxed font-semibold font-sans whitespace-pre-wrap text-xs pt-0.5">
                                {event.text}
                              </p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-center py-12 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 space-y-1.5 shadow-xs">
                      <History className="h-8 w-8 text-slate-400 dark:text-slate-500 mx-auto opacity-40" />
                      <p className="text-xs font-bold text-slate-700 dark:text-slate-300">No activity events found.</p>
                      <p className="text-[10px] text-slate-500 dark:text-slate-400">
                        {timelineSearch || timelineFilter !== 'all' 
                          ? 'Try clearing your search or category filters.'
                          : 'Stage transitions, call remarks, and coordinator updates automatically log here in real-time.'}
                      </p>
                    </div>
                  )}
                </div>
              )}

            </div>

            {/* Left Column Footer */}
            <div className="bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-4 py-2 text-[10px] text-slate-500 dark:text-slate-400 font-mono text-center shrink-0 flex items-center justify-between">
              <span>⚡ CGP Candidate Management</span>
              <span>{draftSavedNotice ? '📝 Local Draft Protected' : '☁️ Cloud Audited'}</span>
            </div>
          </div>

          {/* Right Column: Full-width dedicated WhatsApp Messaging Console */}
          <div className="flex-1 flex flex-col h-full bg-slate-50/50 dark:bg-slate-950/40 relative overflow-hidden">
            <LeadWhatsAppChat
              lead={lead}
              onLeadUpdated={(updated) => {
                if (updated) {
                  setLead(prev => ({ ...prev, ...updated }));
                  onLeadUpdated(updated);
                }
              }}
              userRole={userRole}
              currentAgentId={currentAgentId}
            />
          </div>

        </div>

      </motion.div>

      {/* Modern Call Connection Verification Popup */}
      <AnimatePresence>
        {showConnectionCheckModal && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 15 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 15 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              className="bg-[#0b0f19] border border-[#1e2538] w-full max-w-md rounded-2xl shadow-2xl overflow-hidden text-left"
            >
              {/* Header */}
              <div className="p-6 flex items-start gap-4">
                <span className="p-3 bg-[#161e35] text-indigo-400 rounded-xl border border-indigo-500/20 shrink-0">
                  <PhoneCall className="h-6 w-6" />
                </span>
                <div className="space-y-1">
                  <h3 className="font-extrabold text-sm sm:text-base text-white tracking-wide uppercase">
                    CALL CONNECTION VERIFICATION
                  </h3>
                  <p className="text-xs text-slate-400 font-medium leading-relaxed">
                    You entered or updated a call remark. Did the call successfully connect with the candidate?
                  </p>
                </div>
              </div>

              {/* Content Body */}
              <div className="px-6 pb-6 space-y-5">
                {/* CONNECTED / NOT CONNECTED GRID */}
                <div className="grid grid-cols-2 gap-3.5">
                  <button
                    type="button"
                    onClick={async () => {
                      setIsNotConnectedMode(false);
                      setShowConnectionCheckModal(false);
                      await saveProfileEdits(undefined, true, 'connected');
                    }}
                    className={`flex flex-col items-center justify-center p-5 rounded-xl border transition-all gap-2 cursor-pointer shadow-xs active:scale-98 ${
                      !isNotConnectedMode
                        ? 'border-slate-800 bg-[#121727] text-slate-100 hover:border-slate-700'
                        : 'border-slate-800/40 bg-[#121727]/40 text-slate-500 opacity-40'
                    }`}
                  >
                    <span className={`p-1.5 rounded-full ${!isNotConnectedMode ? 'bg-[#152e2a] text-[#10b981]' : 'bg-slate-800/40 text-slate-600'}`}>
                      <Check className="h-4 w-4 stroke-[3px]" />
                    </span>
                    <span className="font-extrabold text-[11px] uppercase tracking-wider">CONNECTED</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setIsNotConnectedMode(true);
                      setPopupTaskTitle('Follow-up: Call not connected');
                      setPopupError(null);
                    }}
                    className={`flex flex-col items-center justify-center p-5 rounded-xl border transition-all gap-2 cursor-pointer shadow-xs active:scale-98 ${
                      isNotConnectedMode
                        ? 'border-rose-600 text-rose-500 bg-[#251520]'
                        : 'border-slate-800 bg-[#121727] text-slate-100 hover:border-slate-700'
                    }`}
                  >
                    <span className={`p-1.5 rounded-full ${isNotConnectedMode ? 'bg-[#3b1219] text-rose-500' : 'bg-slate-800/40 text-slate-600'}`}>
                      <PhoneOff className="h-4 w-4" />
                    </span>
                    <span className="font-extrabold text-[11px] uppercase tracking-wider">NOT CONNECTED</span>
                  </button>
                </div>

                {isNotConnectedMode && (
                  <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-200">
                    {/* FORCED CALLBACK SCHEDULER BANNER */}
                    <div className="p-4 bg-[#1f1a14] border border-[#d97706]/30 rounded-xl space-y-1 text-left">
                      <span className="text-[10px] font-black uppercase text-[#d97706] tracking-wider flex items-center gap-1.5">
                        <AlertTriangle className="h-4 w-4" /> FORCED CALLBACK SCHEDULER
                      </span>
                      <p className="text-[11px] text-[#f59e0b]/90 leading-normal font-semibold">
                        Since the call did not connect, scheduling a follow-up action item is strictly mandatory to save this candidate profile.
                      </p>
                    </div>

                    {/* FIELDS CARD */}
                    <div className="p-4 bg-[#121727] border border-slate-800/60 rounded-xl space-y-4 text-left">
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                          FOLLOW-UP CALLBACK DATE
                        </label>
                        <div className="relative">
                          <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-rose-500">
                            <Calendar className="h-4 w-4" />
                          </span>
                          <input
                            type="date"
                            value={popupTaskDueDate}
                            onChange={(e) => setPopupTaskDueDate(e.target.value)}
                            className="w-full pl-10 pr-3 py-2.5 bg-[#0b0f19] text-xs text-white border border-slate-800 rounded-xl focus:border-rose-500 focus:ring-1 focus:ring-rose-500/30 font-mono tracking-wide font-extrabold leading-normal transition-all"
                          />
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                          ACTION DESCRIPTION
                        </label>
                        <input
                          type="text"
                          value={popupTaskTitle}
                          onChange={(e) => {
                            setPopupTaskTitle(e.target.value);
                            setPopupError(null);
                          }}
                          placeholder="e.g. Follow-up: Call not connected"
                          className="w-full px-3 py-2.5 bg-[#0b0f19] text-xs text-white border border-slate-800 rounded-xl focus:border-rose-500 focus:ring-1 focus:ring-rose-500/30 font-bold leading-normal transition-all"
                        />
                      </div>

                      {popupError && (
                        <div className="text-[11px] text-rose-500 font-extrabold bg-[#251520] px-3 py-1.5 rounded-lg border border-rose-900/40 animate-pulse">
                          ⚠️ {popupError}
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={async () => {
                          if (!popupTaskTitle.trim()) {
                            setPopupError("Please enter a descriptive task title to schedule.");
                            return;
                          }

                          // Construct a new callback task
                          const newTask = {
                            id: `task_${Date.now()}`,
                            title: popupTaskTitle.trim(),
                            dueDate: popupTaskDueDate || new Date().toISOString().split('T')[0],
                            completed: false
                          };

                          const updatedTasks = [...(lead.tasks || []), newTask];

                          // Construct updated timeline event
                          const updatedTimeline = [
                            {
                              id: `tl_${Date.now()}_task`,
                              type: 'task' as const,
                              text: `Scheduled callback reminder: "${popupTaskTitle.trim()}" (Due: ${popupTaskDueDate})`,
                              actor: userRole === 'admin' ? 'Administrator' : `Coordinator ${formFields.assignedTo || 'Agent'}`,
                              timestamp: new Date().toISOString()
                            },
                            ...(lead.timeline || [])
                          ];

                          setShowConnectionCheckModal(false);
                          setIsNotConnectedMode(false);
                          await saveProfileEdits(undefined, true, 'not_connected', updatedTasks, updatedTimeline);
                        }}
                        className="w-full py-3 rounded-xl bg-[#e11d48] hover:bg-[#be123c] text-white font-extrabold text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2 cursor-pointer shadow-md active:scale-98"
                      >
                        <ArrowRight className="h-4 w-4 stroke-[3px]" />
                        <span>SCHEDULE CALLBACK & SAVE</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Thin Divider & Cancel button at the bottom */}
              <div className="border-t border-slate-800/80 px-6 py-4 flex justify-end bg-[#090c15]">
                <button
                  type="button"
                  onClick={() => {
                    setShowConnectionCheckModal(false);
                    setIsNotConnectedMode(false);
                  }}
                  className="text-xs uppercase font-extrabold tracking-widest text-slate-400 hover:text-white transition-all cursor-pointer"
                >
                  CANCEL
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Block Candidate Confirmation Modal */}
      {isBlockModalOpen && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-xs flex items-center justify-center z-[120] p-4 text-left">
          <div className="bg-white dark:bg-[#111b21] rounded-2xl shadow-2xl border border-red-200 dark:border-red-950/80 w-full max-w-md overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="px-5 py-4 bg-red-500/10 border-b border-red-500/20 flex items-center justify-between">
              <div className="flex items-center gap-2 text-red-600 dark:text-red-400">
                <Ban className="h-5 w-5" />
                <h3 className="text-base font-black uppercase tracking-tight">Block Candidate</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsBlockModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1 rounded-lg cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Blocking <strong className="text-slate-900 dark:text-white uppercase font-bold">{lead.name || 'this candidate'}</strong> ({lead.phone}) will mark them as <strong className="text-red-600">BLOCKED</strong> across the CRM. All future incoming WhatsApp messages will be automatically rejected and dropped.
              </p>

              <div className="space-y-2">
                <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Select Reason for Blocking:
                </label>
                {[
                  'No passport / Not interested in making passport',
                  'Harassment / Abusive messages',
                  'Spam / Repeated irrelevant inquiries',
                  'Disqualified criteria (Over-age / Medical / ECR)',
                  'Custom'
                ].map((opt) => (
                  <label
                    key={opt}
                    className={`flex items-center gap-2.5 p-2 rounded-xl border text-xs cursor-pointer transition ${
                      blockReasonOption === opt
                        ? 'border-red-500 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 font-bold'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-900 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="lead_modal_block_reason"
                      checked={blockReasonOption === opt}
                      onChange={() => setBlockReasonOption(opt)}
                      className="text-red-600 focus:ring-red-500"
                    />
                    <span>{opt}</span>
                  </label>
                ))}

                {blockReasonOption === 'Custom' && (
                  <input
                    type="text"
                    value={customBlockReason}
                    onChange={(e) => setCustomBlockReason(e.target.value)}
                    placeholder="Enter specific block reason..."
                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:border-red-500"
                    autoFocus
                  />
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsBlockModalOpen(false)}
                  className="px-4 py-2 text-xs font-bold text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleBlockCandidate}
                  disabled={isBlocking}
                  className="px-5 py-2 text-xs font-black text-white bg-red-600 hover:bg-red-700 rounded-xl transition shadow-xs uppercase tracking-wider flex items-center gap-1.5 cursor-pointer"
                >
                  {isBlocking ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                  <span>Confirm & Block</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </motion.div>
  );
}
