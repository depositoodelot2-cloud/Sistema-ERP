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
  startAfter,
  where,
} from 'firebase/firestore';
import { Product } from '../types';
import { filterAndRankProducts, normalizeText } from '../utils/semanticSearch';
import { getStoredProducts } from '../utils/storage';
import { db } from './firebase';
import { COLLECTIONS } from './firestoreSync';
import {
  ensureBackgroundProductSync,
  findCachedProductByBarcodeOrCode,
  getLocalCachedProductsCount,
  getLocalCachePage,
  initLocalProductCache,
  isLocalProductCacheReady,
  searchLocalProductCache,
} from './localProductCache';

export interface ProductPageResult {
  items: Product[];
  lastDoc: QueryDocumentSnapshot | null;
  hasMore: boolean;
  totalCount?: number;
}

export interface ProductSearchResult {
  items: Product[];
  totalMatches: number;
  hasMore: boolean;
}

const searchResultCache = new Map<string, ProductSearchResult>();
const MAX_CACHE_ENTRIES = 60;

export function clearProductSearchCache(): void {
  searchResultCache.clear();
}

function setCachedSearch(key: string, result: ProductSearchResult): void {
  if (searchResultCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = searchResultCache.keys().next().value;
    if (firstKey !== undefined) searchResultCache.delete(firstKey);
  }
  searchResultCache.set(key, result);
}

