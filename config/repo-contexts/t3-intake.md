# Repository Context: LYJW131/t3-intake

## Scope & Non-Goals
- Reusable GitHub Issues intake orchestration (Layer 0.5 triage, Layer 1 Actions/Pi read-only review & fork sandbox, Layer 2 T3 router).
- First phase covers GitHub Issues only (no Web visitor migration or X ingress).

## Architecture & Source of Truth
- Triage & thresholds: `src/jev-triage.ts`, `src/gemini.ts`, `config/jev-thresholds.json`.
- Router state machine & per-repo limits: `src/router.ts`, `config/repos.json`.
- Reusable workflows: `.github/workflows/intake-triage.yml`, `.github/workflows/intake-sandbox.yml`.
- Read-only review guard: `src/review-guard.ts`, `scripts/intake-review.ts`.
