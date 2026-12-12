import { deleteObject, getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { storage } from './firebase';
import { Product } from '../types';

export interface ResolvedImageCacheEntry {
  url: string;
  cachedAt: number;
}

const downloadUrlCache = new Map<string, ResolvedImageCacheEntry>();
const inFlightUrlLookups = new Map<string, Promise<string | null>>();
const MAX_URL_CACHE = 800;

export function clearImageDownloadUrlCache(): void {
  downloadUrlCache.clear();
  inFlightUrlLookups.clear();
}

export function buildProductStoragePaths(empresaId: string, productId: string): {
  thumbPath: string;
  principalPath: string;
} {
  const safeEmpresa = empresaId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeProduct = productId.replace(/[^a-zA-Z0-9_-]/g, '');
  return {
    thumbPath: `empresas/${safeEmpresa}/produtos/${safeProduct}/thumb.webp`,
    principalPath: `empresas/${safeEmpresa}/produtos/${safeProduct}/principal.webp`,
  };
}

/**
 * Resolves a Firebase Storage path into a cached download URL without re-fetching
 * unchanged entries (keyed by storagePath + imageUpdatedAt).
 */
export async function resolveStorageDownloadUrl(
  storagePath?: string,
  imageUpdatedAt?: string
): Promise<string | null> {
  if (!storagePath) return null;

  const cacheKey = `${storagePath}::${imageUpdatedAt || ''}`;
  const cached = downloadUrlCache.get(cacheKey);
  if (cached) {
    return cached.url;
  }

  const existingPromise = inFlightUrlLookups.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const lookupPromise = (async () => {
    try {
      const url = await getDownloadURL(ref(storage, storagePath));
      if (downloadUrlCache.size >= MAX_URL_CACHE) {
        const oldestKey = downloadUrlCache.keys().next().value;
        if (oldestKey !== undefined) {
          downloadUrlCache.delete(oldestKey);
        }
      }
      downloadUrlCache.set(cacheKey, { url, cachedAt: Date.now() });
      return url;
    } catch {
      return null;
    } finally {
      inFlightUrlLookups.delete(cacheKey);
    }
  })();

  inFlightUrlLookups.set(cacheKey, lookupPromise);
  return lookupPromise;
}

/**
 * Uploads standardized thumb.webp and principal.webp to Firebase Storage with
 * browser cache headers (`public, max-age=31536000`).
 */
export async function uploadProductImagesToStorage(params: {
  empresaId: string;
  productId: string;
  thumbBlob: Blob;
  principalBlob: Blob;
}): Promise<{
  thumbnailStoragePath: string;
  imageStoragePath: string;
  thumbnailUrl: string;
  imageUrl: string;
  imageUpdatedAt: string;
}> {
  const { empresaId, productId, thumbBlob, principalBlob } = params;
  const { thumbPath, principalPath } = buildProductStoragePaths(empresaId, productId);

  const metadata = {
    contentType: 'image/webp',
    cacheControl: 'public, max-age=31536000',
  };

  const thumbRef = ref(storage, thumbPath);
  const principalRef = ref(storage, principalPath);

  await Promise.all([
    uploadBytes(thumbRef, thumbBlob, metadata),
    uploadBytes(principalRef, principalBlob, metadata),
  ]);

  const [thumbnailUrl, imageUrl] = await Promise.all([
    getDownloadURL(thumbRef),
    getDownloadURL(principalRef),
  ]);

  const imageUpdatedAt = new Date().toISOString();

  downloadUrlCache.set(`${thumbPath}::${imageUpdatedAt}`, {
    url: thumbnailUrl,
    cachedAt: Date.now(),
  });
  downloadUrlCache.set(`${principalPath}::${imageUpdatedAt}`, {
    url: imageUrl,
    cachedAt: Date.now(),
  });

  return {
    thumbnailStoragePath: thumbPath,
    imageStoragePath: principalPath,
    thumbnailUrl,
    imageUrl,
    imageUpdatedAt,
  };
}

/**
 * Safely deletes a Storage object if it is not referenced elsewhere.
 */
export async function deleteStorageObjectIfExists(storagePath?: string): Promise<void> {
  if (!storagePath) return;
  try {
    await deleteObject(ref(storage, storagePath));
    for (const key of downloadUrlCache.keys()) {
      if (key.startsWith(`${storagePath}::`)) {
        downloadUrlCache.delete(key);
      }
    }
  } catch {
    // Ignore object-not-found during cleanup
  }
}

export function getProductImageSpec(
  product: Partial<Product> | null | undefined,
  variant: 'thumb' | 'principal'
): {
  storagePath?: string;
  directUrl?: string;
  imageUpdatedAt?: string;
} {
  if (!product) return {};
  if (variant === 'thumb') {
    return {
      storagePath: product.thumbnailStoragePath || product.imageStoragePath,
      directUrl: product.thumbnailUrl || product.imageUrl,
      imageUpdatedAt: product.imageUpdatedAt,
    };
  }
  return {
    storagePath: product.imageStoragePath || product.thumbnailStoragePath,
    directUrl: product.imageUrl || product.thumbnailUrl,
    imageUpdatedAt: product.imageUpdatedAt,
  };
}
