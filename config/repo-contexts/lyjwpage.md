# Repository Context: LYJW131/lyjwpage

## Scope & Non-Goals
- Personal website (`lyjw.me`) with frontend routes, Cloudflare Workers, and automation/verification scripts.
- All Layer 2 handoffs MUST route through the dedicated `lyjwpage` coordinator thread (never direct worktree launch).
- Protected paths (`.github/`, `AGENTS.md`, `CLAUDE.md`, `scripts/`, `wrangler.*`, lockfiles) are off-limits to external automated edits.

## Verification Guidance
- Inspect relevant frontend route components, `workers/`, or `docs/` before deciding `faq_draft` vs `handoff`.

## Clarify Checklist (when missingInfo)
- Prefer asking: (1) page URL, browser/device viewport width; (2) observed vs expected behavior or console error.
