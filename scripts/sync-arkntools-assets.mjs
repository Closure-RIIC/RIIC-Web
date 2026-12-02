#!/usr/bin/env node
/* global console */

import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";

import { ARKNTOOLS_REPOSITORY, checkGeneratedAssets, generateAssets } from "./arkntools-assets-lib.mjs";
import { GITHUB_TOOLBOX, GITLAB_TOOLBOX } from "./arkntools-upstream.mjs";

function parseArguments(argv) {
  const options = { check: false, allowRemovals: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--allow-removals") options.allowRemovals = true;
    else if (argument === "--source") options.sourceRoot = argv[++index];
    else if (argument === "--source-sha") options.sourceSha = argv[++index];
    else if (argument === "--source-repository") {
      options.sourceRepository = argv[++index];
      if (!options.sourceRepository || options.sourceRepository.startsWith("--")) throw new Error("--source-repository 必须提供仓库地址。");
    }
    else if (argument === "--portraits-source") options.portraitsRoot = argv[++index];
    else if (argument === "--portraits-source-sha") options.portraitsSha = argv[++index];
    else if (argument === "--building-data") options.buildingDataPath = argv[++index];
    else throw new Error(`未知参数：${argument}`);
  }
  return options;
}

const options = parseArguments(process.argv.slice(2));
const outputRoot = process.cwd();

if (options.check) {
  const manifest = await checkGeneratedAssets(outputRoot);
  console.log(`arkntools 资源校验通过：${manifest.counts.operators} 名干员、${manifest.counts.buildingSkills} 个基建技能、${manifest.counts.productIcons} 张产物图标、来源 ${manifest.source.commit.slice(0, 12)}。`);
} else {
  if (!options.sourceRoot || !options.sourceSha || !options.portraitsRoot || !options.portraitsSha || !options.buildingDataPath) {
    throw new Error("同步时必须同时提供 --source、--source-sha、--portraits-source、--portraits-source-sha 和 --building-data。");
  }
  const sourceRepository = options.sourceRepository ?? ARKNTOOLS_REPOSITORY;
  if (![GITHUB_TOOLBOX, GITLAB_TOOLBOX].includes(sourceRepository)) throw new Error("工具箱来源仓库无效。");
  if (!/^[0-9a-f]{40}$/i.test(options.sourceSha)) throw new Error("必须提供 40 位上游 commit SHA。");
  const git = (...args) => execFileSync("git", ["-C", path.resolve(options.sourceRoot), ...args], { encoding: "utf8" }).trim();
  const actualSha = git("rev-parse", "--verify", "HEAD^{commit}");
  if (actualSha.toLowerCase() !== options.sourceSha.toLowerCase()) throw new Error("工具箱 checkout 的 HEAD 与来源 commit 不一致。");
  const origin = git("remote", "get-url", "origin");
  if (origin !== sourceRepository && origin !== `${sourceRepository}.git`) throw new Error("工具箱 checkout 的 origin 与来源仓库不一致。");
  const result = await generateAssets({
    sourceRoot: path.resolve(options.sourceRoot),
    sourceSha: options.sourceSha,
    sourceRepository,
    portraitsRoot: path.resolve(options.portraitsRoot),
    portraitsSha: options.portraitsSha,
    buildingDataPath: path.resolve(options.buildingDataPath),
    outputRoot,
    allowRemovals: options.allowRemovals,
  });
  console.log(JSON.stringify({ ...result.manifest, removedManagedFiles: result.removals.length }, null, 2));
}
