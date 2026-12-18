export interface DeletedDocument {
  id: string;
  type: 'passport' | 'resume';
  url: string;
  name: string;
  deletedAt: string;
  deletedBy?: string;
}

export type LeadStage = 
  | 'new' 
  | 'in_discussion' 
  | 'strong_opportunity' 
  | 'office_visited' 
  | 'won' 
  | 'cold_leads' 
  | 'lost'
  // Legacy aliases for backwards compatibility with existing documents
  | 'negotiating'
  | 'proposal'
  | 'rotations';

export type FitScore = 'high' | 'medium' | 'low' | 'unqualified';

export interface Message {
  id: string;
  wamid?: string;
  sender: 'user' | 'lead' | 'system';
  text: string;
  timestamp: string;
  senderName?: string;
  status?: 'sent' | 'delivered' | 'read' | 'failed';
  templateName?: string;
  templateType?: 'template' | 'quick_reply';
  channel?: 'whatsapp' | 'sms' | 'system';
  type?: 'text' | 'image' | 'pdf' | 'document';
  mediaUrl?: string;
  fileName?: string;
  fileSize?: string;
  replyToId?: string;
  replyToText?: string;
  replyToSender?: string;
  errorDetails?: string;
  buttons?: string[];
}

export interface WhatsAppTemplate {
  id: string;
  title: string;
  category: 'onboarding' | 'interview' | 'documentation' | 'status' | 'offer' | 'quick_reply';
  description: string;
  text: string;
  type?: 'template' | 'quick_reply';
  language?: string;
  buttons?: string[];
}

export interface Lead {
  id: string;
  serialNo?: string; // e.g. "5652" from sheet
  entryDate: string;
  assignDate: string;
  name: string;
  gender: string; // e.g. 'M', 'F', 'MALE', 'FEMALE'
  phone: string;
  alternateNo?: string;
  age: string | number;
  origin: string; // e.g. "Darjeeling", "Siliguri", "Sikkim"
  country: string; // e.g. "QATAR", "JAPAN", "DUBAI", "GERMANY"
  position: string; // e.g. "WITHSTAND", "Nurse", "COMMI I", "Bartender"
  experience: string; // e.g. "FRESHER", "2 years chef", etc.
  qualification?: string; // e.g. "10th Pass", "Graduate", "B.Sc Nursing", "ITI", etc.
  adminRemarks: string; // admin level remark or "ORGANIC"
  assignedTo: string; // Name of Sub Agent / Coordinator: Joyce, Sarina, Shreya, Edenla, etc.
  importance: number; // 0 to 5 star ratings
  remarks1: string; // 1st Remarks
  remarks2: string; // 2nd Remarks
  remarks3: string; // 3rd Remarks
  stage: LeadStage;
  budget: number; // Estimated commission / service value in USD
  budgetRaw: string;
  summary: string; // AI qualification summary for jobs
  requirements: string[]; // extracted requirements/skills
  fitScore: FitScore;
  nextAction: string;
  notes: string; // general custom notes
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  email?: string;
  campaign?: string;
  source?: string;
  project?: string;
  callConnected?: string;
  tags?: string[];
  docPassportCopy?: boolean;
  passportCopyUrl?: string;
  passportCopyName?: string;
  docResume?: boolean;
  resumeUrl?: string;
  resumeName?: string;
  cvTextContent?: string;
  deletedDocuments?: DeletedDocument[];
  docOfficeVisited?: boolean;
  docOfficeVisitedAt?: string;
  docOthers?: boolean;
  docInterviewAttended?: boolean;
  docInterviewAttendedAt?: string;
  docEcrPassport?: boolean;
  reminderEnabled?: boolean;
  autoReplySent?: boolean;
  intake?: boolean;
  isDeleted?: boolean;
  deletedAt?: string | null;
  deletedBy?: string;
  mergedInto?: string;
  isBlocked?: boolean;
  blockedAt?: string;
  blockedReason?: string;
  blockedBy?: string;
  assignedFrom?: string;
  reactivationStatus?: 'sent' | 'replied' | 'qualified' | 'unqualified' | string;
  salaryRange?: string;
  lastContactedMonths?: number;
  inactivityText?: string;
  tasks?: {
    id: string;
    title: string;
    dueDate: string;
    completed: boolean;
    createdAt: string;
    completedAt?: string;
    reopenedAt?: string;
  }[];
  timeline?: {
    id: string;
    type: 'status' | 'remark' | 'assignment' | 'task' | 'creation' | 'system' | 'message';
    text: string;
    actor: string;
    timestamp: string;
  }[];
  stageHistory?: {
    candidateId: string;
    previousStage: string;
    newStage: string;
    changedBy: string;
    coordinatorId: string;
    changedAt: string;
    project?: string;
    country?: string;
  }[];
  coordinatorHistory?: {
    candidateId: string;
    previousCoordinator: string;
    newCoordinator: string;
    changedBy: string;
    changedAt: string;
  }[];
  hasArchivedHistory?: boolean;
  archivedChunksCount?: number;
  stageChangedAt?: string;
}

