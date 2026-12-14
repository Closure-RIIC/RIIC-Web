# @riic/agent-tools-arknights

The 15 deterministic Arknights agent tools as **AI SDK 7 `tool()` + zod**, grouped into 5 on-demand toolsets.
Host-agnostic: no `@tanstack/react-start/server-only`, no `apps/*` imports, no re-implemented game mechanics
(blueprints, recipes and manual-operbox rules come from `@riic/arknights-domain`).

| Toolset (`createTools`) | Tools | Flags |
|---|---|---|
| `core-lookup` | `query_skills`, `resolve_operator`, `read_schedule` | `alwaysActive` |
| `knowledge-rag` | `kb_route`, `kb_read`, `load_agent_skill` | |
| `calculators` | `calculate_mastery`, `calculate_training`, `calculate_recruitment` | |
| `account-health` | `diagnose_account`, `analyze_stock_and_training`, `analyze_daily_production`, `diagnose_account_health` | |
| `schedule-workflow` | `preview_solve_defaults`, `solve_schedule` | `requiresConfirmation` |

```ts
import { createArknightsToolsets } from "@riic/agent-tools-arknights";
const toolsets = createArknightsToolsets(deps); // ArknightsToolsetDefinition[] → ToolsetRegistry
```

## Dependency injection (`ArknightsToolDependencies`)

| Port | Host provides |
|---|---|
| `skland` | `loadStatus(userId)` / `loadInventory(userId)`; `null` = not bound |
| `workspace` | MAA operbox, sample operbox, saved plans, latest game report |
| `solver` | `runPlan`, `toPublicPlan`, `projectPlan` (incl. drone daily-production projection) |
| `artifacts` | `save` / `load` plan artifacts (conversation-scoped) |
| `knowledge` | `forContext(ctx)` → `KnowledgeSource` (filesystem clone or published `resources` version); optional hybrid `search` |
| `billing?` | optional per-call solver `charge` / `refund` (omit when the model gateway settles usage) |
| `domain` | the web app's existing pure calculators: `mastery`, `recruitment`, `training`, `catalog`, `health` |

`domain` exists because `mastery.ts`, `recruitment.ts`, `training-planner.ts`, `operatorPortraits.ts`,
`account-health-*.ts` still live in `apps/arknights/src`; the host passes the *existing* functions through
(one-to-one signatures, see `src/types.ts`). Nothing is duplicated.

## Schedule confirmation (HITL)

Primary path = AI SDK 7 native tool approval driven by `@riic/agent-core`: the `schedule-workflow` toolset exposes
`confirmations.solve_schedule` (`when` / `describe` / `applyPatch`, see `createSolveScheduleConfirmationSpec`).
`when` checks the user's request as well as the proposed layout, roster, rotation and scene. A sample roster
always requires approval. `describe(input, ctx)` resolves the proposal and shows the actual room levels,
products and counts for each layout and scene. The preview and solver share the same layout calculation.
`applyPatch` validates edits before the checkpoint advances. A layout or scene change clears overrides
from the previous configuration. Layouts without an orundum preset retain their own default production lines.

Defense in depth inside the tool (never solves or charges while something is assumed), first match wins:

1. `ctx.approvedCall` binds a native approval to the exact tool name, call ID and validated input.
2. `ctx.confirmation` — a resume value already given (`scheduleConfirmationDecisionSchema`:
   `{decision:"confirm"} | {decision:"modify", patch} | {decision:"cancel"}`).
3. `ctx.confirm(payload)` — inline hook. Control-flow errors (`GraphInterrupt`, …) are re-thrown.
4. Otherwise `{ solved:false, status:"confirmation_required", confirmation }` (`isScheduleConfirmationRequired`).

After confirmation the solver runs exactly the confirmed/edited config.

## Tests

`npm test --workspace @riic/agent-tools-arknights` — real: domain blueprints/recipes/manual-operbox rules, generated
operator & skill catalogs, AI SDK `tool()`, zod. Mocked: Skland, MAA, solver, artifact store, billing, knowledge corpus and
the web-app calculator ports (see header of `tests/helpers.ts`).
