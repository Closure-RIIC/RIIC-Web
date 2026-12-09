import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { fileURLToPath, URL } from "node:url";
import path from "node:path";
import { parseLosslessJson } from "./i18n/lossless-json.mjs";

// Select a reviewed snapshot explicitly. Never mix versions after a failed request.
const dataSources = {
  akedata: {
    repository: "https://github.com/nagiyume/akedatabase",
    revision: "1.7.2@12153128-4",
    manifest: "https://data.akedata.wiki/manifest.json",
    tableCfgUrl: "https://data.akedata.wiki/public/1.7.2/12153128-4/TableCfg",
    cacheKey: "akedata/1.7.2-12153128-4",
  },
};
export const endfieldRepository = "rmxlinux/EndfieldData";
export const endfieldTables = ["CharacterTable", "CharGrowthTable", "WeaponBasicTable", "ItemTable", "SpaceshipCharSkillTable", "SpaceshipSkillTable", "I18nTextTable_CN", "I18nTextTable_EN", "I18nTextTable_TC"];
const githubRepository = `https://github.com/${endfieldRepository}`;
const root = fileURLToPath(new URL("../", import.meta.url));

export function githubEndfieldSource(revision) {
  assert.match(revision, /^[0-9a-f]{40}$/, "Endfield source must be an immutable Git commit");
  return { repository: githubRepository, revision, cacheKey: revision,
    tableCfgUrl: `https://raw.githubusercontent.com/${endfieldRepository}/${revision}/TableCfg` };
}

export function pinnedEndfieldSource(pin) {
  if (pin?.repository === githubRepository) return githubEndfieldSource(pin.revision);
  assert.equal(pin?.repository, dataSources.akedata.repository, "Unknown Endfield data source");
  assert.equal(pin.revision, dataSources.akedata.revision, "Unreviewed AKEData snapshot");
  return dataSources.akedata;
}

// Legacy export for callers that explicitly select the original snapshot.
export const dataSource = githubEndfieldSource("19d202bca3ba1dad4dd7b161393557fc3d8cb44d");

export async function loadEndfieldTables(names, { offline = false, source, pin, expectedInputs } = {}) {
  const previous = pin ?? JSON.parse(await readFile(path.join(root, "packages/endfield-data/sources.json"), "utf8")).data;
  source ??= pinnedEndfieldSource(previous);
  const sameRevision = previous.repository === source.repository && previous.revision === source.revision;
  const expected = expectedInputs ?? (sameRevision ? previous.inputs ?? {} : null);
  if (expected !== null) {
    for (const name of names) {
      if (typeof expected[name] !== "string" || !/^[a-f0-9]{64}$/.test(expected[name])) {
        throw new Error("Pinned " + source.revision + "/" + name + " is missing a valid SHA-256 checksum; review a new snapshot before syncing.");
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
