# Repository Context: LYJW131/ringo

## Architecture & Source-of-Truth Files
- **Native cross-platform Apple Music desktop client** written in Go with MyGo native UI (`main.go`, `mygo.config.ts`) for macOS, Windows, and Linux.
- **Core packages (`internal/`)**: `internal/app` (UI shell, pages, settings, accounts), `internal/applemusic` (web player API client), `internal/player` (audio playback, loudness normalization, quality switching), `internal/lyrics` (word-synced / plain lyrics), `internal/music`, `internal/video` (animated artwork), `internal/i18n`, `internal/telemetry`.
- **Shared core dependencies**: Shares playback, decryption, listening history, and wrapper management with `AMDL-Web/amcore-go` and `AMDL-Web/native-lite`.
- **Capabilities & explicit non-goals**: Check `README.md` / `README.en.md` first — Ringo already supports multi-account switching (built-in native Apple ID wrapper, web login / manual `media-user-token`, remote `wrapper-manager`), AAC / HE-AAC / ALAC lossless up to 24-bit/192 kHz, and Dolby Atmos stereo/binaural (no 5.1 bed). Explicit non-goals/not-yet-built items (music video playback, Replay, social profile, concerts) are documented in `README.md`.

## Scope & Verification Guidance
- Verify `README.md` and `internal/` before distinguishing already-supported usage/settings (`faq_draft`) from real bugs or scoped features (`handoff`).
- **Non-actionable community notices** (e.g. Awesome-list showcase listings, badge offers, general announcements) are NOT engineering tasks: route to `needs_human` (never `handoff` to auto-edit README).
- When a root cause lies in upstream `egoist/mygo` UI framework or `amcore-go` / `native-lite`, call out the cross-repo boundary clearly in `findings` (and choose `needs_human` if purely upstream).
- Never ask users to share raw `media-user-token`, Apple ID passwords, or wrapper keys.

## Clarify Checklist (when missingInfo)
- Prefer asking: (1) Ringo version, OS/arch, and account login mode (Apple ID built-in wrapper / Web / Remote Wrapper); (2) minimal reproduction steps and redacted logs.
