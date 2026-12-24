# Frontend Solver Integration Guide (HTTP v1)

The website backend and plan task worker communicate with a resident `infra-cli http-serve` HTTP v1 service (`contract_version = 2`, `schedule_model = "isomorphic_shifts_v1"`) through the shared typed client `packages/platform-server/src/solver-http-client.ts` and generated contract `packages/contracts/solver-http.ts`.

> Historical note: The legacy NDJSON `infra-cli serve` / `plan.compute` stdio transport has been retired from `RIIC-Web`. Only the internal Check service (`ArknightsInfraCalc-check`) retains dual-protocol compatibility (`http-v1` + `stdio-serve` fallback) to compare historical solver bundles.

## Transport & Endpoints

Start the resident solver backend with:

```bash
infra-cli http-serve --bind 127.0.0.1:8787 --job-spool-dir <spool-dir>
```

- Fast lane endpoints (millisecond-class, bounded concurrency isolated from slow solves):
  - `GET /healthz`: liveness & `data_fingerprint` / `http_api_version: "v1"`.
  - `GET /v1/capabilities`: advertises `http_api_version: "v1"`, `contract_version: 2`, `schedule_model: "isomorphic_shifts_v1"`, `solver_executable_sha256`, `solver_git_commit`, `solver_built_at`, `data_fingerprint`, `features[]`, and `lanes` status.
  - `POST /v1/manual/evaluate`: single-source manual schedule efficiency evaluation.
  - `POST /v1/mood/simulate` & `POST /v1/mood/rates`: mood trajectory and instantaneous rate simulation.
  - `POST /v1/schedule/import` & `POST /v1/schedule/export`: canonical MAA/Mower import and export with `lossy_notes`.
- Slow lane endpoints (bounded Rayon/Semaphore pool with cancellation and spooling):
  - `POST /v1/solve`: synchronous solve returning `{ contract_version: 2, profile, schedule, training_advice }`.
  - `POST /v1/jobs`, `GET /v1/jobs/:job_id`, `DELETE /v1/jobs/:job_id`: asynchronous job submission, polling, and identity-checked cancellation keyed by `client_job_key`.

All request bodies use `#[serde(deny_unknown_fields)]` upstream; unknown fields, unsupported `contract_version`, or invalid layouts/operboxes return structured 4xx `ApiErrorResponse` (`{ code, message, retryable }`) without mutating server state.

## Capability Gate & Smoke Verification

Before accepting traffic or executing tasks, `SolverHttpClient` verifies:

1. `GET /healthz` returns `ok === true` and `http_api_version === "v1"`.
2. `GET /v1/capabilities` matches `http_api_version === "v1"`, `contract_version === 2`, `schedule_model === "isomorphic_shifts_v1"`, and advertises required features (`solve`, `jobs`, `manual_evaluate`, `mood_simulate`, `schedule_import`, `schedule_export`).
3. When `INFRA_CLI_EXPECTED_SHA256` is configured in managed deployments, readiness requires the live `solver_executable_sha256` to match the verified artifact; any mismatch makes `plannerReady` false fail-closed.

Real consumer contract smoke is provided by `scripts/http-contract-smoke.mjs` (default fail-closed; local cross-repo release verification sets `REQUIRE_HTTP_CONTRACT_SMOKE=1` against a candidate `infra-cli` binary and checks required scenario execution with `scripts/check-required-results.mjs`). It verifies both direct solver endpoints and Web's own `SolverHttpClient` wrapper on valid and invalid inputs. Public GitHub CI does not carry the private solver binary and does not execute this smoke job directly.

## Canonical Request & Response (`isomorphic_shifts_v1`)

`POST /v1/solve` sends inline `layout`, `operbox`, `labels`, and `options` with `contract_version: 2`:

```json
{
  "contract_version": 2,
  "layout": {
    "template": "243",
    "drone_cap": 235,
    "scenario": {},
    "rooms": []
  },
  "operbox": [],
  "labels": {
    "layout": "243",
    "operbox": "Current Box"
  },
  "options": {
    "rotation": "abc_12_6_6",
    "top": 20,
    "system_preferences": {},
    "maa_title": "My schedule",
    "fiammetta_enable": false
  }
}
```

The public `/api/plan` boundary validates 1–64 rooms and 1–1000 operators with unique non-empty IDs/names and rejects duplicates instead of rewriting arbitrary API payloads.

Successful responses return the isomorphic schedule model (`schedule.shifts[]`), `profile`, and optional `training_advice`, all generated from `ArkInfraCalc/crates/infra-core/src/contracts.rs` into `packages/contracts/solver-http.ts`. Single-shift (`single_24`), timed multi-shift, `auto_rotation`, and manual evaluations share the same `schedule.shifts[]` structure.

## Lifecycle

1. Ensure the resident `infra-cli http-serve` service passes `/healthz` and `/v1/capabilities` before publishing worker readiness; deployment readiness fails if capabilities mismatch or the backend is unreachable.
2. Submit queued plan tasks with stable `client_job_key` (`task:<taskId>:attempt:<attempt>`), verify response identity headers (`x-solver-executable-sha256`, `x-solver-data-fingerprint`, `x-solver-git-commit`), and enforce identity-checked `DELETE /v1/jobs/:job_id` on timeout or cancellation.
3. Atomically persist compact `run-envelope.json` diagnostic artifacts and finalize them asynchronously as documented below; malformed envelopes are quarantined immediately and retained at most 30 days.

