import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../sync-arknights-i18n-data.mjs", import.meta.url));
const domain = "packages/arknights-domain/src/generated";
const app = "apps/arknights/src/generated";
const generated = app + "/i18n";
const github = "https://github.com/arkntools/arknights-toolbox-data";
const gitlab = "https://gitlab.com/arkntools/arknights-toolbox-data";

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "toolbox-i18n-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const checkout = path.join(cwd, "toolbox checkout");
  fs.mkdirSync(checkout);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--quiet");
  const serialize = data => JSON.stringify(data) + "\n";
  const write = (file, data) => {
    const full = path.join(cwd, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, serialize(data));
  };
  const bytes = file => fs.readFileSync(path.join(cwd, file));
  const read = file => JSON.parse(bytes(file));
  const pin = (commit, repository = gitlab) => write(domain + "/arkntools/source.json", { source: { repository, commit } });
  const skills = {
    hybrid: { name: "混合", descriptionRich: "混合说明" },
    manual: { name: "审校", descriptionRich: "审校说明" },
    changed: { name: "变动", descriptionRich: "倍率 +10%" },
    missing: { name: "暂缺", descriptionRich: "暂缺说明" },
  };
  const us = { name: {}, buff: {
    name: { hybrid: "Official Hybrid", manual: "Official Manual", changed: "Stable Name" },
    description: { manual_desc: "Official Description", changed_desc: "Rate +10%" },
  } };
  const upstream = {
    "assets/data/building.json": { buff: { data: Object.fromEntries(Object.keys(skills).map(id => [id, { desc: id + "_desc" }])) } },
    "assets/locales/tw/building.json": { name: {}, buff: { name: {}, description: {} } },
    "assets/locales/tw/character.json": {},
    "assets/locales/tw/material.json": {},
    "assets/locales/us/building.json": us,
    "assets/locales/us/character.json": { former: "Former Official" },
    "assets/locales/us/material.json": { item: "Former Item" },
  };
  const writeUpstream = (file, value) => write(path.join("toolbox checkout", file), value);
  const commitUpstream = () => {
    for (const [file, value] of Object.entries(upstream)) writeUpstream(file, value);
    git("add", "assets");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  const writeSkills = () => write(domain + "/arkntools/building-skill-catalog.json", skills);
  writeSkills();
  write(domain + "/arkntools/operator-catalog.json", [
    { id: "char_former", name: "旧干员" }, { id: "char_missing", name: "未译干员" }, { id: "char_legacy", name: "旧档干员" },
  ]);
  write(domain + "/operator-english-names.json", { "旧档干员": "Legacy Operator" });
  write(app + "/item-name-catalog.json", { item: "样品" });
  write(app + "/building-skill-english.json", { hybrid: { name: "Legacy Name", description: "Legacy Description" } });
  write(app + "/building-skill-english-manual.json", { hybrid: { description: "Reviewed Legacy Description" } });
  write("apps/arknights/i18n/game-overrides/en.json", { buildingSkills: { manual: { name: "Reviewed Name" } } });
  write("apps/arknights/i18n/game-overrides/zh-TW.json", { buildingSkills: { manual: { name: "審校", description: "人工說明" } } });
  const run = (args, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, script, ...args], { cwd, encoding: "utf8" });
  const runOk = (args, nodeArgs) => {
    const { status, stderr } = run(args, nodeArgs);
    assert.equal(status, 0, stderr);
  };
  const manifest = () => read(generated + "/sources.json");
  const mockRaw = base => ["--import", "data:text/javascript," + encodeURIComponent(
    "const base = " + JSON.stringify(base) + ";const files = " + JSON.stringify(upstream) + ";" +
    "globalThis.fetch = async url => {" +
    'if (!url.startsWith(base) || !Object.hasOwn(files, url.slice(base.length))) throw new Error("Unexpected raw URL: " + url);' +
    'return new Response(JSON.stringify(files[url.slice(base.length)]) + String.fromCharCode(10));};'
  )];
  return {
    run, runOk, checkout, manifest, pin, skills, writeSkills, upstream, us, commitUpstream, writeUpstream, mockRaw,
    catalog: locale => read(generated + "/" + locale + "/ArknightsGameData.json"),
    snapshot: () => [generated + "/sources.json", ...Object.keys(manifest().outputs)].map(bytes),
  };
}