export interface LeadAuditEntry {
  id: string;
  leadId: string;
  phone: string;
  candidateName: string;
  field: string;
  previousValue: string;
  newValue: string;
  actor: string;
  sourceView: string;
  timestamp: string;
}

export interface CloudBackupSnapshotMeta {
  id: string;
  timestamp: string;
  source: string;
  isMondayScheduled: boolean;
  totalLeads: number;
  chunkCount: number;
  sizeBytes: number;
  sizeFormatted: string;
}

export interface StatSummary {
  totalLeads: number;
  newLeads: number;
  convertedLeads: number;
  lostLeads: number;
  totalBudgetValue: number;
  averageFitScore: {
    high: number;
    medium: number;
    low: number;
    unqualified: number;
  };
  byStage: Record<LeadStage, number>;
  byCampaign: Array<{ campaign: string; count: number; value: number }>;
}

export interface Coordinator {
  id: string;
  username: string;
  displayName: string;
  password?: string; // Optional on client side for security
  role: 'admin' | 'agent';
  createdAt: string;
  isDeleted?: boolean;
  deletedAt?: string | null;
}

export interface Job {
  id: string;
  imageUrl?: string;
  serviceCharge?: string;
  imageFormat?: string;
  imageSizeBytes?: number;
  originalFilename?: string;
  // Optional / legacy compatibility fields
  title?: string;
  country?: string;
  salaryRange?: string;
  requirement?: string;
  positions?: { title: string; salary: string }[];
  processingFeeMale?: string;
  processingFeeFemale?: string;
  accommodation?: string;
  ageLimit?: string;
  conditions?: string[];
  modeOfInterview?: string;
  applicability?: string;
  otherTerms?: string;
  isActive?: boolean;
  isDeleted?: boolean;
  deletedAt?: string | null;
  restoredAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface ImportantUpdate {
  id: string;
  text: string;
  createdAt: string;
}

export interface WalletTransaction {
  id: string;
  type: 'credit' | 'debit';
  amount: number;
  reason: string;
  leadId?: string;
  timestamp: string;
}

export interface Wallet {
  id: string; // matches coordinator's username
  username: string;
  displayName: string;
  balance: number;
  transactions: WalletTransaction[];
  updatedAt: string;
}

export interface IncentiveRule {
  id: string;
  projectName: string; // e.g. "Lulu hypermarket" or "General" (can be 'all' or 'any' or specific name)
  country: string; // e.g. "Japan", "Kuwait" or "All"
  amount: number;
  createdAt: string;
}

export interface WhatsAppAutoReplySettings {
  enabled: boolean;
  text: string;
  delay: number; // in seconds
}

export interface MediaItem {
  id: string;
  name: string;
  url: string;
  type: 'image' | 'audio' | 'video' | 'file';
  size: number;
  uploadedBy: string;
  uploadedAt: string;
}

export interface AppNotification {
  id: string;
  leadId?: string;
  leadName?: string;
  phone?: string;
  text: string;
  previewText?: string;
  coordinatorName: string; // e.g. 'joyce', 'sarina', 'unassigned', 'admin'
  type: 'reactivation_reply' | 'incoming_whatsapp';
  isRead: boolean;
  createdAt: string;
}

export interface IncentiveSlab {
  id: string;
  label: string;        // e.g., "2 Lac Slab", "3 Lac Slab"
  minAmount: number;    // Milestone threshold in INR (e.g., 200000, 300000)
  percent: number;      // Incentive percentage when reached (e.g., 1, 3)
}

export interface CoordinatorTargetConfig {
  username: string;
  monthlyTargetAmount: number;
  slabs?: IncentiveSlab[];
  extraLacPercentAfterSix?: number;
}

export interface RevenueTargetSettings {
  defaultMonthlyTargetAmount: number; // Default 300000 (3 Lac INR)
  slabs: IncentiveSlab[];             // Ordered milestone slabs
  payoutMode: 'percent_of_achieved' | 'percent_of_milestone';
  coordinatorConfigs?: Record<string, CoordinatorTargetConfig>;
  excludedCoordinators?: string[];
  eligibleEnrollmentFromDate?: string; // YYYY-MM-DD cutoff (default '2026-12-01')
  eligibleCandidateExceptions?: string[]; // Candidate enroll numbers / IDs explicitly included
  disableLegacyPerCandidateCredits: boolean; // Stops Won/OV/IA per-candidate credits from 2026-12-04 onward while keeping existing wallet balances intact
  updatedAt: string;
}

export interface OpsPaymentEntry {
  id: string;
  candidateId: string;
  enrollNo: string;
  candidateName: string;
  phone: string;
  designationCountry: string;
  jobRole: string;
  enrollmentDate: string;
  totalSellingFee: number;
  coordinatorRaw: string;
  coordinatorUsername: string; // normalized CRM username or '' if unassigned
  fhe?: string;
  stageName: string;
  amount: number;
  paidDate: string;      // YYYY-MM-DD (actual paid date)
  monthKey: string;      // YYYY-MM derived from paidDate (or targetMonth for pending)
  targetMonth: string;   // Scheduled month YYYY-MM
  paymentMode?: string;
  receivedAccount?: string;
  receiptNumber?: string;
  status: 'Paid' | 'Pending';
}

export interface CoordinatorRevenueProgress {
  username: string;
  displayName: string;
  role: string;
  monthlyTargetAmount: number;
  slabs: IncentiveSlab[];
  extraLacPercentAfterSix?: number;
  achievedAmount: number;
  pendingToTargetAmount: number;
  scheduledPendingAmount: number;
  progressPercent: number;
  activeSlab: IncentiveSlab | null;
  nextSlab: (IncentiveSlab & { amountRemaining: number }) | null;
  earnedIncentiveAmount: number;
  isSettledForMonth: boolean;
  settledAmount: number;
  settledAt?: string | null;
  paidEntries: OpsPaymentEntry[];
  pendingPipelineEntries: OpsPaymentEntry[];
}

export interface RevenueTargetSummary {
  monthKey: string;
  monthLabel: string;
  availableMonths: string[];
  lastOpsSyncedAt: string;
  opsSyncStatus: 'live' | 'cached' | 'offline_fallback';
  opsCandidateCount: number;
  settings: RevenueTargetSettings;
  coordinators: CoordinatorRevenueProgress[];
  unassignedPaidEntries: OpsPaymentEntry[];
  unassignedPendingEntries: OpsPaymentEntry[];
  totals: {
    achievedAmount: number;
    targetAmount: number;
    pendingToTargetAmount: number;
    earnedIncentiveAmount: number;
    scheduledPendingAmount: number;
  };
}

export interface MonthlyTargetSettings {
  targetWonCount: number;
  tier1Rate: number; // Rate per candidate if target met or exceeded (default 300)
  tier2Rate: number; // Rate per candidate if below target (default 150)
  targetCoordinators: string[]; // ['bishwo', 'priya']
  updatedAt: string;
}

export interface MonthlyTargetProgress {
  monthKey: string; // e.g. "2026-11"
  monthLabel: string; // e.g. "November 2026"
  targetWonCount: number;
  tier1Rate: number;
  tier2Rate: number;
  targetCoordinators: string[];
  coordinatorsInfo: Array<{
    username: string;
    displayName: string;
    role: string;
  }>;
  wonCount: number;
  progressPercent: number;
  isTargetAchieved: boolean;
  applicableRate: number;
  projectedPayoutPerCoord: number;
  totalProjectedPayout: number;
  isSettledForMonth: boolean;
  settledAt?: string | null;
  wonLeads: Array<{
    id: string;
    name: string;
    phone: string;
    wonDate: string;
    assignedTo: string;
    country?: string;
    project?: string;
  }>;
}





