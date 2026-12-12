import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  QueryConstraint,
  QueryDocumentSnapshot,
  startAfter,
} from 'firebase/firestore';
import { db } from './firebase';
import { COLLECTIONS } from './firestoreSync';
import { estimateDataUrlBytes } from '../utils/imageProcessor';
import { getStoredProducts } from '../utils/storage';

export interface ImageDiagnosticReport {
  scannedAt: string;
  source: 'firestore' | 'local-cache';
  totalProducts: number;
  withoutImage: number;
  base64Count: number;
  base64TotalBytes: number;
  base64AverageBytes: number;
  base64MaxBytes: number;
  externalUrlCount: number;
  storageCount: number;
  withThumbCount: number;
  detectedCompanyIds: string[];
  settingsHasEmpresaId: string | null;
}

/**
 * Strictly READ-ONLY diagnostic across Firestore products in paginated batches (limit 250).
 * Never modifies, deletes, or migrates any document or image.
 */
export async function runReadOnlyImageDiagnostic(options?: {
  onProgress?: (scannedCount: number) => void;
  shouldCancel?: () => boolean;
}): Promise<ImageDiagnosticReport> {
  const PAGE_SIZE = 250;
  let totalProducts = 0;
  let withoutImage = 0;
  let base64Count = 0;
  let base64TotalBytes = 0;
  let base64MaxBytes = 0;
  let externalUrlCount = 0;
  let storageCount = 0;
  let withThumbCount = 0;
  const companyIdsSet = new Set<string>();
  let settingsHasEmpresaId: string | null = null;
  let source: 'firestore' | 'local-cache' = 'firestore';

  const analyzeRecord = (raw: Record<string, unknown>) => {
    totalProducts++;

    for (const key of ['empresaId', 'companyId', 'tenantId']) {
      const val = raw[key];
      if (typeof val === 'string' && val.trim()) {
        companyIdsSet.add(val.trim());
      }
    }

    const imageStoragePath = typeof raw.imageStoragePath === 'string' ? raw.imageStoragePath : '';
    const thumbnailStoragePath =
      typeof raw.thumbnailStoragePath === 'string' ? raw.thumbnailStoragePath : '';
    const imageUrl = typeof raw.imageUrl === 'string' ? raw.imageUrl.trim() : '';
    const thumbnailUrl = typeof raw.thumbnailUrl === 'string' ? raw.thumbnailUrl.trim() : '';

    if (thumbnailStoragePath || thumbnailUrl) {
      withThumbCount++;
    }

    if (imageStoragePath || thumbnailStoragePath) {
      storageCount++;
      return;
    }

    if (!imageUrl) {
      withoutImage++;
      return;
    }

    if (imageUrl.startsWith('data:')) {
      base64Count++;
      const bytes = estimateDataUrlBytes(imageUrl);
      base64TotalBytes += bytes;
      if (bytes > base64MaxBytes) base64MaxBytes = bytes;
    } else {
      externalUrlCount++;
    }
  };

  try {
    // Check settings/general read-only for any existing empresaId field
    try {
      const settingsSnap = await getDoc(doc(db, COLLECTIONS.SETTINGS, 'general'));
      if (settingsSnap.exists()) {
        const sData = settingsSnap.data() as Record<string, unknown>;
        const candidate = sData.empresaId ?? sData.companyId ?? sData.tenantId;
        if (typeof candidate === 'string' && candidate.trim()) {
          settingsHasEmpresaId = candidate.trim();
        }
      }
    } catch {
      // ignore
    }

    let cursor: QueryDocumentSnapshot | null = null;
    while (true) {
      if (options?.shouldCancel?.()) break;

      const constraints: QueryConstraint[] = [
        orderBy(documentId()),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(PAGE_SIZE),
      ];
      const snap = await getDocs(query(collection(db, COLLECTIONS.PRODUCTS), ...constraints));
      if (snap.empty) break;

      for (const docSnap of snap.docs) {
        analyzeRecord(docSnap.data() as Record<string, unknown>);
      }

      options?.onProgress?.(totalProducts);
      cursor = snap.docs[snap.docs.length - 1];
      if (snap.docs.length < PAGE_SIZE) break;
    }
  } catch {
    // Fallback to local cache if Firestore is unreachable
    source = 'local-cache';
    totalProducts = 0;
    withoutImage = 0;
    base64Count = 0;
    base64TotalBytes = 0;
    base64MaxBytes = 0;
    externalUrlCount = 0;
    storageCount = 0;
    withThumbCount = 0;
    companyIdsSet.clear();

    const local = getStoredProducts();
    for (const p of local) {
      analyzeRecord(p as unknown as Record<string, unknown>);
    }
    options?.onProgress?.(totalProducts);
  }

  return {
    scannedAt: new Date().toISOString(),
    source,
    totalProducts,
    withoutImage,
    base64Count,
    base64TotalBytes,
    base64AverageBytes: base64Count > 0 ? Math.round(base64TotalBytes / base64Count) : 0,
    base64MaxBytes,
    externalUrlCount,
    storageCount,
    withThumbCount,
    detectedCompanyIds: Array.from(companyIdsSet),
    settingsHasEmpresaId,
  };
}
