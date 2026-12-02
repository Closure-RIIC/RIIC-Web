import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";
import { classifyChanges } from "./ci-change-scope.mjs";

const read = relative => readFile(new URL("../" + relative, import.meta.url), "utf8");

test("the required PR status accepts complete checks or a planned documentation/resource skip", async () => {
  const workflow = await read(".github/workflows/workspace-packages.yml");
  const gate = workflow.split("  packages:\n")[1];
  assert.ok(gate);
  assert.match(gate, /needs: \[changes, checks, runtime\]/);
  assert.match(gate, /if: always\(\)/);
  const script = gate.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
  const gitExec = process.platform === "win32" ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim() : null;
  const gitBash = gitExec ? resolve(gitExec, "../../../bin/bash.exe") : null;
  const bash = process.env.TEST_BASH_PATH ?? (gitBash && existsSync(gitBash) ? gitBash : "bash");
  const run = values => spawnSync(bash, ["--noprofile", "--norc", "-c", script], { encoding: "utf8", windowsHide: true,
    env: { ...process.env, SCOPE_RESULT: "success", RUN_CORE: "true", CHECKS_RESULT: "success", RUNTIME_RESULT: "success", ...values } });
  assert.equal(run({}).status, 0);
  assert.equal(run({ RUN_CORE: "false", CHECKS_RESULT: "skipped", RUNTIME_RESULT: "skipped" }).status, 0);
  for (const status of ["failure", "cancelled", "skipped", ""]) {
    for (const field of ["SCOPE_RESULT", "CHECKS_RESULT", "RUNTIME_RESULT"]) assert.notEqual(run({ [field]: status }).status, 0, field + status);
  }
  assert.notEqual(run({ RUN_CORE: "" }).status, 0);
  assert.notEqual(run({ RUN_CORE: "false" }).status, 0);
  assert.equal(classifyChanges(["README.md", "docs/guide.md"]).runCore, false);
  assert.equal(classifyChanges(["docs/guide.md", "apps/arknights/src/app.tsx"]).runCore, true);
  assert.equal(classifyChanges([]).runCore, true);
});

test("resource publication skips test gates while requiring its build and exact planned statuses", async () => {
  const workflow = await read(".github/workflows/frontend-quality.yml");
  const gate = workflow.split("  quality:\n")[1].split("  deploy:\n")[0];
  const script = gate.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
  const gitExec = process.platform === "win32" ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim() : null;
  const gitBash = gitExec ? resolve(gitExec, "../../../bin/bash.exe") : null;
  const bash = process.env.TEST_BASH_PATH ?? (gitBash && existsSync(gitBash) ? gitBash : "bash");
  const run = values => spawnSync(bash, ["--noprofile", "--norc", "-c", script], { encoding: "utf8", windowsHide: true,
    env: { ...process.env, CHANGES_RESULT: "success", HYGIENE_RESULT: "success", DEPLOY_REQUIRED: "true", RUN_CORE: "true",
      RUN_CHECKS: "false", RUN_BROWSER: "false", RESOURCE_PUBLICATION: "true", RESOURCE_PUBLICATION_RESULT: "success",
      STATIC_RESULT: "skipped", LINT_RESULT: "skipped", TYPES_RESULT: "skipped", DATABASE_RESULT: "success", BUILD_RESULT: "success",
      BROWSER_E2E_RESULT: "skipped", BROWSER_BOUNDARIES_RESULT: "skipped", ...values } });
  assert.equal(run({}).status, 0);
  for (const result of ["failure", "skipped", "cancelled"]) assert.notEqual(run({ BUILD_RESULT: result }).status, 0);
  assert.notEqual(run({ RESOURCE_PUBLICATION_RESULT: "skipped" }).status, 0);
  assert.notEqual(run({ RUN_CHECKS: "true" }).status, 0, "ordinary code releases cannot skip tests");
});

test("PR path filters cannot strand required checks, and main runs never share a cancellation group", async () => {
  const pr = await read(".github/workflows/workspace-packages.yml");
  assert.match(pr, /classifyAppChanges\(repo\.diff\(base, head\)/);
  assert.match(pr, /matrix\.suite == 'logic' && needs\.changes\.outputs\.check_arknights == 'true'/);
  assert.match(pr, /npm test && node --test --experimental-strip-types --experimental-test-module-mocks apps\/arknights\/src\/server\/agent\/gateway-answer-stream\.test\.ts/);
  const release = await read(".github/workflows/frontend-quality.yml");
  const automation = await read(".github/workflows/pr-automation-request.yml");
  assert.match(automation, /group: pr-automation-request-\$\{\{ github\.event\.pull_request\.number \}\}\s+cancel-in-progress: true/);
  assert.doesNotMatch(pr.split("  pull_request:\n")[1].split("  push:\n")[0], /paths/);
  assert.match(pr, /github\.event\.pull_request\.number \|\| github\.ref/);
  assert.match(pr, /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}/);
  assert.doesNotMatch(pr.split("  push:\n")[1].split("  workflow_dispatch:")[0], /ci\/actions-performance/);
  assert.match(release, /group: post-merge-release-\$\{\{ github\.ref \}\}-\$\{\{ github\.run_id \}\}/);
  assert.match(release, /cancel-in-progress: false/);
});

