import fs from "node:fs";
import path from "node:path";

import { cleanText, cut, neutralizeUntrustedTag } from "./harm.ts";

const MAX_PART_CHARS = 3_000;
const MAX_TOTAL_CHARS = 6_000;

function readSafeMarkdown(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const cleaned = cut(neutralizeUntrustedTag(cleanText(raw)).trim(), MAX_PART_CHARS);
    return cleaned || null;
  } catch {
    return null;
  }
}

export interface LoadRepoContextOptions {
  alias?: string;
  orchestratorRoot?: string;
  /** Default-branch read-only checkout of the target repo (never an untrusted PR/fork head). */
  targetRepoRoot?: string;
}

/**
 * Loads lightweight repository-specific intake context in two layers:
 * 1. Orchestrator-managed card: config/repo-contexts/<alias>.md
 * 2. Optional target-repo default-branch card: .github/intake-context.md
 */
export function loadRepoContext(options: LoadRepoContextOptions): string | null {
  const parts: string[] = [];

  if (options.alias && /^[A-Za-z0-9._-]+$/.test(options.alias)) {
    const root = options.orchestratorRoot ?? process.cwd();
    const centralCard = readSafeMarkdown(path.join(root, "config/repo-contexts", `${options.alias}.md`));
    if (centralCard) parts.push(centralCard);
  }

  if (options.targetRepoRoot) {
    const repoCard = readSafeMarkdown(path.join(options.targetRepoRoot, ".github/intake-context.md"));
    if (repoCard) parts.push(repoCard);
  }

  if (parts.length === 0) return null;
  return cut(parts.join("\n\n---\n\n"), MAX_TOTAL_CHARS);
}
