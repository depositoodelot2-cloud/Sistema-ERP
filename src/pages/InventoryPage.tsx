import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownUp,
  Barcode,
  ChevronDown,
  Edit2,
  FileSpreadsheet,
  Layers,
  Loader2,
  Package,
  Plus,
  Search,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  collection,
  documentId,
  getDocs,
  limit,
  orderBy,
  query,
  QueryDocumentSnapshot,
  QuerySnapshot,
  startAfter,
} from 'firebase/firestore';
import { BarcodeScannerModal } from '../components/BarcodeScannerModal';
import { ConfirmModal } from '../components/ConfirmModal';
import { OptimizedProductImage } from '../components/OptimizedProductImage';
import { ProductBarcodeModal } from '../components/ProductBarcodeModal';
import { ProductFormModal } from '../components/ProductFormModal';
import { ProductImageZoomModal } from '../components/ProductImageZoomModal';
import { StockMovementModal } from '../components/StockMovementModal';
import { db } from '../lib/firebase';
import { COLLECTIONS } from '../lib/firestoreSync';
import {
  clearProductSearchCache,
  fetchProductsCount,
  fetchProductsPage,
  searchProductsPaginated,
} from '../lib/firestoreProductService';
import {
  CachedProductRecord,
  getAllCachedProducts,
  getLocalCachedProductsCount,
  hydrateVisibleProductImages,
  isLocalProductCacheReady,
} from '../lib/localProductCache';
import { getProductImageSpec } from '../lib/storageImageService';
import { Category, Product, StockMovementType } from '../types';
import { formatCurrency, formatProductCode } from '../utils/formatters';
import {
  deleteSingleProductLocalAndCloud,
  getStoredCategories,
  getStoredProducts,
  saveSingleProductLocalAndCloud,
} from '../utils/storage';

const INVENTORY_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;

interface InventoryPageProps {
  initialFilter?: 'all' | 'critical';
  onFilterChange?: (filter: 'all' | 'critical') => void;
}

