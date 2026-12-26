import {
  collection,
  documentId,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  QueryConstraint,
  QueryDocumentSnapshot,
  QuerySnapshot,
  startAfter,
  where,
} from 'firebase/firestore';
import { Product } from '../types';
import { cleanAlphanumeric, normalizeText } from '../utils/semanticSearch';
import { db } from './firebase';
import { COLLECTIONS } from './firestoreSync';

export interface CachedProductRecord extends Product {
  hasOmittedImage?: boolean;
}

interface IndexedProductEntry {
  product: CachedProductRecord;
  normName: string;
  normCode: string;
  normBarcode: string;
  cleanBarcode: string;
  normCategory: string;
  normDesc: string;
  nameWords: string[];
}

interface SyncMetaRecord {
  key: 'syncState';
  complete: boolean;
  lastSyncedAt: number;
  totalCount: number;
}

const DB_NAME = 'odelot_erp_cache_v1';
const DB_VERSION = 1;
const STORE_PRODUCTS = 'products';
const STORE_META = 'meta';
const SYNC_BATCH_SIZE = 500;
const SYNC_TTL_MS = 20 * 60 * 1000;
const MAX_HYDRATED_IMAGES = 250;

let dbPromise: Promise<IDBDatabase | null> | null = null;
let initPromise: Promise<void> | null = null;
let backgroundSyncPromise: Promise<void> | null = null;

let isCacheLoaded = false;
let isSyncComplete = false;
let lastSyncedAt = 0;

let sortedEntries: IndexedProductEntry[] = [];
const byIdMap = new Map<string, IndexedProductEntry>();
const byBarcodeMap = new Map<string, Product>();
const byCodeMap = new Map<string, Product>();
const hydratedImageCache = new Map<string, string>();

