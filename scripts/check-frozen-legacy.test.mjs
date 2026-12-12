import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { checkFrozenLegacyTree, findRuntimeFrozenImports } from "./check-frozen-legacy.mjs";

test("checkFrozenLegacyTree passes on the current repository tree", async () => {
  const violations = await checkFrozenLegacyTree(process.cwd());
  assert.deepEqual(violations, []);
});

test("findRuntimeFrozenImports ignores type-only imports and blocks runtime imports", () => {
  const typeOnly = findRuntimeFrozenImports(
    'import type { ManualEvaluationWarning } from "./manual-schedule-evaluator.ts";',
  );
  assert.deepEqual(typeOnly, []);

  const runtime = findRuntimeFrozenImports(
    'import { evaluateManualSchedule } from "../../manual-schedule-evaluator";',
  );
  assert.equal(runtime.length, 1);
  assert.equal(runtime[0].stem, "manual-schedule-evaluator");

  const multiLineRuntime = findRuntimeFrozenImports(
    'import {\n  evaluateMood,\n} from "../../../mood-simulation/engine.ts";',
  );
  assert.equal(multiLineRuntime.length, 1);
  assert.equal(multiLineRuntime[0].stem, "mood-simulation/engine");
});

test("checkFrozenLegacyTree rejects resurrected legacy files, runtime imports, and script regex compilers", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "riic-frozen-guard-"));
  try {
    await mkdir(path.join(tempRoot, "apps/arknights/src/app/api/schedule"), { recursive: true });
    await mkdir(path.join(tempRoot, "scripts"), { recursive: true });

    await writeFile(path.join(tempRoot, "apps/arknights/src/maa-import-export.ts"), "export {};\n");
    await writeFile(
      path.join(tempRoot, "apps/arknights/src/app/api/schedule/bad.ts"),
      'import { evalMood } from "../../../mood-simulation/engine.ts";\nexport { evalMood };\n',
    );
    await writeFile(
      path.join(tempRoot, "scripts/bad-mood.mjs"),
      'const re = /<@cc\\.vup>/;\nexport { re };\n',
    );

    const violations = await checkFrozenLegacyTree(tempRoot);
    assert.equal(violations.length, 3);
    assert.match(violations[0], /maa-import-export\.ts/);
    assert.match(violations[1], /mood-simulation\/engine/);
    assert.match(violations[2], /bad-mood\.mjs/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
