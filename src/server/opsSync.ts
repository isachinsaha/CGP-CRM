import fs from 'fs';
import path from 'path';
import { initializeApp, getApps } from 'firebase/app';
import { initializeFirestore, getFirestore, collection, getDocs, onSnapshot, type Firestore } from 'firebase/firestore';
import type { OpsPaymentEntry } from '../types.ts';

const DATA_DIR = path.join(process.cwd(), 'data');
const OPS_CACHE_FILE = path.join(DATA_DIR, 'ops_payments_cache.json');

interface OpsCachePayload {
  entries: OpsPaymentEntry[];
  candidateCount: number;
  syncedAt: string;
}

let opsDbInstance: Firestore | null = null;
let cachedOpsData: OpsCachePayload | null = null;
let lastOpsFetchMs = 0;
let opsListenerActive = false;
let opsFetchInFlight: Promise<OpsCachePayload> | null = null;
const opsUpdateListeners = new Set<(payload: OpsCachePayload) => void>();

export function onOpsPaymentsUpdated(cb: (payload: OpsCachePayload) => void): () => void {
  opsUpdateListeners.add(cb);
  return () => {
    opsUpdateListeners.delete(cb);
  };
}

function getOpsFirebaseConfig() {
  return {
    projectId: process.env.CGP_OPS_FIREBASE_PROJECT_ID || 'gen-lang-client-0012692641',
    appId: process.env.CGP_OPS_FIREBASE_APP_ID || '1:838787470941:web:e0cbe03fbaf168d7235fb4',
    apiKey: process.env.CGP_OPS_FIREBASE_API_KEY || 'AIzaSyATCGWmy0B8QtNRWgILc4H-yYIpYgEXPIk',
    authDomain: process.env.CGP_OPS_FIREBASE_AUTH_DOMAIN || 'gen-lang-client-0012692641.firebaseapp.com',
    firestoreDatabaseId: process.env.CGP_OPS_FIREBASE_DATABASE_ID || 'ai-studio-cgpcandidatefina-22457c3b-983a-4bb3-b2a0-c871de51ae6e',
    storageBucket: process.env.CGP_OPS_FIREBASE_STORAGE_BUCKET || 'gen-lang-client-0012692641.firebasestorage.app',
    messagingSenderId: process.env.CGP_OPS_FIREBASE_MESSAGING_SENDER_ID || '838787470941'
  };
}

function getOpsFirestore(): Firestore {
  if (opsDbInstance) return opsDbInstance;
  const cfg = getOpsFirebaseConfig();
  const appName = 'cgp-operations-crm';
  const existingApp = getApps().find(a => a.name === appName);
  const opsApp = existingApp || initializeApp(cfg, appName);
  opsDbInstance = getFirestore(opsApp, cfg.firestoreDatabaseId);
  return opsDbInstance;
}

