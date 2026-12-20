import type { FileUIPart, UIMessage } from "ai";

import { AGENT_TEXT_ATTACHMENT_BYTES, DEFAULT_AGENT_IMAGE_LIMITS, imageDataUrlLimit } from "./agent-image-limits.ts";

export const MAX_AGENT_ATTACHMENT_BYTES = AGENT_TEXT_ATTACHMENT_BYTES;
export const MAX_AGENT_IMAGE_DIMENSION = 2048;

export const AGENT_IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const AGENT_TEXT_MEDIA_TYPES = ["text/plain", "text/markdown", "application/json", "text/csv"] as const;
export const AGENT_ALLOWED_MEDIA_TYPES = [...AGENT_IMAGE_MEDIA_TYPES, ...AGENT_TEXT_MEDIA_TYPES] as const;

export type AgentImageMediaType = (typeof AGENT_IMAGE_MEDIA_TYPES)[number];
export type AgentTextMediaType = (typeof AGENT_TEXT_MEDIA_TYPES)[number];
export type AgentAttachmentMediaType = (typeof AGENT_ALLOWED_MEDIA_TYPES)[number];

const EXTENSION_MEDIA_TYPES: Record<string, AgentAttachmentMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};

export const AGENT_ATTACHMENT_ACCEPT = [...Object.keys(EXTENSION_MEDIA_TYPES), ...AGENT_ALLOWED_MEDIA_TYPES].join(",");

const PRE_RESIZE_TRIGGER_BYTES = 1_200_000;
const PNG_KEEP_MAX_BYTES = 1_800_000;
const IMAGE_COMPRESS_QUALITY = 0.86;

export function isImageAttachmentMediaType(mediaType: string): mediaType is AgentImageMediaType {
  return (AGENT_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType);
}

export function isAllowedAttachmentMediaType(mediaType: string): mediaType is AgentAttachmentMediaType {
  return (AGENT_ALLOWED_MEDIA_TYPES as readonly string[]).includes(mediaType);
}

function normalizeRawMime(mediaType?: string): string {
  const base = (mediaType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  if (base === "text/x-markdown") return "text/markdown";
  if (base === "application/csv") return "text/csv";
  return base;
}

function isMimeCompatibleWithExpected(rawMime: string, expected: AgentAttachmentMediaType): boolean {
  if (!rawMime || rawMime === "application/octet-stream") return true;
  if (rawMime === expected) return true;
  if (isImageAttachmentMediaType(expected)) return rawMime.startsWith("image/");
  if (expected === "text/csv") {
    return rawMime === "text/plain" || rawMime === "application/vnd.ms-excel";
  }
  return rawMime.startsWith("text/");
}

/** Resolve browser MIME differences while rejecting unsupported file extensions. */
export function resolveAttachmentMediaType(filename?: string, mediaType?: string): AgentAttachmentMediaType | null {
  const rawMime = normalizeRawMime(mediaType);
  const name = filename?.trim().toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot !== -1) {
    const mapped = EXTENSION_MEDIA_TYPES[name.slice(dot)];
    if (!mapped) return null;
    return isMimeCompatibleWithExpected(rawMime, mapped) ? mapped : null;
  }
  return isAllowedAttachmentMediaType(rawMime) ? rawMime : null;
}

// Older local conversations may only identify an image by its filename.
export function isImagePart(part: UIMessage["parts"][number]): part is FileUIPart {
  return part.type === "file" && (part.mediaType.startsWith("image/") ||
    resolveAttachmentMediaType(part.filename, part.mediaType)?.startsWith("image/") === true);
}

