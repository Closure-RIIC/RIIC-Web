/* global fetch, AbortSignal */
import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

const project = "arkntools/arknights-toolbox-data";
export const GITHUB_TOOLBOX = `https://github.com/${project}`;
export const GITLAB_TOOLBOX = `https://gitlab.com/${project}`;
const github = `https://api.github.com/repos/${project}`;
const gitlab = `https://gitlab.com/api/v4/projects/${encodeURIComponent(project)}/repository`;
const repositories = [GITHUB_TOOLBOX, GITLAB_TOOLBOX];

function sha(value) {
  assert.equal(typeof value, "string", "Missing toolbox commit");
  assert.match(value, /^[0-9a-f]{40}$/);
  return value;
}

export function toolboxRawBase({ repository, commit }) {
  assert.ok(repositories.includes(repository), "Unknown toolbox repository");
  return repository === GITLAB_TOOLBOX ? `${repository}/-/raw/${sha(commit)}/` : `https://raw.githubusercontent.com/${project}/${sha(commit)}/`;
}

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function readHead(repository) {
  if (repository === GITHUB_TOOLBOX) return sha((await json(`${github}/commits?per_page=1`))[0]?.sha);
  return sha((await json(`${gitlab}/commits?per_page=1`))[0]?.id);
}

async function readMergeBase(left, right) {
  try {
    return sha((await json(`${gitlab}/merge_base?refs[]=${left}&refs[]=${right}`)).id);
  } catch (error) {
    try { return sha((await json(`${github}/compare/${left}...${right}`)).merge_base_commit?.sha); }
    catch (fallback) { throw new AggregateError([error, fallback], `Cannot verify toolbox history for ${left} and ${right}: ${error.message}; ${fallback.message}`, { cause: fallback }); }
  }
}

export async function selectToolbox(previous, { head = readHead, mergeBase = readMergeBase, warn = message => process.stderr.write(`${message}\n`) } = {}) {
  toolboxRawBase(previous);
  const heads = (await Promise.all(repositories.map(async repository => {
    try { return { repository, commit: sha(await head(repository)) }; }
    catch (error) { warn(`Toolbox source unavailable: ${repository}: ${error.message}`); return null; }
  }))).filter(Boolean);
  assert.ok(heads.length, "Both toolbox sources are unavailable");
  const cache = new Map();
  async function common(a, b) {
    if (a === b) return a;
    const key = [a, b].sort().join(":");
    if (!cache.has(key)) cache.set(key, sha(await mergeBase(a, b)));
    return cache.get(key);
  }
  let winner = heads[0];
  if (heads.length === 2) {
    const [a, b] = heads;
    const base = await common(a.commit, b.commit);
    assert.ok(base === a.commit || base === b.commit, "Toolbox mirrors diverged; retaining the published snapshot");
    winner = a.commit === b.commit ? heads.find(item => item.repository === previous.repository) : base === a.commit ? b : a;
  }
  assert.equal(await common(previous.commit, winner.commit), previous.commit, "Toolbox head is behind or diverged from the published snapshot");
  return winner;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { source } = JSON.parse(await readFile("packages/arknights-domain/src/generated/arkntools/source.json", "utf8"));
  const winner = await selectToolbox(source);
  process.stdout.write(`${JSON.stringify(winner)}\n`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `repository=${winner.repository}\nsha=${winner.commit}\n`);
}
