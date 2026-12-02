import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { Converter } from "opencc-js";
import { toolboxRawBase } from "./arkntools-upstream.mjs";

const root = "apps/arknights/src/generated/i18n";
const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
const hash = content => createHash("sha256").update(content).digest("hex");
const options = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--source") {
    assert.ok(!options.source && args[i + 1] && !args[i + 1].startsWith("--"), "--source requires one Toolbox checkout path");
    options.source = args[++i];
  } else if (arg === "--check" || arg === "--offline") options[arg.slice(2)] = true;
  else throw new Error(`Unknown option: ${arg}`);
}
const source = (await read("packages/arknights-domain/src/generated/arkntools/source.json")).source;
const operators = await read("packages/arknights-domain/src/generated/arkntools/operator-catalog.json");
const skills = await read("packages/arknights-domain/src/generated/arkntools/building-skill-catalog.json");
const items = await read("apps/arknights/src/generated/item-name-catalog.json");
const manifestFile = `${root}/sources.json`;
const localInputFiles = [
  "packages/arknights-domain/src/generated/arkntools/source.json",
  "packages/arknights-domain/src/generated/arkntools/operator-catalog.json",
  "packages/arknights-domain/src/generated/arkntools/building-skill-catalog.json",
  "apps/arknights/src/generated/item-name-catalog.json",
  "packages/arknights-domain/src/generated/operator-english-names.json",
  "apps/arknights/src/generated/building-skill-english.json",
  "apps/arknights/src/generated/building-skill-english-manual.json",
  "apps/arknights/i18n/game-overrides/en.json",
  "apps/arknights/i18n/game-overrides/zh-TW.json",
];
const localInputs = Object.fromEntries(await Promise.all(localInputFiles.map(async file => [file, hash(await fs.readFile(file))])));
if (options.check) {
  const manifest = await read(manifestFile);
  assert.deepEqual(manifest.localInputs, localInputs, "Regenerate game translations after changing canonical data or reviewed overrides.");
  assert.deepEqual(manifest.source, source, "Regenerate game translations after changing the game data revision.");
  for (const [file, expected] of Object.entries(manifest.outputs)) assert.equal(hash(await fs.readFile(file)), expected, `Generated game catalog changed: ${file}`);
  for (const locale of ["zh-CN", "zh-TW", "en"]) {
    const data = await read(`${root}/${locale}/ArknightsGameData.json`);
    assert.deepEqual(Object.keys(data.operatorNames).sort(), operators.map(op => op.name).sort());
    assert.deepEqual(Object.keys(data.buildingSkills).sort(), Object.keys(skills).sort());
    for (const value of Object.values(data.buildingSkills)) assert.ok(value.name && value.description);
  }
  console.log("Verified pinned Arknights game translations and generated hashes.");
  process.exit(0);
}
assert.match(source.commit, /^[0-9a-f]{40}$/i, "Toolbox source must pin a full commit SHA");
const checkout = options.source && path.resolve(options.source);
const git = promisify(execFile);
const gitCheckout = async (...args) => (await git("git", ["-C", checkout, ...args], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 })).stdout;
if (checkout) {
  const head = (await gitCheckout("rev-parse", "HEAD")).toString().trim();
  assert.equal(head, source.commit.toLowerCase(), `Toolbox checkout HEAD must match the pinned commit (${checkout})`);
}
const cache = `.tmp/arknights-i18n/${hash(source.repository)}/${source.commit}`;
const inputs = {};
async function upstream(file) {
  let content;
  if (checkout) {
    content = await gitCheckout("show", `${source.commit}:${file}`);
  } else {
    const target = `${cache}/${file}`;
    try { content = await fs.readFile(target); }
    catch (error) {
      if (error.code !== "ENOENT" || options.offline) throw error;
      const response = await fetch(`${toolboxRawBase(source)}${file}`);
      if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`, { cause: error });
      content = Buffer.from(await response.arrayBuffer());
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
    }
  }
  inputs[file] = hash(content);
  return JSON.parse(content.toString("utf8"));
}

async function previousCatalogs() {
  const files = ["en", "zh-CN"].map(locale => `${root}/${locale}/ArknightsGameData.json`);
  try {
    const [manifest, ...contents] = await Promise.all([read(manifestFile), ...files.map(file => fs.readFile(file))]);
    if (files.every((file, i) => manifest.outputs?.[file] === hash(contents[i]))) {
      return contents.map(content => JSON.parse(content.toString("utf8")));
    }
    console.warn("Ignoring previous game catalogs: English or simplified Chinese output does not match sources.json.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return [];
}

const [previousEn, previousCn] = await previousCatalogs();
const englishGroups = { operator: "operatorNames", skill: "buildingSkills", room: "roomLabels", item: "itemNames" };
const hasText = value => typeof value === "string" && !!value.trim();
function englishValue(gaps, kind, id, { key = id, field = "name", cn, manual, official, legacy }) {
  const group = englishGroups[kind];
  const previousField = catalog => kind === "skill" ? catalog?.[group]?.[key]?.[field] : catalog?.[group]?.[key];
  const prior = previousField(previousEn);
  // Compare the matching Chinese field, not just the stable entity ID or upstream revision.
  const usablePrior = previousField(previousCn) === cn && hasText(prior) && prior !== cn;
  const [resolution, value] = [
    ["manual", manual], ["official", official], ["legacy-english", legacy], ["previous-english", usablePrior ? prior : undefined],
  ].find(([, candidate]) => hasText(candidate)) ?? ["source-fallback", cn];
  if (!hasText(official)) gaps.push({ kind, id, field, source: cn, translation: value, resolution });
  return value;
}
const buildingData = await upstream("assets/data/building.json");
const regional = Object.fromEntries(await Promise.all(["tw", "us"].map(async region => [region, Object.fromEntries(await Promise.all(["character", "building", "material"].map(async kind => [kind, await upstream(`assets/locales/${region}/${kind}.json`)])))])));
const convert = Converter({ from: "cn", to: "twp" });
const english = {
  operators: await read("packages/arknights-domain/src/generated/operator-english-names.json"),
  skills: await read("apps/arknights/src/generated/building-skill-english.json"),
  reviewedSkills: await read("apps/arknights/src/generated/building-skill-english-manual.json"),
};
const overrides = Object.fromEntries(await Promise.all(["en", "zh-TW"].map(async locale => [locale, await read(`apps/arknights/i18n/game-overrides/${locale}.json`)])));
const roomCodes = { control: "CONTROL", trading: "TRADING", manufacture: "MANUFACTURE", power: "POWER", dormitory: "DORMITORY", meeting: "MEETING", hire: "HIRE", processing: "WORKSHOP", training: "TRAINING" };
const roomChinese = { control: "控制中枢", trading: "贸易站", manufacture: "制造站", power: "发电站", dormitory: "宿舍", meeting: "会客室", hire: "人力办公室", processing: "加工站", training: "训练室", recycle: "回收站" };
const outputs = {}, coverage = {}, catalogs = {};
for (const locale of ["zh-CN", "zh-TW", "en"]) {
  const upstreamData = regional[locale === "zh-TW" ? "tw" : "us"];
  const gaps = [];
  const data = { roomLabels: {}, operatorNames: {}, buildingSkills: {}, itemNames: {} };
  for (const op of operators) {
    const translated = upstreamData.character[op.id.replace(/^char_/, "")];
    const manual = overrides[locale]?.operatorNames?.[op.name];
    data.operatorNames[op.name] = locale === "en"
      ? englishValue(gaps, "operator", op.id, { key: op.name, cn: op.name, manual, official: translated, legacy: english.operators[op.name] })
      : locale === "zh-CN" ? op.name : manual || translated || convert(op.name) || op.name;
    if (locale === "zh-TW" && !translated) gaps.push({ kind: "operator", id: op.id, source: op.name, translation: data.operatorNames[op.name], resolution: manual ? "manual" : "converted-draft" });
  }
  for (const [id, skill] of Object.entries(skills)) {
    const translated = { name: upstreamData.building.buff.name[id], description: upstreamData.building.buff.description[buildingData.buff.data[id].desc] };
    const manual = overrides[locale]?.buildingSkills?.[id];
    const cn = { name: skill.name, description: skill.descriptionRich };
    data.buildingSkills[id] = locale === "en"
      ? Object.fromEntries(Object.entries(cn).map(([field, text]) => [field, englishValue(gaps, "skill", id, {
        field, cn: text, manual: manual?.[field], official: translated[field],
        legacy: hasText(english.reviewedSkills[id]?.[field]) ? english.reviewedSkills[id][field] : english.skills[id]?.[field],
      })]))
      : locale === "zh-CN" ? cn : manual || (translated.name && translated.description ? translated : { name: convert(cn.name), description: convert(cn.description) });
    assert.ok(data.buildingSkills[id]?.name && data.buildingSkills[id]?.description, `Missing ${locale} skill ${id}`);
    if (locale === "zh-TW" && (!translated.name || !translated.description)) gaps.push({ kind: "skill", id, resolution: manual ? "manual" : "converted-draft" });
  }
  for (const [group, cn] of Object.entries(roomChinese)) {
    const manual = overrides[locale]?.roomLabels?.[group];
    const translated = upstreamData.building.name[locale === "en" && group === "recycle" ? "RECYCLE" : roomCodes[group]];
    data.roomLabels[group] = locale === "en"
      ? englishValue(gaps, "room", group, { cn, manual, official: translated, legacy: group === "recycle" ? "Recycling Station" : undefined })
      : locale === "zh-CN" ? cn : manual || translated || convert(cn);
  }
  for (const [id, cn] of Object.entries(items)) {
    const manual = overrides[locale]?.itemNames?.[id];
    const translated = upstreamData.material[id];
    data.itemNames[id] = locale === "en"
      ? englishValue(gaps, "item", id, { cn, manual, official: translated })
      : locale === "zh-CN" ? cn : manual || translated || convert(cn);
    if (locale === "zh-TW" && !manual && !translated) gaps.push({ kind: "item", id, source: cn, resolution: "converted-draft" });
  }
  const file = `${root}/${locale}/ArknightsGameData.json`, content = JSON.stringify(data, null, 2) + "\n";
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content);
  outputs[file] = hash(content); coverage[locale] = gaps; catalogs[locale] = data;
}
const aliases = Object.fromEntries(operators.map(op => [op.name, [...new Set(Object.values(catalogs).map(data => data.operatorNames[op.name]))]]));
const aliasesFile = `${root}/operator-aliases.json`, aliasesContent = JSON.stringify(aliases, null, 2) + "\n";
await fs.writeFile(aliasesFile, aliasesContent); outputs[aliasesFile] = hash(aliasesContent);
await fs.writeFile(manifestFile, JSON.stringify({ source, localInputs, inputs: Object.fromEntries(Object.entries(inputs).sort()), outputs, coverage }, null, 2) + "\n");
console.log(JSON.stringify({ operators: operators.length, skills: Object.keys(skills).length, regionalGaps: Object.fromEntries(Object.entries(coverage).map(([locale, gaps]) => [locale, gaps.length])) }));
