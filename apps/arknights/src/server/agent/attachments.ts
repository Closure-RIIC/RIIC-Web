import sharp, { type Metadata } from "sharp";
import { DEFAULT_AGENT_IMAGE_LIMITS, imageDataUrlLimit, type AgentImageLimits } from "../../agent-image-limits.ts";
import {
  isAllowedAttachmentMediaType,
  isImageAttachmentMediaType,
  resolveAttachmentMediaType,
  MAX_AGENT_ATTACHMENT_BYTES,
  MAX_AGENT_IMAGE_DIMENSION,
  type AgentImageMediaType,
  type AgentTextMediaType,
} from "../../agent-attachments.ts";

export const MAX_ATTACHMENT_TEXT_CHARS = 120_000;
export const MAX_TOTAL_ATTACHMENT_TEXT_CHARS = 200_000;

const SHARP_FORMAT_TO_MIME: Record<string, AgentImageMediaType> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

const UNSUPPORTED_ATTACHMENT_MESSAGE = "仅支持 PNG、JPEG、WebP 图片和 TXT、Markdown、JSON、CSV 文本文件。";

export class AgentAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentAttachmentError";
  }
}

export function decodeCanonicalBase64(base64: string, maxBytes: number): Buffer {
  const buffer = Buffer.from(base64, "base64");
  if (buffer.byteLength > maxBytes) throw new AgentAttachmentError("附件过大，请压缩后重试。");
  // Buffer's decoder is permissive. Round-trip once to require canonical Base64.
  if (buffer.toString("base64") !== base64) {
    throw new AgentAttachmentError("附件编码格式无效，请重新上传。");
  }
  return buffer;
}

export function sanitizeAttachmentFilename(filename?: string): string {
  let out = "";
  for (const ch of filename ?? "") {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || ch === "[" || ch === "]" || ch === "<" || ch === ">") {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 100);
}

/** Validate and normalize PNG/JPEG/WebP images with sharp: real format, configured pixel and byte limits, static, strip EXIF, <=2048px. */
export async function normalizeImageAttachment(
  buffer: Buffer,
  mediaType: AgentImageMediaType,
  { maxImageBytes, maxImagePixels }: AgentImageLimits = DEFAULT_AGENT_IMAGE_LIMITS,
): Promise<{ mediaType: AgentImageMediaType; url: string }> {
  if (buffer.byteLength === 0 || buffer.byteLength > maxImageBytes) {
    throw new AgentAttachmentError("图片附件大小无效或超过大小限制。");
  }
  let metadata: Metadata;
  try {
    metadata = await sharp(buffer, {
      failOn: "error",
      limitInputPixels: maxImagePixels,
      animated: false,
    }).metadata();
  } catch {
    throw new AgentAttachmentError("图片无法读取或分辨率超限，请重新导出后上传。");
  }

  const detectedMime = metadata.format ? SHARP_FORMAT_TO_MIME[metadata.format] : undefined;
  if (detectedMime !== mediaType) {
    throw new AgentAttachmentError("图片无法读取，实际格式与声明类型不匹配，请使用标准 PNG、JPEG 或 WebP 图片。");
  }
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width <= 0 || height <= 0 || width * height > maxImagePixels) {
    throw new AgentAttachmentError("图片无法读取或分辨率超限。");
  }
  if ((metadata.pages ?? 1) !== 1) {
    throw new AgentAttachmentError("暂不支持动图，请上传静态 PNG、JPEG 或 WebP 图片。");
  }

  try {
    const base = () =>
      sharp(buffer, {
        failOn: "error",
        limitInputPixels: maxImagePixels,
        animated: false,
      })
        .rotate()
        .resize({
          width: MAX_AGENT_IMAGE_DIMENSION,
          height: MAX_AGENT_IMAGE_DIMENSION,
          fit: "inside",
          withoutEnlargement: true,
        });

    let outMime: AgentImageMediaType = mediaType;
    let outBuffer: Buffer;
    if (mediaType === "image/png") {
      outBuffer = await base().png({ compressionLevel: 9 }).toBuffer();
      if (outBuffer.byteLength > maxImageBytes) {
        outMime = "image/webp";
        outBuffer = await base().webp({ quality: 82 }).toBuffer();
      }
    } else if (mediaType === "image/webp") {
      outBuffer = await base().webp({ quality: 86 }).toBuffer();
    } else {
      outBuffer = await base().jpeg({ quality: 86 }).toBuffer();
    }

    if (outBuffer.byteLength === 0 || outBuffer.byteLength > maxImageBytes) {
      throw new AgentAttachmentError("图片规范化后仍超过大小限制，请压缩后重试。");
    }
    return {
      mediaType: outMime,
      url: `data:${outMime};base64,${outBuffer.toString("base64")}`,
    };
  } catch (error) {
    if (error instanceof AgentAttachmentError) throw error;
    throw new AgentAttachmentError("图片处理失败，请更换图片后重试。");
  }
}