export class AgentAttachmentClientError extends Error {
  readonly code: "unsupported" | "too_large" | "read_failed";
  readonly filename: string;
  readonly maxBytes: number;
  constructor(code: AgentAttachmentClientError["code"], filename: string, maxBytes = MAX_AGENT_ATTACHMENT_BYTES) {
    super(`${code}: ${filename}`);
    this.name = "AgentAttachmentClientError";
    this.code = code;
    this.filename = filename;
    this.maxBytes = maxBytes;
  }
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("FileReader failed"));
    reader.onload = () => {
      const value = typeof reader.result === "string" ? reader.result : "";
      const comma = value.indexOf(",");
      if (comma < 0) {
        reject(new Error("Invalid DataURL"));
        return;
      }
      resolve(value.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function maybeResizeBrowserImage(
  file: File,
  mediaType: AgentImageMediaType,
  maxBytes: number,
): Promise<{ blob: Blob; mediaType: AgentImageMediaType }> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return { blob: file, mediaType };
  }
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    if (width <= 0 || height <= 0) return { blob: file, mediaType };
    const longest = Math.max(width, height);
    const needsResize = longest > MAX_AGENT_IMAGE_DIMENSION;
    const needsCompress = file.size > PRE_RESIZE_TRIGGER_BYTES;
    if (!needsResize && !needsCompress) return { blob: file, mediaType };

    const scale = needsResize ? MAX_AGENT_IMAGE_DIMENSION / longest : 1;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { blob: file, mediaType };
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const candidates: Array<{ mime: AgentImageMediaType; quality?: number; maxBytes?: number }> =
      mediaType === "image/png"
        ? [
            { mime: "image/png", maxBytes: PNG_KEEP_MAX_BYTES },
            { mime: "image/webp", quality: IMAGE_COMPRESS_QUALITY },
            { mime: "image/jpeg", quality: IMAGE_COMPRESS_QUALITY },
          ]
        : mediaType === "image/webp"
          ? [
              { mime: "image/webp", quality: IMAGE_COMPRESS_QUALITY },
              { mime: "image/jpeg", quality: IMAGE_COMPRESS_QUALITY },
            ]
          : [{ mime: "image/jpeg", quality: IMAGE_COMPRESS_QUALITY }];

    for (const candidate of candidates) {
      const encoded = await canvasToBlob(canvas, candidate.mime, candidate.quality);
      if (!encoded || encoded.size === 0 || encoded.size > maxBytes) continue;
      if (encoded.type && normalizeRawMime(encoded.type) !== candidate.mime) continue;
      if (candidate.maxBytes && encoded.size > candidate.maxBytes) continue;
      if (!needsResize && encoded.size >= file.size) continue;
      return { blob: encoded, mediaType: candidate.mime };
    }
    return { blob: file, mediaType };
  } catch {
    return { blob: file, mediaType };
  } finally {
    bitmap?.close();
  }
}

/** Validate, pre-resize large images in the browser, and build normalized FileUIParts. */
export async function prepareAttachmentFiles(files: readonly File[], maxImageBytes = DEFAULT_AGENT_IMAGE_LIMITS.maxImageBytes): Promise<FileUIPart[]> {
  const parts: FileUIPart[] = [];
  for (const file of files) {
    const resolved = resolveAttachmentMediaType(file.name, file.type);
    if (!resolved) throw new AgentAttachmentClientError("unsupported", file.name);
    const maxBytes = isImageAttachmentMediaType(resolved) ? maxImageBytes : MAX_AGENT_ATTACHMENT_BYTES;
    if (file.size > maxBytes) throw new AgentAttachmentClientError("too_large", file.name, maxBytes);
    try {
      let blob: Blob = file;
      let mediaType: AgentAttachmentMediaType = resolved;
      if (isImageAttachmentMediaType(resolved)) {
        const processed = await maybeResizeBrowserImage(file, resolved, maxBytes);
        blob = processed.blob;
        mediaType = processed.mediaType;
      }
      if (blob.size > maxBytes) {
        throw new AgentAttachmentClientError("too_large", file.name, maxBytes);
      }
      const base64 = await readBlobAsBase64(blob);
      const url = `data:${mediaType};base64,${base64}`;
      if (url.length > imageDataUrlLimit(maxBytes)) {
        throw new AgentAttachmentClientError("too_large", file.name, maxBytes);
      }
      parts.push({
        type: "file",
        mediaType,
        url,
        ...(file.name ? { filename: file.name } : {}),
      });
    } catch (error) {
      if (error instanceof AgentAttachmentClientError) throw error;
      throw new AgentAttachmentClientError("read_failed", file.name);
    }
  }
  return parts;
}