function toTitleCaseWords(text: string): string {
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function buildNamePrefixVariants(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const variants = new Set<string>([
    trimmed,
    trimmed.toUpperCase(),
    trimmed.toLowerCase(),
    toTitleCaseWords(trimmed),
    trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase(),
  ]);
  return Array.from(variants);
}

function getLocalFallbackPage(
  pageSize: number,
  category: string,
  stockFilter: 'all' | 'critical',
  offset: number
): ProductPageResult {
  let local = getStoredProducts();
  if (category && category !== 'all') {
    local = local.filter((p) => p.category === category);
  }
  if (stockFilter === 'critical') {
    local = local.filter((p) => p.stock <= p.minStock);
  }
  local = [...local].sort((a, b) =>
    a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' })
  );
  const slice = local.slice(offset, offset + pageSize);
  return {
    items: slice,
    lastDoc: null,
    hasMore: offset + pageSize < local.length,
    totalCount: local.length,
  };
}

/**
 * Fetches a bounded page of 50 products.
 * Uses the IndexedDB + pre-normalized in-memory cache when synced (0ms),
 * or Firestore limit(50) + startAfter() while background sync warms up.
 */
export async function fetchProductsPage(params: {
  pageSize?: number;
  category?: string;
  stockFilter?: 'all' | 'critical';
  afterDoc?: QueryDocumentSnapshot | null;
  localOffset?: number;
}): Promise<ProductPageResult> {
  const {
    pageSize = 50,
    category = 'all',
    stockFilter = 'all',
    afterDoc = null,
    localOffset = 0,
  } = params;

  await initLocalProductCache();

  // If continuing a Firestore cursor scroll (afterDoc != null), keep using startAfter(afterDoc)
  // so page order remains 100% deterministic with no skips or duplicates.
  if (!afterDoc && isLocalProductCacheReady()) {
    const cachedPage = getLocalCachePage({
      pageSize,
      offset: localOffset,
      category,
      stockFilter,
    });
    return {
      items: cachedPage.items,
      lastDoc: null,
      hasMore: cachedPage.hasMore,
      totalCount: cachedPage.totalCount,
    };
  }

  // Trigger non-blocking background cache sync if not started yet
  void ensureBackgroundProductSync();

  const productsRef = collection(db, COLLECTIONS.PRODUCTS);

  try {
    if (stockFilter === 'critical') {
      const collected: Product[] = [];
      let cursor: QueryDocumentSnapshot | null = afterDoc;
      let lastScannedDoc: QueryDocumentSnapshot | null = afterDoc;
      let reachedEnd = false;
      let hasMoreCritical = false;
      const CHUNK_LIMIT = 150;
      const MAX_CHUNKS = 5;

      for (let round = 0; round < MAX_CHUNKS && !hasMoreCritical; round++) {
        const constraints: QueryConstraint[] = [];
        if (category !== 'all') {
          constraints.push(where('category', '==', category));
        }
        constraints.push(orderBy('stock', 'asc'), orderBy(documentId()));
        if (cursor) {
          constraints.push(startAfter(cursor));
        }
        constraints.push(limit(CHUNK_LIMIT));

        let snap;
        try {
          snap = await getDocs(query(productsRef, ...constraints));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('index') && category !== 'all') {
            const fallbackConstraints: QueryConstraint[] = [
              where('category', '==', category),
              ...(cursor ? [startAfter(cursor)] : []),
              limit(CHUNK_LIMIT),
            ];
            snap = await getDocs(query(productsRef, ...fallbackConstraints));
          } else {
            throw err;
          }
        }

        if (snap.empty) {
          reachedEnd = true;
          break;
        }

        for (const docSnap of snap.docs) {
          const prod = docSnap.data() as Product;
          if (prod.stock <= prod.minStock) {
            if (collected.length >= pageSize) {
              hasMoreCritical = true;
              break;
            }
            collected.push(prod);
            lastScannedDoc = docSnap;
          } else {
            lastScannedDoc = docSnap;
          }
        }

        cursor = snap.docs[snap.docs.length - 1];
        if (!hasMoreCritical && snap.docs.length < CHUNK_LIMIT) {
          reachedEnd = true;
          break;
        }
      }

      if (collected.length === 0 && !afterDoc) {
        const localFallback = getLocalFallbackPage(pageSize, category, stockFilter, localOffset);
        if (localFallback.items.length > 0) return localFallback;
      }

      const hasMore = hasMoreCritical || (!reachedEnd && collected.length === pageSize);
      return {
        items: collected,
        lastDoc: lastScannedDoc,
        hasMore,
      };
    }

    const buildQuery = (withOrder: boolean) => {
      const constraints: QueryConstraint[] = [];
      if (category !== 'all') {
        constraints.push(where('category', '==', category));
      }
      if (withOrder) {
        constraints.push(orderBy('name', 'asc'), orderBy(documentId()));
      }
      if (afterDoc) {
        constraints.push(startAfter(afterDoc));
      }
      constraints.push(limit(pageSize + 1));
      return query(productsRef, ...constraints);
    };

    let snap;
    try {
      snap = await getDocs(buildQuery(true));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('index') && category !== 'all') {
        snap = await getDocs(buildQuery(false));
      } else {
        throw err;
      }
    }

    if (snap.empty && !afterDoc) {
      const localFallback = getLocalFallbackPage(pageSize, category, stockFilter, localOffset);
      if (localFallback.items.length > 0) return localFallback;
    }

    const docs = snap.docs;
    const hasMore = docs.length > pageSize;
    const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;
    const items = pageDocs.map((d) => d.data() as Product);

    return {
      items,
      lastDoc: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
      hasMore,
    };
  } catch (err) {
    console.warn('[FirestoreProducts] Offline/fallback pagination:', err);
    return getLocalFallbackPage(pageSize, category, stockFilter, localOffset);
  }
}

/**
 * Counts products via local synced cache (0 reads) or server aggregation.
 */
export async function fetchProductsCount(category: string = 'all'): Promise<number | null> {
  await initLocalProductCache();
  if (isLocalProductCacheReady()) {
    return getLocalCachedProductsCount(category);
  }

  try {
    const productsRef = collection(db, COLLECTIONS.PRODUCTS);
    const q =
      category !== 'all'
        ? query(productsRef, where('category', '==', category))
        : query(productsRef);
    const snap = await getCountFromServer(q);
    return snap.data().count;
  } catch {
    const local = getStoredProducts();
    if (local.length === 0) return null;
    return category !== 'all'
      ? local.filter((p) => p.category === category).length
      : local.length;
  }
}

/**
 * Instant O(1) barcode/internal-code lookup in local cache, with exact Firestore fallback.
 */