/** Decode strict UTF-8 text attachments (TXT/Markdown/JSON/CSV), rejecting NUL-byte binaries. */
export function extractPlainTextAttachment(buffer: Buffer): string {
  if (buffer.byteLength > MAX_AGENT_ATTACHMENT_BYTES) {
    throw new AgentAttachmentError("文本附件超过 8 MB 限制。");
  }
  if (buffer.includes(0)) {
    throw new AgentAttachmentError("文本附件包含非法二进制内容，请上传纯文本文件。");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new AgentAttachmentError("文本附件编码不是有效的 UTF-8，请转换为 UTF-8 后重试。");
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.length > MAX_ATTACHMENT_TEXT_CHARS) {
    throw new AgentAttachmentError(`单个文档内容超过 ${MAX_ATTACHMENT_TEXT_CHARS} 字符上限，请精简后重试。`);
  }
  return text;
}

export type ProcessedAttachment =
  | { kind: "image"; mediaType: AgentImageMediaType; url: string }
  | { kind: "text"; mediaType: AgentTextMediaType; text: string };

/** Validate and convert an untrusted client file UI part into either a safe normalized image or extracted text. */
export async function processInboundAttachment(part: {
  url?: unknown;
  mediaType?: unknown;
  filename?: unknown;
}, limits: AgentImageLimits = DEFAULT_AGENT_IMAGE_LIMITS): Promise<ProcessedAttachment> {
  const filename = typeof part.filename === "string" ? part.filename : undefined;
  const declaredMediaType = typeof part.mediaType === "string" ? part.mediaType : "";
  const maxBytes = isImageAttachmentMediaType(declaredMediaType) ? limits.maxImageBytes : MAX_AGENT_ATTACHMENT_BYTES;
  if (typeof part.url !== "string" || part.url.length > imageDataUrlLimit(maxBytes)) {
    throw new AgentAttachmentError("附件过大，请压缩后重试。");
  }
  const prefix = `data:${declaredMediaType};base64,`;
  if (!isAllowedAttachmentMediaType(declaredMediaType)
    || !resolveAttachmentMediaType(filename, declaredMediaType)
    || !part.url.startsWith(prefix)) {
    throw new AgentAttachmentError(UNSUPPORTED_ATTACHMENT_MESSAGE);
  }
  const buffer = decodeCanonicalBase64(part.url.slice(prefix.length), maxBytes);
  if (isImageAttachmentMediaType(declaredMediaType)) {
    const normalized = await normalizeImageAttachment(buffer, declaredMediaType, limits);
    return { kind: "image", ...normalized };
  }
  const rawText = extractPlainTextAttachment(buffer);
  const safeName = sanitizeAttachmentFilename(filename);
  const text = safeName ? `[附件: ${safeName}]\n${rawText}` : rawText;
  return { kind: "text", mediaType: declaredMediaType, text };
}
