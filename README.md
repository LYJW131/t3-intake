# t3-intake

Reusable GitHub Issues intake orchestration repository for a four-stage external contribution & wish-list pipeline:

```text
GitHub Issues & Comments
  -> Layer 0.5: Pre-triage Ignore Gate + Deterministic Harm + Keyless GCP WIF Gemini (`gemini-4-hydrogen` / `gemini-decision-1`) (~2-6s)
  -> Layer 1:   GitHub Actions Isolated Outpost (zero-secret triage / Pi SDK read-only code review / isolated fork sandbox)
  -> State Bus: lyjw131[bot] Mutually-Exclusive `intake: *` Labels + Hidden `<!-- intake-stamp {...} -->` JSON
  -> Layer 2:   T3 Code Deep Maintainer (Webhook HMAC + 90s Coalesce + 30m Bookmark Fallback + Worktree / Coordinator Router)
```

## Scope & Explicit Boundaries

**Included in Phase 0–1:**
- **Single ingress**: GitHub Issues (new issues, edits, author follow-up comments, and attached external fork branches/patches).
- **Unified Bot identity**: `lyjw131[bot]` (GitHub App ID `5201294`, public `client-id: Iv23liSmKTDKh0bxIfzB`). The App private key is **only** accessed in the default-branch trusted `publish` job with minimal permissions (`issues: write`, `pull-requests: write`; **never `workflows: write`**).
- **Layer 0.5 & Layer 1 keyless Google OIDC triage + clarify**: Deterministic `Look for harm first` + contributor 3-tier trust table (`config/contributors.json`) + keyless GCP Workload Identity Federation (`google-github-actions/auth@v3`) calling **Gemini Decisions API (`gemini-decision-1`)** with automatic Vertex AI **`gemini-4-hydrogen`** structured fallback (and optional legacy `jev-1.14.0` fallback). When `missingInfo` is flagged, `gemini-4-hydrogen` dynamically drafts up to 2 language-matched clarifying questions; when uncertain/degraded, Layer 1 `readonly_review` invokes `gemini-4-hydrogen` read-only without code execution. Failures degrade safely instead of false-rejecting issues.
- **Machine-readable contract**: Hidden JSON comment `<!-- intake-stamp {...} -->` posted exclusively by `lyjw131[bot]`. Automation **never** parses Chinese/English prose with regexes and ignores forged stamps from untrusted users.
- **Auto-reply gate (`ask-info-auto`)**: `lyjw131[bot]` may automatically post **only** `Ack`, up to 2 targeted clarifying questions (`intake: waiting-user`), and sandbox diagnostic summaries. Technical conclusions, commitments, PR merges, and release callbacks always escalate to the maintainer dispatcher.
- **External fork policy (`actions-then-human`)**: Untrusted external fork code runs **only** inside disposable zero-write GitHub Actions VMs (`.github/workflows/intake-sandbox.yml`). Local deep debugging on the T3 host is blocked until the maintainer inspects the diff and explicitly approves.
- **Pilot repositories (`config/repos.json`)**:
  1. `AMDL-Web/apple-music-downloader` (`worktree`)
  2. `LYJW131/ringo` (`worktree`)
  3. `LYJW131/mygo-music-apple-music` (`worktree`, Apple Music plugin only)
  4. `LYJW131/lyjwpage` (`coordinator` — strictly forwards to the dedicated project coordinator thread; never opens a direct worktree thread)

**Deliberately NOT included in Phase 0–1:**
- No Web visitor build ingress migration and no X (Twitter) ingress yet.
- No automatic PR merging, automatic release callbacks, or autonomous contributor blocking (agents may only propose additions to `config/contributors.json`).
- No host-specific T3 thread UUIDs, project IDs, or local filesystem paths committed to this public repository (bind them via gitignored `config/repos.local.json` or environment variables; see `config/repos.local.example.json`).

## Repository Layout