export async function findProductByBarcodeOrCode(rawCode: string): Promise<Product | null> {
  const clean = rawCode.trim();
  if (!clean) return null;
  const codeNoHash = clean.replace(/^#/, '');

  await initLocalProductCache();
  const cachedHit = findCachedProductByBarcodeOrCode(clean);
  if (cachedHit) {
    return cachedHit;
  }

  try {
    const productsRef = collection(db, COLLECTIONS.PRODUCTS);
    const [byBarcode, byCode] = await Promise.all([
      getDocs(query(productsRef, where('barcode', '==', clean), limit(5))),
      getDocs(query(productsRef, where('code', '==', codeNoHash), limit(5))),
    ]);

    if (!byBarcode.empty) {
      return byBarcode.docs[0].data() as Product;
    }
    if (!byCode.empty) {
      return byCode.docs[0].data() as Product;
    }

    if (codeNoHash !== clean) {
      const byBarcodeNoHash = await getDocs(
        query(productsRef, where('barcode', '==', codeNoHash), limit(5))
      );
      if (!byBarcodeNoHash.empty) {
        return byBarcodeNoHash.docs[0].data() as Product;
      }
    }
  } catch (err) {
    console.warn('[FirestoreProducts] Barcode lookup fallback to local cache:', err);
  }

  const local = getStoredProducts();
  return (
    local.find(
      (p) =>
        p.barcode === clean ||
        p.barcode === codeNoHash ||
        p.code === clean ||
        p.code === codeNoHash
    ) || null
  );
}

/**
 * Searches across ALL ~6,577 items with 50-per-page pagination, LRU cache, and stale-request cancellation.
 * Uses the pre-normalized IndexedDB/in-memory index (~2-5ms) when synced,
 * or indexed Firestore queries + background sync warmup on initial cold start.
 */
export async function searchProductsPaginated(params: {
  queryText: string;
  category?: string;
  stockFilter?: 'all' | 'critical';
  offset?: number;
  pageSize?: number;
  isCancelled?: () => boolean;
}): Promise<ProductSearchResult> {
  const {
    queryText,
    category = 'all',
    stockFilter = 'all',
    offset = 0,
    pageSize = 50,
    isCancelled,
  } = params;

  const trimmed = queryText.trim();
  const normQuery = normalizeText(trimmed);
  if (!normQuery) {
    return { items: [], totalMatches: 0, hasMore: false };
  }

  await initLocalProductCache();
  if (isCancelled?.()) {
    return { items: [], totalMatches: 0, hasMore: false };
  }

  const cacheKey = `${category}::${stockFilter}::${offset}::${pageSize}::${normQuery}`;
  const cached = searchResultCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  // Fast path: full 6,577-item pre-normalized local index is ready (~2-5ms across all products)
  if (isLocalProductCacheReady()) {
    const localRes = searchLocalProductCache({
      queryText: trimmed,
      category,
      stockFilter,
      offset,
      limit: pageSize,
    });
    setCachedSearch(cacheKey, localRes);
    return localRes;
  }

  // Cold-start path: wait briefly for background sync or run Firestore indexed queries + partial cache
  void ensureBackgroundProductSync();

  const cleanCode = trimmed.replace(/^#/, '');
  const isNumericOrCodeLike = /^[#0-9a-zA-Z_-]+$/.test(trimmed) && /\d/.test(trimmed);
  const productsRef = collection(db, COLLECTIONS.PRODUCTS);
  const candidateMap = new Map<string, Product>();

  const collectDocs = (docs: QueryDocumentSnapshot[]) => {
    for (const d of docs) {
      const p = d.data() as Product;
      if (category !== 'all' && p.category !== category) continue;
      if (stockFilter === 'critical' && p.stock > p.minStock) continue;
      candidateMap.set(p.id, p);
    }
  };

  try {
    const queryPromises: Array<Promise<void>> = [];

    if (isNumericOrCodeLike || trimmed.startsWith('#')) {
      queryPromises.push(
        getDocs(query(productsRef, where('barcode', '==', trimmed), limit(10))).then((s) =>
          collectDocs(s.docs)
        ),
        getDocs(query(productsRef, where('code', '==', cleanCode), limit(10))).then((s) =>
          collectDocs(s.docs)
        ),
        getDocs(
          query(
            productsRef,
            where('barcode', '>=', cleanCode),
            where('barcode', '<=', `${cleanCode}\uf8ff`),
            limit(15)
          )
        ).then((s) => collectDocs(s.docs)),
        getDocs(
          query(
            productsRef,
            where('code', '>=', cleanCode),
            where('code', '<=', `${cleanCode}\uf8ff`),
            limit(15)
          )
        ).then((s) => collectDocs(s.docs))
      );
    }

    const firstToken = normQuery.split(/\s+/).filter(Boolean)[0];
    if (firstToken && firstToken.length >= 2) {
      queryPromises.push(
        getDocs(
          query(productsRef, where('searchTokens', 'array-contains', firstToken), limit(50))
        ).then((s) => collectDocs(s.docs))
      );
    }

    queryPromises.push(
      getDocs(
        query(
          productsRef,
          where('nameLower', '>=', normQuery),
          where('nameLower', '<=', `${normQuery}\uf8ff`),
          limit(30)
        )
      ).then((s) => collectDocs(s.docs))
    );

    const nameVariants = buildNamePrefixVariants(trimmed).slice(0, 4);
    for (const variant of nameVariants) {
      queryPromises.push(
        getDocs(
          query(
            productsRef,
            where('name', '>=', variant),
            where('name', '<=', `${variant}\uf8ff`),
            limit(25)
          )
        ).then((s) => collectDocs(s.docs))
      );
    }

    await Promise.allSettled(queryPromises);
  } catch (err) {
    console.warn('[FirestoreProducts] Search fallback to local cache:', err);
  }

  if (isCancelled?.()) {
    return { items: [], totalMatches: 0, hasMore: false };
  }

  // If cache was still warming up on a cold browser and fast prefix queries returned fewer
  // than one page, finish syncing the full catalog and run the full-catalog search so
  // substrings in the middle of product names are never missed.
  if (!isLocalProductCacheReady() && candidateMap.size < pageSize) {
    await ensureBackgroundProductSync();
    if (isCancelled?.()) {
      return { items: [], totalMatches: 0, hasMore: false };
    }
    if (isLocalProductCacheReady()) {
      const fullRes = searchLocalProductCache({
        queryText: trimmed,
        category,
        stockFilter,
        offset,
        limit: pageSize,
      });
      setCachedSearch(cacheKey, fullRes);
      return fullRes;
    }
  }

  // Merge any partially synced local cache hits
  const partialLocal = searchLocalProductCache({
    queryText: trimmed,
    category,
    stockFilter,
    offset: 0,
    limit: 200,
  });
  for (const p of partialLocal.items) {
    if (!candidateMap.has(p.id)) {
      candidateMap.set(p.id, p);
    }
  }

  const localProducts = getStoredProducts();
  if (localProducts.length > 0 && candidateMap.size < pageSize) {
    const localMatches = filterAndRankProducts(
      localProducts,
      trimmed,
      category !== 'all' ? category : undefined
    ).slice(0, 200);

    for (const p of localMatches) {
      if (stockFilter === 'critical' && p.stock > p.minStock) continue;
      if (!candidateMap.has(p.id)) {
        candidateMap.set(p.id, p);
      }
    }
  }

  const mergedCandidates = Array.from(candidateMap.values());
  const ranked = filterAndRankProducts(
    mergedCandidates,
    trimmed,
    category !== 'all' ? category : undefined
  );
  const filtered =
    stockFilter === 'critical' ? ranked.filter((p) => p.stock <= p.minStock) : ranked;

  const pageItems = filtered.slice(offset, offset + pageSize);
  const result: ProductSearchResult = {
    items: pageItems,
    totalMatches: filtered.length,
    hasMore: offset + pageItems.length < filtered.length,
  };

  if (isLocalProductCacheReady()) {
    setCachedSearch(cacheKey, result);
  }
  return result;
}

/**
 * Backward-compatible helper returning up to maxResults items.
 */
export async function searchProductsOptimized(params: {
  queryText: string;
  category?: string;
  stockFilter?: 'all' | 'critical';
  maxResults?: number;
  isCancelled?: () => boolean;
}): Promise<Product[]> {
  const res = await searchProductsPaginated({
    queryText: params.queryText,
    category: params.category,
    stockFilter: params.stockFilter,
    offset: 0,
    pageSize: params.maxResults ?? 50,
    isCancelled: params.isCancelled,
  });
  return res.items;
}
