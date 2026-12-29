import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export function usableRewindImage(part) {
  return typeof part?.data === "string" && Boolean(part.data) && part.data.length <= 32 * 1024 * 1024
    && /^[A-Za-z0-9+/]+={0,2}$/u.test(part.data)
    && ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(part.mimeType);
}

export function claudeRewindImageContent(record) {
  const content = Array.isArray(record?.message?.content) ? record.message.content : [];
  return content.flatMap((part) => part?.type === "image"
    ? [{ type: "image", data: part.source?.data, mimeType: part.source?.media_type }]
    : []);
}

export function rewindImageFilesForContent(images, imageCacheDir) {
  return images.flatMap((part) => {
    const extension = ({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" })[part.mimeType];
    return usableRewindImage(part) && extension
      ? [{ path: resolve(imageCacheDir, `${randomUUID().replaceAll("-", "")}${extension}`) }]
      : [];
  });
}

export function rewindImageFilesForMimeTypes(mimeTypes, imageCacheDir) {
  return mimeTypes.flatMap((mimeType) => {
    const extension = ({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" })[mimeType];
    return extension ? [{ path: resolve(imageCacheDir, `${randomUUID().replaceAll("-", "")}${extension}`) }] : [];
  });
}

export async function materializeRewindImageFiles(images, files, { imageCacheDir, temporaryImageTtlMs = 120_000 } = {}) {
  if (!files.length) return;
  let cacheReady = false;
  try {
    try { await mkdir(imageCacheDir, { mode: 0o700 }); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
    const directory = await lstat(imageCacheDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()
      || (typeof process.getuid === "function" && directory.uid !== process.getuid())) throw new Error("rewind image cache is not private");
    await chmod(imageCacheDir, 0o700);
    cacheReady = true;
  } catch {}
  if (cacheReady) for (let index = 0; index < files.length; index++) {
    try {
      await writeFile(files[index].path, Buffer.from(images[index].data, "base64"), { flag: "wx", mode: 0o600 });
      const timer = setTimeout(() => unlink(files[index].path).catch(() => {}), temporaryImageTtlMs);
      timer.unref?.();
    } catch (error) {
      if (error?.code !== "EEXIST") await unlink(files[index].path).catch(() => {});
    }
  }
}