const OUT_OF_STOCK_WORDS = ['sem estoque', 'esgotado', 'zerado', 'acabou', 'falta', 'zerados', 'sem produto'];
const LOW_STOCK_WORDS = ['baixo estoque', 'pouco estoque', 'acabando', 'minimo', 'critico', 'repor'];
const IN_STOCK_WORDS = ['em estoque', 'disponivel', 'com estoque'];
const CHEAP_WORDS = ['barato', 'mais barato', 'menor preco', 'economico', 'promocao', 'oferta'];
const EXPENSIVE_WORDS = ['caro', 'mais caro', 'maior preco', 'premium'];
const STOP_INTENT_TOKENS = new Set(['sem', 'estoque', 'baixo', 'com', 'mais', 'menor', 'maior', 'preco']);

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(STORE_PRODUCTS)) {
          database.createObjectStore(STORE_PRODUCTS, { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains(STORE_META)) {
          database.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
}

export function compactProductForLocalCache(product: Product): CachedProductRecord {
  if (
    typeof product.imageUrl === 'string' &&
    product.imageUrl.startsWith('data:') &&
    product.imageUrl.length > 15000
  ) {
    // Preserve any small hydrated copy in RAM while keeping IndexedDB compact
    hydratedImageCache.set(product.id, product.imageUrl);
    if (hydratedImageCache.size > MAX_HYDRATED_IMAGES) {
      const firstKey = hydratedImageCache.keys().next().value;
      if (firstKey !== undefined) hydratedImageCache.delete(firstKey);
    }
    return {
      ...product,
      imageUrl: '',
      hasOmittedImage: true,
    };
  }
  return { ...product };
}

function buildIndexedEntry(raw: CachedProductRecord): IndexedProductEntry {
  const normName = normalizeText(raw.name || '');
  const normCode = normalizeText(raw.code || '');
  const normBarcode = normalizeText(raw.barcode || '');
  const cleanBarcode = cleanAlphanumeric(raw.barcode || '');
  const normCategory = normalizeText(raw.category || '');
  const normDesc = normalizeText(raw.description || '');
  const nameWords = normName.split(/[\s\-_/.,;:+()]+/).filter(Boolean);

  return {
    product: raw,
    normName,
    normCode,
    normBarcode,
    cleanBarcode,
    normCategory,
    normDesc,
    nameWords,
  };
}

function rebuildFastMaps(list: CachedProductRecord[]): void {
  const entries = list.map(buildIndexedEntry);
  entries.sort((a, b) =>
    a.product.name.localeCompare(b.product.name, 'pt-BR', { sensitivity: 'base' })
  );

  sortedEntries = entries;
  byIdMap.clear();
  byBarcodeMap.clear();
  byCodeMap.clear();

  for (const entry of entries) {
    const p = entry.product;
    byIdMap.set(p.id, entry);

    if (p.barcode) {
      const cleanBar = p.barcode.trim();
      if (cleanBar) {
        byBarcodeMap.set(cleanBar, p);
        byBarcodeMap.set(cleanBar.replace(/^#/, ''), p);
      }
    }
    if (p.code) {
      const cleanCd = p.code.trim();
      if (cleanCd) {
        byCodeMap.set(cleanCd, p);
        byCodeMap.set(cleanCd.replace(/^#/, ''), p);
      }
    }
  }
}

function attachHydratedImage(p: CachedProductRecord): Product {
  if (!p.imageUrl && p.hasOmittedImage) {
    const hydrated = hydratedImageCache.get(p.id);
    if (hydrated) {
      return { ...p, imageUrl: hydrated };
    }
  }
  return p;
}

/**
 * Loads all cached products from IndexedDB into a pre-normalized in-memory index (~20ms).
 */
export async function initLocalProductCache(): Promise<void> {
  if (isCacheLoaded) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const database = await openCacheDb();
    if (!database) {
      isCacheLoaded = true;
      return;
    }

    try {
      const [products, meta] = await Promise.all([
        new Promise<CachedProductRecord[]>((resolve) => {
          const tx = database.transaction(STORE_PRODUCTS, 'readonly');
          const req = tx.objectStore(STORE_PRODUCTS).getAll();
          req.onsuccess = () => resolve((req.result as CachedProductRecord[]) || []);
          req.onerror = () => resolve([]);
        }),
        new Promise<SyncMetaRecord | null>((resolve) => {
          const tx = database.transaction(STORE_META, 'readonly');
          const req = tx.objectStore(STORE_META).get('syncState');
          req.onsuccess = () => resolve((req.result as SyncMetaRecord) || null);
          req.onerror = () => resolve(null);
        }),
      ]);

      if (products.length > 0) {
        rebuildFastMaps(products);
        isSyncComplete = Boolean(meta?.complete);
        lastSyncedAt = meta?.lastSyncedAt || 0;
      }
    } catch {
      // ignore IndexedDB read errors
    } finally {
      isCacheLoaded = true;
    }
  })();

  return initPromise;
}

async function writeProductsBatchToDb(batch: CachedProductRecord[]): Promise<void> {
  const database = await openCacheDb();
  if (!database || batch.length === 0) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction(STORE_PRODUCTS, 'readwrite');
      const store = tx.objectStore(STORE_PRODUCTS);
      for (const item of batch) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function replaceAllProductsInDb(
  allProducts: CachedProductRecord[],
  meta: SyncMetaRecord
): Promise<void> {
  const database = await openCacheDb();
  if (!database) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = database.transaction([STORE_PRODUCTS, STORE_META], 'readwrite');
      const prodStore = tx.objectStore(STORE_PRODUCTS);
      const metaStore = tx.objectStore(STORE_META);
      prodStore.clear();
      for (const item of allProducts) {
        prodStore.put(item);
      }
      metaStore.put(meta);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Non-blocking, paginated read-only background sync of all ~6,577 products into IndexedDB.
 * Never blocks UI rendering and never uses onSnapshot over the whole collection.
 */
export async function ensureBackgroundProductSync(options?: {
  force?: boolean;
}): Promise<void> {
  await initLocalProductCache();

  if (backgroundSyncPromise) return backgroundSyncPromise;

  const isFresh =
    !options?.force &&
    isSyncComplete &&
    sortedEntries.length > 0 &&
    Date.now() - lastSyncedAt < SYNC_TTL_MS;

  if (isFresh) return;

  backgroundSyncPromise = (async () => {
    try {
      const productsRef = collection(db, COLLECTIONS.PRODUCTS);

      // Quick server count check (1 aggregation read) to skip downloading if count matches and not forced
      if (!options?.force && isSyncComplete && sortedEntries.length > 0) {
        try {
          const countSnap = await getCountFromServer(query(productsRef));
          const remoteCount = countSnap.data().count;
          if (remoteCount === sortedEntries.length) {
            lastSyncedAt = Date.now();
            const database = await openCacheDb();
            if (database) {
              const tx = database.transaction(STORE_META, 'readwrite');
              tx.objectStore(STORE_META).put({
                key: 'syncState',
                complete: true,
                lastSyncedAt,
                totalCount: remoteCount,
              } satisfies SyncMetaRecord);
            }
            return;
          }
        } catch {
          // Proceed to paginated sync or keep existing cache if offline
        }
      }

      const downloaded: CachedProductRecord[] = [];
      let cursor: QueryDocumentSnapshot | null = null;

      while (true) {
        const constraints: QueryConstraint[] = [
          orderBy(documentId()),
          ...(cursor ? [startAfter(cursor)] : []),
          limit(SYNC_BATCH_SIZE),
        ];

        const snap: QuerySnapshot = await getDocs(query(productsRef, ...constraints));
        if (snap.empty) break;

        const batchRecords: CachedProductRecord[] = [];
        for (const docSnap of snap.docs) {
          const raw = docSnap.data() as Product;
          const compact = compactProductForLocalCache(raw);
          downloaded.push(compact);
          batchRecords.push(compact);
        }

        // Incrementally enrich memory index on first visit so search already improves mid-sync
        if (sortedEntries.length === 0 && downloaded.length > 0) {
          for (const rec of batchRecords) {
            const entry = buildIndexedEntry(rec);
            byIdMap.set(rec.id, entry);
            if (rec.barcode) {
              byBarcodeMap.set(rec.barcode.trim(), rec);
              byBarcodeMap.set(rec.barcode.trim().replace(/^#/, ''), rec);
            }
            if (rec.code) {
              byCodeMap.set(rec.code.trim(), rec);
              byCodeMap.set(rec.code.trim().replace(/^#/, ''), rec);
            }
          }
        }

        cursor = snap.docs[snap.docs.length - 1];
        if (snap.docs.length < SYNC_BATCH_SIZE) break;

        // Yield to UI thread between batches
        await new Promise((r) => setTimeout(r, 20));
      }

      if (downloaded.length > 0) {
        rebuildFastMaps(downloaded);
        isSyncComplete = true;
        lastSyncedAt = Date.now();

        await replaceAllProductsInDb(downloaded, {
          key: 'syncState',
          complete: true,
          lastSyncedAt,
          totalCount: downloaded.length,
        });

        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('odelot_product_cache_updated'));
        }
      }
    } catch (err) {
      console.warn('[LocalProductCache] Background sync paused/offline:', err);
    } finally {
      backgroundSyncPromise = null;
    }
  })();

  return backgroundSyncPromise;
}

export function isLocalProductCacheReady(): boolean {
  return isCacheLoaded && isSyncComplete && sortedEntries.length > 0;
}

export function getLocalCachedProductsCount(category: string = 'all'): number {
  if (category === 'all') return sortedEntries.length;
  let count = 0;
  for (const e of sortedEntries) {
    if (e.product.category === category) count++;
  }
  return count;
}

export function getAllCachedProducts(): Product[] {
  return sortedEntries.map((e) => attachHydratedImage(e.product));
}

export function findCachedProductByBarcodeOrCode(rawCode: string): Product | null {
  const clean = rawCode.trim();
  if (!clean) return null;
  const noHash = clean.replace(/^#/, '');
  const found =
    byBarcodeMap.get(clean) ||
    byBarcodeMap.get(noHash) ||
    byCodeMap.get(clean) ||
    byCodeMap.get(noHash) ||
    null;
  return found ? attachHydratedImage(found) : null;
}

/**
 * Returns an instant page of 50 items from the sorted pre-normalized cache.
 */
export function getLocalCachePage(params: {
  pageSize: number;
  offset: number;
  category?: string;
  stockFilter?: 'all' | 'critical';
}): { items: Product[]; totalCount: number; hasMore: boolean } {
  const { pageSize, offset, category = 'all', stockFilter = 'all' } = params;

  if (category === 'all' && stockFilter === 'all') {
    const slice = sortedEntries
      .slice(offset, offset + pageSize)
      .map((e) => attachHydratedImage(e.product));
    return {
      items: slice,
      totalCount: sortedEntries.length,
      hasMore: offset + pageSize < sortedEntries.length,
    };
  }

  const matched: Product[] = [];
  let totalCount = 0;
  for (const entry of sortedEntries) {
    const p = entry.product;
    if (category !== 'all' && p.category !== category) continue;
    if (stockFilter === 'critical' && p.stock > p.minStock) continue;
    if (totalCount >= offset && matched.length < pageSize) {
      matched.push(attachHydratedImage(p));
    }
    totalCount++;
  }

  return {
    items: matched,
    totalCount,
    hasMore: offset + matched.length < totalCount,
  };
}

/**
 * Instant search across ALL ~6,577 cached items using pre-normalized fields (~2-5ms).
 * Matches words in any position of name, internal code, barcode, or description.
 */
export function searchLocalProductCache(params: {
  queryText: string;
  category?: string;
  stockFilter?: 'all' | 'critical';
  offset?: number;
  limit?: number;
}): { items: Product[]; totalMatches: number; hasMore: boolean } {
  const {
    queryText,
    category = 'all',
    stockFilter = 'all',
    offset = 0,
    limit: pageLimit = 50,
  } = params;

  const normQuery = normalizeText(queryText);
  if (!normQuery) {
    return { items: [], totalMatches: 0, hasMore: false };
  }

  const cleanNumericQuery = cleanAlphanumeric(queryText);
  const queryTokens = normQuery.split(/[\s]+/).filter(Boolean);

  const isOutOfStockIntent = OUT_OF_STOCK_WORDS.some((w) => normQuery.includes(w));
  const isLowStockIntent = LOW_STOCK_WORDS.some((w) => normQuery.includes(w));
  const isInStockIntent = IN_STOCK_WORDS.some((w) => normQuery.includes(w));
  const isCheapIntent = CHEAP_WORDS.some((w) => normQuery.includes(w));
  const isExpensiveIntent = EXPENSIVE_WORDS.some((w) => normQuery.includes(w));

  const meaningfulTokens = queryTokens.filter((t) => !STOP_INTENT_TOKENS.has(t));

  // Use sortedEntries when full sync ran, or byIdMap values during initial warmup
  const pool: Iterable<IndexedProductEntry> =
    sortedEntries.length > 0 ? sortedEntries : byIdMap.values();

  const scored: Array<{ product: CachedProductRecord; score: number }> = [];

  for (const entry of pool) {
    const p = entry.product;
    if (category !== 'all' && p.category !== category) continue;
    if (stockFilter === 'critical' && p.stock > p.minStock) continue;

    let score = 0;

    if (isOutOfStockIntent) {
      if (p.stock <= 0) score += 60;
      else if (queryTokens.length <= 2) continue;
    }
    if (isLowStockIntent) {
      if (p.stock > 0 && p.stock <= p.minStock) score += 60;
      else if (queryTokens.length <= 2) continue;
    }
    if (isInStockIntent) {
      if (p.stock > 0) score += 30;
      else if (queryTokens.length <= 2) continue;
    }

    // Barcode / code exact & partial checks
    if (
      entry.normBarcode === normQuery ||
      (cleanNumericQuery && entry.cleanBarcode === cleanNumericQuery)
    ) {
      score += 300;
    } else if (entry.normCode === normQuery || entry.normCode === normQuery.replace(/^#/, '')) {
      score += 240;
    } else if (
      (cleanNumericQuery && entry.cleanBarcode.includes(cleanNumericQuery)) ||
      entry.normCode.includes(normQuery)
    ) {
      score += 120;
    }

    // Substring match anywhere in product name
    if (entry.normName.includes(normQuery)) {
      score += 90;
      if (entry.normName.startsWith(normQuery)) score += 40;
    }

    if (entry.normDesc && entry.normDesc.includes(normQuery)) {
      score += 30;
    }

    // Multi-word AND matching across name/code/barcode/desc (all meaningful tokens must match if >= 1)
    let matchedTokens = 0;
    if (meaningfulTokens.length > 0) {
      for (const token of meaningfulTokens) {
        if (
          entry.normName.includes(token) ||
          entry.normCode.includes(token) ||
          entry.normBarcode.includes(token) ||
          entry.normDesc.includes(token) ||
          entry.normCategory.includes(token)
        ) {
          matchedTokens++;
          score += 25;
        }
      }

      if (matchedTokens === meaningfulTokens.length) {
        score += 50;
      } else if (matchedTokens === 0 && !isOutOfStockIntent && !isLowStockIntent) {
        continue;
      } else if (meaningfulTokens.length > 1 && matchedTokens < meaningfulTokens.length) {
        // Require all words in multi-word queries unless full phrase matched
        if (!entry.normName.includes(normQuery)) {
          continue;
        }
      }
    }

    if (score > 0) {
      scored.push({ product: p, score });
    }
  }

  if (isCheapIntent) {
    scored.sort(
      (a, b) =>
        a.product.sellPrice - b.product.sellPrice ||
        b.score - a.score ||
        a.product.name.localeCompare(b.product.name, 'pt-BR', { sensitivity: 'base' })
    );
  } else if (isExpensiveIntent) {
    scored.sort(
      (a, b) =>
        b.product.sellPrice - a.product.sellPrice ||
        b.score - a.score ||
        a.product.name.localeCompare(b.product.name, 'pt-BR', { sensitivity: 'base' })
    );
  } else {
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.product.name.localeCompare(b.product.name, 'pt-BR', { sensitivity: 'base' })
    );
  }

  const totalMatches = scored.length;
  const pageSlice = scored
    .slice(offset, offset + pageLimit)
    .map((s) => attachHydratedImage(s.product));

  return {
    items: pageSlice,
    totalMatches,
    hasMore: offset + pageSlice.length < totalMatches,
  };
}

/**
 * Targeted single-product upsert in memory + IndexedDB (never re-scans 6,577 items).
 */
export function upsertProductInLocalCache(product: Product): void {
  const compact = compactProductForLocalCache(product);
  const entry = buildIndexedEntry(compact);
  byIdMap.set(product.id, entry);

  if (product.barcode) {
    const cleanBar = product.barcode.trim();
    if (cleanBar) {
      byBarcodeMap.set(cleanBar, compact);
      byBarcodeMap.set(cleanBar.replace(/^#/, ''), compact);
    }
  }
  if (product.code) {
    const cleanCd = product.code.trim();
    if (cleanCd) {
      byCodeMap.set(cleanCd, compact);
      byCodeMap.set(cleanCd.replace(/^#/, ''), compact);
    }
  }

  const idx = sortedEntries.findIndex((e) => e.product.id === product.id);
  if (idx >= 0) {
    sortedEntries[idx] = entry;
  } else {
    sortedEntries.unshift(entry);
  }
  sortedEntries.sort((a, b) =>
    a.product.name.localeCompare(b.product.name, 'pt-BR', { sensitivity: 'base' })
  );

  void writeProductsBatchToDb([compact]);
}

export function removeProductFromLocalCache(productId: string): void {
  byIdMap.delete(productId);
  sortedEntries = sortedEntries.filter((e) => e.product.id !== productId);
  hydratedImageCache.delete(productId);

  void openCacheDb().then((database) => {
    if (!database) return;
    try {
      const tx = database.transaction(STORE_PRODUCTS, 'readwrite');
      tx.objectStore(STORE_PRODUCTS).delete(productId);
    } catch {
      // ignore
    }
  });
}

export function updateStocksInLocalCache(
  updates: Array<{ id: string; stock: number; updatedAt: string }>
): void {
  if (updates.length === 0) return;
  const changedRecords: CachedProductRecord[] = [];

  for (const upd of updates) {
    const existing = byIdMap.get(upd.id);
    if (existing) {
      const updatedProd: CachedProductRecord = {
        ...existing.product,
        stock: upd.stock,
        updatedAt: upd.updatedAt,
      };
      existing.product = updatedProd;
      changedRecords.push(updatedProd);
    }
  }

  if (changedRecords.length > 0) {
    void writeProductsBatchToDb(changedRecords);
  }
}

export function updateBarcodeInLocalCache(
  productId: string,
  barcode: string,
  updatedAt: string
): void {
  const existing = byIdMap.get(productId);
  if (!existing) return;

  const oldBarcode = existing.product.barcode?.trim();
  if (oldBarcode) {
    const oldClean = oldBarcode.replace(/^#/, '');
    if (byBarcodeMap.get(oldBarcode)?.id === productId) {
      byBarcodeMap.delete(oldBarcode);
    }
    if (oldClean && byBarcodeMap.get(oldClean)?.id === productId) {
      byBarcodeMap.delete(oldClean);
    }
  }

  const updatedProd: CachedProductRecord = {
    ...existing.product,
    barcode,
    updatedAt,
  };
  existing.product = updatedProd;
  existing.normBarcode = normalizeText(barcode);
  existing.cleanBarcode = cleanAlphanumeric(barcode);

  const newTrimmed = barcode.trim();
  if (newTrimmed) {
    byBarcodeMap.set(newTrimmed, updatedProd);
    const newClean = newTrimmed.replace(/^#/, '');
    if (newClean) {
      byBarcodeMap.set(newClean, updatedProd);
    }
  }

  void writeProductsBatchToDb([updatedProd]);
}

/**
 * Hydrates legacy Base64 images ONLY for the currently visible page of <= 50 items
 * when they were compacted out of the bulk IndexedDB index.
 */
export async function hydrateVisibleProductImages(
  items: Product[],
  onHydrated: (imageMap: Map<string, string>) => void
): Promise<void> {
  const missingIds: string[] = [];
  const immediateMap = new Map<string, string>();

  for (const item of items) {
    const rec = item as CachedProductRecord;
    if (!rec.imageUrl && rec.hasOmittedImage) {
      const mem = hydratedImageCache.get(rec.id);
      if (mem) {
        immediateMap.set(rec.id, mem);
      } else {
        missingIds.push(rec.id);
      }
    }
  }

  if (immediateMap.size > 0) {
    onHydrated(immediateMap);
  }

  if (missingIds.length === 0) return;

  try {
    const productsRef = collection(db, COLLECTIONS.PRODUCTS);
    const fetchedMap = new Map<string, string>();

    for (let i = 0; i < missingIds.length; i += 30) {
      const chunk = missingIds.slice(i, i + 30);
      const snap = await getDocs(query(productsRef, where(documentId(), 'in', chunk)));
      snap.forEach((docSnap) => {
        const data = docSnap.data() as Product;
        if (data.imageUrl) {
          hydratedImageCache.set(docSnap.id, data.imageUrl);
          if (hydratedImageCache.size > MAX_HYDRATED_IMAGES) {
            const firstKey = hydratedImageCache.keys().next().value;
            if (firstKey !== undefined) hydratedImageCache.delete(firstKey);
          }
          fetchedMap.set(docSnap.id, data.imageUrl);
        }
      });
    }

    if (fetchedMap.size > 0) {
      onHydrated(fetchedMap);
    }
  } catch {
    // ignore offline hydration errors
  }
}
