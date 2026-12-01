# Transitional Repo Context Fallbacks

Files in this directory (`<alias>.md`) are **transitional fallbacks** used only while a pilot repository has not yet added `.github/intake-context.md` on its default branch.

## Precedence & Migration Rule

1. **Primary source of truth**: `<target-repo>/.github/intake-context.md` on the target repository's default branch (read via GitHub Contents API in Layer 0.5 and from the isolated default-branch checkout in Layer 1; never read from untrusted PR/fork heads).
2. **Override (no duplication)**: When `<target-repo>/.github/intake-context.md` exists, `t3-intake` uses it exclusively (`contextSource="repo-default-branch"`) and ignores any fallback file here.
3. **Phase 1 cleanup**: When onboarding a pilot repository, move its card into `<target-repo>/.github/intake-context.md` and delete the corresponding `<alias>.md` here so business-repo paths evolve alongside the business repo itself.
