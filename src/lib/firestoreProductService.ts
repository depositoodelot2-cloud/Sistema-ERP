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
import { db } from './firebase';
import { COLLECTIONS } from './firestoreSync';
import { filterAndRankProducts, normalizeText } from '../utils/semanticSearch';
import { getStoredProducts } from '../utils/storage';

export interface ProductPageResult {
  items: Product[];
  lastDoc: QueryDocumentSnapshot | null;
  hasMore: boolean;
}

const searchResultCache = new Map<string, Product[]>();
const MAX_CACHE_ENTRIES = 60;

export function clearProductSearchCache(): void {
  searchResultCache.clear();
}

function setCachedSearch(key: string, results: Product[]): void {
  if (searchResultCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = searchResultCache.keys().next().value;
    if (firstKey !== undefined) searchResultCache.delete(firstKey);
  }
  searchResultCache.set(key, results);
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
  local = [...local].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }));
  const slice = local.slice(offset, offset + pageSize);
  return {
    items: slice,
    lastDoc: null,
    hasMore: offset + pageSize < local.length,
  };
}

/**
 * Fetches a bounded page of products from Firestore using limit() and startAfter().
 * Never loads all 6,577 documents on open.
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

  const productsRef = collection(db, COLLECTIONS.PRODUCTS);

  try {
    // Special bounded scan when filtering critical stock (stock <= minStock)
    // Orders by stock ASC so depleted/low-stock items appear in the earliest chunks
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
          // Fallback if composite index on category+stock isn't created yet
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

    // Standard paginated query with orderBy('name'), orderBy(documentId()), limit(pageSize + 1)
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
      // Graceful fallback if composite index (category + name) isn't created yet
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
 * Counts products on the server via aggregation without downloading documents.
 */
export async function fetchProductsCount(category: string = 'all'): Promise<number | null> {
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
 * Direct exact lookup by barcode or internal code (limit 5) for USB/Bluetooth/Camera scanners.
 */
export async function findProductByBarcodeOrCode(rawCode: string): Promise<Product | null> {
  const clean = rawCode.trim();
  if (!clean) return null;
  const codeNoHash = clean.replace(/^#/, '');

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

    // Also try barcode without leading hash if user scanned with #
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

  // Fallback to local cache if present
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
 * Optimized hybrid search across Firestore with limit(), query caching,
 * cancellation support, barcode/code priority, prefix search, and token search.
 */
export async function searchProductsOptimized(params: {
  queryText: string;
  category?: string;
  stockFilter?: 'all' | 'critical';
  maxResults?: number;
  isCancelled?: () => boolean;
}): Promise<Product[]> {
  const {
    queryText,
    category = 'all',
    stockFilter = 'all',
    maxResults = 50,
    isCancelled,
  } = params;

  const trimmed = queryText.trim();
  const normQuery = normalizeText(trimmed);
  if (!normQuery) return [];

  const cacheKey = `${category}::${stockFilter}::${normQuery}`;
  const cached = searchResultCache.get(cacheKey);
  if (cached) {
    return cached.slice(0, maxResults);
  }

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

    // 1. Exact & prefix lookup for barcode and internal code (highest priority)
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

    // 2. Indexed token lookup (array-contains) for products with searchTokens
    const firstToken = normQuery.split(/\s+/).filter(Boolean)[0];
    if (firstToken && firstToken.length >= 2) {
      queryPromises.push(
        getDocs(
          query(productsRef, where('searchTokens', 'array-contains', firstToken), limit(50))
        ).then((s) => collectDocs(s.docs))
      );
    }

    // 3. Normalized nameLower prefix lookup + legacy name casing prefix lookups (compatible with existing 6,577 docs)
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
    return [];
  }

  // Merge any locally cached matches (0 Firestore reads) so substring/semantic matches work smoothly
  const localProducts = getStoredProducts();
  if (localProducts.length > 0) {
    const localMatches = filterAndRankProducts(
      localProducts,
      trimmed,
      category !== 'all' ? category : undefined
    ).slice(0, maxResults);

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

  const finalResults = (
    stockFilter === 'critical' ? ranked.filter((p) => p.stock <= p.minStock) : ranked
  ).slice(0, maxResults);

  setCachedSearch(cacheKey, finalResults);
  return finalResults;
}