export const InventoryPage: React.FC<InventoryPageProps> = ({
  initialFilter = 'all',
  onFilterChange,
}) => {
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>(getStoredCategories);
  const [search, setSearch] = useState('');
  const [stockFilter, setStockFilter] = useState<'all' | 'critical'>(initialFilter);

  // Infinite scroll & Loading state (50 items at a time with limit() & startAfter())
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [searchTotalCount, setSearchTotalCount] = useState<number | null>(null);
  const [isExporting, setIsExporting] = useState<boolean>(false);

  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [showCategoryDropdown, setShowCategoryDropdown] = useState<boolean>(false);

  const requestIdRef = useRef<number>(0);
  const lastExecutedSearchRef = useRef<string>('');
  const lastDocRef = useRef<QueryDocumentSnapshot | null>(null);
  const isLoadingMoreRef = useRef<boolean>(false);
  const productsLengthRef = useRef<number>(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    productsLengthRef.current = products.length;
  }, [products]);

  // Sync if initialFilter changes externally (e.g. clicked "Repor estoque" in Dashboard)
  useEffect(() => {
    setStockFilter(initialFilter);
  }, [initialFilter]);

  const handleSetStockFilter = (filter: 'all' | 'critical') => {
    setStockFilter(filter);
    onFilterChange?.(filter);
  };

  // Modals
  const [showProductModal, setShowProductModal] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [productToDelete, setProductToDelete] = useState<Product | null>(null);
  const [showBarcodeScanner, setShowBarcodeScanner] = useState(false);
  const [zoomedProduct, setZoomedProduct] = useState<Product | null>(null);
  const [barcodeProduct, setBarcodeProduct] = useState<Product | null>(null);
  const [movementProduct, setMovementProduct] = useState<Product | null>(null);
  const [movementInitialType, setMovementInitialType] = useState<StockMovementType>('in');

  const hydratePageImages = useCallback((itemsToHydrate: Product[]) => {
    void hydrateVisibleProductImages(itemsToHydrate, (imageMap) => {
      setProducts((prev) =>
        prev.map((p) => {
          const img = imageMap.get(p.id);
          return img ? { ...p, imageUrl: img } : p;
        })
      );
    });
  }, []);

  // Load initial batch of 50 products when category or stockFilter changes (when search is empty)
  const loadInitialPage = useCallback(
    async (category: string, filter: 'all' | 'critical') => {
      const reqId = ++requestIdRef.current;
      isLoadingMoreRef.current = false;
      setIsLoadingMore(false);
      setIsLoading(true);
      setHasMore(false);
      lastDocRef.current = null;
      setSearchTotalCount(null);

      const pagePromise = fetchProductsPage({
        pageSize: INVENTORY_PAGE_SIZE,
        category,
        stockFilter: filter,
        afterDoc: null,
        localOffset: 0,
      });

      const countPromise = filter === 'all' ? fetchProductsCount(category) : Promise.resolve(null);

      const [pageRes, countRes] = await Promise.all([pagePromise, countPromise]);

      if (reqId !== requestIdRef.current) return;

      productsLengthRef.current = pageRes.items.length;
      setProducts(pageRes.items);
      lastDocRef.current = pageRes.lastDoc;
      setHasMore(pageRes.hasMore);
      if (pageRes.totalCount !== undefined) {
        setTotalCount(pageRes.totalCount);
      } else if (countRes !== null) {
        setTotalCount(countRes);
      }
      setIsLoading(false);
      hydratePageImages(pageRes.items);

      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
    },
    [hydratePageImages]
  );

  // Load initial 50 items whenever category, stockFilter, or empty search resets
  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed) return;

    lastExecutedSearchRef.current = '';
    setSearchTotalCount(null);
    loadInitialPage(selectedCategory, stockFilter);
  }, [selectedCategory, stockFilter, search, loadInitialPage]);

  // Debounced search querying ALL products with 50-item batches & stale-request cancellation
  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) return;

    const searchKey = `${selectedCategory}::${stockFilter}::${trimmed}`;
    if (lastExecutedSearchRef.current === searchKey) {
      return;
    }

    const reqId = ++requestIdRef.current;
    let cancelled = false;
    isLoadingMoreRef.current = false;
    setIsLoadingMore(false);
    setIsLoading(true);
    setHasMore(false);
    lastDocRef.current = null;

    const timer = window.setTimeout(async () => {
      const res = await searchProductsPaginated({
        queryText: trimmed,
        category: selectedCategory,
        stockFilter,
        offset: 0,
        pageSize: INVENTORY_PAGE_SIZE,
        isCancelled: () => cancelled || reqId !== requestIdRef.current,
      });

      if (cancelled || reqId !== requestIdRef.current) return;

      lastExecutedSearchRef.current = searchKey;
      productsLengthRef.current = res.items.length;
      setProducts(res.items);
      setHasMore(res.hasMore);
      setSearchTotalCount(res.totalMatches);
      setIsLoading(false);
      hydratePageImages(res.items);

      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [search, selectedCategory, stockFilter, hydratePageImages]);

  // Load next 50 items automatically for infinite scroll (Firestore startAfter or full-catalog search offset)
  const handleLoadMore = useCallback(async () => {
    if (isLoadingMoreRef.current || isLoading || !hasMore) return;
    isLoadingMoreRef.current = true;
    setIsLoadingMore(true);

    const reqId = requestIdRef.current;
    const trimmed = search.trim();
    const currentOffset = productsLengthRef.current;

    try {
      if (trimmed) {
        const res = await searchProductsPaginated({
          queryText: trimmed,
          category: selectedCategory,
          stockFilter,
          offset: currentOffset,
          pageSize: INVENTORY_PAGE_SIZE,
          isCancelled: () => reqId !== requestIdRef.current,
        });

        if (reqId !== requestIdRef.current) return;

        setProducts((prev) => {
          const existingIds = new Set(prev.map((p) => p.id));
          const fresh = res.items.filter((p) => !existingIds.has(p.id));
          const next = [...prev, ...fresh];
          productsLengthRef.current = next.length;
          return next;
        });
        setHasMore(res.hasMore);
        setSearchTotalCount(res.totalMatches);
        hydratePageImages(res.items);
        return;
      }

      const pageRes = await fetchProductsPage({
        pageSize: INVENTORY_PAGE_SIZE,
        category: selectedCategory,
        stockFilter,
        afterDoc: lastDocRef.current,
        localOffset: currentOffset,
      });

      if (reqId !== requestIdRef.current) return;

      setProducts((prev) => {
        const existingIds = new Set(prev.map((p) => p.id));
        const fresh = pageRes.items.filter((p) => !existingIds.has(p.id));
        const next = [...prev, ...fresh];
        productsLengthRef.current = next.length;
        return next;
      });
      lastDocRef.current = pageRes.lastDoc;
      setHasMore(pageRes.hasMore);
      hydratePageImages(pageRes.items);
    } finally {
      if (reqId === requestIdRef.current) {
        isLoadingMoreRef.current = false;
        setIsLoadingMore(false);
      }
    }
  }, [isLoading, hasMore, search, selectedCategory, stockFilter, hydratePageImages]);

  // Automatic infinite scroll via IntersectionObserver near end of list
  useEffect(() => {
    if (isLoading || !hasMore || isLoadingMore) return;
    const rootEl = scrollContainerRef.current;
    const sentinelEl = loadMoreSentinelRef.current;
    if (!rootEl || !sentinelEl) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void handleLoadMore();
        }
      },
      {
        root: rootEl,
        rootMargin: '250px',
        threshold: 0.01,
      }
    );

    observer.observe(sentinelEl);
    return () => {
      observer.disconnect();
    };
  }, [isLoading, hasMore, isLoadingMore, products.length, handleLoadMore]);

  // Listen to targeted single-product & category events (never reloads all 6,577 items)
  useEffect(() => {
    const handleCategoriesChange = () => setCategories(getStoredCategories());

    const handleStockUpdated = (e: Event) => {
      const detail = (e as CustomEvent<Array<{ id: string; stock: number; updatedAt: string }>>)
        .detail;
      if (!Array.isArray(detail) || detail.length === 0) return;
      clearProductSearchCache();
      const map = new Map(detail.map((u) => [u.id, u]));
      setProducts((prev) =>
        prev.map((p) => {
          const upd = map.get(p.id);
          return upd ? { ...p, stock: upd.stock, updatedAt: upd.updatedAt } : p;
        })
      );
    };

    const handleProductUpserted = (e: Event) => {
      const prod = (e as CustomEvent<Product>).detail;
      if (!prod) return;
      clearProductSearchCache();
      setProducts((prev) => {
        const exists = prev.some((p) => p.id === prod.id);
        return exists ? prev.map((p) => (p.id === prod.id ? prod : p)) : prev;
      });
    };

    const handleProductDeleted = (e: Event) => {
      const productId = (e as CustomEvent<string>).detail;
      if (!productId) return;
      clearProductSearchCache();
      setProducts((prev) => prev.filter((p) => p.id !== productId));
    };

    const handleBarcodeUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ id: string; barcode: string; updatedAt: string }>).detail;
      if (!detail?.id) return;
      clearProductSearchCache();
      setProducts((prev) =>
        prev.map((p) =>
          p.id === detail.id ? { ...p, barcode: detail.barcode, updatedAt: detail.updatedAt } : p
        )
      );
    };

    const handleCacheUpdated = () => {
      clearProductSearchCache();
      if (isLocalProductCacheReady() && stockFilter === 'all') {
        setTotalCount(getLocalCachedProductsCount(selectedCategory));
      }
      const trimmed = search.trim();
      if (trimmed) {
        const reqId = ++requestIdRef.current;
        isLoadingMoreRef.current = false;
        setIsLoadingMore(false);
        lastExecutedSearchRef.current = '';
        void searchProductsPaginated({
          queryText: trimmed,
          category: selectedCategory,
          stockFilter,
          offset: 0,
          pageSize: INVENTORY_PAGE_SIZE,
          isCancelled: () => reqId !== requestIdRef.current,
        }).then((res) => {
          if (reqId !== requestIdRef.current) return;
          productsLengthRef.current = res.items.length;
          setProducts(res.items);
          setHasMore(res.hasMore);
          setSearchTotalCount(res.totalMatches);
          hydratePageImages(res.items);
        });
      }
    };

    window.addEventListener('odelot_categories_changed', handleCategoriesChange);
    window.addEventListener('odelot_products_stock_updated', handleStockUpdated);
    window.addEventListener('odelot_product_upserted', handleProductUpserted);
    window.addEventListener('odelot_product_deleted', handleProductDeleted);
    window.addEventListener('odelot_product_barcode_updated', handleBarcodeUpdated);
    window.addEventListener('odelot_product_cache_updated', handleCacheUpdated);

    return () => {
      window.removeEventListener('odelot_categories_changed', handleCategoriesChange);
      window.removeEventListener('odelot_products_stock_updated', handleStockUpdated);
      window.removeEventListener('odelot_product_upserted', handleProductUpserted);
      window.removeEventListener('odelot_product_deleted', handleProductDeleted);
      window.removeEventListener('odelot_product_barcode_updated', handleBarcodeUpdated);
      window.removeEventListener('odelot_product_cache_updated', handleCacheUpdated);
    };
  }, [selectedCategory, stockFilter, search, hydratePageImages]);

  const activeCategory = categories.find((c) => c.id === selectedCategory);
  const activeCategoryName = activeCategory ? activeCategory.name : 'Todas as Categorias';

  const handleSaveProduct = (
    productData: Omit<Product, 'id' | 'createdAt' | 'updatedAt'>
  ) => {
    const now = new Date().toISOString();

    if (editingProduct) {
      const updatedProduct: Product = {
        ...editingProduct,
        ...productData,
        updatedAt: now,
      };
      // Update ONLY the modified product in state, local cache & Firestore
      saveSingleProductLocalAndCloud(updatedProduct);
      clearProductSearchCache();
      setProducts((prev) =>
        prev.map((p) => (p.id === updatedProduct.id ? updatedProduct : p))
      );
      setEditingProduct(null);
    } else {
      const newProduct: Product = {
        ...productData,
        id: `prod-${Date.now()}`,
        createdAt: now,
        updatedAt: now,
      };
      // Save ONLY the newly created product
      saveSingleProductLocalAndCloud(newProduct);
      clearProductSearchCache();
      setProducts((prev) => [newProduct, ...prev]);
      setTotalCount((prev) => (prev !== null ? prev + 1 : prev));
    }
    setShowProductModal(false);
  };

  const handleDeleteProduct = () => {
    if (!productToDelete) return;
    const targetId = productToDelete.id;
    // Delete ONLY this product from state, local cache & Firestore
    deleteSingleProductLocalAndCloud(targetId);
    clearProductSearchCache();
    setProducts((prev) => prev.filter((p) => p.id !== targetId));
    setTotalCount((prev) => (prev !== null ? Math.max(0, prev - 1) : prev));
    setProductToDelete(null);
  };

  const getCategoryName = (catId: string) => {
    const cat = categories.find((c) => c.id === catId);
    return cat ? cat.name : 'Geral';
  };

  const handleExportCSV = async () => {
    if (isExporting) return;
    setIsExporting(true);
    try {
      let exportList = isLocalProductCacheReady()
        ? getAllCachedProducts()
        : getStoredProducts();
      if (exportList.length === 0) {
        const fetched: Product[] = [];
        let cursor: QueryDocumentSnapshot | null = null;
        while (true) {
          const snap: QuerySnapshot = await getDocs(
            query(
              collection(db, COLLECTIONS.PRODUCTS),
              orderBy(documentId()),
              ...(cursor ? [startAfter(cursor)] : []),
              limit(500)
            )
          );
          if (snap.empty) break;
          snap.forEach((d: QueryDocumentSnapshot) => fetched.push(d.data() as Product));
          cursor = snap.docs[snap.docs.length - 1];
          if (snap.docs.length < 500) break;
        }
        exportList = fetched;
      }

      const headers = ['Código', 'Nome', 'Categoria', 'Cód. Barras', 'Custo', 'Venda', 'Estoque', 'Mínimo', 'Unidade'];
      const rows = exportList.map((p) => [
        p.code,
        `"${p.name.replace(/"/g, '""')}"`,
        getCategoryName(p.category),
        p.barcode,
        p.costPrice.toFixed(2),
        p.sellPrice.toFixed(2),
        p.stock,
        p.minStock,
        p.unit,
      ]);

      const csvContent =
        'data:text/csv;charset=utf-8,' +
        [headers.join(';'), ...rows.map((e) => e.join(';'))].join('\n');
      const encodedUri = encodeURI(csvContent);
      const link = document.createElement('a');
      link.setAttribute('href', encodedUri);
      link.setAttribute('download', `estoque_deposito_odelot_${new Date().toISOString().split('T')[0]}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setIsExporting(false);
    }
  };

  const isSearching = Boolean(search.trim());
  const activeTotalCount = isSearching ? searchTotalCount : totalCount;

  return (
    <div className="flex-1 min-h-0 flex flex-col h-full overflow-hidden bg-[#f8fafc] dark:bg-[#070e1c] text-slate-900 dark:text-white max-w-xl mx-auto w-full transition-colors">
      
      {/* ========================================================
          FIXED TOP AREA: STAYS FIXED AT THE TOP
         ======================================================== */}
      <div className="shrink-0 px-4 sm:px-5 pt-3 sm:pt-4 pb-3 space-y-3 bg-[#f8fafc] dark:bg-[#070e1c] border-b border-slate-200/80 dark:border-[#131f38] shadow-2xs z-10 transition-colors">
        
        {/* 1. HEADER: Category Dropdown & Action Buttons */}
        <div className="flex items-center justify-between gap-2">
          {/* Category Dropdown Button (Fixed constant width) */}
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => setShowCategoryDropdown(!showCategoryDropdown)}
              className="h-10 w-[176px] sm:w-[190px] px-3 rounded-2xl bg-white dark:bg-[#0e172a] border border-slate-200 dark:border-[#1e2f52] hover:border-slate-300 dark:hover:border-[#2b4170] text-slate-800 dark:text-white flex items-center justify-between gap-1.5 text-xs font-bold transition-all shadow-2xs active:scale-[0.98] cursor-pointer shrink-0"
              title="Filtrar produtos por categoria"
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Layers className="w-4 h-4 text-[#93C5FD] shrink-0" />
                <span className="truncate font-black text-left">
                  {activeCategoryName}
                </span>
              </div>
              <ChevronDown
                className={`w-3.5 h-3.5 text-slate-400 transition-transform duration-200 shrink-0 ${
                  showCategoryDropdown ? 'rotate-180' : ''
                }`}
              />
            </button>

            {/* Dropdown Menu */}
            {showCategoryDropdown && (
              <>
                <div
                  className="fixed inset-0 z-20"
                  onClick={() => setShowCategoryDropdown(false)}
                />
                <div className="absolute top-full left-0 mt-1.5 z-30 w-56 sm:w-64 bg-white dark:bg-[#0e172a] border border-slate-200 dark:border-[#1e2f54] rounded-2xl shadow-2xl p-1.5 space-y-1 animate-in fade-in max-h-64 overflow-y-auto">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCategory('all');
                      setShowCategoryDropdown(false);
                    }}
                    className={`w-full text-left px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-between transition-colors cursor-pointer ${
                      selectedCategory === 'all'
                        ? 'bg-[#93C5FD] text-slate-900 shadow-xs'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#152342]'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Layers className="w-3.5 h-3.5 opacity-70" />
                      <span>Todas as Categorias</span>
                    </div>
                  </button>

                  {categories.map((cat) => {
                    const isSelected = selectedCategory === cat.id;

                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => {
                          setSelectedCategory(cat.id);
                          setShowCategoryDropdown(false);
                        }}
                        className={`w-full text-left px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-between transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-[#93C5FD] text-slate-900 shadow-xs'
                            : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#152342]'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: cat.color }}
                          />
                          <span className="truncate">{cat.name}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          {/* Action Buttons (Spreadsheet, Novo Produto) */}
          <div className="flex items-center gap-2">
            {/* Export to CSV / Spreadsheet Button */}
            <button
              type="button"
              onClick={handleExportCSV}
              disabled={isExporting}
              className="w-10 h-10 rounded-2xl border border-slate-200 dark:border-[#1e2f52] bg-white dark:bg-[#0e172a] text-emerald-600 hover:bg-slate-50 dark:hover:bg-[#131f38] flex items-center justify-center transition-colors shadow-2xs disabled:opacity-60 cursor-pointer"
              title="Exportar planilha de estoque"
            >
              {isExporting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <FileSpreadsheet className="w-5 h-5 stroke-[1.8]" />
              )}
            </button>

            {/* Novo Button */}
            <button
              type="button"
              onClick={() => {
                setEditingProduct(null);
                setShowProductModal(true);
              }}
              className="h-10 px-3.5 rounded-2xl bg-[#93C5FD] hover:bg-[#7cb5fc] text-slate-900 font-bold text-xs flex items-center gap-1.5 shadow-md shadow-blue-400/25 active:scale-95 transition-all shrink-0 whitespace-nowrap cursor-pointer"
              title="Cadastrar novo produto"
            >
              <Plus className="w-4 h-4 stroke-[2.5]" />
              <span>Novo</span>
            </button>
          </div>
        </div>

        {/* 2. SEARCH BAR & BARCODE SCANNER */}
        <div className="relative flex items-center">
          <div className="relative flex-1">
            <Search className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por nome, código ou código de barras..."
              className="w-full pl-10 pr-12 py-2.5 rounded-2xl border border-slate-200 dark:border-[#1a2846] bg-white dark:bg-[#0e172a] text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-[#93C5FD] shadow-2xs transition-colors"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-12 top-3 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowBarcodeScanner(true)}
              className="absolute right-1.5 top-1.5 w-8 h-8 rounded-xl bg-white dark:bg-[#131f38] border border-slate-200 dark:border-[#1e3056] text-orange-500 hover:bg-orange-50 flex items-center justify-center transition-colors shadow-2xs"
              title="Ler código de barras"
            >
              <Barcode className="w-4 h-4 stroke-[2.2]" />
            </button>
          </div>
        </div>

        {/* Active critical stock indicator bar if opened via Dashboard "Repor estoque" */}
        {stockFilter === 'critical' && (
          <div className="flex items-center justify-between px-3 py-1.5 rounded-xl bg-orange-50 dark:bg-orange-950/40 border border-orange-200 dark:border-orange-900/60 text-xs">
            <span className="font-bold text-orange-700 dark:text-orange-300 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5" />
              Exibindo apenas Estoque Crítico
            </span>
            <button
              type="button"
              onClick={() => handleSetStockFilter('all')}
              className="text-[11px] font-bold text-orange-700 dark:text-orange-300 hover:underline cursor-pointer"
            >
              Mostrar todos
            </button>
          </div>
        )}
      </div>

      {/* ========================================================
          SCROLLABLE PRODUCT CARDS LIST (infinite scroll, 50/batch)
         ======================================================== */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-3 space-y-3 pb-24 overscroll-contain"
      >
        {isLoading ? (
          <div className="py-16 text-center text-slate-400 dark:text-slate-500">
            <Loader2 className="w-8 h-8 mx-auto mb-2 animate-spin text-[#93C5FD]" />
            <p className="text-xs font-bold">Carregando...</p>
          </div>
        ) : products.length === 0 ? (
          <div className="py-16 text-center text-slate-400 dark:text-slate-500">
            <Package className="w-12 h-12 mx-auto mb-2 opacity-30" />
            <p className="text-xs font-bold">Nenhum produto encontrado</p>
          </div>
        ) : (
          <>
            {products.map((product) => {
              const profit = Math.max(0, product.sellPrice - product.costPrice);
              const profitPct =
                product.costPrice > 0
                  ? (profit / product.costPrice) * 100
                  : 100;

              return (
                <div
                  key={product.id}
                  className={`p-3 rounded-2xl bg-white dark:bg-[#0e172a] border ${
                    product.stock <= product.minStock
                      ? 'border-orange-300 dark:border-orange-900/60 shadow-xs'
                      : 'border-slate-200/90 dark:border-[#1a2846]'
                  } hover:border-slate-300 dark:hover:border-slate-700 shadow-2xs transition-all space-y-2`}
                >
                  {/* Top Info Row */}
                  <div className="flex items-start gap-2.5">
                    {/* Thumbnail (100x100 Lazy Loaded) with Click to Zoom or placeholder */}
                    {Boolean(
                      (product as CachedProductRecord).hasOmittedImage ||
                        product.thumbnailUrl ||
                        product.thumbnailStoragePath ||
                        product.imageUrl ||
                        product.imageStoragePath
                    ) ? (
                      <button
                        type="button"
                        onClick={() => setZoomedProduct(product)}
                        className="relative w-12 h-12 rounded-xl overflow-hidden shrink-0 border border-slate-200/80 dark:border-[#1e3056] group cursor-zoom-in active:scale-95 hover:border-[#93C5FD] transition-all shadow-2xs"
                        title="Clique para ampliar a imagem do produto"
                      >
                        <OptimizedProductImage
                          {...getProductImageSpec(product, 'thumb')}
                          alt={product.name}
                          className="w-full h-full object-cover transition-transform group-hover:scale-105"
                          fallback={<Package className="w-4 h-4 text-slate-400" />}
                        />
                        <div className="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity text-white">
                          <ZoomIn className="w-4 h-4 stroke-[2.5]" />
                        </div>
                      </button>
                    ) : (
                      <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-[#131f38] border border-slate-200/80 dark:border-[#1e3056] text-slate-400 font-mono text-[11px] font-bold flex items-center justify-center shrink-0">
                        {formatProductCode(product.code)}
                      </div>
                    )}

                    {/* Info details */}
                    <div className="flex-1 min-w-0">
                      {/* Line 1: Name, Code badge, Category badge */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <h3 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white truncate">
                          {product.name}
                        </h3>
                        <span className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-[#152342] text-slate-600 dark:text-slate-300 font-mono text-[10px] font-bold border border-slate-200/80 dark:border-[#1e3056]">
                          {formatProductCode(product.code)}
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md bg-blue-50 dark:bg-blue-950/60 text-[#60a5fa] dark:text-[#93C5FD] text-[10px] font-bold">
                          {getCategoryName(product.category)}
                        </span>
                      </div>

                      {/* Line 2: Venda & Custo */}
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono mt-0.5 flex items-center gap-1 flex-wrap">
                        <span>Venda:</span>
                        <span className="font-bold text-[#60a5fa] dark:text-[#93C5FD]">
                          {formatCurrency(product.sellPrice)}
                        </span>
                        <span>/ {product.unit.toUpperCase()}</span>
                        <span className="mx-1 text-slate-300 dark:text-slate-700">•</span>
                        <span>Custo: {formatCurrency(product.costPrice)}</span>
                      </div>

                      {/* Line 3: Lucro badge, Critical stock alert & EAN */}
                      <div className="mt-1 flex items-center gap-1.5 flex-wrap text-[11px]">
                        <span className="px-1.5 py-0.5 rounded-md bg-[#f0fdf4] dark:bg-emerald-950/40 text-[#16a34a] dark:text-emerald-400 border border-[#bbf7d0] dark:border-emerald-900/50 font-bold text-[10px] inline-flex items-center">
                          Lucro: {formatCurrency(profit)} ({profitPct.toFixed(1)}%)
                        </span>
                        {product.stock <= product.minStock && (
                          <span className="px-1.5 py-0.5 rounded-md bg-orange-50 dark:bg-orange-950/50 text-[#c2410c] dark:text-orange-400 border border-orange-200 dark:border-orange-900/50 font-bold text-[10px] inline-flex items-center gap-1">
                            <AlertTriangle className="w-2.5 h-2.5 stroke-[2.2]" />
                            {product.stock === 0 ? 'Esgotado' : `Estoque Crítico (Mín: ${product.minStock})`}
                          </span>
                        )}
                        <span className="text-slate-300 dark:text-slate-700">•</span>
                        <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                          EAN : {product.barcode || 'Não cadastrado'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Bottom Row: Quick Stock & Edit/Delete Buttons */}
                  <div className="pt-2 border-t border-slate-100 dark:border-[#16233d] flex items-center justify-between gap-2">
                    {/* Stock Display (Only Quantity) */}
                    <div className="flex items-center gap-2">
                      <span className="text-[9px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-wider">
                        ESTOQUE
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMovementProduct(product);
                          setMovementInitialType('in');
                        }}
                        className="px-2.5 h-6 rounded-lg border border-blue-200/80 dark:border-blue-900/60 bg-[#f0f6ff] dark:bg-[#111e3b] text-center text-xs font-bold text-slate-900 dark:text-white font-mono hover:bg-blue-100/70 dark:hover:bg-[#182950] transition-colors cursor-pointer flex items-center justify-center shadow-2xs"
                        title="Clique para movimentar estoque"
                      >
                        {product.stock} {product.unit.toUpperCase()}
                      </button>
                    </div>

                    {/* Actions: Barcode, Stock Movement, Edit & Delete */}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setBarcodeProduct(product)}
                        className="w-7.5 h-7.5 rounded-lg border border-slate-200 dark:border-[#1a2846] bg-white dark:bg-[#0c1527] text-slate-600 dark:text-slate-300 hover:text-[#60a5fa] hover:bg-blue-50 dark:hover:bg-[#152342] flex items-center justify-center transition-colors shadow-2xs cursor-pointer"
                        title={
                          product.barcode
                            ? `Código de barras: ${product.barcode}`
                            : 'Entrar código de barras'
                        }
                      >
                        <Barcode className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setMovementProduct(product);
                          setMovementInitialType('in');
                        }}
                        className="w-7.5 h-7.5 rounded-lg border border-slate-200 dark:border-[#1a2846] bg-white dark:bg-[#0c1527] text-slate-600 dark:text-slate-300 hover:text-[#60a5fa] hover:bg-blue-50 dark:hover:bg-[#152342] flex items-center justify-center transition-colors shadow-2xs cursor-pointer"
                        title="Movimentação de estoque"
                      >
                        <ArrowDownUp className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setEditingProduct(product);
                          setShowProductModal(true);
                        }}
                        className="w-7.5 h-7.5 rounded-lg border border-slate-200 dark:border-[#1a2846] bg-white dark:bg-[#0c1527] text-slate-600 dark:text-slate-300 hover:text-[#60a5fa] hover:bg-blue-50 dark:hover:bg-[#152342] flex items-center justify-center transition-colors shadow-2xs cursor-pointer"
                        title="Editar produto"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setProductToDelete(product)}
                        className="w-7.5 h-7.5 rounded-lg border border-slate-200 dark:border-[#1a2846] bg-white dark:bg-[#0c1527] text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 flex items-center justify-center transition-colors shadow-2xs"
                        title="Excluir produto"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Infinite Scroll Sentinel & Loading Indicator */}
            {!isLoading && isLoadingMore && (
              <div className="py-3 flex items-center justify-center gap-2 text-xs font-bold text-[#60a5fa] dark:text-[#93C5FD]">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Carregando...</span>
              </div>
            )}
            {!isLoading && hasMore && (
              <div ref={loadMoreSentinelRef} className="h-4 w-full shrink-0" aria-hidden="true" />
            )}
            {!isLoading && !hasMore && activeTotalCount !== null && products.length > 0 && (
              <div className="py-2 text-center text-[11px] font-medium text-slate-400 dark:text-slate-500">
                {products.length} de {activeTotalCount} itens exibidos
              </div>
            )}
          </>
        )}
      </div>

      {/* Product Form Modal */}
      <ProductFormModal
        isOpen={showProductModal}
        onClose={() => {
          setShowProductModal(false);
          setEditingProduct(null);
        }}
        onSave={handleSaveProduct}
        categories={categories}
        initialProduct={editingProduct}
      />

      {/* Delete Confirmation Modal */}
      <ConfirmModal
        isOpen={!!productToDelete}
        onClose={() => setProductToDelete(null)}
        onConfirm={handleDeleteProduct}
        title="Excluir Produto"
        message={`Tem certeza que deseja excluir o produto "${productToDelete?.name}"? Esta ação não pode ser desfeita.`}
        confirmText="Excluir"
        isDestructive
      />

      {/* Barcode Scanner Modal */}
      <BarcodeScannerModal
        isOpen={showBarcodeScanner}
        onClose={() => setShowBarcodeScanner(false)}
        onScan={(code) => setSearch(code)}
      />

      {/* Product Image Zoom Modal */}
      <ProductImageZoomModal
        isOpen={Boolean(zoomedProduct)}
        product={zoomedProduct}
        onClose={() => setZoomedProduct(null)}
      />

      {/* Product Barcode Modal (Entrar / Escanear código de barras) */}
      <ProductBarcodeModal
        isOpen={Boolean(barcodeProduct)}
        product={barcodeProduct}
        onClose={() => setBarcodeProduct(null)}
        onSuccess={(updatedProd) => {
          setProducts((prev) =>
            prev.map((p) => (p.id === updatedProd.id ? updatedProd : p))
          );
        }}
      />

      {/* Stock Movement Modal (Adicionar / Tirar estoque) */}
      <StockMovementModal
        isOpen={Boolean(movementProduct)}
        product={movementProduct}
        initialType={movementInitialType}
        onClose={() => setMovementProduct(null)}
        onSuccess={(updatedProd) => {
          setProducts((prev) =>
            prev.map((p) => (p.id === updatedProd.id ? updatedProd : p))
          );
        }}
      />
    </div>
  );
};