| Path | Purpose |
| --- | --- |
| `src/harm.ts` | Deterministic `Look for harm first`, prompt-injection/social-engineering scanner, Relaxed Guard path filter, `quote()` log escaping, `<untrusted_external_input>` wrapper |
| `src/jev-triage.ts` | `jev-1.14.0` 4-dim triage client, 3-band threshold router, Jev failure degradation, `ask-info-auto` reply gate |
| `src/stamp.ts` | `<!-- intake-stamp {...} -->` serializer, strict v1 validator, trusted-bot extractor |
| `src/labels.ts` | `intake: *` progress/flag label specs, mutually exclusive idempotent sync planner, transition validator |
| `src/router.ts` | Layer 2 T3 router state machine (`intake-state.json` Bookmark cursors, confirm-write `ok:true`, 5-turn circuit breaker, coordinator routing, concurrency lock) |
| `src/repo-context.ts` | Default-branch `.github/intake-context.md` loader (Layer 0.5 GitHub Contents API + Layer 1 read-only checkout) with transitional orchestrator fallback |
| `scripts/intake-triage.ts` | CLI entry point for Layer 0.5 Actions triage job |
| `scripts/intake-review.ts` | CLI entry point for Layer 1 Pi SDK read-only codebase review (`read`/`grep`/`find`/`ls` + `submit_review`) |
| `scripts/intake-publish.ts` | CLI entry point for trusted default-branch `publish` job (`lyjw131[bot]`) |
| `scripts/jev-calibrate.ts` | Threshold calibration tool against `evals/triage-dataset.json` |
| `scripts/privacy-check.ts` | Pre-publish scanner guarding against leaked local paths, secrets, internal UUIDs, or `workflows: write` |
| `.github/workflows/intake-triage.yml` | Reusable `workflow_call` outpost workflow |
| `.github/workflows/intake-sandbox.yml` | Reusable `workflow_call` zero-write bubblewrap sandbox for external fork code |
| `examples/caller-intake.yml` | ~15-line caller template for pilot business repositories |
| `docs/t3-webhook-setup.md` | Exact T3 `schedule_task(type: "webhook")` HMAC, `filters`, `coalesce`, and 30m Bookmark fallback configuration |

## Local Development & Verification

Requires Node.js >= 24 and pnpm 10.x (zero runtime dependencies):

```bash
pnpm install
pnpm run typecheck      # Strict TypeScript check
pnpm test               # Unit tests + full offline end-to-end pipeline simulation
pnpm run check:privacy  # Verify zero secrets, local paths, or internal UUIDs
pnpm run calibrate --offline
```

## Configuration Ownership & Repo Context Boundary

Configuration is intentionally split between the central `t3-intake` control plane and each pilot business repository:

- **Owned by `t3-intake` (central control plane)**:
  - Security gates & Layer 2 routing policy (`config/repos.json`, gitignored `config/repos.local.json`)
  - Global contributor trust registry (`config/contributors.json`)
  - Reusable workflows (`.github/workflows/intake-triage.yml`, `.github/workflows/intake-sandbox.yml`)
  - Regression evaluation suite (`evals/triage-dataset.json`)
- **Owned by each business repository (`.github/intake-context.md` on the default branch)**:
  - Repository-specific directory layout, source-of-truth files, scope/cross-repo boundaries, and clarify checklists evolve alongside the codebase in `<target-repo>/.github/intake-context.md`.
  - **Strict default-branch read**: Layer 0.5 reads `.github/intake-context.md` via the GitHub Contents API pinned to `default_branch` (no full checkout, symlink-rejected, degrades cleanly if missing); Layer 1 reads it from the isolated default-branch checkout. Untrusted PR/fork heads are never read.
  - **Precedence & deduplication**: When `<target-repo>/.github/intake-context.md` exists on the default branch, it completely replaces the transitional fallback in `config/repo-contexts/<alias>.md` (no duplicate concatenation).

## Pilot Repository Onboarding (Phase 1+)

1. **Migrate repo context card**: Move the repository's transitional card from `t3-intake/config/repo-contexts/<alias>.md` into `.github/intake-context.md` on the target repository's default branch. Once live and verified (`contextSource="repo-default-branch"`), remove the central fallback copy from `t3-intake/config/repo-contexts/` so `t3-intake` does not hardcode business-repo paths.
2. **Add thin caller workflow**: Copy [`examples/caller-intake.yml`](./examples/caller-intake.yml) into `.github/workflows/intake.yml` in the target repository (pin `@<tag-or-sha>` for production stability).
3. **Configure repo variables & secret**:
   - Variables (non-secret keyless GCP WIF OIDC): `GCP_PROJECT_ID`, `GCP_WIF_PROVIDER`, `GCP_SERVICE_ACCOUNT` (and ensure the WIF attribute condition allows the target repository).
   - Secret: `AVATAR_APP_PRIVATE_KEY` (used only in the trusted default-branch `publish` job for `lyjw131[bot]`; zero AI API keys needed).
4. **Wire Layer 2 T3 Router**: Configure the T3 Code webhook + Bookmark fallback tasks using [`docs/t3-webhook-setup.md`](./docs/t3-webhook-setup.md), and bind host-specific IDs in gitignored `config/repos.local.json`.
