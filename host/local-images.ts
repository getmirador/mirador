import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import { MAX_IMAGE_BYTES } from "./images.ts";

const ascii = (text: string) => [...text].map((character) => character.charCodeAt(0));

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);

const signatures: [mimeType: string, matches: (header: Uint8Array) => boolean][] = [
  ["image/png", (header) => startsWith(header, [0x89, ...ascii("PNG\r\n"), 0x1a, 0x0a])],
  ["image/jpeg", (header) => startsWith(header, [0xff, 0xd8, 0xff])],
  ["image/gif", (header) => startsWith(header, ascii("GIF87a")) || startsWith(header, ascii("GIF89a"))],
  ["image/webp", (header) => startsWith(header, ascii("RIFF")) && startsWith(header, ascii("WEBP"), 8)],
];

export const imageTypeOf = (header: Uint8Array) => signatures.find(([, matches]) => matches(header))?.[0] ?? null;

const READ_WITHOUT_FOLLOWING = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const isWithin = (root: string, candidate: string) => candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);

const IMAGE_HEADER_BYTES = 12;

interface OpenedImage {
  handle: FileHandle;
  size: number;
  writtenAtNs: bigint;
}

interface ImagePlace {
  allowedRoots?: string[];
}

/** What `read` makes of a file small enough for an image, opened without following symlinks or blocking on FIFOs, and checked to be the one at its path. */
async function fromImageFile<T>(path: string, { allowedRoots }: ImagePlace, read: (opened: OpenedImage) => Promise<T | null>): Promise<T | null> {
  if (!isAbsolute(path)) return null;
  const realFile = await realpath(path).catch(() => null);
  if (!realFile) return null;
  if (allowedRoots) {
    const realRoots = (await Promise.all(allowedRoots.map((root) => realpath(root).catch(() => null)))).filter((root): root is string => root !== null);
    if (!realRoots.some((root) => isWithin(root, realFile))) return null;
  }
  const before = await lstat(realFile).catch(() => null);
  if (!before?.isFile() || before.size > MAX_IMAGE_BYTES) return null;
  const handle = await open(realFile, READ_WITHOUT_FOLLOWING).catch(() => null);
  if (!handle) return null;
  try {
    const opened = await handle.stat({ bigint: true });
    const [pathNow, there] = await Promise.all([realpath(realFile).catch(() => null), lstat(realFile, { bigint: true }).catch(() => null)]);
    if (!opened.isFile() || Number(opened.size) > MAX_IMAGE_BYTES || pathNow !== realFile || there?.ino !== opened.ino || there.dev !== opened.dev) return null;
    return await read({ handle, size: Number(opened.size), writtenAtNs: opened.mtimeNs });
  } finally {
    await handle.close();
  }
}

async function firstBytes({ handle }: OpenedImage, count: number) {
  const bytes = new Uint8Array(new ArrayBuffer(count));
  let offset = 0;
  while (offset < count) {
    const { bytesRead } = await handle.read(bytes, offset, count - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === count ? bytes : bytes.slice(0, offset);
}

/** An image file read whole from one verified descriptor, so header sniffing and response bytes cannot diverge via TOCTOU swaps. */
export function localImage(path: string, place: ImagePlace = {}): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string } | null> {
  return fromImageFile(path, place, async (opened) => {
    const bytes = await firstBytes(opened, opened.size);
    const mimeType = imageTypeOf(bytes.subarray(0, IMAGE_HEADER_BYTES));
    return mimeType ? { bytes, mimeType } : null;
  });
}

/** Another text each time the image file is written, or null for a file `localImage` would not read as an image. */
export function localImageVersion(path: string, place: ImagePlace = {}): Promise<string | null> {
  return fromImageFile(path, place, async (opened) => (imageTypeOf(await firstBytes(opened, IMAGE_HEADER_BYTES)) ? `${opened.writtenAtNs}-${opened.size}` : null));
}
