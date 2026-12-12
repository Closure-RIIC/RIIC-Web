import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { compressJsonResponse } from "./json-compression.ts";

const payload = JSON.stringify({ operator: "阿米娅".repeat(500) });

function request(encoding: string, method = "GET"): Request {
  return new Request("https://test.example/api", { method, headers: { "Accept-Encoding": encoding } });
}

test("negotiates explicit weights and retains Vary and the UTF-8 response", async () => {
  for (const [accept, expected] of [
    ["gzip, BR", "br"],
    ["br;q=0.1, gzip; q=0.8", "gzip"],
    ["br;q=0, gzip, *", "gzip"],
    ["br;q=0, gzip;q=0, *", null],
    ["*", null],
  ] as const) {
    const result = await compressJsonResponse(request(accept), new Response(payload, {
      status: 422,
      statusText: "Unprocessable Content",
      headers: { "Content-Type": "application/problem+json; charset=utf-8", Vary: "Origin, ACCEPT-ENCODING" },
    }));
    assert.equal(result.status, 422);
    assert.equal(result.statusText, "Unprocessable Content");
    assert.equal(result.headers.get("Content-Encoding"), expected);
    assert.equal(result.headers.get("Vary"), "Origin, ACCEPT-ENCODING");
    const bytes = Buffer.from(await result.arrayBuffer());
    if (expected) {
      assert.equal(result.headers.get("Content-Length"), String(bytes.length));
      assert.ok(bytes.length < Buffer.byteLength(payload));
    }
    const decoded = expected === "br" ? brotliDecompressSync(bytes) : expected === "gzip" ? gunzipSync(bytes) : bytes;
    assert.equal(decoded.toString(), payload);
  }
});

test("respects HEAD, null bodies, existing encodings and non-JSON media types", async () => {
  const candidates = [
    [request("br", "HEAD"), Response.json(payload)],
    [request("br"), new Response(null, { status: 204, headers: { "Content-Type": "application/json" } })],
    [request("br"), new Response(null, { status: 304, headers: { "Content-Type": "application/json" } })],
    [request("br"), new Response(payload, { headers: { "Content-Type": "text/event-stream" } })],
    [request("br"), new Response(payload, { headers: { "Content-Type": "application/json-seq" } })],
    [request("br"), new Response(payload, { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" } })],
  ] as const;
  for (const [req, response] of candidates) {
    assert.equal(await compressJsonResponse(req, response), response);
  }
});

test("checks the byte threshold and keeps the original bytes when compression cannot save space", async () => {
  const short = await compressJsonResponse(request("gzip"), Response.json("a".repeat(1021)));
  assert.equal(short.headers.get("Content-Encoding"), null);
  const threshold = await compressJsonResponse(request("gzip"), Response.json("a".repeat(1022)));
  assert.equal(threshold.headers.get("Content-Encoding"), "gzip");
  assert.equal(threshold.headers.get("Vary"), "Accept-Encoding");
  const multibyte = await compressJsonResponse(request("br"), Response.json("中".repeat(341)));
  assert.equal(multibyte.headers.get("Content-Encoding"), "br");

  const bytes = Buffer.concat(Array.from({ length: 32 }, (_, i) => createHash("sha256").update(String(i)).digest()));
  const result = await compressJsonResponse(request("gzip"), new Response(new Uint8Array(bytes), {
    headers: { "Content-Type": "application/json", "Content-Length": String(bytes.length), Vary: "*" },
  }));
  assert.equal(result.headers.get("Content-Encoding"), null);
  assert.equal(result.headers.get("Content-Length"), "1024");
  assert.equal(result.headers.get("Vary"), "*");
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
});