test("checkout pins committed data; English upgrades fields without losing valid prior translations", t => {
  const f = fixture(t);
  const args = ["--source", f.checkout, "--offline"];
  const initial = f.commitUpstream();
  f.pin("0".repeat(40));
  const mismatch = f.run(args);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /checkout HEAD must match the pinned commit/);
  f.pin(initial);
  f.writeUpstream("assets/locales/us/character.json", { former: "Dirty Checkout" });
  f.runOk(args);
  const gap = (kind, id, field = "name") => f.manifest().coverage.en.find(g => g.kind === kind && g.id === id && g.field === field);
  let en = f.catalog("en");
  assert.equal(en.operatorNames["旧干员"], "Former Official");
  assert.equal(en.operatorNames["未译干员"], "未译干员");
  assert.equal(gap("operator", "char_missing").resolution, "source-fallback");
  assert.equal(gap("operator", "char_legacy").resolution, "legacy-english");
  assert.deepEqual(en.buildingSkills.hybrid, { name: "Official Hybrid", description: "Reviewed Legacy Description" });
  assert.equal(gap("skill", "hybrid"), undefined);
  assert.equal(gap("skill", "hybrid", "description").resolution, "legacy-english");
  assert.deepEqual(en.buildingSkills.manual, { name: "Reviewed Name", description: "Official Description" });
  assert.equal(f.catalog("zh-TW").buildingSkills.manual.description, "人工說明");
  assert.ok(f.manifest().coverage["zh-TW"].some(g => g.id === "missing" && g.resolution === "converted-draft"));
  assert.equal(gap("skill", "missing", "description").resolution, "source-fallback");

  f.skills.changed.descriptionRich = "倍率 +20%";
  f.writeSkills();
  f.upstream["assets/locales/us/character.json"] = {};
  f.upstream["assets/locales/us/material.json"] = {};
  delete f.us.buff.name.changed;
  delete f.us.buff.description.changed_desc;
  f.us.buff.name.missing = "New Official Name";
  f.us.buff.description.hybrid_desc = "New Official Description";
  f.us.name.RECYCLE = "Official Recycling";
  f.pin(f.commitUpstream());
  f.runOk(args);
  en = f.catalog("en");
  assert.equal(gap("operator", "char_former").resolution, "previous-english");
  assert.equal(gap("operator", "char_missing").resolution, "source-fallback");
  assert.equal(en.itemNames.item, "Former Item");
  assert.equal(gap("item", "item").resolution, "previous-english");
  assert.deepEqual(en.buildingSkills.changed, { name: "Stable Name", description: "倍率 +20%" });
  assert.equal(gap("skill", "changed").resolution, "previous-english");
  assert.equal(gap("skill", "changed", "description").resolution, "source-fallback");
  assert.deepEqual(en.buildingSkills.hybrid, { name: "Official Hybrid", description: "New Official Description" });
  assert.equal(gap("skill", "hybrid", "description"), undefined);
  assert.deepEqual(en.buildingSkills.manual, { name: "Reviewed Name", description: "Official Description" });
  assert.deepEqual(en.buildingSkills.missing, { name: "New Official Name", description: "暂缺说明" });
  assert.equal(gap("skill", "missing"), undefined);
  assert.equal(gap("skill", "missing", "description").resolution, "source-fallback");
  assert.equal(en.roomLabels.recycle, "Official Recycling");
  const snapshot = f.snapshot();
  f.runOk(args);
  assert.deepEqual(f.snapshot(), snapshot);
  f.runOk(["--check"]);
});

test("raw downloads follow the pinned repository; offline caches are isolated by repository", t => {
  const f = fixture(t);
  const commit = f.commitUpstream();
  f.pin(commit);
  f.runOk(["--source", f.checkout]);
  const checkoutSnapshot = f.snapshot();
  const noCache = f.run(["--offline"]);
  assert.notEqual(noCache.status, 0);
  assert.match(noCache.stderr, /ENOENT/);
  f.runOk([], f.mockRaw(gitlab + "/-/raw/" + commit + "/"));
  assert.deepEqual(f.snapshot(), checkoutSnapshot);
  f.runOk(["--offline"]);
  assert.deepEqual(f.snapshot(), checkoutSnapshot);
  f.pin(commit, github);
  const otherRepo = f.run(["--offline"]);
  assert.notEqual(otherRepo.status, 0);
  assert.match(otherRepo.stderr, /ENOENT/);
  f.runOk([], f.mockRaw("https://raw.githubusercontent.com/arkntools/arknights-toolbox-data/" + commit + "/"));
  assert.equal(f.manifest().source.repository, github);
});
