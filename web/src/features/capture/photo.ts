import { env, isDevAuth } from '@/lib/env';
import { MEAL_PHOTOS_BUCKET, supabase } from '@/lib/supabase';
import { uuid } from '@/lib/uuid';

/** M1 design §3.8: longest edge 1024 px, JPEG quality 0.8, EXIF orientation applied, metadata stripped. */
export const MAX_EDGE = 1024;
export const JPEG_QUALITY = 0.8;

export function fitWithin(width: number, height: number, maxEdge = MAX_EDGE) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

async function decode(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      // Applies EXIF orientation so portrait phone photos are upright.
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      /* fall through (older Safari / unsupported format) */
    }
  }
  // Fallback: modern browsers also apply EXIF orientation to <img> by default.
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Resize and re-encode a photo. Drawing to a canvas and re-encoding drops
 * all EXIF metadata (including GPS location).
 */
export async function resizePhoto(file: Blob): Promise<Blob> {
  const source = await decode(file);
  const w = 'naturalWidth' in source ? source.naturalWidth : source.width;
  const h = 'naturalHeight' in source ? source.naturalHeight : source.height;
  const size = fitWithin(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  ctx.drawImage(source, 0, 0, size.width, size.height);
  if ('close' in source) source.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode photo'))),
      'image/jpeg',
      JPEG_QUALITY,
    ),
  );
}

/**
 * Dev auth mode has no Google session, so storage RLS would reject the upload.
 * Against a local Supabase stack, sign in as the seeded dev user with its
 * local-only password (supabase/seed.sql) so photos really upload and the
 * backend can analyze them. Returns false when that is not possible (MSW mock
 * mode or no anon key), in which case the caller falls back to a fake path.
 */
async function ensureDevStorageSession(): Promise<boolean> {
  if (env.apiMock || !env.supabaseAnonKey) return false;
  const { data } = await supabase.auth.getSession();
  if (data.session?.user.email === env.devUserEmail) return true;
  const { error } = await supabase.auth.signInWithPassword({
    email: env.devUserEmail,
    password: env.devUserPassword,
  });
  if (error) {
    console.warn('[dev] could not sign in to local Supabase; photo upload skipped:', error.message);
    return false;
  }
  return true;
}

/**
 * Upload to the private `meal-photos` bucket at `{userId}/{uuid}.jpg` and
 * return the storage path for POST /meals/analyze.
 *
 * In dev auth mode the upload uses the seeded dev user's local session. If no
 * local session is possible (MSW mocks), the upload is skipped and a fake path
 * in the dev user's folder is returned; fixture mode and the mocks accept it.
 */
export async function uploadMealPhoto(blob: Blob, userId: string): Promise<string> {
  const path = `${userId}/${uuid()}.jpg`;
  if (isDevAuth && !(await ensureDevStorageSession())) return path;
  const { error } = await supabase.storage
    .from(MEAL_PHOTOS_BUCKET)
    .upload(path, blob, { contentType: 'image/jpeg', upsert: false });
  if (error) throw error;
  return path;
}
