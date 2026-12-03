import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { fileURLToPath, URL } from "node:url";
import path from "node:path";
import { parseLosslessJson } from "./i18n/lossless-json.mjs";

// Select a reviewed snapshot explicitly. Never mix versions after a failed request.
export const dataSources = {
  github: {
    repository: "https://github.com/rmxlinux/EndfieldData",
    revision: "19d202bca3ba1dad4dd7b161393557fc3d8cb44d",
    tableCfgUrl: "https://raw.githubusercontent.com/rmxlinux/EndfieldData/19d202bca3ba1dad4dd7b161393557fc3d8cb44d/TableCfg",
    cacheKey: "19d202bca3ba1dad4dd7b161393557fc3d8cb44d",
  },
  akedata: {
    repository: "https://github.com/nagiyume/akedatabase",
    revision: "1.7.2@12153128-4",
    manifest: "https://data.akedata.wiki/manifest.json",
    tableCfgUrl: "https://data.akedata.wiki/public/1.7.2/12153128-4/TableCfg",
    cacheKey: "akedata/1.7.2-12153128-4",
  },
};
export const dataSource = dataSources.github;
const root = fileURLToPath(new URL("../", import.meta.url));

async function readPinnedInputs(source) {
  const displaySources = JSON.parse(await readFile(path.join(root, "packages/endfield-data/sources.json"), "utf8"));
  if (displaySources.data?.repository === source.repository && displaySources.data?.revision === source.revision) {
    return displaySources.data.inputs ?? {};
  }
  const shipData = JSON.parse(await readFile(path.join(root, "packages/endfield-solver/data/ship-data.json"), "utf8"));
  const solverProvenance = shipData.meta?.operatorUpdates;
  if (solverProvenance?.repository === source.repository && solverProvenance?.revision === source.revision) {
    return solverProvenance.inputs ?? {};
  }
  return null;
}

export async function loadEndfieldTables(names, { offline = false, source = dataSource, expectedInputs } = {}) {
  const expected = expectedInputs === undefined ? await readPinnedInputs(source) : expectedInputs;
  if (expected !== null) {
    for (const name of names) {
      const expectedHash = expected[name];
      if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash)) {
        throw new Error(`Pinned ${source.revision}/${name} is missing a valid SHA-256 checksum; review a new snapshot before syncing.`);
      }
    }
  }
  const cache = path.join(root, ".tmp/endfield-upstream", source.cacheKey);
  await mkdir(cache, { recursive: true });
  const tableData = {}, inputs = {};
  const queue = [...names];
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (queue.length) {
      const name = queue.shift();
      const file = path.join(cache, `${name}.json`);
      let bytes;
      try { bytes = await readFile(file); }
      catch (cause) {
        if (offline) throw new Error(`Missing pinned upstream cache: ${file}; run the sync once without --offline.`, { cause });
        if (cause.code !== "ENOENT") throw cause;
      }
      if (!bytes) {
        const response = await globalThis.fetch(`${source.tableCfgUrl}/${name}.json`, { signal: globalThis.AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`Upstream ${response.status}: ${source.tableCfgUrl}/${name}.json`);
        bytes = Buffer.from(await response.arrayBuffer());
        await writeFile(file, bytes);
      }
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (expected !== null && hash !== expected[name]) throw new Error(`Pinned ${source.revision}/${name} checksum changed; review a new snapshot before syncing.`);
      const value = parseLosslessJson(bytes.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid upstream table: ${name}`);
      tableData[name] = value;
      inputs[name] = hash;
    }
  }));
  const provenance = { ...source };
  delete provenance.cacheKey;
  return { tableData, provenance: { ...provenance, tables: names, inputs: Object.fromEntries(names.map(name => [name, inputs[name]])) } };
}
