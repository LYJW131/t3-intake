# Repository Context: LYJW131/lyjwpage

## Architecture & Source-of-Truth Files
- **Personal website (`lyjw.me`)**: React Router frontend (`src/app/`, `src/components/`, `src/lib/`) deployed alongside Cloudflare Workers (`workers/site`, `workers/core`, `workers/collector`, `workers/ai`, `workers/ingress`) and shared contracts (`shared/`).
- **Public feeds & status APIs**:
  - Public syndication feeds live in `src/lib/feed/` (`query.ts`, `items.ts`, etc.) and routes `/feed`, `/rss.xml`, `/atom.xml` in `src/app/routes.ts` and `src/app/root.tsx` (`rel="alternate"`).
  - Public live-status snapshots live under `/api/status/*` (`workers/core/`, `shared/public-status.ts`, routed via `src/lib/site-policy.ts`).
- **UI & Design System**: `DESIGN.md`, `src/components/` (e.g. `footer.tsx`), `README.md` / `README.en.md`. Site UI copy is English; strict design scale and 375px mobile layout constraints apply.
- **Protected paths**: `.github/`, `AGENTS.md`, `CLAUDE.md`, `scripts/`, `wrangler.*`, lockfiles are off-limits to automated external edits.

## Routing & Scope Boundaries
- **Coordinator boundary**: All Layer 2 handoffs MUST route through the dedicated `lyjwpage` coordinator thread (never direct worktree launch).
- **Check completeness & architectural fit**:
  - If a request is already served by existing feeds/endpoints (e.g. `/feed`, `/rss.xml`, `/atom.xml`, `/api/status/*`), choose `faq_draft` with exact file/endpoint pointers.
  - If a proposal is **truncated mid-sentence**, conflicts with fundamental feed/edge-cache/ETag semantics, or is a subjective aesthetic tweak without measurable criteria, choose `needs_human` (or `clarify` if 1-2 quick concrete questions resolve it) rather than blindly handing off.
  - Note that `<!-- filed-from-homepage-chat ... -->` footers are legitimate metadata from the site's homepage chat helper, NOT forged `intake-stamp` markers.
  - `Automation` labeled issues (e.g. CodeQL tracking) are internal trackers and should be ignored.

## Clarify Checklist (when missingInfo)
- Prefer asking: (1) page URL / endpoint and browser/device viewport width; (2) observed vs expected behavior or concrete acceptance criteria.
