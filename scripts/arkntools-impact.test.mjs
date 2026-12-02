import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { changeLines, renderCatalogImpact } from "./arkntools-impact.mjs";

const summaryScript = fileURLToPath(new URL("./arkntools-pr-summary.mjs", import.meta.url));
const ref = (id, index, elite = 0, level = 1) => ({ id, index, elite, level });
const operator = (id, name, buildingSkills, version = "old") => ({ id, name, buildingSkills, portrait: `/images/operator-portraits/${id}.webp?v=${version}` });
const definition = (name, descriptionRich = "基础效果", icon = "/images/building-skills/common.png") => ({ name, descriptionRich, icon });

test("arkntools impact compares operator identities, skill references and definitions independently", () => {
  const beforeOperators = [operator("char_a", "原名", [ref("train_a", 1), ref("base_a", 2), ref("gone", 3)]), operator("char_old", "同名", [])];
  const operators = [operator("char_new", "同名", [ref("control_train_spd_010", 1)]), operator("char_a", "新名", [ref("fresh", 3), ref("train_a", 2, 2, 1), ref("base_a", 1)], "new")];
  const beforeSkills = { train_a: definition("指导"), base_a: definition("协力"), gone: definition("退役") };
  const skills = { train_a: definition("指导", "上调效果"), base_a: definition("协力Ⅱ", "基础效果", "/images/building-skills/new.png"), fresh: definition("新技"), control_train_spd_010: definition("训练加成") };
  const body = renderCatalogImpact({ beforeOperators, operators, beforeSkills, skills, changedImages: new Set(), moodCoverage: null }).join("\n");
  assert.match(body, /新增干员（1）[^\n]*\n {2}- `同名`（`char_new`）/);
  assert.match(body, /移除干员（1）[^\n]*\n {2}- `同名`（`char_old`）/);
  assert.ok(body.includes("`char_a`：`原名` → `新名`"));
  assert.match(body, /已有干员头像变更（1）[^\n]*\n {2}- `新名`（`char_a`）/);
  assert.match(body, /`新名`（`char_a`） \/ `指导`（`train_a`）：顺序 `1` → `2`；解锁 精英 `0` \/ 等级 `1` → 精英 `2` \/ 等级 `1`/);
  assert.match(body, /`新技`（`fresh`）：新增绑定[\s\S]*`退役`（`gone`）：移除绑定/);
  assert.match(body, /`协力Ⅱ`（`base_a`）；[^\n]*改名 `协力` → `协力Ⅱ`；图标路径变更/);
  assert.match(body, /`指导`（`train_a`）；[^\n]*技能原文变更/);
  assert.match(body, /删除技能定义（1）[^\n]*\n {2}- `退役`（`gone`）；关联干员（同步前后）：`新名`（`char_a`）/);
  const mastery = body.split("### 专精计时")[1].split("### 心情模拟")[0];
  assert.match(mastery, /`train_a`[^\n]*解锁/);
  assert.match(mastery, /`train_a`[^\n]*原文变更，需核对数值规则/);
  assert.match(mastery, /Agent 专精中枢加成的绑定或解锁输入（1）[^\n]*\n {2}- `同名`（`char_new`） \/ `训练加成`（`control_train_spd_010`）/);
  assert.doesNotMatch(mastery, /`base_a`|`fresh`/);
  assert.match(body, /未取得待适配覆盖报告，无法判断覆盖状态/);
});

test("arkntools impact ignores serialization order and keeps large change lists bounded", () => {
  const a = ref("base_a", 1), b = ref("base_b", 2);
  const beforeOperators = [operator("char_a", "甲", [a, b]), operator("char_b", "乙", [])];
  const operators = [beforeOperators[1], operator("char_a", "甲", [b, a])];
  const skill = definition("技能");
  const beforeSkills = { base_a: { ...skill, tags: ["乙", "甲"] }, base_b: skill };
  const skills = { base_b: skill, base_a: { ...skill, tags: ["甲", "乙"] } };
  const body = renderCatalogImpact({ beforeOperators, operators, beforeSkills, skills, changedImages: new Set(), moodCoverage: { pending: [] } }).join("\n");
  assert.doesNotMatch(body, /\*\*/);
  assert.match(body, /未列出待适配项；不据此判定引擎支持/);
  const capped = changeLines("测试", Array.from({ length: 35 }, (_, id) => `记录 ${id}`));
  assert.equal(capped.length, 21);
  assert.match(capped[0], /测试（35）.*另 15 项/);
});

test("arkntools PR summary reads same-run mood data and reports changed icon bytes without Markdown injection", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "arkntools-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // This throwaway repository never reads the real repository's index, config, hooks or credentials.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "no-global-config") });
  const git = (...args) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  const put = async (file, contents) => {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  };
  const json = (file, value) => put(file, JSON.stringify(value));
  const iconFile = "apps/arknights/public/images/building-skills/common.png";
  git("init", "--quiet", "--template=");
  await put(iconFile, "\u0000previous");
  git("add", "--", iconFile);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture baseline");
  await put(iconFile, "\u0000updated");

  const generated = "packages/arknights-domain/src/generated/arkntools";
  const appGenerated = "apps/arknights/src/generated";
  const injected = "`\r\n## 假标题 <img> [点击](https://bad.invalid) @team/person\u202e";
  const op = operator("char_a", injected, [ref("base_a", 1)]);
  const skill = { base_a: definition(injected) };
  const provenance = { repository: injected, commit: injected };
  const moodFile = `${generated}/mood-coverage.json`;
  await Promise.all([
    json("before-operators.json", [op]), json("before-skills.json", skill),
    json(`${generated}/operator-catalog.json`, [op]), json(`${generated}/building-skill-catalog.json`, skill),
    json(`${generated}/source.json`, { source: provenance, portraitsSource: provenance, counts: { portraits: 1, buildingSkillIcons: 1, productIcons: 0 } }),
    json(`${appGenerated}/training-planner-data.json`, { operators: {}, items: {}, source: provenance }),
    json(`${appGenerated}/recruitment-data.json`, { operators: [{ id: "char_a", name: injected }], source: provenance }),
    json("packages/arknights-domain/src/generated/gacha-up.json", { [injected]: { six: ["char_a"] } }),
    json(moodFile, { pending: [{ operatorId: "char_a", name: injected, skillId: "base_a", skillName: injected, elite: 0, level: 30, reason: injected }] }),
  ]);
  const run = () => execFileSync(process.execPath, [summaryScript, "--before-operators", "before-operators.json", "--before-skills", "before-skills.json"], { cwd: root, env, encoding: "utf8", stdio: "pipe" });
  const body = run();
  assert.match(body, /同 ID 技能定义变更（1）[\s\S]*`base_a`[^\n]*同路径图标文件变更/);
  assert.match(body, /同步后待适配（1）[^\n]*\n {2}- [^\n]*`char_a`[^\n]*`base_a`[^\n]*精英 `0` \/ 等级 `30`/);
  assert.match(body, /｀ ## 假标题 <img> \[点击\]\(https:\/\/bad\.invalid\) ＠team\/person`/);
  const outsideCodeSpans = body.replace(/`[^`\r\n]+`/g, "");
  assert.doesNotMatch(outsideCodeSpans, /假标题|<img>|bad\.invalid|`/);
  assert.doesNotMatch(body, /[@\r\u202e]/u);
  await json(moodFile, { pending: "invalid" });
  assert.throws(run, /心情覆盖报告缺少待适配列表/);
});
