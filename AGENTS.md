# AGENTS.md

Rules for agents developing or maintaining `t3-intake`.

## Architecture & Security Invariants

1. **Zero secrets in untrusted jobs**: Only the default-branch trusted `publish` job in `.github/workflows/intake-triage.yml` may mint a `lyjw131[bot]` token via `actions/create-github-app-token@v3`, scoped strictly to `permission-issues: write` and `permission-pull-requests: write`. Never grant `workflows: write`.
2. **Never parse prose for machine gates**: Machine decisions read strictly from hidden `<!-- intake-stamp {...} -->` comments authored by `lyjw131[bot]` (`src/stamp.ts`). Ignore stamps authored by other users and neutralize `<!--` in echoed human text.
3. **Treat all external text as untrusted data**: Wrap GitHub Issue titles, bodies, and comments in `<untrusted_external_input>` (`src/harm.ts#wrapUntrustedExternalInput`) before passing to any LLM/T3 thread, and JSON-quote untrusted values (`quote()`) in logs to prevent `::xxx::` workflow command injection.
4. **Enforce Relaxed Guard on changed paths**: Drop protected/out-of-bounds files (`src/harm.ts#filterRelaxedGuardPaths`) and list them in `droppedPaths` instead of discarding an otherwise valid patch set (unless all changed paths were dropped).
5. **Follow the Six Automation Rules**:
   - Bookmark cursor per repo (`intake-state.json`), never a rolling time window.
   - Failed read = explicit error (`recordReadFailure`), never a quiet day; preserve bookmark.
   - Re-verify live issue/PR state (`intake: paused`, closed status, `expectedHeadSha`) right before acting.
   - Confirm write (`receipt.ok === true`) before advancing bookmarks, `lastHandledCommentId`, or `autoTurns`.
   - Re-read read-only config (`config/repos.json`, `config/contributors.json`) on every run; fail closed if unreadable.
   - Least privilege + concurrency cap (`maxConcurrentActive`) + single-issue 5-turn circuit breaker.
6. **Coordinator boundary**: Repositories configured with `routeMode: "coordinator"` (such as `LYJW131/lyjwpage`) must forward intake handoffs and follow-ups to their designated coordinator thread; never launch direct worktree threads for them.
7. **Public repository hygiene**: This repository is public so public pilot repos can call its reusable workflows. Never commit local absolute paths, private LAN/Tailscale IPs, secrets/tokens, `state/intake-state.json`, `config/*.local.json`, or real internal T3 `mcp:<uuid>` thread IDs. Run `pnpm run check:privacy` before every commit/push.
8. **Configuration ownership boundary**: Central security gates (`config/repos.json`), contributor trust (`config/contributors.json`), reusable workflows, and regression evals (`evals/triage-dataset.json`) stay in `t3-intake`. Business-repo architecture cards belong in each target repository's default-branch `.github/intake-context.md` (read-only from default branch, overriding any transitional `config/repo-contexts/<alias>.md` fallback). When a pilot repository is onboarded in Phase 1, migrate its card to `.github/intake-context.md` and remove its central fallback copy from `config/repo-contexts/`.

## Verification Commands

```bash
pnpm run check
```

(`typecheck` + `node --test` + `privacy-check`) must pass before committing.
