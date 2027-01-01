/**
 * Raster image types we accept for upload, identified by their magic bytes.
 *
 * The browser-declared (or caller-declared) content type is never trusted:
 * the stored type comes from the file's own bytes. SVG is deliberately NOT
 * accepted — it can carry script, and uploaded images are served from the
 * site's own origin (OPE-2035).
 */
export const UPLOAD_IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
} as const;

export type UploadImageType = keyof typeof UPLOAD_IMAGE_TYPES;

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  return sig.every((b, i) => bytes[offset + i] === b);
}

const ascii = (s: string) => Array.from(s, (ch) => ch.charCodeAt(0));

/** Return the image type the bytes really are, or null if not an accepted raster type. */
export function sniffImageType(bytes: Uint8Array): UploadImageType | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'image/webp';
  return null;
}
