---
name: riic-mcp
description: Guidance for AI agents using the RIIC-MCP server (Arknights Closure Infrastructure Terminal / 可露希尔基建终端). Use whenever solving Arknights RIIC base schedules, querying base skills or knowledge base docs, calculating recruitment tags, mastery training plans, or daily base production through RIIC-MCP tools. Optimizes tool order, saves user points, handles local MAA operbox JSON, and recovers cleanly from billing/rate-limit errors.
---

# RIIC-MCP Agent Usage Skill

Use this skill whenever the user asks about **Arknights (《明日方舟》) base scheduling (基建排班), base skills, recruitment tags, mastery training, or daily production** and `riic-mcp` tools are available.

## 1. Cost & Priority Rules (Follow Strictly)

`RIIC-Web` enforces per-tool fixed-point billing and per-tool concurrency/rate limits. Always check the live pricing badge shown in each tool's description (or call `get_account_info` / read `riic://tools`), because admins can adjust fees dynamically.

Default cost tiers:
- **Free (`0` points) — call freely first**:
  - `get_account_info`: check remaining points, cloud MAA availability, and per-tool limits.
  - `resolve_operator`: disambiguate operator aliases/nicknames and check mastery eligibility.
  - `query_skills`: look up official base skill texts, tags, and unlock elite levels.
  - `kb_route` → `kb_read`: locate and read public RIIC knowledge base articles.
  - `load_agent_skill`: load site-curated domain analysis guides (whitelist IDs).
  - `preview_solve_defaults`: preview default layout, recipes, rotation, and operator pool source without spending points.
  - `diagnose_account`: inspect operator roster overview.
- **Light analysis (`0.1` points) — confirm inputs before calling**:
  - `calculate_recruitment`, `calculate_mastery`, `analyze_daily_production`.
- **Heavy solver (`1` point) — NEVER call speculatively**:
  - `solve_schedule`.

**Rule**: Never guess operator names, layout presets, or box sources before spending points. Resolve ambiguity with free tools first.

## 2. Recommended Tool Workflows

### A. Base Schedule Solving (`solve_schedule`)
1. Call `get_account_info` + `preview_solve_defaults` (both free) to check:
   - Whether `wallet.totalPoints` covers the live `solve_schedule` fee;
   - Whether `capabilities.cloudMaaBox` is `true` or if the user must provide a local MAA `operbox` JSON (or accept the all-E2 sample box);
   - Default `layoutPreset` (`243` / `252` / `153` / `333` / `342`), `scenario` (`balanced` / `orundum` / `money`), and `rotation`.
2. Confirm key parameters with the user (especially `includeMaa: true` if they want an importable MAA JSON file) and note the point cost.
3. Call `solve_schedule` **one call at a time** — default per-account concurrency is `1`; parallel calls return `409`.
4. Report daily production summary, shift rotation highlights, and `billing` (`chargedPoints`, `remainingPoints`).

### B. Base Skills & Mechanics Q&A (100% Free)
1. Unsure about an operator alias (e.g. "银老板", "阿米娅近卫") → `resolve_operator`.
2. Mechanics, team combos, dorm/morale/drone strategy → `kb_route` first, then `kb_read` on the top matching path (paginate with `offset` if truncated).
3. Exact skill wording or filter by room/tag → `query_skills`.
4. Base every numeric claim on tool outputs rather than memory.

### C. Recruitment / Mastery / Daily Production (`0.1` Points)
- **Recruitment**: pass normalized Chinese tags to `calculate_recruitment` (optionally with `operbox` to mark owned operators).
- **Mastery**: disambiguate `targetOperator` via free `resolve_operator` first, then call `calculate_mastery` with `current` (`0–2`) and `target` (`1–3`).
- **Daily production**: pass an array of exactly 3 days (`reportDays`, oldest first) of `{ lmd, goldValue, experience }` to `analyze_daily_production` (or omit to use the account's latest saved local report).

## 3. Passing Local MAA Operator Pool (`operbox`)

Tools with `supportsCustomOperbox: true` (`resolve_operator`, `calculate_recruitment`, `calculate_mastery`, `solve_schedule`) accept an optional `operbox` array compatible with MAA's `Arknights_OperBox_Export.json`:

```json
[
  {
    "id": "char_172_svrash",
    "name": "银灰",
    "elite": 2,
    "level": 90,
    "own": true,
    "potential": 1,
    "rarity": 6
  }
]
```

- If the user has a local MAA export file, read it and pass the array directly via `operbox` (max 1,000 entries, payload ≤ 512 KB).
- Do not fabricate fake operator entries; pass exact values from the user's file.

## 4. Handling Errors Safely

| Error / Status | Meaning | Correct Agent Action |
|---|---|---|
| `401` | Invalid, revoked, or expired `riic_api_...` key | Stop calling tools; ask user to generate a new key on `/api-keys`. |
| `402` | Insufficient points | Call `get_account_info` to show current balance and tell user to top up on `/billing`. |
| `403` | Email unverified, service disabled, or admin-only rollout | Inform user clearly (verify email on `/settings` or check site rollout status); do not retry. |
| `404` | Tool disabled or removed | Re-run `tools/list` and adapt to currently enabled tools. |
| `409` | Concurrent `solve_schedule` or duplicate idempotency key | Wait for the in-flight solve to complete; never fire parallel solves. |
| `429` | Per-API rate limit, global concurrency full, or zero-balance free cap | Honor `Retry-After` seconds before retrying once; do not loop tightly. |
| `5xx` | Upstream execution or solver failure | Reassure user that any charged points were **automatically refunded**, then offer a single retry if desired. |