## Public API boundary

The CLI response is an internal transport object. It must never be returned directly from a HTTP route handler.

`packages/platform-server/src/infra.ts` may retain CLI paths, commands, stdout, stderr, serve requests/responses, the ping observation and run-directory metadata for local diagnostics. Feedback looks up that exact private run by diagnostic ID and copies its solver observation into private `meta.json`; old or missing runs use `solver: null`. `packages/platform-server/src/public-plan.ts` is the required boundary before `/api/plan`: it constructs a new allowlisted DTO containing profile, MAA, rotation, duration, an opaque diagnostic ID and, when supplied by the current Worker, optional `trainingRoom` and `trainingAdvice` values parsed through their own strict public contracts. The optional Worker `trainingRoom` result remains separate from `maa.plans[*].rooms`. Explicit manual assignments and imported MAA files may carry the public `training` room protocol (`operatorsA`, `operatorsB`, and `skip`); the shared export sanitizer preserves those fields without forwarding private training runtime data. See [MAA schedule file I/O](MAA_SCHEDULE_IO.md). Rotation is rebuilt through `packages/arknights-domain/src/rotation-result.ts`; only the selected profile, daily summary, normalized shifts, team state, weighted efficiency and normalized room efficiency are public. Raw `efficiencies`, assignments, solver identities and future unknown Worker or training fields are not forwarded in production.

The persisted `run-envelope.json`, `stdout.txt`, `stderr.txt`, `result.json` and `debug-bundle.json` are private diagnostic artifacts. Feedback links to the durable envelope while expansion is pending. Ordinary product API responses, plan history and browser persistence must not contain these logs. Log wording is not a stable protocol: frontend code must not infer Worker capability, progress or solver stage from log text.

The administrator issue-triage API is the deliberate, authenticated exception. `/api/admin/feedback`, `/api/admin/feedback/<id>`, `/api/admin/plan-runs`, and `/api/admin/plan-runs/<id>` require the current website administrator role and return non-cacheable responses. List responses contain only review summaries. Detail responses rebuild a reproduction allowlist containing the layout, normalized operator Box, rotation profile and count, Fiammetta state, error text, and at most 16 KiB from each retained output tail. Current and compatible legacy private run artifacts are retained for at most 30 days; legacy debug bundles are read only as an input source for the same response allowlist. Detail responses identify cache hits, absent, missing, invalid, incomplete, and expired artifacts without exposing storage paths. They never return commands, filesystem paths, credentials, the raw debug bundle, or unknown artifact fields. Feedback mutations require a same-origin request and are rate-limited; one bulk deletion accepts at most 100 feedback IDs and does not delete the linked plan run. Product pages do not call these administrator endpoints.

The server appends diagnostic values under `data.debug` only when `BETA_DEBUG_TOOLS_ENABLED=1` and that `/api/plan` request explicitly carries `?beta=1`. The query parameter cannot override a disabled server switch or the production deployment policy, while an ordinary development request remains limited to the core allowlist plus the two optional training fields even when the server switch is enabled. Public contract tests recursively reject internal field names in production responses, and the v5 browser persistence layer strips `data.debug` even in a debug session.

Do not extend the public DTO by spreading an internal result:

```ts
// Incorrect: leaks new internal fields automatically.
return Response.json({ success: true, data: { ...internalResult } });

// Correct: construct the allowlist through the boundary mapper.
return successResponse(toPublicPlanData(internalResult, labels, requestId), requestId);
```

### Persistent task admission

Authenticated `POST /api/tasks` requests persist an encrypted task payload before returning. Cache lookup is one immediate read and never waits for another request's fill lease. An admitted task returns a deterministic queue position and an ETA derived from the four solver lanes plus the Worker's recent service-time EWMA:

```json
{"success":true,"data":{"taskId":"<opaque-id>","status":"pending","queuePosition":12,"etaSeconds":9}}
```

When the 1,000-task global activity limit or the 600-new-account activity limit is full, an otherwise eligible task enters the bounded candidate ring instead:

```json
{"success":true,"data":{"taskId":"<opaque-id>","status":"buffered","selectionPoolSize":37}}
```

`GET /api/tasks/<taskId>` returns the same `pending` or `buffered` state until the task is running or terminal. Its hot query projects only public status/result columns and never reads the encrypted request envelope. `selectionPoolSize` is the current candidate-ring size, not a queue position: capacity releases promote one eligible candidate at random. Clients use jittered status-aware polling (1 s running, 2–15 s pending, 30 s buffered) and must not resubmit while that task is reserved.

Admission failures use both the standard `Retry-After` response header and `error.retryAfterSeconds` in the JSON envelope:

- `AIC-PLAN-3005`: the account already owns a buffered, pending, or running task; wait for that task to finish or cancel it.
- `AIC-PLAN-3006`: the account reached 10 starts in 10 minutes.
- `AIC-PLAN-3007`: the network reached either 100 active accounts or 200 starts in 10 minutes.
- `AIC-PLAN-3008`: the 2,000-task candidate ring is full.

Network failures back off from 2 to 32 seconds, then pause with a manual “query progress” action; healthy long waits continue using the status-aware intervals above. Retry buttons remain disabled for the server-provided countdown.
