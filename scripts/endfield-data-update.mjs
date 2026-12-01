import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { createReleasePlan, gitRepository } from "./app-release-plan.mjs";
import { endfieldRepository, endfieldTables, githubEndfieldSource } from "./endfield-upstream.mjs";
import { deploymentBaseline, githubApi, RELEASE_REPOSITORY } from "./release-provenance.mjs";

const sha = /^[a-f0-9]{40}$/;
const sources = "packages/endfield-data/sources.json";
const catalog = "packages/endfield-data/catalog.json";
const managed = new Set([catalog, sources, "packages/endfield-data/metadata.json",
  ...["zh-CN", "zh-TW", "en"].map(locale => `packages/endfield-data/messages/${locale}/EndfieldGameData.json`)]);
const ruleTables = new Set(["CharacterTable", "CharGrowthTable", "SpaceshipCharSkillTable", "SpaceshipSkillTable"]);
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const readJson = async file => JSON.parse(await readFile(file, "utf8"));
const upstream = path => JSON.parse(execFileSync("gh", ["api", `repos/${endfieldRepository}/${path}`],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }));

export function tableFingerprints(tree) {
  assert.equal(tree.truncated, false, "Incomplete TableCfg listing");
  return Object.fromEntries(endfieldTables.map(name => {
    const file = tree.tree.find(entry => entry.path === `${name}.json`);
    assert.ok(file?.type === "blob" && file.mode === "100644" && sha.test(file.sha), `Invalid upstream table: ${name}`);
    return [name, file.sha];
  }));
}

export function compareEndfieldTables(previous, next) {
  const tables = endfieldTables.filter(name => previous[name] !== next[name]);
  return { tables, review: tables.some(name => ruleTables.has(name)) };
}

function readTableTree(revision) {
  assert.match(revision, sha);
  const root = upstream(`git/trees/${revision}`);
  assert.equal(root.truncated, false);
  const dir = root.tree.find(entry => entry.path === "TableCfg");
  assert.ok(dir?.type === "tree" && sha.test(dir.sha), "Missing upstream TableCfg");
  return tableFingerprints(upstream(`git/trees/${dir.sha}`));
}

export function isManagedEndfieldPath(file) {
  return managed.has(file) || /^apps\/endfield\/public\/images\/game\/(?:operators|weapons|skills)\/[A-Za-z0-9_-]+\.png$/.test(file);
}

export function candidateDecision(files, before, after, upstreamReview = false) {
  const review = [];
  const managedFiles = files.filter(file => isManagedEndfieldPath(file));
  for (const file of files) if (!isManagedEndfieldPath(file)) review.push(`Unexpected changed file: ${file}`);
  for (const kind of ["operators", "weapons"]) {
    for (const id of Object.keys(before[kind])) if (!Object.hasOwn(after[kind], id)) review.push(`Removed ${kind}: ${id}`);
  }
  for (const id of Object.keys(after.operators)) {
    if (!Object.hasOwn(before.operators, id)) review.push(`New operator needs release and solver review: ${id}`);
  }
  if (upstreamReview) review.push("Character, growth or spaceship skill inputs have changed; review solver compatibility.");
  return { changed: managedFiles.some(file => file !== sources), managedFiles, review };
}

export function isDataOnlyRelease(plan) {
  return plan.scope === "operator-data" && !plan.runDatabase && !plan.runBrowser
    && plan.changedFiles.every(isManagedEndfieldPath)
    && plan.buildApps.length === 1 && plan.buildApps[0] === "endfield"
    && plan.deployApps.length === 1 && plan.deployApps[0] === "endfield";
}

async function report(outputs, summary) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
    Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n\n`);
  process.stdout.write(`${summary}\n`);
}

async function main(command) {
  if (command === "detect") {
    const base = git("rev-parse", "HEAD").trim();
    const pin = (await readJson(sources)).data;
    const revision = upstream("git/ref/heads/main").object.sha;
    const origin = githubEndfieldSource(revision);
    assert.equal(pin.repository, origin.repository, "Switch to a reviewed rmxlinux data baseline first");
    const { tables, review } = pin.revision === revision ? { tables: [], review: false }
      : compareEndfieldTables(readTableTree(pin.revision), readTableTree(revision));
    await report({ base, revision, changed: tables.length > 0, review },
      `Endfield data: ${pin.revision} -> ${revision}. Changed inputs: ${tables.join(", ") || "none"}.`);
  } else if (command === "candidate") {
    const files = [...new Set([
      ...git("diff", "--name-only", "--no-renames", "-z", "HEAD").split("\0"),
      ...git("ls-files", "--others", "--exclude-standard", "-z").split("\0"),
    ].filter(Boolean))].sort();
    const before = JSON.parse(git("show", `HEAD:${catalog}`));
    const result = candidateDecision(files, before, await readJson(catalog), process.env.RULE_INPUTS_CHANGED === "true");
    const removed = git("diff", "--name-only", "--diff-filter=D", "-z", "HEAD");
    if (removed) result.review.push("The update removes tracked files.");
    const manifest = await readJson(sources);
    assert.equal(manifest.data.revision, process.env.ENDFIELD_DATA_REVISION);
    if (result.changed && process.argv.includes("--stage")) {
      git("--literal-pathspecs", "add", "--", ...result.managedFiles);
    }
    await report({ changed: result.changed, review: result.review.length > 0 }, [
      `Candidate ${manifest.data.revision}; artwork ${manifest.assets.revision}.`,
      files.length ? `Changed paths (${files.length}):\n${files.map(file => `- \`${file}\``).join("\n")}` : "The generated snapshot is unchanged.",
      ...(result.changed ? [] : ["No managed content change; no patch will be packaged."]),
      ...result.review,
    ].join("\n\n"));
  } else if (command === "plan") {
    const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, BASE_SHA: before } = process.env;
    assert.equal(repository, RELEASE_REPOSITORY);
    assert.match(before, sha);
    let plan;
    try {
      const api = githubApi(token);
      const branch = "develop";
      const baselines = Object.fromEntries(await Promise.all(["arknights", "endfield"].map(async application =>
        [application, await deploymentBaseline({ api, repository, branch, application })])));
      plan = await createReleasePlan({ ...gitRepository(), before, head: git("rev-parse", "HEAD").trim(), baselines, branch });
    } catch (error) {
      await report({ ready: false }, `No safe release baseline; retain the candidate for manual verification. ${error.message}`);
      return;
    }
    const ready = isDataOnlyRelease(plan);
    await report({ ready },
      `Release scope: ${plan.scope}; builds: ${plan.buildApps.join(", ")}; deployments: ${plan.deployApps.join(", ")}.\n` +
      `Deployment baselines: ${Object.entries(plan.applications).map(([app, item]) => `${app}=${item.baseSha || "unknown"}`).join(", ")}.\n` +
      (ready ? "Only managed Endfield data needs validation." : "Not a managed Endfield-only release; retain the patch for manual review."));
  } else throw new Error(`Unknown Endfield updater command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
