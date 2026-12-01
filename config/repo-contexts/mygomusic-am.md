# Repository Context: LYJW131/mygo-music-apple-music

## Architecture & Source-of-Truth Files
- **MyGo Music Apple Music plugin**: TypeScript plugin bundled for MyGo Music's `moejs` runtime (no Node APIs / `Buffer`) plus a shipped Go binary `amhelper` (`helper/`).
- **Plugin manifest & settings**: `plugin.json` (settings schema, permissions, navigation, version) and `locales/zh-CN.json` (localized UI strings).
- **Auth & API**: `src/account.ts` (sign-in/sign-out/profile), `src/session.ts` (`developerToken`, `userToken` / `mediaUserToken` storage), `src/api.ts` (`amp-api` client & storefront).
- **Catalog & Library**: `src/index.ts` (host exports), `src/browse.ts`, `src/search.ts`, `src/library.ts`, `src/pages.ts`, `src/stations.ts`, `src/lyrics.ts` (TTML), `src/activity.ts` (listening history).
- **Playback & Decryption**: `src/playback.ts`, `src/lossless.ts`, `src/widevine/`, `src/amhelper.ts`, `src/ffmpeg.ts`, and Go `helper/` (`main.go`, `aac.go`, `alac.go`, `mp4.go`, `hls.go`, `wrapper.go`, `store.go`).

## Scope & Cross-Repo Boundaries
- **In scope**: Apple Music plugin settings, auth/token workarounds, API adapters, pagination/library/lyrics logic, and `amhelper` playback/decryption.
- **Out of scope / `needs_human`**: Core MyGo Music host UI bugs, built-in WebView limitations, or missing host plugin-API contracts in upstream `egoist/mygo-music` when no clean plugin-side workaround exists. (Note: if a user mentions a host limitation such as WebAuthn in MyGo's login window *but specifically requests a plugin-side workaround or setting*, evaluate the plugin-side request in scope.)
- **Upstream sync**: `Automation` / `<!-- mygo-upstream -->` issues are internal upstream release trackers; never treat them as user feature/bug intake.

## Verification & Clarify Checklist
- Always verify `plugin.json` settings and `src/` implementations before claiming a setting or behavior is missing.
- Never ask users to post raw `media-user-token`, cookies, or developer tokens in public GitHub comments.
- When `missingInfo`: ask (1) plugin version, MyGo Music version, and storefront/region; (2) concrete action/track/playlist and redacted error output.
