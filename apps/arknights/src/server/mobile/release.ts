import { verify } from "node:crypto";
import { checkManifest, verifyApk } from "./apk.ts";

export const UI = "RIIC-Mobile.ui";
export const UI_LIMIT = 512 * 1024;
export const APK_LIMIT = 64 * 1024 * 1024;
export const apkName = (version: string) => "RIIC-Mobile-v" + version + ".apk";

export function isVersion(value: string) {
  return value.length <= 32 && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(value);
}

export function compareVersions(a: string, b: string) {
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i].length - right[i].length || (left[i] < right[i] ? -1 : 1);
  }
  return 0;
}

// Mirrors the Android UiBundle v1 reader. Authenticate before interpreting any
// fields. Both assets must be signed by the publisher pinned in verifyApk.
const domain = Buffer.from("autos.riic.lite\0mobile-ui\0v1\0");
export function verifyRelease(version: string, apk: Buffer, ui: Buffer) {
  if (!isVersion(version) || apk.length > APK_LIMIT || ui.length > UI_LIMIT || ui.length <= 384) {
    throw new Error("Invalid release size or tag");
  }
  const key = verifyApk(apk);
  const body = ui.subarray(0, -384);
  if (!verify("RSA-SHA256", body, key, ui.subarray(-384)) || !body.subarray(0, domain.length).equals(domain)) {
    throw new Error("Invalid UI signature or protocol");
  }
  const code = body.readInt32BE(domain.length);
  const minimum = body.readInt32BE(domain.length + 4);
  let offset = domain.length + 8;
  function text(limit: number) {
    const size = body.readInt32BE(offset);
    offset += 4;
    if (size <= 0 || size > limit || offset + size > body.length) throw new Error("Invalid UI length");
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body.subarray(offset, offset + size));
    offset += size;
    if (!value.trim() || value.includes("\0")) throw new Error("Invalid UI text");
    return value;
  }
  if (minimum < 1 || minimum > code || text(32) !== version) throw new Error("UI version mismatch");
  text(UI_LIMIT);
  text(UI_LIMIT);
  if (offset !== body.length) throw new Error("Trailing UI bytes");
  checkManifest(apk, version, code);
  return code;
}
