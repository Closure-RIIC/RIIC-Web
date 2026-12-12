import assert from "node:assert/strict";
import test from "node:test";
import { GITHUB_TOOLBOX as gh, GITLAB_TOOLBOX as gl, selectToolbox, toolboxRawBase } from "./arkntools-upstream.mjs";

const [old, next, fork] = ["a", "b", "c"].map(char => char.repeat(40));
function probe(previous, ghHead, glHead, mergeBase = async () => old) {
  const calls = [];
  const result = selectToolbox(previous, { head: async repo => {
    calls.push(repo);
    const value = repo === gh ? ghHead : glHead;
    if (!value) throw new Error("offline");
    return value;
  }, mergeBase, warn() {} });
  assert.deepEqual(calls, [gh, gl]);
  return result;
}
const start = { repository: gh, commit: old };
const updated = { repository: gl, commit: next };
test("selects the descendant from either mirror; identical heads retain their source", async () => {
  assert.deepEqual(await probe(start, old, next), updated);
  assert.deepEqual(await probe(start, next, old), { repository: gh, commit: next });
  assert.deepEqual(await probe(updated, next, next), updated);
  assert.deepEqual(await probe(start, null, next), updated);
});
test("neither a mirror outage nor a fork can roll back or replace a snapshot", async () => {
  await assert.rejects(probe(updated, old, null), /behind or diverged/);
  await assert.rejects(probe(start, next, fork), /mirrors diverged/);
  await assert.rejects(probe(start, null, null), /Both toolbox sources/);
  await assert.rejects(probe(start, next, null, async () => { throw new Error("unverifiable"); }), /unverifiable/);
});
test("raw downloads are pinned to the allowlisted source", () => {
  assert.equal(toolboxRawBase(start), "https://raw.githubusercontent.com/arkntools/arknights-toolbox-data/" + old + "/");
  assert.equal(toolboxRawBase(updated), gl + "/-/raw/" + next + "/");
  assert.throws(() => toolboxRawBase({ ...start, repository: "https://example.org" }));
  assert.throws(() => toolboxRawBase({ ...start, commit: "main" }));
});
