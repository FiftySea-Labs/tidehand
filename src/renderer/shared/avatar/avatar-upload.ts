import { invoke } from '../../app/host';
import { seedAvatarImageCache } from './avatar-image-cache';

export const MAX_AVATAR_BYTES = 128 * 1024;
export const AVATAR_OUTPUT_PX = 256;

export interface AvatarCropTransform {
  zoom: number;
  /** Normalized horizontal pan in [-1, 1], relative to available slack. */
  offsetX: number;
  /** Normalized vertical pan in [-1, 1], relative to available slack. */
  offsetY: number;
}

export interface UploadedAvatarAsset {
  assetId: string;
  mimeType: string;
  bytes: number;
}

export function loadAvatarImageFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (img.naturalWidth < 1 || img.naturalHeight < 1) {
        reject(new Error('AVATAR_LOAD_FAILED'));
        return;
      }
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('AVATAR_LOAD_FAILED'));
    };
    img.src = url;
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function encodeCanvasCandidate(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number,
): { mimeType: string; dataBase64: string; bytes: number } | undefined {
  const dataUrl = canvas.toDataURL(mimeType, quality);
  const prefix = `data:${mimeType};base64,`;
  if (!dataUrl.startsWith(prefix)) return undefined;
  const dataBase64 = dataUrl.slice(prefix.length);
  const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((dataBase64.length * 3) / 4) - padding;
  return { mimeType, dataBase64, bytes };
}

/**
 * Renders a 1:1 256x256 avatar crop and encodes it under the 128 KB ceiling,
 * preferring static WebP with stepped quality fallbacks.
 */
export function encodeCroppedAvatar(
  image: HTMLImageElement,
  crop: AvatarCropTransform,
): { mimeType: string; dataBase64: string; bytes: number } {
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_OUTPUT_PX;
  canvas.height = AVATAR_OUTPUT_PX;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('AVATAR_LOAD_FAILED');

  const zoom = clamp(crop.zoom, 1, 2.5);
  const nw = image.naturalWidth;
  const nh = image.naturalHeight;
  const baseScale = Math.max(AVATAR_OUTPUT_PX / nw, AVATAR_OUTPUT_PX / nh);
  const drawW = nw * baseScale * zoom;
  const drawH = nh * baseScale * zoom;
  const maxPanX = Math.max(0, (drawW - AVATAR_OUTPUT_PX) / 2);
  const maxPanY = Math.max(0, (drawH - AVATAR_OUTPUT_PX) / 2);
  const dx = (AVATAR_OUTPUT_PX - drawW) / 2 + clamp(crop.offsetX, -1, 1) * maxPanX;
  const dy = (AVATAR_OUTPUT_PX - drawH) / 2 + clamp(crop.offsetY, -1, 1) * maxPanY;

  ctx.clearRect(0, 0, AVATAR_OUTPUT_PX, AVATAR_OUTPUT_PX);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, dx, dy, drawW, drawH);

  const attempts: Array<{ mimeType: 'image/webp' | 'image/jpeg'; quality: number }> = [
    { mimeType: 'image/webp', quality: 0.86 },
    { mimeType: 'image/webp', quality: 0.78 },
    { mimeType: 'image/webp', quality: 0.7 },
    { mimeType: 'image/webp', quality: 0.56 },
    { mimeType: 'image/jpeg', quality: 0.82 },
    { mimeType: 'image/jpeg', quality: 0.7 },
    { mimeType: 'image/jpeg', quality: 0.56 },
  ];

  for (const attempt of attempts) {
    const candidate = encodeCanvasCandidate(canvas, attempt.mimeType, attempt.quality);
    if (candidate && candidate.bytes > 0 && candidate.bytes <= MAX_AVATAR_BYTES) {
      return candidate;
    }
  }

  throw new Error('AVATAR_TOO_LARGE');
}

export async function uploadCroppedAvatar(
  image: HTMLImageElement,
  crop: AvatarCropTransform,
): Promise<UploadedAvatarAsset> {
  const encoded = encodeCroppedAvatar(image, crop);
  const uploaded = await invoke<UploadedAvatarAsset>('avatars.upload', {
    dataBase64: encoded.dataBase64,
    mimeType: encoded.mimeType,
  });
  seedAvatarImageCache(uploaded.assetId, uploaded.mimeType, encoded.dataBase64);
  return uploaded;
}
