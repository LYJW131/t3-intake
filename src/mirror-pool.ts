import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { cut } from "./harm.ts";
import { filterGrepOutput, readAllowed } from "./review-guard.ts";
import type { RepoDualBaseline } from "./types.ts";

export interface MirrorEntry {
  alias: string;
  repoFullName?: string;
  hostPath: string;
  defaultBranch?: string;
}

function runGit(cwd: string, args: string[], timeoutMs = 10_000): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/**
 * Resolves the dual baseline (Default branch HEAD SHA + Latest Release Tag) for a local git mirror.
 * Auto-detects `origin/HEAD` when present so branch migrations (e.g. dev -> main) never silently break.
 */
export function resolveRepoDualBaseline(
  repoDir: string,
  options: {
    configuredDefaultBranch?: string;
    pinnedHeadRef?: string;
    pinnedReleaseTag?: string | null;
    nowIso?: string;
  } = {},
): RepoDualBaseline {
  const nowIso = options.nowIso ?? new Date().toISOString();

  // 1. Determine default branch name
  let defaultBranch = options.configuredDefaultBranch || "main";
  const symRef = runGit(repoDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (symRef.ok && symRef.stdout.trim()) {
    const resolved = symRef.stdout.trim().replace(/^origin\//, "");
    if (resolved) defaultBranch = resolved;
  }

  // 2. Resolve HEAD SHA (prefer pinnedHeadRef for deterministic shadow replay, else checked-out HEAD so baseline matches readFile/bwrap)
  const headCandidates = [
    options.pinnedHeadRef,
    "HEAD",
    `origin/${defaultBranch}`,
    defaultBranch,
  ].filter((c): c is string => Boolean(c));

  let headSha = "unknown";
  for (const ref of headCandidates) {
    const rev = runGit(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (rev.ok && rev.stdout.trim()) {
      headSha = rev.stdout.trim();
      break;
    }
  }

  // 3. Resolve latest release tag reachable from headSha (or pinnedReleaseTag)
  let latestReleaseTag: string | null = options.pinnedReleaseTag ?? null;
  if (latestReleaseTag === null && options.pinnedReleaseTag === undefined) {
    const desc = runGit(repoDir, ["describe", "--tags", "--abbrev=0", headSha !== "unknown" ? headSha : "HEAD"]);
    if (desc.ok && desc.stdout.trim()) {
      latestReleaseTag = desc.stdout.trim();
    } else {
      const tags = runGit(repoDir, ["tag", "--sort=-creatordate"]);
      if (tags.ok) {
        const first = tags.stdout
          .split("\n")
          .map((t) => t.trim())
          .find((t) => t.length > 0);
        if (first) latestReleaseTag = first;
      }
    }
  }

  let latestReleaseSha: string | null = null;
  let commitsAheadOfRelease: number | null = null;
  if (latestReleaseTag) {
    const tagRev = runGit(repoDir, ["rev-list", "-n", "1", latestReleaseTag]);
    if (tagRev.ok && tagRev.stdout.trim()) {
      latestReleaseSha = tagRev.stdout.trim();
    }
    if (headSha !== "unknown" && latestReleaseSha) {
      const ahead = runGit(repoDir, ["rev-list", "--count", `${latestReleaseTag}..${headSha}`]);
      if (ahead.ok) {
        const n = Number(ahead.stdout.trim());
        if (Number.isFinite(n)) commitsAheadOfRelease = n;
      }
    }
  }

  return {
    defaultBranch,
    headSha,
    latestReleaseTag,
    latestReleaseSha,
    commitsAheadOfRelease,
    checkedAt: nowIso,
  };
}

export class ReadonlyMirrorPool {
  private readonly mirrors = new Map<string, MirrorEntry>();

  constructor(entries: readonly MirrorEntry[]) {
    for (const entry of entries) {
      if (fs.existsSync(entry.hostPath)) {
        this.mirrors.set(entry.alias, {
          ...entry,
          hostPath: path.resolve(entry.hostPath),
        });
      }
    }
  }

  listAliases(): string[] {
    return [...this.mirrors.keys()];
  }

  getMirror(alias: string): MirrorEntry | null {
    return this.mirrors.get(alias) ?? null;
  }

  listFiles(alias: string, subdir = "", pattern = "", maxFiles = 150): { ok: boolean; files: string[]; error?: string } {
    const mirror = this.getMirror(alias);
    if (!mirror) return { ok: false, files: [], error: `Unknown mirror alias: ${alias}` };

    const targetDir = path.resolve(mirror.hostPath, subdir || ".");
    if (!readAllowed([mirror.hostPath], targetDir)) {
      return { ok: false, files: [], error: `Directory outside allowed mirror root: ${subdir}` };
    }

    const git = runGit(mirror.hostPath, ["ls-files", ...(subdir ? ["--", subdir] : [])]);
    let files: string[] = [];
    if (git.ok) {
      files = git.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    } else {
      // Non-git snapshot directory fallback
      const walk = (dir: string) => {
        if (files.length >= maxFiles * 4) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          const full = path.join(dir, entry.name);
          if (!readAllowed([mirror.hostPath], full)) continue;
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile()) {
            files.push(path.relative(mirror.hostPath, full));
          }
        }
      };
      walk(targetDir);
    }

    if (pattern) {
      const lower = pattern.toLowerCase();
      files = files.filter((f) => f.toLowerCase().includes(lower));
    }
    return { ok: true, files: files.slice(0, maxFiles) };
  }

  /**
   * Reads a file slice from a read-only mirror.
   * When `ref` is provided (e.g. a release tag like `v2.1.1` or commit SHA), reads directly via `git show <ref>:<path>`
   * so Layer 1 can verify HEAD vs Release Tag without mutating the repository.
   */
  readFile(
    alias: string,
    filePath: string,
    options: { startLine?: number; endLine?: number; ref?: string } = {},
  ): { ok: boolean; content: string; totalLines: number; ref: string; error?: string } {
    const mirror = this.getMirror(alias);
    if (!mirror) return { ok: false, content: "", totalLines: 0, ref: "worktree", error: `Unknown mirror alias: ${alias}` };

    const cleanedPath = filePath.replace(/^\/+/, "");
    const resolved = path.resolve(mirror.hostPath, cleanedPath);
    if (!readAllowed([mirror.hostPath], resolved)) {
      return { ok: false, content: "", totalLines: 0, ref: "worktree", error: `Read blocked for path: ${filePath}` };
    }

    let rawText: string;
    let usedRef = "worktree";

    if (options.ref && options.ref.trim()) {
      const ref = options.ref.trim();
      if (!/^[A-Za-z0-9._/-]{1,128}$/.test(ref) || ref.includes("..")) {
        return { ok: false, content: "", totalLines: 0, ref, error: `Invalid git ref: ${ref}` };
      }
      const shown = runGit(mirror.hostPath, ["show", `${ref}:${cleanedPath}`]);
      if (!shown.ok) {
        return { ok: false, content: "", totalLines: 0, ref, error: `File ${cleanedPath} not found at ref ${ref}` };
      }
      rawText = shown.stdout;
      usedRef = ref;
    } else {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return { ok: false, content: "", totalLines: 0, ref: usedRef, error: `File not found: ${filePath}` };
      }
      rawText = fs.readFileSync(resolved, "utf8");
    }

    const lines = rawText.split("\n");
    const start = Math.max(1, options.startLine ?? 1);
    const end = Math.min(lines.length, options.endLine ?? Math.min(lines.length, start + 199));
    const slice = lines
      .slice(start - 1, end)
      .map((line, idx) => `${start + idx}: ${line}`)
      .join("\n");

    return {
      ok: true,
      content: cut(slice, 16_000),
      totalLines: lines.length,
      ref: usedRef,
    };
  }

  grep(
    alias: string,
    pattern: string,
    options: { subdir?: string; maxMatches?: number } = {},
  ): { ok: boolean; output: string; error?: string } {
    const mirror = this.getMirror(alias);
    if (!mirror) return { ok: false, output: "", error: `Unknown mirror alias: ${alias}` };
    if (!pattern.trim()) return { ok: false, output: "", error: "Empty grep pattern." };

    const searchRoot = path.resolve(mirror.hostPath, options.subdir || ".");
    if (!readAllowed([mirror.hostPath], searchRoot)) {
      return { ok: false, output: "", error: `Grep blocked outside mirror root: ${options.subdir}` };
    }

    const maxMatches = Math.min(options.maxMatches ?? 40, 80);
    const gitGrep = runGit(mirror.hostPath, [
      "grep",
      "-n",
      "-I",
      "-F",
      "-m",
      String(maxMatches),
      "--",
      pattern,
      ...(options.subdir ? [options.subdir] : []),
    ]);

    if (gitGrep.ok) {
      const filtered = filterGrepOutput(gitGrep.stdout, mirror.hostPath);
      const lines = filtered.text.split("\n").slice(0, maxMatches).join("\n");
      return { ok: true, output: cut(lines, 12_000) || "(no matches)" };
    }

    // Fallback: regex grep via rg/grep if non-git snapshot
    const rg = spawnSync("grep", ["-rnI", "-F", `-m`, String(maxMatches), "--exclude-dir=.git", "--", pattern, searchRoot], {
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (rg.status === 0 || rg.status === 1) {
      const relOut = (rg.stdout ?? "")
        .split("\n")
        .filter(Boolean)
        .map((line) => (line.startsWith(mirror.hostPath + path.sep) ? line.slice(mirror.hostPath.length + 1) : line))
        .join("\n");
      const filtered = filterGrepOutput(relOut, mirror.hostPath);
      return { ok: true, output: cut(filtered.text, 12_000) || "(no matches)" };
    }
    return { ok: false, output: "", error: `grep failed: ${(rg.stderr || gitGrep.stderr).trim().slice(0, 200)}` };
  }

  gitInspect(
    alias: string,
    op: "log_search" | "tag_contains" | "diff_stat" | "recent_tags",
    arg?: string,
  ): { ok: boolean; output: string; error?: string } {
    const mirror = this.getMirror(alias);
    if (!mirror) return { ok: false, output: "", error: `Unknown mirror alias: ${alias}` };

    if (op === "recent_tags") {
      const r = runGit(mirror.hostPath, ["tag", "--sort=-creatordate"]);
      return r.ok
        ? { ok: true, output: r.stdout.split("\n").slice(0, 15).join("\n") || "(no tags)" }
        : { ok: false, output: "", error: r.stderr.trim() };
    }

    if (op === "log_search") {
      if (!arg?.trim()) return { ok: false, output: "", error: "log_search requires a search term" };
      const r = runGit(mirror.hostPath, ["log", "-n", "12", "--oneline", "-S", arg.trim()]);
      return r.ok ? { ok: true, output: cut(r.stdout.trim() || "(no matching commits)", 6_000) } : { ok: false, output: "", error: r.stderr.trim() };
    }

    if (op === "tag_contains") {
      if (!arg?.trim() || !/^[0-9a-fA-Z._/-]{4,64}$/.test(arg.trim())) {
        return { ok: false, output: "", error: "tag_contains requires a valid commit SHA or ref" };
      }
      const r = runGit(mirror.hostPath, ["tag", "--contains", arg.trim(), "--sort=creatordate"]);
      return r.ok ? { ok: true, output: r.stdout.trim() || "(not contained in any release tag yet)" } : { ok: false, output: "", error: r.stderr.trim() };
    }

    if (op === "diff_stat") {
      const range = arg?.trim() || "HEAD~5..HEAD";
      if (!/^[A-Za-z0-9._/~^-]+\.\.[A-Za-z0-9._/~^-]+$/.test(range)) {
        return { ok: false, output: "", error: "diff_stat requires a safe ref range like v2.1.1..HEAD" };
      }
      const r = runGit(mirror.hostPath, ["diff", "--stat", range]);
      return r.ok ? { ok: true, output: cut(r.stdout.trim() || "(no diff)", 6_000) } : { ok: false, output: "", error: r.stderr.trim() };
    }

    return { ok: false, output: "", error: `Unsupported gitInspect op: ${op}` };
  }
}
