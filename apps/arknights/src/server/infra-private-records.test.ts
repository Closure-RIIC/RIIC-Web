import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  isLegacySklandRunDirectoryName,
  isPrivateStorageChild,
  isSafePrivateStorageRoot,
} from "@riic/platform-server/private-storage";
import {
  resolveInfraCoreRoot,
  resolveRuntimeDataDir,
  selectCliCandidates,
} from "@riic/platform-server/runtime-data";

register("../../../../scripts/ts-path-loader.mjs", import.meta.url);

test("private record deletion accepts only strict children of the configured root", () => {
  const root = path.resolve("private-record-test-root");
  assert.equal(isPrivateStorageChild(root, path.join(root, "run-1")), true);
  assert.equal(isPrivateStorageChild(root, path.join(root, "nested", "run-2")), true);
  assert.equal(isPrivateStorageChild(root, root), false);
  assert.equal(isPrivateStorageChild(root, path.dirname(root)), false);
  assert.equal(isPrivateStorageChild(root, path.resolve(`${root}-sibling`, "run-3")), false);
});

test("legacy migration recognizes both current and old identifying Skland run labels", () => {
  assert.equal(isLegacySklandRunDirectoryName("2026-08-05_森空岛同步_run-id"), true);
  assert.equal(isLegacySklandRunDirectoryName("2026-07-01_skland_123456789_1700000000_run-id"), true);
  assert.equal(isLegacySklandRunDirectoryName("2026-08-05_MAA导入_run-id"), false);
});

test("private record deletion refuses filesystem and explicitly disallowed broad roots", () => {
  const workspace = path.resolve("workspace-root");
  const storage = path.join(workspace, "server", "storage");
  assert.equal(isSafePrivateStorageRoot(path.parse(storage).root), false);
  assert.equal(isSafePrivateStorageRoot(workspace, [workspace]), false);
  assert.equal(isSafePrivateStorageRoot(path.dirname(workspace), [workspace]), false);
  assert.equal(isSafePrivateStorageRoot(storage, [workspace]), true);
});

test("runtime data resolver passes explicit ARKNIGHTS_INFRA_DATA_DIR through and falls back only to non-empty sibling data", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "arkinfra-runtime-data-"));
  const previousDataDir = process.env.ARKNIGHTS_INFRA_DATA_DIR;
  context.after(async () => {
    if (previousDataDir === undefined) delete process.env.ARKNIGHTS_INFRA_DATA_DIR;
    else process.env.ARKNIGHTS_INFRA_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true });
  });
  delete process.env.ARKNIGHTS_INFRA_DATA_DIR;

  const cliPath = path.join(root, "bin", "infra-cli");
  const siblingDataDir = path.join(root, "bin", "data");
  const configuredDataDir = path.join(root, "custom-data");

  // Unset override with missing or empty sibling data directory yields null so the solver uses its own default/embedded data.
  assert.equal(resolveRuntimeDataDir(cliPath), null);
  await mkdir(siblingDataDir, { recursive: true });
  assert.equal(resolveRuntimeDataDir(cliPath), null);

  // Explicit ARKNIGHTS_INFRA_DATA_DIR is forwarded verbatim instead of silently dropped when upstream filenames change.
  assert.equal(resolveRuntimeDataDir(cliPath, `  ${configuredDataDir}  `), path.resolve(configuredDataDir));

  // Blank override uses a non-empty sibling data directory when present.
  await writeFile(path.join(siblingDataDir, "catalog.json"), "{}", "utf-8");
  assert.equal(resolveRuntimeDataDir(cliPath, "   "), path.resolve(siblingDataDir));
  assert.equal(resolveRuntimeDataDir(cliPath), path.resolve(siblingDataDir));
});

test("solver path resolution defaults to sibling ArkInfraCalc and pins explicit INFRA_CLI_PATH without fallback", (context) => {
  const previousCoreRoot = process.env.INFRA_CORE_ROOT;
  context.after(() => {
    if (previousCoreRoot === undefined) delete process.env.INFRA_CORE_ROOT;
    else process.env.INFRA_CORE_ROOT = previousCoreRoot;
  });

  const repoRoot = path.resolve("workspace", "RIIC-Web");
  delete process.env.INFRA_CORE_ROOT;
  assert.equal(resolveInfraCoreRoot(repoRoot), path.resolve(repoRoot, "..", "ArkInfraCalc"));
  assert.equal(resolveInfraCoreRoot(repoRoot, "   "), path.resolve(repoRoot, "..", "ArkInfraCalc"));

  const envRoot = path.resolve("env-configured", "ArkInfraCalc");
  process.env.INFRA_CORE_ROOT = `  ${envRoot}  `;
  assert.equal(resolveInfraCoreRoot(repoRoot), envRoot);

  const customRoot = path.resolve("custom", "solver-checkout");
  assert.equal(resolveInfraCoreRoot(repoRoot, `  ${customRoot}  `), customRoot);

  const explicitCli = path.resolve("explicit", "infra-cli.exe");
  assert.deepEqual(
    selectCliCandidates({
      configuredCliPath: `  ${explicitCli}  `,
      activeCliPath: path.resolve("active", "infra-cli.exe"),
      repoRoot,
      bundledCliRoot: path.join(repoRoot, "bin"),
      coreRoot: customRoot,
      platform: "win32",
    }),
    [explicitCli],
  );

  const discovered = selectCliCandidates({
    configuredCliPath: "   ",
    repoRoot,
    bundledCliRoot: path.join(repoRoot, "bin"),
    coreRoot: customRoot,
    platform: "win32",
  });
  assert.equal(discovered[0], path.resolve(repoRoot, "bin", "infra-cli.exe"));
  assert.ok(discovered.includes(path.resolve(customRoot, "target", "release", "infra-cli.exe")));
});

