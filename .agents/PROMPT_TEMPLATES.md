# 任务简报模板（精简版）

> 使用方法：填写 `[ ]` 中的内容即可，无需重复粘贴 shell 命令或逐步口头确认；既有授权覆盖的 UI、修复与文档任务可直接推进，仅新业务语义、资产处置或生产副作用需先拍板。冻结遗留清单由 `scripts/check-frozen-legacy.mjs` 自动守护，本文不再重复罗列。

## 统一任务简报

```text
目标应用 / 模块：[arknights / endfield / platform-server / shell / drizzle]
用户可见结果：[一句话说明用户能观察到的行为变化]
允许修改范围：[目录或模块边界；默认严守工作区隔离与薄壳原则]
失败时的业务后果：[如果改错会影响什么，例如排班错误、资产丢失、计费异常或契约漂移]
必激活 Skill / 规则：[按需选用下表 1-2 项]
必过门禁：[合法正例 + 最小非法反例；涉及契约/迁移/发布时明确要求真实消费端与必跑结果核对]
```

## 按需求类型选用 Skill 与门禁

| 需求类型 | 按需 Skill / 路径规则 | 核心门禁要点 |
|---|---|---|
| **UI / 样式 / 三语 i18n** | `02-thin-shell-and-frozen-legacy.md` | 不夹带计算或正则；三语同步；通过 `check:public-repository`、`test:workspace`、`check:types` |
| **新干员 / 游戏数据 / 译名** | `game-truth-source-gate` | 只查锁定真源，缺依据标 `knowledge-gap` 停手；优先 `sync-*` 脚本；通过 `assets:check` |
| **排班交互 / 海报 / MAA·Mower** | `third-party-schedule-contract` + `01-contract-and-projection.md` | 力学与解析归上游 Rust；透传 `warnings`/`lossy_notes`；经 `public-plan.ts` 白名单脱敏 |
| **跨端 HTTP 契约扩展** | `01-contract-and-projection.md` + 上游 `riic-cross-repo-sync` | 仅由 `export-contracts` 同步 `solver-http.ts`；联动缓存键与投影；开启 `REQUIRE_HTTP_CONTRACT_SMOKE=1` 跑真实冒烟与 `check-required-results.mjs` |
| **缓存 / 云同步 / 迁移 / 计费** | `player-asset-zero-loss` + `03-asset-zero-loss.md` | 历史资产零丢失；计费 fail-closed；`drizzle/` 迁移经 `scripts/migrate-db.mts` 账本前缀预检 |
| **线上缺陷回归 / 测试补强** | `real-contract-e2e-gate` + `04-anti-test-theater.md` | 先定位 Earliest Owner；改前必败、改后必过；禁源码扫描伪测试与孤儿测试；分栏汇报 Mock 与真实进程实测 |
