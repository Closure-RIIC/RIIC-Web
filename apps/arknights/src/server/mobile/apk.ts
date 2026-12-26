import { createHash, verify, X509Certificate, type KeyObject } from "node:crypto";
import { inflateRawSync } from "node:zlib";

// Only the RIIC-Mobile build profile: one pinned signer, v2 and v3,
// SHA256withRSA, no ZIP64/comment. Reject other profiles.
// https://source.android.com/docs/security/features/apksigning/v2
// https://source.android.com/docs/security/features/apksigning/v3
const CERTIFICATE_SHA256 = "6685efa51a38340afce75e7530e871544ac2c66ed0fc80f217e34d9e81968c44";
const V2 = 0x7109871a;
const V3 = 0xf05368c0;
const PADDING = 0x42726577;

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error("Invalid RIIC-Mobile APK");
}

// Every length is bounded by the enclosing block, including nested fields.
class Fields {
  data: Buffer;

  constructor(data: Buffer) {
    this.data = data;
  }

  take(size: number) {
    check(size >= 0 && size <= this.data.length);
    const part = this.data.subarray(0, size);
    this.data = this.data.subarray(size);
    return part;
  }

  field() {
    return this.take(this.take(4).readUInt32LE());
  }

  only() {
    const field = this.field();
    check(this.data.length === 0);
    return field;
  }
}

function sha256Record(sequence: Buffer) {
  const record = new Fields(new Fields(sequence).only());
  check(record.take(4).readUInt32LE() === 0x0103);
  return record.only();
}

function verifySigner(block: Buffer, v3: boolean, contentDigest: Buffer): KeyObject {
  const signers = new Fields(new Fields(block).only());
  const signer = new Fields(signers.only());
  const signed = signer.field();
  const sdk = signer.take(v3 ? 8 : 0);
  const signature = sha256Record(signer.field());
  const keyBytes = signer.only();
  const fields = new Fields(signed);
  const digest = sha256Record(fields.field());
  const certificate = new Fields(fields.field()).only();
  check(createHash("sha256").update(certificate).digest("hex") === CERTIFICATE_SHA256);
  const key = new X509Certificate(certificate).publicKey;
  check(keyBytes.equals(key.export({ format: "der", type: "spki" })));
  check(verify("RSA-SHA256", signed, key, signature) && digest.equals(contentDigest));
  if (v3) {
    check(fields.take(8).equals(sdk) && sdk.readUInt32LE() <= 28 && sdk.readUInt32LE(4) === 0x7fffffff);
  }
  return key;
}

function prefix(tag: number, count: number) {
  const header = Buffer.alloc(5, tag);
  header.writeUInt32LE(count, 1);
  return header;
}

function apkDigest(sections: Buffer[]) {
  const chunks: Buffer[] = [];
  const size = 1024 * 1024;
  for (const section of sections) {
    for (let start = 0; start < section.length; start += size) {
      const chunk = section.subarray(start, start + size);
      chunks.push(createHash("sha256").update(prefix(0xa5, chunk.length)).update(chunk).digest());
    }
  }
  return createHash("sha256").update(prefix(0x5a, chunks.length)).update(Buffer.concat(chunks)).digest();
}

export function verifyApk(apk: Buffer): KeyObject {
  const end = apk.length - 22;
  const footer = Buffer.from(apk.subarray(end));
  check(footer.readUInt32LE() === 0x06054b50 && footer.readUInt16LE(20) === 0);
  const directory = footer.readUInt32LE(16);
  check(directory >= 32 && directory + footer.readUInt32LE(12) === end);
  check(apk.toString("latin1", directory - 16, directory) === "APK Sig Block 42");
  const size = apk.readBigUInt64LE(directory - 24);
  check(size >= 24 && size <= directory - 8);
  const start = directory - 8 - Number(size);
  check(apk.readBigUInt64LE(start) === size);
  const blocks = new Fields(apk.subarray(start + 8, directory - 24));
  const schemes = new Map<number, Buffer>();
  while (blocks.data.length) {
    const length = blocks.take(8).readBigUInt64LE();
    const pair = blocks.take(Number(length));
    const id = pair.readUInt32LE();
    check(!schemes.has(id) && (id === V2 || id === V3 || id === PADDING));
    if (id === PADDING) check(pair.subarray(4).every(byte => byte === 0));
    schemes.set(id, pair.subarray(4));
  }
  const v2 = schemes.get(V2);
  const v3 = schemes.get(V3);
  check(!!v2 && !!v3);
  // In the signed ZIP footer the directory offset points to the signing block.
  footer.writeUInt32LE(start, 16);
  const digest = apkDigest([apk.subarray(0, start), apk.subarray(directory, end), footer]);
  verifySigner(v2, false, digest);
  return verifySigner(v3, true, digest);
}

// After signature verification, read only the root attributes in aapt2's
// binary XML. The mobile build places the deflated manifest first in the ZIP.
export function checkManifest(apk: Buffer, version: string, code: number) {
  const directory = apk.readUInt32LE(apk.length - 6);
  check(apk.readUInt32LE(directory) === 0x02014b50 && apk.readUInt32LE(directory + 42) === 0);
  check(apk.readUInt32LE() === 0x04034b50 && apk.readUInt16LE(8) === 8);
  const nameEnd = 30 + apk.readUInt16LE(26);
  check(apk.toString("latin1", 30, nameEnd) === "AndroidManifest.xml");
  const offset = nameEnd + apk.readUInt16LE(28);
  const xml = inflateRawSync(apk.subarray(offset, offset + apk.readUInt32LE(directory + 20)), {
    maxOutputLength: 256 * 1024,
  });
  check(xml.readUInt32LE() === 0x00080003 && xml.readUInt32LE(4) === xml.length);
  const pool = 8;
  check(xml.readUInt16LE(pool) === 1 && !(xml.readUInt32LE(pool + 16) & 0x100));
  const string = (index: number) => {
    check(index < xml.readUInt32LE(pool + 8));
    const pos = pool + xml.readUInt32LE(pool + 20) + xml.readUInt32LE(pool + 28 + index * 4);
    const length = xml.readUInt16LE(pos);
    check(length < 0x8000 && pos + 2 + length * 2 <= xml.length);
    return xml.toString("utf16le", pos + 2, pos + 2 + length * 2);
  };
  let root = pool;
  while (xml.readUInt16LE(root) !== 0x0102) {
    const size = xml.readUInt32LE(root + 4);
    check(size >= 8);
    root += size;
  }
  const element = root + 16;
  check(string(xml.readUInt32LE(element + 4)) === "manifest" && xml.readUInt16LE(element + 10) === 20);
  const first = element + xml.readUInt16LE(element + 8);
  const attributes = new Map<string, string | number>();
  for (let i = 0; i < xml.readUInt16LE(element + 12); i++) {
    const attr = first + i * 20;
    const name = string(xml.readUInt32LE(attr + 4));
    check(!attributes.has(name));
    const value = xml.readUInt32LE(attr + 16);
    attributes.set(name, xml[attr + 15] === 3 ? string(value) : value);
  }
  check(attributes.get("package") === "autos.riic.lite" && attributes.get("versionName") === version
    && attributes.get("versionCode") === code && !attributes.get("versionCodeMajor"));
}
