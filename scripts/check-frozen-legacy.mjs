import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const RETIRED_LEGACY_FILES = [
  "apps/arknights/src/maa-import-export.ts",
  "packages/platform-server/src/plan-protocol.ts",
  "packages/platform-server/src/serve-client.ts",
  "packages/platform-server/src/solver-fallback.ts",
  "scripts/mood-effect-templates.mjs",
  "scripts/mood-source-slots.mjs",
];

const FROZEN_MODULE_STEMS = [
  "manual-schedule-evaluator",
  "manual-schedule-native-evaluator",
  "lib/infra-eval/client",
  "mood-simulation/engine",
  "mood-simulation/catalog-additions",
  "mower-plan",
];

const GUARDED_RUNTIME_DIRS = [
  "apps/arknights/src/app",
  "apps/arknights/src/routes",
  "apps/arknights/src/server",
  "apps/arknights/src/components",
  "packages/platform-server/src",
];

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/iu;
const TEST_FILE_RE = /\.(?:test|integration\.test)\.[^.]+$/iu;
const SKILL_TAG_REGEX_PATTERN = /<@cc\\?\.|\\u003c@cc\\?\.|mood-effect-templates|mood-source-slots/u;

function normalizeRel(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

async function exists(absPath) {
  try {
    await access(absPath);
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(dirPath) {
  const results = [];
  if (!(await exists(dirPath))) {
    return results;
  }
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".output" || entry.name === "dist") {
        continue;
      }
      results.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function stripComments(sourceText) {
  return sourceText
    .replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

function lineNumberAt(text, offset) {
  return text.slice(0, offset).split("\n").length;
}

export function findRuntimeFrozenImports(sourceText) {
  const hits = [];
  const cleaned = stripComments(sourceText);
  const patterns = [
    /(?:^|\n)[ \t]*(?:import|export)[ \t]+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gu,
    /(?:^|\n)[ \t]*import[ \t]+["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    for (const match of cleaned.matchAll(pattern)) {
      const specifier = match[1];
      for (const stem of FROZEN_MODULE_STEMS) {
        if (specifier.includes(stem)) {
          hits.push({ line: lineNumberAt(cleaned, match.index), specifier, stem });
        }
      }
    }
  }
  return hits;
}

export async function checkFrozenLegacyTree(rootDir = process.cwd()) {
  const violations = [];

  for (const relPath of RETIRED_LEGACY_FILES) {
    if (await exists(path.join(rootDir, relPath))) {
      violations.push(`Retired legacy file resurrected: ${relPath}`);
    }
  }

  const solverContractPath = path.join(rootDir, "packages/contracts/solver-http.ts");
  if (await exists(solverContractPath)) {
    const contractText = await readFile(solverContractPath, "utf8");
    if (/\bSolverJsonValue\b/u.test(contractText)) {
      violations.push("packages/contracts/solver-http.ts contains forbidden untyped SolverJsonValue");
    }
  }

  for (const relDir of GUARDED_RUNTIME_DIRS) {
    const files = await walkFiles(path.join(rootDir, relDir));
    for (const file of files) {
      const rel = normalizeRel(path.relative(rootDir, file));
      if (!CODE_FILE_RE.test(rel) || TEST_FILE_RE.test(rel)) {
        continue;
      }
      const text = await readFile(file, "utf8");
      for (const hit of findRuntimeFrozenImports(text)) {
        violations.push(
          `${rel}:${hit.line} runtime import of frozen legacy module "${hit.stem}" (${hit.specifier})`,
        );
      }
    }
  }

  const scriptFiles = await walkFiles(path.join(rootDir, "scripts"));
  for (const file of scriptFiles) {
    const rel = normalizeRel(path.relative(rootDir, file));
    if (
      !CODE_FILE_RE.test(rel) ||
      TEST_FILE_RE.test(rel) ||
      rel === "scripts/check-frozen-legacy.mjs" ||
      rel === "scripts/check-public-repository.mjs"
    ) {
      continue;
    }
    const text = await readFile(file, "utf8");
    const lines = text.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      if (SKILL_TAG_REGEX_PATTERN.test(lines[i])) {
        violations.push(`${rel}:${i + 1} forbidden skill rich-text tag parser/template reference`);
      }
    }
  }

  return violations;
}

async function main() {
  const violations = await checkFrozenLegacyTree(process.cwd());
  if (violations.length > 0) {
    process.stderr.write(`Frozen legacy guard failed:\n${violations.map((v) => `- ${v}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("Frozen legacy guard passed: 0 resurrected modules, 0 runtime frozen imports, 0 script tag compilers.\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
