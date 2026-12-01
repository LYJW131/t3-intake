# Repository Context: LYJW131/mygo-music-apple-music

## Scope & Non-Goals
- Strictly scoped to the **Apple Music plugin** for MyGo Music.
- Out of scope: core MyGo Music player UI/playback bugs unrelated to the Apple Music plugin, or other music provider plugins.

## Verification Guidance
- Inspect plugin API adapters, pagination/cursor logic, storefront/region handling, and settings schema before deciding between `faq_draft` and `handoff`.

## Clarify Checklist (when missingInfo)
- Prefer asking: (1) plugin version and storefront/region setting; (2) concrete query/playlist/action and error output (with tokens redacted).
