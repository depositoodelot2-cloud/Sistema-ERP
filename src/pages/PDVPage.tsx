import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Barcode,
  ChevronDown,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Minus,
  Package,
  Plus,
  Search,
  X,
  ZoomIn,
} from 'lucide-react';
import { QueryDocumentSnapshot } from 'firebase/firestore';
import { BarcodeScannerModal } from '../components/BarcodeScannerModal';
import { CartDrawerModal } from '../components/CartDrawerModal';
import { CheckoutModal } from '../components/CheckoutModal';
import { OptimizedProductImage } from '../components/OptimizedProductImage';
import { ProductImageZoomModal } from '../components/ProductImageZoomModal';
import { QuoteModal } from '../components/QuoteModal';
import { ReceiptModal } from '../components/ReceiptModal';
import { ReturnModal } from '../components/ReturnModal';
import { SelectSaleForReturnModal } from '../components/SelectSaleForReturnModal';
import { useCart } from '../hooks/useCart';
import {
  clearProductSearchCache,
  fetchProductsCount,
  fetchProductsPage,
  findProductByBarcodeOrCode,
  searchProductsPaginated,
} from '../lib/firestoreProductService';
import {
  CachedProductRecord,
  getLocalCachedProductsCount,
  hydrateVisibleProductImages,
  isLocalProductCacheReady,
} from '../lib/localProductCache';
import { getProductImageSpec } from '../lib/storageImageService';
import { Category, Product, Sale } from '../types';
import { formatCurrency, formatNumber, formatProductCode } from '../utils/formatters';
import { getStoredCategories } from '../utils/storage';

const PDV_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;