export function normalizeOpsCoordinatorName(rawCoord: string | undefined | null): string {
  const raw = String(rawCoord || '').trim().toLowerCase();
  if (!raw || raw === 'unassigned' || raw === 'all' || raw === 'none') return '';

  // Direct aliases and known CGP Operation spellings
  if (raw.includes('maryada') || raw.includes('mariyada')) return 'maryada';
  if (raw.includes('priya')) return 'priya';
  if (raw.includes('joyce')) return 'joyce';
  if (raw.includes('sarina')) return 'sarina';
  if (raw.includes('shreya')) return 'shreya';
  if (raw.includes('eden')) return 'edenla';
  if (raw.includes('bishwo')) return 'bishwo';
  if (raw.includes('sachin')) return 'sachinsaha';
  if (raw.includes('nishant')) return 'nishant';

  // Handle slash or suffix like "John / Someone" -> take first token without "sir"/"mam"
  const primary = raw.split(/[\/,&]/)[0].replace(/\b(sir|mam|ma'am|ji)\b/gi, '').replace(/\s+/g, '').trim();
  return primary;
}

export function isGamcaPaymentStage(
  stageName?: string,
  ps?: { isGamca?: boolean; type?: string; category?: string; feeType?: string }
): boolean {
  if (String(stageName || '').toLowerCase().includes('gamca')) return true;
  if (ps?.isGamca === true) return true;
  const tag = String(ps?.type || ps?.category || ps?.feeType || '').trim().toLowerCase();
  return tag === 'gamca' || tag === 'gamca_fee' || tag === 'gamca_medical';
}

function parseMonthKeyFromPayment(paidDate?: string, targetMonth?: string): { effectiveMonth: string; effectiveDate: string } {
  const cleanPaid = String(paidDate || '').trim();
  const cleanTarget = String(targetMonth || '').trim();

  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}/.test(cleanPaid)) {
    return {
      effectiveMonth: cleanPaid.slice(0, 7),
      effectiveDate: cleanPaid.slice(0, 10)
    };
  }
  // DD-MM-YYYY -> convert to YYYY-MM-DD
  const dmyMatch = cleanPaid.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (dmyMatch) {
    const iso = `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
    return {
      effectiveMonth: iso.slice(0, 7),
      effectiveDate: iso
    };
  }
  // Fallback to targetMonth (YYYY-MM)
  if (/^\d{4}-\d{2}/.test(cleanTarget)) {
    const m = cleanTarget.slice(0, 7);
    return {
      effectiveMonth: m,
      effectiveDate: `${m}-01`
    };
  }
  return { effectiveMonth: '', effectiveDate: '' };
}

function parseCandidatesDocsToEntries(docs: Array<{ id: string; data: () => any }>): OpsCachePayload {
  const entries: OpsPaymentEntry[] = [];

  for (const docSnap of docs) {
    const d = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
    if (!d) continue;

    // Exclude Refund files so refunded candidates never count toward monthly collection targets
    if (d.isManualRefund === true || String(d.candidateType || '').trim().toLowerCase() === 'refund') {
      continue;
    }

    const candidateId = String(d.id || docSnap.id || '').trim();
    const coordinatorRaw = String(d.coordinator || '').trim();
    const coordinatorUsername = normalizeOpsCoordinatorName(coordinatorRaw);
    // Exclude GAMCA medical fee from target selling fee (track core service fee only)
    const totalSellingFee = Number(d.sellingFee || 0);
    const schedule = Array.isArray(d.paymentSchedule) ? d.paymentSchedule : [];

    for (const ps of schedule) {
      if (!ps) continue;
      const stageName = String(ps.stageName || 'Installment').trim();
      const stageLower = stageName.toLowerCase();
      if (stageLower.includes('refund')) continue;
      // Exclude GAMCA fee payments so they never count toward coordinator monthly targets
      if (isGamcaPaymentStage(stageName, ps)) continue;

      const amount = Number(ps.amount) || 0;
      if (amount <= 0) continue;

      const status: 'Paid' | 'Pending' = String(ps.status || '').trim().toLowerCase() === 'paid' ? 'Paid' : 'Pending';
      const targetMonth = /^\d{4}-\d{2}/.test(String(ps.targetMonth || ''))
        ? String(ps.targetMonth).slice(0, 7)
        : '';

      const { effectiveMonth, effectiveDate } = status === 'Paid'
        ? parseMonthKeyFromPayment(ps.paidDate, targetMonth)
        : { effectiveMonth: targetMonth, effectiveDate: targetMonth ? `${targetMonth}-01` : '' };

      if (!effectiveMonth) continue;

      entries.push({
        id: `${candidateId}_${String(ps.id || stageName)}`,
        candidateId,
        enrollNo: String(d.enrollNo || '').trim(),
        candidateName: String(d.name || 'Unnamed Candidate').trim(),
        phone: String(d.phone || '').trim(),
        designationCountry: String(d.designationCountry || d.region || '').trim(),
        jobRole: String(d.jobRole || '').trim(),
        enrollmentDate: String(d.enrollmentDate || '').trim(),
        totalSellingFee,
        coordinatorRaw,
        coordinatorUsername,
        fhe: String(d.fhe || '').trim(),
        stageName,
        amount,
        paidDate: effectiveDate,
        monthKey: effectiveMonth,
        targetMonth: targetMonth || effectiveMonth,
        paymentMode: ps.paymentMode ? String(ps.paymentMode) : undefined,
        receivedAccount: ps.receivedAccount ? String(ps.receivedAccount) : undefined,
        receiptNumber: ps.receiptNumber ? String(ps.receiptNumber) : undefined,
        status
      });
    }
  }

  // Sort newest first by paidDate / targetMonth
  entries.sort((a, b) => String(b.paidDate || b.targetMonth).localeCompare(String(a.paidDate || a.targetMonth)));

  return {
    entries,
    candidateCount: docs.length,
    syncedAt: new Date().toISOString()
  };
}

function readDiskOpsCache(): OpsCachePayload | null {
  try {
    if (!fs.existsSync(OPS_CACHE_FILE)) return null;
    const raw = fs.readFileSync(OPS_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.entries)) {
      return {
        ...parsed,
        entries: parsed.entries.filter((e: OpsPaymentEntry) => !isGamcaPaymentStage(e?.stageName))
      } as OpsCachePayload;
    }
  } catch {}
  return null;
}

function writeDiskOpsCache(payload: OpsCachePayload): void {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${OPS_CACHE_FILE}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, OPS_CACHE_FILE);
  } catch {}
}

export function startOpsPaymentsRealtimeListener(): void {
  if (opsListenerActive) return;
  try {
    const opsDb = getOpsFirestore();
    opsListenerActive = true;
    onSnapshot(
      collection(opsDb, 'candidates'),
      (snapshot) => {
        const docs = snapshot.docs.map(d => ({ id: d.id, data: () => d.data() }));
        const payload = parseCandidatesDocsToEntries(docs);
        cachedOpsData = payload;
        lastOpsFetchMs = Date.now();
        writeDiskOpsCache(payload);
        opsUpdateListeners.forEach(cb => {
          try {
            cb(payload);
          } catch {}
        });
      },
      (err) => {
        opsListenerActive = false;
        console.warn('[CGP Ops Sync] Realtime snapshot listener paused:', err?.message || err);
      }
    );
  } catch (err: any) {
    opsListenerActive = false;
    console.warn('[CGP Ops Sync] Could not start realtime listener:', err?.message || err);
  }
}

export async function getOpsPaymentEntries(forceRefresh = false): Promise<{
  entries: OpsPaymentEntry[];
  candidateCount: number;
  syncedAt: string;
  status: 'live' | 'cached' | 'offline_fallback';
}> {
  if (!opsListenerActive) {
    startOpsPaymentsRealtimeListener();
  }

  // Return fast memory cache if fresh (< 30s) and not forced
  if (!forceRefresh && cachedOpsData && (Date.now() - lastOpsFetchMs < 30000 || opsListenerActive)) {
    return {
      ...cachedOpsData,
      status: opsListenerActive ? 'live' : 'cached'
    };
  }

  if (opsFetchInFlight && !forceRefresh) {
    const res = await opsFetchInFlight;
    return { ...res, status: 'live' };
  }

  const fetchPromise = (async (): Promise<OpsCachePayload> => {
    const opsDb = getOpsFirestore();
    const snap = await Promise.race([
      getDocs(collection(opsDb, 'candidates')),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('CGP Operations Firestore fetch timed out')), 10000))
    ]);
    const docs = snap.docs.map(d => ({ id: d.id, data: () => d.data() }));
    const payload = parseCandidatesDocsToEntries(docs);
    cachedOpsData = payload;
    lastOpsFetchMs = Date.now();
    writeDiskOpsCache(payload);
    return payload;
  })();

  opsFetchInFlight = fetchPromise;
  try {
    const res = await fetchPromise;
    return { ...res, status: 'live' };
  } catch (err: any) {
    console.warn('[CGP Ops Sync] Direct fetch failed, using fallback cache:', err?.message || err);
    const fallback = cachedOpsData || readDiskOpsCache();
    if (fallback) {
      return { ...fallback, status: 'offline_fallback' };
    }
    return {
      entries: [],
      candidateCount: 0,
      syncedAt: new Date().toISOString(),
      status: 'offline_fallback'
    };
  } finally {
    if (opsFetchInFlight === fetchPromise) {
      opsFetchInFlight = null;
    }
  }
}
