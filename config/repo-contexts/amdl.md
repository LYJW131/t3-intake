# Repository Context: AMDL-Web/apple-music-downloader (amdl)

## Scope & Non-Goals
- Go-based Apple Music downloader with three user-facing surfaces: CLI/Go Core, Web Console (`apps/console/`), and Desktop app (`apps/desktop/`).
- Out of scope: piracy/credential sharing, bypassing account ownership, or third-party media server bugs unrelated to AMDL output/hooks.

## Architecture & Coupled Surfaces
- Config schema & validation: `internal/config/config.go`, `internal/config/validate.go`, `configs/config.example.yaml`.
- Path templates & track/disc/artist naming: `internal/media/paths.go` and `internal/media/library.go`.
- MP4 / M4A metadata atoms & embedded lyrics: `internal/media/mp4.go`.
- Post-download media server refresh hooks: `internal/hookpreset/`.
- Settings UI & docs (must stay coupled whenever adding/changing config options): `apps/console/static/js/lib/` (Web Console), `apps/desktop/internal/ui/` (Desktop), and `docs/`.

## Verify Existing Capabilities Before Concluding Something Is Missing
- Whenever an issue requests a new path placeholder, track/disc numbering behavior, or artist formatting variable, ALWAYS read `internal/media/paths.go` (full placeholder map) and `configs/config.example.yaml` first to verify whether an existing placeholder or setting already provides that exact behavior under a different name (for example, per-disc vs album-wide numbering or track-level vs album-level artist tokens).
- If an existing variable/setting already solves the user's request completely, classify as `faq_draft` with exact config examples and note any unclear docs/UI hints in `findings`.
- If part of the request already exists and part is genuinely missing, classify as `handoff` and state both clearly in `reason` and `findings`.

## Clarify Checklist (when missingInfo)
- Prefer asking: (1) Web Console, Desktop app, or CLI + version/OS; (2) exact config snippet / URL type / redacted error log.
