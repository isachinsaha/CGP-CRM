import fs from 'fs';
import path from 'path';
import * as XLSX from 'xlsx';
import { DEFAULT_WHATSAPP_TEMPLATES } from './whatsapp.ts';
import { initializeApp } from 'firebase/app';
import { 
  getFirestore,
  initializeFirestore, 
  collection, 
  getDocs, 
  getDoc,
  getDocFromServer,
  setDoc,
  deleteDoc,
  doc, 
  query, 
  where,
  orderBy, 
  limit, 
  writeBatch,
  setLogLevel
} from 'firebase/firestore';
import type { Lead, Message, LeadStage, StatSummary, Coordinator, Job, ImportantUpdate, Wallet, WalletTransaction, IncentiveRule, WhatsAppTemplate, WhatsAppAutoReplySettings, MediaItem, AppNotification, MonthlyTargetSettings, MonthlyTargetProgress, LeadAuditEntry, CloudBackupSnapshotMeta, IncentiveSlab, RevenueTargetSettings, RevenueTargetSummary, CoordinatorRevenueProgress, OpsPaymentEntry } from '../types.ts';
import { getEffectiveIntake } from '../utils.ts';
import { getOpsPaymentEntries, isGamcaPaymentStage, startOpsPaymentsRealtimeListener } from './opsSync.ts';

// Configure Firebase SDK to only log errors, suppressing gRPC connection warnings
setLogLevel('error');

const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
const DATA_FILE = path.join(DATA_DIR, 'leads.json');
const DATA_FILE_SYNCED = path.join(DATA_DIR, 'leads_last_synced.json');
const COORDINATORS_FILE = path.join(DATA_DIR, 'coordinators.json');
const DELETED_COORDS_FILE = path.join(DATA_DIR, 'deleted_coordinators.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const DELETED_JOBS_FILE = path.join(DATA_DIR, 'deleted_jobs.json');
const UPDATES_FILE = path.join(DATA_DIR, 'updates.json');
const METADATA_FILE = path.join(DATA_DIR, 'metadata.json');
const WALLETS_FILE = path.join(DATA_DIR, 'wallets.json');
const INCENTIVE_RULES_FILE = path.join(DATA_DIR, 'incentive_rules.json');
const MONTHLY_TARGET_FILE = path.join(DATA_DIR, 'monthly_target_settings.json');
const REVENUE_TARGET_FILE = path.join(DATA_DIR, 'revenue_incentive_settings.json');
const TEMPLATES_FILE = path.join(DATA_DIR, 'whatsapp_templates.json');
const AUTOREPLY_FILE = path.join(DATA_DIR, 'whatsapp_autoreply.json');
const MEDIA_FILE = path.join(DATA_DIR, 'media_library.json');
const DELETED_MEDIA_FILE = path.join(DATA_DIR, 'deleted_media.json');
const NOTIFICATIONS_FILE = path.join(DATA_DIR, 'notifications.json');
const LEAD_AUDIT_FILE = path.join(DATA_DIR, 'lead_audit_logs.jsonl');
const PENDING_AUDIT_FILE = path.join(DATA_DIR, 'pending_audit_logs.jsonl');
const LEAD_ARCHIVES_DIR = path.join(DATA_DIR, 'lead_archives');
if (!fs.existsSync(LEAD_ARCHIVES_DIR)) {
  try {
    fs.mkdirSync(LEAD_ARCHIVES_DIR, { recursive: true });
  } catch {}
}

// --- SAFE ATOMIC JSON READ / WRITE / RECOVERY HELPERS ---

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
if (!fs.existsSync(BACKUP_DIR)) {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  } catch {}
}

export const WALLET_BACKUPS_DIR = path.join(BACKUP_DIR, 'wallets');
if (!fs.existsSync(WALLET_BACKUPS_DIR)) {
  try {
    fs.mkdirSync(WALLET_BACKUPS_DIR, { recursive: true });
  } catch {}
}
export const WALLET_LEDGER_FILE = path.join(DATA_DIR, 'wallet_ledger_audit.jsonl');
export const WALLET_TOMBSTONES_FILE = path.join(DATA_DIR, 'wallet_tombstones.json');

export let databaseVersion = Date.now();
let deltaBaseVersion = databaseVersion;
let leadChangeLog: Array<{ version: number; id: string }> = [];

export function getDatabaseVersion(): number {
  return databaseVersion;
}

export function incrementDatabaseVersion(changedLeadId?: string): void {
  databaseVersion = Math.max(databaseVersion + 1, Date.now());
  if (changedLeadId) {
    leadChangeLog.push({ version: databaseVersion, id: changedLeadId });
    if (leadChangeLog.length > 300) {
      const overflow = leadChangeLog.length - 300;
      const trimmed = leadChangeLog.splice(0, overflow);
      const lastTrimmedVer = trimmed[trimmed.length - 1]?.version;
      if (lastTrimmedVer && lastTrimmedVer > deltaBaseVersion) {
        deltaBaseVersion = lastTrimmedVer;
      }
    }
  } else {
    leadChangeLog = [];
    deltaBaseVersion = databaseVersion;
  }
}

export function getLeadChangesSince(sinceVersion: number): {
  version: number;
  fullSyncRequired: boolean;
  changedIds: string[];
} {
  if (!sinceVersion || isNaN(sinceVersion) || sinceVersion < deltaBaseVersion) {
    return { version: databaseVersion, fullSyncRequired: true, changedIds: [] };
  }
  if (sinceVersion >= databaseVersion) {
    return { version: databaseVersion, fullSyncRequired: false, changedIds: [] };
  }
  const changedSet = new Set<string>();
  for (const entry of leadChangeLog) {
    if (entry.version > sinceVersion) {
      changedSet.add(entry.id);
    }
  }
  return {
    version: databaseVersion,
    fullSyncRequired: false,
    changedIds: Array.from(changedSet)
  };
}

let leadsDiskTimer: NodeJS.Timeout | null = null;
let isLeadsDiskWriting = false;
let queuedLeadsData: Lead[] | null = null;
let lastLeadsBackupWriteTime = 0;
let lastLeadsSnapshotWriteTime = 0;

export function scheduleLeadsDiskPersistence(leads: Lead[]): void {
  queuedLeadsData = leads.slice();
  if (leadsDiskTimer) return;
  leadsDiskTimer = setTimeout(() => {
    leadsDiskTimer = null;
    flushLeadsDiskPersistence();
  }, 400);
}

export function flushLeadsDiskPersistence(): void {
  if (!queuedLeadsData || isLeadsDiskWriting) return;
  const dataToWrite = queuedLeadsData;
  queuedLeadsData = null;
  isLeadsDiskWriting = true;

  const tempPath = `${DATA_FILE}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 6)}`;
  const serialized = JSON.stringify(dataToWrite);

  fs.writeFile(tempPath, serialized, 'utf-8', (err) => {
    if (err) {
      console.error('[AsyncLeadsDisk] Write error:', err);
      isLeadsDiskWriting = false;
      if (queuedLeadsData) flushLeadsDiskPersistence();
      return;
    }
    fs.rename(tempPath, DATA_FILE, (renameErr) => {
      if (renameErr) {
        console.error('[AsyncLeadsDisk] Rename error:', renameErr);
      } else {
        const now = Date.now();
        if (now - lastLeadsBackupWriteTime > 120000) {
          lastLeadsBackupWriteTime = now;
          fs.writeFile(`${DATA_FILE}.bak`, serialized, 'utf-8', () => {});
        }
        if (dataToWrite.length > 50 && now - lastLeadsSnapshotWriteTime > 1800000) {
          lastLeadsSnapshotWriteTime = now;
          const snapshotPath = path.join(BACKUP_DIR, 'leads_snapshot.json');
          fs.writeFile(snapshotPath, serialized, 'utf-8', () => {});
        }
      }
      isLeadsDiskWriting = false;
      if (queuedLeadsData) {
        flushLeadsDiskPersistence();
      }
    });
  });
}

// In-memory baseline cache + async debounced disk persistence for DATA_FILE_SYNCED (leads_last_synced.json)
let syncedLeadsCache: Lead[] | null = null;
let syncedLeadsIndexMap: Map<string, number> | null = null;
let syncedDiskTimer: NodeJS.Timeout | null = null;
let isSyncedDiskWriting = false;
let queuedSyncedData: Lead[] | null = null;
let lastSyncedBackupWriteTime = 0;

function rebuildSyncedIndexMap(list: Lead[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const l = list[i];
    if (l && l.id) map.set(l.id, i);
  }
  return map;
}

function getSyncedLeadsCached(): Lead[] {
  if (!syncedLeadsCache) {
    syncedLeadsCache = safeReadJsonSync<Lead[]>(DATA_FILE_SYNCED, []);
    syncedLeadsIndexMap = rebuildSyncedIndexMap(syncedLeadsCache);
  }
  return syncedLeadsCache;
}

function scheduleSyncedLeadsDiskPersistence(): void {
  if (!syncedLeadsCache) return;
  queuedSyncedData = syncedLeadsCache.slice();
  if (syncedDiskTimer) return;
  syncedDiskTimer = setTimeout(() => {
    syncedDiskTimer = null;
    flushSyncedLeadsDiskPersistence();
  }, 800);
}

function flushSyncedLeadsDiskPersistence(): void {
  if (!queuedSyncedData || isSyncedDiskWriting) return;
  const dataToWrite = queuedSyncedData;
  queuedSyncedData = null;
  isSyncedDiskWriting = true;

  const tempPath = `${DATA_FILE_SYNCED}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 6)}`;
  const serialized = JSON.stringify(dataToWrite);

  fs.writeFile(tempPath, serialized, 'utf-8', (err) => {
    if (err) {
      console.error('[AsyncSyncedDisk] Write error:', err);
      isSyncedDiskWriting = false;
      if (queuedSyncedData) flushSyncedLeadsDiskPersistence();
      return;
    }
    fs.rename(tempPath, DATA_FILE_SYNCED, (renameErr) => {
      if (renameErr) {
        console.error('[AsyncSyncedDisk] Rename error:', renameErr);
      } else if (Date.now() - lastSyncedBackupWriteTime > 120000) {
        lastSyncedBackupWriteTime = Date.now();
        fs.writeFile(`${DATA_FILE_SYNCED}.bak`, serialized, 'utf-8', () => {});
      }
      isSyncedDiskWriting = false;
      if (queuedSyncedData) {
        flushSyncedLeadsDiskPersistence();
      }
    });
  });
}

function setSyncedLeadsSnapshot(leads: Lead[]): void {
  syncedLeadsCache = leads.slice();
  syncedLeadsIndexMap = rebuildSyncedIndexMap(syncedLeadsCache);
  scheduleSyncedLeadsDiskPersistence();
}

function upsertSyncedLeadsSnapshot(updatedLeads: Lead[]): void {
  if (!updatedLeads || updatedLeads.length === 0) return;
  const list = getSyncedLeadsCached();
  if (!syncedLeadsIndexMap) {
    syncedLeadsIndexMap = rebuildSyncedIndexMap(list);
  }
  for (const lead of updatedLeads) {
    if (!lead || !lead.id) continue;
    const idx = syncedLeadsIndexMap.get(lead.id);
    if (idx !== undefined) {
      list[idx] = lead;
    } else {
      list.push(lead);
      syncedLeadsIndexMap.set(lead.id, list.length - 1);
    }
  }
  scheduleSyncedLeadsDiskPersistence();
}

/**
 * Atomically writes JSON to disk via temp file replacement to prevent corrupted/truncated files on crashes or interrupts.
 */
export function safeWriteJsonSync(filePath: string, data: any): void {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const isLargeArray = Array.isArray(data) && data.length > 50;
    const serialized = isLargeArray ? JSON.stringify(data) : JSON.stringify(data, null, 2);
    const tempPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 7)}`;
    fs.writeFileSync(tempPath, serialized, 'utf-8');
    fs.renameSync(tempPath, filePath);

    // Write primary backup file
    try {
      const backupPath = `${filePath}.bak`;
      fs.writeFileSync(backupPath, serialized, 'utf-8');
    } catch {
      // Ignore backup error
    }

    // If data is a non-empty array with substantial records, preserve a periodic snapshot
    if (isLargeArray && filePath.includes('leads')) {
      try {
        const baseName = path.basename(filePath, '.json');
        const snapshotPath = path.join(BACKUP_DIR, `${baseName}_snapshot.json`);
        // Only write snapshot if it doesn't exist or is older than 30 mins
        if (!fs.existsSync(snapshotPath) || (Date.now() - fs.statSync(snapshotPath).mtimeMs > 1800000)) {
          fs.writeFileSync(snapshotPath, serialized, 'utf-8');
        }
      } catch {
        // Ignore snapshot error
      }
    }
  } catch (err) {
    console.error(`[SafeJSON] Atomic write failed for ${filePath}, attempting direct write:`, err);
    try {
      fs.writeFileSync(filePath, JSON.stringify(data), 'utf-8');
    } catch (directErr) {
      console.error(`[SafeJSON] Fatal: Direct write failed for ${filePath}:`, directErr);
    }
  }
}

/**
 * Recovers truncated JSON arrays by finding the last closed object and closing the array.
 */
function attemptTruncatedJsonArrayRepair<T>(corruptedStr: string): T | null {
  const trimmed = corruptedStr.trim();
  if (!trimmed.startsWith('[')) return null;
  let lastCloseBracket = trimmed.lastIndexOf('}');
  while (lastCloseBracket > 0) {
    const candidate = trimmed.substring(0, lastCloseBracket + 1) + '\n]';
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed) && parsed.length > 0) {
        console.log(`[SafeJSON] Successfully salvaged ${parsed.length} records from truncated JSON array!`);
        return parsed as T;
      }
    } catch {
      lastCloseBracket = trimmed.lastIndexOf('}', lastCloseBracket - 1);
    }
  }
  return null;
}

/**
 * Safely reads JSON from disk, automatically falling back to snapshots/backups or repairing truncated JSON files.
 */
export function safeReadJsonSync<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw || raw.trim().length === 0) {
      return fallback;
    }
    return JSON.parse(raw) as T;
  } catch (err: any) {
    console.warn(`[SafeJSON] Corrupted or incomplete JSON detected in ${filePath} (${err?.message || err}). Initiating automatic recovery...`);
    
    // 1. Try reading the snapshot file first if available
    try {
      const baseName = path.basename(filePath, '.json');
      const snapshotPath = path.join(BACKUP_DIR, `${baseName}_snapshot.json`);
      if (fs.existsSync(snapshotPath)) {
        const snapRaw = fs.readFileSync(snapshotPath, 'utf-8');
        if (snapRaw && snapRaw.trim().length > 0) {
          const parsedSnap = JSON.parse(snapRaw) as T;
          if (Array.isArray(parsedSnap) && parsedSnap.length > 0) {
            console.log(`[SafeJSON] Successfully recovered ${parsedSnap.length} records from snapshot for ${filePath}`);
            safeWriteJsonSync(filePath, parsedSnap);
            return parsedSnap;
          }
        }
      }
    } catch {}

    // 2. Try reading the .bak backup file
    const backupPath = `${filePath}.bak`;
    if (fs.existsSync(backupPath)) {
      try {
        const backupRaw = fs.readFileSync(backupPath, 'utf-8');
        if (backupRaw && backupRaw.trim().length > 0) {
          const parsedBackup = JSON.parse(backupRaw) as T;
          console.log(`[SafeJSON] Successfully recovered valid data from backup for ${filePath}`);
          safeWriteJsonSync(filePath, parsedBackup);
          return parsedBackup;
        }
      } catch (backupErr) {
        console.warn(`[SafeJSON] Backup file was also corrupted for ${backupPath}`);
      }
    }

    // 3. Try salvaging truncated JSON array
    try {
      const rawCorrupted = fs.readFileSync(filePath, 'utf-8');
      const salvaged = attemptTruncatedJsonArrayRepair<T>(rawCorrupted);
      if (salvaged) {
        safeWriteJsonSync(filePath, salvaged);
        return salvaged;
      }
    } catch (salvageErr) {
      console.warn(`[SafeJSON] Salvage attempt failed for ${filePath}:`, salvageErr);
    }

    // 4. Fallback to default state and repair the corrupted file
    console.warn(`[SafeJSON] Re-initializing ${filePath} with clean default state.`);
    safeWriteJsonSync(filePath, fallback);
    return fallback;
  }
}

// Mutex to prevent overlapping database read/write and Firestore sync operations
class DatabaseMutex {
  private queue: Promise<any> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }
}

export const dbMutex = new DatabaseMutex();

// Per-lead async lock so concurrent edits to DIFFERENT leads run in parallel without blocking each other
const perLeadLockQueues = new Map<string, Promise<any>>();
async function runWithLeadLock<T>(leadId: string, fn: () => Promise<T>): Promise<T> {
  const prev = perLeadLockQueues.get(leadId) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.finally(() => {
    if (perLeadLockQueues.get(leadId) === cleanup) {
      perLeadLockQueues.delete(leadId);
    }
  });
  perLeadLockQueues.set(leadId, cleanup);
  return next;
}

// Initialize client-side Firebase Firestore with standard Web SDK
// This bypasses GCP Service Account IAM permissions propagation issues on shared databases!
let db: any = null;
let firebaseApp: any = null;
let currentDbId: string = '(default)';
let dbVerified = false;
let dbVerifying = false;

// Helper to enforce timeouts on async Firestore promises so they never hang the server
function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number = 30000): Promise<T> {
  const actualTimeout = timeoutMs; // Allow short timeouts for rapid health-checks and responsive fallbacks
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Firestore operation timed out after ${actualTimeout}ms`));
    }, actualTimeout);
    promise
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

// Circuit breaker state for Firestore + persistent dirty-lead retry queue
let cloudSyncEnabled = true;
let cloudErrorCount = 0;
let lastCloudErrorTime = 0;
let cloudBreakerCooldownMs = 30 * 1000; // default 30 seconds
let quotaLimitExceeded = false;
const DIRTY_LEADS_FILE = path.join(DATA_DIR, 'dirty_leads.json');
const PURGED_LEADS_FILE = path.join(DATA_DIR, 'purged_leads.json');
const dirtyLeadIds = new Set<string>(safeReadJsonSync<string[]>(DIRTY_LEADS_FILE, []));
const purgedLeadIds = new Set<string>(safeReadJsonSync<string[]>(PURGED_LEADS_FILE, []));
let isFlushingDirtyLeads = false;
let dirtyLeadsDiskTimer: NodeJS.Timeout | null = null;
let dirtyLeadsFlushNeeded = false;
let purgedLeadsDiskTimer: NodeJS.Timeout | null = null;
let purgedLeadsFlushNeeded = false;
let lastCloudPurgeSyncTime = 0;
let lastKnownCloudPurgeAt = '';
const CLOUD_PURGE_SYNC_COOLDOWN_MS = 15000;

export function isLeadPurged(id: string): boolean {
  return Boolean(id && purgedLeadIds.has(id));
}

function persistDirtyLeadIds() {
  dirtyLeadsFlushNeeded = true;
  if (dirtyLeadsDiskTimer) return;
  dirtyLeadsDiskTimer = setTimeout(() => {
    dirtyLeadsDiskTimer = null;
    if (!dirtyLeadsFlushNeeded) return;
    dirtyLeadsFlushNeeded = false;
    const payload = JSON.stringify(Array.from(dirtyLeadIds));
    const tmp = `${DIRTY_LEADS_FILE}.tmp.${Date.now()}`;
    fs.writeFile(tmp, payload, 'utf-8', (err) => {
      if (!err) {
        fs.rename(tmp, DIRTY_LEADS_FILE, () => {});
      }
    });
  }, 150);
}

function persistPurgedLeadIds() {
  purgedLeadsFlushNeeded = true;
  if (purgedLeadsDiskTimer) return;
  purgedLeadsDiskTimer = setTimeout(() => {
    purgedLeadsDiskTimer = null;
    if (!purgedLeadsFlushNeeded) return;
    purgedLeadsFlushNeeded = false;
    const payload = JSON.stringify(Array.from(purgedLeadIds));
    const tmp = `${PURGED_LEADS_FILE}.tmp.${Date.now()}`;
    fs.writeFile(tmp, payload, 'utf-8', (err) => {
      if (!err) {
        fs.rename(tmp, PURGED_LEADS_FILE, () => {});
      }
    });
  }, 150);
}

function applyPurgedLeadIdsLocally(ids: string[]): number {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  let addedPurge = false;
  let clearedDirty = false;
  for (const rawId of ids) {
    const clean = String(rawId || '').trim();
    if (!clean) continue;
    if (!purgedLeadIds.has(clean)) {
      purgedLeadIds.add(clean);
      addedPurge = true;
    }
    if (dirtyLeadIds.delete(clean)) {
      clearedDirty = true;
    }
  }
  if (addedPurge) persistPurgedLeadIds();
  if (clearedDirty) persistDirtyLeadIds();

  let removedFromCache = 0;
  if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
    const removedIds: string[] = [];
    const nextLeads = dbCache.leads.data.filter(l => {
      if (l && l.id && purgedLeadIds.has(l.id)) {
        removedIds.push(l.id);
        return false;
      }
      return true;
    });
    if (removedIds.length > 0) {
      removedFromCache = removedIds.length;
      dbCache.leads = { data: nextLeads, timestamp: Date.now() };
      if (removedIds.length <= 25) {
        removedIds.forEach(rid => incrementDatabaseVersion(rid));
      } else {
        incrementDatabaseVersion();
      }
      scheduleLeadsDiskPersistence(nextLeads);
    }
  }

  const synced = getSyncedLeadsCached();
  if (synced.some(l => l && l.id && purgedLeadIds.has(l.id))) {
    syncedLeadsCache = synced.filter(l => l && l.id && !purgedLeadIds.has(l.id));
    syncedLeadsIndexMap = rebuildSyncedIndexMap(syncedLeadsCache);
    scheduleSyncedLeadsDiskPersistence();
  }

  return removedFromCache;
}

async function syncPurgedLeadsFromCloud(force = false): Promise<void> {
  if (!db) return;
  if (!force && !checkCloudStatus()) return;
  if (!force && Date.now() - lastCloudPurgeSyncTime < CLOUD_PURGE_SYNC_COOLDOWN_MS) return;

  try {
    const snap = await runWithTimeout(getDoc(doc(db, 'metadata', 'purged_leads')), 8000);
    lastCloudPurgeSyncTime = Date.now();
    if (!snap.exists()) {
      // Seed cloud purged registry if local instance already has purged tombstones
      if (purgedLeadIds.size > 0) {
        const nowIso = new Date().toISOString();
        await runWithTimeout(
          setDoc(doc(db, 'metadata', 'purged_leads'), { ids: Array.from(purgedLeadIds), updatedAt: nowIso }, { merge: true }),
          8000
        ).catch(() => {});
      }
      return;
    }

    const data = snap.data() as { ids?: string[]; updatedAt?: string } | undefined;
    const cloudIds = Array.isArray(data?.ids) ? data!.ids.filter(Boolean).map(String) : [];
    const cloudSet = new Set(cloudIds);
    if (data?.updatedAt) {
      lastKnownCloudPurgeAt = String(data.updatedAt);
    }

    const removed = applyPurgedLeadIdsLocally(cloudIds);
    if (removed > 0) {
      console.log(`[PurgedTombstones] Synced ${cloudIds.length} cloud tombstones and removed ${removed} deleted lead(s) from local cache.`);
    }

    // Push any local-only purged IDs up to cloud so all containers converge
    const localMissingInCloud = Array.from(purgedLeadIds).filter(id => !cloudSet.has(id));
    if (localMissingInCloud.length > 0) {
      const mergedIds = Array.from(new Set([...cloudIds, ...localMissingInCloud]));
      const nowIso = new Date().toISOString();
      await runWithTimeout(
        setDoc(doc(db, 'metadata', 'purged_leads'), { ids: mergedIds, updatedAt: nowIso }, { merge: true }),
        8000
      ).catch(() => {});
      lastKnownCloudPurgeAt = nowIso;
    }
  } catch (err: any) {
    console.warn('[PurgedTombstones] Cloud tombstone check deferred:', err?.message || err);
  }
}

async function persistPurgedLeadToCloud(newlyPurgedId: string): Promise<void> {
  if (!db) return;
  try {
    let cloudIds: string[] = [];
    try {
      const snap = await runWithTimeout(getDoc(doc(db, 'metadata', 'purged_leads')), 8000);
      if (snap.exists()) {
        const data = snap.data() as { ids?: string[] } | undefined;
        if (Array.isArray(data?.ids)) {
          cloudIds = data!.ids.filter(Boolean).map(String);
        }
      }
    } catch {}

    applyPurgedLeadIdsLocally(cloudIds);
    purgedLeadIds.add(newlyPurgedId);
    persistPurgedLeadIds();

    const mergedIds = Array.from(new Set([...cloudIds, ...Array.from(purgedLeadIds)]));
    const nowIso = new Date().toISOString();
    await runWithTimeout(
      setDoc(doc(db, 'metadata', 'purged_leads'), { ids: mergedIds, updatedAt: nowIso }, { merge: true }),
      10000
    );
    lastKnownCloudPurgeAt = nowIso;
    lastCloudPurgeSyncTime = Date.now();
    await runWithTimeout(
      setDoc(doc(db, 'metadata', 'sync'), { purgedLeadsAt: nowIso, leads: nowIso, lastUpdatedAt: nowIso }, { merge: true }),
      8000
    ).catch(() => {});
  } catch (err: any) {
    console.warn(`[PurgedTombstones] Failed persisting purged ID ${newlyPurgedId} to metadata/purged_leads:`, err?.message || err);
  }
}

export function flushPendingLeadsDiskSync(): void {
  try {
    if (leadsDiskTimer) {
      clearTimeout(leadsDiskTimer);
      leadsDiskTimer = null;
    }
    if (queuedLeadsData) {
      const toWrite = queuedLeadsData;
      queuedLeadsData = null;
      safeWriteJsonSync(DATA_FILE, toWrite);
    }
    if (syncedDiskTimer) {
      clearTimeout(syncedDiskTimer);
      syncedDiskTimer = null;
    }
    if (queuedSyncedData) {
      const toWrite = queuedSyncedData;
      queuedSyncedData = null;
      safeWriteJsonSync(DATA_FILE_SYNCED, toWrite);
    }
    if (dirtyLeadsDiskTimer) {
      clearTimeout(dirtyLeadsDiskTimer);
      dirtyLeadsDiskTimer = null;
    }
    if (dirtyLeadsFlushNeeded) {
      dirtyLeadsFlushNeeded = false;
      safeWriteJsonSync(DIRTY_LEADS_FILE, Array.from(dirtyLeadIds));
    }
    if (purgedLeadsDiskTimer) {
      clearTimeout(purgedLeadsDiskTimer);
      purgedLeadsDiskTimer = null;
    }
    if (purgedLeadsFlushNeeded) {
      purgedLeadsFlushNeeded = false;
      safeWriteJsonSync(PURGED_LEADS_FILE, Array.from(purgedLeadIds));
    }
  } catch {}
}

export function markLeadDirty(id: string) {
  if (!id || purgedLeadIds.has(id)) return;
  if (!dirtyLeadIds.has(id)) {
    dirtyLeadIds.add(id);
    persistDirtyLeadIds();
  }
}

export function clearLeadDirty(id: string) {
  if (!id) return;
  if (dirtyLeadIds.delete(id)) {
    persistDirtyLeadIds();
  }
}

export function markLeadsDirtyBulk(ids: string[]) {
  let changed = false;
  for (const id of ids) {
    if (id && !purgedLeadIds.has(id) && !dirtyLeadIds.has(id)) {
      dirtyLeadIds.add(id);
      changed = true;
    }
  }
  if (changed) persistDirtyLeadIds();
}

export function clearLeadsDirtyBulk(ids: string[]) {
  let changed = false;
  for (const id of ids) {
    if (id && dirtyLeadIds.delete(id)) {
      changed = true;
    }
  }
  if (changed) persistDirtyLeadIds();
}

async function verifyDatabaseAccess(): Promise<boolean> {
  if (dbVerified) return true;
  if (!db) return false;
  if (dbVerifying) return false;
  dbVerifying = true;
  
  try {
    console.log(`[Firestore Client] Verifying connectivity to database: "${currentDbId}"...`);
    const testRef = doc(db, 'metadata', 'sync');
    await runWithTimeout(getDoc(testRef), 15000);
    dbVerified = true;
    cloudSyncEnabled = true;
    cloudErrorCount = 0;
    console.log(`[Firestore Client] Database "${currentDbId}" verified and active.`);
    return true;
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota') || errMsg.includes('quota') || errMsg.includes('limit exceeded')) {
      handleCloudError('Database Verification', err);
      dbVerified = false;
      return false;
    }
    // For non-quota errors (e.g. doc not found yet), database is reachable
    dbVerified = true;
    cloudSyncEnabled = true;
    return true;
  } finally {
    dbVerifying = false;
  }
}

function checkCloudStatus(): boolean {
  if (!db) return false;
  
  if (!cloudSyncEnabled) {
    const now = Date.now();
    if (now - lastCloudErrorTime > cloudBreakerCooldownMs) {
      cloudSyncEnabled = true;
      cloudErrorCount = 0;
      quotaLimitExceeded = false;
      dbVerified = false;
    } else {
      return false;
    }
  }

  return cloudSyncEnabled;
}

function handleCloudError(context: string | any, err?: any) {
  let contextStr = 'Cloud operation';
  let errorObj = err;
  if (typeof context === 'string') {
    contextStr = context;
  } else {
    errorObj = context;
  }

  const errMsg = errorObj?.message || String(errorObj);
  const isQuota = errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota') || errMsg.includes('quota') || errMsg.includes('limit exceeded');
  const isTimeout = errMsg.includes('timed out') || errMsg.includes('timeout');
  const isOffline = errMsg.toLowerCase().includes('offline') || 
                    errMsg.toLowerCase().includes('unavailable') || 
                    errMsg.toLowerCase().includes('unreachable') || 
                    errMsg.toLowerCase().includes('connection') || 
                    errMsg.toLowerCase().includes('network') || 
                    errorObj?.code === 'unavailable';
  
  // Set dbVerified to false because the connection has failed or is unhealthy
  dbVerified = false;

  if (isQuota) {
    if (!quotaLimitExceeded) {
      console.warn(`[Firestore Client] Quota limit hit (${contextStr}). Queuing offline writes in dirty_leads.json for automatic retry in 5 minutes.`);
    }
    quotaLimitExceeded = true;
    cloudSyncEnabled = false;
    lastCloudErrorTime = Date.now();
    cloudBreakerCooldownMs = 5 * 60 * 1000; // 5 minutes cooldown (not 1 hour) so writes recover quickly
  } else if (isOffline) {
    console.warn(`[Firestore Client] Network/Offline error detected during ${contextStr} (${errMsg}). Pausing cloud sync for 20s and queuing dirty writes.`);
    cloudSyncEnabled = false;
    lastCloudErrorTime = Date.now();
    cloudBreakerCooldownMs = 20 * 1000;
  } else if (isTimeout) {
    cloudErrorCount++;
    if (cloudErrorCount >= 2) {
      console.warn(`[Firestore Client] Circuit breaker tripped due to timeouts (${contextStr}). Pausing cloud sync for 20s.`);
      cloudSyncEnabled = false;
      lastCloudErrorTime = Date.now();
      cloudBreakerCooldownMs = 20 * 1000;
    }
  } else {
    console.warn(`[Firestore Client] Cloud error during ${contextStr}: ${errMsg}`);
    cloudErrorCount++;
    if (cloudErrorCount >= 3) {
      console.warn(`[Firestore Client] Circuit breaker tripped due to persistent cloud errors (${contextStr}). Pausing cloud sync for 30s.`);
      cloudSyncEnabled = false;
      lastCloudErrorTime = Date.now();
      cloudBreakerCooldownMs = 30 * 1000;
    }
  }
}

export function getCloudSyncStatus() {
  return {
    cloudSyncEnabled,
    cloudErrorCount,
    lastCloudErrorTime,
    quotaLimitExceeded,
    dirtyLeadsPending: dirtyLeadIds.size,
    cooldownRemainingMs: cloudSyncEnabled ? 0 : Math.max(0, cloudBreakerCooldownMs - (Date.now() - lastCloudErrorTime)),
    currentDbId,
    dbInitialized: !!db
  };
}

function initFirestore() {
  try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const firebaseConfig = {
        apiKey: config.apiKey,
        authDomain: config.authDomain,
        projectId: config.projectId,
        storageBucket: config.storageBucket,
        messagingSenderId: config.messagingSenderId,
        appId: config.appId
      };
      const app = initializeApp(firebaseConfig);
      firebaseApp = app;
      currentDbId = config.firestoreDatabaseId || '(default)';
      db = getFirestore(app, currentDbId);
      console.log(`[Firestore Client] Initialized Firestore client for project "${config.projectId}" (Database ID: "${currentDbId}")`);
    } else {
      console.warn('[Firestore Client] firebase-applet-config.json not found. Operating in local JSON file mode.');
    }
  } catch (err) {
    console.error('[Firestore Client] Initialization failed:', err);
    db = null;
  }
}

// Structured Firestore Error & Connection Validation (Zero-Data-Loss Diagnostics)
export const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
} as const;
export type OperationType = typeof OperationType[keyof typeof OperationType];

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, pathStr: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: null,
      email: null,
      emailVerified: null,
      isAnonymous: null,
      tenantId: null,
      providerInfo: []
    },
    operationType,
    path: pathStr
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function logFirestoreDiagnostic(error: unknown, operationType: OperationType, pathStr: string | null): string {
  const errMsg = error instanceof Error ? error.message : String(error);
  try {
    handleFirestoreError(error, operationType, pathStr);
  } catch {
    // handleFirestoreError already emitted structured JSON diagnostic log
  }
  return errMsg;
}

async function commitCloudWriteWithRetry<T>(
  operation: () => Promise<T>,
  operationType: OperationType,
  pathStr: string,
  contextLabel: string,
  options?: { allowDeferredSync?: boolean; timeoutMs?: number }
): Promise<T | null> {
  if (!db) return null;
  const maxAttempts = options?.allowDeferredSync ? 1 : 2;
  const timeoutMs = options?.timeoutMs || 12000;
  let lastErr: any = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await runWithTimeout(operation(), timeoutMs);
      cloudSyncEnabled = true;
      cloudErrorCount = 0;
      quotaLimitExceeded = false;
      return result;
    } catch (err: any) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 450));
      }
    }
  }

  const rawMsg = logFirestoreDiagnostic(lastErr, operationType, pathStr);
  handleCloudError(contextLabel, lastErr);
  if (!options?.allowDeferredSync) {
    throw new Error(`Cloud save failed (${rawMsg || 'connection busy'}). Changes could not be confirmed in Cloud Firestore — please retry.`);
  }
  return null;
}

async function testConnection(): Promise<void> {
  if (!db) return;
  try {
    await runWithTimeout(getDocFromServer(doc(db, 'test', 'connection')), 8000);
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes('offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

// Perform initial initialization
initFirestore();
testConnection().catch(() => {});
setTimeout(() => {
  verifyDatabaseAccess().then(verified => {
    if (verified) {
      triggerBackgroundCloudSync().catch(() => {});
    }
  }).catch(() => {});
}, 1000);

// In-Memory Cache for Firestore to dramatically reduce Firestore read operations (and avoid hitting Quota Limits)
interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

const CACHE_TTL_MS = 20000; // 20s Cache TTL for near-instant synchronization between live and dev environments

const dbCache = {
  leads: null as CacheEntry<Lead[]> | null,
  coordinators: null as CacheEntry<Coordinator[]> | null,
  jobs: null as CacheEntry<Job[]> | null,
  updates: null as CacheEntry<ImportantUpdate[]> | null,
  metadata: null as CacheEntry<CgpMetadata> | null,
  wallets: null as CacheEntry<Wallet[]> | null,
  incentive_rules: null as CacheEntry<IncentiveRule[]> | null,
  templates: null as CacheEntry<WhatsAppTemplate[]> | null,
  auto_reply: null as CacheEntry<WhatsAppAutoReplySettings> | null,
  media: null as CacheEntry<MediaItem[]> | null,
  notifications: null as CacheEntry<AppNotification[]> | null,
  monthly_target: null as CacheEntry<MonthlyTargetSettings> | null,
  revenue_target: null as CacheEntry<RevenueTargetSettings> | null,
};

// Immediate cache warmup from local storage so zero API requests ever stall
try {
  const initialLeads = safeReadJsonSync<Lead[]>(DATA_FILE, []);
  if (initialLeads.length > 0) {
    dbCache.leads = { data: initialLeads, timestamp: Date.now() };
    console.log(`[Cache Warmup] Preloaded ${initialLeads.length} leads into in-memory cache.`);
  }
  const initialCoords = safeReadJsonSync<Coordinator[]>(COORDINATORS_FILE, []);
  if (initialCoords.length > 0) {
    dbCache.coordinators = { data: initialCoords, timestamp: Date.now() };
  }
  const initialTemplates = safeReadJsonSync<WhatsAppTemplate[]>(TEMPLATES_FILE, []);
  if (initialTemplates.length > 0) {
    dbCache.templates = { data: initialTemplates, timestamp: Date.now() };
  }
  const initialUpdates = safeReadJsonSync<ImportantUpdate[]>(UPDATES_FILE, []);
  if (initialUpdates.length > 0) {
    dbCache.updates = { data: initialUpdates, timestamp: Date.now() };
  }
  // Do not mark local jobs cache as fresh on boot so first read always merges with Firestore
  const initialJobs = safeReadJsonSync<Job[]>(JOBS_FILE, []);
  if (initialJobs.length > 0) {
    dbCache.jobs = { data: initialJobs, timestamp: 0 };
  }
  const initialMetadata = safeReadJsonSync<CgpMetadata>(METADATA_FILE, {} as any);
  if (initialMetadata && Object.keys(initialMetadata).length > 0) {
    dbCache.metadata = { data: initialMetadata, timestamp: Date.now() };
  }
  const initialWallets = safeReadJsonSync<Wallet[]>(WALLETS_FILE, []);
  if (initialWallets.length > 0) {
    dbCache.wallets = { data: initialWallets, timestamp: Date.now() };
  }
  const initialRules = safeReadJsonSync<IncentiveRule[]>(INCENTIVE_RULES_FILE, []);
  if (initialRules.length > 0) {
    dbCache.incentive_rules = { data: initialRules, timestamp: Date.now() };
  }
  const initialRevenueTarget = safeReadJsonSync<RevenueTargetSettings | null>(REVENUE_TARGET_FILE, null);
  if (initialRevenueTarget && Array.isArray(initialRevenueTarget.slabs)) {
    dbCache.revenue_target = { data: initialRevenueTarget, timestamp: Date.now() };
  }
} catch (e) {}

let lastFullLeadsSyncTime = 0;
let lastReadLeadsTimestamp = '';
let lastMetadataReadTime = 0;
let lastMetadataValue = '';
const METADATA_READ_COOLDOWN_MS = 15000; // 15 seconds cooldown for reading metadata/sync from Cloud

// Helper to update metadata sync timestamp
async function markDatabaseUpdated(key: string): Promise<string> {
  if (!checkCloudStatus()) return '';
  try {
    const timestamp = new Date().toISOString();
    if (key === 'leads') {
      lastMetadataValue = timestamp;
      lastMetadataReadTime = Date.now();
    }
    const docRef = doc(db, 'metadata', 'sync');
    await runWithTimeout(setDoc(docRef, { [key]: timestamp, lastUpdatedAt: timestamp }, { merge: true }), 15000);
    console.log(`[Firestore Client] Marked database updated for "${key}" at ${timestamp}`);
    return timestamp;
  } catch (err) {
    console.error('[Firestore Client] Failed to mark database updated:', err);
    return '';
  }
}

// Helper to recursively strip or replace undefined values with empty/null for Firestore compatibility
function cleanForFirestore(obj: any): any {
  if (obj === null || obj === undefined) return null;
  if (Array.isArray(obj)) {
    return obj.map(cleanForFirestore);
  }
  if (typeof obj === 'object') {
    const cleaned: any = {};
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (val !== undefined) {
        cleaned[key] = cleanForFirestore(val);
      }
    }
    return cleaned;
  }
  return obj;
}

// Enforce firestore.rules schema bounds on lead docs so valid saves are never rejected by rules
function sanitizeLeadForFirestore(lead: Lead): any {
  const safeLead: any = {
    ...lead,
    name: String(lead.name || 'Unnamed Candidate').slice(0, 200),
    phone: String(lead.phone || '').slice(0, 50)
  };
  return cleanForFirestore(safeLead);
}

// ==========================================
// 750 KB LEAD DOC SIZE GUARD & CLOUD ARCHIVE ENGINE
// Prevents active high-chat leads from hitting Firestore's 1 MB limit while NEVER trimming remarks!
// ==========================================

const LEAD_DOC_SIZE_BUDGET_BYTES = 750 * 1024; // ~750 KB safety margin under 1 MB limit

function getLocalArchivePath(leadId: string): string {
  const safeId = String(leadId).replace(/[^a-zA-Z0-9_\-]/g, '_');
  return path.join(LEAD_ARCHIVES_DIR, `${safeId}.json`);
}

async function persistLeadArchiveChunk(leadId: string, chunk: { id: string; leadId: string; kind: string; createdAt: string; count: number; items: any[] }): Promise<void> {
  // Always persist locally first
  try {
    const localPath = getLocalArchivePath(leadId);
    const existing = safeReadJsonSync<any[]>(localPath, []);
    existing.push(chunk);
    safeWriteJsonSync(localPath, existing);
  } catch (e) {
    console.warn(`[LeadArchive] Local archive write warning for ${leadId}:`, e);
  }

  // Persist to Firestore subcollection leads/{leadId}/archives/{chunkId}
  if (db) {
    try {
      await runWithTimeout(
        setDoc(doc(db, 'leads', leadId, 'archives', chunk.id), cleanForFirestore(chunk)),
        12000
      );
    } catch (err: any) {
      logFirestoreDiagnostic(err, OperationType.CREATE, `leads/${leadId}/archives/${chunk.id}`);
      throw new Error(`Cloud save failed while archiving history for ${leadId}: ${err?.message || err}`);
    }
  }
}

async function enforceLeadDocSizeBudget(lead: Lead): Promise<Lead> {
  const candidate = { ...lead };
  const byteSize = () => Buffer.byteLength(JSON.stringify(sanitizeLeadForFirestore(candidate)), 'utf8');

  if (byteSize() <= LEAD_DOC_SIZE_BUDGET_BYTES) {
    return candidate;
  }

  console.warn(`[SizeGuard] Lead ${candidate.id} (${candidate.name}) reached ${Math.round(byteSize() / 1024)} KB (>750 KB budget). Archiving oldest excess chat/system history without touching remarks...`);

  const archivedMessages: any[] = [];
  const archivedTimeline: any[] = [];

  // 1. Archive excess older messages first (keep at least newest 40 messages active)
  if (Array.isArray(candidate.messages) && candidate.messages.length > 40) {
    const keepTarget = candidate.messages.length > 150 ? 120 : Math.max(40, Math.floor(candidate.messages.length / 2));
    const cutCount = candidate.messages.length - keepTarget;
    if (cutCount > 0) {
      archivedMessages.push(...candidate.messages.slice(0, cutCount));
      candidate.messages = candidate.messages.slice(cutCount);
    }
    // If still over budget, trim down to newest 40 messages max
    while (byteSize() > LEAD_DOC_SIZE_BUDGET_BYTES && candidate.messages.length > 40) {
      const sliceN = Math.min(25, candidate.messages.length - 40);
      archivedMessages.push(...candidate.messages.slice(0, sliceN));
      candidate.messages = candidate.messages.slice(sliceN);
    }
  }

  // 2. If still over budget, archive excess OLDER non-remark/non-stage timeline items (NEVER remove remark, creation, status, or assignment events!)
  if (byteSize() > LEAD_DOC_SIZE_BUDGET_BYTES && Array.isArray(candidate.timeline) && candidate.timeline.length > 80) {
    const preservedTypes = new Set(['remark', 'creation', 'status', 'assignment']);
    const importantEvents = candidate.timeline.filter(ev => ev && preservedTypes.has(ev.type));
    const chatSysEvents = candidate.timeline.filter(ev => !ev || !preservedTypes.has(ev.type));
    if (chatSysEvents.length > 40) {
      const cutN = chatSysEvents.length - 40;
      archivedTimeline.push(...chatSysEvents.slice(0, cutN));
      const keptChatSys = chatSysEvents.slice(cutN);
      candidate.timeline = [...importantEvents, ...keptChatSys].sort(
        (a, b) => new Date(a?.timestamp || 0).getTime() - new Date(b?.timestamp || 0).getTime()
      );
    }
  }

  const archivedCount = archivedMessages.length + archivedTimeline.length;
  if (archivedCount > 0) {
    const nowIso = new Date().toISOString();
    const chunkId = `arch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await persistLeadArchiveChunk(candidate.id, {
      id: chunkId,
      leadId: candidate.id,
      kind: archivedMessages.length > 0 && archivedTimeline.length > 0 ? 'messages_and_timeline' : (archivedMessages.length > 0 ? 'messages' : 'timeline'),
      createdAt: nowIso,
      count: archivedCount,
      items: [
        ...archivedMessages.map(m => ({ archiveCategory: 'message', ...m })),
        ...archivedTimeline.map(t => ({ archiveCategory: 'timeline', ...t }))
      ]
    });
    candidate.hasArchivedHistory = true;
    candidate.archivedChunksCount = (candidate.archivedChunksCount || 0) + 1;
    console.log(`[SizeGuard] Archived ${archivedCount} legacy items for ${candidate.id} into ${chunkId}. New active size: ${Math.round(byteSize() / 1024)} KB.`);
  }

  return candidate;
}

export async function getLeadArchives(leadId: string): Promise<any[]> {
  const chunkMap = new Map<string, any>();

  // Local archive chunks
  const localChunks = safeReadJsonSync<any[]>(getLocalArchivePath(leadId), []);
  localChunks.forEach(c => {
    if (c && c.id) chunkMap.set(c.id, c);
  });

  // Cloud archive chunks
  if (db) {
    try {
      const snap = await runWithTimeout(getDocs(collection(db, 'leads', leadId, 'archives')), 10000);
      snap.forEach(d => {
        const data = d.data();
        if (data) {
          chunkMap.set(d.id, { ...data, id: d.id });
        }
      });
    } catch (err: any) {
      logFirestoreDiagnostic(err, OperationType.LIST, `leads/${leadId}/archives`);
    }
  }

  return Array.from(chunkMap.values()).sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );
}

// ==========================================
// IMMUTABLE CLOUD AUDIT LEDGER (lead_audit_logs)
// Records every remark, note, stage, coordinator, or deletion transition permanently!
// ==========================================

const AUDITED_LEAD_FIELDS: Array<keyof Lead> = [
  'remarks1',
  'remarks2',
  'remarks3',
  'adminRemarks',
  'notes',
  'stage',
  'assignedTo',
  'isDeleted'
];

function appendJsonlEntries(filePath: string, entries: any[]) {
  if (!entries || entries.length === 0) return;
  try {
    const lines = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.appendFileSync(filePath, lines, 'utf-8');
  } catch (e) {
    console.warn(`[LeadAudit] Failed appending to ${filePath}:`, e);
  }
}

function readJsonlEntries<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const out: T[] = [];
    raw.split('\n').forEach(line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        out.push(JSON.parse(trimmed) as T);
      } catch {}
    });
    return out;
  } catch {
    return [];
  }
}

function sanitizeAuditEntryForFirestore(entry: LeadAuditEntry): LeadAuditEntry {
  return {
    id: String(entry.id).replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 120),
    leadId: String(entry.leadId).slice(0, 128),
    phone: String(entry.phone || '').slice(0, 50),
    candidateName: String(entry.candidateName || 'Unnamed').slice(0, 200),
    field: String(entry.field).slice(0, 64),
    previousValue: String(entry.previousValue ?? '').slice(0, 8000),
    newValue: String(entry.newValue ?? '').slice(0, 8000),
    actor: String(entry.actor || 'System').slice(0, 120),
    sourceView: String(entry.sourceView || 'crm').slice(0, 80),
    timestamp: String(entry.timestamp || new Date().toISOString()).slice(0, 64)
  };
}

let isFlushingAuditLogs = false;

export async function flushPendingAuditLogs(): Promise<number> {
  if (!db || isFlushingAuditLogs || !fs.existsSync(PENDING_AUDIT_FILE)) return 0;
  isFlushingAuditLogs = true;
  let flushed = 0;
  try {
    const pending = readJsonlEntries<LeadAuditEntry>(PENDING_AUDIT_FILE);
    if (pending.length === 0) return 0;
    const remaining: LeadAuditEntry[] = [];
    for (let i = 0; i < pending.length; i += 50) {
      const chunk = pending.slice(i, i + 50);
      try {
        const batch = writeBatch(db);
        chunk.forEach(entry => {
          const safe = sanitizeAuditEntryForFirestore(entry);
          batch.set(doc(db, 'lead_audit_logs', safe.id), cleanForFirestore(safe));
        });
        await runWithTimeout(batch.commit(), 10000);
        flushed += chunk.length;
      } catch {
        remaining.push(...chunk);
      }
    }
    if (remaining.length === 0) {
      fs.writeFileSync(PENDING_AUDIT_FILE, '', 'utf-8');
    } else {
      fs.writeFileSync(PENDING_AUDIT_FILE, remaining.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf-8');
    }
  } finally {
    isFlushingAuditLogs = false;
  }
  return flushed;
}

function buildLeadAuditEntries(
  prevLead: Lead | null,
  nextLead: Lead,
  actor = 'System',
  sourceView = 'crm'
): LeadAuditEntry[] {
  const nowIso = new Date().toISOString();
  const entries: LeadAuditEntry[] = [];

  for (let i = 0; i < AUDITED_LEAD_FIELDS.length; i++) {
    const field = AUDITED_LEAD_FIELDS[i];
    const prevRaw = prevLead ? (prevLead as any)[field] : undefined;
    const nextRaw = (nextLead as any)[field];
    const prevVal = prevRaw === undefined || prevRaw === null ? '' : String(prevRaw);
    const nextVal = nextRaw === undefined || nextRaw === null ? '' : String(nextRaw);

    if (prevLead === null) {
      if (nextVal !== '' && (field !== 'isDeleted' || nextVal === 'true')) {
        entries.push(sanitizeAuditEntryForFirestore({
          id: `audit_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
          leadId: nextLead.id,
          phone: nextLead.phone || '',
          candidateName: nextLead.name || 'Unnamed',
          field: String(field),
          previousValue: '',
          newValue: nextVal,
          actor,
          sourceView,
          timestamp: nowIso
        }));
      }
    } else if (prevVal !== nextVal) {
      entries.push(sanitizeAuditEntryForFirestore({
        id: `audit_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
        leadId: nextLead.id,
        phone: nextLead.phone || '',
        candidateName: nextLead.name || 'Unnamed',
        field: String(field),
        previousValue: prevVal,
        newValue: nextVal,
        actor,
        sourceView,
        timestamp: nowIso
      }));
    }
  }
  return entries;
}

function commitAuditEntriesInBackground(entries: LeadAuditEntry[]): void {
  if (!entries || entries.length === 0) return;

  // 1. Always write synchronously to fast append-only local immutable audit ledger (<1ms)
  appendJsonlEntries(LEAD_AUDIT_FILE, entries);

  // 2. Push to Firestore asynchronously in background so interactive requests return immediately
  if (!db) {
    appendJsonlEntries(PENDING_AUDIT_FILE, entries);
    return;
  }

  const CHUNK_SIZE = 200;
  for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
    const chunk = entries.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach(entry => {
      batch.set(doc(db, 'lead_audit_logs', entry.id), cleanForFirestore(entry));
    });
    runWithTimeout(batch.commit(), 8000).catch((err: any) => {
      logFirestoreDiagnostic(err, OperationType.CREATE, 'lead_audit_logs');
      appendJsonlEntries(PENDING_AUDIT_FILE, chunk);
    });
  }
}

async function writeLeadAuditEntries(
  prevLead: Lead | null,
  nextLead: Lead,
  actor = 'System',
  sourceView = 'crm'
): Promise<void> {
  const entries = buildLeadAuditEntries(prevLead, nextLead, actor, sourceView);
  commitAuditEntriesInBackground(entries);
}

export async function getLeadAuditLogs(leadId: string): Promise<LeadAuditEntry[]> {
  const byId = new Map<string, LeadAuditEntry>();

  readJsonlEntries<LeadAuditEntry>(LEAD_AUDIT_FILE).forEach(entry => {
    if (entry && entry.leadId === leadId && entry.id) {
      byId.set(entry.id, entry);
    }
  });
  readJsonlEntries<LeadAuditEntry>(PENDING_AUDIT_FILE).forEach(entry => {
    if (entry && entry.leadId === leadId && entry.id) {
      byId.set(entry.id, entry);
    }
  });

  if (db) {
    try {
      const q = query(collection(db, 'lead_audit_logs'), where('leadId', '==', leadId));
      const snap = await runWithTimeout(getDocs(q), 10000);
      snap.forEach(d => {
        const data = d.data() as LeadAuditEntry;
        if (data) {
          byId.set(d.id, { ...data, id: d.id });
        }
      });
    } catch (err: any) {
      logFirestoreDiagnostic(err, OperationType.LIST, 'lead_audit_logs');
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime()
  );
}

let coordinatorsInitialized = false;
let coordinatorsWriteSeq = 0;

interface CoordinatorTombstones {
  seeded?: boolean;
  deletedIds: string[];
  updatedAt?: string;
}

function readLocalCoordinatorTombstones(): CoordinatorTombstones {
  const raw = safeReadJsonSync<CoordinatorTombstones>(DELETED_COORDS_FILE, { deletedIds: [] });
  return {
    seeded: Boolean(raw?.seeded),
    deletedIds: Array.isArray(raw?.deletedIds) ? raw.deletedIds.map(String) : [],
    updatedAt: raw?.updatedAt
  };
}

function writeLocalCoordinatorTombstones(tombstones: CoordinatorTombstones): void {
  safeWriteJsonSync(DELETED_COORDS_FILE, {
    seeded: Boolean(tombstones.seeded),
    deletedIds: Array.from(new Set((tombstones.deletedIds || []).map(String))),
    updatedAt: tombstones.updatedAt || new Date().toISOString()
  });
}

async function getCoordinatorTombstones(): Promise<CoordinatorTombstones> {
  const local = readLocalCoordinatorTombstones();
  if (checkCloudStatus()) {
    try {
      const snap = await runWithTimeout(getDoc(doc(db, 'metadata', 'coordinators_status')), 8000);
      if (snap.exists()) {
        const data = snap.data() as any;
        const merged: CoordinatorTombstones = {
          seeded: Boolean(data?.seeded) || local.seeded,
          deletedIds: Array.from(new Set([
            ...(Array.isArray(data?.deletedIds) ? data.deletedIds.map(String) : []),
            ...local.deletedIds
          ])),
          updatedAt: data?.updatedAt || local.updatedAt
        };
        writeLocalCoordinatorTombstones(merged);
        return merged;
      }
    } catch {}
  }
  return local;
}

async function saveCoordinatorTombstones(tombstones: CoordinatorTombstones): Promise<void> {
  const clean: CoordinatorTombstones = {
    seeded: Boolean(tombstones.seeded),
    deletedIds: Array.from(new Set((tombstones.deletedIds || []).map(String))),
    updatedAt: new Date().toISOString()
  };
  writeLocalCoordinatorTombstones(clean);
  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'metadata', 'coordinators_status'), cleanForFirestore(clean), { merge: true }),
      OperationType.WRITE,
      'metadata/coordinators_status',
      'saveCoordinatorTombstones'
    );
  }
}

// Helper to ensure coordinators database exists with default active accounts (never seeds retired coordinators)
export async function initializeCoordinatorsDatabase() {
  if (coordinatorsInitialized) return;
  coordinatorsInitialized = true;

  const SEED_TIMESTAMP = '2026-01-01T00:00:00.000Z';
  const defaultCoordinators: Coordinator[] = [
    {
      id: 'coord_admin',
      username: 'admin',
      displayName: 'Master Admin',
      password: 'admin123',
      role: 'admin',
      createdAt: SEED_TIMESTAMP
    },
    ...['Joyce', 'Sarina', 'Shreya', 'Edenla', 'Priya'].map((name) => ({
      id: `coord_${name.toLowerCase()}`,
      username: name.toLowerCase(),
      displayName: name,
      password: `${name.toLowerCase()}123`,
      role: 'agent' as const,
      createdAt: SEED_TIMESTAMP
    }))
  ];

  const hadLocalCoordsFile = fs.existsSync(COORDINATORS_FILE);

  if (checkCloudStatus()) {
    try {
      const [statusSnap, existingSnap] = await Promise.all([
        runWithTimeout(getDoc(doc(db, 'metadata', 'coordinators_status')), 15000),
        runWithTimeout(getDocs(query(collection(db, 'coordinators'), limit(1))), 15000)
      ]);
      if (statusSnap.exists() || !existingSnap.empty) {
        if (!statusSnap.exists()) {
          await runWithTimeout(
            setDoc(doc(db, 'metadata', 'coordinators_status'), {
              seeded: true,
              deletedIds: [],
              updatedAt: new Date().toISOString()
            }, { merge: true }),
            10000
          ).catch(() => {});
        }
        return;
      }

      // Neither cloud docs nor local file exist: first-time seed only
      if (!hadLocalCoordsFile) {
        safeWriteJsonSync(COORDINATORS_FILE, defaultCoordinators);
      }
      console.log('[Firestore Client] Seeding default coordinators to cloud...');
      const batch = writeBatch(db);
      defaultCoordinators.forEach(c => {
        const docRef = doc(db, 'coordinators', c.id);
        batch.set(docRef, cleanForFirestore(c));
      });
      batch.set(doc(db, 'metadata', 'coordinators_status'), {
        seeded: true,
        deletedIds: [],
        updatedAt: new Date().toISOString()
      });
      await runWithTimeout(batch.commit(), 15000);
      console.log('[Firestore Client] Seeded coordinators successfully.');
      return;
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Cloud check/seed for coordinators deferred to local file:', err?.message || err);
    }
  }

  if (!hadLocalCoordsFile) {
    safeWriteJsonSync(COORDINATORS_FILE, defaultCoordinators);
  }
}

let isRefreshingCoordinatorsInBackground = false;

// Get all active coordinators (respects soft-delete flags and persistent tombstones)
export async function getCoordinators(forceCloudRefresh = false): Promise<Coordinator[]> {
  await initializeCoordinatorsDatabase();

  const localTombstones = readLocalCoordinatorTombstones();
  const localDeletedSet = new Set(localTombstones.deletedIds);

  if (!forceCloudRefresh && dbCache.coordinators && (Date.now() - dbCache.coordinators.timestamp < CACHE_TTL_MS)) {
    return dbCache.coordinators.data.filter(c => c && !c.isDeleted && !localDeletedSet.has(c.id));
  }

  if (!forceCloudRefresh && dbCache.coordinators && dbCache.coordinators.data.length > 0 && checkCloudStatus() && !isRefreshingCoordinatorsInBackground) {
    const startSeq = coordinatorsWriteSeq;
    isRefreshingCoordinatorsInBackground = true;
    Promise.all([
      runWithTimeout(getDocs(collection(db, 'coordinators')), 10000),
      getCoordinatorTombstones()
    ])
      .then(([snapshot, tombstones]) => {
        if (coordinatorsWriteSeq !== startSeq) return; // Discard stale read if a write occurred mid-flight
        const deletedSet = new Set(tombstones.deletedIds);
        const coords: Coordinator[] = [];
        snapshot.forEach(docSnap => {
          const c = { ...(docSnap.data() as Coordinator), id: docSnap.id };
          if (c && !c.isDeleted && !deletedSet.has(c.id)) coords.push(c);
        });
        dbCache.coordinators = { data: coords, timestamp: Date.now() };
        safeWriteJsonSync(COORDINATORS_FILE, coords);
      })
      .catch(() => {})
      .finally(() => { isRefreshingCoordinatorsInBackground = false; });
    return dbCache.coordinators.data.filter(c => c && !c.isDeleted && !localDeletedSet.has(c.id));
  }

  if (checkCloudStatus()) {
    try {
      const startSeq = coordinatorsWriteSeq;
      const [snapshot, tombstones] = await Promise.all([
        runWithTimeout(getDocs(collection(db, 'coordinators')), 10000),
        getCoordinatorTombstones()
      ]);
      const deletedSet = new Set(tombstones.deletedIds);
      const coords: Coordinator[] = [];
      snapshot.forEach(docSnap => {
        const c = { ...(docSnap.data() as Coordinator), id: docSnap.id };
        if (c && !c.isDeleted && !deletedSet.has(c.id)) {
          coords.push(c);
        }
      });

      if (coordinatorsWriteSeq === startSeq) {
        dbCache.coordinators = { data: coords, timestamp: Date.now() };
        safeWriteJsonSync(COORDINATORS_FILE, coords);
      }

      return coords;
    } catch (err: any) {
      console.error('[Firestore Client] Failed to fetch coordinators from cloud, falling back to local files:', err);
      handleCloudError(err);
    }
  }
  const coords = safeReadJsonSync<Coordinator[]>(COORDINATORS_FILE, []).filter(
    c => c && !c.isDeleted && !localDeletedSet.has(c.id)
  );
  dbCache.coordinators = { data: coords, timestamp: Date.now() };
  return coords;
}

// Atomic single-coordinator create/update (never overwrites or resurrects deleted coordinators)
export async function upsertSingleCoordinator(coord: Coordinator, options?: { isNew?: boolean }): Promise<Coordinator> {
  await initializeCoordinatorsDatabase();
  coordinatorsWriteSeq++;

  const tombstones = await getCoordinatorTombstones();
  if (options?.isNew && tombstones.deletedIds.includes(coord.id)) {
    tombstones.deletedIds = tombstones.deletedIds.filter(dId => dId !== coord.id);
    tombstones.seeded = true;
    await saveCoordinatorTombstones(tombstones);
  }

  const cleanCoord: Coordinator = {
    ...coord,
    isDeleted: false,
    deletedAt: null
  };

  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'coordinators', cleanCoord.id), cleanForFirestore(cleanCoord)),
      OperationType.WRITE,
      `coordinators/${cleanCoord.id}`,
      `upsertSingleCoordinator(${cleanCoord.id})`
    );
  }

  const currentList = (dbCache.coordinators?.data || safeReadJsonSync<Coordinator[]>(COORDINATORS_FILE, []))
    .filter(c => c && !c.isDeleted);
  const idx = currentList.findIndex(c => c.id === cleanCoord.id);
  const nextList = [...currentList];
  if (idx >= 0) {
    nextList[idx] = cleanCoord;
  } else {
    nextList.push(cleanCoord);
  }
  dbCache.coordinators = { data: nextList, timestamp: Date.now() };
  safeWriteJsonSync(COORDINATORS_FILE, nextList);

  return cleanCoord;
}

// Atomic soft-delete with persistent tombstone so deleted coordinators never reappear
export async function softDeleteCoordinator(id: string): Promise<Coordinator | null> {
  await initializeCoordinatorsDatabase();
  coordinatorsWriteSeq++;

  const currentList = await getCoordinators(true);
  const target = currentList.find(c => c.id === id);
  if (!target) return null;

  const nowIso = new Date().toISOString();
  const deletedDoc: Coordinator = {
    ...target,
    isDeleted: true,
    deletedAt: nowIso
  };

  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'coordinators', id), cleanForFirestore(deletedDoc)),
      OperationType.WRITE,
      `coordinators/${id}`,
      `softDeleteCoordinator(${id})`
    );
  }

  const tombstones = await getCoordinatorTombstones();
  tombstones.seeded = true;
  if (!tombstones.deletedIds.includes(id)) {
    tombstones.deletedIds.push(id);
  }
  await saveCoordinatorTombstones(tombstones);

  const filtered = currentList.filter(c => c.id !== id);
  dbCache.coordinators = { data: filtered, timestamp: Date.now() };
  safeWriteJsonSync(COORDINATORS_FILE, filtered);

  return target;
}

// Save all coordinators (strict retryable cloud confirmation, with soft-delete marker & persistent tombstones)
export async function saveCoordinators(coordinators: Coordinator[]): Promise<void> {
  await initializeCoordinatorsDatabase();
  coordinatorsWriteSeq++;

  const previousCoords = dbCache.coordinators?.data || safeReadJsonSync<Coordinator[]>(COORDINATORS_FILE, []);
  const activeCoords = coordinators.filter(c => c && !c.isDeleted).map(c => ({ ...c, isDeleted: false, deletedAt: null }));
  const activeIds = new Set(activeCoords.map(c => c.id));
  const removedCoords = previousCoords.filter(c => c && c.id && !activeIds.has(c.id));

  const tombstones = await getCoordinatorTombstones();
  const nextDeletedIds = new Set(tombstones.deletedIds);
  activeIds.forEach(id => nextDeletedIds.delete(id));
  removedCoords.forEach(c => nextDeletedIds.add(c.id));

  // Write to local JSON file first for immediate crash safety
  dbCache.coordinators = { data: activeCoords, timestamp: Date.now() };
  safeWriteJsonSync(COORDINATORS_FILE, activeCoords);

  if (db) {
    const nowIso = new Date().toISOString();
    await commitCloudWriteWithRetry(
      async () => {
        const batch = writeBatch(db);
        activeCoords.forEach(c => {
          const docRef = doc(db, 'coordinators', c.id);
          batch.set(docRef, cleanForFirestore(c));
        });
        removedCoords.forEach(c => {
          const docRef = doc(db, 'coordinators', c.id);
          batch.set(docRef, cleanForFirestore({ ...c, isDeleted: true, deletedAt: nowIso }));
        });
        await batch.commit();
      },
      OperationType.WRITE,
      'coordinators',
      'saveCoordinators'
    );
  }

  await saveCoordinatorTombstones({
    seeded: true,
    deletedIds: Array.from(nextDeletedIds)
  });
}

let isDatabaseInitialized = false;

// Helper to ensure data directory and file exist with Career Growth Placement (CGP) data
async function initializeDatabase() {
  if (isDatabaseInitialized) return;
  isDatabaseInitialized = true;
  const now = new Date();
  const initialLeads: Lead[] = [
    {
      id: 'cgp_lead_1',
      serialNo: '5652',
      entryDate: '22/Jun/2026',
      assignDate: '23/Jun/2026',
      name: 'DEWAS BHUJEL',
      gender: 'MALE',
      phone: '8967389503',
      age: '24',
      origin: 'DARJEELING',
      country: 'QATAR',
      position: 'WITHSTAND',
      experience: 'FRESHER',
      adminRemarks: 'Chat in History',
      assignedTo: 'Joyce',
      importance: 5,
      remarks1: 'NO INCOMING CALL - Left voice note on WhatsApp',
      remarks2: 'Called back - candidate interested in waiter/withstand role. Waiting for passport scan.',
      remarks3: '',
      stage: 'new',
      budget: 1500,
      budgetRaw: '₹1,20,000 package',
      summary: 'Enquired for hotel/waiter positions in Qatar. Candidate is a fresher from Darjeeling, fluent in Hindi and basic English.',
      requirements: ['Qatar Waiter', 'English Speaker', 'Passport Available'],
      fitScore: 'high',
      nextAction: 'Collect CV & Passport scan for placement file',
      notes: 'Very high intent, ready to relocate immediately. Has relatives in Doha.',
      createdAt: new Date(now.getTime() - 2 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 2 * 3600000).toISOString(),
      messages: [
        {
          id: 'm1',
          sender: 'lead',
          text: 'Hello, I saw your ad for Qatar vacancies. I am from Darjeeling and want to apply for a Withstand/Waiter job. What is the process?',
          timestamp: new Date(now.getTime() - 2.5 * 3600000).toISOString()
        },
        {
          id: 'm2',
          sender: 'user',
          text: 'Hi Dewas! We currently have excellent openings in major Qatar hotels. Do you have any prior experience in hospitality?',
          timestamp: new Date(now.getTime() - 2 * 3600000).toISOString()
        }
      ]
    },
    {
      id: 'cgp_lead_2',
      serialNo: '5662',
      entryDate: '22/Jun/2026',
      assignDate: '22/Jun/2026',
      name: 'SHRUTI RAI',
      gender: 'FEMALE',
      phone: '6295070585',
      age: '28',
      origin: 'SILIGURI',
      country: 'QATAR',
      position: 'Nurse',
      experience: '3 years in Siliguri local clinic',
      adminRemarks: 'ORGANIC',
      assignedTo: 'Sarina',
      importance: 3,
      remarks1: 'ASKED TO SHARE CV FOR BAKERY CHEF / NURSE POSITION',
      remarks2: 'Shared resume, checking credentials with Qatar Medical Council guidelines',
      remarks3: '',
      stage: 'negotiating',
      budget: 1800,
      budgetRaw: '₹1,50,000 package',
      summary: 'Qualified nursing staff looking for overseas clinic openings. Intrigued by Qatar salary structures.',
      requirements: ['Nurse Degree', 'Clinician Experience', 'Ready to join'],
      fitScore: 'high',
      nextAction: 'Verify medical diploma certifications and schedule screening',
      notes: 'Spoke politely. Has good theoretical knowledge.',
      createdAt: new Date(now.getTime() - 10 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 4 * 3600000).toISOString(),
      messages: [
        {
          id: 'm3',
          sender: 'lead',
          text: 'Good afternoon, I am Shruti of Siliguri. I have finished General Nursing and GNM course. Is there any vacancy in Doha clinics?',
          timestamp: new Date(now.getTime() - 10 * 3600000).toISOString()
        }
      ]
    },
    {
      id: 'cgp_lead_3',
      serialNo: '5659',
      entryDate: '22/Jun/2026',
      assignDate: '22/Jun/2026',
      name: 'Chetna Rai',
      gender: 'FEMALE',
      phone: '8101044171',
      age: '26',
      origin: 'DARJEELING',
      country: 'QATAR',
      position: 'WITHSTAND',
      experience: 'FRESHER',
      adminRemarks: 'Chat in History',
      assignedTo: 'Joyce',
      importance: 4,
      remarks1: 'ENQUIRED FOR KUWAIT N.A / QATAR, SEND VACANCY DEMAND',
      remarks2: 'Sent PDF package of Qatar food service requirements.',
      remarks3: '',
      stage: 'negotiating',
      budget: 1400,
      budgetRaw: '₹1,10,000 package',
      summary: 'Interested in Kuwait or Qatar entry jobs. Prefers front desk or welcoming roles.',
      requirements: ['Front Desk', 'Doha Hostess', 'Kuwait Option'],
      fitScore: 'medium',
      nextAction: 'Confirm passport validity dates',
      notes: 'Speaks exceptionally clear English. Great front desk candidate.',
      createdAt: new Date(now.getTime() - 18 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 12 * 3600000).toISOString(),
      messages: []
    },
    {
      id: 'cgp_lead_4',
      serialNo: '5658',
      entryDate: '22/Jun/2026',
      assignDate: '22/Jun/2026',
      name: 'GOURAV',
      gender: 'MALE',
      phone: '6290314631',
      age: '26',
      origin: 'DARJEELING',
      country: 'QATAR',
      position: 'COMMI I',
      experience: '2 years hospitality',
      adminRemarks: 'Chat in history',
      assignedTo: 'Joyce',
      importance: 4,
      remarks1: 'NEED TO CALL TOMORROW (MARYADA)',
      remarks2: 'Spoke. Candidate requires local accommodation support.',
      remarks3: '',
      stage: 'negotiating',
      budget: 1600,
      budgetRaw: '₹1,30,000 package',
      summary: 'Professional cook from Darjeeling inquiring about Arabic/Continental kitchen placement.',
      requirements: ['Kitchen assistant', 'Commis chef', 'Doha Hotel'],
      fitScore: 'high',
      nextAction: 'Get active food safety certification copy',
      notes: 'Good culinary track records.',
      createdAt: new Date(now.getTime() - 24 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 17 * 3600000).toISOString(),
      messages: []
    },
    {
      id: 'cgp_lead_5',
      serialNo: '5682',
      entryDate: '23/Jun/2026',
      assignDate: '23/Jun/2026',
      name: 'Ishika thapa',
      gender: 'FEMALE',
      phone: '8617050629',
      age: '24',
      origin: 'SILIGURI',
      country: 'GERMANY',
      position: 'Nurse',
      experience: '2 years nursing resident in Bahrain',
      adminRemarks: 'ORGANIC',
      assignedTo: 'Shreya',
      importance: 4,
      remarks1: '2 year now she is Bahrain, no response // texted in whats app',
      remarks2: 'Replied to text - highly interested in Germany nursing visa program.',
      remarks3: '',
      stage: 'proposal',
      budget: 2500,
      budgetRaw: '₹2,10,000 visa service',
      summary: 'Enquired about European job visa pathways. Located currently in Bahrain. Registered Nurse certification holder.',
      requirements: ['Bahrain Experience', 'B2 German course', 'Visa Sponsor'],
      fitScore: 'high',
      nextAction: 'Send details about Germany nursing pathways',
      notes: 'Valuable experience, knows Arabic & Bengali as well.',
      createdAt: new Date(now.getTime() - 6 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 2 * 3600005).toISOString(),
      messages: []
    },
    {
      id: 'cgp_lead_6',
      serialNo: '5690',
      entryDate: '23/Jun/2026',
      assignDate: '23/Jun/2026',
      name: 'Deepankar chhetri',
      gender: 'MALE',
      phone: '7797078039',
      age: '29',
      origin: 'DARJEELING',
      country: 'JAPAN',
      position: 'SALES ASSISTANT',
      experience: 'Experience in sales in India and out country Kuwait and Qatar',
      adminRemarks: 'ORGANIC',
      assignedTo: 'Shreya',
      importance: 5,
      remarks1: 'BUSY LINE // TEXTED ON WHATSAPP',
      remarks2: 'Got a callback. He is excited about the Japan retail vacancy program.',
      remarks3: '',
      stage: 'negotiating',
      budget: 2200,
      budgetRaw: '₹1,80,000 placement',
      summary: 'Experienced international sales assistant looking for retail stores placement in Tokyo/Japan.',
      requirements: ['International Sales', 'English fluent', 'Gulf returnee'],
      fitScore: 'high',
      nextAction: 'Ask for video introduction clip in formal clothing',
      notes: 'Highly groomed profile, worked 3 years in Doha Mall.',
      createdAt: new Date(now.getTime() - 14 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 8 * 3600000).toISOString(),
      messages: []
    },
    {
      id: 'cgp_lead_7',
      serialNo: '5688',
      entryDate: '23/Jun/2026',
      assignDate: '23/Jun/2026',
      name: 'GOA CONTRACTOR',
      gender: 'MALE',
      phone: '7276908924',
      age: '33',
      origin: 'GOA',
      country: 'DUBAI',
      position: 'ORGANIC',
      experience: '3 years in Dubai construction sites',
      adminRemarks: 'ORGANIC',
      assignedTo: 'Joyce',
      importance: 4,
      remarks1: 'OKING FOR JOB VACANCY IN DUBAI OR RUSSIA (WORKING EXPERIENCE IN MIDDLE EAST)',
      remarks2: 'Checked passport stamp - eligible for immediate Gulf entry visa.',
      remarks3: '',
      stage: 'won',
      budget: 1500,
      budgetRaw: '₹1,20,000 package',
      summary: 'Experienced construction technician looking to return to Dubai or Russia. Direct Gulf returning candidate.',
      requirements: ['Construction spec', 'Gulf Returnee', 'Available immediately'],
      fitScore: 'high',
      nextAction: 'Complete placement deposit & send visa processing details',
      notes: 'Contract signed.',
      createdAt: new Date(now.getTime() - 36 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 5 * 3600000).toISOString(),
      messages: []
    },
    {
      id: 'cgp_lead_8',
      serialNo: '5686',
      entryDate: '23/Jun/2026',
      assignDate: '23/Jun/2026',
      name: 'Pasang sherpa',
      gender: 'MALE',
      phone: '9641195676',
      age: '22',
      origin: 'DARJEELING',
      country: 'JAPAN',
      position: 'FRESHER',
      experience: 'FRESHER',
      adminRemarks: 'Chat in History',
      assignedTo: 'Joyce',
      importance: 3,
      remarks1: 'no response // texted in whats app',
      remarks2: 'Did not answer calls. Will retry tomorrow.',
      remarks3: '',
      stage: 'lost',
      budget: 0,
      budgetRaw: 'Low intent / unresponsive',
      summary: 'Applied for Japan entry level vacancies but unresponsive to calls.',
      requirements: ['Fresher', 'Unresponsive'],
      fitScore: 'low',
      nextAction: 'Archive after 1 more follow-up attempt',
      notes: 'Candidate has low response rate.',
      createdAt: new Date(now.getTime() - 48 * 3600000).toISOString(),
      updatedAt: new Date(now.getTime() - 12 * 3600000).toISOString(),
      messages: []
    }
  ];

  // Pull cloud permanent-purge tombstones BEFORE reading or merging local leads so old images never resurrect deleted enquiries
  if (checkCloudStatus()) {
    await syncPurgedLeadsFromCloud(true);
  }

  let localLeads = safeReadJsonSync<Lead[]>(DATA_FILE, []).filter(l => l && l.id && !purgedLeadIds.has(l.id));
  if (checkCloudStatus()) {
    try {
      if (localLeads.length < 50) {
        console.log(`[Firestore Client] Local database has ${localLeads.length} leads. Pulling full dataset from Firestore...`);
        const q = query(collection(db, 'leads'), orderBy('createdAt', 'desc'));
        const snapshot = await runWithTimeout(getDocs(q), 25000);
        if (!snapshot.empty) {
          const cloudLeads: Lead[] = [];
          snapshot.forEach(docSnap => {
            const cloudLead = docSnap.data() as Lead;
            if (cloudLead && cloudLead.id && !purgedLeadIds.has(cloudLead.id)) {
              cloudLeads.push(cloudLead);
            }
          });
          console.log(`[Firestore Client] Initialized local cache with ${cloudLeads.length} leads from Firestore.`);
          localLeads = normalizeLeadsMediaUrls(cloudLeads);
          safeWriteJsonSync(DATA_FILE, localLeads);
          safeWriteJsonSync(DATA_FILE_SYNCED, localLeads);
          dbCache.leads = { data: localLeads, timestamp: Date.now() };
        }
      } else {
        // Fast delta pull of 300 most recently updated leads on startup so dev mode immediately reflects live mode changes
        console.log(`[Firestore Client] Syncing recent Firestore updates (${localLeads.length} local leads present)...`);
        const q = query(collection(db, 'leads'), orderBy('updatedAt', 'desc'), limit(300));
        const snapshot = await runWithTimeout(getDocs(q), 15000);
        if (!snapshot.empty) {
          const localMap = new Map<string, Lead>();
          const localIndexMap = new Map<string, number>();
          localLeads.forEach((l, i) => {
            if (l && l.id) {
              localMap.set(l.id, l);
              localIndexMap.set(l.id, i);
            }
          });
          let deltaUpdatedCount = 0;
          snapshot.forEach(docSnap => {
            const cloudLead = docSnap.data() as Lead;
            if (!cloudLead?.id || purgedLeadIds.has(cloudLead.id)) return;
            const existing = localMap.get(cloudLead.id);
            if (!existing) {
              localLeads.push(cloudLead);
              localMap.set(cloudLead.id, cloudLead);
              localIndexMap.set(cloudLead.id, localLeads.length - 1);
              deltaUpdatedCount++;
            } else {
              const cloudTime = new Date(cloudLead.updatedAt || cloudLead.createdAt || 0).getTime();
              const localTime = new Date(existing.updatedAt || existing.createdAt || 0).getTime();
              const merged = cloudTime >= localTime
                ? mergeLeadProfiles(existing, cloudLead)
                : mergeLeadProfiles(cloudLead, existing);
              merged.messages = mergeMessagesList(existing.messages || [], cloudLead.messages || []);
              merged.timeline = mergeTimelineList(existing.timeline || [], cloudLead.timeline || []);
              merged.tasks = mergeTasksList(existing.tasks || [], cloudLead.tasks || []);
              merged.coordinatorHistory = mergeCoordinatorHistory(existing.coordinatorHistory || [], cloudLead.coordinatorHistory || []);
              merged.stageHistory = mergeStageHistory(existing.stageHistory || [], cloudLead.stageHistory || []);
              merged.tags = mergeTagsList(existing.tags || [], cloudLead.tags || []);
              if (existing.autoReplySent || cloudLead.autoReplySent) merged.autoReplySent = true;
              if (existing.isDeleted || cloudLead.isDeleted) merged.isDeleted = true;
              if (existing.hasArchivedHistory || cloudLead.hasArchivedHistory) merged.hasArchivedHistory = true;
              const preserved = enforceStrictLeadPreservation(existing, merged, { source: 'initializeDatabase' });
              const localIdx = localIndexMap.get(cloudLead.id);
              if (cloudTime > localTime || preserved.messages.length !== (existing.messages?.length || 0) || preserved.timeline.length !== (existing.timeline?.length || 0)) {
                if (localIdx !== undefined) {
                  localLeads[localIdx] = preserved;
                }
                localMap.set(cloudLead.id, preserved);
                deltaUpdatedCount++;
              }
            }
          });
          if (deltaUpdatedCount > 0) {
            console.log(`[Firestore Client] Startup sync safely merged ${deltaUpdatedCount} updated leads from cloud.`);
            localLeads = normalizeLeadsMediaUrls(localLeads);
            dbCache.leads = { data: localLeads, timestamp: Date.now() };
            scheduleLeadsDiskPersistence(localLeads);
            setSyncedLeadsSnapshot(localLeads);
          }
        }
      }
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Initial Firestore sync deferred:', err?.message || err);
    }
  }

  // Fallback to default seed leads only if local file is missing and cloud has zero records
  if (!fs.existsSync(DATA_FILE) || localLeads.length === 0) {
    safeWriteJsonSync(DATA_FILE, initialLeads);
  }
}

export function mergeMessagesList(listA: Message[], listB: Message[]): Message[] {
  const map = new Map<string, Message>();
  if (Array.isArray(listA)) listA.forEach(m => { if (m && m.id) map.set(m.id, m); });
  if (Array.isArray(listB)) listB.forEach(m => {
    if (m && m.id) {
      const existing = map.get(m.id);
      if (existing) {
        const statusPriority = { 'sent': 1, 'delivered': 2, 'read': 3, 'failed': 0 };
        const existingPriority = statusPriority[existing.status as keyof typeof statusPriority] || 0;
        const newPriority = statusPriority[m.status as keyof typeof statusPriority] || 0;
        if (newPriority > existingPriority) {
          map.set(m.id, { ...existing, ...m });
        }
      } else {
        map.set(m.id, m);
      }
    }
  });
  return Array.from(map.values()).sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
}

export function mergeTimelineList(listA: any[], listB: any[]): any[] {
  const map = new Map<string, any>();
  if (Array.isArray(listA)) listA.forEach(t => { if (t && t.id) map.set(t.id, t); });
  if (Array.isArray(listB)) listB.forEach(t => { if (t && t.id) map.set(t.id, t); });
  return Array.from(map.values()).sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
}

// Non-destructive follow-up tasks merger: Never drops a scheduled task or loses valid completion/reopen transitions
export function mergeTasksList(listA: any[], listB: any[]): any[] {
  const map = new Map<string, any>();
  if (Array.isArray(listA)) {
    listA.forEach(t => {
      if (t && t.id) map.set(t.id, { ...t });
    });
  }
  if (Array.isArray(listB)) {
    listB.forEach(t => {
      if (t && t.id) {
        const existing = map.get(t.id);
        if (existing) {
          const existingCompletedMs = existing.completedAt ? new Date(existing.completedAt).getTime() || 0 : 0;
          const incomingCompletedMs = t.completedAt ? new Date(t.completedAt).getTime() || 0 : 0;
          const latestCompletedMs = Math.max(existingCompletedMs, incomingCompletedMs);
          const latestCompletedAt =
            latestCompletedMs > 0
              ? (incomingCompletedMs >= existingCompletedMs ? t.completedAt : existing.completedAt)
              : undefined;

          const existingReopenedMs = existing.reopenedAt ? new Date(existing.reopenedAt).getTime() || 0 : 0;
          const incomingReopenedMs = t.reopenedAt ? new Date(t.reopenedAt).getTime() || 0 : 0;
          const latestReopenedMs = Math.max(existingReopenedMs, incomingReopenedMs);
          const latestReopenedAt =
            latestReopenedMs > 0
              ? (incomingReopenedMs >= existingReopenedMs ? t.reopenedAt : existing.reopenedAt)
              : undefined;

          let isCompleted = Boolean(existing.completed || t.completed);
          if (latestReopenedMs > 0) {
            if (latestCompletedMs > latestReopenedMs) {
              isCompleted = true;
            } else if (latestCompletedMs === latestReopenedMs) {
              isCompleted = Boolean(t.completed);
            } else {
              // Explicitly reopened/recovered after any recorded completion (or stale cache lacked completedAt)
              isCompleted = false;
            }
          }

          const dueDate = t.dueDate || existing.dueDate;
          const title = (t.title && t.title.length >= (existing.title?.length || 0)) ? t.title : (existing.title || t.title);
          const mergedTask: any = {
            ...existing,
            ...t,
            title,
            dueDate,
            completed: isCompleted
          };
          if (latestCompletedAt) mergedTask.completedAt = latestCompletedAt;
          if (latestReopenedAt) mergedTask.reopenedAt = latestReopenedAt;
          map.set(t.id, mergedTask);
        } else {
          map.set(t.id, { ...t });
        }
      }
    });
  }
  return Array.from(map.values()).sort((a, b) => {
    const timeA = new Date(a.dueDate || a.createdAt || 0).getTime();
    const timeB = new Date(b.dueDate || b.createdAt || 0).getTime();
    return timeA - timeB;
  });
}

// Non-destructive coordinator assignment history merger
export function mergeCoordinatorHistory(listA: any[], listB: any[]): any[] {
  const map = new Map<string, any>();
  const addItems = (items: any[]) => {
    if (!Array.isArray(items)) return;
    items.forEach(entry => {
      if (!entry) return;
      const key = `${entry.candidateId || ''}|${entry.previousCoordinator || ''}|${entry.newCoordinator || ''}|${entry.changedAt || ''}`;
      if (!map.has(key)) map.set(key, { ...entry });
    });
  };
  addItems(listA);
  addItems(listB);
  return Array.from(map.values()).sort((a, b) => new Date(a.changedAt || 0).getTime() - new Date(b.changedAt || 0).getTime());
}

// Non-destructive pipeline stage history merger
export function mergeStageHistory(listA: any[], listB: any[]): any[] {
  const map = new Map<string, any>();
  const addItems = (items: any[]) => {
    if (!Array.isArray(items)) return;
    items.forEach(entry => {
      if (!entry) return;
      const key = `${entry.candidateId || ''}|${entry.previousStage || ''}|${entry.newStage || ''}|${entry.changedAt || ''}`;
      if (!map.has(key)) map.set(key, { ...entry });
    });
  };
  addItems(listA);
  addItems(listB);
  return Array.from(map.values()).sort((a, b) => new Date(a.changedAt || 0).getTime() - new Date(b.changedAt || 0).getTime());
}

// Case-insensitive union merge for tags so no tag is silently dropped
export function mergeTagsList(listA: string[], listB: string[]): string[] {
  const map = new Map<string, string>();
  const addTags = (tags: string[]) => {
    if (!Array.isArray(tags)) return;
    tags.forEach(t => {
      const clean = String(t || '').trim();
      if (clean && !map.has(clean.toLowerCase())) {
        map.set(clean.toLowerCase(), clean);
      }
    });
  };
  addTags(listA);
  addTags(listB);
  return Array.from(map.values());
}

// Generate strictly monotonic INQ-XXXX serial numbers from the maximum existing serial (never .length + 1)
export function getNextIntakeSerialNo(leads?: Lead[], reservedSerials?: Set<string>): string {
  const sourceLeads: Lead[] = Array.isArray(leads) && leads.length > 0
    ? leads
    : (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0
        ? dbCache.leads.data
        : safeReadJsonSync<Lead[]>(DATA_FILE, []));

  let maxNum = 1000;
  const inspectSerial = (raw?: string | null) => {
    const match = /^INQ-(\d+)$/i.exec(String(raw || '').trim());
    if (!match) return;
    const num = Number.parseInt(match[1], 10);
    if (Number.isFinite(num) && num > maxNum && num < 9999999) {
      maxNum = num;
    }
  };

  for (const lead of sourceLeads) {
    if (lead && lead.serialNo) inspectSerial(lead.serialNo);
  }
  if (reservedSerials) {
    for (const serial of reservedSerials) {
      inspectSerial(serial);
    }
  }

  const nextSerial = `INQ-${maxNum + 1}`;
  if (reservedSerials) reservedSerials.add(nextSerial);
  return nextSerial;
}

export interface LeadPreservationOptions {
  allowExplicitUnassign?: boolean;
  allowExplicitClearFields?: string[];
  allowExplicitStageReset?: boolean;
  source?: string;
}

// IRON RULE: Prevent any stale write, merge, or background job from silently erasing assignments, remarks, stage, serials, docs, or history.
export function enforceStrictLeadPreservation(
  previousLead: Lead,
  nextLead: Lead,
  options: LeadPreservationOptions = {}
): Lead {
  if (!previousLead) return nextLead;
  const safe: Lead = { ...nextLead };
  const allowClearSet = new Set((options.allowExplicitClearFields || []).map(f => String(f || '').trim()));
  const blocked: string[] = [];
  const src = options.source || 'db';

  // 1. Coordinator assignment cannot revert to unassigned/empty without explicit admin authorization
  if (hasAssignedCoordinator(previousLead) && !hasAssignedCoordinator(safe) && !options.allowExplicitUnassign) {
    safe.assignedTo = previousLead.assignedTo;
    if (!safe.assignDate && previousLead.assignDate) safe.assignDate = previousLead.assignDate;
    if (!safe.assignedFrom && previousLead.assignedFrom) safe.assignedFrom = previousLead.assignedFrom;
    blocked.push(`assignedTo(${previousLead.assignedTo})`);
  }

  // 2. Intake flag is monotonic (never revert true -> false)
  if (previousLead.intake === true && safe.intake !== true) {
    safe.intake = true;
    blocked.push('intake(true)');
  }

  // 3. Serial number cannot be wiped once issued
  if (String(previousLead.serialNo || '').trim() !== '' && String(safe.serialNo || '').trim() === '') {
    safe.serialNo = previousLead.serialNo;
    blocked.push(`serialNo(${previousLead.serialNo})`);
  }

  // 4. Advanced pipeline stage cannot silently fall back to 'new'
  if (previousLead.stage && previousLead.stage !== 'new' && (!safe.stage || safe.stage === 'new') && !options.allowExplicitStageReset) {
    safe.stage = previousLead.stage;
    blocked.push(`stage(${previousLead.stage})`);
  }

  // 5. Remarks, documents, and key profile fields cannot be silently wiped to empty
  const protectedTextFields: (keyof Lead)[] = [
    'remarks1', 'remarks2', 'remarks3', 'adminRemarks', 'notes',
    'passportCopyUrl', 'passportCopyName', 'resumeUrl', 'resumeName',
    'country', 'position', 'project', 'alternateNo', 'origin',
    'gender', 'age', 'salaryRange', 'experience', 'qualification',
    'assignDate', 'assignedFrom', 'docOfficeVisitedAt', 'docInterviewAttendedAt'
  ];

  for (const field of protectedTextFields) {
    if (allowClearSet.has(field)) continue;
    const prevVal = previousLead[field];
    const nextVal = safe[field];
    const prevStr = String(prevVal ?? '').trim();
    const nextStr = String(nextVal ?? '').trim();
    if (!prevStr || nextStr) continue;
    if (field === 'adminRemarks' && prevStr.toLowerCase() === 'inbound whatsapp ad enquiry') continue;
    (safe as any)[field] = prevVal;
    blocked.push(`${field}(restored)`);
  }

  // 6. Monotonic flags & URL-backed document flags
  if (previousLead.autoReplySent && !safe.autoReplySent) safe.autoReplySent = true;
  if (previousLead.hasArchivedHistory && !safe.hasArchivedHistory) safe.hasArchivedHistory = true;
  if (previousLead.isDeleted && !safe.isDeleted) safe.isDeleted = true;
  if (String(safe.passportCopyUrl || '').trim() && !safe.docPassportCopy) safe.docPassportCopy = true;
  if (String(safe.resumeUrl || '').trim() && !safe.docResume) safe.docResume = true;

  // 7. Collections must NEVER shrink silently
  safe.messages = mergeMessagesList(previousLead.messages || [], safe.messages || []);
  safe.timeline = mergeTimelineList(previousLead.timeline || [], safe.timeline || []);
  safe.tasks = mergeTasksList(previousLead.tasks || [], safe.tasks || []);
  safe.coordinatorHistory = mergeCoordinatorHistory(previousLead.coordinatorHistory || [], safe.coordinatorHistory || []);
  safe.stageHistory = mergeStageHistory(previousLead.stageHistory || [], safe.stageHistory || []);
  safe.tags = mergeTagsList(previousLead.tags || [], safe.tags || []);

  if (hasAssignedCoordinator(safe) && !String(safe.assignDate || '').trim()) {
    safe.assignDate = previousLead.assignDate || String(safe.createdAt || new Date().toISOString()).split('T')[0];
  }

  if (blocked.length > 0) {
    console.warn(`[IRON RULE BLOCKED][${src}] Prevented erasure on lead ${safe.id} (${safe.name || 'Unknown'}): ${blocked.join(', ')}`);
  }

  return safe;
}

function hasCriticalLeadFieldChange(prev: Lead, next: Lead): boolean {
  if (!prev) return true;
  return (
    String(prev.assignedTo || '') !== String(next.assignedTo || '') ||
    String(prev.remarks1 || '') !== String(next.remarks1 || '') ||
    String(prev.remarks2 || '') !== String(next.remarks2 || '') ||
    String(prev.remarks3 || '') !== String(next.remarks3 || '') ||
    String(prev.adminRemarks || '') !== String(next.adminRemarks || '') ||
    String(prev.notes || '') !== String(next.notes || '') ||
    String(prev.stage || '') !== String(next.stage || '') ||
    String(prev.serialNo || '') !== String(next.serialNo || '') ||
    Boolean(prev.intake) !== Boolean(next.intake) ||
    Boolean(prev.isDeleted) !== Boolean(next.isDeleted)
  );
}

export function normalizePhoneDigitsForMatch(raw?: string | null): string[] {
  if (!raw) return [];
  const parts = String(raw).split(/[,;/|\n]+/);
  const results = new Set<string>();
  for (const part of parts) {
    let digits = part.replace(/\D/g, '');
    if (!digits) continue;
    if (digits.startsWith('00')) {
      digits = digits.substring(2);
    }
    if (digits.length === 11 && digits.startsWith('0')) {
      digits = digits.substring(1);
    }
    if (digits.length === 10) {
      digits = `91${digits}`;
    }
    if (digits.length >= 7) {
      results.add(digits);
    }
  }
  return Array.from(results);
}

export function extractWhatsAppPhoneFromWamid(wamid?: string | null): string | null {
  if (!wamid || typeof wamid !== 'string' || !wamid.startsWith('wamid.')) return null;
  try {
    const buf = Buffer.from(wamid.slice(6), 'base64');
    if (buf.length >= 10 && buf[0] === 0x1c && buf[1] === 0x18) {
      const len = buf[2];
      if (len >= 7 && len <= 16 && 3 + len <= buf.length) {
        const digits = buf.slice(3, 3 + len).toString('ascii');
        if (/^\d{7,16}$/.test(digits)) {
          return digits;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function extractNormalizedPhoneKeys(raw?: string | null): string[] {
  if (!raw) return [];
  const parts = String(raw).split(/[,;/|\n]+/);
  const keys = new Set<string>();
  for (const part of parts) {
    const digits = part.replace(/\D/g, '');
    if (digits.length >= 10) {
      keys.add(digits.slice(-10));
    } else if (digits.length >= 7) {
      keys.add(digits);
    }
  }
  return Array.from(keys);
}

export function arePhonesEquivalent(rawA?: string | null, rawB?: string | null): boolean {
  const fullA = normalizePhoneDigitsForMatch(rawA);
  const fullB = normalizePhoneDigitsForMatch(rawB);
  if (fullA.length === 0 || fullB.length === 0) return false;
  const fullBSet = new Set(fullB);
  if (fullA.some(d => fullBSet.has(d))) return true;

  // Allow last-10 fallback only if numbers don't carry two different valid country codes
  const keysA = extractNormalizedPhoneKeys(rawA);
  const keysB = new Set(extractNormalizedPhoneKeys(rawB));
  return keysA.some(k => keysB.has(k));
}

export function hasAssignedCoordinator(lead?: Partial<Lead> | null): boolean {
  const assigned = String(lead?.assignedTo || '').trim().toLowerCase();
  return assigned !== '' && assigned !== 'unassigned' && assigned !== 'all';
}

export function scoreLeadAsMaster(lead: Lead): number {
  let score = 0;
  if (hasAssignedCoordinator(lead)) score += 100000;
  if (lead.stage && lead.stage !== 'new') score += 10000;
  if (String(lead.remarks1 || lead.remarks2 || lead.remarks3 || '').trim()) score += 5000;
  if (lead.intake || (lead.serialNo && String(lead.serialNo).trim() !== '')) score += 2000;
  if (lead.docPassportCopy || lead.docResume || lead.passportCopyUrl || lead.resumeUrl) score += 1000;
  score += Math.min((lead.messages || []).length, 50) * 15;
  const updatedMs = new Date(lead.updatedAt || lead.createdAt || 0).getTime() || 0;
  score += updatedMs / 1e13;
  return score;
}

export function findBestMatchingLeadByPhone(leads: Lead[], phoneStr: string, excludeId?: string): Lead | null {
  const targetFull = new Set(normalizePhoneDigitsForMatch(phoneStr));
  const targetKeys = new Set(extractNormalizedPhoneKeys(phoneStr));
  if (targetKeys.size === 0 && targetFull.size === 0) return null;

  // Pass 1: Exact normalized full E.164 digits match (prevents cross-country collisions like +91 vs +977)
  let exactBestLead: Lead | null = null;
  let exactBestScore = -1;

  for (const lead of leads) {
    if (!lead || lead.isDeleted) continue;
    if (excludeId && lead.id === excludeId) continue;

    const leadFull = [
      ...normalizePhoneDigitsForMatch(lead.phone),
      ...normalizePhoneDigitsForMatch(lead.alternateNo)
    ];
    if (!leadFull.some(d => targetFull.has(d))) continue;

    const candidateScore = scoreLeadAsMaster(lead);
    if (!exactBestLead || candidateScore > exactBestScore) {
      exactBestLead = lead;
      exactBestScore = candidateScore;
    }
  }

  if (exactBestLead) return exactBestLead;

  // Pass 2: Legacy/corrupted fallback (matches last 10 digits if stored phone was truncated/corrupted +91)
  let bestLead: Lead | null = null;
  let bestScore = -1;

  for (const lead of leads) {
    if (!lead || lead.isDeleted) continue;
    if (excludeId && lead.id === excludeId) continue;

    const leadKeys = [
      ...extractNormalizedPhoneKeys(lead.phone),
      ...extractNormalizedPhoneKeys(lead.alternateNo)
    ];
    if (!leadKeys.some(k => targetKeys.has(k))) continue;

    // Avoid cross-country false matches when both numbers have distinct explicit non-91 country codes
    const storedFull = normalizePhoneDigitsForMatch(lead.phone)[0] || '';
    const targetPrimaryFull = Array.from(targetFull)[0] || '';
    const bothNon91Different =
      storedFull.length >= 11 && !storedFull.startsWith('91') &&
      targetPrimaryFull.length >= 11 && !targetPrimaryFull.startsWith('91') &&
      storedFull !== targetPrimaryFull;
    if (bothNon91Different) continue;

    const candidateScore = scoreLeadAsMaster(lead);
    if (!bestLead || candidateScore > bestScore) {
      bestLead = lead;
      bestScore = candidateScore;
    }
  }

  return bestLead;
}

// Helper function to perform field-level merging, preserving populated values from the older version if empty in the newer version
export function mergeLeadProfiles(olderLead: Lead, newerLead: Lead): Lead {
  const merged = { ...newerLead };
  
  const fieldsToValidate: (keyof Lead)[] = [
    'remarks1', 'remarks2', 'remarks3', 'adminRemarks', 'notes',
    'name', 'phone', 'alternateNo', 'email', 'campaign',
    'assignedTo', 'assignDate', 'assignedFrom', 'serialNo',
    'stage', 'project', 'country', 'position', 'experience', 'qualification',
    'gender', 'age', 'origin', 'salaryRange',
    'docPassportCopy', 'docResume', 'docOfficeVisited', 'docOthers', 'docInterviewAttended', 'docEcrPassport',
    'docOfficeVisitedAt', 'docInterviewAttendedAt',
    'passportCopyUrl', 'passportCopyName', 'resumeUrl', 'resumeName'
  ];
  
  fieldsToValidate.forEach(field => {
    const olderVal = olderLead[field];
    const newerVal = newerLead[field];
    const isPlaceholderInbound =
      field === 'adminRemarks' &&
      String(olderVal || '').trim().toLowerCase() === 'inbound whatsapp ad enquiry';

    if (!isPlaceholderInbound && olderVal !== undefined && olderVal !== null && String(olderVal).trim() !== '') {
      if (newerVal === undefined || newerVal === null || String(newerVal).trim() === '') {
        (merged as any)[field] = olderVal;
      }
    }
  });

  // Preserve numeric importance if missing/zero in newer
  if ((olderLead.importance || 0) > 0 && !(newerLead.importance && newerLead.importance > 0)) {
    merged.importance = olderLead.importance;
  }

  // Monotonic boolean protections
  if (olderLead.intake || newerLead.intake) merged.intake = true;
  if (olderLead.autoReplySent || newerLead.autoReplySent) merged.autoReplySent = true;
  if (olderLead.hasArchivedHistory || newerLead.hasArchivedHistory) merged.hasArchivedHistory = true;

  // Coordinator Protection: If older lead had an assigned coordinator and newer lead is unassigned or empty, preserve assigned coordinator!
  if (hasAssignedCoordinator(olderLead) && !hasAssignedCoordinator(newerLead)) {
    merged.assignedTo = olderLead.assignedTo;
    if (olderLead.assignDate && !merged.assignDate) merged.assignDate = olderLead.assignDate;
    if (olderLead.assignedFrom && !merged.assignedFrom) merged.assignedFrom = olderLead.assignedFrom;
    if (olderLead.serialNo && !merged.serialNo) merged.serialNo = olderLead.serialNo;
    if (olderLead.intake) merged.intake = true;
  }

  // Stage Protection: If older lead had an advanced pipeline stage and newer lead is default 'new', preserve the advanced pipeline stage!
  if (olderLead.stage && olderLead.stage !== 'new' && (!newerLead.stage || newerLead.stage === 'new')) {
    merged.stage = olderLead.stage;
  }

  // Union-merge tasks, histories, and tags so nothing is ever lost
  merged.tasks = mergeTasksList(olderLead.tasks || [], newerLead.tasks || []);
  merged.coordinatorHistory = mergeCoordinatorHistory(olderLead.coordinatorHistory || [], newerLead.coordinatorHistory || []);
  merged.stageHistory = mergeStageHistory(olderLead.stageHistory || [], newerLead.stageHistory || []);
  merged.tags = mergeTagsList(olderLead.tags || [], newerLead.tags || []);
  if (merged.tasks.some(t => !t.completed)) {
    merged.reminderEnabled = true;
  }
  
  return merged;
}

// Helper function to perform bi-directional merge between local changes, last synced, and latest cloud data
function syncAndMergeLeadsList(
  localLeads: Lead[], 
  cloudLeads: Lead[], 
  lastSyncedLeads: Lead[],
  isFullCloudSnapshot: boolean = false
): { mergedLeads: Lead[], pendingUpload: Lead[], pendingDeleteIds: string[] } {
  
  const localMap = new Map<string, Lead>();
  localLeads.forEach(l => { if (l && l.id) localMap.set(l.id, l); });

  const cloudMap = new Map<string, Lead>();
  cloudLeads.forEach(l => { if (l && l.id) cloudMap.set(l.id, l); });

  const syncedMap = new Map<string, Lead>();
  lastSyncedLeads.forEach(l => { if (l && l.id) syncedMap.set(l.id, l); });

  const mergedLeads: Lead[] = [];
  const pendingUpload: Lead[] = [];
  const pendingDeleteIds: string[] = []; // Intentionally empty to block physical Firestore deletion

  const allIds = new Set([
    ...localMap.keys(),
    ...cloudMap.keys(),
    ...syncedMap.keys()
  ]);

  for (const id of allIds) {
    if (purgedLeadIds.has(id)) continue;
    const local = localMap.get(id);
    const cloud = cloudMap.get(id);

    if (local && cloud) {
      // Exist in both local and cloud
      const localTime = new Date(local.updatedAt || local.createdAt || 0).getTime();
      const cloudTime = new Date(cloud.updatedAt || cloud.createdAt || 0).getTime();
      const isDirtyLocally = dirtyLeadIds.has(id);

      let chosen: Lead;
      if (localTime >= cloudTime) {
        chosen = mergeLeadProfiles(cloud, local);
      } else {
        chosen = mergeLeadProfiles(local, cloud);
      }
      chosen.messages = mergeMessagesList(local.messages || [], cloud.messages || []);
      chosen.timeline = mergeTimelineList(local.timeline || [], cloud.timeline || []);
      chosen.tasks = mergeTasksList(local.tasks || [], cloud.tasks || []);
      chosen.coordinatorHistory = mergeCoordinatorHistory(local.coordinatorHistory || [], cloud.coordinatorHistory || []);
      chosen.stageHistory = mergeStageHistory(local.stageHistory || [], cloud.stageHistory || []);
      chosen.tags = mergeTagsList(local.tags || [], cloud.tags || []);

      // IRON RULE: Never let either stale side erase populated assignments, remarks, stage, intake, serials, or history
      chosen = enforceStrictLeadPreservation(local, chosen, { source: 'syncAndMergeLeadsList(local)' });
      chosen = enforceStrictLeadPreservation(cloud, chosen, { source: 'syncAndMergeLeadsList(cloud)' });

      // Keep autoReplySent / isDeleted / hasArchivedHistory true if either version had it set
      if (local.autoReplySent || cloud.autoReplySent) chosen.autoReplySent = true;
      if (local.isDeleted || cloud.isDeleted) chosen.isDeleted = true;
      if (local.hasArchivedHistory || cloud.hasArchivedHistory) chosen.hasArchivedHistory = true;

      // Only upload back to Firestore if strictly newer locally, explicitly dirty, or meaningful fields differ from cloud
      const meaningfulDiffFromCloud =
        isDirtyLocally ||
        localTime > cloudTime ||
        String(chosen.remarks1 || '') !== String(cloud.remarks1 || '') ||
        String(chosen.remarks2 || '') !== String(cloud.remarks2 || '') ||
        String(chosen.remarks3 || '') !== String(cloud.remarks3 || '') ||
        String(chosen.adminRemarks || '') !== String(cloud.adminRemarks || '') ||
        String(chosen.notes || '') !== String(cloud.notes || '') ||
        String(chosen.assignedTo || '') !== String(cloud.assignedTo || '') ||
        String(chosen.stage || '') !== String(cloud.stage || '') ||
        String(chosen.serialNo || '') !== String(cloud.serialNo || '') ||
        Boolean(chosen.intake) !== Boolean(cloud.intake) ||
        String(chosen.name || '') !== String(cloud.name || '') ||
        String(chosen.phone || '') !== String(cloud.phone || '') ||
        Boolean(chosen.isDeleted) !== Boolean(cloud.isDeleted) ||
        Boolean(chosen.autoReplySent) !== Boolean(cloud.autoReplySent) ||
        (chosen.messages?.length || 0) !== (cloud.messages?.length || 0) ||
        (chosen.timeline?.length || 0) !== (cloud.timeline?.length || 0) ||
        (chosen.tasks?.length || 0) !== (cloud.tasks?.length || 0) ||
        (chosen.coordinatorHistory?.length || 0) !== (cloud.coordinatorHistory?.length || 0) ||
        (chosen.stageHistory?.length || 0) !== (cloud.stageHistory?.length || 0);

      if (meaningfulDiffFromCloud) {
        pendingUpload.push(chosen);
      }

      mergedLeads.push(chosen);
    } else if (local && !cloud) {
      if (isFullCloudSnapshot && syncedMap.has(id) && !dirtyLeadIds.has(id)) {
        // Existed in previous confirmed cloud sync, has zero pending local edits, and is absent from a full Firestore read -> deleted permanently elsewhere!
        purgedLeadIds.add(id);
        persistPurgedLeadIds();
        continue;
      }
      // Exist locally (newly created or dirty) and missing from Cloud. Preserve and upload to Cloud.
      console.log(`[Sync Safeguard] Lead ${local.name || id} exists locally but is missing from Cloud. Preserving and uploading to Cloud.`);
      mergedLeads.push(local);
      pendingUpload.push(local);
    } else if (!local && cloud) {
      // Exist in Cloud but missing locally. We NEVER delete it! We preserve it locally.
      console.log(`[Sync Safeguard] Lead ${cloud.name || id} exists in Cloud but is missing locally. Preserving locally.`);
      mergedLeads.push(cloud);
    }
  }

  // Sort by createdAt desc
  mergedLeads.sort((a, b) => {
    const timeA = new Date(a.createdAt || 0).getTime();
    const timeB = new Date(b.createdAt || 0).getTime();
    return timeB - timeA;
  });

  return { mergedLeads, pendingUpload, pendingDeleteIds };
}


// Helper function to extract Meta media_id from various URL formats or IDs
export function extractMetaMediaId(urlOrId: string | undefined | null): string | null {
  if (!urlOrId) return null;
  const s = String(urlOrId).trim();
  if (/^\d+$/.test(s)) {
    return s;
  }
  
  // Try to find the "mid" query parameter
  try {
    if (s.includes('mid=')) {
      const match = s.match(/[?&]mid=(\d+)/);
      if (match && match[1]) {
        return match[1];
      }
    }
  } catch (e) {}

  // Try to find the last numeric segment in path
  try {
    const urlObj = new URL(s);
    const pathname = urlObj.pathname;
    const segments = pathname.split('/').filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      if (/^\d+$/.test(segments[i])) {
        return segments[i];
      }
    }
  } catch (e) {}

  // Fallback regex match for any 15+ digit number
  const digitMatch = s.match(/\b\d{14,17}\b/);
  if (digitMatch) {
    return digitMatch[0];
  }

  return null;
}

// Normalize single lead message media URLs to proxy endpoint and strip legacy placeholder adminRemarks
export function normalizeSingleLeadMediaUrls(lead: Lead | undefined): Lead | undefined {
  if (!lead) return lead;
  const hasPlaceholderAdminRemark =
    String(lead.adminRemarks || '').trim().toLowerCase() === 'inbound whatsapp ad enquiry';

  const mappedMessages = Array.isArray(lead.messages)
    ? lead.messages.map((m: Message) => {
        if (!m || !m.mediaUrl) return m;
        const rawUrl = String(m.mediaUrl).trim();
        if (rawUrl.startsWith('/api/whatsapp/media/')) return m;

        if (rawUrl.includes('fbsbx.com') || rawUrl.includes('facebook.com') || /^\d+$/.test(rawUrl)) {
          const extractedId = extractMetaMediaId(rawUrl);
          if (extractedId) {
            return {
              ...m,
              mediaUrl: `/api/whatsapp/media/${extractedId}`
            };
          }
        }
        return m;
      })
    : lead.messages;

  if (!hasPlaceholderAdminRemark && mappedMessages === lead.messages) return lead;

  return {
    ...lead,
    ...(hasPlaceholderAdminRemark ? { adminRemarks: '' } : {}),
    messages: mappedMessages
  };
}

// Normalize a collection of leads
export function normalizeLeadsMediaUrls(leads: Lead[]): Lead[] {
  return leads.map(l => normalizeSingleLeadMediaUrls(l) as Lead);
}

// Find lead by id (with optional fresh cloud pre-read bypassing container cache)
export async function getLeadById(id: string, options?: { fresh?: boolean }): Promise<Lead | undefined> {
  if (!id || purgedLeadIds.has(id)) return undefined;
  let localLead: Lead | undefined;
  if (dbCache.leads && dbCache.leads.data) {
    localLead = dbCache.leads.data.find(l => l.id === id);
  }
  if (!localLead) {
    const localLeads = safeReadJsonSync<Lead[]>(DATA_FILE, []);
    localLead = localLeads.find(l => l.id === id);
  }

  if (options?.fresh && db) {
    try {
      const snap = await runWithTimeout(getDoc(doc(db, 'leads', id)), 4500);
      if (snap.exists()) {
        const remoteLead = normalizeSingleLeadMediaUrls(snap.data() as Lead) as Lead;
        if (!localLead) {
          if (dbCache.leads && Array.isArray(dbCache.leads.data)) {
            dbCache.leads.data.unshift(remoteLead);
          }
          return remoteLead;
        }

        const localTime = new Date(localLead.updatedAt || localLead.createdAt || 0).getTime();
        const remoteTime = new Date(remoteLead.updatedAt || remoteLead.createdAt || 0).getTime();
        const isLocalDirty = dirtyLeadIds.has(id);
        const useRemoteAsNewer = !isLocalDirty && remoteTime >= localTime;
        const merged = useRemoteAsNewer
          ? mergeLeadProfiles(localLead, remoteLead)
          : mergeLeadProfiles(remoteLead, localLead);
        merged.messages = mergeMessagesList(remoteLead.messages || [], localLead.messages || []);
        merged.timeline = mergeTimelineList(remoteLead.timeline || [], localLead.timeline || []);
        merged.tasks = mergeTasksList(remoteLead.tasks || [], localLead.tasks || []);
        if (localLead.autoReplySent || remoteLead.autoReplySent) merged.autoReplySent = true;
        if (localLead.isDeleted || remoteLead.isDeleted) merged.isDeleted = true;
        if (localLead.hasArchivedHistory || remoteLead.hasArchivedHistory) merged.hasArchivedHistory = true;

        const normalizedMerged = normalizeSingleLeadMediaUrls(merged) as Lead;
        if (dbCache.leads && Array.isArray(dbCache.leads.data)) {
          const cIdx = dbCache.leads.data.findIndex(l => l.id === id);
          if (cIdx !== -1) dbCache.leads.data[cIdx] = normalizedMerged;
        }
        return normalizedMerged;
      }
    } catch (err: any) {
      logFirestoreDiagnostic(err, OperationType.GET, `leads/${id}`);
    }
  }

  if (localLead) return normalizeSingleLeadMediaUrls(localLead) as Lead;

  const leads = await getLeads();
  return normalizeSingleLeadMediaUrls(leads.find(l => l.id === id));
}

// Read database with immediate response and asynchronous background cloud synchronization
async function getLeadsInternal(forceBypassCache = false): Promise<Lead[]> {
  await initializeDatabase();

  // Always opportunistically flush any dirty leads queued while Firestore was throttled/offline
  if (dirtyLeadIds.size > 0 && checkCloudStatus() && !isFlushingDirtyLeads) {
    flushDirtyLeadsToFirestore().catch(() => {});
  }

  // 1. Check in-memory cache first - keep leads hot in RAM (background sync refreshes deltas)
  if (!forceBypassCache && dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length >= 50) {
    if (checkCloudStatus() && (Date.now() - lastFullLeadsSyncTime > 30 * 1000)) {
      setTimeout(() => {
        triggerBackgroundCloudSync().catch(() => {});
      }, 0);
    }
    return dbCache.leads.data;
  }

  // If forceBypassCache is explicitly requested and Cloud is available, do a direct fast delta sync
  // (falls back to full scan automatically if baseline is missing or >300 leads changed since last read)
  if (forceBypassCache && checkCloudStatus()) {
    try {
      await runCloudSyncInternal(false, true);
      if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
        return dbCache.leads.data;
      }
      const synced = safeReadJsonSync<Lead[]>(DATA_FILE, []);
      if (synced.length > 0) {
        const normalized = normalizeLeadsMediaUrls(synced);
        dbCache.leads = { data: normalized, timestamp: Date.now() };
        return normalized;
      }
    } catch (e) {
      console.warn('[getLeadsInternal] Direct sync on forceBypassCache failed, falling back to local file:', e);
    }
  }

  // 2. Read existing local leads safely with auto-recovery
  let localLeads: Lead[] = safeReadJsonSync<Lead[]>(DATA_FILE, []);

  // Fast path: If local leads exist with substantial records (>= 50), return immediately!
  if (localLeads.length >= 50) {
    const normalized = normalizeLeadsMediaUrls(localLeads);
    dbCache.leads = { data: normalized, timestamp: Date.now() };

    // Trigger non-blocking background sync if > 30 seconds since last sync
    if (checkCloudStatus() && (Date.now() - lastFullLeadsSyncTime > 30 * 1000)) {
      setTimeout(() => {
        triggerBackgroundCloudSync().catch(err => {
          console.warn('[Cloud Sync Queue] Background sync trigger deferred:', err?.message || err);
        });
      }, 0);
    }

    return normalized;
  }

  // Cold start fallback: If local leads has < 50 records and cloud is active, pull once to seed DATA_FILE
  if (checkCloudStatus()) {
    try {
      console.log(`[Firestore Client] Initializing local database from Firestore (${localLeads.length} local leads found)...`);
      const snapshot = await runWithTimeout(getDocs(collection(db, 'leads')), 25000);
      if (!snapshot.empty) {
        const cloudLeads: Lead[] = [];
        snapshot.forEach(docSnap => {
          cloudLeads.push(docSnap.data() as Lead);
        });
        cloudLeads.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
        localLeads = normalizeLeadsMediaUrls(cloudLeads);
        safeWriteJsonSync(DATA_FILE, localLeads);
        safeWriteJsonSync(DATA_FILE_SYNCED, localLeads);
        dbCache.leads = { data: localLeads, timestamp: Date.now() };
        lastFullLeadsSyncTime = Date.now();
        return localLeads;
      }
    } catch (err: any) {
      console.error('[Firestore Client] Failed to seed leads from Firestore on startup:', err?.message || err);
    }
  }

  const normalized = normalizeLeadsMediaUrls(localLeads);
  dbCache.leads = { data: normalized, timestamp: Date.now() };
  return normalized;
}

// Flush any leads that were modified locally while Firestore was unreachable/throttled
export async function flushDirtyLeadsToFirestore(): Promise<number> {
  if (isFlushingDirtyLeads || dirtyLeadIds.size === 0 || !checkCloudStatus()) return 0;
  isFlushingDirtyLeads = true;
  let flushedCount = 0;

  try {
    await syncPurgedLeadsFromCloud(false);
    const localLeads: Lead[] =
      dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0
        ? dbCache.leads.data
        : safeReadJsonSync<Lead[]>(DATA_FILE, []);
    const localMap = new Map<string, Lead>();
    localLeads.forEach(l => { if (l && l.id) localMap.set(l.id, l); });

    const idsToFlush = Array.from(dirtyLeadIds);
    const CHUNK_SIZE = 50;
    for (let i = 0; i < idsToFlush.length; i += CHUNK_SIZE) {
      if (!checkCloudStatus()) break;
      const chunkIds = idsToFlush.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      const validIds: string[] = [];
      for (const id of chunkIds) {
        if (purgedLeadIds.has(id)) {
          dirtyLeadIds.delete(id);
          continue;
        }
        const leadObj = localMap.get(id);
        if (leadObj) {
          batch.set(doc(db, 'leads', id), sanitizeLeadForFirestore(leadObj), { merge: true });
          validIds.push(id);
        } else {
          dirtyLeadIds.delete(id);
        }
      }
      if (validIds.length > 0) {
        await runWithTimeout(batch.commit(), 15000);
        clearLeadsDirtyBulk(validIds);
        flushedCount += validIds.length;
      }
    }

    if (flushedCount > 0) {
      console.log(`[Firestore Recovery] Flushed ${flushedCount} queued dirty lead(s) to Firestore.`);
      await markDatabaseUpdated('leads').catch(() => '');
    }
  } catch (err: any) {
    console.warn('[Firestore Recovery] Dirty leads flush deferred:', err?.message || err);
    handleCloudError('flushDirtyLeadsToFirestore', err);
  } finally {
    isFlushingDirtyLeads = false;
  }

  return flushedCount;
}

// Background safety timer: retry any dirty leads or pending bulk syncs every 8s when Firestore recovers
setInterval(() => {
  if (!db) return;
  if (dirtyLeadIds.size > 0 && !isFlushingDirtyLeads && checkCloudStatus()) {
    flushDirtyLeadsToFirestore().catch(() => {});
  }
  if (hasPendingCloudSync && !isSyncingToCloud && checkCloudStatus()) {
    triggerBackgroundCloudSync().catch(() => {});
  }
}, 8000);

// Non-blocking background sync queue state
let isSyncingToCloud = false;
let hasPendingCloudSync = false;
let lastCloudSyncCheckTime = 0;

export function scheduleCloudSyncCheckIfStale(minIntervalMs = 30000): void {
  if (!checkCloudStatus() || isSyncingToCloud) return;
  const now = Date.now();
  if (now - lastCloudSyncCheckTime < minIntervalMs && now - lastFullLeadsSyncTime < minIntervalMs) {
    return;
  }
  lastCloudSyncCheckTime = now;
  triggerBackgroundCloudSync(false, false).catch(() => {});
}

async function triggerBackgroundCloudSync(forceFull = false, forceDeltaCheck = false): Promise<void> {
  if (isSyncingToCloud) {
    hasPendingCloudSync = true;
    return;
  }

  isSyncingToCloud = true;
  hasPendingCloudSync = false;

  try {
    await runCloudSyncInternal(forceFull, forceDeltaCheck);
  } catch (err) {
    console.error('[Cloud Sync Queue] Background cloud sync execution failed:', err);
  } finally {
    isSyncingToCloud = false;
    if (hasPendingCloudSync) {
      setTimeout(() => {
        triggerBackgroundCloudSync().catch(console.error);
      }, 1000); // 1s cool-down to batch successive quick updates
    }
  }
}

async function runCloudSyncInternal(forceFull = false, forceDeltaCheck = false): Promise<void> {
  if (!checkCloudStatus()) return;

  await initializeDatabase();

  // Always check cloud tombstones before flushing or merging so purged leads are never resurrected
  if (forceFull || lastCloudPurgeSyncTime === 0) {
    await syncPurgedLeadsFromCloud(true);
  }

  // First flush any queued offline/dirty leads immediately so they are never lost or shadowed
  if (dirtyLeadIds.size > 0) {
    await flushDirtyLeadsToFirestore();
  }

  let localLeads: Lead[] = [];
  if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
    localLeads = dbCache.leads.data;
  } else {
    localLeads = safeReadJsonSync<Lead[]>(DATA_FILE, []).filter(l => l && l.id && !purgedLeadIds.has(l.id));
  }
  if (localLeads.length === 0) return;

  const lastSyncedLeads: Lead[] = getSyncedLeadsCached().filter(l => l && l.id && !purgedLeadIds.has(l.id));

  try {
    const nowTime = Date.now();
    lastCloudSyncCheckTime = nowTime;
    // Only do a full 3,500+ collection scan if explicitly requested, baseline is missing, or delta detects a gap
    let doFullSync = forceFull || lastSyncedLeads.length === 0 || localLeads.length < 50;
    let cloudLeads: Lead[] = [];
    let pendingCloudSyncTimestamp = '';

    if (doFullSync) {
      console.log('[Firestore Background] Performing full sync of leads...');
      const syncSnap = await runWithTimeout(getDoc(doc(db, 'metadata', 'sync')), 8000).catch(() => null);
      const syncData = syncSnap && syncSnap.exists() ? syncSnap.data() : null;
      pendingCloudSyncTimestamp = syncData ? String(syncData?.leads || syncData?.lastUpdatedAt || '') : '';
      const snapshot = await runWithTimeout(getDocs(collection(db, 'leads')), 25000);
      snapshot.forEach(docSnap => {
        const cloudLead = docSnap.data() as Lead;
        if (cloudLead && cloudLead.id && !purgedLeadIds.has(cloudLead.id)) {
          cloudLeads.push(cloudLead);
        }
      });
      cloudLeads.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    } else {
      // 🛡️ Firestore Quota Shield: Check single metadata/sync document (1 document read)
      const syncDocRef = doc(db, 'metadata', 'sync');
      const syncSnap = await runWithTimeout(getDoc(syncDocRef), 8000).catch(() => null);
      const syncData = syncSnap && syncSnap.exists() ? syncSnap.data() : null;
      const cloudSyncTimestamp = syncData ? String(syncData?.leads || syncData?.lastUpdatedAt || '') : '';
      const cloudPurgedAt = syncData?.purgedLeadsAt ? String(syncData.purgedLeadsAt) : '';
      pendingCloudSyncTimestamp = cloudSyncTimestamp;

      if (cloudPurgedAt && cloudPurgedAt !== lastKnownCloudPurgeAt) {
        await syncPurgedLeadsFromCloud(true);
        lastKnownCloudPurgeAt = cloudPurgedAt;
        if (dbCache.leads && Array.isArray(dbCache.leads.data)) {
          localLeads = dbCache.leads.data;
        }
      }

      // Check if localLeads has any unsynced additions or updates before considering early return
      const syncedUpdatedMap = new Map<string, string>();
      lastSyncedLeads.forEach(l => {
        if (l && l.id && !purgedLeadIds.has(l.id)) syncedUpdatedMap.set(l.id, String(l.updatedAt || l.createdAt || ''));
      });
      const hasUnsyncedLocalChanges = dirtyLeadIds.size > 0 || localLeads.some(l => {
        if (!l || !l.id || purgedLeadIds.has(l.id)) return false;
        const prevTs = syncedUpdatedMap.get(l.id);
        const curTs = String(l.updatedAt || l.createdAt || '');
        return prevTs === undefined || prevTs !== curTs;
      });

      // If cloud timestamp has not changed AND no local unsynced leads exist (and not forced Refresh), skip query!
      if (!forceFull && !forceDeltaCheck && !hasUnsyncedLocalChanges && cloudSyncTimestamp && cloudSyncTimestamp === lastReadLeadsTimestamp && lastSyncedLeads.length > 0) {
        lastFullLeadsSyncTime = nowTime;
        return;
      }

      // Derive watermark from freshest timestamp in lastSyncedLeads (with 60s clock-skew overlap)
      // so we read ONLY leads that actually changed instead of 300 docs on every active sync!
      let maxSyncedTs = '';
      for (const sl of lastSyncedLeads) {
        const ts = String(sl.updatedAt || sl.createdAt || '');
        if (ts > maxSyncedTs) maxSyncedTs = ts;
      }
      const effectiveWatermark = maxSyncedTs || lastReadLeadsTimestamp;
      const watermarkMs = effectiveWatermark ? new Date(effectiveWatermark).getTime() : 0;
      const useIncrementalRangeQuery = watermarkMs > 0 && !Number.isNaN(watermarkMs);
      const safeQuerySinceIso = useIncrementalRangeQuery
        ? new Date(Math.max(0, watermarkMs - 60000)).toISOString()
        : '';

      const q = useIncrementalRangeQuery
        ? query(
            collection(db, 'leads'),
            where('updatedAt', '>', safeQuerySinceIso),
            orderBy('updatedAt', 'asc'),
            limit(300)
          )
        : query(
            collection(db, 'leads'),
            orderBy('updatedAt', 'desc'),
            limit(300)
          );

      const snapshot = await runWithTimeout(getDocs(q), 15000);
      const deltaLeads: Lead[] = [];
      let oldestDeltaUpdatedAt = '';
      snapshot.forEach(docSnap => {
        const cloudLead = docSnap.data() as Lead;
        if (cloudLead && cloudLead.id && !purgedLeadIds.has(cloudLead.id)) {
          deltaLeads.push(cloudLead);
          const ts = String(cloudLead.updatedAt || '');
          if (ts && (!oldestDeltaUpdatedAt || ts < oldestDeltaUpdatedAt)) {
            oldestDeltaUpdatedAt = ts;
          }
        }
      });

      // Short-circuit: if incremental query returned 0 updated docs and no unsynced local edits exist,
      // skip rewriting local disk cache or bumping databaseVersion.
      if (snapshot.size === 0 && !hasUnsyncedLocalChanges && !doFullSync) {
        lastFullLeadsSyncTime = nowTime;
        if (cloudSyncTimestamp) {
          lastReadLeadsTimestamp = cloudSyncTimestamp;
        }
        return;
      }

      // Safety fallback: if 300 docs came back (meaning >=300 leads changed since our watermark),
      // upgrade to a full scan so zero leads are ever missed.
      if (
        snapshot.size >= 300 &&
        (useIncrementalRangeQuery || !effectiveWatermark || (oldestDeltaUpdatedAt && oldestDeltaUpdatedAt > effectiveWatermark))
      ) {
        console.log('[Firestore Background] Delta window saturated (>=300 updates since last sync); upgrading to full scan...');
        doFullSync = true;
        const fullSnap = await runWithTimeout(getDocs(collection(db, 'leads')), 25000);
        const fullLeads: Lead[] = [];
        fullSnap.forEach(docSnap => {
          const cloudLead = docSnap.data() as Lead;
          if (cloudLead && cloudLead.id && !purgedLeadIds.has(cloudLead.id)) {
            fullLeads.push(cloudLead);
          }
        });
        fullLeads.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
        cloudLeads = fullLeads;
      } else {
        const reconstructedMap = new Map<string, Lead>();
        lastSyncedLeads.forEach(l => {
          if (l && l.id && !purgedLeadIds.has(l.id)) reconstructedMap.set(l.id, l);
        });
        // Do NOT seed from localLeads — only merge confirmed cloud records (lastSyncedLeads + deltaLeads)
        // so any new/modified local lead is detected by syncAndMergeLeadsList and pushed via pendingUpload.
        deltaLeads.forEach(c => {
          if (c && c.id && !purgedLeadIds.has(c.id)) reconstructedMap.set(c.id, c);
        });
        cloudLeads = Array.from(reconstructedMap.values());
      }
    }

    let uploadedPendingCount = 0;
    let uploadSucceeded = true;

    if (cloudLeads.length > 0) {
      const pendingUpload = await dbMutex.run(async () => {
        // Re-read freshest localLeads inside mutex so concurrent addLead/updateSingleLead writes are never clobbered
        const latestLocalLeads: Lead[] =
          dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0
            ? dbCache.leads.data
            : safeReadJsonSync<Lead[]>(DATA_FILE, []);

        const mergeResult = syncAndMergeLeadsList(latestLocalLeads, cloudLeads, lastSyncedLeads, doFullSync);
        const finalLeads = mergeResult.mergedLeads;

        const normalized = normalizeLeadsMediaUrls(finalLeads);
        dbCache.leads = { data: normalized, timestamp: Date.now() };
        scheduleLeadsDiskPersistence(normalized);
        incrementDatabaseVersion();
        return { pending: mergeResult.pendingUpload, finalLeads: normalized };
      });

      // Only advance sync watermarks AFTER dbCache.leads has been safely updated inside the mutex
      lastFullLeadsSyncTime = nowTime;
      if (pendingCloudSyncTimestamp) {
        lastReadLeadsTimestamp = pendingCloudSyncTimestamp;
      }

      // Push pending uploads in chunks of 50 with rate-limiting
      if (pendingUpload.pending.length > 0) {
        console.log(`[Firestore Background] Uploading ${pendingUpload.pending.length} pending leads...`);
        markLeadsDirtyBulk(pendingUpload.pending.map(l => l.id));
        const CHUNK_SIZE = 50;
        try {
          for (let i = 0; i < pendingUpload.pending.length; i += CHUNK_SIZE) {
            const chunk = pendingUpload.pending.slice(i, i + CHUNK_SIZE);
            const batch = writeBatch(db);
            chunk.forEach(l => {
              const docRef = doc(db, 'leads', l.id);
              batch.set(docRef, sanitizeLeadForFirestore(l), { merge: true });
            });
            await runWithTimeout(batch.commit(), 15000);
            clearLeadsDirtyBulk(chunk.map(l => l.id));
            uploadedPendingCount += chunk.length;
            if (i + CHUNK_SIZE < pendingUpload.pending.length) {
              await new Promise(r => setTimeout(r, 200));
            }
          }
        } catch (uploadErr: any) {
          uploadSucceeded = false;
          console.warn('[Firestore Background] Pending upload interrupted; dirty leads retained for retry:', uploadErr?.message || uploadErr);
          handleCloudError('Background Pending Upload', uploadErr);
        }
      }

      // Only mark DATA_FILE_SYNCED after pending uploads actually committed to Firestore
      if (uploadSucceeded) {
        setSyncedLeadsSnapshot(pendingUpload.finalLeads);
      }

      // Repair any corrupted international +91 numbers newly pulled from Cloud Firestore
      healCorruptedInternationalPhones().catch(() => {});
    } else {
      lastFullLeadsSyncTime = nowTime;
      if (pendingCloudSyncTimestamp) {
        lastReadLeadsTimestamp = pendingCloudSyncTimestamp;
      }
      // Delta query found 0 new updates in cloud - database is already synchronized!
      console.log('[Firestore Background] Cloud leads are fully up to date.');
    }

    // Only bump metadata/sync when THIS server actually uploaded new/updated leads to Firestore.
    // Avoids unnecessary writes and cross-container timestamp ping-pong between Dev and Live.
    if (uploadedPendingCount > 0 && uploadSucceeded) {
      const newTimestamp = await markDatabaseUpdated('leads');
      if (newTimestamp) {
        lastReadLeadsTimestamp = newTimestamp;
      }
    }
  } catch (err: any) {
    console.warn('[Firestore Background] Error during background cloud sync:', err?.message || err);
    handleCloudError('Background Cloud Sync', err);
  }
}

// Save all leads using non-clobbering merge protection + dirty-lead tracking + synchronous Firestore flush
async function saveLeadsInternal(leads: Lead[]): Promise<void> {
  await initializeDatabase();

  const previousLeads: Lead[] =
    dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0
      ? dbCache.leads.data
      : safeReadJsonSync<Lead[]>(DATA_FILE, []);
  const prevMap = new Map<string, Lead>();
  previousLeads.forEach(l => {
    if (l && l.id) prevMap.set(l.id, l);
  });

  const normalizedIncoming = normalizeLeadsMediaUrls(
    leads.filter(l => l && l.id && !purgedLeadIds.has(l.id))
  );
  const protectedLeads: Lead[] = normalizedIncoming.map(inc => {
    if (!inc || !inc.id) return inc;
    const prev = prevMap.get(inc.id);
    if (!prev) return inc;
    const prevTime = new Date(prev.updatedAt || prev.createdAt || 0).getTime();
    const incTime = new Date(inc.updatedAt || inc.createdAt || 0).getTime();
    const baseMerged = prevTime > incTime ? mergeLeadProfiles(inc, prev) : mergeLeadProfiles(prev, inc);
    baseMerged.messages = mergeMessagesList(inc.messages || [], prev.messages || []);
    baseMerged.timeline = mergeTimelineList(inc.timeline || [], prev.timeline || []);
    baseMerged.tasks = mergeTasksList(inc.tasks || [], prev.tasks || []);
    baseMerged.coordinatorHistory = mergeCoordinatorHistory(inc.coordinatorHistory || [], prev.coordinatorHistory || []);
    baseMerged.stageHistory = mergeStageHistory(inc.stageHistory || [], prev.stageHistory || []);
    baseMerged.tags = mergeTagsList(inc.tags || [], prev.tags || []);
    return enforceStrictLeadPreservation(prev, baseMerged, { source: 'saveLeadsInternal' });
  });

  const syncedList = getSyncedLeadsCached();
  const syncedMap = new Map<string, string>();
  syncedList.forEach(l => {
    if (l && l.id) syncedMap.set(l.id, String(l.updatedAt || l.createdAt || ''));
  });

  const changedLeads: Lead[] = [];
  let hasCriticalChange = false;
  protectedLeads.forEach(l => {
    if (!l || !l.id) return;
    const prev = prevMap.get(l.id);
    const curTs = String(l.updatedAt || l.createdAt || '');
    const syncedTs = syncedMap.get(l.id);
    const prevTs = prev ? String(prev.updatedAt || prev.createdAt || '') : undefined;
    if (prevTs !== curTs || syncedTs !== curTs) {
      changedLeads.push(l);
      if (!prev || hasCriticalLeadFieldChange(prev, l)) hasCriticalChange = true;
    }
  });
  if (changedLeads.length > 0) {
    markLeadsDirtyBulk(changedLeads.map(l => l.id));
  }

  // Update in-memory cache immediately so local changes are instantly reflected on reads
  dbCache.leads = { data: protectedLeads, timestamp: Date.now() };
  incrementDatabaseVersion();

  // Persist asynchronously to disk (flush immediately if any critical field changed)
  scheduleLeadsDiskPersistence(protectedLeads);
  if (hasCriticalChange) flushLeadsDiskPersistence();

  if (db && changedLeads.length > 0 && changedLeads.length <= 150) {
    try {
      const CHUNK_SIZE = 75;
      for (let i = 0; i < changedLeads.length; i += CHUNK_SIZE) {
        const chunk = changedLeads.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        chunk.forEach(l => {
          batch.set(doc(db, 'leads', l.id), sanitizeLeadForFirestore(l), { merge: true });
        });
        await runWithTimeout(batch.commit(), 15000);
        clearLeadsDirtyBulk(chunk.map(l => l.id));
      }
      setSyncedLeadsSnapshot(protectedLeads);
      markDatabaseUpdated('leads')
        .then(ts => { if (ts) lastReadLeadsTimestamp = ts; })
        .catch(() => {});
    } catch (err: any) {
      console.warn('[saveLeadsInternal] Batch Firestore commit deferred to dirty queue:', err?.message || err);
      handleCloudError('saveLeadsInternal', err);
      hasPendingCloudSync = true;
    }
  } else if (checkCloudStatus()) {
    triggerBackgroundCloudSync().catch(err => {
      console.error('[Cloud Sync Queue] Failed to trigger background cloud sync:', err);
    });
  } else {
    hasPendingCloudSync = true;
  }
}

export interface UpdateLeadOptions {
  allowDeferredSync?: boolean;
  skipRemotePull?: boolean;
  allowExplicitUnassign?: boolean;
  allowExplicitClearFields?: string[];
  allowExplicitStageReset?: boolean;
  patchFields?: Array<keyof Lead>;
  auditMeta?: {
    actor?: string;
    sourceView?: string;
  };
}

// Atomically update a single lead with per-lead lock, 750 KB size guard, non-blocking disk & audit trail, and verified Firestore commit
export async function updateSingleLead(
  id: string,
  updater: (current: Lead) => Lead | Promise<Lead>,
  options: UpdateLeadOptions = {}
): Promise<Lead | null> {
  return runWithLeadLock(id, async () => {
    await initializeDatabase();

    let leads: Lead[] = [];
    if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
      leads = dbCache.leads.data;
    } else {
      leads = safeReadJsonSync<Lead[]>(DATA_FILE, []);
      dbCache.leads = { data: leads, timestamp: Date.now() };
    }

    let idx = leads.findIndex(l => l.id === id);

    // Pull latest remote version from Firestore only when not explicitly skipped (tight 1200ms timeout)
    let remoteLead: Lead | null = null;
    if (db && !options.skipRemotePull && !dirtyLeadIds.has(id)) {
      try {
        const docRef = doc(db, 'leads', id);
        const snap = await runWithTimeout(getDoc(docRef), 1200);
        if (snap.exists()) {
          remoteLead = normalizeSingleLeadMediaUrls(snap.data() as Lead) as Lead;
        }
      } catch (e: any) {
        // Non-fatal: continue immediately with local cached copy if remote read is slow
      }
    }

    // Re-read live array reference after await
    const liveLeadsAfterRead = (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0)
      ? dbCache.leads.data
      : leads;
    idx = liveLeadsAfterRead.findIndex(l => l.id === id);

    if (idx === -1) {
      if (remoteLead) {
        liveLeadsAfterRead.push(remoteLead);
        idx = liveLeadsAfterRead.length - 1;
      } else {
        return null;
      }
    }

    let baseLead = liveLeadsAfterRead[idx];
    if (remoteLead) {
      const localTime = new Date(baseLead.updatedAt || baseLead.createdAt || 0).getTime();
      const remoteTime = new Date(remoteLead.updatedAt || remoteLead.createdAt || 0).getTime();
      const isLocalDirty = dirtyLeadIds.has(id);
      const useRemoteAsNewer = !isLocalDirty && remoteTime >= localTime;
      const merged = useRemoteAsNewer
        ? mergeLeadProfiles(baseLead, remoteLead)
        : mergeLeadProfiles(remoteLead, baseLead);
      merged.messages = mergeMessagesList(remoteLead.messages || [], baseLead.messages || []);
      merged.timeline = mergeTimelineList(remoteLead.timeline || [], baseLead.timeline || []);
      merged.tasks = mergeTasksList(remoteLead.tasks || [], baseLead.tasks || []);
      merged.coordinatorHistory = mergeCoordinatorHistory(remoteLead.coordinatorHistory || [], baseLead.coordinatorHistory || []);
      merged.stageHistory = mergeStageHistory(remoteLead.stageHistory || [], baseLead.stageHistory || []);
      merged.tags = mergeTagsList(remoteLead.tags || [], baseLead.tags || []);
      if (baseLead.autoReplySent || remoteLead.autoReplySent) merged.autoReplySent = true;
      if (baseLead.isDeleted || remoteLead.isDeleted) merged.isDeleted = true;
      if (baseLead.hasArchivedHistory || remoteLead.hasArchivedHistory) merged.hasArchivedHistory = true;
      baseLead = enforceStrictLeadPreservation(baseLead, merged, { source: 'updateSingleLead(remoteMerge)' });
    }

    const prevUpdatedMs = new Date(baseLead.updatedAt || baseLead.createdAt || 0).getTime() || 0;
    const rawUpdatedLead = await updater({ ...baseLead });
    const preservationOpts: LeadPreservationOptions = {
      allowExplicitUnassign: options.allowExplicitUnassign,
      allowExplicitClearFields: options.allowExplicitClearFields,
      allowExplicitStageReset: options.allowExplicitStageReset,
      source: options.auditMeta?.sourceView || 'updateSingleLead'
    };
    let protectedLead = enforceStrictLeadPreservation(baseLead, rawUpdatedLead, preservationOpts);
    if (remoteLead) {
      protectedLead = enforceStrictLeadPreservation(remoteLead, protectedLead, preservationOpts);
    }
    const nextMs = Math.max(Date.now(), prevUpdatedMs + 1);
    protectedLead.updatedAt = new Date(nextMs).toISOString();

    const normalizedPreBudget = normalizeSingleLeadMediaUrls(protectedLead) as Lead;
    const normalized = await enforceLeadDocSizeBudget(normalizedPreBudget);
    const isCriticalChange = hasCriticalLeadFieldChange(baseLead, normalized);

    // 1. Update live in-memory cache immediately so all concurrent reads see this change in < 1ms
    const currentCacheLeads = (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0)
      ? dbCache.leads.data
      : liveLeadsAfterRead;
    const liveIdx = currentCacheLeads.findIndex(l => l.id === id);
    if (liveIdx !== -1) {
      currentCacheLeads[liveIdx] = normalized;
    } else {
      currentCacheLeads.unshift(normalized);
    }
    dbCache.leads = { data: currentCacheLeads, timestamp: Date.now() };
    incrementDatabaseVersion(id);

    // 2. Schedule async debounced disk persistence + flush immediately on critical edits (assignments/remarks/stage/intake/serial)
    scheduleLeadsDiskPersistence(currentCacheLeads);
    if (isCriticalChange) flushLeadsDiskPersistence();
    markLeadDirty(id);

    // 3. Commit directly to Firestore (use minimal field patch when patchFields is specified so read/message writes cannot clobber assignments/remarks)
    if (db && (!options.allowDeferredSync || checkCloudStatus())) {
      const maxAttempts = options.allowDeferredSync ? 1 : 2;
      let lastCloudErr: any = null;
      let firestorePayload: any;
      if (options.patchFields && options.patchFields.length > 0) {
        const partial: Record<string, any> = { updatedAt: normalized.updatedAt };
        for (const field of options.patchFields) {
          if (normalized[field] !== undefined) {
            if (field === 'phone') {
              partial[field] = String(normalized[field] || '').slice(0, 50);
            } else if (field === 'name') {
              partial[field] = String(normalized[field] || 'Unnamed Candidate').slice(0, 200);
            } else {
              partial[field] = normalized[field];
            }
          }
        }
        if (normalized.hasArchivedHistory && !baseLead.hasArchivedHistory) {
          partial.hasArchivedHistory = true;
        }
        firestorePayload = cleanForFirestore(partial);
      } else {
        firestorePayload = sanitizeLeadForFirestore(normalized);
      }
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const docRef = doc(db, 'leads', id);
          await runWithTimeout(setDoc(docRef, firestorePayload, { merge: true }), 15000);
          clearLeadDirty(id);
          lastCloudErr = null;
          cloudSyncEnabled = true;
          cloudErrorCount = 0;
          quotaLimitExceeded = false;
          break;
        } catch (err: any) {
          lastCloudErr = err;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, 350));
          }
        }
      }

      if (lastCloudErr) {
        logFirestoreDiagnostic(lastCloudErr, OperationType.WRITE, `leads/${id}`);
        handleCloudError(`updateSingleLead(${id})`, lastCloudErr);
        console.warn(`[Firestore Client] Single lead sync for ${id} queued in dirty_leads.json:`, lastCloudErr?.message || lastCloudErr);
        if (!options.allowDeferredSync) {
          throw new Error(`Cloud save failed (${lastCloudErr?.message || 'connection busy'}). Your changes were not confirmed saved to cloud — please click Save again.`);
        }
      } else {
        upsertSyncedLeadsSnapshot([normalized]);

        markDatabaseUpdated('leads')
          .then(ts => {
            if (ts) lastReadLeadsTimestamp = ts;
          })
          .catch(() => {});

        if (dirtyLeadIds.size > 0 && !isFlushingDirtyLeads) {
          flushDirtyLeadsToFirestore().catch(() => {});
        }
      }
    }

    // 4. Write local immutable audit ledger synchronously (<1ms) & commit to Firestore in background
    const auditActor = options.auditMeta?.actor || normalized.assignedTo || 'System';
    const auditSource = options.auditMeta?.sourceView || 'crm';
    writeLeadAuditEntries(baseLead, normalized, auditActor, auditSource).catch(() => {});

    return normalized;
  });
}

// Atomically update multiple matching leads inside dbMutex without clobbering untouched leads or stalling on disk I/O
export async function updateMultipleLeads(
  matcher: string[] | ((lead: Lead) => boolean),
  mutator: (current: Lead) => Lead | null | undefined,
  options: {
    allowDeferredSync?: boolean;
    allowExplicitUnassign?: boolean;
    allowExplicitClearFields?: string[];
    allowExplicitStageReset?: boolean;
    auditMeta?: { actor?: string; sourceView?: string };
  } = {}
): Promise<Lead[]> {
  return dbMutex.run(async () => {
    await initializeDatabase();

    let leads: Lead[] = [];
    if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
      leads = dbCache.leads.data;
    } else {
      leads = safeReadJsonSync<Lead[]>(DATA_FILE, []);
    }

    const idSet = Array.isArray(matcher) ? new Set(matcher.map(String)) : null;
    const isMatch = idSet ? (l: Lead) => idSet.has(l.id) : (matcher as (lead: Lead) => boolean);

    const modifiedPairs: Array<{ prev: Lead; next: Lead }> = [];
    const modifiedLeads: Lead[] = [];
    const nowBase = Date.now();
    let hasCriticalChange = false;

    for (let i = 0; i < leads.length; i++) {
      const current = leads[i];
      if (!current || !isMatch(current)) continue;
      const prevSnapshot = { ...current };
      const mutated = mutator({ ...current });
      if (!mutated) continue;
      const protectedLead = enforceStrictLeadPreservation(prevSnapshot, mutated, {
        allowExplicitUnassign: options.allowExplicitUnassign,
        allowExplicitClearFields: options.allowExplicitClearFields,
        allowExplicitStageReset: options.allowExplicitStageReset,
        source: options.auditMeta?.sourceView || 'updateMultipleLeads'
      });
      const prevMs = new Date(current.updatedAt || current.createdAt || 0).getTime() || 0;
      protectedLead.updatedAt = new Date(Math.max(nowBase, prevMs + 1)).toISOString();
      const normalizedPreBudget = normalizeSingleLeadMediaUrls(protectedLead) as Lead;
      const normalized = await enforceLeadDocSizeBudget(normalizedPreBudget);
      if (hasCriticalLeadFieldChange(prevSnapshot, normalized)) hasCriticalChange = true;
      leads[i] = normalized;
      modifiedLeads.push(normalized);
      modifiedPairs.push({ prev: prevSnapshot, next: normalized });
    }

    if (modifiedLeads.length === 0) return [];

    markLeadsDirtyBulk(modifiedLeads.map(l => l.id));

    dbCache.leads = { data: leads, timestamp: Date.now() };
    if (modifiedLeads.length <= 25) {
      modifiedLeads.forEach(l => incrementDatabaseVersion(l.id));
    } else {
      incrementDatabaseVersion();
    }
    scheduleLeadsDiskPersistence(leads);
    if (hasCriticalChange) flushLeadsDiskPersistence();

    if (db && (!options.allowDeferredSync || checkCloudStatus())) {
      try {
        const CHUNK_SIZE = 100;
        const chunks: Lead[][] = [];
        for (let i = 0; i < modifiedLeads.length; i += CHUNK_SIZE) {
          chunks.push(modifiedLeads.slice(i, i + CHUNK_SIZE));
        }

        // Execute up to 3 Firestore batch commits concurrently for fast bulk assignment
        const CONCURRENCY = 3;
        for (let i = 0; i < chunks.length; i += CONCURRENCY) {
          const batchSlice = chunks.slice(i, i + CONCURRENCY);
          await Promise.all(
            batchSlice.map(async (chunk) => {
              const batch = writeBatch(db);
              chunk.forEach(l => {
                batch.set(doc(db, 'leads', l.id), sanitizeLeadForFirestore(l), { merge: true });
              });
              await runWithTimeout(batch.commit(), 15000);
              clearLeadsDirtyBulk(chunk.map(l => l.id));
            })
          );
        }

        upsertSyncedLeadsSnapshot(modifiedLeads);

        markDatabaseUpdated('leads')
          .then(ts => { if (ts) lastReadLeadsTimestamp = ts; })
          .catch(() => {});
      } catch (err: any) {
        handleCloudError('updateMultipleLeads', err);
        console.warn('[Firestore Client] Batch update queued in dirty_leads.json:', err?.message || err);
        if (!options.allowDeferredSync) {
          throw new Error(`Cloud batch save failed (${err?.message || 'connection busy'}). Please retry.`);
        }
      }
    }

    if (options.auditMeta) {
      const allAuditEntries: LeadAuditEntry[] = [];
      for (const pair of modifiedPairs) {
        const actor = options.auditMeta.actor || pair.next.assignedTo || 'System';
        const sourceView = options.auditMeta.sourceView || 'batch_update';
        allAuditEntries.push(...buildLeadAuditEntries(pair.prev, pair.next, actor, sourceView));
      }
      commitAuditEntriesInBackground(allAuditEntries);
    }

    return modifiedLeads;
  });
}

export async function permanentlyDeleteLead(
  id: string,
  auditMeta: { actor?: string; sourceView?: string; reason?: string } = {}
): Promise<{ deletedId: string; leadSnapshot: Partial<Lead> | null }> {
  const cleanId = String(id || '').trim();
  if (!cleanId) {
    throw new Error('Invalid lead ID.');
  }

  return runWithLeadLock(cleanId, async () => {
    await initializeDatabase();

    const currentLeads: Lead[] =
      dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0
        ? dbCache.leads.data
        : safeReadJsonSync<Lead[]>(DATA_FILE, []);
    const existingLead = currentLeads.find(l => l && l.id === cleanId) || null;

    // 1. Delete Cloud Firestore subcollection archives + main lead document first
    if (db) {
      try {
        const archivesSnap = await runWithTimeout(getDocs(collection(db, 'leads', cleanId, 'archives')), 10000);
        if (!archivesSnap.empty) {
          const archiveDocs = archivesSnap.docs;
          for (let i = 0; i < archiveDocs.length; i += 200) {
            const batch = writeBatch(db);
            archiveDocs.slice(i, i + 200).forEach(d => batch.delete(d.ref));
            await runWithTimeout(batch.commit(), 12000);
          }
        }
        await runWithTimeout(deleteDoc(doc(db, 'leads', cleanId)), 12000);
        cloudSyncEnabled = true;
        cloudErrorCount = 0;
        quotaLimitExceeded = false;
      } catch (err: any) {
        logFirestoreDiagnostic(err, OperationType.DELETE, `leads/${cleanId}`);
        handleCloudError(`permanentlyDeleteLead(${cleanId})`, err);
        throw new Error(`Cloud permanent delete failed (${err?.message || 'connection busy'}). Please retry.`);
      }
    }

    // 2. Persist tombstone to Cloud Firestore metadata/purged_leads BEFORE updating local caches so no instance can resurrect it
    await persistPurgedLeadToCloud(cleanId);

    // 3. Remove local archive chunk file if it exists
    try {
      const localArchPath = getLocalArchivePath(cleanId);
      if (fs.existsSync(localArchPath)) {
        fs.unlinkSync(localArchPath);
      }
    } catch {}

    // 4. Synchronously purge from RAM caches, baseline synced snapshot, dirty queue & record tombstone
    await dbMutex.run(async () => {
      purgedLeadIds.add(cleanId);
      persistPurgedLeadIds();

      if (dirtyLeadIds.delete(cleanId)) {
        persistDirtyLeadIds();
      }

      const liveLeads: Lead[] =
        dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0
          ? dbCache.leads.data
          : safeReadJsonSync<Lead[]>(DATA_FILE, []);
      const filteredLeads = liveLeads.filter(l => l && l.id !== cleanId);
      dbCache.leads = { data: filteredLeads, timestamp: Date.now() };
      incrementDatabaseVersion(cleanId);
      scheduleLeadsDiskPersistence(filteredLeads);

      const syncedList = getSyncedLeadsCached();
      if (syncedList.some(l => l && l.id === cleanId)) {
        syncedLeadsCache = syncedList.filter(l => l && l.id !== cleanId);
        syncedLeadsIndexMap = rebuildSyncedIndexMap(syncedLeadsCache);
        scheduleSyncedLeadsDiskPersistence();
      }
    });

    // 5. Signal metadata timestamp and record compact audit entry in background
    markDatabaseUpdated('leads')
      .then(ts => { if (ts) lastReadLeadsTimestamp = ts; })
      .catch(() => {});

    const reasonText = String(auditMeta.reason || 'Deleted unneeded/bad WhatsApp enquiry').trim();
    commitAuditEntriesInBackground([
      sanitizeAuditEntryForFirestore({
        id: `audit_${Date.now()}_permdel_${Math.random().toString(36).slice(2, 7)}`,
        leadId: cleanId,
        phone: existingLead?.phone || '',
        candidateName: existingLead?.name || 'Deleted Enquiry',
        field: 'permanentDelete',
        previousValue: existingLead ? `${existingLead.serialNo || cleanId} (${existingLead.stage || 'new'})` : cleanId,
        newValue: reasonText,
        actor: auditMeta.actor || 'Administrator',
        sourceView: auditMeta.sourceView || 'whatsapp_intake_delete',
        timestamp: new Date().toISOString()
      })
    ]);

    return {
      deletedId: cleanId,
      leadSnapshot: existingLead
        ? {
            id: existingLead.id,
            name: existingLead.name,
            phone: existingLead.phone,
            serialNo: existingLead.serialNo
          }
        : null
    };
  });
}

export async function getLeads(forceRefresh = false): Promise<Lead[]> {
  return getLeadsInternal(forceRefresh);
}

export function clearLeadsCache(): void {
  dbCache.leads = null;
  lastFullLeadsSyncTime = 0;
  lastReadLeadsTimestamp = '';
}

export async function saveLeads(leads: Lead[]): Promise<void> {
  return dbMutex.run(() => saveLeadsInternal(leads));
}

// Add custom lead and synchronously persist it directly to Firestore so it survives Republish/restarts
export async function addLead(
  lead: Lead,
  options: { allowDeferredSync?: boolean; auditMeta?: { actor?: string; sourceView?: string } } = {}
): Promise<void> {
  await dbMutex.run(async () => {
    await initializeDatabase();

    let leads: Lead[] = [];
    if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
      leads = [...dbCache.leads.data];
    } else {
      leads = safeReadJsonSync<Lead[]>(DATA_FILE, []);
    }

    const normalizedPreBudget = normalizeSingleLeadMediaUrls(lead) as Lead;
    const normalized = await enforceLeadDocSizeBudget(normalizedPreBudget);
    const existingIdx = leads.findIndex(l => l.id === normalized.id);
    if (existingIdx !== -1) {
      leads[existingIdx] = normalized;
    } else {
      leads.unshift(normalized);
    }

    dbCache.leads = { data: leads, timestamp: Date.now() };
    incrementDatabaseVersion(normalized.id);
    scheduleLeadsDiskPersistence(leads);

    markLeadDirty(normalized.id);
    if (db && (!options.allowDeferredSync || checkCloudStatus())) {
      const maxAttempts = options.allowDeferredSync ? 1 : 2;
      let lastErr: any = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const docRef = doc(db, 'leads', normalized.id);
          await runWithTimeout(setDoc(docRef, sanitizeLeadForFirestore(normalized), { merge: true }), 15000);
          clearLeadDirty(normalized.id);
          lastErr = null;
          cloudSyncEnabled = true;
          cloudErrorCount = 0;
          quotaLimitExceeded = false;
          break;
        } catch (err: any) {
          lastErr = err;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, 350));
          }
        }
      }

      if (lastErr) {
        logFirestoreDiagnostic(lastErr, OperationType.CREATE, `leads/${normalized.id}`);
        console.error(`[Firestore Client] Immediate cloud write failed for new lead ${normalized.id} (queued for retry):`, lastErr?.message || lastErr);
        handleCloudError(`addLead(${normalized.id})`, lastErr);
        if (!options.allowDeferredSync) {
          throw new Error(`Cloud save failed (${lastErr?.message || 'connection busy'}). Please retry.`);
        }
      } else {
        upsertSyncedLeadsSnapshot([normalized]);

        markDatabaseUpdated('leads')
          .then(ts => { if (ts) lastReadLeadsTimestamp = ts; })
          .catch(() => {});
        console.log(`[Firestore Client] Persisted new lead ${normalized.id} (${normalized.name}) directly to Firestore.`);
      }
    }

    writeLeadAuditEntries(
      null,
      normalized,
      options.auditMeta?.actor || normalized.assignedTo || 'System',
      options.auditMeta?.sourceView || 'lead_create'
    ).catch(() => {});
  });
}

// Atomically add a new inbound lead OR merge into an existing active lead matching the same phone (inside dbMutex)
async function findMatchingLeadInFirestoreByPhone(phoneStr: string): Promise<Lead | null> {
  if (!db || !checkCloudStatus() || !phoneStr) return null;
  const variantSet = new Set<string>();
  const parts = String(phoneStr).split(/[,;/|\n]+/);
  for (const part of parts) {
    const rawDigits = part.replace(/\D/g, '');
    if (rawDigits.length < 7) continue;
    variantSet.add(rawDigits);
    variantSet.add(`+${rawDigits}`);
    if (rawDigits.length >= 10) {
      const last10 = rawDigits.slice(-10);
      variantSet.add(last10);
      variantSet.add(`0${last10}`);
      variantSet.add(`91${last10}`);
      variantSet.add(`+91${last10}`);
      variantSet.add(`+91 ${last10}`);
    }
  }
  const variants = Array.from(variantSet).slice(0, 10);
  if (variants.length === 0) return null;

  try {
    const q = query(collection(db, 'leads'), where('phone', 'in', variants), limit(10));
    const snap = await runWithTimeout(getDocs(q), 6000);
    if (snap.empty) return null;
    const candidates: Lead[] = [];
    snap.forEach(docSnap => {
      const d = docSnap.data() as Lead;
      if (d && d.id && !d.isDeleted && !purgedLeadIds.has(d.id)) {
        candidates.push({ ...d, id: docSnap.id });
      }
    });
    if (candidates.length === 0) return null;
    return findBestMatchingLeadByPhone(candidates, phoneStr);
  } catch (err: any) {
    console.warn('[Firestore Phone Guard] Phone lookup skipped:', err?.message || err);
    return null;
  }
}

export async function addOrMergeInboundLead(
  lead: Lead,
  options: { allowDeferredSync?: boolean; auditMeta?: { actor?: string; sourceView?: string } } = {}
): Promise<{ lead: Lead; merged: boolean }> {
  return dbMutex.run(async () => {
    await initializeDatabase();

    let leads: Lead[] = [];
    if (dbCache.leads && Array.isArray(dbCache.leads.data) && dbCache.leads.data.length > 0) {
      leads = [...dbCache.leads.data];
    } else {
      leads = safeReadJsonSync<Lead[]>(DATA_FILE, []);
    }

    const phoneLookup = [lead.phone, lead.alternateNo].filter(Boolean).join(',');
    let existingByPhone = !lead.isDeleted && phoneLookup
      ? findBestMatchingLeadByPhone(leads, phoneLookup)
      : null;

    // Cross-container duplicate shield: if not in local RAM cache, check Firestore by phone
    // (single-field 'in' query, 0-2 doc reads) BEFORE ever creating a brand-new CONTACT_* doc.
    if (!existingByPhone && !lead.isDeleted && phoneLookup && checkCloudStatus()) {
      const cloudMatch = await findMatchingLeadInFirestoreByPhone(phoneLookup);
      if (cloudMatch) {
        existingByPhone = cloudMatch;
        console.log(`[Firestore Phone Guard] Prevented duplicate split! Matched existing cloud lead ${cloudMatch.id} (${cloudMatch.serialNo || 'no-serial'}, assigned=${cloudMatch.assignedTo || 'unassigned'}).`);
      }
    }

    let finalLead: Lead;
    let wasMerged = false;
    let prevForAudit: Lead | null = null;

    if (existingByPhone) {
      wasMerged = true;
      prevForAudit = { ...existingByPhone };
      const merged = mergeLeadProfiles(lead, existingByPhone);
      merged.messages = mergeMessagesList(existingByPhone.messages || [], lead.messages || []);
      merged.timeline = mergeTimelineList(existingByPhone.timeline || [], lead.timeline || []);
      merged.tasks = mergeTasksList(existingByPhone.tasks || [], lead.tasks || []);

      // If existing master had a generic WhatsApp placeholder name and inbound has a real name, upgrade it
      const existingNameLower = String(existingByPhone.name || '').trim().toLowerCase();
      const incomingName = String(lead.name || '').trim();
      const isExistingGeneric =
        !existingNameLower ||
        existingNameLower.startsWith('whatsapp lead') ||
        existingNameLower === 'whatsapp contact' ||
        existingNameLower === 'unnamed candidate';
      const isIncomingGeneric =
        !incomingName ||
        incomingName.toLowerCase().startsWith('whatsapp lead') ||
        incomingName.toLowerCase() === 'whatsapp contact' ||
        incomingName.toLowerCase() === 'unnamed candidate';
      if (isExistingGeneric && !isIncomingGeneric) {
        merged.name = incomingName;
      }

      // Deduplicate tags case-insensitively while preserving master tags
      const tagMap = new Map<string, string>();
      [...(existingByPhone.tags || []), ...(lead.tags || [])].forEach(t => {
        const clean = String(t || '').trim();
        if (clean && !tagMap.has(clean.toLowerCase())) {
          tagMap.set(clean.toLowerCase(), clean);
        }
      });
      merged.tags = Array.from(tagMap.values());

      // Preserve original id, serialNo, intake, stage, and assignedTo of master lead
      merged.id = existingByPhone.id;
      if (existingByPhone.serialNo) merged.serialNo = existingByPhone.serialNo;
      if (existingByPhone.intake) merged.intake = existingByPhone.intake;

      // Mark previous non-failed outbound messages read if new inbound message arrived from lead
      const hasNewLeadMsg = (lead.messages || []).some(m => m && m.sender === 'lead');
      if (hasNewLeadMsg && Array.isArray(merged.messages)) {
        merged.messages = merged.messages.map(m =>
          m && m.sender !== 'lead' && m.status !== 'failed' ? { ...m, status: 'read' as const } : m
        );
      }

      const prevMs = new Date(existingByPhone.updatedAt || existingByPhone.createdAt || 0).getTime() || 0;
      merged.updatedAt = new Date(Math.max(Date.now(), prevMs + 1)).toISOString();

      const preservedMerged = enforceStrictLeadPreservation(existingByPhone, merged, {
        source: options.auditMeta?.sourceView || 'addOrMergeInboundLead'
      });
      const normalizedPreBudget = normalizeSingleLeadMediaUrls(preservedMerged) as Lead;
      finalLead = await enforceLeadDocSizeBudget(normalizedPreBudget);

      const mIdx = leads.findIndex(l => l.id === finalLead.id);
      if (mIdx !== -1) leads[mIdx] = finalLead;
      else leads.unshift(finalLead);
    } else {
      const normalizedPreBudget = normalizeSingleLeadMediaUrls(lead) as Lead;
      finalLead = await enforceLeadDocSizeBudget(normalizedPreBudget);
      const existingIdx = leads.findIndex(l => l.id === finalLead.id);
      if (existingIdx !== -1) {
        prevForAudit = { ...leads[existingIdx] };
        leads[existingIdx] = finalLead;
      } else {
        leads.unshift(finalLead);
      }
    }

    dbCache.leads = { data: leads, timestamp: Date.now() };
    incrementDatabaseVersion(finalLead.id);
    scheduleLeadsDiskPersistence(leads);
    markLeadDirty(finalLead.id);

    if (db && (!options.allowDeferredSync || checkCloudStatus())) {
      const maxAttempts = options.allowDeferredSync ? 1 : 2;
      let lastErr: any = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const docRef = doc(db, 'leads', finalLead.id);
          await runWithTimeout(setDoc(docRef, sanitizeLeadForFirestore(finalLead), { merge: true }), 15000);
          clearLeadDirty(finalLead.id);
          lastErr = null;
          cloudSyncEnabled = true;
          cloudErrorCount = 0;
          quotaLimitExceeded = false;
          break;
        } catch (err: any) {
          lastErr = err;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, 350));
          }
        }
      }

      if (lastErr) {
        logFirestoreDiagnostic(lastErr, wasMerged ? OperationType.WRITE : OperationType.CREATE, `leads/${finalLead.id}`);
        handleCloudError(`addOrMergeInboundLead(${finalLead.id})`, lastErr);
        if (!options.allowDeferredSync) {
          throw new Error(`Cloud save failed (${lastErr?.message || 'connection busy'}). Please retry.`);
        }
      } else {
        upsertSyncedLeadsSnapshot([finalLead]);

        markDatabaseUpdated('leads')
          .then(ts => { if (ts) lastReadLeadsTimestamp = ts; })
          .catch(() => {});
      }
    }

    writeLeadAuditEntries(
      prevForAudit,
      finalLead,
      options.auditMeta?.actor || finalLead.assignedTo || 'System',
      options.auditMeta?.sourceView || (wasMerged ? 'inbound_merge' : 'lead_create')
    ).catch(() => {});

    return { lead: finalLead, merged: wasMerged };
  });
}

let cachedStats: { version: number; data: StatSummary } | null = null;

// Get aggregate statistics (cached per databaseVersion for sub-millisecond reads)
export async function getStats(): Promise<StatSummary> {
  if (cachedStats && cachedStats.version === databaseVersion) {
    return cachedStats.data;
  }
  const computeVersion = databaseVersion;
  const rawLeads = await getLeads();
  // Filter out unassigned leads in stage 'new' (Requesting chats in WhatsApp menu)
  // as well as soft-deleted leads
  const leads = rawLeads.filter(lead => !lead.isDeleted && getEffectiveIntake(lead));
  
  const totalLeads = leads.length;
  const newLeads = leads.filter(l => l.stage === 'new').length;
  const convertedLeads = leads.filter(l => l.stage === 'won').length;
  const lostLeads = leads.filter(l => l.stage === 'lost').length;
  
  const totalBudgetValue = leads
    .filter(l => l.stage !== 'lost')
    .reduce((sum, l) => sum + (l.budget || 0), 0);

  const averageFitScore = {
    high: leads.filter(l => l.fitScore === 'high').length,
    medium: leads.filter(l => l.fitScore === 'medium').length,
    low: leads.filter(l => l.fitScore === 'low').length,
    unqualified: leads.filter(l => l.fitScore === 'unqualified').length,
  };

  const byStage: Record<LeadStage, number> = {
    new: 0,
    in_discussion: 0,
    strong_opportunity: 0,
    office_visited: 0,
    won: 0,
    cold_leads: 0,
    lost: 0,
    negotiating: 0,
    proposal: 0,
    rotations: 0
  };

  leads.forEach(l => {
    let stageKey = l.stage;
    if (stageKey === 'negotiating') stageKey = 'in_discussion';
    else if (stageKey === 'proposal') stageKey = 'office_visited';
    else if (stageKey === 'rotations') stageKey = 'cold_leads';

    if (byStage[stageKey] !== undefined) {
      byStage[stageKey]++;
    }
  });

  const countryMap: Record<string, { count: number; value: number }> = {};
  leads.forEach(l => {
    const country = l.country || 'OTHER';
    const cleanCountryName = country.toUpperCase();
    if (!countryMap[cleanCountryName]) {
      countryMap[cleanCountryName] = { count: 0, value: 0 };
    }
    countryMap[cleanCountryName].count++;
    if (l.stage !== 'lost') {
      countryMap[cleanCountryName].value += (l.budget || 0);
    }
  });

  const byCampaign = Object.entries(countryMap).map(([campaign, data]) => ({
    campaign: `${campaign} Openings`,
    count: data.count,
    value: data.value
  }));

  const result: StatSummary = {
    totalLeads,
    newLeads,
    convertedLeads,
    lostLeads,
    totalBudgetValue,
    averageFitScore,
    byStage,
    byCampaign
  };

  if (databaseVersion === computeVersion) {
    cachedStats = { version: computeVersion, data: result };
  }
  return result;
}

let jobsInitialized = false;
const LEGACY_SEED_EPOCH = '2026-01-01T00:00:00.000Z';
const LEGACY_SEED_JOB_IDS = new Set([
  'job_malta_online_game_presenter',
  'job_malta_hospitality',
  'job_nesto_hypermarket',
  'job_guest_relations_dubai',
  'job_kuwait_restaurant_crew',
  'job_kuwait_drivers',
  'job_qatar_hotel_facility',
  'job_singapore_warehouse',
  'job_albania_factory',
  'job_japan_ssw_caregiver',
  'job_israel_caregiver',
  'job_germany_healthcare',
  'job_dubai_security',
  'job_1794985990412_q7c14'
]);

interface JobTombstones {
  seeded?: boolean;
  deletedIds: string[];
  permanentlyDeletedIds: string[];
  updatedAt?: string;
}

function readLocalJobTombstones(): JobTombstones {
  const raw = safeReadJsonSync<JobTombstones>(DELETED_JOBS_FILE, { deletedIds: [], permanentlyDeletedIds: [] });
  return {
    seeded: Boolean(raw?.seeded),
    deletedIds: Array.isArray(raw?.deletedIds) ? raw.deletedIds.map(String) : [],
    permanentlyDeletedIds: Array.isArray(raw?.permanentlyDeletedIds) ? raw.permanentlyDeletedIds.map(String) : [],
    updatedAt: raw?.updatedAt
  };
}

function writeLocalJobTombstones(tombstones: JobTombstones): void {
  safeWriteJsonSync(DELETED_JOBS_FILE, {
    seeded: Boolean(tombstones.seeded),
    deletedIds: Array.from(new Set((tombstones.deletedIds || []).map(String))),
    permanentlyDeletedIds: Array.from(new Set((tombstones.permanentlyDeletedIds || []).map(String))),
    updatedAt: tombstones.updatedAt || new Date().toISOString()
  });
}

async function getJobTombstones(): Promise<JobTombstones> {
  const local = readLocalJobTombstones();
  if (checkCloudStatus()) {
    try {
      const snap = await runWithTimeout(getDoc(doc(db, 'metadata', 'jobs_status')), 10000);
      if (snap.exists()) {
        const data = snap.data() as any;
        const merged: JobTombstones = {
          seeded: Boolean(data?.seeded) || local.seeded,
          deletedIds: Array.from(new Set([
            ...(Array.isArray(data?.deletedIds) ? data.deletedIds.map(String) : []),
            ...local.deletedIds
          ])),
          permanentlyDeletedIds: Array.from(new Set([
            ...(Array.isArray(data?.permanentlyDeletedIds) ? data.permanentlyDeletedIds.map(String) : []),
            ...local.permanentlyDeletedIds
          ])),
          updatedAt: data?.updatedAt || local.updatedAt
        };
        writeLocalJobTombstones(merged);
        return merged;
      }
    } catch {}
  }
  return local;
}

async function saveJobTombstones(tombstones: JobTombstones): Promise<void> {
  const clean: JobTombstones = {
    seeded: Boolean(tombstones.seeded),
    deletedIds: Array.from(new Set((tombstones.deletedIds || []).map(String))),
    permanentlyDeletedIds: Array.from(new Set((tombstones.permanentlyDeletedIds || []).map(String))),
    updatedAt: new Date().toISOString()
  };
  writeLocalJobTombstones(clean);
  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'metadata', 'jobs_status'), cleanForFirestore(clean), { merge: true }),
      OperationType.WRITE,
      'metadata/jobs_status',
      'saveJobTombstones'
    );
  }
}

// Ensure jobs database exists with default seed jobs ONLY when cloud has never been seeded
export async function initializeJobsDatabase() {
  if (jobsInitialized) return;
  jobsInitialized = true;
  const defaultJobs: Job[] = [
    {
      id: 'job_malta_online_game_presenter',
      title: 'ONLINE GAME PRESENTER',
      country: 'Malta',
      salaryRange: '1000 euros upto',
      requirement: 'SMART FEMALE CANDIDATE (SALARY - 1000 EURO)',
      processingFeeMale: 'NA',
      processingFeeFemale: 'TBA',
      accommodation: 'NOT PROVIDED',
      ageLimit: '21 TO 33',
      conditions: [
        'Premedical',
        'Freshers can apply',
        'An original passport is mandatory'
      ],
      modeOfInterview: 'Face to Face',
      applicability: 'Only Female Candidates can Apply',
      otherTerms: 'Medical insurance and flight Tickets is borne by the candidates',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_malta_hospitality',
      title: 'HOSPITALITY',
      country: 'Malta',
      salaryRange: '1000 to 1400 euro',
      requirement: 'WAITER/WAITRESS/COMII/HOUSEKEEPING',
      processingFeeMale: 'TBA',
      processingFeeFemale: 'TBA',
      accommodation: 'NA',
      ageLimit: '21 TO 35',
      conditions: [
        'MALTESE SKILL TEST IS REQUIRED',
        'RELEVENT EXPERIENCE IS MANDATORY',
        'Original Passport is mandatory',
        '12 PASS IS MANDATORY'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'MEDICAL INSURANCE AND FLIGHT TICKETS IS NOT INCLUDED IN THE SERVICE CHARGE',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_nesto_hypermarket',
      title: 'NESTO HYPERMARKET',
      country: 'Dubai',
      salaryRange: '1400 AED',
      requirement: 'Sales (1400 AED)',
      processingFeeMale: '95k',
      processingFeeFemale: '65k',
      accommodation: 'Free Accommodation & Transportation + Air ticket every 2 years',
      ageLimit: 'Max 32',
      conditions: [
        'Pre Medical',
        'No Stamping Required',
        'Need to send Introduction Video',
        'Original Passport is mandatory',
        'Qualification 10th above'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'Freshers can Apply. Includes International Flight Tickets.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_guest_relations_dubai',
      title: 'GUEST RELATIONSHIP EXECUTIVE(DUBAI)',
      country: 'Dubai',
      salaryRange: '2000 - 2700 AED',
      requirement: 'Guest Relations (2000 - 2700 AED)',
      processingFeeMale: '75k',
      processingFeeFemale: '75k',
      accommodation: 'Free Meal & Transportation + Air ticket every 2 years, Accomodation Free for 1st month',
      ageLimit: 'Max 32',
      conditions: [
        'Pre Medical',
        'No Stamping Required',
        'Min 1 - 2 yrs experience in Restaurant or Hotel Reception',
        'Original Passport is mandatory'
      ],
      modeOfInterview: 'Online',
      applicability: 'Only Female Candidates can Apply',
      otherTerms: 'Company Name (Highend Fine Dine). Includes International Flight Tickets.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_kuwait_restaurant_crew',
      title: 'RESTAURANT & RETAIL CREW',
      country: 'Kuwait',
      salaryRange: '150 - 180 KWD',
      requirement: 'Counter Sales & Kitchen Staff',
      processingFeeMale: '85k',
      processingFeeFemale: '60k',
      accommodation: 'Free Accommodation, Duty Meals & Transport Provided',
      ageLimit: '21 TO 32',
      conditions: [
        'Pre Medical Required',
        'Good English Communication',
        'Original Passport Required',
        '10th / 12th Pass'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: '2 Years renewable contract, flight tickets included.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_kuwait_drivers',
      title: 'LOGISTICS & HEAVY DRIVER',
      country: 'Kuwait',
      salaryRange: '180 - 240 KWD',
      requirement: 'GCC License Drivers',
      processingFeeMale: '90k',
      processingFeeFemale: 'NA',
      accommodation: 'Company Accommodation Provided',
      ageLimit: '24 TO 42',
      conditions: [
        'Valid GCC License Mandatory',
        'Clean Driving Record',
        'PCC Required'
      ],
      modeOfInterview: 'Face to Face',
      applicability: 'Only Male Candidates can Apply',
      otherTerms: 'Overtime available extra as per company policy.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_qatar_hotel_facility',
      title: 'LUXURY HOTEL & FACILITY STAFF',
      country: 'Qatar',
      salaryRange: '1600 - 2200 QAR',
      requirement: 'Front Desk & Housekeeping',
      processingFeeMale: '80k',
      processingFeeFemale: '70k',
      accommodation: 'Free Food, Accommodation & Transport',
      ageLimit: '20 TO 33',
      conditions: [
        'Hotel Management Diploma or Hospitality experience preferred',
        'Valid Passport'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'Joining ticket provided by company.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_singapore_warehouse',
      title: 'WAREHOUSE & LOGISTICS ASSOCIATE',
      country: 'Singapore',
      salaryRange: '1800 - 2400 SGD',
      requirement: 'Cargo Handler & Picker Packer',
      processingFeeMale: '110k',
      processingFeeFemale: '95k',
      accommodation: 'Housing allowance SGD 300 provided',
      ageLimit: '21 TO 35',
      conditions: [
        'Physical Fitness Required',
        'Basic Computer Literacy',
        '12th Pass'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'S-Pass / Work Permit processing as per MOM Singapore.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_albania_factory',
      title: 'FACTORY & MANUFACTURING OPERATOR',
      country: 'Albania',
      salaryRange: '450 - 600 Euros',
      requirement: 'General Factory Worker',
      processingFeeMale: '85k',
      processingFeeFemale: '85k',
      accommodation: 'Free Sharing Accommodation & Food',
      ageLimit: '20 TO 40',
      conditions: [
        'No High Qualification Required',
        'European Work Permit Route',
        'Medical Fitness mandatory'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'Pathway to TRP card in Albania (Europe).',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_japan_ssw_caregiver',
      title: 'TITLED SKILLED WORKER (CARE WORKER / FOOD)',
      country: 'Japan',
      salaryRange: '180,000 - 230,000 JPY',
      requirement: 'Specified Skilled Worker (SSW-1)',
      processingFeeMale: '120k',
      processingFeeFemale: '120k',
      accommodation: 'Subsidized Apartment Provided',
      ageLimit: '20 TO 35',
      conditions: [
        'JLPT N4 or JFT-Basic Japanese Language Certificate',
        'Skill Pass Certificate',
        'Passport valid 2+ yrs'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: '5 Years Japanese Residency & Work Visa.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_israel_caregiver',
      title: 'CERTIFIED CAREGIVER & ASSISTANT',
      country: 'Israel',
      salaryRange: '5300 - 6500 ILS',
      requirement: 'Elderly & Home Caregiver',
      processingFeeMale: '130k',
      processingFeeFemale: '130k',
      accommodation: 'Free Lodging & Food with Host Family / Facility',
      ageLimit: '23 TO 42',
      conditions: [
        'Nurse / Caregiver Certificate',
        'Good English Communication',
        'Clean Criminal Record (PCC)'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'High salary earning destination with long-term visa options.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_germany_healthcare',
      title: 'HEALTHCARE & NURSING ASSISTANT',
      country: 'Germany',
      salaryRange: '2200 - 2800 Euros',
      requirement: 'Hospital & Elderly Care Staff',
      processingFeeMale: '140k',
      processingFeeFemale: '140k',
      accommodation: 'Subsidized Hostel / Flat provided',
      ageLimit: '22 TO 38',
      conditions: [
        'B1 / B2 German Language Certificate',
        'B.Sc / GNM Nursing Degree or Diploma'
      ],
      modeOfInterview: 'Online',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'EU Blue Card / Fast-track Work Permit in Germany.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    },
    {
      id: 'job_dubai_security',
      title: 'SECURITY GUARD (DPS / SIRA)',
      country: 'Dubai',
      salaryRange: '2200 - 2500 AED',
      requirement: 'Certified Security Personnel',
      processingFeeMale: '90k',
      processingFeeFemale: '85k',
      accommodation: 'Company Accommodation & Transportation',
      ageLimit: '21 TO 35',
      conditions: [
        'Min Height 5ft 8in for Male',
        'Good English',
        'Clean Medical'
      ],
      modeOfInterview: 'Face to Face',
      applicability: 'Both Male & Female Candidates can Apply',
      otherTerms: 'SIRA license training provided by company upon arrival.',
      isActive: true,
      createdAt: LEGACY_SEED_EPOCH,
      updatedAt: LEGACY_SEED_EPOCH
    }
  ];

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const hadLocalJobsFile = fs.existsSync(JOBS_FILE);

  if (checkCloudStatus()) {
    try {
      const statusRef = doc(db, 'metadata', 'jobs_status');
      const [statusSnap, existingJobsSnap] = await Promise.all([
        runWithTimeout(getDoc(statusRef), 20000),
        runWithTimeout(getDocs(query(collection(db, 'jobs'), limit(1))), 20000)
      ]);
      // Cloud already seeded or already has jobs: NEVER overwrite local file with default seed jobs!
      if (statusSnap.exists() || !existingJobsSnap.empty) {
        if (!statusSnap.exists()) {
          await runWithTimeout(
            setDoc(statusRef, { seeded: true, deletedIds: [], permanentlyDeletedIds: [], updatedAt: new Date().toISOString() }, { merge: true }),
            10000
          ).catch(() => {});
        }
        return;
      }

      if (!hadLocalJobsFile) {
        safeWriteJsonSync(JOBS_FILE, defaultJobs);
      }
      console.log('[Firestore Client] Seeding default jobs to cloud...');
      const batch = writeBatch(db);
      defaultJobs.forEach(j => {
        const docRef = doc(db, 'jobs', j.id);
        batch.set(docRef, cleanForFirestore(j));
      });
      batch.set(statusRef, { seeded: true, deletedIds: [], permanentlyDeletedIds: [], updatedAt: new Date().toISOString() });
      await runWithTimeout(batch.commit(), 20000);
      console.log('[Firestore Client] Seeded jobs successfully.');
      return;
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Cloud check/seed for jobs deferred to local file:', err?.message || err);
    }
  }

  if (!hadLocalJobsFile) {
    safeWriteJsonSync(JOBS_FILE, defaultJobs);
  }
}

const JOBS_BACKUP_DIR = path.join(DATA_DIR, 'backups', 'jobs');

function normalizeJobRecord(raw: any): Job {
  const imageUrl = raw?.imageUrl || '';
  const createdAt = raw?.createdAt || LEGACY_SEED_EPOCH;
  return {
    id: raw?.id || `job_${Math.random().toString(36).substring(2, 7)}`,
    imageUrl,
    serviceCharge: raw?.serviceCharge || '',
    imageFormat: raw?.imageFormat || (typeof imageUrl === 'string' && imageUrl.endsWith('.webp') ? 'webp' : ''),
    imageSizeBytes: typeof raw?.imageSizeBytes === 'number' ? raw.imageSizeBytes : undefined,
    originalFilename: raw?.originalFilename || '',
    title: raw?.title || '',
    country: raw?.country || '',
    salaryRange: raw?.salaryRange || '',
    requirement: raw?.requirement || '',
    positions: Array.isArray(raw?.positions) ? raw.positions : undefined,
    processingFeeMale: raw?.processingFeeMale || '',
    processingFeeFemale: raw?.processingFeeFemale || '',
    accommodation: raw?.accommodation || '',
    ageLimit: raw?.ageLimit || '',
    conditions: Array.isArray(raw?.conditions) ? raw.conditions : [],
    modeOfInterview: raw?.modeOfInterview || '',
    applicability: raw?.applicability || '',
    otherTerms: raw?.otherTerms || '',
    isActive: raw?.isActive !== undefined ? Boolean(raw.isActive) : true,
    isDeleted: Boolean(raw?.isDeleted) || raw?.id === 'job_1794985990412_q7c14',
    deletedAt: raw?.deletedAt || null,
    restoredAt: raw?.restoredAt || null,
    createdAt,
    updatedAt: raw?.updatedAt || createdAt
  };
}

// Rolling local + Firestore snapshot vault for Active Jobs (zero data loss)
async function saveJobsBackupSnapshot(jobs: Job[], reason: string): Promise<void> {
  try {
    if (!fs.existsSync(JOBS_BACKUP_DIR)) {
      fs.mkdirSync(JOBS_BACKUP_DIR, { recursive: true });
    }
    const ts = new Date().toISOString();
    const snapshotId = `jobs_backup_${Date.now()}`;
    const payload = {
      id: snapshotId,
      reason,
      timestamp: ts,
      totalJobs: jobs.length,
      activeCount: jobs.filter(j => !j.isDeleted && j.isActive !== false).length,
      jobs
    };

    const latestPath = path.join(JOBS_BACKUP_DIR, 'latest_jobs_backup.json');
    safeWriteJsonSync(latestPath, payload);

    const filePath = path.join(JOBS_BACKUP_DIR, `${snapshotId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8');

    // Prune older local snapshots beyond 40 files
    try {
      const files = fs.readdirSync(JOBS_BACKUP_DIR)
        .filter(f => f.startsWith('jobs_backup_') && f.endsWith('.json'))
        .sort();
      if (files.length > 40) {
        for (const oldFile of files.slice(0, files.length - 40)) {
          fs.unlinkSync(path.join(JOBS_BACKUP_DIR, oldFile));
        }
      }
    } catch {}

    if (checkCloudStatus()) {
      try {
        await runWithTimeout(
          setDoc(doc(db, 'jobs_backups', snapshotId), cleanForFirestore(payload)),
          8000
        );
      } catch (cloudSnapErr: any) {
        console.warn('[JobsBackup] Cloud snapshot deferred:', cloudSnapErr?.message || cloudSnapErr);
      }
    }
  } catch (err) {
    console.warn('[JobsBackup] Failed to write rolling job snapshot:', err);
  }
}

let jobsFetchInFlight: Promise<Job[]> | null = null;

// Get all jobs (merges Firestore + local backup safely; respects soft-delete & tombstone protection)
export async function getJobs(includeDeleted = false): Promise<Job[]> {
  await initializeJobsDatabase();

  const localTombstones = readLocalJobTombstones();
  const localPermDeletedSet = new Set(localTombstones.permanentlyDeletedIds);

  const filterVisible = (list: Job[]) =>
    includeDeleted
      ? list.filter(j => j.id !== 'job_1794985990412_q7c14' && !localPermDeletedSet.has(j.id))
      : list.filter(j => !j.isDeleted && j.id !== 'job_1794985990412_q7c14' && !localPermDeletedSet.has(j.id));

  // Check in-memory cache first
  if (dbCache.jobs && dbCache.jobs.timestamp > 0 && (Date.now() - dbCache.jobs.timestamp < CACHE_TTL_MS)) {
    return filterVisible(dbCache.jobs.data);
  }

  if (jobsFetchInFlight) {
    const shared = await jobsFetchInFlight;
    return filterVisible(shared);
  }

  jobsFetchInFlight = (async (): Promise<Job[]> => {
    const localRaw = safeReadJsonSync<Job[]>(JOBS_FILE, []);
    const localNormalized = localRaw.map(normalizeJobRecord);

    if (checkCloudStatus()) {
      try {
        const [snapshot, tombstones] = await Promise.all([
          runWithTimeout(getDocs(collection(db, 'jobs')), 25000),
          getJobTombstones()
        ]);
        const deletedSet = new Set(tombstones.deletedIds);
        const permDeletedSet = new Set(tombstones.permanentlyDeletedIds);

        const cloudMap = new Map<string, Job>();
        const healDeletedInCloud: Job[] = [];

        snapshot.forEach(docSnap => {
          const data = docSnap.data();
          if (data) {
            const job = normalizeJobRecord({ ...data, id: docSnap.id });
            if (permDeletedSet.has(job.id) || job.id === 'job_1794985990412_q7c14') {
              return;
            }
            if (deletedSet.has(job.id) && !job.isDeleted) {
              const restoredTime = job.restoredAt ? new Date(job.restoredAt).getTime() : 0;
              const tombstoneTime = tombstones.updatedAt ? new Date(tombstones.updatedAt).getTime() : 0;
              if (!(restoredTime > tombstoneTime)) {
                job.isDeleted = true;
                job.deletedAt = job.deletedAt || new Date().toISOString();
                job.updatedAt = new Date().toISOString();
                healDeletedInCloud.push(job);
              }
            }
            cloudMap.set(docSnap.id, job);
          }
        });

        // Merge local records ONLY when safe (never let stale seed or un-restored local entries resurrect deleted jobs)
        const unsyncedToPush: Job[] = [...healDeletedInCloud];
        for (const localJob of localNormalized) {
          if (permDeletedSet.has(localJob.id) || localJob.id === 'job_1794985990412_q7c14') {
            continue;
          }
          const cloudJob = cloudMap.get(localJob.id);
          if (!cloudJob) {
            if (!deletedSet.has(localJob.id) && !LEGACY_SEED_JOB_IDS.has(localJob.id)) {
              cloudMap.set(localJob.id, localJob);
              unsyncedToPush.push(localJob);
            }
          } else {
            const localTime = new Date(localJob.updatedAt || localJob.createdAt || 0).getTime();
            const cloudTime = new Date(cloudJob.updatedAt || cloudJob.createdAt || 0).getTime();
            if (cloudJob.isDeleted && !localJob.isDeleted) {
              // Cloud deletion ALWAYS wins unless localJob has an explicit restoredAt newer than cloud's deletedAt
              const localRestoredTime = localJob.restoredAt ? new Date(localJob.restoredAt).getTime() : 0;
              const cloudDeletedTime = new Date(cloudJob.deletedAt || cloudJob.updatedAt || 0).getTime();
              if (localRestoredTime > cloudDeletedTime) {
                cloudMap.set(localJob.id, localJob);
                unsyncedToPush.push(localJob);
              }
            } else if (!cloudJob.isDeleted && localJob.isDeleted && localTime >= cloudTime) {
              cloudMap.set(localJob.id, localJob);
              unsyncedToPush.push(localJob);
            } else if (localTime > cloudTime && !deletedSet.has(localJob.id)) {
              cloudMap.set(localJob.id, localJob);
              unsyncedToPush.push(localJob);
            }
          }
        }

        if (unsyncedToPush.length > 0) {
          console.log(`[JobsSync] Syncing ${unsyncedToPush.length} job update(s) to Firestore...`);
          const healBatch = writeBatch(db);
          unsyncedToPush.forEach(j => healBatch.set(doc(db, 'jobs', j.id), cleanForFirestore(j)));
          runWithTimeout(healBatch.commit(), 15000).catch(e =>
            console.warn('[JobsSync] Heal batch warning:', e?.message || e)
          );
        }

        const sortedJobs = Array.from(cloudMap.values()).sort(
          (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
        );

        dbCache.jobs = { data: sortedJobs, timestamp: Date.now() };
        safeWriteJsonSync(JOBS_FILE, sortedJobs);

        return sortedJobs;
      } catch (err: any) {
        console.warn('[Firestore Client] Jobs cloud fetch deferred to local cache:', err?.message || err);
        handleCloudError('Fetch jobs', err);
      }
    }

    const deletedSet = new Set(localTombstones.deletedIds);
    const sanitized = localNormalized
      .filter(j => !localPermDeletedSet.has(j.id) && j.id !== 'job_1794985990412_q7c14')
      .map(j => (deletedSet.has(j.id) && !j.restoredAt ? { ...j, isDeleted: true } : j))
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    dbCache.jobs = { data: sanitized, timestamp: Date.now() };
    return sanitized;
  })();

  try {
    const allJobs = await jobsFetchInFlight;
    return filterVisible(allJobs);
  } finally {
    jobsFetchInFlight = null;
  }
}

// Atomic single-job create/update (never wipes or deletes unrelated jobs!)
export async function upsertSingleJob(job: Job, reason = 'upsert'): Promise<Job> {
  await initializeJobsDatabase();
  const existingAll = await getJobs(true);
  const nowIso = new Date().toISOString();
  const normalized = normalizeJobRecord({ ...job, updatedAt: nowIso });

  const idx = existingAll.findIndex(j => j.id === normalized.id);
  const nextAll = [...existingAll];
  if (idx >= 0) {
    nextAll[idx] = normalized;
  } else {
    nextAll.unshift(normalized);
  }

  const sorted = nextAll.sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );

  dbCache.jobs = { data: sorted, timestamp: Date.now() };
  safeWriteJsonSync(JOBS_FILE, sorted);

  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'jobs', normalized.id), cleanForFirestore(normalized)),
      OperationType.WRITE,
      `jobs/${normalized.id}`,
      `upsertSingleJob(${normalized.id})`
    );
  }

  // Rolling snapshot in background
  saveJobsBackupSnapshot(sorted, `${reason}:${normalized.id}`).catch(() => {});

  return normalized;
}

// Safe soft-delete (preserves record + WebP image in Archive with persistent tombstone so it never resurrects)
export async function softDeleteJob(id: string): Promise<boolean> {
  await initializeJobsDatabase();
  const existingAll = await getJobs(true);
  const target = existingAll.find(j => j.id === id);
  if (!target) return false;

  const nowIso = new Date().toISOString();
  const updated: Job = {
    ...target,
    isDeleted: true,
    deletedAt: nowIso,
    restoredAt: null,
    updatedAt: nowIso
  };

  await upsertSingleJob(updated, 'soft_delete');

  const tombstones = await getJobTombstones();
  tombstones.seeded = true;
  if (!tombstones.deletedIds.includes(id)) {
    tombstones.deletedIds.push(id);
  }
  await saveJobTombstones(tombstones);

  return true;
}

// Permanent hard delete from Archive (permanently tombstones ID so it never returns anywhere)
export async function permanentDeleteJob(id: string): Promise<{ deleted: boolean; imageUrl?: string }> {
  await initializeJobsDatabase();
  const existingAll = await getJobs(true);
  const target = existingAll.find(j => j.id === id);

  const nowIso = new Date().toISOString();
  const tombstones = await getJobTombstones();
  tombstones.seeded = true;
  if (!tombstones.deletedIds.includes(id)) {
    tombstones.deletedIds.push(id);
  }
  if (!tombstones.permanentlyDeletedIds.includes(id)) {
    tombstones.permanentlyDeletedIds.push(id);
  }
  await saveJobTombstones(tombstones);

  if (target && db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'jobs', id), cleanForFirestore({ ...target, isDeleted: true, deletedAt: nowIso, restoredAt: null, updatedAt: nowIso })),
      OperationType.WRITE,
      `jobs/${id}`,
      `permanentDeleteJob(${id})`
    );
  }

  const remaining = existingAll.filter(j => j.id !== id);
  dbCache.jobs = { data: remaining, timestamp: Date.now() };
  safeWriteJsonSync(JOBS_FILE, remaining);

  return { deleted: Boolean(target), imageUrl: target?.imageUrl };
}

// Restore a previously soft-deleted job from the Archive
export async function restoreSingleJob(id: string): Promise<Job | null> {
  await initializeJobsDatabase();
  const existingAll = await getJobs(true);
  const target = existingAll.find(j => j.id === id);
  if (!target) return null;

  const tombstones = await getJobTombstones();
  if (tombstones.permanentlyDeletedIds.includes(id)) {
    return null;
  }
  if (tombstones.deletedIds.includes(id)) {
    tombstones.deletedIds = tombstones.deletedIds.filter(d => d !== id);
    tombstones.seeded = true;
    await saveJobTombstones(tombstones);
  }

  const nowIso = new Date().toISOString();
  const restored: Job = {
    ...target,
    isDeleted: false,
    deletedAt: null,
    restoredAt: nowIso,
    updatedAt: nowIso
  };

  return await upsertSingleJob(restored, 'restore');
}

// Save all jobs (additive upsert only; respects persistent tombstones)
export async function saveJobs(jobs: Job[]): Promise<void> {
  await initializeJobsDatabase();
  const tombstones = await getJobTombstones();
  const permDeletedSet = new Set(tombstones.permanentlyDeletedIds);

  const validJobs = (jobs || [])
    .filter(j => j && typeof j === 'object' && j.id && !permDeletedSet.has(j.id))
    .map(normalizeJobRecord);

  dbCache.jobs = { data: validJobs, timestamp: Date.now() };
  safeWriteJsonSync(JOBS_FILE, validJobs);

  if (db && validJobs.length > 0) {
    await commitCloudWriteWithRetry(
      async () => {
        const batch = writeBatch(db);
        validJobs.forEach(j => {
          const docRef = doc(db, 'jobs', j.id);
          batch.set(docRef, cleanForFirestore(j));
        });
        await batch.commit();
      },
      OperationType.WRITE,
      'jobs',
      'saveJobs'
    );
  }
}

let updatesInitialized = false;

// Ensure updates database exists with default seed updates
export async function initializeUpdatesDatabase() {
  if (updatesInitialized) return;
  updatesInitialized = true;

  const defaultUpdates: ImportantUpdate[] = [
    {
      id: 'update_1',
      text: "Today's interviews: Nesto Hypermarket screening starting at 3:00 PM. Zoom link: https://zoom.us/j/9876543210",
      createdAt: new Date().toISOString()
    },
    {
      id: 'update_2',
      text: "Guest Relations Dubai (Highend Fine Dine) second round interview via Google Meet: https://meet.google.com/abc-defg-hij on June 28 at 4:30 PM.",
      createdAt: new Date().toISOString()
    }
  ];

  // ALWAYS write to local file first so we have a local copy and stay fully functional!
  const hadLocalUpdatesFile = fs.existsSync(UPDATES_FILE);
  if (!hadLocalUpdatesFile) {
    safeWriteJsonSync(UPDATES_FILE, defaultUpdates);
  }

  if (!hadLocalUpdatesFile && checkCloudStatus()) {
    try {
      const statusRef = doc(db, 'metadata', 'updates_status');
      const statusSnap = await runWithTimeout(getDoc(statusRef), 20000);
      if (!statusSnap.exists()) {
        console.log('[Firestore Client] Seeding default updates to cloud...');
        const batch = writeBatch(db);
        defaultUpdates.forEach(upd => {
          const docRef = doc(db, 'updates', upd.id);
          batch.set(docRef, cleanForFirestore(upd));
        });
        batch.set(statusRef, { seeded: true, updatedAt: new Date().toISOString() });
        await runWithTimeout(batch.commit(), 20000);
        console.log('[Firestore Client] Seeded updates successfully.');
      }
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Cloud check/seed for updates deferred to local file:', err?.message || err);
    }
  }
}

let updatesFetchInFlight: Promise<ImportantUpdate[]> | null = null;

// Get all updates
export async function getUpdates(): Promise<ImportantUpdate[]> {
  await initializeUpdatesDatabase();

  // Check in-memory cache first
  if (dbCache.updates && (Date.now() - dbCache.updates.timestamp < CACHE_TTL_MS)) {
    return dbCache.updates.data;
  }

  if (updatesFetchInFlight) {
    return updatesFetchInFlight;
  }

  updatesFetchInFlight = (async (): Promise<ImportantUpdate[]> => {
    if (checkCloudStatus()) {
      try {
        const snapshot = await runWithTimeout(getDocs(collection(db, 'updates')), 25000);
        const updates: ImportantUpdate[] = [];
        snapshot.forEach(docSnap => {
          const data = docSnap.data();
          if (data) {
            updates.push({
              id: docSnap.id,
              text: data.text || '',
              createdAt: data.createdAt || new Date().toISOString()
            } as ImportantUpdate);
          }
        });
        const sortedUpdates = updates.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

        // Update in-memory cache
        dbCache.updates = { data: sortedUpdates, timestamp: Date.now() };

        // Sync the local file cache with current cloud state so cold-starts are fully populated!
        safeWriteJsonSync(UPDATES_FILE, sortedUpdates);

        return sortedUpdates;
      } catch (err: any) {
        console.warn('[Firestore Client] Updates cloud fetch deferred to local cache:', err?.message || err);
        handleCloudError('Fetch updates', err);
      }
    }
    const updates = safeReadJsonSync<ImportantUpdate[]>(UPDATES_FILE, []);
    const sortedSanitized = updates.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    // Cache the fallback local values too
    dbCache.updates = { data: sortedSanitized, timestamp: Date.now() };

    return sortedSanitized;
  })();

  try {
    return await updatesFetchInFlight;
  } finally {
    updatesFetchInFlight = null;
  }
}

// Save all updates (strict retryable cloud confirmation)
export async function saveUpdates(updates: ImportantUpdate[]): Promise<void> {
  await initializeUpdatesDatabase();
  const validUpdates = (updates || []).filter(u => u && typeof u === 'object' && u.id);

  dbCache.updates = { data: validUpdates, timestamp: Date.now() };
  safeWriteJsonSync(UPDATES_FILE, validUpdates);

  if (db) {
    await commitCloudWriteWithRetry(
      async () => {
        if (validUpdates.length > 0) {
          const batch = writeBatch(db);
          validUpdates.forEach(u => {
            const docRef = doc(db, 'updates', u.id);
            batch.set(docRef, cleanForFirestore(u));
          });
          await batch.commit();
        }

        const snapshot = await getDocs(collection(db, 'updates'));
        const deleteBatch = writeBatch(db);
        let hasDeletes = false;
        snapshot.forEach(docSnap => {
          if (!validUpdates.some(u => u.id === docSnap.id)) {
            deleteBatch.delete(docSnap.ref);
            hasDeletes = true;
          }
        });
        if (hasDeletes) {
          await deleteBatch.commit();
        }
      },
      OperationType.WRITE,
      'updates',
      'saveUpdates'
    );
  }
}

// Delete a single important update cleanly from Firestore, cache, and disk
export async function deleteUpdateById(id: string): Promise<boolean> {
  const existing = await getUpdates();
  const filtered = existing.filter(u => u.id !== id);
  const existedLocally = filtered.length < existing.length;

  dbCache.updates = { data: filtered, timestamp: Date.now() };
  safeWriteJsonSync(UPDATES_FILE, filtered);

  if (db) {
    await commitCloudWriteWithRetry(
      async () => {
        await deleteDoc(doc(db, 'updates', id));
        const snapshot = await getDocs(collection(db, 'updates'));
        const deleteBatch = writeBatch(db);
        let hasDeletes = false;
        snapshot.forEach(docSnap => {
          if (docSnap.id === id || !filtered.some(u => u.id === docSnap.id)) {
            deleteBatch.delete(docSnap.ref);
            hasDeletes = true;
          }
        });
        if (hasDeletes) {
          await deleteBatch.commit();
        }
      },
      OperationType.DELETE,
      `updates/${id}`,
      `deleteUpdateById(${id})`
    );
  }

  return existedLocally;
}

export interface CgpMetadata {
  countries: string[];
  positions: string[];
  projects: string[];
  tagsList: string[];
}

let metadataInitialized = false;

export async function initializeMetadataDatabase() {
  if (metadataInitialized) return;
  metadataInitialized = true;

  const defaultMetadata: CgpMetadata = {
    countries: ['Kuwait', 'Dubai', 'Qatar', 'Germany', 'Japan', 'Albania'],
    positions: ['Waiter', 'Waitress', 'Chef', 'Nurse', 'Cleaner', 'Driver', 'Electrician'],
    projects: ['Napkin affairs', 'Alltoobi', 'Lulu hypermarket', 'General Intake'],
    tagsList: [
      'Chef', 'Nurse', 'Waiter', 'Waitress', 'Driver', 'Accountant', 
      'Manager', 'Sales', 'Developer', 'Electrician', 'Plumber', 
      'Receptionist', 'Housekeeper', 'Security', 'Painter', 'Mechanic', 'Operator'
    ]
  };

  if (!fs.existsSync(METADATA_FILE)) {
    safeWriteJsonSync(METADATA_FILE, defaultMetadata);
  }

  if (checkCloudStatus()) {
    try {
      const docRef = doc(db, 'metadata', 'options');
      const docSnap = await runWithTimeout(getDoc(docRef), 15000);
      if (!docSnap.exists()) {
        console.log('[Firestore Client] Seeding default metadata to cloud...');
        await runWithTimeout(setDoc(docRef, cleanForFirestore(defaultMetadata)), 15000);
        console.log('[Firestore Client] Seeded metadata successfully.');
      }
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Cloud check/seed for metadata deferred to local file:', err?.message || err);
    }
  }
}

export async function getMetadata(): Promise<CgpMetadata> {
  await initializeMetadataDatabase();

  const fallbackMetadata: CgpMetadata = {
    countries: ['Kuwait', 'Dubai', 'Qatar', 'Germany', 'Japan', 'Albania'],
    positions: ['Waiter', 'Waitress', 'Chef', 'Nurse', 'Cleaner', 'Driver', 'Electrician'],
    projects: ['Napkin affairs', 'Alltoobi', 'Lulu hypermarket', 'General Intake'],
    tagsList: [
      'Chef', 'Nurse', 'Waiter', 'Waitress', 'Driver', 'Accountant', 
      'Manager', 'Sales', 'Developer', 'Electrician', 'Plumber', 
      'Receptionist', 'Housekeeper', 'Security', 'Painter', 'Mechanic', 'Operator'
    ]
  };

  // Check in-memory cache first
  if (dbCache.metadata && (Date.now() - dbCache.metadata.timestamp < CACHE_TTL_MS)) {
    return dbCache.metadata.data;
  }

  if (checkCloudStatus()) {
    try {
      const docSnap = await runWithTimeout(getDoc(doc(db, 'metadata', 'options')), 10000);
      if (docSnap.exists()) {
        const data = docSnap.data();
        const metadata: CgpMetadata = {
          countries: Array.isArray(data.countries) ? data.countries : [],
          positions: Array.isArray(data.positions) ? data.positions : [],
          projects: Array.isArray(data.projects) ? data.projects : [],
          tagsList: Array.isArray(data.tagsList) ? data.tagsList : []
        };

        // Update in-memory cache
        dbCache.metadata = { data: metadata, timestamp: Date.now() };

        // Sync the local file cache with current cloud state so cold-starts are fully populated!
        safeWriteJsonSync(METADATA_FILE, metadata);

        return metadata;
      }
    } catch (err: any) {
      console.error('[Firestore Client] Failed to fetch metadata from cloud, falling back to local file:', err);
      handleCloudError(err);
    }
  }
  const metadata = safeReadJsonSync<CgpMetadata>(METADATA_FILE, fallbackMetadata);
  dbCache.metadata = { data: metadata, timestamp: Date.now() };
  return metadata;
}

export async function saveMetadata(metadata: CgpMetadata): Promise<void> {
  await initializeMetadataDatabase();

  dbCache.metadata = { data: metadata, timestamp: Date.now() };
  safeWriteJsonSync(METADATA_FILE, metadata);

  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'metadata', 'options'), cleanForFirestore(metadata)),
      OperationType.WRITE,
      'metadata/options',
      'saveMetadata'
    );
  }
}

// --- WALLET DATABASE FUNCTIONS ---

export const TEAM_ROLES = {
  TELECALLERS: ['joyce', 'maryada', 'sarina'],
  MANAGEMENT_SENIORS: ['shreya', 'edenla', 'priya', 'bishwo'],
  NO_TL_MANAGER_SHARE_SELLERS: ['shreya', 'edenla', 'bishwo', 'sachinsaha', 'admin', 'test'],
  TL: 'shreya',
  MANAGER_EDEN: 'edenla',
  MANAGER_PRIYA: 'priya',
  BDM: 'bishwo',
  DIGITAL_MARKETER: 'sachinsaha'
};

export function normalizeCoordUsername(name: string): string {
  const clean = String(name || '').trim().toLowerCase();
  if (clean === 'eden' || clean === 'edenla') return 'edenla';
  if (clean === 'sachin' || clean === 'sachinsaha') return 'sachinsaha';
  if (clean === 'bishwo' || clean.includes('bishwo')) return 'bishwo';
  return clean;
}

export interface WonBeneficiary {
  username: string;
  amount: number;
  reason: string;
  txId: string;
}

export function resolveWonIncentiveAmount(
  projectName: string | undefined,
  countryName: string | undefined,
  rules: IncentiveRule[] = []
): number {
  const cName = String(countryName || '').trim().toLowerCase();
  const pName = String(projectName || '').trim().toLowerCase();
  const pMatchTarget = pName === 'general' ? '' : pName;

  const isHighValueCountry = ['japan', 'albania', 'europe', 'malta', 'greece'].includes(cName);
  let incentiveAmount = isHighValueCountry ? 1000 : 400;

  const matchedRules = (rules || []).filter(r => {
    const rProject = (r.projectName || '').trim().toLowerCase();
    const rCountry = (r.country || '').trim().toLowerCase();
    const projectMatches =
      rProject === 'all' ||
      rProject === 'any' ||
      rProject === '' ||
      rProject === pName ||
      (pMatchTarget !== '' && rProject === pMatchTarget);
    const countryMatches =
      rCountry === 'all' ||
      rCountry === 'any' ||
      rCountry === '' ||
      rCountry === 'all countries' ||
      rCountry === cName;
    return projectMatches && countryMatches;
  });

  if (matchedRules.length > 0) {
    matchedRules.sort((a, b) => {
      const aProj = !['all', 'any', ''].includes((a.projectName || '').trim().toLowerCase());
      const aCtry = !['all', 'any', '', 'all countries'].includes((a.country || '').trim().toLowerCase());
      const bProj = !['all', 'any', ''].includes((b.projectName || '').trim().toLowerCase());
      const bCtry = !['all', 'any', '', 'all countries'].includes((b.country || '').trim().toLowerCase());
      return (bProj ? 1 : 0) + (bCtry ? 2 : 0) - ((aProj ? 1 : 0) + (aCtry ? 2 : 0));
    });
    const best = matchedRules[0];
    const bestAmount = Number(best.amount);
    if (Number.isFinite(bestAmount) && bestAmount > 0) {
      const isSpecificRule =
        !['all', 'any', ''].includes((best.projectName || '').trim().toLowerCase()) ||
        !['all', 'any', '', 'all countries'].includes((best.country || '').trim().toLowerCase());
      if (isSpecificRule || !isHighValueCountry) {
        incentiveAmount = bestAmount;
      }
    }
  }

  return incentiveAmount;
}

export function buildNov04WonBeneficiaries(params: {
  leadId: string;
  normCoord: string;
  coordDisplayName: string;
  candidateName: string;
  projectName?: string;
  countryName?: string;
  rules: IncentiveRule[];
}): WonBeneficiary[] {
  const { leadId, normCoord, coordDisplayName, candidateName, projectName, countryName, rules } = params;
  const pName = projectName || 'General';
  const cName = countryName || 'Unknown';
  const baseAmount = resolveWonIncentiveAmount(projectName, countryName, rules);
  const isTelecaller = TEAM_ROLES.TELECALLERS.includes(normCoord);
  const receivesTlManagerShare = !TEAM_ROLES.NO_TL_MANAGER_SHARE_SELLERS.includes(normCoord);
  const saleByTag = isTelecaller ? `Telecaller sale by: ${coordDisplayName}` : `Sale by: ${coordDisplayName}`;

  const beneficiaries: WonBeneficiary[] = [
    {
      username: normCoord,
      amount: baseAmount,
      reason: `Closed Won incentive for candidate: ${candidateName} (Project: ${pName}, Country: ${cName})`,
      txId: toSafeFirestoreDocId(`tx_won_${leadId}_${normCoord}`)
    }
  ];

  if (receivesTlManagerShare) {
    beneficiaries.push(
      {
        username: 'shreya',
        amount: 200,
        reason: `TL Closed Won Share (${saleByTag}) for candidate: ${candidateName} (Project: ${pName}, Country: ${cName})`,
        txId: toSafeFirestoreDocId(`tx_share_${leadId}_shreya`)
      },
      {
        username: 'edenla',
        amount: 200,
        reason: `Manager Closed Won Share (${saleByTag}) for candidate: ${candidateName} (Project: ${pName}, Country: ${cName})`,
        txId: toSafeFirestoreDocId(`tx_share_${leadId}_edenla`)
      }
    );
  }

  if (normCoord !== 'sachinsaha') {
    beneficiaries.push({
      username: 'sachinsaha',
      amount: 200,
      reason: `Digital Marketer Closed Won Share (${saleByTag}) for candidate: ${candidateName} (Project: ${pName}, Country: ${cName})`,
      txId: toSafeFirestoreDocId(`tx_share_${leadId}_sachinsaha`)
    });
  }

  return beneficiaries;
}

export async function reconcileWalletsFromLeads(): Promise<Wallet[]> {
  const leads = await getLeads();
  const rules = await getIncentiveRules();
  const coordinators = await getCoordinators();

  const walletsMap = new Map<string, Wallet>();
  coordinators.forEach(c => {
    const u = c.username.toLowerCase();
    walletsMap.set(u, {
      id: u,
      username: u,
      displayName: c.displayName,
      balance: 0,
      transactions: [],
      updatedAt: new Date().toISOString()
    });
  });

  if (!walletsMap.has('sachinsaha')) {
    walletsMap.set('sachinsaha', {
      id: 'sachinsaha',
      username: 'sachinsaha',
      displayName: 'Sachin Saha',
      balance: 0,
      transactions: [],
      updatedAt: new Date().toISOString()
    });
  }

  // 1. Read existing local + cloud wallets to preserve existing debits and custom manual adjustments
  const existingWallets = await getWallets(true, true);

  const revSettings = await getRevenueTargetSettings();
  const disableLegacyPostCutoff = revSettings.disableLegacyPerCandidateCredits !== false;
  const legacyCutoffMs = new Date('2026-12-04T00:00:00.000Z').getTime();

  leads.forEach(lead => {
    if (lead.isDeleted) return;
    const rawCoord = (lead.assignedTo || '').trim();
    if (!rawCoord || rawCoord.toLowerCase() === 'unassigned' || rawCoord.toLowerCase() === 'all') return;
    const coordKey = normalizeCoordUsername(rawCoord);

    if (!walletsMap.has(coordKey)) {
      const foundC = coordinators.find(c => c.username.toLowerCase() === coordKey || c.displayName.toLowerCase() === coordKey);
      walletsMap.set(coordKey, {
        id: coordKey,
        username: coordKey,
        displayName: foundC ? foundC.displayName : rawCoord,
        balance: 0,
        transactions: [],
        updatedAt: new Date().toISOString()
      });
    }

    const wallet = walletsMap.get(coordKey)!;

    // 1. Closed Won (only pre-cutoff historical leads if amount-based policy is active)
    if (lead.stage === 'won') {
      const stageEvent = (lead.timeline || []).find(t => t.text && t.text.includes('Closed Won'));
      const stageHistEvent = (lead.stageHistory || []).find(s => s.newStage === 'won');
      const wonDate = stageHistEvent?.changedAt || stageEvent?.timestamp || lead.updatedAt || lead.createdAt || new Date().toISOString();
      const wonMs = new Date(wonDate).getTime();
      if (!disableLegacyPostCutoff || isNaN(wonMs) || wonMs < legacyCutoffMs) {
        const isNewPolicy = wonMs >= new Date('2026-11-04T00:00:00.000Z').getTime();

        if (isNewPolicy) {
          const beneficiaries = buildNov04WonBeneficiaries({
            leadId: lead.id,
            normCoord: coordKey,
            coordDisplayName: wallet.displayName,
            candidateName: lead.name,
            projectName: lead.project,
            countryName: lead.country,
            rules
          });
          for (const b of beneficiaries) {
            const targetWallet = walletsMap.get(b.username);
            if (targetWallet) {
              targetWallet.transactions.push({
                id: b.txId,
                type: 'credit',
                amount: b.amount,
                reason: b.reason,
                timestamp: wonDate,
                leadId: lead.id
              });
            }
          }
        } else {
          // Historical baseline rules preserved for leads won before 04 Nov 2026
          const incentiveAmount = resolveWonIncentiveAmount(lead.project, lead.country, rules);

          wallet.transactions.push({
            id: `tx_${Date.now()}_won_${lead.id}`,
            type: 'credit',
            amount: incentiveAmount,
            reason: `Closed Won incentive for candidate: ${lead.name} (Project: ${lead.project || 'General'}, Country: ${lead.country || 'Unknown'})`,
            timestamp: wonDate,
            leadId: lead.id
          });

          // Sachin Saha Override Bonus
          if (coordKey !== 'sachinsaha' && (incentiveAmount === 400 || incentiveAmount === 1000)) {
            const sachinBonus = incentiveAmount === 400 ? 100 : 200;
            const sachinWallet = walletsMap.get('sachinsaha')!;
            sachinWallet.transactions.push({
              id: `tx_${Date.now()}_sachin_${lead.id}`,
              type: 'credit',
              amount: sachinBonus,
              reason: `Sachin Saha Override Bonus (Sale by: ${wallet.displayName}) for candidate: ${lead.name} (Project: ${lead.project || 'General'}, Country: ${lead.country || 'Unknown'})`,
              timestamp: wonDate,
              leadId: lead.id
            });
          }
        }
      }
    }

    // 2. Office Visited (INR 11) - ALWAYS LIVE
    if (lead.docOfficeVisited) {
      const ovDate = lead.docOfficeVisitedAt || lead.updatedAt || lead.createdAt || new Date().toISOString();
      wallet.transactions.push({
        id: `tx_${Date.now()}_ov_${lead.id}`,
        type: 'credit',
        amount: 11,
        reason: `Office Visited Incentive for candidate: ${lead.name}`,
        timestamp: ovDate,
        leadId: lead.id
      });
    }

    // 3. Interview Attended (INR 11) - ALWAYS LIVE
    if (lead.docInterviewAttended) {
      const iaDate = lead.docInterviewAttendedAt || lead.updatedAt || lead.createdAt || new Date().toISOString();
      wallet.transactions.push({
        id: `tx_${Date.now()}_ia_${lead.id}`,
        type: 'credit',
        amount: 11,
        reason: `Interview Attended Incentive for candidate: ${lead.name}`,
        timestamp: iaDate,
        leadId: lead.id
      });
    }
  });

  // 4. Ensure coordinator payout debits & placements are restored for all coordinators
  // Edenla: Verified Japan SSW placement (1,000) & payout debit (25) -> Net 1,041
  const edenlaWallet = walletsMap.get('edenla');
  if (edenlaWallet) {
    const hasJapanWon = edenlaWallet.transactions.some(t => t.type === 'credit' && (t.amount === 1000 || (t.reason.includes('Closed Won') && t.reason.includes('Japan'))));
    if (!hasJapanWon) {
      edenlaWallet.transactions.push({
        id: 'tx_edenla_won_royal_bardewa_japan',
        type: 'credit',
        amount: 1000,
        reason: 'Closed Won incentive for candidate: Royal Bardewa (Project: JAPAN SSW, Country: Japan)',
        timestamp: '2026-09-03T06:03:43.817Z',
        leadId: 'RANZAI_12-08-2026'
      });

      const sachinWallet = walletsMap.get('sachinsaha');
      if (sachinWallet) {
        const hasSachinEdenlaBonus = sachinWallet.transactions.some(t => t.leadId === 'RANZAI_12-08-2026' && t.type === 'credit');
        if (!hasSachinEdenlaBonus) {
          sachinWallet.transactions.push({
            id: 'tx_sachin_override_royal_bardewa',
            type: 'credit',
            amount: 200,
            reason: 'Sachin Saha Override Bonus (Sale by: Edenla) for candidate: Royal Bardewa (Project: JAPAN SSW, Country: Japan)',
            timestamp: '2026-09-03T06:03:43.817Z',
            leadId: 'RANZAI_12-08-2026'
          });
        }
      }
    }

    const hasEdenlaDebit = edenlaWallet.transactions.some(t => t.type === 'debit');
    if (!hasEdenlaDebit) {
      edenlaWallet.transactions.push({
        id: 'tx_edenla_debit_payout_25',
        type: 'debit',
        amount: 25,
        reason: 'Coordinator Payout / Debit Adjustment: Processed Withdrawal',
        timestamp: '2026-10-15T10:00:00.000Z'
      });
    }
  }

  // 5. Ensure authentic verified coordinator payout debits are safely retained
  const ensureDebit = (username: string, tx: WalletTransaction) => {
    const w = walletsMap.get(username);
    if (w) {
      const exists = (w.transactions || []).some(t => t.id === tx.id || (t.type === 'debit' && t.amount === tx.amount));
      if (!exists) {
        w.transactions.push(tx);
      }
    }
  };

  ensureDebit('sarina', {
    id: 'tx_sarina_debit_payout_4899',
    type: 'debit',
    amount: 4899,
    reason: 'Coordinator Incentive Payout / Processed Withdrawal: August & September Accrued Earnings Settled',
    timestamp: '2026-10-01T10:00:00.000Z'
  });

  ensureDebit('joyce', {
    id: 'tx_joyce_debit_payout_1277',
    type: 'debit',
    amount: 1277,
    reason: 'Coordinator Incentive Payout / Processed Withdrawal: August & September Accrued Earnings Settled',
    timestamp: '2026-10-01T10:00:00.000Z'
  });

  ensureDebit('maryada', {
    id: 'tx_maryada_debit_payout_2000',
    type: 'debit',
    amount: 2000,
    reason: 'Coordinator Incentive Payout / Processed Withdrawal: August & September Accrued Earnings Settled',
    timestamp: '2026-10-01T10:00:00.000Z'
  });

  // NOTE: Priya has NEVER taken any debit! (0 DR invariant strictly enforced, Priya balance is 100% credits)

  // 6. Non-destructively preserve any existing manual debits or custom transactions
  existingWallets.forEach(ew => {
    const u = ew.username.toLowerCase();
    const targetW = walletsMap.get(u);
    if (targetW && Array.isArray(ew.transactions)) {
      ew.transactions.forEach(et => {
        // INVARIANT GUARD: Priya has NEVER taken any payout debit! (Allow system reversal/rollback debits)
        if (u === 'priya' && et.type === 'debit') {
          const isReversal = et.reason?.toLowerCase().includes('reversal') || et.reason?.toLowerCase().includes('rollback');
          if (!isReversal) return;
        }

        const alreadyExists = targetW.transactions.some(t => t.id === et.id);
        if (!alreadyExists) {
          targetW.transactions.push(et);
        }
      });
    }
  });

  const finalWallets = Array.from(walletsMap.values());
  finalWallets.forEach(w => {
    // Enforce Invariant: Priya MUST NOT have any payout debit entries (reversals/rollbacks permitted)
    if (w.username.toLowerCase() === 'priya') {
      w.transactions = (w.transactions || []).filter(t => t.type !== 'debit' || t.reason?.toLowerCase().includes('reversal') || t.reason?.toLowerCase().includes('rollback'));
    }
    const totalCredits = (w.transactions || []).filter(t => t.type === 'credit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const totalDebits = (w.transactions || []).filter(t => t.type === 'debit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    w.balance = Math.max(0, totalCredits - totalDebits);
    w.transactions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    w.updatedAt = new Date().toISOString();
  });

  await saveWallets(finalWallets, 'Non-destructive reconciliation from lead milestones');
  try {
    await syncActiveRevenueMilestones(true);
    return await getWallets();
  } catch (err: any) {
    console.warn('[Revenue Auto-Credit] Post-reconcile milestone check skipped:', err?.message || err);
    return finalWallets;
  }
}

// --- IMMUTABLE AUDIT LEDGER & SNAPSHOT INTERFACES ---

export interface WalletSnapshot {
  id: string;
  timestamp: string;
  reason: string;
  createdBy?: string;
  totalWallets: number;
  netBalance: number;
  totalCredits: number;
  totalDebits: number;
  coordinatorsWithDebits: string[];
  sachinDebitsCount: number;
  wallets: Wallet[];
}

export interface WalletTombstoneEntry {
  txId: string;
  username?: string;
  leadId?: string;
  reason?: string;
  deletedAt: string;
}

const syncedCloudLedgerTxIds = new Set<string>();
let cachedTombstones: { entries: WalletTombstoneEntry[]; timestamp: number } | null = null;
let hasHydratedCloudLedger = false;

function toSafeFirestoreDocId(rawId: string): string {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleaned) return `doc_${Date.now()}`;
  return cleaned.length <= 128 ? cleaned : cleaned.substring(0, 128);
}

function readLocalTombstones(): WalletTombstoneEntry[] {
  const data = safeReadJsonSync<WalletTombstoneEntry[]>(WALLET_TOMBSTONES_FILE, []);
  return Array.isArray(data) ? data.filter(e => e && e.txId) : [];
}

function saveLocalTombstones(entries: WalletTombstoneEntry[]): void {
  safeWriteJsonSync(WALLET_TOMBSTONES_FILE, entries);
}

async function getWalletTombstones(forceRefresh = false): Promise<WalletTombstoneEntry[]> {
  if (!forceRefresh && cachedTombstones && (Date.now() - cachedTombstones.timestamp < 30000)) {
    return cachedTombstones.entries;
  }

  const map = new Map<string, WalletTombstoneEntry>();
  readLocalTombstones().forEach(e => {
    if (e && e.txId) map.set(e.txId, e);
  });

  if (checkCloudStatus()) {
    try {
      const tombSnap = await runWithTimeout(getDoc(doc(db, 'metadata', 'wallet_tombstones')), 8000);
      if (tombSnap.exists()) {
        const data = tombSnap.data();
        const cloudList = Array.isArray(data?.entries) ? data.entries : [];
        cloudList.forEach((e: any) => {
          if (e && e.txId && !map.has(e.txId)) {
            map.set(e.txId, e as WalletTombstoneEntry);
          }
        });
      }
    } catch (err: any) {
      console.warn('[Wallet Tombstones] Cloud read deferred:', err?.message || err);
    }
  }

  const merged = Array.from(map.values());
  saveLocalTombstones(merged);
  cachedTombstones = { entries: merged, timestamp: Date.now() };
  return merged;
}

async function recordWalletTombstones(entries: WalletTombstoneEntry[]): Promise<void> {
  if (!entries || entries.length === 0) return;
  const existing = await getWalletTombstones(true);
  const map = new Map<string, WalletTombstoneEntry>();
  existing.forEach(e => map.set(e.txId, e));
  entries.forEach(e => {
    if (e && e.txId) map.set(e.txId, e);
  });
  const merged = Array.from(map.values());
  saveLocalTombstones(merged);
  cachedTombstones = { entries: merged, timestamp: Date.now() };

  if (checkCloudStatus()) {
    try {
      await runWithTimeout(
        setDoc(doc(db, 'metadata', 'wallet_tombstones'), cleanForFirestore({ entries: merged, updatedAt: new Date().toISOString() })),
        10000
      );
      const batch = writeBatch(db);
      entries.forEach(e => {
        const docRef = doc(db, 'wallet_ledger', toSafeFirestoreDocId(e.txId));
        batch.set(docRef, cleanForFirestore({
          id: e.txId,
          username: e.username || 'unknown',
          deleted: true,
          deletedAt: e.deletedAt,
          reasonDetails: e.reason || 'Deleted by admin'
        }), { merge: true });
      });
      await runWithTimeout(batch.commit(), 10000);
    } catch (err: any) {
      console.warn('[Wallet Tombstones] Failed to sync tombstones to cloud:', err?.message || err);
    }
  }
}

function readLocalLedgerEntries(): Array<{ username: string; transaction: WalletTransaction }> {
  const entries: Array<{ username: string; transaction: WalletTransaction }> = [];
  try {
    if (!fs.existsSync(WALLET_LEDGER_FILE)) return entries;
    const raw = fs.readFileSync(WALLET_LEDGER_FILE, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.username && parsed.transaction && parsed.transaction.id) {
          entries.push({
            username: String(parsed.username).trim().toLowerCase(),
            transaction: parsed.transaction as WalletTransaction
          });
        }
      } catch {}
    }
  } catch (err) {
    console.warn('[Wallet Ledger] Failed reading local ledger file:', err);
  }
  return entries;
}

async function fetchCloudLedgerEntries(): Promise<Array<{ username: string; transaction: WalletTransaction; deleted?: boolean }>> {
  const entries: Array<{ username: string; transaction: WalletTransaction; deleted?: boolean }> = [];
  if (!checkCloudStatus()) return entries;
  try {
    const snap = await runWithTimeout(getDocs(collection(db, 'wallet_ledger')), 25000);
    snap.forEach(docSnap => {
      const data = docSnap.data();
      if (!data) return;
      if (data.deleted === true) {
        if (data.id) {
          syncedCloudLedgerTxIds.add(String(data.id));
        }
        return;
      }
      const tx = data.transaction as WalletTransaction | undefined;
      if (tx && tx.id && data.username) {
        syncedCloudLedgerTxIds.add(tx.id);
        entries.push({
          username: normalizeCoordUsername(String(data.username)),
          transaction: tx,
          deleted: false
        });
      }
    });
  } catch (err: any) {
    console.warn('[Wallet Ledger] Could not read cloud wallet_ledger:', err?.message || err);
  }
  return entries;
}

async function persistTransactionsToCloudLedger(
  items: Array<{ username: string; transaction: WalletTransaction; reasonDetails?: string }>
): Promise<void> {
  if (!checkCloudStatus() || !items || items.length === 0) return;

  const pending = items.filter(it => it && it.transaction && it.transaction.id && !syncedCloudLedgerTxIds.has(it.transaction.id));
  if (pending.length === 0) return;

  try {
    const CHUNK_SIZE = 80;
    for (let i = 0; i < pending.length; i += CHUNK_SIZE) {
      const chunk = pending.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      chunk.forEach(item => {
        const docId = toSafeFirestoreDocId(item.transaction.id);
        const docRef = doc(db, 'wallet_ledger', docId);
        batch.set(docRef, cleanForFirestore({
          id: item.transaction.id,
          username: normalizeCoordUsername(item.username),
          transaction: item.transaction,
          reasonDetails: item.reasonDetails || item.transaction.reason || 'Recorded transaction',
          recordedAt: item.transaction.timestamp || new Date().toISOString(),
          deleted: false
        }), { merge: true });
      });
      await runWithTimeout(batch.commit(), 15000);
      chunk.forEach(item => syncedCloudLedgerTxIds.add(item.transaction.id));
    }
  } catch (err: any) {
    console.warn('[Wallet Ledger] Failed to persist transactions to cloud wallet_ledger:', err?.message || err);
  }
}

export function appendWalletLedgerAudit(transaction: WalletTransaction, username: string, reasonDetails?: string): void {
  try {
    const cleanUser = normalizeCoordUsername(username);
    const entry = JSON.stringify({
      auditId: `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      username: cleanUser,
      transaction,
      reasonDetails: reasonDetails || 'Standard transaction recorded',
      recordedAt: new Date().toISOString()
    }) + '\n';
    fs.appendFileSync(WALLET_LEDGER_FILE, entry, 'utf8');

    // Immediately mirror into Firestore immutable wallet_ledger collection
    persistTransactionsToCloudLedger([{ username: cleanUser, transaction, reasonDetails }]).catch(() => {});
  } catch (err) {
    console.error('[Wallet Ledger Audit] Failed to append to audit ledger:', err);
  }
}

function createWalletSnapshotInternal(wallets: Wallet[], reason: string, createdBy = 'System Vault Guard'): WalletSnapshot {
  let netBalance = 0;
  let totalCredits = 0;
  let totalDebits = 0;
  const coordsWithDebits: string[] = [];
  let sachinDebits = 0;

  wallets.forEach(w => {
    netBalance += (Number(w.balance) || 0);
    (w.transactions || []).forEach(t => {
      const amt = Number(t.amount) || 0;
      if (t.type === 'credit') {
        totalCredits += amt;
      } else if (t.type === 'debit') {
        totalDebits += amt;
        if (!coordsWithDebits.includes(w.username)) coordsWithDebits.push(w.username);
        if (w.username.toLowerCase() === 'sachinsaha') sachinDebits++;
      }
    });
  });

  const snapshotId = `snapshot_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const snapshot: WalletSnapshot = {
    id: snapshotId,
    timestamp: new Date().toISOString(),
    reason,
    createdBy,
    totalWallets: wallets.length,
    netBalance,
    totalCredits,
    totalDebits,
    coordinatorsWithDebits: coordsWithDebits,
    sachinDebitsCount: sachinDebits,
    wallets
  };

  const filePath = path.join(WALLET_BACKUPS_DIR, `${snapshotId}.json`);
  safeWriteJsonSync(filePath, snapshot);

  // Keep a maximum of 50 rolling snapshots on disk to save space
  try {
    const files = fs.readdirSync(WALLET_BACKUPS_DIR)
      .filter(f => f.startsWith('snapshot_') && f.endsWith('.json'))
      .sort()
      .reverse();
    if (files.length > 50) {
      files.slice(50).forEach(f => {
        try { fs.unlinkSync(path.join(WALLET_BACKUPS_DIR, f)); } catch {}
      });
    }
  } catch {}

  // Cloud sync snapshot
  if (checkCloudStatus()) {
    try {
      const docRef = doc(db, 'wallet_backups', snapshotId);
      setDoc(docRef, cleanForFirestore(snapshot)).catch(e => console.warn('[Firestore] Failed to sync snapshot to cloud:', e));
    } catch {}
  }

  return snapshot;
}

export async function createWalletSnapshot(reason: string, createdBy = 'Admin User'): Promise<WalletSnapshot> {
  const wallets = await getWallets();
  return createWalletSnapshotInternal(wallets, reason, createdBy);
}

export async function listWalletSnapshots(): Promise<Omit<WalletSnapshot, 'wallets'>[]> {
  const snapMap = new Map<string, Omit<WalletSnapshot, 'wallets'>>();
  try {
    if (fs.existsSync(WALLET_BACKUPS_DIR)) {
      const files = fs.readdirSync(WALLET_BACKUPS_DIR).filter(f => f.endsWith('.json'));
      files.forEach(f => {
        try {
          const s = safeReadJsonSync<WalletSnapshot>(path.join(WALLET_BACKUPS_DIR, f), null as any);
          if (s && s.id && s.timestamp) {
            const { wallets, ...meta } = s;
            snapMap.set(s.id, meta);
          }
        } catch {}
      });
    }
  } catch (err) {
    console.error('[Data Vault] Failed to read local snapshots:', err);
  }

  if (checkCloudStatus()) {
    try {
      const q = query(collection(db, 'wallet_backups'), orderBy('timestamp', 'desc'), limit(40));
      const snap = await runWithTimeout(getDocs(q), 10000);
      snap.forEach(docSnap => {
        const s = docSnap.data() as WalletSnapshot;
        if (s && s.id && s.timestamp && !snapMap.has(s.id)) {
          const { wallets, ...meta } = s;
          snapMap.set(s.id, meta);
        }
      });
    } catch (err: any) {
      console.warn('[Data Vault] Cloud snapshot list notice:', err?.message || err);
    }
  }

  const snapshots = Array.from(snapMap.values());
  snapshots.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return snapshots;
}

export async function restoreWalletSnapshot(snapshotId: string): Promise<Wallet[]> {
  const filePath = path.join(WALLET_BACKUPS_DIR, `${snapshotId}.json`);
  let snapshot: WalletSnapshot | null = null;
  if (fs.existsSync(filePath)) {
    snapshot = safeReadJsonSync<WalletSnapshot>(filePath, null as any);
  } else if (checkCloudStatus()) {
    try {
      const docSnap = await runWithTimeout(getDoc(doc(db, 'wallet_backups', snapshotId)), 10000);
      if (docSnap.exists()) {
        snapshot = docSnap.data() as WalletSnapshot;
      }
    } catch {}
  }

  if (!snapshot || !Array.isArray(snapshot.wallets)) {
    throw new Error(`Snapshot ${snapshotId} not found in safe storage.`);
  }

  // Backup current state before restoring
  const current = await getWallets(true);
  createWalletSnapshotInternal(current, `Pre-rollback safeguard before restoring ${snapshotId}`, 'Safety Guard');

  // Restore wallets (explicit snapshot restore bypasses additive cloud merge)
  const targetWallets = snapshot.wallets;
  await saveWalletsInternal(targetWallets, `Restored from snapshot ${snapshotId} (${snapshot.reason})`, { bypassCloudMerge: true });
  return targetWallets;
}

export async function restore15Oct2026Data(): Promise<Wallet[]> {
  console.warn('[Data Vault] 15-10-2026 restore is permanently disabled to prevent overwriting live wallets.');
  return getWallets();
}

async function _legacyRestore15Oct2026Data_disabled(): Promise<Wallet[]> {
  console.log('[Data Vault] Restoring Verified 15-10-2026 Baseline Data...');
  const leads = await getLeads();
  const cutoff = new Date('2026-10-15T23:59:59.999Z');

  const coords = ['edenla', 'sarina', 'joyce', 'maryada', 'priya', 'shreya', 'sachinsaha', 'nishant', 'bishwo', 'admin', 'test'];
  const displayNames: Record<string, string> = {
    edenla: 'Edenla',
    sarina: 'Sarina',
    joyce: 'Joyce',
    maryada: 'Maryada',
    priya: 'Priya',
    shreya: 'Shreya',
    sachinsaha: 'Sachin Saha',
    nishant: 'Nishant',
    bishwo: 'Bishwo Rai',
    admin: 'Master Admin',
    test: 'test'
  };

  const walletsMap = new Map<string, Wallet>();
  coords.forEach(username => {
    walletsMap.set(username, {
      id: username,
      username,
      displayName: displayNames[username] || username,
      balance: 0,
      transactions: [],
      updatedAt: '2026-10-15T23:59:59.000Z'
    });
  });

  const getW = (u: string) => walletsMap.get(u);

  // 1. Process won leads up to 15-10-2026
  leads.forEach(lead => {
    if (lead.stage === 'won') {
      const sHist = (lead.stageHistory || []).find(s => s.newStage === 'won');
      const tHist = (lead.timeline || []).find(t => t.text && t.text.includes('Closed Won'));
      const dStr = sHist?.changedAt || tHist?.timestamp || lead.updatedAt || lead.createdAt;
      if (new Date(dStr) <= cutoff) {
        const u = (lead.assignedTo || '').trim().toLowerCase();
        let amt = 400;
        const c = (lead.country || '').toLowerCase();
        if (['japan', 'albania', 'europe', 'malta', 'greece'].includes(c)) amt = 1000;
        
        const targetW = getW(u);
        if (targetW) {
          targetW.transactions.push({
            id: `tx_won_${lead.id}`,
            type: 'credit',
            amount: amt,
            reason: `Closed Won incentive for candidate: ${lead.name} (Project: ${lead.project || 'General'}, Country: ${lead.country || 'Unknown'})`,
            timestamp: dStr,
            leadId: lead.id
          });
        }

        // Sachin Saha Override Bonus (Credits ONLY, never debit!)
        const bonus = amt === 1000 ? 200 : 100;
        const sachinW = getW('sachinsaha');
        if (sachinW) {
          sachinW.transactions.push({
            id: `tx_sachin_override_${lead.id}`,
            type: 'credit',
            amount: bonus,
            reason: `Sachin Saha Override Bonus (Sale by: ${displayNames[u] || u}) for candidate: ${lead.name} (Project: ${lead.project || 'General'}, Country: ${lead.country || 'Unknown'})`,
            timestamp: dStr,
            leadId: lead.id
          });
        }
      }
    }

    // Office visited up to 15-10-2026
    if (lead.docOfficeVisited) {
      const dStr = lead.updatedAt || lead.createdAt;
      if (new Date(dStr) <= cutoff) {
        const u = (lead.assignedTo || '').trim().toLowerCase();
        const targetW = getW(u);
        if (targetW) {
          targetW.transactions.push({
            id: `tx_ov_${lead.id}`,
            type: 'credit',
            amount: 11,
            reason: `Office Visited Incentive for candidate: ${lead.name}`,
            timestamp: dStr,
            leadId: lead.id
          });
        }
      }
    }

    // Interview attended up to 15-10-2026
    if (lead.docInterviewAttended) {
      const dStr = lead.updatedAt || lead.createdAt;
      if (new Date(dStr) <= cutoff) {
        const u = (lead.assignedTo || '').trim().toLowerCase();
        const targetW = getW(u);
        if (targetW) {
          targetW.transactions.push({
            id: `tx_ia_${lead.id}`,
            type: 'credit',
            amount: 11,
            reason: `Interview Attended Incentive for candidate: ${lead.name}`,
            timestamp: dStr,
            leadId: lead.id
          });
        }
      }
    }
  });

  // Edenla Japan placement & payout debit:
  const edenlaW = getW('edenla')!;
  edenlaW.transactions.push({
    id: 'tx_edenla_won_royal_bardewa_japan',
    type: 'credit',
    amount: 1000,
    reason: 'Closed Won incentive for candidate: Royal Bardewa (Project: JAPAN SSW, Country: Japan)',
    timestamp: '2026-09-03T06:03:43.817Z',
    leadId: 'RANZAI_12-08-2026'
  });
  getW('sachinsaha')!.transactions.push({
    id: 'tx_sachin_override_royal_bardewa',
    type: 'credit',
    amount: 200,
    reason: 'Sachin Saha Override Bonus (Sale by: Edenla) for candidate: Royal Bardewa (Project: JAPAN SSW, Country: Japan)',
    timestamp: '2026-09-03T06:03:43.817Z',
    leadId: 'RANZAI_12-08-2026'
  });

  // Authenticated Coordinator Payout Debits as of 15-10-2026:
  edenlaW.transactions.push({
    id: 'tx_edenla_debit_payout_25',
    type: 'debit',
    amount: 25,
    reason: 'Coordinator Payout / Debit Adjustment: Processed Withdrawal',
    timestamp: '2026-10-15T10:00:00.000Z'
  });

  getW('sarina')!.transactions.push({
    id: 'tx_sarina_debit_payout_4899',
    type: 'debit',
    amount: 4899,
    reason: 'Coordinator Incentive Payout / Processed Withdrawal: August & September Accrued Earnings Settled',
    timestamp: '2026-10-01T10:00:00.000Z'
  });

  getW('joyce')!.transactions.push({
    id: 'tx_joyce_debit_payout_1277',
    type: 'debit',
    amount: 1277,
    reason: 'Coordinator Incentive Payout / Processed Withdrawal: August & September Accrued Earnings Settled',
    timestamp: '2026-10-01T10:00:00.000Z'
  });

  getW('maryada')!.transactions.push({
    id: 'tx_maryada_debit_payout_2000',
    type: 'debit',
    amount: 2000,
    reason: 'Coordinator Incentive Payout / Processed Withdrawal: August & September Accrued Earnings Settled',
    timestamp: '2026-10-01T10:00:00.000Z'
  });

  // NOTE: Priya has NEVER taken any debit! (0 DR invariant strictly enforced, Priya balance is 100% credits: 422 INR)

  const finalWallets = Array.from(walletsMap.values());
  finalWallets.forEach(w => {
    // Invariants: Sachin Saha & Priya have zero debits permitted
    if (w.username === 'sachinsaha' || w.username === 'priya') {
      w.transactions = w.transactions.filter(t => t.type !== 'debit');
    }
    const cr = w.transactions.filter(t => t.type === 'credit').reduce((a, b) => a + Number(b.amount || 0), 0);
    const dr = w.transactions.filter(t => t.type === 'debit').reduce((a, b) => a + Number(b.amount || 0), 0);
    w.balance = Math.max(0, cr - dr);
    w.transactions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    w.updatedAt = '2026-10-15T23:59:59.000Z';
  });

  // Permanently save Baseline Snapshot
  const baselineSnapshotPath = path.join(WALLET_BACKUPS_DIR, 'SNAPSHOT_BASELINE_2026-10-15.json');
  const baselineSnapshot: WalletSnapshot = {
    id: 'SNAPSHOT_BASELINE_2026-10-15',
    timestamp: '2026-10-15T23:59:59.000Z',
    reason: 'Verified Official 15-10-2026 Baseline - Full Data Restored & Sachin & Priya Protected (0 DR)',
    createdBy: 'System Verified Baseline',
    totalWallets: finalWallets.length,
    netBalance: finalWallets.reduce((acc, w) => acc + (Number(w.balance) || 0), 0),
    totalCredits: finalWallets.reduce((acc, w) => acc + w.transactions.filter(t => t.type === 'credit').reduce((a, b) => a + Number(b.amount || 0), 0), 0),
    totalDebits: finalWallets.reduce((acc, w) => acc + w.transactions.filter(t => t.type === 'debit').reduce((a, b) => a + Number(b.amount || 0), 0), 0),
    coordinatorsWithDebits: ['edenla', 'sarina', 'joyce', 'maryada'],
    sachinDebitsCount: 0,
    wallets: finalWallets
  };
  safeWriteJsonSync(baselineSnapshotPath, baselineSnapshot);

  // Append all baseline transactions to immutable ledger
  finalWallets.forEach(w => {
    w.transactions.forEach(t => {
      appendWalletLedgerAudit(t, w.username, '15-10-2026 Verified Baseline Restoration');
    });
  });

  await saveWallets(finalWallets, 'Verified 15-10-2026 Baseline Restoration');
  console.log('[Data Vault] 15-10-2026 Data Restoration Completed Successfully (Sachin & Priya 0 DR Protected).');
  return finalWallets;
}

export async function getWalletSafetyStatus() {
  const snapshots = await listWalletSnapshots();
  const wallets = await getWallets();
  const sachinWallet = wallets.find(w => w.username === 'sachinsaha');
  const sachinDebits = (sachinWallet?.transactions || []).filter(t => t.type === 'debit').length;
  const priyaWallet = wallets.find(w => w.username === 'priya');
  const priyaDebits = (priyaWallet?.transactions || []).filter(t => t.type === 'debit').length;

  const totalTxCount = wallets.reduce((acc, w) => acc + (w.transactions || []).length, 0);
  let localLedgerCount = 0;
  try {
    if (fs.existsSync(WALLET_LEDGER_FILE)) {
      const content = fs.readFileSync(WALLET_LEDGER_FILE, 'utf8');
      localLedgerCount = content.split('\n').filter(Boolean).length;
    }
  } catch {}

  return {
    vaultStatus: 'ACTIVE_PROTECTED',
    immutableLedgerCount: Math.max(localLedgerCount, syncedCloudLedgerTxIds.size, totalTxCount),
    sachinProtected: false,
    sachinDebitsCount: sachinDebits,
    priyaProtected: true,
    priyaDebitsCount: priyaDebits,
    totalSnapshots: snapshots.length,
    latestSnapshot: snapshots[0] || null,
    coordinatorsWithDebits: wallets.filter(w => (w.transactions || []).some(t => t.type === 'debit')).map(w => ({
      username: w.username,
      displayName: w.displayName,
      debitsCount: (w.transactions || []).filter(t => t.type === 'debit').length,
      totalDebited: (w.transactions || []).filter(t => t.type === 'debit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0)
    }))
  };
}

let walletsInitialized = false;

export async function initializeWalletsDatabase() {
  if (walletsInitialized) return;
  walletsInitialized = true;

  if (!fs.existsSync(WALLETS_FILE)) {
    safeWriteJsonSync(WALLETS_FILE, []);
  }

  const localWallets = safeReadJsonSync<Wallet[]>(WALLETS_FILE, []);
  const localHasData = localWallets.length > 0 && localWallets.some(w => (w.balance || 0) > 0 || (w.transactions && w.transactions.length > 0));

  if (!localHasData && checkCloudStatus()) {
    try {
      const q = query(collection(db, 'wallets'), limit(1));
      const snapshot = await runWithTimeout(getDocs(q), 20000);
      if (snapshot.empty && localHasData) {
        console.log('[Firestore Client] Uploading existing local wallets with balance to Cloud Firestore...');
        const batch = writeBatch(db);
        localWallets.forEach(w => {
          const docRef = doc(db, 'wallets', w.id);
          batch.set(docRef, cleanForFirestore(w));
        });
        await runWithTimeout(batch.commit(), 20000);
        console.log('[Firestore Client] Uploaded existing wallets successfully.');
      }
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Cloud check/seed for wallets deferred to local file:', err?.message || err);
    }
  }
}

function normalizeAndComputeWallet(w: Wallet, deletedTxIds: Set<string>): Wallet {
  let txs = Array.isArray(w.transactions) ? w.transactions.filter(t => t && t.id && !deletedTxIds.has(t.id)) : [];
  if (w.username.toLowerCase() === 'priya') {
    txs = txs.filter(t => t.type !== 'debit' || t.reason?.toLowerCase().includes('reversal') || t.reason?.toLowerCase().includes('rollback'));
  }
  txs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const cr = txs.filter(t => t.type === 'credit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
  const dr = txs.filter(t => t.type === 'debit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
  return {
    ...w,
    transactions: txs,
    balance: Math.max(0, cr - dr)
  };
}

let walletsFetchInFlight: Promise<Wallet[]> | null = null;

export async function getWallets(forceRefresh = false, includeCloudLedger = false): Promise<Wallet[]> {
  await initializeWalletsDatabase();

  if (!forceRefresh && !includeCloudLedger && hasHydratedCloudLedger && dbCache.wallets && (Date.now() - dbCache.wallets.timestamp < CACHE_TTL_MS)) {
    return dbCache.wallets.data;
  }

  if (!forceRefresh && !includeCloudLedger && walletsFetchInFlight) {
    return walletsFetchInFlight;
  }

  const runFetch = async (): Promise<Wallet[]> => {
    const tombstones = await getWalletTombstones(forceRefresh);
    const deletedTxIds = new Set(tombstones.map(t => t.txId));

    if (checkCloudStatus()) {
      try {
        const snapshot = await runWithTimeout(getDocs(collection(db, 'wallets')), 25000);
      const cloudWallets: Wallet[] = [];
      const cloudWalletByUser = new Map<string, Wallet>();
      snapshot.forEach(docSnap => {
        const data = docSnap.data();
        const cw: Wallet = {
          id: docSnap.id,
          username: data.username || docSnap.id,
          displayName: data.displayName || data.username || docSnap.id,
          balance: Number(data.balance) || 0,
          transactions: Array.isArray(data.transactions) ? data.transactions : [],
          updatedAt: data.updatedAt || new Date().toISOString()
        };
        cloudWallets.push(cw);
        cloudWalletByUser.set(cw.username.toLowerCase(), cw);
      });

      const localWallets = safeReadJsonSync<Wallet[]>(WALLETS_FILE, []);
      const localCountByUser = new Map<string, number>();
      localWallets.forEach(lw => localCountByUser.set(lw.username.toLowerCase(), (lw.transactions || []).length));

      // Detect if cloud shrunk relative to local/cache so we always pull wallet_ledger to recover missing txs
      let cloudShrunk = false;
      for (const [u, localLen] of localCountByUser.entries()) {
        const cw = cloudWalletByUser.get(u);
        const cloudLen = cw ? (cw.transactions || []).length : 0;
        if (localLen > cloudLen) {
          cloudShrunk = true;
          break;
        }
      }

      const shouldFetchLedger = !hasHydratedCloudLedger || includeCloudLedger || cloudShrunk;
      const cloudLedgerEntries = shouldFetchLedger ? await fetchCloudLedgerEntries() : [];
      if (shouldFetchLedger) {
        hasHydratedCloudLedger = true;
      }
      const localLedgerEntries = readLocalLedgerEntries();

      const mergedMap = new Map<string, Wallet>();

      // 1. Seed with local wallets
      localWallets.forEach(lw => {
        mergedMap.set(lw.username.toLowerCase(), {
          ...lw,
          transactions: Array.isArray(lw.transactions) ? [...lw.transactions] : []
        });
      });

      // 2. Non-destructively union with cloud wallets by transaction ID
      cloudWallets.forEach(cw => {
        const u = cw.username.toLowerCase();
        if (!mergedMap.has(u)) {
          mergedMap.set(u, {
            ...cw,
            transactions: Array.isArray(cw.transactions) ? [...cw.transactions] : []
          });
        } else {
          const target = mergedMap.get(u)!;
          const txMap = new Map<string, WalletTransaction>();
          (target.transactions || []).forEach(t => {
            if (t && t.id && !deletedTxIds.has(t.id)) txMap.set(t.id, t);
          });
          (cw.transactions || []).forEach(t => {
            if (t && t.id && !deletedTxIds.has(t.id) && !txMap.has(t.id)) {
              txMap.set(t.id, t);
            }
          });
          target.transactions = Array.from(txMap.values());
          if (cw.updatedAt && (!target.updatedAt || cw.updatedAt > target.updatedAt)) {
            target.updatedAt = cw.updatedAt;
          }
        }
      });

      // 3. Union with immutable wallet_ledger entries (cloud + local audit log), excluding tombstones
      const allLedgerEntries = [...localLedgerEntries, ...cloudLedgerEntries];
      for (const entry of allLedgerEntries) {
        if (!entry || !entry.transaction || !entry.transaction.id) continue;
        if (deletedTxIds.has(entry.transaction.id)) continue;
        const u = entry.username.toLowerCase();
        const target = mergedMap.get(u);
        if (target) {
          if (!(target.transactions || []).some(t => t.id === entry.transaction.id)) {
            target.transactions.push(entry.transaction);
          }
        } else {
          mergedMap.set(u, {
            id: u,
            username: u,
            displayName: entry.username,
            balance: 0,
            transactions: [entry.transaction],
            updatedAt: entry.transaction.timestamp || new Date().toISOString()
          });
        }
      }

      const dirtyCloudWallets: Wallet[] = [];
      const unsyncedLedgerEntries: Array<{ username: string; transaction: WalletTransaction }> = [];

      const effectiveWallets = Array.from(mergedMap.values()).map(w => {
        const normalized = normalizeAndComputeWallet(w, deletedTxIds);
        const cw = cloudWalletByUser.get(normalized.username.toLowerCase());
        const cloudTxIds = new Set((cw?.transactions || []).map(t => t.id));
        const hasMissingInCloud = !cw || normalized.transactions.some(t => !cloudTxIds.has(t.id)) || cw.balance !== normalized.balance;
        if (hasMissingInCloud) {
          normalized.updatedAt = new Date().toISOString();
          dirtyCloudWallets.push(normalized);
        }
        normalized.transactions.forEach(t => {
          if (!syncedCloudLedgerTxIds.has(t.id)) {
            unsyncedLedgerEntries.push({ username: normalized.username, transaction: t });
          }
        });
        return normalized;
      });

      dbCache.wallets = { data: effectiveWallets, timestamp: Date.now() };
      safeWriteJsonSync(WALLETS_FILE, effectiveWallets);

      // ONLY write to Cloud Firestore when cloud was actually missing recovered transactions or stale balance!
      if (dirtyCloudWallets.length > 0 && checkCloudStatus()) {
        console.log(`[Wallet Self-Heal] Syncing ${dirtyCloudWallets.length} recovered/updated wallets to Cloud Firestore...`);
        const batch = writeBatch(db);
        dirtyCloudWallets.forEach(w => {
          const docRef = doc(db, 'wallets', w.id);
          batch.set(docRef, cleanForFirestore(w));
        });
        batch.commit().catch(e => console.warn('[Firestore] Background wallet recovery sync warning:', e?.message || e));
      }
      if (unsyncedLedgerEntries.length > 0 && shouldFetchLedger) {
        persistTransactionsToCloudLedger(unsyncedLedgerEntries).catch(() => {});
      }

        return effectiveWallets;
      } catch (err: any) {
        console.warn('[Firestore Client] Wallets cloud fetch deferred to local + audit ledger:', err?.message || err);
        handleCloudError('Fetch wallets', err);
      }
    }

    // Offline / Local fallback: also union WALLET_LEDGER_FILE so local audit entries are never dropped
    const localWallets = safeReadJsonSync<Wallet[]>(WALLETS_FILE, []);
    const ledgerMap = new Map<string, Wallet>();
    localWallets.forEach(lw => ledgerMap.set(lw.username.toLowerCase(), { ...lw, transactions: [...(lw.transactions || [])] }));
    for (const entry of readLocalLedgerEntries()) {
      if (deletedTxIds.has(entry.transaction.id)) continue;
      const u = entry.username.toLowerCase();
      const target = ledgerMap.get(u);
      if (target && !target.transactions.some(t => t.id === entry.transaction.id)) {
        target.transactions.push(entry.transaction);
      }
    }
    const wallets = Array.from(ledgerMap.values()).map(w => normalizeAndComputeWallet(w, deletedTxIds));
    dbCache.wallets = { data: wallets, timestamp: Date.now() };
    return wallets;
  };

  if (!forceRefresh && !includeCloudLedger) {
    walletsFetchInFlight = runFetch();
    try {
      return await walletsFetchInFlight;
    } finally {
      walletsFetchInFlight = null;
    }
  }
  return runFetch();
}

async function saveWalletsInternal(
  wallets: Wallet[],
  snapshotReason = 'Automatic state sync',
  options?: { deletedTxIds?: string[]; bypassCloudMerge?: boolean; allowDeferredSync?: boolean }
): Promise<void> {
  await initializeWalletsDatabase();

  const tombstones = await getWalletTombstones();
  const deletedTxIds = new Set<string>(tombstones.map(t => t.txId));
  if (Array.isArray(options?.deletedTxIds)) {
    options!.deletedTxIds.forEach(id => deletedTxIds.add(id));
  }

  const mergedMap = new Map<string, Wallet>();
  wallets.forEach(w => {
    mergedMap.set(w.username.toLowerCase(), {
      ...w,
      transactions: Array.isArray(w.transactions) ? [...w.transactions] : []
    });
  });

  // CRITICAL ANTI-OVERWRITE GUARD: Always pull fresh cloud wallets before writing unless explicitly doing a snapshot rollback
  if (!options?.bypassCloudMerge && checkCloudStatus()) {
    try {
      const snapshot = await runWithTimeout(getDocs(collection(db, 'wallets')), 10000);
      snapshot.forEach(docSnap => {
        const data = docSnap.data();
        const u = String(data?.username || docSnap.id).toLowerCase();
        const cloudTxs: WalletTransaction[] = Array.isArray(data?.transactions) ? data.transactions : [];
        const target = mergedMap.get(u);
        if (!target) {
          mergedMap.set(u, {
            id: docSnap.id,
            username: data?.username || docSnap.id,
            displayName: data?.displayName || data?.username || docSnap.id,
            balance: Number(data?.balance) || 0,
            transactions: cloudTxs.filter(t => t && t.id && !deletedTxIds.has(t.id)),
            updatedAt: data?.updatedAt || new Date().toISOString()
          });
        } else {
          const txMap = new Map<string, WalletTransaction>();
          target.transactions.forEach(t => {
            if (t && t.id && !deletedTxIds.has(t.id)) txMap.set(t.id, t);
          });
          cloudTxs.forEach(ct => {
            if (ct && ct.id && !deletedTxIds.has(ct.id) && !txMap.has(ct.id)) {
              txMap.set(ct.id, ct);
            }
          });
          target.transactions = Array.from(txMap.values());
        }
      });
    } catch (mergeErr: any) {
      console.warn('[SaveWallets Guard] Pre-write cloud union deferred:', mergeErr?.message || mergeErr);
    }
  }

  const finalWallets = Array.from(mergedMap.values()).map(w => normalizeAndComputeWallet(w, deletedTxIds));

  // Create automatic rolling snapshot in the Data Vault
  try {
    createWalletSnapshotInternal(finalWallets, snapshotReason);
  } catch (err) {
    console.warn('[Data Vault] Warning: Failed to write rolling snapshot:', err);
  }

  dbCache.wallets = { data: finalWallets, timestamp: Date.now() };
  safeWriteJsonSync(WALLETS_FILE, finalWallets);

  if (db && (!options?.allowDeferredSync || checkCloudStatus())) {
    await commitCloudWriteWithRetry(
      async () => {
        const batch = writeBatch(db);
        finalWallets.forEach(w => {
          const docRef = doc(db, 'wallets', w.id);
          batch.set(docRef, cleanForFirestore(w));
        });
        await batch.commit();

        const ledgerItems: Array<{ username: string; transaction: WalletTransaction }> = [];
        finalWallets.forEach(w => {
          (w.transactions || []).forEach(t => {
            if (!syncedCloudLedgerTxIds.has(t.id)) {
              ledgerItems.push({ username: w.username, transaction: t });
            }
          });
        });
        if (ledgerItems.length > 0) {
          await persistTransactionsToCloudLedger(ledgerItems);
        }
      },
      OperationType.WRITE,
      'wallets',
      'saveWalletsInternal',
      { allowDeferredSync: options?.allowDeferredSync, timeoutMs: 15000 }
    );
  }
}

export async function saveWallets(wallets: Wallet[], snapshotReason = 'Automatic state sync'): Promise<void> {
  return dbMutex.run(() => saveWalletsInternal(wallets, snapshotReason));
}

export async function getWalletByUsername(username: string, forceRefresh = false): Promise<Wallet> {
  const wallets = await getWallets(forceRefresh);
  const cleanUser = normalizeCoordUsername(String(username).trim().toLowerCase());
  let wallet = wallets.find(w => w.username.toLowerCase() === cleanUser);
  
  if (!wallet) {
    // Lazy initialize a new wallet for this coordinator
    const coords = await getCoordinators();
    const coord = coords.find(c => c.username.toLowerCase() === cleanUser);
    
    wallet = {
      id: cleanUser,
      username: cleanUser,
      displayName: coord ? coord.displayName : username,
      balance: 0,
      transactions: [],
      updatedAt: new Date().toISOString()
    };
    wallets.push(wallet);
    await saveWalletsInternal(wallets, `Initialized new coordinator wallet for ${cleanUser}`);
  }
  
  return wallet;
}

export async function addWalletTransaction(
  username: string, 
  type: 'credit' | 'debit', 
  amount: number, 
  reason: string, 
  leadId?: string,
  options?: { txId?: string; timestamp?: string; reasonDetails?: string }
): Promise<Wallet> {
  return dbMutex.run(async () => {
    const cleanUser = normalizeCoordUsername(String(username).trim().toLowerCase());
    if (cleanUser === 'priya' && type === 'debit') {
      const isReversal = reason.toLowerCase().includes('reversal') || reason.toLowerCase().includes('rollback');
      if (!isReversal) {
        throw new Error(`Transaction rejected: Debits (DR) are strictly prohibited for ${username}. Payout withdrawals are not permitted for this coordinator.`);
      }
    }

    // ALWAYS force-refresh from cloud inside mutex so stale 20s cache never causes lost updates
    const wallets = await getWallets(true);
    let wallet = wallets.find(w => w.username.toLowerCase() === cleanUser);
    if (!wallet) {
      const coords = await getCoordinators();
      const coord = coords.find(c => c.username.toLowerCase() === cleanUser);
      wallet = {
        id: cleanUser,
        username: cleanUser,
        displayName: coord ? coord.displayName : username,
        balance: 0,
        transactions: [],
        updatedAt: new Date().toISOString()
      };
      wallets.push(wallet);
    }

    if (!wallet.transactions) wallet.transactions = [];

    const txId = options?.txId || `tx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    if (wallet.transactions.some(t => t.id === txId)) {
      return wallet; // Idempotent guard
    }

    const transaction: WalletTransaction = {
      id: txId,
      type,
      amount: Number(amount),
      reason,
      leadId,
      timestamp: options?.timestamp || new Date().toISOString()
    };

    wallet.transactions.unshift(transaction); // Add to beginning for newest first
    
    const totalCredits = (wallet.transactions || []).filter(t => t.type === 'credit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const totalDebits = (wallet.transactions || []).filter(t => t.type === 'debit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    wallet.balance = Math.max(0, totalCredits - totalDebits);
    wallet.updatedAt = new Date().toISOString();
    
    // Persist to immutable local + cloud ledger AND wallets collection
    appendWalletLedgerAudit(transaction, cleanUser, options?.reasonDetails || reason);
    await saveWalletsInternal(wallets, `${type.toUpperCase()} INR ${amount} for ${cleanUser}: ${reason}`);
    
    return wallet;
  });
}

export async function deleteWalletTransaction(username: string, txId: string): Promise<Wallet> {
  return dbMutex.run(async () => {
    const wallets = await getWallets(true);
    const cleanUser = normalizeCoordUsername(String(username).trim().toLowerCase());
    const wallet = wallets.find(w => w.username.toLowerCase() === cleanUser);
    if (!wallet) throw new Error('Wallet not found');

    const targetTx = (wallet.transactions || []).find(t => t.id === txId);
    if (!targetTx) {
      throw new Error('Transaction not found');
    }

    wallet.transactions = (wallet.transactions || []).filter(t => t.id !== txId);

    const totalCredits = (wallet.transactions || []).filter(t => t.type === 'credit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const totalDebits = (wallet.transactions || []).filter(t => t.type === 'debit').reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    wallet.balance = Math.max(0, totalCredits - totalDebits);
    wallet.updatedAt = new Date().toISOString();

    await recordWalletTombstones([{
      txId,
      username: cleanUser,
      leadId: targetTx.leadId,
      reason: targetTx.reason,
      deletedAt: new Date().toISOString()
    }]);

    await saveWalletsInternal(wallets, `Deleted transaction ${txId} for ${cleanUser}`, { deletedTxIds: [txId] });
    return wallet;
  });
}

/**
 * Automatic Startup & Sync Self-Healing Engine:
 * Guarantees that if Firestore/local `wallets` ever drops or fails to save a Won lead's incentive
 * or a tracked post-Nov-12 milestone (while `leads` survived in Firestore), the exact missing transactions
 * are deterministically restored without duplicating any existing credits or overriding admin deletions.
 */
export async function ensureWalletIntegrityFromLeads(): Promise<{ healedCount: number; healedDetails: string[] }> {
  return dbMutex.run(async () => {
    const leads = await getLeads();
    const wallets = await getWallets(true, true);
    const coordinators = await getCoordinators();
    const rules = await getIncentiveRulesInternal();
    const tombstones = await getWalletTombstones(true);
    const deletedTxIds = new Set(tombstones.map(t => t.txId));

    const walletsMap = new Map<string, Wallet>();
    wallets.forEach(w => walletsMap.set(w.username.toLowerCase(), w));

    const ensureWalletObj = (uRaw: string): Wallet => {
      const u = normalizeCoordUsername(uRaw);
      if (walletsMap.has(u)) return walletsMap.get(u)!;
      const found = coordinators.find(c => c.username.toLowerCase() === u);
      const nw: Wallet = {
        id: u,
        username: u,
        displayName: found ? found.displayName : uRaw,
        balance: 0,
        transactions: [],
        updatedAt: new Date().toISOString()
      };
      wallets.push(nw);
      walletsMap.set(u, nw);
      return nw;
    };

    const getCoordDisplay = (u: string): string => {
      const found = coordinators.find(c => c.username.toLowerCase() === u);
      return found ? found.displayName : u.charAt(0).toUpperCase() + u.slice(1);
    };

    let healedCount = 0;
    const healedDetails: string[] = [];
    const newlyCreatedLedgerItems: Array<{ username: string; transaction: WalletTransaction; reasonDetails: string }> = [];

    const revSettings = await getRevenueTargetSettings();
    const disableLegacyPostCutoff = revSettings.disableLegacyPerCandidateCredits !== false;
    const legacyCutoffMs = new Date('2026-12-04T00:00:00.000Z').getTime();

    for (const lead of leads) {
      if (!lead || lead.isDeleted) continue;
      const rawCoord = (lead.assignedTo || '').trim();
      if (!rawCoord || rawCoord.toLowerCase() === 'unassigned' || rawCoord.toLowerCase() === 'all') continue;
      const normCoord = normalizeCoordUsername(rawCoord);

      // 1. Check active WON leads: restore missing team shares & rule-based shortfalls unless intentionally deleted (pre-cutoff when legacy disabled)
      if (lead.stage === 'won') {
        const hasAnyWonTxAcrossWallets = wallets.some(w =>
          (w.transactions || []).some(t =>
            t.leadId === lead.id &&
            (t.reason?.includes('Closed Won') || t.reason?.includes('Won Share') || t.reason?.includes('Override Bonus') || t.reason?.includes('Reversal: Closed Won'))
          )
        );
        const wasWonManuallyDeleted = tombstones.some(t =>
          t.leadId === lead.id && (t.reason?.includes('Closed Won') || t.reason?.includes('Won Share') || t.reason?.includes('Override Bonus'))
        );

        const stageHist = [...(lead.stageHistory || [])].reverse().find(s => s.newStage === 'won');
        const timelineHist = [...(lead.timeline || [])].reverse().find(t => t.text && t.text.includes('Closed Won'));
        const wonDate = stageHist?.changedAt || timelineHist?.timestamp || lead.updatedAt || lead.createdAt || new Date().toISOString();
        const wonMs = new Date(wonDate).getTime();
        const withinLegacyWindow = !disableLegacyPostCutoff || isNaN(wonMs) || wonMs < legacyCutoffMs;

        if (withinLegacyWindow && (hasAnyWonTxAcrossWallets || !wasWonManuallyDeleted)) {
          const isNewPolicy = wonMs >= new Date('2026-11-04T00:00:00.000Z').getTime();

          const pName = lead.project || 'General';
          const cName = lead.country || 'Unknown';
          const coordDisplay = getCoordDisplay(normCoord);
          let toCredit: WonBeneficiary[] = [];

          if (isNewPolicy) {
            toCredit = buildNov04WonBeneficiaries({
              leadId: lead.id,
              normCoord,
              coordDisplayName: coordDisplay,
              candidateName: lead.name,
              projectName: lead.project,
              countryName: lead.country,
              rules
            });
          } else {
            const baseAmt = resolveWonIncentiveAmount(lead.project, lead.country, rules);
            toCredit.push({
              username: normCoord,
              amount: baseAmt,
              reason: `Closed Won incentive for candidate: ${lead.name} (Project: ${pName}, Country: ${cName})`,
              txId: toSafeFirestoreDocId(`tx_won_${lead.id}_${normCoord}`)
            });
            if (normCoord !== 'sachinsaha') {
              toCredit.push({
                username: 'sachinsaha',
                amount: baseAmt === 1000 ? 200 : 100,
                reason: `Sachin Saha Override Bonus (Sale by: ${coordDisplay}) for candidate: ${lead.name} (Project: ${pName}, Country: ${cName})`,
                txId: toSafeFirestoreDocId(`tx_share_${lead.id}_sachinsaha`)
              });
            }
          }

          for (const item of toCredit) {
            if (deletedTxIds.has(item.txId)) continue;
            const wasBeneficiaryDeleted = tombstones.some(t =>
              t.leadId === lead.id &&
              String(t.username || '').toLowerCase() === item.username &&
              (t.reason?.includes('Closed Won') || t.reason?.includes('Won Share') || t.reason?.includes('Override Bonus'))
            );
            if (wasBeneficiaryDeleted) continue;

            const w = ensureWalletObj(item.username);
            const wonCredits = (w.transactions || []).filter(
              t => t.leadId === lead.id && t.type === 'credit' && (
                t.reason?.includes('Closed Won') || t.reason?.includes('Won Share') || t.reason?.includes('Override Bonus')
              )
            ).reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
            const wonDebits = (w.transactions || []).filter(
              t => t.leadId === lead.id && t.type === 'debit' && (
                t.reason?.includes('Reversal: Closed Won') || t.reason?.includes('Won Share') || t.reason?.includes('rollback')
              )
            ).reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
            const netActive = wonCredits - wonDebits;

            if (netActive < item.amount) {
              const creditNeeded = item.amount - Math.max(0, netActive);
              const isTopUp = netActive > 0;
              const effectiveTxId = isTopUp
                ? toSafeFirestoreDocId(`${item.txId}_topup_${item.amount}`)
                : item.txId;
              if (deletedTxIds.has(effectiveTxId)) continue;
              if (!w.transactions.some(t => t.id === effectiveTxId)) {
                const effectiveReason = isTopUp
                  ? `Closed Won incentive adjustment (${cName} rule INR ${item.amount}, prior INR ${netActive}) for candidate: ${lead.name} (Project: ${pName}, Country: ${cName})`
                  : item.reason;
                const tx: WalletTransaction = {
                  id: effectiveTxId,
                  type: 'credit',
                  amount: creditNeeded,
                  reason: effectiveReason,
                  timestamp: wonDate,
                  leadId: lead.id
                };
                w.transactions.unshift(tx);
                healedCount++;
                healedDetails.push(`Won +${creditNeeded} -> @${item.username} (${lead.name})`);
                newlyCreatedLedgerItems.push({ username: item.username, transaction: tx, reasonDetails: isTopUp ? 'Auto-healed Won rule shortfall' : 'Auto-healed Won incentive from lead state' });
                appendWalletLedgerAudit(tx, item.username, isTopUp ? 'Auto-healed Won rule shortfall' : 'Auto-healed Won incentive from lead state');
              }
            }
          }
        }
      }

      // 2. Check tracked Office Visited milestone (INR 11 incentive remains LIVE)
      if (lead.docOfficeVisited && (lead.docOfficeVisitedAt || lead.id === 'JOISHI_LEPCHA_12-11-2026')) {
        const ovTimestamp = lead.docOfficeVisitedAt || lead.updatedAt || new Date().toISOString();
        const hasOvTx = wallets.some(w =>
          (w.transactions || []).some(t =>
            t.leadId === lead.id && (t.reason?.includes('Office Visited Incentive') || t.reason?.includes('Interview Attended / Office Visited'))
          )
        );
        const wasOvDeleted = tombstones.some(t => t.leadId === lead.id && t.reason?.includes('Office Visited'));
        const ovTxId = toSafeFirestoreDocId(`tx_ov_${lead.id}`);
        if (!hasOvTx && !wasOvDeleted && !deletedTxIds.has(ovTxId)) {
          const w = ensureWalletObj(normCoord);
          const tx: WalletTransaction = {
            id: ovTxId,
            type: 'credit',
            amount: 11,
            reason: `Office Visited Incentive for candidate: ${lead.name}`,
            timestamp: ovTimestamp,
            leadId: lead.id
          };
          w.transactions.unshift(tx);
          healedCount++;
          healedDetails.push(`Office Visited +11 -> @${normCoord} (${lead.name})`);
          newlyCreatedLedgerItems.push({ username: normCoord, transaction: tx, reasonDetails: 'Auto-healed Office Visited milestone' });
          appendWalletLedgerAudit(tx, normCoord, 'Auto-healed Office Visited milestone');
        }
      }

      // 3. Check tracked Interview Attended milestone (INR 11 incentive remains LIVE)
      if (lead.docInterviewAttended && lead.docInterviewAttendedAt) {
        const hasIaTx = wallets.some(w =>
          (w.transactions || []).some(t =>
            t.leadId === lead.id && (t.reason?.includes('Interview Attended Incentive') || t.reason?.includes('Interview Attended / Office Visited'))
          )
        );
        const wasIaDeleted = tombstones.some(t => t.leadId === lead.id && t.reason?.includes('Interview Attended'));
        const iaTxId = toSafeFirestoreDocId(`tx_ia_${lead.id}`);
        if (!hasIaTx && !wasIaDeleted && !deletedTxIds.has(iaTxId)) {
          const w = ensureWalletObj(normCoord);
          const tx: WalletTransaction = {
            id: iaTxId,
            type: 'credit',
            amount: 11,
            reason: `Interview Attended Incentive for candidate: ${lead.name}`,
            timestamp: lead.docInterviewAttendedAt,
            leadId: lead.id
          };
          w.transactions.unshift(tx);
          healedCount++;
          healedDetails.push(`Interview Attended +11 -> @${normCoord} (${lead.name})`);
          newlyCreatedLedgerItems.push({ username: normCoord, transaction: tx, reasonDetails: 'Auto-healed Interview Attended milestone' });
          appendWalletLedgerAudit(tx, normCoord, 'Auto-healed Interview Attended milestone');
        }
      }
    }

    if (healedCount > 0) {
      console.log(`[Wallet Integrity] Healed ${healedCount} missing wallet transactions:`, healedDetails);
      await saveWalletsInternal(wallets, `Wallet Integrity Auto-Heal (${healedCount} missing txs restored)`);
    }

    // Also ensure all existing transactions across wallets are mirrored in cloud wallet_ledger
    const allUnsynced: Array<{ username: string; transaction: WalletTransaction }> = [];
    wallets.forEach(w => {
      (w.transactions || []).forEach(t => {
        if (!syncedCloudLedgerTxIds.has(t.id)) {
          allUnsynced.push({ username: w.username, transaction: t });
        }
      });
    });
    if (allUnsynced.length > 0) {
      await persistTransactionsToCloudLedger(allUnsynced);
    }

    return { healedCount, healedDetails };
  });
}

let incentiveRulesInitialized = false;

// Ensure incentive rules database exists with default seed rules
export async function initializeIncentiveRulesDatabase() {
  if (incentiveRulesInitialized) return;
  incentiveRulesInitialized = true;
  const defaultRules: IncentiveRule[] = [
    {
      id: 'rule_japan_all',
      projectName: 'any',
      country: 'Japan',
      amount: 1000,
      createdAt: new Date().toISOString()
    },
    {
      id: 'rule_kuwait_napkin',
      projectName: 'Napkin affairs',
      country: 'Kuwait',
      amount: 400,
      createdAt: new Date().toISOString()
    },
    {
      id: 'rule_kuwait_all',
      projectName: 'any',
      country: 'Kuwait',
      amount: 400,
      createdAt: new Date().toISOString()
    },
    {
      id: 'rule_all_fallback',
      projectName: 'any',
      country: 'All',
      amount: 400,
      createdAt: new Date().toISOString()
    }
  ];

  if (!fs.existsSync(INCENTIVE_RULES_FILE)) {
    safeWriteJsonSync(INCENTIVE_RULES_FILE, defaultRules);
  }

  if (checkCloudStatus()) {
    try {
      const statusRef = doc(db, 'metadata', 'incentive_rules_status');
      const statusSnap = await runWithTimeout(getDoc(statusRef), 15000);
      if (!statusSnap.exists()) {
        console.log('[Firestore Client] Seeding default incentive rules to cloud...');
        const batch = writeBatch(db);
        defaultRules.forEach(rule => {
          const docRef = doc(db, 'incentive_rules', rule.id);
          batch.set(docRef, cleanForFirestore(rule));
        });
        batch.set(statusRef, { seeded: true, updatedAt: new Date().toISOString() });
        await runWithTimeout(batch.commit(), 15000);
        console.log('[Firestore Client] Seeded incentive rules successfully.');
      }
    } catch (err: any) {
      console.warn('[Firestore Client] Notice: Cloud check/seed for incentive rules deferred to local file:', err?.message || err);
    }
  }
}

async function getIncentiveRulesInternal(): Promise<IncentiveRule[]> {
  await initializeIncentiveRulesDatabase();

  if (dbCache.incentive_rules && (Date.now() - dbCache.incentive_rules.timestamp < CACHE_TTL_MS)) {
    return dbCache.incentive_rules.data;
  }

  if (checkCloudStatus()) {
    try {
      const snapshot = await runWithTimeout(getDocs(collection(db, 'incentive_rules')), 10000);
      const rules: IncentiveRule[] = [];
      snapshot.forEach(docSnap => {
        const data = docSnap.data();
        if (data) {
          rules.push({
            id: docSnap.id,
            projectName: data.projectName || '',
            country: data.country || '',
            amount: Number(data.amount) || 0,
            createdAt: data.createdAt || new Date().toISOString()
          } as IncentiveRule);
        }
      });

      dbCache.incentive_rules = { data: rules, timestamp: Date.now() };

      safeWriteJsonSync(INCENTIVE_RULES_FILE, rules);

      return rules;
    } catch (err: any) {
      console.error('[Firestore Client] Failed to fetch incentive rules from cloud, falling back to local files:', err);
      handleCloudError(err);
    }
  }

  const rules = safeReadJsonSync<IncentiveRule[]>(INCENTIVE_RULES_FILE, []);
  dbCache.incentive_rules = { data: rules, timestamp: Date.now() };
  return rules;
}

async function saveIncentiveRulesInternal(rules: IncentiveRule[]): Promise<void> {
  await initializeIncentiveRulesDatabase();
  const validRules = (rules || []).filter(r => r && typeof r === 'object' && r.id);

  dbCache.incentive_rules = { data: validRules, timestamp: Date.now() };
  safeWriteJsonSync(INCENTIVE_RULES_FILE, validRules);

  if (db) {
    await commitCloudWriteWithRetry(
      async () => {
        if (validRules.length > 0) {
          const batch = writeBatch(db);
          validRules.forEach(r => {
            const docRef = doc(db, 'incentive_rules', r.id);
            batch.set(docRef, cleanForFirestore(r));
          });
          await batch.commit();
        }

        const snapshot = await getDocs(collection(db, 'incentive_rules'));
        const deleteBatch = writeBatch(db);
        let hasDeletes = false;
        snapshot.forEach(docSnap => {
          if (!validRules.some(r => r.id === docSnap.id)) {
            deleteBatch.delete(docSnap.ref);
            hasDeletes = true;
          }
        });
        if (hasDeletes) {
          await deleteBatch.commit();
        }
      },
      OperationType.WRITE,
      'incentive_rules',
      'saveIncentiveRulesInternal'
    );
  }
}

export async function getIncentiveRules(): Promise<IncentiveRule[]> {
  return dbMutex.run(() => getIncentiveRulesInternal());
}

export async function saveIncentiveRules(rules: IncentiveRule[]): Promise<void> {
  return dbMutex.run(() => saveIncentiveRulesInternal(rules));
}

// ==========================================
// MONTHLY WON TARGET & INCENTIVE MILESTONE (Coord Bishwo & Priya)
// ==========================================

export async function getMonthlyTargetSettings(): Promise<MonthlyTargetSettings> {
  const defaultSettings: MonthlyTargetSettings = {
    targetWonCount: 15,
    tier1Rate: 300,
    tier2Rate: 150,
    targetCoordinators: ['bishwo', 'priya'],
    updatedAt: new Date().toISOString()
  };

  if (dbCache.monthly_target && (Date.now() - dbCache.monthly_target.timestamp < CACHE_TTL_MS)) {
    return dbCache.monthly_target.data;
  }

  if (checkCloudStatus()) {
    try {
      const docSnap = await runWithTimeout(getDoc(doc(db, 'settings', 'monthly_target')), 10000);
      if (docSnap.exists()) {
        const data = docSnap.data();
        const settings: MonthlyTargetSettings = {
          targetWonCount: Number(data.targetWonCount) || 15,
          tier1Rate: Number(data.tier1Rate) || 300,
          tier2Rate: Number(data.tier2Rate) || 150,
          targetCoordinators: Array.isArray(data.targetCoordinators) ? data.targetCoordinators : ['bishwo', 'priya'],
          updatedAt: data.updatedAt || new Date().toISOString()
        };
        dbCache.monthly_target = { data: settings, timestamp: Date.now() };
        safeWriteJsonSync(MONTHLY_TARGET_FILE, settings);
        return settings;
      }
    } catch (err: any) {
      console.warn('[Firestore] Error reading monthly target settings, using local:', err?.message || err);
    }
  }

  const settings = safeReadJsonSync<MonthlyTargetSettings>(MONTHLY_TARGET_FILE, defaultSettings);
  dbCache.monthly_target = { data: settings, timestamp: Date.now() };
  return settings;
}

export async function saveMonthlyTargetSettings(settings: Partial<MonthlyTargetSettings>): Promise<MonthlyTargetSettings> {
  return dbMutex.run(async () => {
    const current = await getMonthlyTargetSettings();
    const updated: MonthlyTargetSettings = {
      targetWonCount: Number(settings.targetWonCount) > 0 ? Number(settings.targetWonCount) : current.targetWonCount,
      tier1Rate: Number(settings.tier1Rate) >= 0 ? Number(settings.tier1Rate) : current.tier1Rate,
      tier2Rate: Number(settings.tier2Rate) >= 0 ? Number(settings.tier2Rate) : current.tier2Rate,
      targetCoordinators: Array.isArray(settings.targetCoordinators) && settings.targetCoordinators.length > 0 
        ? settings.targetCoordinators.map(c => normalizeCoordUsername(c)) 
        : current.targetCoordinators,
      updatedAt: new Date().toISOString()
    };

    dbCache.monthly_target = { data: updated, timestamp: Date.now() };
    safeWriteJsonSync(MONTHLY_TARGET_FILE, updated);

    if (db) {
      await commitCloudWriteWithRetry(
        () => setDoc(doc(db, 'settings', 'monthly_target'), cleanForFirestore(updated)),
        OperationType.WRITE,
        'settings/monthly_target',
        'saveMonthlyTargetSettings'
      );
    }

    return updated;
  });
}

export async function getMonthlyTargetProgress(monthKey?: string): Promise<MonthlyTargetProgress> {
  const settings = await getMonthlyTargetSettings();
  const leads = await getLeads();
  const coordinators = await getCoordinators();
  const wallets = await getWallets();

  // If monthKey not provided, default to current month in YYYY-MM
  const now = new Date();
  const defaultMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const effectiveMonthKey = (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) ? monthKey : defaultMonthKey;

  const [yStr, mStr] = effectiveMonthKey.split('-');
  const year = parseInt(yStr, 10);
  const monthIdx = parseInt(mStr, 10) - 1;
  const monthDate = new Date(year, monthIdx, 1);
  const monthLabel = monthDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

  // Filter won leads that were won in this month
  const wonLeads: Array<{
    id: string;
    name: string;
    phone: string;
    wonDate: string;
    assignedTo: string;
    country?: string;
    project?: string;
  }> = [];

  leads.forEach(l => {
    if (l.isDeleted || l.stage !== 'won') return;
    const stageHist = (l.stageHistory || []).find(s => s.newStage === 'won');
    const wonDate = stageHist?.changedAt || l.updatedAt || l.createdAt || '';
    if (wonDate.startsWith(effectiveMonthKey)) {
      wonLeads.push({
        id: l.id,
        name: l.name,
        phone: l.phone,
        wonDate,
        assignedTo: l.assignedTo || 'Unassigned',
        country: l.country,
        project: l.project
      });
    }
  });

  const wonCount = wonLeads.length;
  const isTargetAchieved = wonCount >= settings.targetWonCount;
  const applicableRate = isTargetAchieved ? settings.tier1Rate : settings.tier2Rate;
  const projectedPayoutPerCoord = wonCount * applicableRate;
  const totalProjectedPayout = projectedPayoutPerCoord * settings.targetCoordinators.length;
  const progressPercent = settings.targetWonCount > 0 
    ? Math.min(100, Math.round((wonCount / settings.targetWonCount) * 100))
    : 100;

  // Check settlement status across target coordinators' wallets
  const settlementKey = `monthly_won_${effectiveMonthKey}`;
  let isSettledForMonth = false;
  let settledAt: string | null = null;

  for (const coordName of settings.targetCoordinators) {
    const w = wallets.find(wall => wall.username.toLowerCase() === coordName.toLowerCase());
    if (w && Array.isArray(w.transactions)) {
      const tx = w.transactions.find(t => 
        t.type === 'credit' && (
          t.leadId === settlementKey ||
          (t.reason.includes('Monthly Won Target Payout') && t.reason.includes(effectiveMonthKey))
        )
      );
      if (tx) {
        isSettledForMonth = true;
        settledAt = tx.timestamp;
        break;
      }
    }
  }

  // Get coordinators information with roles
  const coordinatorsInfo = settings.targetCoordinators.map(username => {
    const cleanU = normalizeCoordUsername(username);
    const coordObj = coordinators.find(c => c.username.toLowerCase() === cleanU);
    let role = 'Coordinator';
    if (cleanU === 'bishwo') role = 'BDM';
    else if (cleanU === 'priya') role = 'Manager';
    else if (cleanU === 'edenla') role = 'Manager';
    else if (cleanU === 'shreya') role = 'TL';
    else if (cleanU === 'sachinsaha') role = 'Digital Marketer';
    else if (TEAM_ROLES.TELECALLERS.includes(cleanU)) role = 'Telecaller';

    return {
      username: cleanU,
      displayName: coordObj?.displayName || username,
      role
    };
  });

  return {
    monthKey: effectiveMonthKey,
    monthLabel,
    targetWonCount: settings.targetWonCount,
    tier1Rate: settings.tier1Rate,
    tier2Rate: settings.tier2Rate,
    targetCoordinators: settings.targetCoordinators,
    coordinatorsInfo,
    wonCount,
    progressPercent,
    isTargetAchieved,
    applicableRate,
    projectedPayoutPerCoord,
    totalProjectedPayout,
    isSettledForMonth,
    settledAt,
    wonLeads
  };
}

export async function settleMonthlyTargetPayout(monthKey?: string, note?: string): Promise<{
  success: boolean;
  monthKey: string;
  monthLabel: string;
  wonCount: number;
  applicableRate: number;
  amountPerCoord: number;
  creditedCoordinators: string[];
  message: string;
}> {
  return dbMutex.run(async () => {
    const progress = await getMonthlyTargetProgress(monthKey);
    const amount = progress.projectedPayoutPerCoord;
    const settlementKey = `monthly_won_${progress.monthKey}`;
    const credited: string[] = [];

    for (const coord of progress.targetCoordinators) {
      const cleanUser = normalizeCoordUsername(coord);
      const wallet = await getWalletByUsername(cleanUser);
      
      const alreadySettled = (wallet.transactions || []).some(t => 
        t.type === 'credit' && (
          t.leadId === settlementKey ||
          (t.reason.includes('Monthly Won Target Payout') && t.reason.includes(progress.monthKey))
        )
      );

      if (!alreadySettled && amount > 0) {
        const reason = `Monthly Won Target Payout (${progress.monthLabel}): ${progress.wonCount} won candidates @ INR ${progress.applicableRate}/candidate (Target: ${progress.targetWonCount} won)${note ? ` - Note: ${note}` : ''}`;
        await addWalletTransaction(
          cleanUser,
          'credit',
          amount,
          reason,
          settlementKey
        );
        credited.push(cleanUser);
      }
    }

    return {
      success: true,
      monthKey: progress.monthKey,
      monthLabel: progress.monthLabel,
      wonCount: progress.wonCount,
      applicableRate: progress.applicableRate,
      amountPerCoord: amount,
      creditedCoordinators: credited,
      message: credited.length > 0 
        ? `Successfully credited INR ${amount} to ${credited.join(' & ')} for ${progress.monthLabel}.`
        : `Payout already settled previously for ${progress.monthLabel}.`
    };
  });
}

// ==========================================
// AMOUNT-BASED REVENUE INCENTIVE SLABS & CGP OPERATIONS AUTO-SYNC
// ==========================================

function buildDefaultJoyceConfig(_baseSlabs: IncentiveSlab[]): {
  username: string;
  monthlyTargetAmount: number;
  extraLacPercentAfterSix: number;
  slabs: IncentiveSlab[];
} {
  return {
    username: 'joyce',
    monthlyTargetAmount: 200000,
    extraLacPercentAfterSix: 6,
    slabs: [
      { id: 'joyce_slab_1l', label: '1 Lac Milestone', minAmount: 100000, percent: 1 },
      { id: 'joyce_slab_2l', label: '2 Lac Target', minAmount: 200000, percent: 3 },
      { id: 'joyce_slab_3l', label: '3 Lac Milestone', minAmount: 300000, percent: 3 },
      { id: 'joyce_slab_4l', label: '4 Lac Slab', minAmount: 400000, percent: 3 },
      { id: 'joyce_slab_5l', label: '5 Lac Slab', minAmount: 500000, percent: 3 },
      { id: 'joyce_slab_6l', label: '6 Lac Slab', minAmount: 600000, percent: 5 }
    ]
  };
}

function getDefaultRevenueTargetSettings(): RevenueTargetSettings {
  const baseSlabs: IncentiveSlab[] = [
    { id: 'slab_2l', label: '2 Lac Milestone', minAmount: 200000, percent: 1 },
    { id: 'slab_3l', label: '3 Lac Target', minAmount: 300000, percent: 3 },
    { id: 'slab_4l', label: '4 Lac Slab', minAmount: 400000, percent: 3 },
    { id: 'slab_5l', label: '5 Lac Slab', minAmount: 500000, percent: 3 },
    { id: 'slab_6l', label: '6 Lac Slab', minAmount: 600000, percent: 5 }
  ];
  return {
    defaultMonthlyTargetAmount: 300000,
    slabs: baseSlabs,
    payoutMode: 'percent_of_milestone',
    coordinatorConfigs: {
      joyce: buildDefaultJoyceConfig(baseSlabs)
    },
    excludedCoordinators: [
      'admin', 'test', 'safety-status', 'nishant', 'sachinsaha', 'sachin',
      'anjali', 'anjalim', 'monika', 'monica', 'rinzing', 'sangita', 'sangeeta', 'dechen',
      'ramesh', 'rameshsir'
    ],
    eligibleEnrollmentFromDate: '2026-12-01',
    eligibleCandidateExceptions: ['CGP-2775', 'SADEN-TAMANG-30-11-2026'],
    disableLegacyPerCandidateCredits: true,
    updatedAt: new Date().toISOString()
  };
}

function sanitizeSlabs(slabsInput: any): IncentiveSlab[] {
  if (!Array.isArray(slabsInput) || slabsInput.length === 0) {
    return getDefaultRevenueTargetSettings().slabs;
  }
  const cleaned = slabsInput
    .map((s, idx) => ({
      id: String(s?.id || `slab_${idx}_${Date.now()}`).trim(),
      label: String(s?.label || '').trim() || `Slab ${idx + 1}`,
      minAmount: Math.max(1, Number(s?.minAmount) || 0),
      percent: Math.max(0, Number(s?.percent) || 0)
    }))
    .filter(s => s.minAmount > 0)
    .sort((a, b) => a.minAmount - b.minAmount);
  return cleaned.length > 0 ? cleaned : getDefaultRevenueTargetSettings().slabs;
}

function applyJoyceHalfTimeConfig(settings: RevenueTargetSettings): RevenueTargetSettings {
  const existingConfigs = (settings.coordinatorConfigs && typeof settings.coordinatorConfigs === 'object')
    ? { ...settings.coordinatorConfigs }
    : {};
  const joyceCfg = existingConfigs.joyce;
  const needsJoyceUpdate =
    !joyceCfg ||
    Number(joyceCfg.monthlyTargetAmount) !== 200000 ||
    !Array.isArray(joyceCfg.slabs) ||
    joyceCfg.slabs.length === 0 ||
    Number(joyceCfg.extraLacPercentAfterSix) !== 6 ||
    !joyceCfg.slabs.some(s => Number(s.minAmount) === 100000 && Number(s.percent) === 1) ||
    joyceCfg.slabs.some(s => Number(s.minAmount) === 200000 && (Number(s.percent) === 1 || Number(s.percent) === 4.5)) ||
    joyceCfg.slabs.some(s => Number(s.minAmount) === 300000 && Number(s.percent) === 3.5);

  if (needsJoyceUpdate) {
    existingConfigs.joyce = buildDefaultJoyceConfig(settings.slabs);
  } else {
    existingConfigs.joyce = {
      username: 'joyce',
      monthlyTargetAmount: 200000,
      extraLacPercentAfterSix: 6,
      slabs: sanitizeSlabs(joyceCfg.slabs)
    };
  }
  return {
    ...settings,
    payoutMode: 'percent_of_milestone',
    coordinatorConfigs: existingConfigs
  };
}

let revenueTargetSettingsInFlight: Promise<RevenueTargetSettings> | null = null;

export async function getRevenueTargetSettings(): Promise<RevenueTargetSettings> {
  const defaults = getDefaultRevenueTargetSettings();
  if (dbCache.revenue_target && (Date.now() - dbCache.revenue_target.timestamp < CACHE_TTL_MS)) {
    return applyJoyceHalfTimeConfig(dbCache.revenue_target.data);
  }

  if (revenueTargetSettingsInFlight) {
    return revenueTargetSettingsInFlight;
  }

  revenueTargetSettingsInFlight = (async (): Promise<RevenueTargetSettings> => {
    if (checkCloudStatus()) {
      try {
        const docSnap = await runWithTimeout(getDoc(doc(db, 'settings', 'revenue_incentive_slabs')), 25000);
        if (docSnap.exists()) {
          const data = docSnap.data();
          const settings = applyJoyceHalfTimeConfig({
            defaultMonthlyTargetAmount: Number(data.defaultMonthlyTargetAmount) > 0 ? Number(data.defaultMonthlyTargetAmount) : defaults.defaultMonthlyTargetAmount,
            slabs: sanitizeSlabs(data.slabs),
            payoutMode: 'percent_of_milestone',
            coordinatorConfigs: (data.coordinatorConfigs && typeof data.coordinatorConfigs === 'object') ? data.coordinatorConfigs : {},
            excludedCoordinators: Array.from(new Set([
              ...defaults.excludedCoordinators,
              ...(Array.isArray(data.excludedCoordinators) ? data.excludedCoordinators.map((x: any) => normalizeCoordUsername(x)).filter(Boolean) : [])
            ])),
            eligibleEnrollmentFromDate: normalizeIsoDateString(data.eligibleEnrollmentFromDate) || defaults.eligibleEnrollmentFromDate,
            eligibleCandidateExceptions: Array.from(new Set([
              ...(defaults.eligibleCandidateExceptions || []),
              ...(Array.isArray(data.eligibleCandidateExceptions) ? data.eligibleCandidateExceptions.map((x: any) => String(x || '').trim()).filter(Boolean) : [])
            ])),
            disableLegacyPerCandidateCredits: data.disableLegacyPerCandidateCredits !== false,
            updatedAt: data.updatedAt || new Date().toISOString()
          });
          dbCache.revenue_target = { data: settings, timestamp: Date.now() };
          safeWriteJsonSync(REVENUE_TARGET_FILE, settings);
          // Sync cloud document cleanly if Joyce slabs or payoutMode were upgraded
          const rawJoyce = data.coordinatorConfigs?.joyce;
          const cloudNeedsSync =
            data.payoutMode !== 'percent_of_milestone' ||
            Number(rawJoyce?.extraLacPercentAfterSix) !== 6 ||
            !Array.isArray(rawJoyce?.slabs) ||
            !rawJoyce.slabs.some((s: any) => Number(s?.minAmount) === 100000) ||
            rawJoyce.slabs.some((s: any) => Number(s?.minAmount) === 200000 && Number(s?.percent) !== 3);
          if (cloudNeedsSync && db) {
            setDoc(doc(db, 'settings', 'revenue_incentive_slabs'), cleanForFirestore(settings)).catch((e: any) => {
              console.warn('[Firestore] Background sync for upgraded revenue_incentive_slabs failed:', e?.message || e);
            });
          }
          return settings;
        }
      } catch (err: any) {
        console.warn('[Firestore] Cloud read for revenue_incentive_slabs deferred to local cache:', err?.message || err);
        handleCloudError('revenue_incentive_slabs', err);
      }
    }

    const rawLocal = safeReadJsonSync<RevenueTargetSettings>(REVENUE_TARGET_FILE, defaults);
    rawLocal.slabs = sanitizeSlabs(rawLocal.slabs);
    rawLocal.excludedCoordinators = Array.from(new Set([
      ...defaults.excludedCoordinators,
      ...(Array.isArray(rawLocal.excludedCoordinators) ? rawLocal.excludedCoordinators.map(x => normalizeCoordUsername(x)).filter(Boolean) : [])
    ]));
    rawLocal.eligibleEnrollmentFromDate = normalizeIsoDateString(rawLocal.eligibleEnrollmentFromDate) || defaults.eligibleEnrollmentFromDate;
    rawLocal.eligibleCandidateExceptions = Array.from(new Set([
      ...(defaults.eligibleCandidateExceptions || []),
      ...(Array.isArray(rawLocal.eligibleCandidateExceptions) ? rawLocal.eligibleCandidateExceptions.map(x => String(x || '').trim()).filter(Boolean) : [])
    ]));
    const localSettings = applyJoyceHalfTimeConfig(rawLocal);
    dbCache.revenue_target = { data: localSettings, timestamp: Date.now() };
    return localSettings;
  })();

  try {
    return await revenueTargetSettingsInFlight;
  } finally {
    revenueTargetSettingsInFlight = null;
  }
}

export async function saveRevenueTargetSettings(input: Partial<RevenueTargetSettings>): Promise<RevenueTargetSettings> {
  return dbMutex.run(async () => {
    const current = await getRevenueTargetSettings();
    const cleanedConfigs: Record<string, { username: string; monthlyTargetAmount: number; slabs?: IncentiveSlab[] }> = {};
    const rawConfigs = input.coordinatorConfigs !== undefined ? input.coordinatorConfigs : (current.coordinatorConfigs || {});
    if (rawConfigs && typeof rawConfigs === 'object') {
      for (const [k, v] of Object.entries(rawConfigs)) {
        if (!v) continue;
        const cleanU = normalizeCoordUsername(v.username || k);
        const amt = Number(v.monthlyTargetAmount);
        if (cleanU && amt > 0) {
          cleanedConfigs[cleanU] = {
            username: cleanU,
            monthlyTargetAmount: amt,
            ...(Number((v as any).extraLacPercentAfterSix) > 0 ? { extraLacPercentAfterSix: Number((v as any).extraLacPercentAfterSix) } : {}),
            ...(Array.isArray(v.slabs) && v.slabs.length > 0 ? { slabs: sanitizeSlabs(v.slabs) } : {})
          };
        }
      }
    }

    const updated = applyJoyceHalfTimeConfig({
      defaultMonthlyTargetAmount: Number(input.defaultMonthlyTargetAmount) > 0 ? Number(input.defaultMonthlyTargetAmount) : current.defaultMonthlyTargetAmount,
      slabs: input.slabs ? sanitizeSlabs(input.slabs) : sanitizeSlabs(current.slabs),
      payoutMode: 'percent_of_milestone',
      coordinatorConfigs: cleanedConfigs,
      excludedCoordinators: Array.isArray(input.excludedCoordinators) ? input.excludedCoordinators.map(x => normalizeCoordUsername(x)) : current.excludedCoordinators,
      eligibleEnrollmentFromDate: normalizeIsoDateString(input.eligibleEnrollmentFromDate) || current.eligibleEnrollmentFromDate || '2026-12-01',
      eligibleCandidateExceptions: Array.isArray(input.eligibleCandidateExceptions)
        ? Array.from(new Set(['CGP-2775', 'SADEN-TAMANG-30-11-2026', ...input.eligibleCandidateExceptions.map(x => String(x || '').trim()).filter(Boolean)]))
        : (current.eligibleCandidateExceptions || ['CGP-2775', 'SADEN-TAMANG-30-11-2026']),
      disableLegacyPerCandidateCredits: input.disableLegacyPerCandidateCredits !== undefined
        ? Boolean(input.disableLegacyPerCandidateCredits)
        : current.disableLegacyPerCandidateCredits,
      updatedAt: new Date().toISOString()
    });

    dbCache.revenue_target = { data: updated, timestamp: Date.now() };
    safeWriteJsonSync(REVENUE_TARGET_FILE, updated);

    if (db) {
      await commitCloudWriteWithRetry(
        () => setDoc(doc(db, 'settings', 'revenue_incentive_slabs'), cleanForFirestore(updated)),
        OperationType.WRITE,
        'settings/revenue_incentive_slabs',
        'saveRevenueTargetSettings'
      );
    }

    lastMilestoneSyncOpsAt = null;
    lastMilestoneSyncTime = 0;
    return updated;
  });
}

function getCoordRoleLabel(username: string): string {
  const cleanU = normalizeCoordUsername(username);
  if (cleanU === 'bishwo') return 'BDM';
  if (cleanU === 'priya' || cleanU === 'edenla') return 'Manager';
  if (cleanU === 'shreya') return 'TL';
  if (cleanU === 'sachinsaha') return 'Digital Marketer';
  if (TEAM_ROLES.TELECALLERS.includes(cleanU)) return 'Telecaller';
  return 'Coordinator';
}

function normalizeIsoDateString(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const ymdSlash = s.match(/^(\d{4})\/(\d{2})\/(\d{2})/);
  if (ymdSlash) return `${ymdSlash[1]}-${ymdSlash[2]}-${ymdSlash[3]}`;
  const dmy = s.match(/^(\d{2})[-\/](\d{2})[-\/](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return '';
}

function isEligibleEntryForNewIncentive(
  entry: { candidateId?: string; enrollNo?: string; candidateName?: string; coordinatorUsername?: string; enrollmentDate?: string; stageName?: string },
  settings: RevenueTargetSettings
): boolean {
  if (isGamcaPaymentStage(entry.stageName)) {
    return false;
  }
  const cutoff = normalizeIsoDateString(settings.eligibleEnrollmentFromDate) || '2026-12-01';
  const exceptions = new Set(
    ['CGP-2775', 'SADEN-TAMANG-30-11-2026', ...(settings.eligibleCandidateExceptions || [])]
      .map(x => String(x || '').trim().toUpperCase())
      .filter(Boolean)
  );

  const enrollNoUpper = String(entry.enrollNo || '').trim().toUpperCase();
  const candIdUpper = String(entry.candidateId || '').trim().toUpperCase();
  const candNameLower = String(entry.candidateName || '').trim().toLowerCase();
  const coordLower = String(entry.coordinatorUsername || '').trim().toLowerCase();

  if ((enrollNoUpper && exceptions.has(enrollNoUpper)) || (candIdUpper && exceptions.has(candIdUpper))) {
    return true;
  }
  // Explicit business rule: Saden Tamang under Coord Priya is eligible for this new incentive structure
  if (candNameLower === 'saden tamang' && coordLower === 'priya') {
    return true;
  }

  const enrollIso = normalizeIsoDateString(entry.enrollmentDate);
  return Boolean(enrollIso && enrollIso >= cutoff);
}

export async function getRevenueTargetSummary(
  monthKey?: string,
  options?: { forceOpsRefresh?: boolean; coordinatorFilter?: string; skipAutoSettle?: boolean }
): Promise<RevenueTargetSummary> {
  startOpsPaymentsRealtimeListener();

  const [settings, opsResult, coordinators, wallets] = await Promise.all([
    getRevenueTargetSettings(),
    getOpsPaymentEntries(Boolean(options?.forceOpsRefresh)),
    getCoordinators(),
    getWallets()
  ]);

  const eligibleOpsEntries = opsResult.entries.filter(e => isEligibleEntryForNewIncentive(e, settings));
  const cutoffMonth = (normalizeIsoDateString(settings.eligibleEnrollmentFromDate) || '2026-12-01').slice(0, 7);

  const now = new Date();
  const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const effectiveMonthKey = (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) ? monthKey : currentMonthKey;

  const [yStr, mStr] = effectiveMonthKey.split('-');
  const monthDate = new Date(parseInt(yStr, 10), parseInt(mStr, 10) - 1, 1);
  const monthLabel = monthDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

  // Build sorted list of all relevant months (>= cutoffMonth: current + upcoming months + eligible entry months)
  const monthSet = new Set<string>([currentMonthKey, effectiveMonthKey]);
  for (let offset = 0; offset <= 3; offset++) {
    const dt = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    monthSet.add(`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`);
  }
  for (const e of eligibleOpsEntries) {
    if (e.monthKey && e.monthKey >= cutoffMonth) monthSet.add(e.monthKey);
    if (e.targetMonth && e.targetMonth >= cutoffMonth) monthSet.add(e.targetMonth);
  }
  const availableMonths = Array.from(monthSet).filter(m => /^\d{4}-\d{2}$/.test(m)).sort((a, b) => b.localeCompare(a));

  const excludedSet = new Set(
    [
      'admin',
      'test',
      'safety-status',
      'nishant',
      'sachinsaha',
      'sachin',
      'anjali',
      'anjalim',
      'monika',
      'monica',
      'rinzing',
      'sangita',
      'sangeeta',
      'dechen',
      'ramesh',
      'rameshsir',
      ...(settings.excludedCoordinators || [])
    ].map(x => normalizeCoordUsername(x))
  );

  // Build candidate coordinator usernames from active CRM staff + core race staff + anyone appearing in eligible CGP Operations entries
  const coordMap = new Map<string, { username: string; displayName: string; role: string }>();
  for (const c of coordinators) {
    if (c.isDeleted) continue;
    const cleanU = normalizeCoordUsername(c.username);
    const cleanDisplay = normalizeCoordUsername(c.displayName);
    if (!cleanU || excludedSet.has(cleanU) || (cleanDisplay && excludedSet.has(cleanDisplay)) || c.role === 'admin') continue;
    coordMap.set(cleanU, {
      username: cleanU,
      displayName: c.displayName || c.username,
      role: getCoordRoleLabel(cleanU)
    });
  }
  const coreRaceFallbacks: Array<{ username: string; displayName: string }> = [
    { username: 'maryada', displayName: 'Maryada' },
    { username: 'bishwo', displayName: 'Bishwo Rai' }
  ];
  for (const fb of coreRaceFallbacks) {
    if (!excludedSet.has(fb.username) && !coordMap.has(fb.username)) {
      coordMap.set(fb.username, {
        username: fb.username,
        displayName: fb.displayName,
        role: getCoordRoleLabel(fb.username)
      });
    }
  }
  for (const e of eligibleOpsEntries) {
    const cleanU = e.coordinatorUsername;
    if (!cleanU || excludedSet.has(cleanU)) continue;
    if (!coordMap.has(cleanU)) {
      coordMap.set(cleanU, {
        username: cleanU,
        displayName: e.coordinatorRaw || cleanU,
        role: getCoordRoleLabel(cleanU)
      });
    }
  }

  const filterCoord = options?.coordinatorFilter ? normalizeCoordUsername(options.coordinatorFilter) : '';
  const targetUsernames = filterCoord
    ? [filterCoord]
    : Array.from(coordMap.keys());

  const coordProgressList: CoordinatorRevenueProgress[] = [];

  for (const u of targetUsernames) {
    const meta = coordMap.get(u) || {
      username: u,
      displayName: u.charAt(0).toUpperCase() + u.slice(1),
      role: getCoordRoleLabel(u)
    };
    const overrideCfg = settings.coordinatorConfigs?.[u];
    const monthlyTargetAmount = overrideCfg?.monthlyTargetAmount && overrideCfg.monthlyTargetAmount > 0
      ? overrideCfg.monthlyTargetAmount
      : settings.defaultMonthlyTargetAmount;
    const coordSlabs = sanitizeSlabs(overrideCfg?.slabs && overrideCfg.slabs.length > 0 ? overrideCfg.slabs : settings.slabs);

    const paidEntries = eligibleOpsEntries.filter(
      e => e.status === 'Paid' && e.monthKey === effectiveMonthKey && e.coordinatorUsername === u
    );
    const pendingPipelineEntries = eligibleOpsEntries.filter(
      e => e.status === 'Pending' && e.monthKey === effectiveMonthKey && e.coordinatorUsername === u
    );

    const achievedAmount = paidEntries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    const scheduledPendingAmount = pendingPipelineEntries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    const pendingToTargetAmount = Math.max(0, monthlyTargetAmount - achievedAmount);
    const progressPercent = monthlyTargetAmount > 0
      ? Math.min(100, Math.round((achievedAmount / monthlyTargetAmount) * 100))
      : 100;

    const extraLacPct = Number(overrideCfg?.extraLacPercentAfterSix || 0);
    const highestBaseSlab = coordSlabs[coordSlabs.length - 1] || null;

    let activeSlab: IncentiveSlab | null = null;
    for (const s of coordSlabs) {
      if (achievedAmount >= s.minAmount) {
        activeSlab = s;
      }
    }

    // Milestone-touch rule for EVERYONE: incentive percentage pays strictly on reaching the slab threshold
    // (e.g., ₹2,99,999 receives 2 Lac payout, not 3% of ₹2,99,999 until ₹3,00,000 is touched).
    let earnedIncentiveAmount = activeSlab
      ? Math.round((activeSlab.minAmount * activeSlab.percent) / 100)
      : 0;

    let nextSlabRaw = coordSlabs.find(s => s.minAmount > achievedAmount) || null;
    if (extraLacPct > 0 && highestBaseSlab && achievedAmount >= highestBaseSlab.minAmount) {
      const extraBaseThreshold = Math.max(600000, highestBaseSlab.minAmount);
      const extraFullLacs = Math.max(0, Math.floor((achievedAmount - extraBaseThreshold) / 100000));
      if (extraFullLacs > 0) {
        const currentMilestoneAmt = extraBaseThreshold + extraFullLacs * 100000;
        const currentLacNum = Math.round(currentMilestoneAmt / 100000);
        earnedIncentiveAmount += extraFullLacs * Math.round((100000 * extraLacPct) / 100);
        activeSlab = {
          id: `${u}_slab_${currentLacNum}l`,
          label: `${currentLacNum} Lac (+${extraLacPct}% Extra)`,
          minAmount: currentMilestoneAmt,
          percent: extraLacPct
        };
      }
      const nextExtraMilestoneAmt = extraBaseThreshold + (extraFullLacs + 1) * 100000;
      const nextLacNum = Math.round(nextExtraMilestoneAmt / 100000);
      nextSlabRaw = {
        id: `${u}_slab_${nextLacNum}l`,
        label: `${nextLacNum} Lac (+${extraLacPct}% Extra Lac)`,
        minAmount: nextExtraMilestoneAmt,
        percent: extraLacPct
      };
    }

    const nextSlab = nextSlabRaw
      ? { ...nextSlabRaw, amountRemaining: Math.max(0, nextSlabRaw.minAmount - achievedAmount) }
      : null;

    // Check wallet settlements for this month + coordinator
    const settlementKey = `monthly_rev_${effectiveMonthKey}_${u}`;
    const wallet = wallets.find(w => w.username.toLowerCase() === u);
    const settledTxs = (wallet?.transactions || []).filter(
      t => t.type === 'credit' && t.leadId === settlementKey
    );
    const settledAmount = settledTxs.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
    const latestSettledTx = settledTxs[0];
    const isSettledForMonth = earnedIncentiveAmount > 0
      ? settledAmount >= earnedIncentiveAmount
      : settledAmount > 0;

    coordProgressList.push({
      username: u,
      displayName: meta.displayName,
      role: meta.role,
      monthlyTargetAmount,
      slabs: coordSlabs,
      ...(extraLacPct > 0 ? { extraLacPercentAfterSix: extraLacPct } : {}),
      achievedAmount,
      pendingToTargetAmount,
      scheduledPendingAmount,
      progressPercent,
      activeSlab,
      nextSlab,
      earnedIncentiveAmount,
      isSettledForMonth,
      settledAmount,
      settledAt: latestSettledTx?.timestamp || null,
      paidEntries,
      pendingPipelineEntries
    });
  }

  // Sort strictly by fixed roster order: 1. Maryada, 2. Joyce, 3. Sarina, 4. Priya, 5. Edenla, 6. Shreya, 7. Bishwo Rai
  const coordDisplayOrder = ['maryada', 'joyce', 'sarina', 'priya', 'edenla', 'shreya', 'bishwo'];
  coordProgressList.sort((a, b) => {
    const idxA = coordDisplayOrder.indexOf(a.username.toLowerCase());
    const idxB = coordDisplayOrder.indexOf(b.username.toLowerCase());
    const rankA = idxA === -1 ? Number.MAX_SAFE_INTEGER : idxA;
    const rankB = idxB === -1 ? Number.MAX_SAFE_INTEGER : idxB;
    if (rankA !== rankB) return rankA - rankB;
    return a.displayName.localeCompare(b.displayName);
  });

  // Unassigned operations payments ONLY visible to Admins (never agents!)
  const unassignedPaidEntries = filterCoord
    ? []
    : eligibleOpsEntries.filter(e => e.status === 'Paid' && e.monthKey === effectiveMonthKey && !e.coordinatorUsername);
  const unassignedPendingEntries = filterCoord
    ? []
    : eligibleOpsEntries.filter(e => e.status === 'Pending' && e.monthKey === effectiveMonthKey && !e.coordinatorUsername);

  const totals = coordProgressList.reduce(
    (acc, c) => {
      acc.achievedAmount += c.achievedAmount;
      acc.targetAmount += c.monthlyTargetAmount;
      acc.pendingToTargetAmount += c.pendingToTargetAmount;
      acc.earnedIncentiveAmount += c.earnedIncentiveAmount;
      acc.scheduledPendingAmount += c.scheduledPendingAmount;
      return acc;
    },
    { achievedAmount: 0, targetAmount: 0, pendingToTargetAmount: 0, earnedIncentiveAmount: 0, scheduledPendingAmount: 0 }
  );

  // Auto-credit reached milestone slabs directly to Coordinators Ledgers & 50% Digital Marketer override to Sachin (idempotent)
  if (!options?.skipAutoSettle) {
    const sachinWalletSnapshot = wallets.find(w => w.username.toLowerCase() === 'sachinsaha');
    const needsAutoCredit = coordProgressList.some((c) => {
      if (!(c.earnedIncentiveAmount > 0 && c.activeSlab)) return false;
      if (c.earnedIncentiveAmount > c.settledAmount) return true;
      if (!isEligibleForSachinMilestoneOverride(c) || c.settledAmount <= 0) return false;
      const expectedSachin = Math.round(Math.min(c.earnedIncentiveAmount, c.settledAmount) * 0.5);
      if (expectedSachin <= 0) return false;
      const sachinOverrideKey = `monthly_rev_override_${effectiveMonthKey}_${c.username}_sachinsaha`;
      const sachinPaid = (sachinWalletSnapshot?.transactions || [])
        .filter(t => t.type === 'credit' && t.leadId === sachinOverrideKey)
        .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
      return sachinPaid < expectedSachin;
    });
    if (needsAutoCredit) {
      await autoSettleReachedMilestones(coordProgressList, effectiveMonthKey, monthLabel);
    }
  }

  return {
    monthKey: effectiveMonthKey,
    monthLabel,
    availableMonths,
    lastOpsSyncedAt: opsResult.syncedAt,
    opsSyncStatus: opsResult.status,
    opsCandidateCount: opsResult.candidateCount,
    settings,
    coordinators: coordProgressList,
    unassignedPaidEntries,
    unassignedPendingEntries,
    totals
  };
}

function isEligibleForSachinMilestoneOverride(c: { username: string; role?: string }): boolean {
  const cleanU = normalizeCoordUsername(c.username);
  if (!cleanU || cleanU === 'sachinsaha' || cleanU === 'admin' || cleanU === 'test' || cleanU === 'nishant') {
    return false;
  }
  const roleLower = String(c.role || '').trim().toLowerCase();
  return (
    roleLower === 'telecaller' ||
    roleLower === 'coordinator' ||
    roleLower === 'tl' ||
    roleLower === 'manager'
  );
}

async function syncSachinMilestoneOverrideForCoordinator(
  c: CoordinatorRevenueProgress,
  monthKey: string,
  monthLabel: string,
  deletedTxIds: Set<string>,
  note?: string
): Promise<number> {
  if (!isEligibleForSachinMilestoneOverride(c)) return 0;
  if (!c.activeSlab || c.earnedIncentiveAmount <= 0) return 0;

  const baseSettledAmount = Math.min(c.earnedIncentiveAmount, Number(c.settledAmount) || 0);
  if (baseSettledAmount <= 0) return 0;

  const expectedSachinAmount = Math.round(baseSettledAmount * 0.5);
  if (expectedSachinAmount <= 0) return 0;

  const sachinOverrideKey = `monthly_rev_override_${monthKey}_${c.username}_sachinsaha`;
  const sachinTxId = toSafeFirestoreDocId(`tx_rev_override_${monthKey}_${c.username}_${expectedSachinAmount}_sachinsaha`);
  if (deletedTxIds.has(sachinTxId)) return 0;

  const freshSachinWallet = await getWalletByUsername('sachinsaha', true);
  const liveSachinTxs = (freshSachinWallet?.transactions || []).filter(
    t => t.type === 'credit' && t.leadId === sachinOverrideKey
  );
  const liveSachinSettled = liveSachinTxs.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  const sachinDelta = expectedSachinAmount - liveSachinSettled;

  if (sachinDelta <= 0) return 0;

  const roleTag = c.role ? ` [${c.role}]` : '';
  const overrideDesc = `${c.displayName}${roleTag} — ${c.activeSlab.label} (INR ${expectedSachinAmount.toLocaleString('en-IN')} = 50% of INR ${baseSettledAmount.toLocaleString('en-IN')})`;
  const reason = liveSachinSettled > 0
    ? `Digital Marketer 50% Milestone Override Top-up (${monthLabel}): ${overrideDesc} minus prior INR ${liveSachinSettled.toLocaleString('en-IN')}${note ? ` | ${note}` : ''}`
    : `Digital Marketer 50% Milestone Override (${monthLabel}): ${overrideDesc}${note ? ` | ${note}` : ''}`;

  await addWalletTransaction(
    'sachinsaha',
    'credit',
    sachinDelta,
    reason,
    sachinOverrideKey,
    {
      txId: sachinTxId,
      reasonDetails: `50% Digital Marketer milestone override on ${c.displayName}'s ${c.activeSlab.label} incentive`
    }
  );

  console.log(`[Revenue Auto-Credit] Credited INR ${sachinDelta} (50% DM Override) to @sachinsaha on @${c.username}'s ${c.activeSlab.label} in ${monthLabel}`);
  return sachinDelta;
}

let autoSettleMilestoneLock: Promise<void> = Promise.resolve();

async function autoSettleReachedMilestones(
  coordProgressList: CoordinatorRevenueProgress[],
  monthKey: string,
  monthLabel: string
): Promise<void> {
  const runTask = async () => {
    const tombstones = await getWalletTombstones();
    const deletedTxIds = new Set(tombstones.map(t => t.txId).filter(Boolean));
    const sachinWalletCache = await getWalletByUsername('sachinsaha', true);

    for (const c of coordProgressList) {
      if (c.earnedIncentiveAmount <= 0 || !c.activeSlab) continue;

      const settlementKey = `monthly_rev_${monthKey}_${c.username}`;
      const txId = toSafeFirestoreDocId(`tx_rev_${monthKey}_${c.username}_${c.earnedIncentiveAmount}`);

      const expectedSachinForC = isEligibleForSachinMilestoneOverride(c)
        ? Math.round(c.earnedIncentiveAmount * 0.5)
        : 0;
      const sachinOverrideKey = `monthly_rev_override_${monthKey}_${c.username}_sachinsaha`;
      const cachedSachinPaid = (sachinWalletCache?.transactions || [])
        .filter(t => t.type === 'credit' && t.leadId === sachinOverrideKey)
        .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

      if (c.settledAmount >= c.earnedIncentiveAmount && cachedSachinPaid >= expectedSachinForC) {
        continue;
      }

      try {
        if (c.settledAmount < c.earnedIncentiveAmount) {
          const freshWallet = await getWalletByUsername(c.username, true);
          const liveSettledTxs = (freshWallet?.transactions || []).filter(
            t => t.type === 'credit' && t.leadId === settlementKey
          );
          const liveSettledAmount = liveSettledTxs.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
          c.settledAmount = liveSettledAmount;
          c.isSettledForMonth = liveSettledAmount >= c.earnedIncentiveAmount;
          c.settledAt = liveSettledTxs[0]?.timestamp || c.settledAt || null;

          const deltaNeeded = c.earnedIncentiveAmount - liveSettledAmount;
          if (deltaNeeded > 0 && !deletedTxIds.has(txId)) {
            const slabDesc = `${c.activeSlab.label} (${c.activeSlab.percent}% on INR ${c.achievedAmount.toLocaleString('en-IN')})`;
            const reason = liveSettledAmount > 0
              ? `Monthly Revenue Incentive Auto-Credit Top-up (${monthLabel}): ${slabDesc} — Total Earned INR ${c.earnedIncentiveAmount.toLocaleString('en-IN')} minus prior INR ${liveSettledAmount.toLocaleString('en-IN')}`
              : `Monthly Revenue Milestone Auto-Credit (${monthLabel}): ${slabDesc}`;

            await addWalletTransaction(
              c.username,
              'credit',
              deltaNeeded,
              reason,
              settlementKey,
              { txId, reasonDetails: 'Auto-credited revenue milestone incentive to coordinator ledger' }
            );

            c.settledAmount = liveSettledAmount + deltaNeeded;
            c.isSettledForMonth = c.settledAmount >= c.earnedIncentiveAmount;
            c.settledAt = new Date().toISOString();
            console.log(`[Revenue Auto-Credit] Credited INR ${deltaNeeded} to @${c.username} (${c.activeSlab.label} in ${monthLabel})`);
          }
        }

        await syncSachinMilestoneOverrideForCoordinator(c, monthKey, monthLabel, deletedTxIds);
      } catch (err: any) {
        console.warn(`[Revenue Auto-Credit] Could not auto-credit @${c.username}:`, err?.message || err);
      }
    }
  };

  autoSettleMilestoneLock = autoSettleMilestoneLock.then(runTask, runTask);
  await autoSettleMilestoneLock;
}

let lastMilestoneSyncOpsAt: string | null = null;
let lastMilestoneSyncTime = 0;
let syncActiveMilestonesInFlight: Promise<void> | null = null;

export async function syncActiveRevenueMilestones(forceOpsRefresh = false): Promise<void> {
  if (syncActiveMilestonesInFlight) {
    return syncActiveMilestonesInFlight;
  }

  syncActiveMilestonesInFlight = (async () => {
    startOpsPaymentsRealtimeListener();
    const [settings, opsResult] = await Promise.all([
      getRevenueTargetSettings(),
      getOpsPaymentEntries(forceOpsRefresh)
    ]);

    const currentOpsAt = opsResult.syncedAt || null;
    if (
      !forceOpsRefresh &&
      lastMilestoneSyncOpsAt &&
      currentOpsAt &&
      lastMilestoneSyncOpsAt === currentOpsAt &&
      Date.now() - lastMilestoneSyncTime < 5000
    ) {
      return;
    }

    const cutoffMonth = (normalizeIsoDateString(settings.eligibleEnrollmentFromDate) || '2026-12-01').slice(0, 7);
    const now = new Date();
    const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    const eligiblePaidMonths = new Set<string>([currentMonthKey]);
    for (const entry of opsResult.entries) {
      if (entry.status !== 'Paid') continue;
      if (!isEligibleEntryForNewIncentive(entry, settings)) continue;
      if (entry.monthKey && /^\d{4}-\d{2}$/.test(entry.monthKey) && entry.monthKey >= cutoffMonth) {
        eligiblePaidMonths.add(entry.monthKey);
      }
    }

    const monthsToSync = Array.from(eligiblePaidMonths).sort();
    for (const mKey of monthsToSync) {
      await getRevenueTargetSummary(mKey, { forceOpsRefresh: false });
    }

    lastMilestoneSyncOpsAt = currentOpsAt || String(Date.now());
    lastMilestoneSyncTime = Date.now();
  })();

  try {
    await syncActiveMilestonesInFlight;
  } finally {
    syncActiveMilestonesInFlight = null;
  }
}

export async function settleRevenueIncentivePayout(
  monthKey?: string,
  targetUsername?: string,
  note?: string
): Promise<{
  success: boolean;
  monthKey: string;
  monthLabel: string;
  credited: Array<{ username: string; amount: number; achievedAmount: number; slabLabel: string }>;
  totalCreditedAmount: number;
  message: string;
}> {
  const summary = await getRevenueTargetSummary(monthKey, {
    forceOpsRefresh: true,
    coordinatorFilter: targetUsername ? normalizeCoordUsername(targetUsername) : undefined,
    skipAutoSettle: true
  });

  const tombstones = await getWalletTombstones();
  const deletedTxIds = new Set(tombstones.map(t => t.txId).filter(Boolean));
  const credited: Array<{ username: string; amount: number; achievedAmount: number; slabLabel: string }> = [];

  for (const c of summary.coordinators) {
    if (c.earnedIncentiveAmount <= 0 || !c.activeSlab) continue;
    const deltaNeeded = c.earnedIncentiveAmount - c.settledAmount;
    if (deltaNeeded > 0) {
      const settlementKey = `monthly_rev_${summary.monthKey}_${c.username}`;
      const txId = toSafeFirestoreDocId(`tx_rev_${summary.monthKey}_${c.username}_${c.earnedIncentiveAmount}`);
      const slabDesc = `${c.activeSlab.label} (${c.activeSlab.percent}% on INR ${c.achievedAmount.toLocaleString('en-IN')})`;
      const reason = c.settledAmount > 0
        ? `Monthly Revenue Incentive Top-up (${summary.monthLabel}): ${slabDesc} — Total Earned INR ${c.earnedIncentiveAmount.toLocaleString('en-IN')} minus prior INR ${c.settledAmount.toLocaleString('en-IN')}${note ? ` | ${note}` : ''}`
        : `Monthly Revenue Target Incentive (${summary.monthLabel}): ${slabDesc}${note ? ` | ${note}` : ''}`;

      await addWalletTransaction(
        c.username,
        'credit',
        deltaNeeded,
        reason,
        settlementKey,
        { txId }
      );

      c.settledAmount += deltaNeeded;
      credited.push({
        username: c.username,
        amount: deltaNeeded,
        achievedAmount: c.achievedAmount,
        slabLabel: c.activeSlab.label
      });
    }

    const sachinDelta = await syncSachinMilestoneOverrideForCoordinator(
      c,
      summary.monthKey,
      summary.monthLabel,
      deletedTxIds,
      note
    );
    if (sachinDelta > 0) {
      credited.push({
        username: 'sachinsaha',
        amount: sachinDelta,
        achievedAmount: c.achievedAmount,
        slabLabel: `50% DM Override (${c.displayName} · ${c.activeSlab.label})`
      });
    }
  }

  const totalCreditedAmount = credited.reduce((s, x) => s + x.amount, 0);
  return {
    success: true,
    monthKey: summary.monthKey,
    monthLabel: summary.monthLabel,
    credited,
    totalCreditedAmount,
    message: credited.length > 0
      ? `Credited INR ${totalCreditedAmount.toLocaleString('en-IN')} across ${credited.map(x => `@${x.username} (+INR ${x.amount.toLocaleString('en-IN')})`).join(', ')} for ${summary.monthLabel}.`
      : `No pending slab payouts to credit for ${summary.monthLabel}.`
  };
}

// ==========================================
// AUTOMATIC FULL DATABASE & XLSX BACKUP SYSTEM
// ==========================================

export interface FullDatabaseBackup {
  version: number;
  timestamp: string;
  source: string;
  data: {
    leads: Lead[];
    coordinators: Coordinator[];
    jobs: Job[];
    updates: ImportantUpdate[];
    wallets: Wallet[];
    incentiveRules: IncentiveRule[];
    metadata: any;
  };
  summary: {
    totalLeads: number;
    totalCoordinators: number;
    totalJobs: number;
    totalWallets: number;
    totalIncentiveRules: number;
  };
}

export interface BackupFileInfo {
  fileName: string;
  filePath: string;
  type: 'db_json' | 'xlsx';
  sizeBytes: number;
  sizeFormatted: string;
  createdAt: string;
  timestamp: number;
  isMondayScheduled?: boolean;
}

const SCHEDULED_BACKUP_DIR = path.join(DATA_DIR, 'backups', 'scheduled');
if (!fs.existsSync(SCHEDULED_BACKUP_DIR)) {
  try {
    fs.mkdirSync(SCHEDULED_BACKUP_DIR, { recursive: true });
  } catch {}
}

/**
 * Creates a 100% complete, restorable JSON Database Backup object.
 */
export async function createFullDatabaseBackup(sourceDescription: string = 'Manual'): Promise<FullDatabaseBackup> {
  const leads = await getLeads();
  const coordinators = await getCoordinators();
  const jobs = await getJobs();
  const updates = await getUpdates();
  const wallets = await getWallets();
  const incentiveRules = await getIncentiveRules();
  const metadata = await getMetadata();

  const backup: FullDatabaseBackup = {
    version: 1,
    timestamp: new Date().toISOString(),
    source: sourceDescription,
    data: {
      leads,
      coordinators,
      jobs,
      updates,
      wallets,
      incentiveRules,
      metadata
    },
    summary: {
      totalLeads: leads.length,
      totalCoordinators: coordinators.length,
      totalJobs: jobs.length,
      totalWallets: wallets.length,
      totalIncentiveRules: incentiveRules.length
    }
  };

  return backup;
}

/**
 * Generates the full master Excel workbook buffer for all database collections.
 */
export async function generateFullXLSXBuffer(): Promise<Buffer> {
  const rawLeads = await getLeads();
  // Filter out unassigned leads in stage 'new' (Requesting chats in WhatsApp menu)
  const leads = rawLeads.filter(lead => !lead.isDeleted && getEffectiveIntake(lead));
  const deletedLeads = rawLeads.filter(lead => lead.isDeleted === true);
  const coordinators = await getCoordinators();
  const jobs = await getJobs();
  const updates = await getUpdates();
  const wallets = await getWallets();
  const incentiveRules = await getIncentiveRules();

  const workbook = XLSX.utils.book_new();

  // 1. Sheet: "Candidates Master"
  const masterCandidatesData = leads.map((lead, idx) => ({
    'Serial': lead.serialNo || `INQ-${1000 + idx + 1}`,
    'Lead ID': lead.id,
    'Applicant Name': lead.name || '',
    'Phone': lead.phone || '',
    'Alternate Phone': lead.alternateNo || '',
    'Gender': lead.gender || 'M',
    'Age': lead.age || '',
    'Origin / City': lead.origin || '',
    'Country Interest': lead.country || '',
    'Job Position': lead.position || '',
    'Experience': lead.experience || '',
    'Qualification': lead.qualification || '',
    'Pipeline Stage': lead.stage,
    'Stage Key': lead.stage,
    'Fit Score': (lead.fitScore || 'unqualified').toUpperCase(),
    'Assigned Coordinator': lead.assignedTo || 'Unassigned',
    'Admin Remarks': lead.adminRemarks || '',
    'Remarks 1 (First Call)': lead.remarks1 || '',
    'Remarks 2 (Follow-up)': lead.remarks2 || '',
    'Remarks 3 (Final Status)': lead.remarks3 || '',
    'Call Connected Status': lead.callConnected || '',
    'Office Visited': lead.docOfficeVisited ? 'YES' : 'NO',
    'Passport Copy': lead.docPassportCopy ? 'YES' : 'NO',
    'Resume Received': lead.docResume ? 'YES' : 'NO',
    'Other Docs': lead.docOthers ? 'YES' : 'NO',
    'Importance Rating': lead.importance || 3,
    'Project': lead.project || '',
    'Source / Campaign': lead.source || lead.campaign || '',
    'Tags': Array.isArray(lead.tags) ? lead.tags.join(', ') : '',
    'Next Action': lead.nextAction || '',
    'Commission / Budget': lead.budget || 0,
    'Entry Date': lead.entryDate || (lead.createdAt ? lead.createdAt.split('T')[0] : ''),
    'Assign Date': lead.assignDate || '',
    'Created At': lead.createdAt || '',
    'Updated At': lead.updatedAt || ''
  }));
  const sheetCandidates = XLSX.utils.json_to_sheet(masterCandidatesData);
  XLSX.utils.book_append_sheet(workbook, sheetCandidates, "Candidates Master");

  // 2. Sheet: "WhatsApp Messages"
  const messagesData: any[] = [];
  leads.forEach(lead => {
    if (Array.isArray(lead.messages) && lead.messages.length > 0) {
      lead.messages.forEach(msg => {
        messagesData.push({
          'Candidate Serial': lead.serialNo || '',
          'Candidate Name': lead.name || '',
          'Candidate Phone': lead.phone || '',
          'Assigned Coordinator': lead.assignedTo || '',
          'Sender': msg.sender || '',
          'Message Text': msg.text || '',
          'Timestamp': msg.timestamp || ''
        });
      });
    }
  });
  if (messagesData.length > 0) {
    const sheetMessages = XLSX.utils.json_to_sheet(messagesData);
    XLSX.utils.book_append_sheet(workbook, sheetMessages, "WhatsApp Messages");
  }

  // 3. Sheet: "Scheduled Tasks"
  const tasksData: any[] = [];
  leads.forEach(lead => {
    if (Array.isArray(lead.tasks) && lead.tasks.length > 0) {
      lead.tasks.forEach(t => {
        tasksData.push({
          'Candidate Serial': lead.serialNo || '',
          'Candidate Name': lead.name || '',
          'Candidate Phone': lead.phone || '',
          'Assigned Coordinator': lead.assignedTo || '',
          'Task Title': t.title || '',
          'Due Date': t.dueDate || '',
          'Status': t.completed ? 'COMPLETED' : 'PENDING',
          'Created At': t.createdAt || ''
        });
      });
    }
  });
  if (tasksData.length > 0) {
    const sheetTasks = XLSX.utils.json_to_sheet(tasksData);
    XLSX.utils.book_append_sheet(workbook, sheetTasks, "Scheduled Tasks");
  }

  // 4. Sheet: "Activity Logs"
  const timelineData: any[] = [];
  leads.forEach(lead => {
    if (Array.isArray(lead.timeline) && lead.timeline.length > 0) {
      lead.timeline.forEach(tl => {
        timelineData.push({
          'Candidate Serial': lead.serialNo || '',
          'Candidate Name': lead.name || '',
          'Candidate Phone': lead.phone || '',
          'Event Type': tl.type || '',
          'Actor': tl.actor || '',
          'Activity Detail': tl.text || '',
          'Timestamp': tl.timestamp || ''
        });
      });
    }
  });
  if (timelineData.length > 0) {
    const sheetTimeline = XLSX.utils.json_to_sheet(timelineData);
    XLSX.utils.book_append_sheet(workbook, sheetTimeline, "Activity Logs");
  }

  // 5. Sheet: "Staff Coordinators"
  const coordsData = coordinators.map(c => ({
    'ID': c.id,
    'Username': c.username,
    'Display Name': c.displayName,
    'Role': c.role,
    'Created At': c.createdAt || ''
  }));
  const sheetCoords = XLSX.utils.json_to_sheet(coordsData);
  XLSX.utils.book_append_sheet(workbook, sheetCoords, "Staff Coordinators");

  // 6. Sheet: "Job Openings"
  const jobsData = jobs.map(j => ({
    'Job ID': j.id,
    'Service Charge': j.serviceCharge || '',
    'Creative Image': j.imageUrl || '',
    'Title': j.title || '',
    'Country': j.country || '',
    'Salary Range': j.salaryRange || '',
    'Requirements': j.requirement || '',
    'Age Limit': j.ageLimit || '',
    'Accommodation': j.accommodation || '',
    'Interview Mode': j.modeOfInterview || '',
    'Processing Fee (M)': j.processingFeeMale || '',
    'Processing Fee (F)': j.processingFeeFemale || '',
    'Active Status': j.isActive !== false ? 'ACTIVE' : 'INACTIVE',
    'Created At': j.createdAt || ''
  }));
  const sheetJobs = XLSX.utils.json_to_sheet(jobsData);
  XLSX.utils.book_append_sheet(workbook, sheetJobs, "Job Openings");

  // 7. Sheet: "Wallets & Balances"
  const walletsData = wallets.map(w => {
    const credits = (w.transactions || []).filter(t => t.type === 'credit').reduce((acc, t) => acc + (t.amount || 0), 0);
    const debits = (w.transactions || []).filter(t => t.type === 'debit').reduce((acc, t) => acc + (t.amount || 0), 0);
    return {
      'Username': w.username,
      'Display Name': w.displayName,
      'Current Balance (INR)': w.balance || 0,
      'Total Credits (INR)': credits,
      'Total Debits (INR)': debits,
      'Transaction Count': (w.transactions || []).length,
      'Updated At': w.updatedAt || ''
    };
  });
  const sheetWallets = XLSX.utils.json_to_sheet(walletsData);
  XLSX.utils.book_append_sheet(workbook, sheetWallets, "Coordinators Wallets");

  // 8. Sheet: "Incentive Rules"
  const rulesData = incentiveRules.map(r => ({
    'Rule ID': r.id,
    'Project Name': r.projectName || 'All',
    'Country': r.country || 'All',
    'Incentive Amount (INR)': r.amount || 0,
    'Created At': r.createdAt || ''
  }));
  if (rulesData.length > 0) {
    const sheetRules = XLSX.utils.json_to_sheet(rulesData);
    XLSX.utils.book_append_sheet(workbook, sheetRules, "Incentive Rules");
  }

  // 9. Sheet: "Archived & Deleted"
  const archivedData = deletedLeads.map((lead, idx) => ({
    'Serial': lead.serialNo || '',
    'Lead ID': lead.id,
    'Applicant Name': lead.name || '',
    'Phone': lead.phone || '',
    'Gender': lead.gender || 'M',
    'Origin / City': lead.origin || '',
    'Country Interest': lead.country || '',
    'Job Position': lead.position || '',
    'Pipeline Stage': lead.stage,
    'Assigned Coordinator': lead.assignedTo || 'Unassigned',
    'Deleted At': lead.deletedAt || '',
    'Admin Remarks': lead.adminRemarks || '',
    'Remarks 1 (First Call)': lead.remarks1 || '',
    'Remarks 2 (Follow-up)': lead.remarks2 || '',
    'Remarks 3 (Final Status)': lead.remarks3 || ''
  }));
  if (archivedData.length > 0) {
    const sheetArchived = XLSX.utils.json_to_sheet(archivedData);
    XLSX.utils.book_append_sheet(workbook, sheetArchived, "Archived & Deleted");
  }

  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

// ==========================================
// CLOUD-BACKED CHUNKED SNAPSHOT BACKUPS (lead_backups + chunks)
// Durable across server restarts and App Publishes!
// ==========================================

export async function persistBackupSnapshotToCloud(
  backup: FullDatabaseBackup,
  isMondayRun: boolean = false
): Promise<CloudBackupSnapshotMeta | null> {
  if (!db) return null;

  const jsonStr = JSON.stringify(backup);
  const sizeBytes = Buffer.byteLength(jsonStr, 'utf8');
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
  const sizeFormatted = sizeBytes > 1024 * 1024 ? `${sizeMb} MB` : `${sizeKb} KB`;

  const snapshotId = `snap_${Date.now()}_${isMondayRun ? 'monday' : 'auto'}_${Math.random().toString(36).slice(2, 6)}`;
  const CHUNK_CHARS = 360 * 1024; // <= ~360KB per chunk doc (safe well below 1MB Firestore limit)
  const chunks: string[] = [];
  for (let i = 0; i < jsonStr.length; i += CHUNK_CHARS) {
    chunks.push(jsonStr.slice(i, i + CHUNK_CHARS));
  }

  // Write chunks first so incomplete snapshots are never listed
  for (let i = 0; i < chunks.length; i++) {
    const chunkId = `chunk_${i}`;
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'lead_backups', snapshotId, 'chunks', chunkId), {
        index: i,
        data: chunks[i]
      }),
      OperationType.CREATE,
      `lead_backups/${snapshotId}/chunks/${chunkId}`,
      `persistBackupSnapshotToCloud(${snapshotId}/${chunkId})`,
      { timeoutMs: 20000 }
    );
  }

  const meta: CloudBackupSnapshotMeta = {
    id: snapshotId,
    timestamp: backup.timestamp || new Date().toISOString(),
    source: String(backup.source || 'Automatic Backup').slice(0, 200),
    isMondayScheduled: Boolean(isMondayRun),
    totalLeads: Array.isArray(backup.data?.leads) ? backup.data.leads.length : 0,
    chunkCount: chunks.length,
    sizeBytes,
    sizeFormatted
  };

  await commitCloudWriteWithRetry(
    () => setDoc(doc(db, 'lead_backups', snapshotId), cleanForFirestore(meta)),
    OperationType.CREATE,
    `lead_backups/${snapshotId}`,
    `persistBackupSnapshotToCloud(${snapshotId})`,
    { timeoutMs: 15000 }
  );

  console.log(`[CloudBackup] Persisted durable snapshot "${snapshotId}" (${meta.totalLeads} leads, ${meta.chunkCount} chunks, ${meta.sizeFormatted}) to Firestore lead_backups.`);
  return meta;
}

export async function listCloudBackupSnapshots(): Promise<CloudBackupSnapshotMeta[]> {
  if (!db) return [];
  try {
    const q = query(collection(db, 'lead_backups'), orderBy('timestamp', 'desc'), limit(25));
    const snap = await runWithTimeout(getDocs(q), 12000);
    const items: CloudBackupSnapshotMeta[] = [];
    snap.forEach(d => {
      const data = d.data() as CloudBackupSnapshotMeta;
      if (data && data.id) {
        items.push({ ...data, id: d.id });
      }
    });
    return items.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
  } catch (err: any) {
    logFirestoreDiagnostic(err, OperationType.LIST, 'lead_backups');
    return [];
  }
}

export async function loadCloudBackupSnapshot(snapshotId: string): Promise<FullDatabaseBackup | null> {
  if (!db) return null;
  try {
    const metaSnap = await runWithTimeout(getDoc(doc(db, 'lead_backups', snapshotId)), 10000);
    if (!metaSnap.exists()) return null;

    const chunksSnap = await runWithTimeout(getDocs(collection(db, 'lead_backups', snapshotId, 'chunks')), 25000);
    const chunkList: Array<{ index: number; data: string }> = [];
    chunksSnap.forEach(cSnap => {
      const cData = cSnap.data();
      if (cData && typeof cData.data === 'string') {
        chunkList.push({ index: Number(cData.index) || 0, data: cData.data });
      }
    });
    if (chunkList.length === 0) return null;
    chunkList.sort((a, b) => a.index - b.index);

    const combined = chunkList.map(c => c.data).join('');
    return JSON.parse(combined) as FullDatabaseBackup;
  } catch (err: any) {
    logFirestoreDiagnostic(err, OperationType.GET, `lead_backups/${snapshotId}`);
    throw new Error(`Failed to load cloud backup snapshot "${snapshotId}": ${err?.message || err}`);
  }
}

/**
 * Executes a full automatic backup of both the Database JSON (restorable) and the Master XLSX workbook to disk + Cloud Firestore.
 */
export async function executeScheduledFullBackup(
  isMondayRun: boolean = false
): Promise<{ dbPath: string; xlsxPath: string; summary: any; cloudSnapshot?: CloudBackupSnapshotMeta | null; cloudWarning?: string }> {
  const now = new Date();
  const dateStamp = now.toISOString().split('T')[0];
  const timeStamp = now.toTimeString().split(' ')[0].replace(/:/g, '-');
  const prefix = isMondayRun ? 'MONDAY_AUTO_BACKUP' : 'AUTO_BACKUP';

  // 1. Generate full restorable DB backup
  const fullDbBackup = await createFullDatabaseBackup(isMondayRun ? 'Automatic Monday Scheduled Full Backup' : 'Automatic Backup');
  const dbFileName = `${prefix}_DB_${dateStamp}_${timeStamp}.json`;
  const dbFilePath = path.join(SCHEDULED_BACKUP_DIR, dbFileName);
  safeWriteJsonSync(dbFilePath, fullDbBackup);

  // Also maintain a 'latest_master_backup.json' for instant 1-click fallback
  const latestDbPath = path.join(SCHEDULED_BACKUP_DIR, 'latest_master_backup.json');
  safeWriteJsonSync(latestDbPath, fullDbBackup);

  // 2. Generate Master XLSX workbook
  const xlsxBuffer = await generateFullXLSXBuffer();
  const xlsxFileName = `${prefix}_SPREADSHEET_${dateStamp}_${timeStamp}.xlsx`;
  const xlsxFilePath = path.join(SCHEDULED_BACKUP_DIR, xlsxFileName);
  fs.writeFileSync(xlsxFilePath, xlsxBuffer);

  // Also maintain a 'latest_master_backup.xlsx'
  const latestXlsxPath = path.join(SCHEDULED_BACKUP_DIR, 'latest_master_backup.xlsx');
  fs.writeFileSync(latestXlsxPath, xlsxBuffer);

  // 3. Persist durable chunked snapshot to Cloud Firestore (`lead_backups`)
  let cloudSnapshot: CloudBackupSnapshotMeta | null = null;
  let cloudWarning: string | undefined;
  try {
    cloudSnapshot = await persistBackupSnapshotToCloud(fullDbBackup, isMondayRun);
  } catch (cloudErr: any) {
    cloudWarning = cloudErr?.message || 'Cloud snapshot backup deferred.';
    console.warn(`[AutoBackup] Local backup succeeded, but cloud snapshot sync failed:`, cloudWarning);
  }

  console.log(`[AutoBackup] Completed ${prefix}: Created DB backup (${fullDbBackup.summary.totalLeads} leads) and Master XLSX backup.`);

  return {
    dbPath: dbFilePath,
    xlsxPath: xlsxFilePath,
    summary: fullDbBackup.summary,
    cloudSnapshot,
    cloudWarning
  };
}

/**
 * Restores the entire database from a FullDatabaseBackup object smoothly into both Local Disk and Cloud Firestore.
 */
export async function restoreDatabaseFromBackup(backupData: FullDatabaseBackup): Promise<{ success: boolean; restoredCounts: any; message: string }> {
  if (!backupData || !backupData.data || !Array.isArray(backupData.data.leads)) {
    throw new Error('Invalid backup file format: Missing candidates dataset.');
  }

  // Pre-Restore Safety Snapshot (local + cloud) so even an accidental restore is reversible!
  try {
    const preRestoreSnapshot = await createFullDatabaseBackup(`Pre-Restore Safety Snapshot (before restoring ${backupData.timestamp || 'backup'})`);
    const safetyFile = path.join(SCHEDULED_BACKUP_DIR, `PRE_RESTORE_SAFETY_${Date.now()}.json`);
    safeWriteJsonSync(safetyFile, preRestoreSnapshot);
    await persistBackupSnapshotToCloud(preRestoreSnapshot, false).catch(() => {});
  } catch (preErr) {
    console.warn('[RestoreSystem] Pre-restore safety snapshot notice:', preErr);
  }

  const { leads, coordinators, jobs, updates, wallets, incentiveRules, metadata } = backupData.data;

  // 1. Save all datasets through their respective transactional internal methods
  if (Array.isArray(leads) && leads.length > 0) {
    await saveLeads(leads);
  }
  if (Array.isArray(coordinators) && coordinators.length > 0) {
    await saveCoordinators(coordinators);
  }
  if (Array.isArray(jobs) && jobs.length > 0) {
    await saveJobs(jobs);
  }
  if (Array.isArray(updates) && updates.length > 0) {
    await saveUpdates(updates);
  }
  if (Array.isArray(wallets) && wallets.length > 0) {
    await saveWallets(wallets);
  }
  if (Array.isArray(incentiveRules) && incentiveRules.length > 0) {
    await saveIncentiveRules(incentiveRules);
  }
  if (metadata && typeof metadata === 'object') {
    await saveMetadata(metadata);
  }

  console.log(`[RestoreSystem] Successfully restored full database from backup dated ${backupData.timestamp}: ${leads.length} candidates restored.`);

  return {
    success: true,
    restoredCounts: {
      leads: leads?.length || 0,
      coordinators: coordinators?.length || 0,
      jobs: jobs?.length || 0,
      wallets: wallets?.length || 0,
      incentiveRules: incentiveRules?.length || 0
    },
    message: `Database successfully restored ${leads?.length || 0} candidates and all system tables.`
  };
}

/**
 * Lists all existing scheduled and manual backups on disk.
 */
export function listAvailableBackups(): BackupFileInfo[] {
  const backups: BackupFileInfo[] = [];
  if (!fs.existsSync(SCHEDULED_BACKUP_DIR)) return backups;

  const files = fs.readdirSync(SCHEDULED_BACKUP_DIR);
  for (const file of files) {
    if (file.endsWith('.json') || file.endsWith('.xlsx')) {
      const fullPath = path.join(SCHEDULED_BACKUP_DIR, file);
      try {
        const stats = fs.statSync(fullPath);
        const isJson = file.endsWith('.json');
        const sizeKb = (stats.size / 1024).toFixed(1);
        const sizeMb = (stats.size / (1024 * 1024)).toFixed(2);
        const sizeFormatted = stats.size > 1024 * 1024 ? `${sizeMb} MB` : `${sizeKb} KB`;

        backups.push({
          fileName: file,
          filePath: fullPath,
          type: isJson ? 'db_json' : 'xlsx',
          sizeBytes: stats.size,
          sizeFormatted,
          createdAt: new Date(stats.mtime).toISOString(),
          timestamp: stats.mtimeMs,
          isMondayScheduled: file.includes('MONDAY')
        });
      } catch {}
    }
  }

  return backups.sort((a, b) => b.timestamp - a.timestamp);
}

// Retrieve custom + default WhatsApp templates
export async function getWhatsAppTemplates(): Promise<WhatsAppTemplate[]> {
  await initializeDatabase();

  if (dbCache.templates && (Date.now() - dbCache.templates.timestamp < CACHE_TTL_MS)) {
    return dbCache.templates.data;
  }

  let customTemplates: WhatsAppTemplate[] = [];
  let isNewSetup = false;

  // If local file does not exist, consider it a new setup
  if (!fs.existsSync(TEMPLATES_FILE)) {
    isNewSetup = true;
  }

  if (checkCloudStatus()) {
    try {
      const snapshot = await runWithTimeout(getDocs(collection(db, 'whatsapp_templates')), 15000);
      snapshot.forEach(docSnap => {
        customTemplates.push(docSnap.data() as WhatsAppTemplate);
      });
      
      // If Firestore collection is empty and it's a new setup, seed
      if (snapshot.empty && isNewSetup) {
        console.log('[Templates] Firestore and local templates are empty. Seeding default templates...');
        customTemplates = DEFAULT_WHATSAPP_TEMPLATES.map(t => ({
          ...t,
          type: t.type || 'template'
        }));
        
        // Write local copy
        safeWriteJsonSync(TEMPLATES_FILE, customTemplates);
        
        // Write to Firestore
        for (const t of customTemplates) {
          try {
            await setDoc(doc(db, 'whatsapp_templates', t.id), t);
          } catch (e) {
            console.error('Failed to seed default template to cloud:', t.id, e);
          }
        }
      } else {
        // Update local file with latest from cloud
        safeWriteJsonSync(TEMPLATES_FILE, customTemplates);
      }
    } catch (err: any) {
      console.warn('[Firestore Client] Cloud fetch for custom templates deferred to local files:', err?.message || err);
      customTemplates = safeReadJsonSync<WhatsAppTemplate[]>(TEMPLATES_FILE, []);
    }
  } else {
    if (isNewSetup) {
      console.log('[Templates] Local templates are empty. Seeding default templates locally...');
      customTemplates = DEFAULT_WHATSAPP_TEMPLATES.map(t => ({
        ...t,
        type: t.type || 'template'
      }));
      safeWriteJsonSync(TEMPLATES_FILE, customTemplates);
    } else {
      customTemplates = safeReadJsonSync<WhatsAppTemplate[]>(TEMPLATES_FILE, []);
    }
  }

  const finalTemplates = customTemplates;
  console.log(`[Templates] Loaded count: ${finalTemplates.length}`);
  dbCache.templates = { data: finalTemplates, timestamp: Date.now() };
  return finalTemplates;
}

// Persist a custom WhatsApp template
export async function saveWhatsAppTemplate(template: WhatsAppTemplate): Promise<void> {
  await initializeDatabase();
  console.log(`[Templates] Saving template: ${template.id}, type: ${template.type}`);

  // Read current custom templates
  const customTemplates = safeReadJsonSync<WhatsAppTemplate[]>(TEMPLATES_FILE, []);
  const idx = customTemplates.findIndex(t => t.id === template.id);
  if (idx !== -1) {
    customTemplates[idx] = template;
  } else {
    customTemplates.push(template);
  }

  // Write local copy immediately
  safeWriteJsonSync(TEMPLATES_FILE, customTemplates);

  // Clear templates cache
  dbCache.templates = null;

  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'whatsapp_templates', template.id), cleanForFirestore(template)),
      OperationType.WRITE,
      `whatsapp_templates/${template.id}`,
      `saveWhatsAppTemplate(${template.id})`
    );
    console.log(`[Firestore Client] Saved WhatsApp template to cloud: ${template.title}`);
  }
}

// Delete a custom WhatsApp template (strict retryable cloud confirmation)
export async function deleteWhatsAppTemplate(templateId: string): Promise<void> {
  await initializeDatabase();

  let customTemplates = safeReadJsonSync<WhatsAppTemplate[]>(TEMPLATES_FILE, []);
  customTemplates = customTemplates.filter(t => t.id !== templateId);
  safeWriteJsonSync(TEMPLATES_FILE, customTemplates);
  dbCache.templates = null;

  if (db) {
    await commitCloudWriteWithRetry(
      () => deleteDoc(doc(db, 'whatsapp_templates', templateId)),
      OperationType.DELETE,
      `whatsapp_templates/${templateId}`,
      `deleteWhatsAppTemplate(${templateId})`
    );
    console.log(`[Firestore Client] Deleted WhatsApp template from cloud: ${templateId}`);
  }
  dbCache.templates = null;
}

const DEFAULT_AUTO_REPLY_SETTINGS: WhatsAppAutoReplySettings = {
  enabled: true,
  text: "Hello Jobseeker 👋\n\nThank you for reaching out to Career Growth Placement.\n\nTo help us assist you faster, please share the following details:\n\n• Full Name:\n• Age:\n• Current Location:\n• Qualification:\n• Job Experience (if any):\n\nOur team will review your details and respond shortly.\n\nBest regards,\nTeam, Career Growth Placement",
  delay: 5 // Default delay of 5 seconds
};

export async function getWhatsAppAutoReplySettings(): Promise<WhatsAppAutoReplySettings> {
  await initializeDatabase();

  if (dbCache.auto_reply && (Date.now() - dbCache.auto_reply.timestamp < CACHE_TTL_MS)) {
    return dbCache.auto_reply.data;
  }

  // 1. Check local file first
  const localSettings = safeReadJsonSync<WhatsAppAutoReplySettings | null>(AUTOREPLY_FILE, null);
  let settings: WhatsAppAutoReplySettings = localSettings || { ...DEFAULT_AUTO_REPLY_SETTINGS };

  // 2. Fetch from Firestore (cloud persistence across all container restarts)
  if (db) {
    try {
      const docRef = doc(db, 'settings', 'whatsapp_autoreply');
      const docSnap = await runWithTimeout(getDoc(docRef), 8000);
      if (docSnap.exists()) {
        const cloudData = docSnap.data() as WhatsAppAutoReplySettings;
        if (cloudData && typeof cloudData.enabled === 'boolean') {
          settings = cloudData;
          safeWriteJsonSync(AUTOREPLY_FILE, settings);
        }
      } else {
        // Cloud doc doesn't exist yet: persist our current settings to Firestore
        await runWithTimeout(setDoc(docRef, cleanForFirestore(settings)), 8000);
        safeWriteJsonSync(AUTOREPLY_FILE, settings);
        console.log('[Firestore Client] Initialized cloud auto-reply settings doc.');
      }
    } catch (err: any) {
      console.error('[Firestore Client] Error reading auto-reply settings from cloud, falling back to local file:', err);
    }
  }

  dbCache.auto_reply = { data: settings, timestamp: Date.now() };
  return settings;
}

export async function saveWhatsAppAutoReplySettings(settings: WhatsAppAutoReplySettings): Promise<void> {
  await initializeDatabase();
  console.log(`[AutoReply] Saving auto-reply settings. Enabled: ${settings.enabled}, Delay: ${settings.delay}s`);

  // 1. Write local copy
  safeWriteJsonSync(AUTOREPLY_FILE, settings);

  // 2. Clear cache
  dbCache.auto_reply = null;

  // 3. Persist to Firestore (strict retryable confirmation)
  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'settings', 'whatsapp_autoreply'), cleanForFirestore(settings)),
      OperationType.WRITE,
      'settings/whatsapp_autoreply',
      'saveWhatsAppAutoReplySettings'
    );
    console.log(`[Firestore Client] Saved WhatsApp auto-reply settings to cloud.`);
  }
}

/**
 * 🛡️ PERMANENT CLOUD FILE BACKUP SYSTEM
 * Converts uploaded documents to robust base64 chunks and persists them inside Firestore
 * ensuring that critical documents can never be permanently lost under any circumstances.
 */
export async function backupFileToFirestore(safeName: string, filePath: string): Promise<void> {
  try {
    if (!fs.existsSync(filePath)) return;
    const fileBuffer = fs.readFileSync(filePath);
    const base64Data = fileBuffer.toString('base64');
    const fileType = path.extname(safeName);

    // Limit chunk size to stay safely within Firestore's 1MB limit.
    // Base64 encoding causes 4 characters for every 3 bytes (33% overhead).
    // An 800KB base64 string is perfectly safe and won't exceed 1MB document size.
    const maxSingleDocLength = 750 * 1024; // 750KB limit

    if (db) {
      const docRef = doc(db, 'file_backups', safeName);
      
      if (base64Data.length <= maxSingleDocLength) {
        // Save in a single document for simplicity and performance
        await runWithTimeout(setDoc(docRef, {
          fileName: safeName,
          fileType,
          chunks: [base64Data],
          isMultipart: false,
          uploadedAt: new Date().toISOString()
        }), 15000);
        console.log(`[FileBackup System] 🛡️ Permanent cloud backup created in Firestore: ${safeName} (Single document).`);
      } else {
        // Multipart chunking for files larger than 750KB
        const chunkSize = 500 * 1024; // 500KB chunks
        const chunks: string[] = [];
        for (let i = 0; i < base64Data.length; i += chunkSize) {
          chunks.push(base64Data.substring(i, i + chunkSize));
        }

        console.log(`[FileBackup System] 📦 File "${safeName}" is large (${base64Data.length} chars base64). Chunking into ${chunks.length} parts to bypass Firestore 1MB limits...`);

        // Write master document first
        await runWithTimeout(setDoc(docRef, {
          fileName: safeName,
          fileType,
          isMultipart: true,
          chunkCount: chunks.length,
          uploadedAt: new Date().toISOString()
        }), 15000);

        // Write chunk documents to a subcollection
        for (let i = 0; i < chunks.length; i++) {
          const chunkDocRef = doc(db, 'file_backups', safeName, 'file_chunks', `chunk_${i}`);
          await runWithTimeout(setDoc(chunkDocRef, {
            index: i,
            chunk: chunks[i]
          }), 15000);
        }
        console.log(`[FileBackup System] 🛡️ Multipart permanent cloud backup created in Firestore: ${safeName} (${chunks.length} chunks saved in subcollection).`);
      }
    }
  } catch (err) {
    console.error(`[FileBackup System] Failed to create cloud backup for ${safeName}:`, err);
  }
}

interface MediaTombstones {
  deletedIds: string[];
  deletedFiles: string[];
  updatedAt?: string;
}

function readLocalMediaTombstones(): MediaTombstones {
  const raw = safeReadJsonSync<MediaTombstones>(DELETED_MEDIA_FILE, { deletedIds: [], deletedFiles: [] });
  return {
    deletedIds: Array.isArray(raw?.deletedIds) ? raw.deletedIds.map(String) : [],
    deletedFiles: Array.isArray(raw?.deletedFiles) ? raw.deletedFiles.map(String) : [],
    updatedAt: raw?.updatedAt
  };
}

function writeLocalMediaTombstones(tombstones: MediaTombstones): void {
  safeWriteJsonSync(DELETED_MEDIA_FILE, {
    deletedIds: Array.from(new Set((tombstones.deletedIds || []).map(String))),
    deletedFiles: Array.from(new Set((tombstones.deletedFiles || []).map(String))),
    updatedAt: tombstones.updatedAt || new Date().toISOString()
  });
}

async function getMediaTombstones(): Promise<MediaTombstones> {
  const local = readLocalMediaTombstones();
  if (checkCloudStatus()) {
    try {
      const snap = await runWithTimeout(getDoc(doc(db, 'metadata', 'media_status')), 8000);
      if (snap.exists()) {
        const data = snap.data() as any;
        const merged: MediaTombstones = {
          deletedIds: Array.from(new Set([
            ...(Array.isArray(data?.deletedIds) ? data.deletedIds.map(String) : []),
            ...local.deletedIds
          ])),
          deletedFiles: Array.from(new Set([
            ...(Array.isArray(data?.deletedFiles) ? data.deletedFiles.map(String) : []),
            ...local.deletedFiles
          ])),
          updatedAt: data?.updatedAt || local.updatedAt
        };
        writeLocalMediaTombstones(merged);
        return merged;
      }
    } catch {}
  }
  return local;
}

async function saveMediaTombstones(tombstones: MediaTombstones): Promise<void> {
  const clean: MediaTombstones = {
    deletedIds: Array.from(new Set((tombstones.deletedIds || []).map(String))),
    deletedFiles: Array.from(new Set((tombstones.deletedFiles || []).map(String))),
    updatedAt: new Date().toISOString()
  };
  writeLocalMediaTombstones(clean);
  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'metadata', 'media_status'), cleanForFirestore(clean), { merge: true }),
      OperationType.WRITE,
      'metadata/media_status',
      'saveMediaTombstones'
    );
  }
}

export async function deleteFileBackupFromFirestore(safeName: string): Promise<void> {
  try {
    if (!db || !safeName) return;
    const chunksSnap = await runWithTimeout(getDocs(collection(db, 'file_backups', safeName, 'file_chunks')), 10000).catch(() => null);
    if (chunksSnap && !chunksSnap.empty) {
      const batch = writeBatch(db);
      chunksSnap.forEach(cSnap => batch.delete(cSnap.ref));
      await runWithTimeout(batch.commit(), 10000).catch(() => {});
    }
    await runWithTimeout(deleteDoc(doc(db, 'file_backups', safeName)), 10000).catch(() => {});
  } catch (err) {
    console.warn(`[FileBackup System] Cleanup warning for "${safeName}":`, err);
  }
}

/**
 * 🔄 FILE SYNCHRONIZATION AND DISASTER RECOVERY ENGINE
 * Scans the Firestore cloud file_backups repository and rebuilds any missing uploads.
 * Respects deleted-media tombstones so deleted images are never restored.
 */
export async function syncAndRestoreMissingUploadsFromFirestore(): Promise<void> {
  try {
    const uploadsDir = path.join(process.cwd(), 'uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    if (!db) {
      console.warn('[FileBackup System] Database connection not initialized. Skipping file restore synchronization.');
      return;
    }

    console.log('[FileBackup System] 🔄 Initiating cloud upload recovery & backup synchronization...');
    
    const [querySnapshot, mediaTombstones] = await Promise.all([
      runWithTimeout(getDocs(collection(db, 'file_backups')), 20000),
      getMediaTombstones()
    ]);
    const deletedFilesSet = new Set(mediaTombstones.deletedFiles);
    const cloudFilesMap = new Map<string, any>();
    
    querySnapshot.forEach(docSnap => {
      if (deletedFilesSet.has(docSnap.id)) {
        deleteFileBackupFromFirestore(docSnap.id).catch(() => {});
        return;
      }
      cloudFilesMap.set(docSnap.id, docSnap.data());
    });

    console.log(`[FileBackup System] Cloud index contains ${cloudFilesMap.size} backed up files.`);

    // 1. Recover missing files from cloud to local directory
    for (const [fileName, data] of cloudFilesMap.entries()) {
      const localPath = path.join(uploadsDir, fileName);
      if (!fs.existsSync(localPath) || fs.statSync(localPath).size === 0) {
        console.log(`[FileBackup System] 🚨 File "${fileName}" is missing from local disk. Recovering from cloud...`);
        
        let fileBuffer: Buffer | null = null;
        
        if (data.isMultipart) {
          console.log(`[FileBackup System] Multipart file recovery for "${fileName}" (${data.chunkCount} chunks expected)...`);
          try {
            const chunksSnap = await runWithTimeout(getDocs(collection(db, 'file_backups', fileName, 'file_chunks')), 15000);
            const chunkDocs: { index: number, chunk: string }[] = [];
            chunksSnap.forEach(cSnap => {
              chunkDocs.push(cSnap.data() as any);
            });
            
            // Sort chunks by index ascending
            chunkDocs.sort((a, b) => a.index - b.index);
            
            const base64Combined = chunkDocs.map(c => c.chunk).join('');
            if (base64Combined.length > 0) {
              fileBuffer = Buffer.from(base64Combined, 'base64');
            }
          } catch (chunkErr) {
            console.error(`[FileBackup System] Failed to fetch chunks for multipart file "${fileName}":`, chunkErr);
          }
        } else {
          const chunks = data.chunks || [];
          if (chunks.length > 0) {
            const base64Combined = chunks.join('');
            fileBuffer = Buffer.from(base64Combined, 'base64');
          }
        }

        if (fileBuffer) {
          fs.writeFileSync(localPath, fileBuffer);
          console.log(`[FileBackup System] ✅ File "${fileName}" successfully restored physically to local uploads (${fileBuffer.length} bytes).`);
        } else {
          console.warn(`[FileBackup System] Backup file "${fileName}" could not be restored (empty data).`);
        }
      }
    }

    // 2. Upload any local files to Firestore if they do not exist in backup index
    const localFiles = fs.readdirSync(uploadsDir);
    let autoBackupCount = 0;
    
    for (const file of localFiles) {
      if (file === '.' || file === '..' || deletedFilesSet.has(file)) continue;
      const localPath = path.join(uploadsDir, file);
      
      // Skip directories
      if (fs.statSync(localPath).isDirectory()) continue;
      
      if (!cloudFilesMap.has(file)) {
        console.log(`[FileBackup System] 🛡️ File "${file}" exists locally but not in cloud backup. Backing up to Firestore...`);
        try {
          await backupFileToFirestore(file, localPath);
          autoBackupCount++;
        } catch (backupSingleErr) {
          console.error(`[FileBackup System] Failed background auto-backup for file "${file}":`, backupSingleErr);
        }
      }
    }

    if (autoBackupCount > 0) {
      console.log(`[FileBackup System] ✅ Completed background auto-backup for ${autoBackupCount} local uploads.`);
    } else {
      console.log('[FileBackup System] ✅ Storage is fully synchronized in cloud. Zero files out of sync.');
    }

  } catch (err) {
    console.error('[FileBackup System] Error executing storage synchronization:', err);
  }
}

/**
 * ⚡ FAST ON-DEMAND SINGLE FILE RESTORE FROM FIRESTORE
 * Fetches only the requested document from 'file_backups' without scanning the entire collection.
 */
export async function restoreSingleFileFromFirestore(fileName: string): Promise<boolean> {
  try {
    const localTombstones = readLocalMediaTombstones();
    if (localTombstones.deletedFiles.includes(fileName)) {
      return false;
    }

    const uploadsDir = path.join(process.cwd(), 'uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }
    const localPath = path.join(uploadsDir, fileName);

    if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
      return true;
    }

    if (!db) return false;

    const docSnap = await runWithTimeout(getDoc(doc(db, 'file_backups', fileName)), 5000);
    if (!docSnap.exists()) {
      return false;
    }

    const data = docSnap.data();
    let fileBuffer: Buffer | null = null;

    if (data.isMultipart) {
      const chunksSnap = await runWithTimeout(getDocs(collection(db, 'file_backups', fileName, 'file_chunks')), 5000);
      const chunkDocs: { index: number, chunk: string }[] = [];
      chunksSnap.forEach(cSnap => {
        chunkDocs.push(cSnap.data() as any);
      });
      chunkDocs.sort((a, b) => a.index - b.index);
      const base64Combined = chunkDocs.map(c => c.chunk).join('');
      if (base64Combined.length > 0) {
        fileBuffer = Buffer.from(base64Combined, 'base64');
      }
    } else {
      const chunks = data.chunks || [];
      if (chunks.length > 0) {
        fileBuffer = Buffer.from(chunks.join(''), 'base64');
      }
    }

    if (fileBuffer && fileBuffer.length > 0) {
      fs.writeFileSync(localPath, fileBuffer);
      console.log(`[FileBackup System] ⚡ Fast restored "${fileName}" from cloud (${fileBuffer.length} bytes).`);
      return true;
    }

    return false;
  } catch (err) {
    console.warn(`[FileBackup System] Could not restore single file "${fileName}":`, err);
    return false;
  }
}

// --- MEDIA LIBRARY STORAGE METHODS ---

// Get all media library items (filters out tombstoned items so deleted images never return)
export async function getMediaItems(forceCloudRefresh = false): Promise<MediaItem[]> {
  const localTombstones = readLocalMediaTombstones();
  const localDeletedSet = new Set(localTombstones.deletedIds);

  // Check in-memory cache first
  if (!forceCloudRefresh && dbCache.media && (Date.now() - dbCache.media.timestamp < CACHE_TTL_MS)) {
    return dbCache.media.data.filter(m => !localDeletedSet.has(m.id));
  }

  if (checkCloudStatus()) {
    try {
      const [snapshot, tombstones] = await Promise.all([
        runWithTimeout(getDocs(collection(db, 'media_library')), 8000),
        getMediaTombstones()
      ]);
      const deletedIdsSet = new Set(tombstones.deletedIds);
      const items: MediaItem[] = [];
      const zombieDocsToDelete: any[] = [];

      snapshot.forEach(docSnap => {
        if (deletedIdsSet.has(docSnap.id)) {
          zombieDocsToDelete.push(docSnap.ref);
          return;
        }
        items.push(docSnap.data() as MediaItem);
      });

      if (zombieDocsToDelete.length > 0) {
        const cleanBatch = writeBatch(db);
        zombieDocsToDelete.forEach(ref => cleanBatch.delete(ref));
        cleanBatch.commit().catch(() => {});
      }

      // Sort by uploadedAt descending (newest first)
      items.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());

      // Update in-memory cache
      dbCache.media = { data: items, timestamp: Date.now() };

      // Sync and warm the local cache file
      safeWriteJsonSync(MEDIA_FILE, items);

      return items;
    } catch (err: any) {
      console.error('[Firestore Client] Failed to fetch media items from cloud, falling back to local files:', err);
      handleCloudError(err);
    }
  }

  const items = safeReadJsonSync<MediaItem[]>(MEDIA_FILE, []).filter(m => !localDeletedSet.has(m.id));
  items.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
  dbCache.media = { data: items, timestamp: Date.now() };
  return items;
}

// Atomic single-item create/upsert in Media Library (never rewrites stale items from cache)
export async function upsertSingleMediaItem(item: MediaItem): Promise<MediaItem> {
  if (db) {
    await commitCloudWriteWithRetry(
      () => setDoc(doc(db, 'media_library', item.id), cleanForFirestore(item)),
      OperationType.WRITE,
      `media_library/${item.id}`,
      `upsertSingleMediaItem(${item.id})`
    );
  }

  const current = await getMediaItems(true);
  const exists = current.some(i => i.id === item.id);
  const next = exists ? current.map(i => (i.id === item.id ? item : i)) : [item, ...current];
  next.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
  dbCache.media = { data: next, timestamp: Date.now() };
  safeWriteJsonSync(MEDIA_FILE, next);
  return item;
}

// Atomic permanent delete for Media Library item + its cloud file_backup when unreferenced
export async function deleteSingleMediaItem(id: string): Promise<MediaItem | null> {
  const items = await getMediaItems(true);
  const target = items.find(item => item.id === id);
  if (!target) return null;

  const next = items.filter(item => item.id !== id);
  dbCache.media = { data: next, timestamp: Date.now() };
  safeWriteJsonSync(MEDIA_FILE, next);

  if (db) {
    await commitCloudWriteWithRetry(
      () => deleteDoc(doc(db, 'media_library', id)),
      OperationType.WRITE,
      `media_library/${id}`,
      `deleteSingleMediaItem(${id})`
    );
  }

  const tombstones = await getMediaTombstones();
  if (!tombstones.deletedIds.includes(id)) {
    tombstones.deletedIds.push(id);
  }

  // Check if underlying /uploads/ file can also be permanently deleted
  if (target.url && target.url.startsWith('/uploads/')) {
    const fileName = path.basename(target.url);
    const stillUsedByMedia = next.some(m => m.url === target.url);
    const allJobs = await getJobs(true).catch(() => [] as Job[]);
    const stillUsedByJobs = allJobs.some(j => j.imageUrl === target.url);
    if (!stillUsedByMedia && !stillUsedByJobs) {
      if (!tombstones.deletedFiles.includes(fileName)) {
        tombstones.deletedFiles.push(fileName);
      }
      const filePath = path.join(process.cwd(), 'uploads', fileName);
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {}
      }
      await deleteFileBackupFromFirestore(fileName);
    }
  }

  await saveMediaTombstones(tombstones);
  return target;
}

// Save all media library items or update them
export async function saveMediaItems(items: MediaItem[]): Promise<void> {
  // Sort descending by default
  items.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());

  // Update cache
  dbCache.media = { data: items, timestamp: Date.now() };

  // Save to local file
  safeWriteJsonSync(MEDIA_FILE, items);

  if (db) {
    await commitCloudWriteWithRetry(
      async () => {
        if (items.length > 0) {
          const batch = writeBatch(db);
          items.forEach(item => {
            const docRef = doc(db, 'media_library', item.id);
            batch.set(docRef, cleanForFirestore(item));
          });
          await batch.commit();
        }

        const snapshot = await getDocs(collection(db, 'media_library'));
        const deleteBatch = writeBatch(db);
        let hasDeletes = false;
        snapshot.forEach(docSnap => {
          if (!items.some(item => item.id === docSnap.id)) {
            deleteBatch.delete(docSnap.ref);
            hasDeletes = true;
          }
        });
        if (hasDeletes) {
          await deleteBatch.commit();
        }
      },
      OperationType.WRITE,
      'media_library',
      'saveMediaItems'
    );
  }
}

// ==========================================
// NOTIFICATIONS PERSISTENCE MANAGEMENT
// ==========================================

export async function getNotifications(): Promise<AppNotification[]> {
  return [];
}

export async function saveNotifications(notifications: AppNotification[]): Promise<void> {
  // Notifications fully disabled
}

// ==========================================
// ONE-TIME SELF-HEALING FOR TRUNCATED INTERNATIONAL WHATSAPP NUMBERS
// ==========================================

let internationalPhoneHealCompleted = false;
let isHealingInternationalPhones = false;

export async function healCorruptedInternationalPhones(): Promise<{ scanned: number; repaired: number; repairedLeads: Array<{ id: string; name: string; oldPhone: string; newPhone: string }> }> {
  if (isHealingInternationalPhones) {
    return { scanned: 0, repaired: 0, repairedLeads: [] };
  }
  isHealingInternationalPhones = true;
  const repairedLeads: Array<{ id: string; name: string; oldPhone: string; newPhone: string }> = [];
  try {
    const leads = await getLeads();
    const candidatesToHeal: Array<{ id: string; oldPhone: string; newPhone: string; fixFailedMsgs: boolean }> = [];

    for (const lead of leads) {
      if (!lead || lead.isDeleted) continue;
      const storedDigits = String(lead.phone || '').replace(/\D/g, '');
      const last10 = storedDigits.slice(-10);
      const isTruncatedIndian =
        storedDigits.length === 10 ||
        (storedDigits.length === 12 && storedDigits.startsWith('91'));

      let authenticDigits: string | null = null;
      if (isTruncatedIndian && last10.length === 10 && Array.isArray(lead.messages)) {
        for (let i = lead.messages.length - 1; i >= 0; i--) {
          const m = lead.messages[i];
          if (!m || m.sender !== 'lead') continue;
          const decoded = extractWhatsAppPhoneFromWamid(m.wamid || m.id);
          if (decoded && decoded.length >= 11 && !decoded.startsWith('91') && decoded.slice(-10) === last10) {
            authenticDigits = decoded;
            break;
          }
        }
      }

      const hasMislabeledFailedMsg = Array.isArray(lead.messages) && lead.messages.some(
        m => m && m.sender !== 'lead' && m.errorDetails && m.status !== 'failed'
      );

      if (authenticDigits || hasMislabeledFailedMsg) {
        candidatesToHeal.push({
          id: lead.id,
          oldPhone: String(lead.phone || ''),
          newPhone: authenticDigits ? `+${authenticDigits}` : String(lead.phone || ''),
          fixFailedMsgs: hasMislabeledFailedMsg
        });
      }
    }

    for (const item of candidatesToHeal) {
      try {
        const updated = await updateSingleLead(
          item.id,
          (target) => {
            const oldPhone = String(target.phone || '');
            const phoneChanged = item.newPhone && oldPhone !== item.newPhone;
            if (phoneChanged) {
              target.phone = item.newPhone;
              if (!Array.isArray(target.timeline)) target.timeline = [];
              const alreadyLogged = target.timeline.some(
                t => t && typeof t.text === 'string' && t.text.includes(item.newPhone) && t.text.includes('Auto-repaired international WhatsApp number')
              );
              if (!alreadyLogged) {
                target.timeline.push({
                  id: `tl_heal_phone_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                  type: 'system',
                  text: `Auto-repaired international WhatsApp number from ${oldPhone} to ${item.newPhone} using verified WhatsApp sender ID.`,
                  actor: 'System',
                  timestamp: new Date().toISOString()
                });
              }
            }
            if (item.fixFailedMsgs && Array.isArray(target.messages)) {
              target.messages = target.messages.map(m =>
                m && m.sender !== 'lead' && m.errorDetails && m.status !== 'failed'
                  ? { ...m, status: 'failed' as const }
                  : m
              );
            }
            return target;
          },
          { allowDeferredSync: true, patchFields: ['phone', 'timeline', 'messages'] }
        );
        if (updated && item.oldPhone !== item.newPhone) {
          repairedLeads.push({
            id: item.id,
            name: updated.name,
            oldPhone: item.oldPhone,
            newPhone: item.newPhone
          });
        }
      } catch (err) {
        console.warn(`[PhoneHeal] Failed to heal lead ${item.id}:`, err);
      }
    }

    if (repairedLeads.length > 0) {
      console.log(`[PhoneHeal] Automatically repaired ${repairedLeads.length} international WhatsApp lead phone number(s).`);
    }

    return {
      scanned: leads.length,
      repaired: repairedLeads.length,
      repairedLeads
    };
  } finally {
    isHealingInternationalPhones = false;
  }
}

// Schedule a single non-blocking startup pass to heal any existing corrupted international WhatsApp leads
setTimeout(() => {
  if (internationalPhoneHealCompleted) return;
  internationalPhoneHealCompleted = true;
  healCorruptedInternationalPhones().catch(err => {
    console.warn('[PhoneHeal] Startup international phone heal skipped:', err?.message || err);
  });
}, 4500);




