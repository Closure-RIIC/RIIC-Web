import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const MIN_BYTES = 1024;

function preferredEncoding(header: string): "br" | "gzip" | undefined {
  let br = 0;
  let gzip = 0;
  for (const entry of header.split(",")) {
    const [encoding, ...parameters] = entry.trim().toLowerCase().split(";");
    const quality = parameters.find((parameter) => /^q\s*=/.test(parameter.trim()));
    const weight = quality === undefined ? 1 : Number(quality.slice(quality.indexOf("=") + 1));
    if (!(weight > 0 && weight <= 1)) continue;
    if (encoding?.trim() === "br") br = Math.max(br, weight);
    if (encoding?.trim() === "gzip") gzip = Math.max(gzip, weight);
  }
  if (br === 0 && gzip === 0) return undefined;
  return br >= gzip ? "br" : "gzip";
}

export async function compressJsonResponse(request: Request, response: Response): Promise<Response> {
  const { status, statusText } = response;
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    request.method === "HEAD" || status < 200 || status === 204 || status === 304
    || !response.body || response.headers.has("content-encoding")
    || !(mediaType === "application/json" || /^[^/\s]+\/[^/\s]+\+json$/.test(mediaType ?? ""))
  ) return response;

  const headers = new Headers(response.headers);
  const vary = headers.get("vary")?.split(",").map((value) => value.trim().toLowerCase());
  if (!vary?.includes("*") && !vary?.includes("accept-encoding")) headers.append("Vary", "Accept-Encoding");

  const encoding = preferredEncoding(request.headers.get("accept-encoding") ?? "");
  if (!encoding) return new Response(response.body, { status, statusText, headers });

  const body = Buffer.from(await response.arrayBuffer());
  if (body.byteLength < MIN_BYTES) return new Response(body, { status, statusText, headers });
  const compressed = encoding === "br"
    ? await brotli(body, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 4,
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      },
    })
    : await gzipAsync(body, { level: 6 });
  if (compressed.byteLength >= body.byteLength) return new Response(body, { status, statusText, headers });
  headers.set("Content-Encoding", encoding);
  headers.set("Content-Length", String(compressed.byteLength));
  return new Response(new Uint8Array(compressed), { status, statusText, headers });
}
