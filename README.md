# [DEPRECATED / 已弃用] t3-intake (v2)

> [!CAUTION]
> **本项目已弃用（Deprecated）**：`LYJW131/t3-intake` 已停止推进与维护。Issue 自动化工作流已回归各业务仓库独立的 GitHub Actions workflow（例如 `AMDL-Web/apple-music-downloader/.github/workflows/issue-intake.yml`），不再通过本地 `intake-daemon` 集中托管。

Pure local stateful GitHub Issues intake controller running on `rog` — zero business-repo workflow intrusion, unified `lyjw131[bot]` GitHub App ingress & egress, credential-free `bwrap` in-repo verification, and deterministic `git merge-base` release-tag callbacks.

```text
lyjw131[bot] GitHub App Unified Webhook (issues / issue_comment / pull_request / release)
  -> 1. Deterministic SQLite Control Plane (node:sqlite)
        HMAC-SHA256 verify + delivery_id dedup + 90s burst comment coalescing + Issue Session dossier
  -> 2. Layer 0.5 Local Pre-Classifier (0ms deterministic hard filter + ~1s fast Magpie model)
        Blocks bots / paused / blocked / leaked secrets / social engineering / abusive floods / no-op "+1"
  -> 3. Layer 1 Stateful Frontline Maintainer (Read-Only Multi-Repo Mirror Pool + bwrap Sandbox)
        Cross-repo read-only code & history + HEAD vs Release Tag dual baseline + offline bwrap unit tests
        Proposal-only actions: propose_reply / propose_escalate_to_dev / propose_needs_human
  -> 4. Isolated Local bot-publisher + Dual-Layer Outbound Guard (lyjw131[bot])
        0ms Hard Gate + Independent Clean Veto Model + opaque <!-- intake-op:<op_id> --> idempotency
  -> 5. Layer 2 Engineering Escalation + Cross-Release Callback
        Worktree or Coordinator (lyjwpage) -> Fixes #N -> merged_pending_release -> merge-base -> Release Tag callback
```

## Architecture Highlights (v2)

- **Zero business-repo intrusion**: No caller workflows, no per-repo triage Actions, and no secrets added to target repositories. Onboarding a repository is simply selecting it in the `lyjw131[bot]` GitHub App installation and adding one entry to `config/repos.json`.
- **SQLite deterministic control plane (`src/store.ts`)**: Uses Node 24+ built-in `node:sqlite` (`DatabaseSync`, zero native dependencies). Tracks `inbox_events`, `issue_sessions` (keyed by immutable `repo_id + issue_id`), incremental `issue_comments` (supporting edits & deletes), `outbox_actions`, `repo_bookmarks`, `read_errors`, `daily_budget_usage`, and `known_issues`.
- **Dual Baseline verification**: Every Layer 1 turn receives both `defaultBranch HEAD SHA` and `latestReleaseTag` (plus `commitsAheadOfRelease`), preventing claiming HEAD-only changes are already in a published release.
- **Credential-free `bwrap` sandbox (`src/bwrap-sandbox.ts`)**: Runs trusted in-repo tests (`go test`, `node --test`) with `--unshare-net --unshare-pid --clearenv`, **without mounting `/home`**, read-only mounts for repo mirrors and Go/Node caches, and ephemeral `--tmpfs /tmp`. Strictly refuses external user scripts or untrusted fork code.
- **Dual-layer Outbound Guard (`src/outbound-guard.ts` + `src/bot-publisher.ts`)**:
  - **Hard Gate (0ms)**: Live `intake: paused` & comment staleness re-check, `< 4` conversational reply budget (milestone notices exempt), secret/host-path/private-IP/internal-UUID/unwhitelisted-link blocker, opaque `<!-- intake-op:<op_id> -->` (zero `authorTrust` / scores / `findings` in public comments).
  - **Independent Clean Veto Model**: Zero L1 conversation history; vetoes internal leakage, unauthorized release ETA/architecture commitments, or claims contradicting verified code/release evidence (saving rejected drafts as `intake: needs-human`).