export const PDVPage: React.FC = () => {
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>(getStoredCategories);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [showCategoryDropdown, setShowCategoryDropdown] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');

  // Infinite scroll & Loading state (never loads all 6,577 products on open)
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [totalCatalogCount, setTotalCatalogCount] = useState<number | null>(null);
  const [searchTotalCount, setSearchTotalCount] = useState<number | null>(null);

  const listRequestIdRef = useRef<number>(0);
  const lastExecutedSearchRef = useRef<string>('');
  const lastDocRef = useRef<QueryDocumentSnapshot | null>(null);
  const isLoadingMoreRef = useRef<boolean>(false);
  const productsLengthRef = useRef<number>(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    productsLengthRef.current = products.length;
  }, [products]);

  const {
    items,
    lastActiveItem,
    addItem,
    updateQuantity,
    total,
  } = useCart();

  // Modals state
  const [showCartDrawer, setShowCartDrawer] = useState(false);
  const [showCheckout, setShowCheckout] = useState(false);
  const [showQuoteModal, setShowQuoteModal] = useState(false);
  const [showSelectSaleForReturn, setShowSelectSaleForReturn] = useState(false);
  const [selectedSaleForReturn, setSelectedSaleForReturn] = useState<Sale | null>(null);
  const [showReturnModal, setShowReturnModal] = useState(false);
  const [showCameraScanner, setShowCameraScanner] = useState(false);
  const [completedSale, setCompletedSale] = useState<Sale | null>(null);
  const [showReceipt, setShowReceipt] = useState(false);
  const [scanAlert, setScanAlert] = useState<string | null>(null);
  const [zoomedProduct, setZoomedProduct] = useState<Product | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [editingQtyProductId, setEditingQtyProductId] = useState<string | null>(null);
  const [tempQtyInput, setTempQtyInput] = useState<string>('');

  const handleCommitQuantity = (productId: string) => {
    const clean = tempQtyInput.replace(',', '.').trim();
    if (clean === '') {
      setEditingQtyProductId(null);
      return;
    }
    const val = parseFloat(clean);
    if (!isNaN(val)) {
      if (val > 0) {
        updateQuantity(productId, Math.round(val * 1000) / 1000);
      } else {
        updateQuantity(productId, 0);
      }
    }
    setEditingQtyProductId(null);
  };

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

  // Load lightweight first page (50 items) when category changes (when search is empty)
  const loadInitialCategoryPage = useCallback(
    async (category: string) => {
      const reqId = ++listRequestIdRef.current;
      isLoadingMoreRef.current = false;
      setIsLoadingMore(false);
      setIsLoading(true);
      setHasMore(false);
      lastDocRef.current = null;
      setSearchTotalCount(null);

      const [pageRes, countRes] = await Promise.all([
        fetchProductsPage({
          pageSize: PDV_PAGE_SIZE,
          category,
          stockFilter: 'all',
          afterDoc: null,
          localOffset: 0,
        }),
        fetchProductsCount(category),
      ]);

      if (reqId !== listRequestIdRef.current) return;

      productsLengthRef.current = pageRes.items.length;
      setProducts(pageRes.items);
      lastDocRef.current = pageRes.lastDoc;
      setHasMore(pageRes.hasMore);
      if (pageRes.totalCount !== undefined) {
        setTotalCatalogCount(pageRes.totalCount);
      } else if (countRes !== null) {
        setTotalCatalogCount(countRes);
      }
      setIsLoading(false);
      hydratePageImages(pageRes.items);

      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
    },
    [hydratePageImages]
  );

  const handleLoadMore = useCallback(async () => {
    if (isLoadingMoreRef.current || isLoading || !hasMore) return;
    isLoadingMoreRef.current = true;
    setIsLoadingMore(true);

    const reqId = listRequestIdRef.current;
    const trimmed = searchQuery.trim();
    const currentOffset = productsLengthRef.current;

    try {
      if (trimmed) {
        const res = await searchProductsPaginated({
          queryText: trimmed,
          category: selectedCategory,
          offset: currentOffset,
          pageSize: PDV_PAGE_SIZE,
          isCancelled: () => reqId !== listRequestIdRef.current,
        });

        if (reqId !== listRequestIdRef.current) return;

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
        pageSize: PDV_PAGE_SIZE,
        category: selectedCategory,
        stockFilter: 'all',
        afterDoc: lastDocRef.current,
        localOffset: currentOffset,
      });

      if (reqId !== listRequestIdRef.current) return;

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
      if (reqId === listRequestIdRef.current) {
        isLoadingMoreRef.current = false;
        setIsLoadingMore(false);
      }
    }
  }, [isLoading, hasMore, searchQuery, selectedCategory, hydratePageImages]);

  // Debounced search & category loading with stale-request cancellation
  useEffect(() => {
    const trimmed = searchQuery.trim();
    const searchKey = `${selectedCategory}::${trimmed}`;

    if (!trimmed) {
      lastExecutedSearchRef.current = '';
      setSearchTotalCount(null);
      loadInitialCategoryPage(selectedCategory);
      return;
    }

    if (lastExecutedSearchRef.current === searchKey) {
      return;
    }

    const reqId = ++listRequestIdRef.current;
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
        offset: 0,
        pageSize: PDV_PAGE_SIZE,
        isCancelled: () => cancelled || reqId !== listRequestIdRef.current,
      });

      if (cancelled || reqId !== listRequestIdRef.current) return;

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
  }, [searchQuery, selectedCategory, loadInitialCategoryPage, hydratePageImages]);

  // Automatic infinite scroll via IntersectionObserver (loads next 50 near end of list)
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

  // Barcode scan handler (prioritizes exact lookup in Firestore without loading catalog)
  const handleBarcodeScanned = useCallback(
    async (scannedCode: string) => {
      const clean = scannedCode.trim();
      if (!clean) return;
      const cleanNoHash = clean.replace(/^#/, '');

      // Fast check on currently rendered items first (0ms)
      let product =
        products.find(
          (p) =>
            p.barcode === clean ||
            p.barcode === cleanNoHash ||
            p.code === clean ||
            p.code === cleanNoHash
        ) || null;

      if (!product) {
        product = await findProductByBarcodeOrCode(clean);
      }

      if (product) {
        if (product.stock <= 0) {
          setScanAlert(`Atenção: "${product.name}" sem estoque.`);
        } else {
          addItem(product, 1);
          setScanAlert(`Adicionado: ${product.name}`);
        }
      } else {
        setScanAlert(`Código "${clean}" não encontrado.`);
      }

      window.setTimeout(() => {
        setScanAlert(null);
      }, 3000);
    },
    [products, addItem]
  );

  const handleBarcodeRef = useRef(handleBarcodeScanned);
  useEffect(() => {
    handleBarcodeRef.current = handleBarcodeScanned;
  }, [handleBarcodeScanned]);

  // Hardware barcode scanner listener (USB/Bluetooth scanners send keystrokes and Enter)
  useEffect(() => {
    let buffer = '';
    let lastKeyTime = Date.now();

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }

      const now = Date.now();
      if (now - lastKeyTime > 120) {
        buffer = '';
      }
      lastKeyTime = now;

      if (e.key === 'Enter') {
        if (buffer.trim().length >= 3) {
          handleBarcodeRef.current(buffer.trim());
        }
        buffer = '';
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Targeted sync events (updates ONLY changed products in view — never reloads all 6,577)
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
      if (isLocalProductCacheReady()) {
        setTotalCatalogCount(getLocalCachedProductsCount(selectedCategory));
      }
      const trimmed = searchQuery.trim();
      if (trimmed) {
        lastExecutedSearchRef.current = '';
        void searchProductsPaginated({
          queryText: trimmed,
          category: selectedCategory,
          offset: 0,
          pageSize: PDV_PAGE_SIZE,
        }).then((res) => {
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
  }, [selectedCategory, searchQuery, hydratePageImages]);

  const handleSaleComplete = (sale: Sale) => {
    setCompletedSale(sale);
    setShowReceipt(true);
  };

  const getProductCartQty = (productId: string) => {
    const item = items.find((i) => i.product.id === productId);
    return item ? item.quantity : 0;
  };

  const activeCategoryObj = categories.find((c) => c.id === selectedCategory);
  const activeCategoryName =
    selectedCategory === 'all' ? 'Todas as Categorias' : activeCategoryObj?.name || 'Categoria';

  // Last added item for top card
  const topCartItem = lastActiveItem || items[0] || null;

  return (
    <div className="flex-1 min-h-0 flex flex-col h-full overflow-hidden bg-slate-100 dark:bg-[#050b16] text-slate-900 dark:text-white max-w-md md:max-w-xl mx-auto w-full select-none relative transition-colors">
      
      {/* Scan alert banner */}
      {scanAlert && (
        <div className="absolute top-2 left-1/2 -translate-x-1/2 z-50 bg-[#111c34] text-white border border-[#93C5FD] px-4 py-2 rounded-2xl shadow-xl text-xs font-bold animate-in fade-in flex items-center gap-2">
          <Barcode className="w-4 h-4 text-[#93C5FD]" />
          <span>{scanAlert}</span>
        </div>
      )}

      {/* ========================================================
          FIXED TOP AREA: STAYS FROZEN AT THE TOP AT ALL TIMES
         ======================================================== */}
      <div className="shrink-0 px-3 pt-2 pb-2 bg-slate-100 dark:bg-[#050b16] z-20 space-y-2.5 transition-colors border-b border-slate-200/60 dark:border-[#131f38] shadow-xs">
        
        {/* 1. TOP ROW: Cart Summary Button & Vender Button (Equal size, compact) */}
        <div className="grid grid-cols-2 gap-2">
          
          {/* Left Card: Clickable Button to Open Cart */}
          <button
            type="button"
            onClick={() => setShowCartDrawer(true)}
            className="h-[50px] bg-white dark:bg-[#0e172a] border border-slate-200 dark:border-[#1b2b4c] hover:border-[#93C5FD] dark:hover:border-[#93C5FD] active:scale-[0.98] transition-all rounded-2xl px-2.5 flex items-center gap-2 overflow-hidden text-left cursor-pointer group shadow-xs"
            title="Clique para abrir o carrinho de compras"
          >
            <div className="w-8 h-8 rounded-xl bg-[#93C5FD] group-hover:bg-[#7cb5fc] text-slate-900 font-black text-sm flex items-center justify-center shrink-0 shadow-xs transition-colors">
              {topCartItem ? topCartItem.quantity : 0}
            </div>
            <div className="min-w-0 flex-1">
              <span className="text-[11px] font-black text-slate-800 dark:text-white group-hover:text-[#60a5fa] dark:group-hover:text-[#93C5FD] block truncate leading-tight transition-colors">
                {topCartItem ? topCartItem.product.name : 'Sem itens'}
              </span>
              <div className="text-[10px] font-mono leading-tight mt-0.5">
                <span className="text-[#60a5fa] dark:text-[#93C5FD] font-bold">
                  {topCartItem ? formatCurrency(topCartItem.subtotal) : 'R$ 0,00'}
                </span>
              </div>
            </div>
          </button>

          {/* Right Button: Vender */}
          <button
            type="button"
            onClick={() => setShowCheckout(true)}
            className="h-[50px] bg-[#93C5FD] hover:bg-[#7cb5fc] active:scale-[0.98] text-slate-900 rounded-lg px-3 flex flex-col items-center justify-center shadow-lg shadow-blue-400/25 font-black transition-all cursor-pointer"
            title="Finalizar e vender"
          >
            <span className="text-sm sm:text-[15px] font-black tracking-wide leading-tight">
              Vender
            </span>
            <span className="text-xs sm:text-[13px] font-mono font-bold opacity-95 leading-tight mt-0.5">
              {formatCurrency(total)}
            </span>
          </button>
        </div>

        {/* 2. SEARCH BAR & VIEW SWITCHER */}
        <div className="flex items-center gap-2">
          
          {/* Search input */}
          <div className="relative flex-1">
            <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400 dark:text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchQuery.trim().length >= 3) {
                  const trimmed = searchQuery.trim();
                  if (/^[#0-9]+$/.test(trimmed)) {
                    handleBarcodeScanned(trimmed);
                    setSearchQuery('');
                  }
                }
              }}
              placeholder="Buscar por nome, código ou código de barras..."
              className="w-full pl-9 pr-8 py-2 rounded-2xl bg-white dark:bg-[#0c1527] border border-slate-200 dark:border-[#1a2846] text-xs text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-[#93C5FD] transition-all shadow-2xs"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Barcode Scanner Button - opens camera directly */}
          <button
            type="button"
            onClick={() => setShowCameraScanner(true)}
            className="w-9 h-9 rounded-2xl bg-white dark:bg-[#0e182e] border border-slate-200 dark:border-[#1b2c4e] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:border-slate-300 dark:hover:border-[#2b4170] flex items-center justify-center shrink-0 transition-colors shadow-2xs"
            title="Escanear com a câmera"
          >
            <div className="flex items-center gap-0.5">
              <span className="w-0.5 h-4 bg-slate-500 dark:bg-slate-300 rounded-full" />
              <span className="w-0.5 h-4 bg-slate-500 dark:bg-slate-300 rounded-full" />
              <span className="w-1 h-4 bg-slate-500 dark:bg-slate-300 rounded-full" />
              <span className="w-0.5 h-4 bg-slate-500 dark:bg-slate-300 rounded-full" />
              <span className="w-0.5 h-4 bg-slate-500 dark:bg-slate-300 rounded-full" />
            </div>
          </button>

          {/* List View Toggle Button */}
          <button
            type="button"
            onClick={() => setViewMode('list')}
            className={`w-9 h-9 rounded-2xl flex items-center justify-center shrink-0 transition-all ${
              viewMode === 'list'
                ? 'bg-[#93C5FD] text-slate-900 shadow-xs'
                : 'bg-white dark:bg-[#0e182e] border border-slate-200 dark:border-[#1b2c4e] text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 shadow-2xs'
            }`}
            title="Visualização em lista"
          >
            <List className="w-4 h-4" />
          </button>

          {/* Grid View Toggle Button */}
          <button
            type="button"
            onClick={() => setViewMode('grid')}
            className={`w-9 h-9 rounded-2xl flex items-center justify-center shrink-0 transition-all ${
              viewMode === 'grid'
                ? 'bg-[#93C5FD] text-slate-900 shadow-xs'
                : 'bg-white dark:bg-[#0e182e] border border-slate-200 dark:border-[#1b2c4e] text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 shadow-2xs'
            }`}
            title="Visualização em grade"
          >
            <LayoutGrid className="w-4 h-4" />
          </button>
        </div>

        {/* 3. CATEGORY SELECTOR CARD */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setShowCategoryDropdown(!showCategoryDropdown)}
            className="w-full bg-white dark:bg-[#0e172a] border border-slate-200 dark:border-[#1b2c4e] rounded-2xl px-3.5 py-2.5 flex items-center justify-between text-xs text-slate-800 dark:text-white hover:border-slate-300 dark:hover:border-[#2b4170] transition-colors shadow-2xs"
          >
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-slate-400" />
              <span className="font-bold text-slate-800 dark:text-slate-100">{activeCategoryName}</span>
              <span className="bg-slate-100 dark:bg-[#1a2846] text-slate-600 dark:text-slate-300 text-[10px] font-bold px-2 py-0.5 rounded-full ml-1">
                {searchQuery.trim()
                  ? `${searchTotalCount ?? products.length} encontrados`
                  : totalCatalogCount !== null
                  ? `${totalCatalogCount} itens`
                  : `${products.length} itens`}
              </span>
            </div>
            <ChevronDown
              className={`w-4 h-4 text-slate-400 transition-transform duration-200 ${
                showCategoryDropdown ? 'rotate-180' : ''
              }`}
            />
          </button>

          {/* Dropdown popup */}
          {showCategoryDropdown && (
            <div className="absolute top-full left-0 right-0 mt-1 z-30 bg-white dark:bg-[#0e172a] border border-slate-200 dark:border-[#1e2f54] rounded-2xl shadow-2xl p-1.5 space-y-1 animate-in fade-in max-h-60 overflow-y-auto">
              <button
                type="button"
                onClick={() => {
                  setSelectedCategory('all');
                  setShowCategoryDropdown(false);
                }}
                className={`w-full text-left px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-between transition-colors ${
                  selectedCategory === 'all'
                    ? 'bg-[#93C5FD] text-slate-900'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#152342]'
                }`}
              >
                <span>Todas as Categorias</span>
              </button>
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    setSelectedCategory(cat.id);
                    setShowCategoryDropdown(false);
                  }}
                  className={`w-full text-left px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-between transition-colors ${
                    selectedCategory === cat.id
                      ? 'bg-[#93C5FD] text-slate-900'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#152342]'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: cat.color }}
                    />
                    <span>{cat.name}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ========================================================
          SCROLLABLE PRODUCTS AREA: ONLY THIS AREA SCROLLS!
         ======================================================== */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto px-3 pb-28 pt-2 space-y-2 pr-1.5 scrollbar-thin overscroll-contain"
      >
        {isLoading ? (
          <div className="py-16 text-center text-slate-400 dark:text-slate-500">
            <Loader2 className="w-8 h-8 mx-auto mb-2 animate-spin text-[#93C5FD]" />
            <p className="text-xs font-bold">Carregando...</p>
          </div>
        ) : products.length === 0 ? (
          <div className="py-16 text-center text-slate-500">
            <Package className="w-12 h-12 mx-auto mb-2 opacity-30" />
            <p className="text-xs font-bold">Nenhum produto encontrado</p>
          </div>
        ) : viewMode === 'list' ? (
          <>
            {products.map((product) => {
              const inCartQty = getProductCartQty(product.id);
              const isInCart = inCartQty > 0;
              const isSelected = selectedProductId === product.id;

              return (
                <div
                  key={product.id}
                  onClick={() => {
                    setSelectedProductId(product.id);
                    addItem(product, 1);
                  }}
                  className={`p-2.5 sm:p-3 rounded-2xl flex items-center justify-between gap-2.5 transition-all cursor-pointer ${
                    isInCart
                      ? 'bg-blue-50/70 dark:bg-[#0c1527] border-2 border-[#93C5FD] shadow-[0_0_15px_rgba(147,197,253,0.45)]'
                      : isSelected
                      ? 'bg-blue-50/40 dark:bg-[#0c1830] border-2 border-[#93C5FD]/80 shadow-xs'
                      : 'bg-white dark:bg-[#0c1527] border border-slate-200 dark:border-[#16233d] hover:border-slate-300 dark:hover:border-[#22355c] shadow-2xs'
                  }`}
                >
                  {/* Left Badge or Thumbnail (100x100 Lazy Loaded) with Zoom on Click */}
                  {Boolean(
                    (product as CachedProductRecord).hasOmittedImage ||
                      product.thumbnailUrl ||
                      product.thumbnailStoragePath ||
                      product.imageUrl ||
                      product.imageStoragePath
                  ) ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setZoomedProduct(product);
                      }}
                      className="relative w-12 h-12 rounded-xl overflow-hidden bg-slate-100 dark:bg-[#111d38] border border-slate-200 dark:border-[#1e3058] shrink-0 hover:border-[#93C5FD] transition-all cursor-zoom-in group active:scale-95 shadow-2xs"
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
                      {isInCart && (
                        <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-[#93C5FD] text-slate-900 text-[10px] font-black flex items-center justify-center shadow-xs border border-white dark:border-[#0c1527]">
                          {inCartQty}x
                        </span>
                      )}
                    </button>
                  ) : isInCart ? (
                    <div className="w-11 h-11 rounded-xl bg-[#93C5FD] text-slate-900 font-black text-sm flex items-center justify-center shrink-0 shadow-xs">
                      {inCartQty}x
                    </div>
                  ) : (
                    <div className="w-11 h-11 rounded-xl bg-slate-100 dark:bg-[#111d38] border border-slate-200 dark:border-[#1e3058] text-slate-500 dark:text-slate-400 font-mono text-[10px] font-bold flex items-center justify-center shrink-0">
                      {formatProductCode(product.code)}
                    </div>
                  )}

                  {/* Product Info */}
                  <div className="flex-1 min-w-0">
                    <span className="text-[10px] font-mono text-slate-400 block leading-tight">
                      {formatProductCode(product.code)}
                    </span>
                    <h3 className="text-xs sm:text-sm font-black text-slate-800 dark:text-white block truncate leading-tight">
                      {product.name}
                    </h3>
                    <span className="text-[10px] font-black text-emerald-600 dark:text-[#00c076] uppercase block mt-0.5 tracking-wide">
                      EST: {product.stock} {product.unit.toUpperCase()}
                    </span>
                  </div>

                  {/* Right: Price & Stepper or Add Button */}
                  <div className="flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                    <span className="text-xs sm:text-sm font-black font-mono text-[#60a5fa] dark:text-[#93C5FD]">
                      {formatNumber(product.sellPrice)}
                    </span>

                    {isInCart && (
                      <div className="bg-slate-100 dark:bg-[#111d38] border border-slate-200 dark:border-[#1e3058] rounded-xl p-0.5 flex items-center">
                        <button
                          type="button"
                          onClick={() => updateQuantity(product.id, inCartQty - 1)}
                          className="w-6 h-6 rounded-lg text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-[#1e3058] flex items-center justify-center active:scale-95 transition-all"
                          title="Diminuir quantidade"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>

                        {editingQtyProductId === product.id ? (
                          <input
                            type="text"
                            inputMode="decimal"
                            autoFocus
                            value={tempQtyInput}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setTempQtyInput(e.target.value)}
                            onFocus={(e) => e.target.select()}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === 'Enter') {
                                handleCommitQuantity(product.id);
                              } else if (e.key === 'Escape') {
                                setEditingQtyProductId(null);
                              }
                            }}
                            onBlur={() => handleCommitQuantity(product.id)}
                            className="w-10 h-6 text-center text-xs font-black font-mono bg-white dark:bg-[#0c1527] border-2 border-[#93C5FD] rounded-lg text-slate-900 dark:text-white focus:outline-none shadow-xs px-1 mx-0.5"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingQtyProductId(product.id);
                              setTempQtyInput(String(inCartQty));
                            }}
                            title="Clique para digitar a quantidade"
                            className="min-w-6 px-1 h-6 text-center text-xs font-black text-slate-900 dark:text-white font-mono hover:bg-blue-100 dark:hover:bg-[#1e3058] rounded-md transition-colors cursor-pointer select-none flex items-center justify-center"
                          >
                            {inCartQty}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => updateQuantity(product.id, inCartQty + 1)}
                          className="w-6 h-6 rounded-lg bg-[#93C5FD] text-slate-900 hover:bg-[#7cb5fc] flex items-center justify-center active:scale-95 transition-all shadow-xs"
                          title="Aumentar quantidade"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </>
        ) : (
          /* Grid View */
          <div className="grid grid-cols-2 gap-2.5">
            {products.map((product) => {
              const inCartQty = getProductCartQty(product.id);
              const isInCart = inCartQty > 0;
              const isSelected = selectedProductId === product.id;

              return (
                <div
                  key={product.id}
                  onClick={() => {
                    setSelectedProductId(product.id);
                    addItem(product, 1);
                  }}
                  className={`p-3 rounded-2xl flex flex-col justify-between transition-all cursor-pointer ${
                    isInCart
                      ? 'bg-blue-50/70 dark:bg-[#0c1527] border-2 border-[#93C5FD] shadow-[0_0_15px_rgba(147,197,253,0.45)]'
                      : isSelected
                      ? 'bg-blue-50/40 dark:bg-[#0c1830] border-2 border-[#93C5FD]/80 shadow-xs'
                      : 'bg-white dark:bg-[#0c1527] border border-slate-200 dark:border-[#16233d] shadow-2xs'
                  }`}
                >
                  {/* Grid Product Thumbnail (100x100 Lazy Loaded) if available */}
                  {Boolean(
                    (product as CachedProductRecord).hasOmittedImage ||
                      product.thumbnailUrl ||
                      product.thumbnailStoragePath ||
                      product.imageUrl ||
                      product.imageStoragePath
                  ) && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setZoomedProduct(product);
                      }}
                      className="relative w-full aspect-16/10 mb-2 rounded-xl overflow-hidden bg-slate-100 dark:bg-[#111d38] border border-slate-200 dark:border-[#1e3058] cursor-zoom-in group active:scale-95 transition-transform"
                      title="Clique para ampliar a foto do produto"
                    >
                      <OptimizedProductImage
                        {...getProductImageSpec(product, 'thumb')}
                        alt={product.name}
                        className="w-full h-full object-cover transition-transform group-hover:scale-105"
                        fallback={<Package className="w-5 h-5 text-slate-400" />}
                      />
                      <div className="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity text-white">
                        <ZoomIn className="w-4 h-4 stroke-[2.5]" />
                      </div>
                    </button>
                  )}

                  <div>
                    <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono mb-1">
                      <span>{formatProductCode(product.code)}</span>
                      {isInCart && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingQtyProductId(product.id);
                            setTempQtyInput(String(inCartQty));
                          }}
                          title="Clique para alterar a quantidade"
                          className="px-1.5 py-0.5 rounded-md bg-[#93C5FD] hover:bg-[#7cb5fc] active:scale-95 text-slate-900 font-black text-[10px] cursor-pointer transition-all"
                        >
                          {inCartQty}x
                        </button>
                      )}
                    </div>
                    <h3 className="text-xs font-black text-slate-800 dark:text-white line-clamp-2 leading-tight">
                      {product.name}
                    </h3>
                    <span className="text-[10px] font-black text-emerald-600 dark:text-[#00c076] uppercase block mt-1">
                      EST: {product.stock} {product.unit.toUpperCase()}
                    </span>
                  </div>

                  <div className="mt-3 pt-2 border-t border-slate-100 dark:border-[#16233d] flex items-center justify-between gap-1" onClick={(e) => e.stopPropagation()}>
                    <span className="text-xs font-black font-mono text-[#60a5fa] dark:text-[#93C5FD]">
                      {formatNumber(product.sellPrice)}
                    </span>
                    {isInCart && (
                      <div className="bg-slate-100 dark:bg-[#111d38] border border-slate-200 dark:border-[#1e3058] rounded-xl p-0.5 flex items-center">
                        <button
                          type="button"
                          onClick={() => updateQuantity(product.id, inCartQty - 1)}
                          className="w-5 h-5 rounded-lg text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-[#1e3058] flex items-center justify-center active:scale-95 transition-all"
                          title="Diminuir quantidade"
                        >
                          <Minus className="w-3 h-3" />
                        </button>

                        {editingQtyProductId === product.id ? (
                          <input
                            type="text"
                            inputMode="decimal"
                            autoFocus
                            value={tempQtyInput}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setTempQtyInput(e.target.value)}
                            onFocus={(e) => e.target.select()}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === 'Enter') {
                                handleCommitQuantity(product.id);
                              } else if (e.key === 'Escape') {
                                setEditingQtyProductId(null);
                              }
                            }}
                            onBlur={() => handleCommitQuantity(product.id)}
                            className="w-9 h-5 text-center text-xs font-black font-mono bg-white dark:bg-[#0c1527] border border-[#93C5FD] rounded text-slate-900 dark:text-white focus:outline-none shadow-xs px-0.5 mx-0.5"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingQtyProductId(product.id);
                              setTempQtyInput(String(inCartQty));
                            }}
                            title="Clique para digitar a quantidade"
                            className="min-w-5 px-1 h-5 text-center text-xs font-black text-slate-900 dark:text-white font-mono hover:bg-blue-100 dark:hover:bg-[#1e3058] rounded transition-colors cursor-pointer select-none flex items-center justify-center"
                          >
                            {inCartQty}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => updateQuantity(product.id, inCartQty + 1)}
                          className="w-5 h-5 rounded-lg bg-[#93C5FD] text-slate-900 hover:bg-[#7cb5fc] flex items-center justify-center active:scale-95 transition-all shadow-xs"
                          title="Aumentar quantidade"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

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
      </div>

      {/* Cart Drawer / Modal */}
      <CartDrawerModal
        isOpen={showCartDrawer}
        onClose={() => setShowCartDrawer(false)}
        onCheckout={() => {
          setShowCartDrawer(false);
          setShowCheckout(true);
        }}
        onQuote={() => {
          setShowCartDrawer(false);
          setShowQuoteModal(true);
        }}
        onReturn={() => {
          setShowCartDrawer(false);
          setShowSelectSaleForReturn(true);
        }}
      />

      {/* Checkout Modal */}
      <CheckoutModal
        isOpen={showCheckout}
        onClose={() => setShowCheckout(false)}
        onSaleComplete={handleSaleComplete}
      />

      {/* Quote Modal */}
      <QuoteModal
        isOpen={showQuoteModal}
        onClose={() => setShowQuoteModal(false)}
      />

      {/* Select Sale For Return Modal */}
      <SelectSaleForReturnModal
        isOpen={showSelectSaleForReturn}
        onClose={() => setShowSelectSaleForReturn(false)}
        onSelectSale={(sale) => {
          setSelectedSaleForReturn(sale);
          setShowReturnModal(true);
        }}
      />

      {/* Return Modal */}
      <ReturnModal
        sale={selectedSaleForReturn}
        isOpen={showReturnModal}
        onClose={() => {
          setShowReturnModal(false);
          setSelectedSaleForReturn(null);
        }}
        onSuccess={() => {
          setScanAlert('Devolução concluída com sucesso!');
          setTimeout(() => setScanAlert(null), 3000);
        }}
      />

      {/* Receipt Modal */}
      <ReceiptModal
        sale={completedSale}
        isOpen={showReceipt}
        onClose={() => setShowReceipt(false)}
        onNewSale={() => {
          setCompletedSale(null);
          setShowReceipt(false);
        }}
      />

      {/* Barcode Scanner Modal */}
      <BarcodeScannerModal
        isOpen={showCameraScanner}
        onClose={() => setShowCameraScanner(false)}
        onScan={handleBarcodeScanned}
      />

      {/* Product Image Zoom Modal */}
      <ProductImageZoomModal
        isOpen={Boolean(zoomedProduct)}
        product={zoomedProduct}
        onClose={() => setZoomedProduct(null)}
        onAddToCart={(p) => addItem(p, 1)}
      />
    </div>
  );
};
