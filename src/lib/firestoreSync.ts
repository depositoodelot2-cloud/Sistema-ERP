import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { Category, Customer, Operator, Product, Sale, StoreSettings } from '../types';
import { db, handleFirestoreError, OperationType } from './firebase';

// Collections paths
export const COLLECTIONS = {
  PRODUCTS: 'products',
  CATEGORIES: 'categories',
  CUSTOMERS: 'customers',
  SALES: 'sales',
  OPERATORS: 'operators',
  SETTINGS: 'settings',
};

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const cleaned = {} as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      cleaned[k] = v;
    }
  }
  return cleaned as T;
}

/**
 * Generates normalized search tokens (words and prefixes) for a product
 * so Firestore array-contains queries can match words in any position.
 */
export function buildProductSearchFields(product: Product): {
  nameLower: string;
  searchTokens: string[];
} {
  const normalize = (str: string) =>
    str
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();

  const tokenSet = new Set<string>();
  const addTokensFromText = (text: string) => {
    const norm = normalize(text);
    if (!norm) return;
    const words = norm.split(/[\s\-_/.,;:+()]+/).filter(Boolean);
    for (const w of words) {
      if (w.length >= 2) {
        tokenSet.add(w);
        // Add prefixes of length 2..8 for fast prefix matching inside array-contains
        const maxPrefix = Math.min(w.length, 8);
        for (let len = 2; len < maxPrefix; len++) {
          tokenSet.add(w.slice(0, len));
        }
      }
    }
  };

  addTokensFromText(product.name || '');
  if (product.code) {
    const cleanCode = normalize(product.code).replace(/^#/, '');
    if (cleanCode) tokenSet.add(cleanCode);
  }
  if (product.barcode) {
    const cleanBar = normalize(product.barcode);
    if (cleanBar) tokenSet.add(cleanBar);
  }

  return {
    nameLower: normalize(product.name || ''),
    searchTokens: Array.from(tokenSet).slice(0, 40),
  };
}

// --- Product Firestore Actions ---
export async function saveProductToFirestore(product: Product): Promise<void> {
  const path = `${COLLECTIONS.PRODUCTS}/${product.id}`;
  try {
    const payload = stripUndefined({
      ...product,
      ...buildProductSearchFields(product),
    });
    await setDoc(doc(db, COLLECTIONS.PRODUCTS, product.id), payload, { merge: true });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function updateProductStockInFirestore(
  productId: string,
  newStock: number,
  updatedAt: string
): Promise<void> {
  const path = `${COLLECTIONS.PRODUCTS}/${productId}`;
  try {
    await updateDoc(doc(db, COLLECTIONS.PRODUCTS, productId), {
      stock: newStock,
      updatedAt,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateProductBarcodeInFirestore(
  productId: string,
  barcode: string,
  searchTokens: string[],
  updatedAt: string
): Promise<void> {
  const path = `${COLLECTIONS.PRODUCTS}/${productId}`;
  try {
    await updateDoc(doc(db, COLLECTIONS.PRODUCTS, productId), {
      barcode,
      searchTokens,
      updatedAt,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function batchUpdateProductStocksInFirestore(
  updates: Array<{ id: string; stock: number; updatedAt: string }>
): Promise<void> {
  if (updates.length === 0) return;

  const CHUNK_SIZE = 400;
  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const chunk = updates.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach((u) => {
      batch.update(doc(db, COLLECTIONS.PRODUCTS, u.id), {
        stock: u.stock,
        updatedAt: u.updatedAt,
      });
    });

    try {
      await batch.commit();
    } catch {
      // Fallback per-doc in case any single document was deleted remotely or doesn't exist
      for (const u of chunk) {
        try {
          await updateDoc(doc(db, COLLECTIONS.PRODUCTS, u.id), {
            stock: u.stock,
            updatedAt: u.updatedAt,
          });
        } catch (docErr) {
          console.warn(`[Firestore] Failed stock update for ${u.id}:`, docErr);
        }
      }
    }
  }
}

export async function deleteProductFromFirestore(productId: string): Promise<void> {
  const path = `${COLLECTIONS.PRODUCTS}/${productId}`;
  try {
    await deleteDoc(doc(db, COLLECTIONS.PRODUCTS, productId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// --- Category Firestore Actions ---
export async function saveCategoryToFirestore(category: Category): Promise<void> {
  const path = `${COLLECTIONS.CATEGORIES}/${category.id}`;
  try {
    await setDoc(doc(db, COLLECTIONS.CATEGORIES, category.id), stripUndefined(category as unknown as Record<string, unknown>));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCategoryFromFirestore(categoryId: string): Promise<void> {
  const path = `${COLLECTIONS.CATEGORIES}/${categoryId}`;
  try {
    await deleteDoc(doc(db, COLLECTIONS.CATEGORIES, categoryId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// --- Customer Firestore Actions ---
export async function saveCustomerToFirestore(customer: Customer): Promise<void> {
  const path = `${COLLECTIONS.CUSTOMERS}/${customer.id}`;
  try {
    await setDoc(doc(db, COLLECTIONS.CUSTOMERS, customer.id), stripUndefined(customer as unknown as Record<string, unknown>));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCustomerFromFirestore(customerId: string): Promise<void> {
  const path = `${COLLECTIONS.CUSTOMERS}/${customerId}`;
  try {
    await deleteDoc(doc(db, COLLECTIONS.CUSTOMERS, customerId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// --- Sale Firestore Actions ---
export async function saveSaleToFirestore(sale: Sale): Promise<void> {
  const path = `${COLLECTIONS.SALES}/${sale.id}`;
  try {
    await setDoc(doc(db, COLLECTIONS.SALES, sale.id), stripUndefined(sale as unknown as Record<string, unknown>));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// --- Operator Firestore Actions ---
export async function saveOperatorToFirestore(operator: Operator): Promise<void> {
  const path = `${COLLECTIONS.OPERATORS}/${operator.id}`;
  try {
    await setDoc(doc(db, COLLECTIONS.OPERATORS, operator.id), stripUndefined(operator as unknown as Record<string, unknown>));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteOperatorFromFirestore(operatorId: string): Promise<void> {
  const path = `${COLLECTIONS.OPERATORS}/${operatorId}`;
  try {
    await deleteDoc(doc(db, COLLECTIONS.OPERATORS, operatorId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// --- Settings Firestore Actions ---
export async function saveSettingsToFirestore(settings: StoreSettings): Promise<void> {
  const path = `${COLLECTIONS.SETTINGS}/general`;
  try {
    await setDoc(doc(db, COLLECTIONS.SETTINGS, 'general'), stripUndefined(settings as unknown as Record<string, unknown>));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// --- Chunked Batch sync helper (respects Firestore's 500-op batch limit) ---
export async function batchSyncAllToFirestore(payload: {
  products?: Product[];
  categories?: Category[];
  customers?: Customer[];
  operators?: Operator[];
  sales?: Sale[];
  settings?: StoreSettings;
}): Promise<void> {
  const operations: Array<{ path: [string, string]; data: Record<string, unknown> }> = [];

  if (payload.products) {
    payload.products.forEach((p) => {
      operations.push({
        path: [COLLECTIONS.PRODUCTS, p.id],
        data: stripUndefined({
          ...p,
          ...buildProductSearchFields(p),
        }),
      });
    });
  }
  if (payload.categories) {
    payload.categories.forEach((c) => {
      operations.push({
        path: [COLLECTIONS.CATEGORIES, c.id],
        data: stripUndefined(c as unknown as Record<string, unknown>),
      });
    });
  }
  if (payload.customers) {
    payload.customers.forEach((c) => {
      operations.push({
        path: [COLLECTIONS.CUSTOMERS, c.id],
        data: stripUndefined(c as unknown as Record<string, unknown>),
      });
    });
  }
  if (payload.operators) {
    payload.operators.forEach((o) => {
      operations.push({
        path: [COLLECTIONS.OPERATORS, o.id],
        data: stripUndefined(o as unknown as Record<string, unknown>),
      });
    });
  }
  if (payload.sales) {
    payload.sales.forEach((s) => {
      operations.push({
        path: [COLLECTIONS.SALES, s.id],
        data: stripUndefined(s as unknown as Record<string, unknown>),
      });
    });
  }
  if (payload.settings) {
    operations.push({
      path: [COLLECTIONS.SETTINGS, 'general'],
      data: stripUndefined(payload.settings as unknown as Record<string, unknown>),
    });
  }

  if (operations.length === 0) return;

  const CHUNK_SIZE = 400;
  for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
    const chunk = operations.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach((op) => {
      batch.set(doc(db, op.path[0], op.path[1]), op.data, { merge: true });
    });

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'batch_sync');
    }
  }
}

/**
 * Initializes lightweight real-time listeners for master collections.
 * NOTE: Does NOT attach an unbounded full-collection listener on `products`
 * (which has ~6,577+ documents) to prevent boot timeouts and slowness.
 */
export function initFirestoreSyncListeners(callbacks: {
  onCategoriesSync: (categories: Category[]) => void;
  onCustomersSync: (customers: Customer[]) => void;
  onOperatorsSync: (operators: Operator[]) => void;
  onSalesSync: (sales: Sale[]) => void;
  onSettingsSync: (settings: StoreSettings) => void;
}): () => void {
  const unsubs: Array<() => void> = [];

  // Categories listener
  try {
    const unsubCats = onSnapshot(
      query(collection(db, COLLECTIONS.CATEGORIES), limit(200)),
      (snap) => {
        if (!snap.empty) {
          const list: Category[] = [];
          snap.forEach((d) => list.push(d.data() as Category));
          callbacks.onCategoriesSync(list);
        }
      },
      (error) => {
        console.warn('[Firestore] Categories sync warning:', error.message);
      }
    );
    unsubs.push(unsubCats);
  } catch {
    // ignore
  }

  // Customers listener
  try {
    const unsubCusts = onSnapshot(
      query(collection(db, COLLECTIONS.CUSTOMERS), limit(500)),
      (snap) => {
        if (!snap.empty) {
          const list: Customer[] = [];
          snap.forEach((d) => list.push(d.data() as Customer));
          callbacks.onCustomersSync(list);
        }
      },
      (error) => {
        console.warn('[Firestore] Customers sync warning:', error.message);
      }
    );
    unsubs.push(unsubCusts);
  } catch {
    // ignore
  }

  // Operators listener
  try {
    const unsubOps = onSnapshot(
      query(collection(db, COLLECTIONS.OPERATORS), limit(100)),
      (snap) => {
        if (!snap.empty) {
          const list: Operator[] = [];
          snap.forEach((d) => list.push(d.data() as Operator));
          callbacks.onOperatorsSync(list);
        }
      },
      (error) => {
        console.warn('[Firestore] Operators sync warning:', error.message);
      }
    );
    unsubs.push(unsubOps);
  } catch {
    // ignore
  }

  // Sales listener
  try {
    const unsubSales = onSnapshot(
      query(collection(db, COLLECTIONS.SALES), limit(500)),
      (snap) => {
        if (!snap.empty) {
          const list: Sale[] = [];
          snap.forEach((d) => list.push(d.data() as Sale));
          callbacks.onSalesSync(list);
        }
      },
      (error) => {
        console.warn('[Firestore] Sales sync warning:', error.message);
      }
    );
    unsubs.push(unsubSales);
  } catch {
    // ignore
  }

  // Settings listener
  try {
    const unsubSettings = onSnapshot(
      query(collection(db, COLLECTIONS.SETTINGS), limit(10)),
      (snap) => {
        if (!snap.empty) {
          const docItem = snap.docs.find((d) => d.id === 'general');
          if (docItem) {
            callbacks.onSettingsSync(docItem.data() as StoreSettings);
          }
        }
      },
      (error) => {
        console.warn('[Firestore] Settings sync warning:', error.message);
      }
    );
    unsubs.push(unsubSettings);
  } catch {
    // ignore
  }

  return () => {
    unsubs.forEach((u) => u());
  };
}
