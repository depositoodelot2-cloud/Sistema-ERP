import { useEffect, useState } from 'react';
import {
  batchSyncAllToFirestore,
  initFirestoreSyncListeners,
} from '../lib/firestoreSync';
import {
  ensureBackgroundProductSync,
  initLocalProductCache,
} from '../lib/localProductCache';
import { Category, Customer, Operator, Sale, StoreSettings } from '../types';
import { safeSetItem } from '../utils/safeStorage';
import {
  getStoredCategories,
  getStoredOperators,
  getStoredSettings,
  STORAGE_KEYS,
} from '../utils/storage';

export function useFirestoreSync() {
  const [isCloudSyncActive] = useState<boolean>(true);
  const [lastSyncTime, setLastSyncTime] = useState<Date | null>(new Date());

  useEffect(() => {
    // 0. Warm up IndexedDB product cache immediately (~20ms) and schedule paginated read-only sync
    void initLocalProductCache();
    const bgTimer = window.setTimeout(() => {
      void ensureBackgroundProductSync();
    }, 350);

    // 1. Lightweight initial push of small config collections only (never push 6,577 products on boot)
    const initialSyncToCloud = async () => {
      try {
        const categories = getStoredCategories();
        const operators = getStoredOperators();
        const settings = getStoredSettings();

        await batchSyncAllToFirestore({
          categories: categories.length > 0 ? categories : undefined,
          operators: operators.length > 0 ? operators : undefined,
          settings,
        });
        setLastSyncTime(new Date());
      } catch (err) {
        console.warn('Initial Firestore push notice:', err);
      }
    };

    initialSyncToCloud();

    // 2. Real-time subscriptions for lightweight master collections (excluding full 6,577+ products collection)
    const unsubscribe = initFirestoreSyncListeners({
      onCategoriesSync: (categories: Category[]) => {
        try {
          safeSetItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(categories));
          window.dispatchEvent(new Event('odelot_categories_changed'));
          setLastSyncTime(new Date());
        } catch (err) {
          console.warn('[Sync] Failed to process categories update:', err);
        }
      },
      onCustomersSync: (customers: Customer[]) => {
        try {
          safeSetItem(STORAGE_KEYS.CUSTOMERS, JSON.stringify(customers));
          window.dispatchEvent(new Event('odelot_customers_changed'));
          setLastSyncTime(new Date());
        } catch (err) {
          console.warn('[Sync] Failed to process customers update:', err);
        }
      },
      onOperatorsSync: (operators: Operator[]) => {
        try {
          safeSetItem(STORAGE_KEYS.OPERATORS, JSON.stringify(operators));
          window.dispatchEvent(new Event('odelot_operators_changed'));
          setLastSyncTime(new Date());
        } catch (err) {
          console.warn('[Sync] Failed to process operators update:', err);
        }
      },
      onSalesSync: (sales: Sale[]) => {
        try {
          safeSetItem(STORAGE_KEYS.SALES, JSON.stringify(sales));
          window.dispatchEvent(new Event('odelot_sales_changed'));
          setLastSyncTime(new Date());
        } catch (err) {
          console.warn('[Sync] Failed to process sales update:', err);
        }
      },
      onSettingsSync: (settings: StoreSettings) => {
        try {
          safeSetItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
          window.dispatchEvent(new Event('odelot_settings_changed'));
          setLastSyncTime(new Date());
        } catch (err) {
          console.warn('[Sync] Failed to process settings update:', err);
        }
      },
    });

    return () => {
      window.clearTimeout(bgTimer);
      unsubscribe();
    };
  }, []);

  return {
    isCloudSyncActive,
    lastSyncTime,
  };
}
