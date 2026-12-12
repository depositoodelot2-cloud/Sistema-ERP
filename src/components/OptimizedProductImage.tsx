import React, { useEffect, useRef, useState } from 'react';
import { Package } from 'lucide-react';
import { resolveStorageDownloadUrl } from '../lib/storageImageService';

interface OptimizedProductImageProps {
  storagePath?: string;
  directUrl?: string;
  imageUpdatedAt?: string;
  alt: string;
  className?: string;
  containerClassName?: string;
  fallback?: React.ReactNode;
  eager?: boolean;
}

export const OptimizedProductImage: React.FC<OptimizedProductImageProps> = ({
  storagePath,
  directUrl,
  imageUpdatedAt,
  alt,
  className = 'w-full h-full object-cover',
  containerClassName = 'w-full h-full flex items-center justify-center',
  fallback,
  eager = false,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState<boolean>(eager);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() => directUrl || null);
  const [hasError, setHasError] = useState<boolean>(false);

  // Reset state if target image props change
  useEffect(() => {
    setHasError(false);
    setResolvedSrc(directUrl || null);
  }, [directUrl, storagePath, imageUpdatedAt]);

  // True Lazy Loading via IntersectionObserver (only fetches near viewport)
  useEffect(() => {
    if (eager || isNearViewport) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsNearViewport(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: '180px' }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [eager, isNearViewport]);

  // Resolve Firebase Storage path lazily only when near viewport & no directUrl exists (or refresh on storagePath)
  useEffect(() => {
    if (!isNearViewport || !storagePath || directUrl) return;
    let active = true;

    resolveStorageDownloadUrl(storagePath, imageUpdatedAt).then((url) => {
      if (!active) return;
      if (url) {
        setResolvedSrc(url);
      } else {
        setHasError(true);
      }
    });

    return () => {
      active = false;
    };
  }, [isNearViewport, storagePath, directUrl, imageUpdatedAt]);

  const handleImgError = async () => {
    // If directUrl failed (e.g., expired token) and we have storagePath, try resolving fresh URL once
    if (storagePath && resolvedSrc === directUrl) {
      const freshUrl = await resolveStorageDownloadUrl(storagePath, `${imageUpdatedAt || ''}-retry`);
      if (freshUrl && freshUrl !== resolvedSrc) {
        setResolvedSrc(freshUrl);
        return;
      }
    }
    setHasError(true);
  };

  const hasSource = Boolean(storagePath || directUrl);

  return (
    <div ref={containerRef} className={containerClassName}>
      {!hasSource || hasError || !isNearViewport || !resolvedSrc ? (
        fallback ?? <Package className="w-5 h-5 text-slate-400 opacity-70" />
      ) : (
        <img
          src={resolvedSrc}
          alt={alt}
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          onError={handleImgError}
          className={className}
        />
      )}
    </div>
  );
};
