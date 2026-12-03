import { readdirSync, statSync } from "node:fs";
import path from "node:path";

export const DEFAULT_INFRA_CORE_DIR_NAME = "ArkInfraCalc";

export function resolveInfraCoreRoot(
  repoRoot: string,
  configuredCoreRoot = process.env.INFRA_CORE_ROOT,
) {
  const configured = configuredCoreRoot?.trim();
  return path.resolve(/* turbopackIgnore: true */ configured || path.join(repoRoot, "..", DEFAULT_INFRA_CORE_DIR_NAME));
}

export function selectCliCandidates(options: {
  configuredCliPath?: string;
  activeCliPath?: string;
  repoRoot: string;
  bundledCliRoot: string;
  coreRoot: string;
  platform?: NodeJS.Platform;
}) {
  const configured = options.configuredCliPath?.trim();
  if (configured) {
    return [path.resolve(configured)];
  }
  const platform = options.platform ?? process.platform;
  const platformCliName = platform === "win32" ? "infra-cli.exe" : "infra-cli";
  const fallbackCliName = platform === "win32" ? "infra-cli" : "infra-cli.exe";
  const candidates = [
    options.activeCliPath?.trim(),
    path.join(options.bundledCliRoot, platformCliName),
    path.join(options.repoRoot, platformCliName),
    path.join(options.bundledCliRoot, fallbackCliName),
    path.join(options.repoRoot, fallbackCliName),
    path.join(options.coreRoot, "target", "release", platformCliName),
    path.join(options.coreRoot, "target", "debug", platformCliName),
    path.join(options.coreRoot, "target", "release", fallbackCliName),
    path.join(options.coreRoot, "target", "debug", fallbackCliName),
  ].filter(Boolean) as string[];

  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}

function isNonEmptyDirectory(directory: string) {
  try {
    return statSync(directory).isDirectory() && readdirSync(directory).length > 0;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export type SolverDeploymentMode = "http" | "cli";

export function resolveSolverBackendUrl(
  configuredSolverUrl = process.env.INFRA_SOLVER_URL,
): string | null {
  const configured = configuredSolverUrl?.trim();
  if (!configured) return null;
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch (cause) {
    throw new Error(`INFRA_SOLVER_URL is not a valid URL: ${configured}`, { cause });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`INFRA_SOLVER_URL must use http or https protocol: ${configured}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function resolveSolverMode(
  configuredMode = process.env.INFRA_SOLVER_MODE,
  configuredSolverUrl = process.env.INFRA_SOLVER_URL,
): SolverDeploymentMode {
  const mode = configuredMode?.trim().toLowerCase();
  if (mode === "http") {
    return "http";
  }
  if (mode === "cli") {
    if (configuredSolverUrl?.trim()) {
      throw new Error("INFRA_SOLVER_MODE=cli conflicts with INFRA_SOLVER_URL.");
    }
    return "cli";
  }
  if (mode) {
    throw new Error(`INFRA_SOLVER_MODE must be "http" or "cli", got "${mode}".`);
  }
  return resolveSolverBackendUrl(configuredSolverUrl) ? "http" : "cli";
}

export function isHttpSolverBackendConfigured(
  configuredSolverUrl = process.env.INFRA_SOLVER_URL,
  configuredMode = process.env.INFRA_SOLVER_MODE,
): boolean {
  return resolveSolverMode(configuredMode, configuredSolverUrl) === "http";
}

export function resolveRuntimeDataDir(cliPath: string, configuredDataDir = process.env.ARKNIGHTS_INFRA_DATA_DIR) {
  const configured = configuredDataDir?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  const siblingDataDir = path.resolve(path.dirname(cliPath), "data");
  return isNonEmptyDirectory(siblingDataDir) ? siblingDataDir : null;
}