- **Issue Closed ≠ Delivered (`src/release-tracker.ts`)**: PR merge (`Fixes #N`) on release-flow repos (`AMDL-Web/apple-music-downloader`, `LYJW131/ringo`, `LYJW131/mygo-music-apple-music`) enters `intake: merged-pending-release` even after GitHub closes the issue. When `release.published` arrives, `git merge-base --is-ancestor <merge_sha> <release_tag>` deterministically proves inclusion before posting the release version callback and transitioning to `intake: done`.
- **Coordinator boundary**: `LYJW131/lyjwpage` is strictly locked to `routeMode: "coordinator"` (`disallowDirectWorktree: true`, `releaseFlow: false`).

## Repository Layout

| Path | Purpose |
| --- | --- |
| `src/store.ts` | Native `node:sqlite` deterministic control plane (`inbox_events`, `issue_sessions`, `issue_comments`, `outbox_actions`, bookmarks, budgets, known issues) |
| `src/webhook.ts` | GitHub App HMAC-SHA256 verifier, event normalizer (`issues`, `issue_comment`, `pull_request`, `release`), `Fixes #N` extractor |
| `src/layer05-classifier.ts` | Layer 0.5 pre-classifier (0ms deterministic filter + ~1s fast Magpie model, safe degradation with tightened audit) |
| `src/mirror-pool.ts` | Read-only multi-repo mirror pool + `HEAD` / `Release Tag` dual baseline resolver + safe `git` inspection |
| `src/bwrap-sandbox.ts` | Credential-free `--unshare-net --clearenv` bubblewrap runner for trusted in-repo tests + physical isolation probe |
| `src/l1-maintainer.ts` | Stateful Layer 1 frontline maintainer loop (read-only mirrors + `bwrap` + proposal-only tools) |
| `src/outbound-guard.ts` | Dual-layer Outbound Guard (0ms hard gate + independent clean veto model) |
| `src/bot-publisher.ts` | Isolated `lyjw131[bot]` publisher (`0600` PEM check, RS256 App JWT, minimal `issues: write` Installation Token, `intake-op` idempotency, Shadow mode) |
| `src/release-tracker.ts` | `merged_pending_release` tracker + deterministic `git merge-base --is-ancestor` release callback verifier |
| `src/daemon.ts` | Deterministic controller orchestrating webhook ingestion, L0.5, L1, publisher, PR merge, and release callbacks |
| `src/op-key.ts` | Opaque `<!-- intake-op:<op_id> -->` marker serializer, extractor, and crash-recovery matcher |
| `src/harm.ts` | Deterministic harm/prompt-injection/abusive-flood scanner, accidental secret detector, Relaxed Guard, `<untrusted_external_input>` wrapper |
| `src/labels.ts` | v2 `intake: *` progress & stackable flag label definitions, mutually exclusive sync planner, state transitions |
| `scripts/intake-daemon.ts` | Local `rog` HTTP webhook server + coalesced inbox drain loop (`--shadow` by default) |
| `scripts/shadow-replay-amdl.ts` | End-to-end shadow replay harness for real `AMDL-Web/apple-music-downloader` historical Issues (zero GitHub writes) |
| `scripts/privacy-check.ts` | Pre-publish scanner blocking leaked local paths, secrets, internal UUIDs, or `workflows: write` |

## Local Verification

Requires Node.js >= 24 (`node:sqlite`) and pnpm 10.x (zero runtime dependencies):

```bash
pnpm install
pnpm run typecheck      # Strict TypeScript check
pnpm test               # Unit tests, SQLite/coalesce/crash-recovery tests, real bwrap isolation tests
pnpm run check:privacy  # Verify zero secrets, local paths, or internal UUIDs
pnpm run calibrate --offline
```