test("every new parallel check still participates in the release gate", async () => {
  const release = await read(".github/workflows/frontend-quality.yml");
  assert.match(release.split("  type_checks:\n")[1].split("  database_checks:\n")[0], /if: always\(\) && \(github\.event_name == 'schedule' \|\| \(needs\.changes\.outputs\.run_core == 'true' && needs\.changes\.outputs\.scope != 'operator-data'\)\)/);
  const gate = release.split("  quality:\n")[1].split("  deploy:\n")[0];
  for (const job of ["static_checks", "lint_checks", "type_checks", "database_checks", "release_artifact", "browser_e2e", "browser_boundaries"]) {
    assert.ok(gate.includes("needs." + job + ".result"), job);
  }
  for (const result of ["STATIC", "LINT", "TYPES"]) assert.ok(gate.includes('verify_result "$RUN_CHECKS" "$' + result + '_RESULT"'), result);
  for (const result of ["DATABASE", "BUILD"]) assert.ok(gate.includes('verify_result "$RUN_CORE" "$' + result + '_RESULT"'), result);
  for (const result of ["BROWSER_E2E", "BROWSER_BOUNDARIES"]) assert.ok(gate.includes('verify_result "$RUN_BROWSER" "$' + result + '_RESULT"'), result);
  const pr = await read(".github/workflows/workspace-packages.yml");
  for (const command of ["npm run check:types", "npm run lint", "npm run check:i18n", "npm run test:workspace",
    "npm run test:platform", "npm run test:endfield", "npm run test:endfield:skland", "npm run test:platform:integration",
    "npm run test:admin-preview", "test-endfield-changelog-e2e.mjs", "test-platform-runtime.mjs", "test-endfield-access.mjs",
    "endfield-deploy.test.py", "endfield-transfer.test.py", "stage-app-release.mjs --app endfield", "stage-app-release.mjs --app platform"]) {
    assert.ok(pr.includes(command), command);
  }
});

test("default workspace builds retain both application typechecks and runtime preparation", async () => {
  const pkg = JSON.parse(await read("package.json"));
  assert.equal(pkg.scripts["build:all"], "node scripts/build-all.mjs");
  const all = await read("scripts/build-all.mjs");
  assert.match(all, /\["scripts\/build-app\.mjs", "arknights"\]/);
  assert.match(all, /\["scripts\/build-app\.mjs", "endfield"\]/);
  assert.match(all, /scripts\/build-platform\.mjs/);
  assert.doesNotMatch(all, /--skip-types/);
  const app = await read("scripts/build-app.mjs");
  assert.match(app, /if \(!options\.includes\("--skip-types"\)\)/);
  assert.match(app, /scripts\/prepare-standalone\.mjs/);
});

test("the database gate accepts only the planned success or deliberate skip", async () => {
  const release = await read(".github/workflows/frontend-quality.yml");
  const gate = release.split("  database_checks:\n")[1].split("  database_integration:\n")[0];
  assert.match(gate, /needs: \[changes, database_integration\]/);
  assert.match(gate, /if: always\(\) && needs\.changes\.outputs\.run_core == 'true'/);
  const script = gate.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
  const gitExec = process.platform === "win32" ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim() : null;
  const gitBash = gitExec ? resolve(gitExec, "../../../bin/bash.exe") : null;
  const bash = process.env.TEST_BASH_PATH ?? (gitBash && existsSync(gitBash) ? gitBash : "bash");
  const run = values => spawnSync(bash, ["--noprofile", "--norc", "-c", script], { encoding: "utf8", windowsHide: true,
    env: { ...process.env, GITHUB_STEP_SUMMARY: "/dev/null", CHANGES_RESULT: "success", RUN_DATABASE: "true", DATABASE_RESULT: "success", ...values } });
  assert.equal(run({}).status, 0);
  assert.equal(run({ RUN_DATABASE: "false", DATABASE_RESULT: "skipped" }).status, 0);
  for (const status of ["failure", "cancelled", "skipped", ""]) assert.notEqual(run({ DATABASE_RESULT: status }).status, 0);
  for (const status of ["failure", "cancelled", "success", ""]) assert.notEqual(run({ RUN_DATABASE: "false", DATABASE_RESULT: status }).status, 0);
  for (const status of ["failure", "cancelled", "skipped", ""]) assert.notEqual(run({ CHANGES_RESULT: status }).status, 0);
  for (const value of ["", "unknown"]) assert.notEqual(run({ RUN_DATABASE: value }).status, 0);
  const integration = release.split("  database_integration:\n")[1].split("  release_artifact:\n")[0];
  assert.match(integration, /if: needs\.changes\.outputs\.run_database == 'true'/);
  for (const command of ["npm run db:generate", "npm run db:migrate", "npm run auth:check", "npm run test:auth-integration", "npm run test:quality-integration"]) {
    assert.ok(integration.includes(command), command);
  }
});
