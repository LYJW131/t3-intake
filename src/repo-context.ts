import fs from "node:fs";
import path from "node:path";

import { cleanText, cut, neutralizeUntrustedTag } from "./harm.ts";
import type { FetchLike } from "./jev-triage.ts";

export const REPO_CONTEXT_PATH = ".github/intake-context.md";
const MAX_CONTEXT_CHARS = 4_000;
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;

export type RepoContextSource = "repo-default-branch" | "orchestrator-fallback" | "none";

export interface ResolvedRepoContext {
  content: string | null;
  source: RepoContextSource;
}

export function sanitizeRepoContext(raw: string): string | null {
  const cleaned = cut(neutralizeUntrustedTag(cleanText(raw)).trim(), MAX_CONTEXT_CHARS);
  return cleaned || null;
}

function readSafeMarkdown(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return sanitizeRepoContext(raw);
  } catch {
    return null;
  }
}

export interface FetchDefaultBranchContextOptions {
  /** Target repository in `owner/name` format. */
  repo: string;
  /** Default branch name of the target repository (never an untrusted PR/fork head). */
  defaultBranch?: string | null;
  /** Read-only GitHub token (`contents: read`) for GitHub Contents API. */
  githubToken?: string | null;
  /** Optional GitHub API base URL (defaults to `https://api.github.com`). */
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const VALID_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VALID_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * Lightweight Layer 0.5 single-file loader: reads `.github/intake-context.md` strictly
 * from the target repository's default branch via the GitHub Contents API without
 * checking out the repository. Rejects symlinks/non-files and degrades safely to `null`
 * on missing file (404), permission/rate-limit errors, or network timeouts.
 */
export async function fetchDefaultBranchRepoContext(
  options: FetchDefaultBranchContextOptions,
): Promise<string | null> {
  const repo = options.repo.trim();
  const branch = options.defaultBranch?.trim() ?? "";
  if (!VALID_REPO_RE.test(repo)) return null;
  if (!branch || !VALID_BRANCH_RE.test(branch) || branch.includes("..")) return null;

  const [owner, name] = repo.split("/");
  const apiBase = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const url = `${apiBase}/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}/contents/${REPO_CONTEXT_PATH}?ref=${encodeURIComponent(branch)}`;
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "t3-intake",
  };
  const token = options.githubToken?.trim();
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;

    const payload = (await response.json()) as {
      type?: string;
      encoding?: string;
      content?: string;
    };
    // Strictly require a regular file (reject symlinks, submodules, and directories).
    if (payload.type !== "file" || typeof payload.content !== "string") return null;

    const decoded =
      payload.encoding === "base64"
        ? Buffer.from(payload.content.replace(/\s+/g, ""), "base64").toString("utf8")
        : payload.content;
    return sanitizeRepoContext(decoded);
  } catch {
    return null;
  }
}

export interface LoadRepoContextOptions {
  alias?: string;
  orchestratorRoot?: string;
  /** Default-branch read-only checkout of the target repo (never an untrusted PR/fork head). */
  targetRepoRoot?: string;
  /** Pre-fetched default-branch `.github/intake-context.md` content (e.g., from Layer 0.5 Contents API). */
  repoContextOverride?: string | null;
}

/**
 * Resolves repository-specific intake context with strict single-source precedence:
 * 1. Primary: target repository's default-branch `.github/intake-context.md`
 *    (either pre-fetched via `repoContextOverride` or read from `targetRepoRoot`).
 * 2. Fallback (transitional, while a pilot repo has not yet migrated its card):
 *    orchestrator `config/repo-contexts/<alias>.md`.
 *
 * When the target repository provides `.github/intake-context.md`, it completely replaces
 * the orchestrator fallback card to avoid duplication and drift.
 */
export function resolveRepoContext(options: LoadRepoContextOptions): ResolvedRepoContext {
  const fromOverride =
    typeof options.repoContextOverride === "string" ? sanitizeRepoContext(options.repoContextOverride) : null;
  if (fromOverride) {
    return { content: fromOverride, source: "repo-default-branch" };
  }

  if (options.targetRepoRoot) {
    const fromCheckout = readSafeMarkdown(path.join(options.targetRepoRoot, REPO_CONTEXT_PATH));
    if (fromCheckout) {
      return { content: fromCheckout, source: "repo-default-branch" };
    }
  }

  if (options.alias && /^[A-Za-z0-9._-]+$/.test(options.alias)) {
    const root = options.orchestratorRoot ?? process.cwd();
    const fallbackCard = readSafeMarkdown(path.join(root, "config/repo-contexts", `${options.alias}.md`));
    if (fallbackCard) {
      return { content: fallbackCard, source: "orchestrator-fallback" };
    }
  }

  return { content: null, source: "none" };
}

export function loadRepoContext(options: LoadRepoContextOptions): string | null {
  return resolveRepoContext(options).content;
}
