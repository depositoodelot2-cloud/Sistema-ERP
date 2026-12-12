export const IMAGE_LIMITS = {
  MAX_ORIGINAL_BYTES: 10 * 1024 * 1024, // 10 MB limit for raw uploaded file
  THUMB_MAX_DIM: 100,
  THUMB_TARGET_QUALITY: 0.75,
  THUMB_MAX_BYTES: 15 * 1024, // 15 KB
  PRINCIPAL_MAX_DIM: 400,
  PRINCIPAL_TARGET_QUALITY: 0.8,
  PRINCIPAL_MAX_BYTES: 60 * 1024, // 60 KB
} as const;

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
]);

export interface ProcessedProductImages {
  thumbBlob: Blob;
  principalBlob: Blob;
  thumbWidth: number;
  thumbHeight: number;
  principalWidth: number;
  principalHeight: number;
  originalBytes: number;
  thumbBytes: number;
  principalBytes: number;
}

export function validateProductImageFile(file: File): void {
  if (!file) {
    throw new Error('Nenhum arquivo de imagem selecionado.');
  }
  if (file.type && !ALLOWED_IMAGE_MIME_TYPES.has(file.type.toLowerCase())) {
    throw new Error('Formato de imagem inválido. Envie JPG, PNG, WebP ou GIF.');
  }
  if (file.size <= 0) {
    throw new Error('O arquivo de imagem está vazio.');
  }
  if (file.size > IMAGE_LIMITS.MAX_ORIGINAL_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    throw new Error(`Imagem muito grande (${mb} MB). Limite máximo: 10 MB.`);
  }
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl.length;
  const base64 = dataUrl.slice(commaIdx + 1);
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Não foi possível decodificar a imagem selecionada.'));
    img.src = src;
  });
}

function computeProportionalSize(
  naturalWidth: number,
  naturalHeight: number,
  maxDimension: number
): { width: number; height: number } {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  // Never upscale if image is already smaller than maxDimension
  const scale = Math.min(1, maxDimension / Math.max(safeW, safeH));
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Falha ao converter imagem para WebP.'));
        }
      },
      mimeType,
      quality
    );
  });
}

async function renderWebPVariant(
  img: HTMLImageElement,
  maxDimension: number,
  initialQuality: number,
  maxTargetBytes: number
): Promise<{ blob: Blob; width: number; height: number }> {
  const { width, height } = computeProportionalSize(
    img.naturalWidth || img.width,
    img.naturalHeight || img.height,
    maxDimension
  );

  // Drawing onto a clean canvas strips EXIF / GPS / camera metadata automatically
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Contexto gráfico indisponível para processamento da imagem.');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  let quality = initialQuality;
  let blob = await canvasToBlob(canvas, 'image/webp', quality);

  // Adaptive compression pass if file exceeds target byte budget
  while (blob.size > maxTargetBytes && quality > 0.45) {
    quality = Math.max(0.45, Number((quality - 0.08).toFixed(2)));
    const nextBlob = await canvasToBlob(canvas, 'image/webp', quality);
    if (nextBlob.size < blob.size) {
      blob = nextBlob;
    } else {
      break;
    }
  }

  return { blob, width, height };
}

/**
 * Processes an uploaded File or Data URL into standardized, metadata-free WebP
 * thumb (100x100, ~75%, <=15KB) and principal (400x400, ~80%, 20-60KB) blobs.
 */
export async function processProductImageSource(
  source: File | string
): Promise<ProcessedProductImages> {
  let objectUrl: string | null = null;
  let originalBytes = 0;

  try {
    let imageSrc: string;
    if (typeof source === 'string') {
      imageSrc = source;
      originalBytes = source.startsWith('data:') ? estimateDataUrlBytes(source) : source.length;
    } else {
      validateProductImageFile(source);
      originalBytes = source.size;
      objectUrl = URL.createObjectURL(source);
      imageSrc = objectUrl;
    }

    const img = await loadImageElement(imageSrc);

    const [thumbResult, principalResult] = await Promise.all([
      renderWebPVariant(
        img,
        IMAGE_LIMITS.THUMB_MAX_DIM,
        IMAGE_LIMITS.THUMB_TARGET_QUALITY,
        IMAGE_LIMITS.THUMB_MAX_BYTES
      ),
      renderWebPVariant(
        img,
        IMAGE_LIMITS.PRINCIPAL_MAX_DIM,
        IMAGE_LIMITS.PRINCIPAL_TARGET_QUALITY,
        IMAGE_LIMITS.PRINCIPAL_MAX_BYTES
      ),
    ]);

    return {
      thumbBlob: thumbResult.blob,
      principalBlob: principalResult.blob,
      thumbWidth: thumbResult.width,
      thumbHeight: thumbResult.height,
      principalWidth: principalResult.width,
      principalHeight: principalResult.height,
      originalBytes,
      thumbBytes: thumbResult.blob.size,
      principalBytes: principalResult.blob.size,
    };
  } finally {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Falha ao ler imagem processada.'));
    reader.readAsDataURL(blob);
  });
}
