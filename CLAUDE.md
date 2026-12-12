@AGENTS.md

# Technical Stack
- Apps: `apps/arknights` and `apps/endfield` built with **TanStack Start + Vite + Nitro** (NOT Next.js), outputs in `apps/*/.output`.
- Shared Packages: `packages/contracts`, `packages/arknights-domain`, `packages/platform-server`, `packages/shell`, `packages/ui-primitives`, `packages/endfield-*`.
- Solver Backend: upstream Rust `ArkInfraCalc` (`infra-cli http-serve` v1, `contract_version = 2`, `isomorphic_shifts_v1`).
