import { spawnSync } from "node:child_process";

import { buildDeterministicOpId } from "./op-key.ts";
import type { IntakeStore, IssueSessionRow } from "./store.ts";
import type { RepoConfig } from "./types.ts";

export interface AncestorChecker {
  isAncestor(repoDir: string, mergeCommitSha: string, releaseTag: string): { included: boolean; detail: string };
}

/**
 * Deterministic git proof: `git merge-base --is-ancestor <merge_sha> <release_tag>`
 * Exit code 0 = strictly proven ancestor; exit code 1 = not included; other = error.
 */
export const gitAncestorChecker: AncestorChecker = {
  isAncestor(repoDir: string, mergeCommitSha: string, releaseTag: string) {
    if (!/^[0-9a-f]{7,40}$/i.test(mergeCommitSha)) {
      return { included: false, detail: `Invalid commit SHA: ${mergeCommitSha}` };
    }
    if (!/^[A-Za-z0-9._/-]{1,128}$/.test(releaseTag) || releaseTag.includes("..")) {
      return { included: false, detail: `Invalid release tag: ${releaseTag}` };
    }
    const res = spawnSync("git", ["merge-base", "--is-ancestor", mergeCommitSha, releaseTag], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.status === 0) {
      return { included: true, detail: `${mergeCommitSha} is an ancestor of ${releaseTag}` };
    }
    if (res.status === 1) {
      return { included: false, detail: `${mergeCommitSha} is NOT contained in ${releaseTag}` };
    }
    return {
      included: false,
      detail: `git merge-base failed (status=${res.status}): ${(res.stderr || res.error?.message || "").trim()}`,
    };
  },
};

export interface PrMergeTransitionResult {
  issueNumber: number;
  nextPhase: "merged_pending_release" | "done";
  pendingReleaseNotice: boolean;
  milestoneComment: string | null;
  opId: string | null;
}

/**
 * Decouples GitHub issue open/closed state from delivery completion:
 * - For repos with `releaseFlow: true` (amdl, ringo, mygo-music-apple-music):
 *   Even if `Fixes #N` auto-closed the GitHub issue, keep `phase = "merged_pending_release"`
 *   and `pendingReleaseNotice = true` until a Release Tag is proven via `git merge-base --is-ancestor`.
 * - For direct-deploy repos (`releaseFlow: false`, e.g. lyjwpage):
 *   Transition immediately to `done` with a milestone notification.
 */
export function handlePullRequestMerged(params: {
  store: IntakeStore;
  repoId: number;
  repoFullName: string;
  repoConfig: RepoConfig;
  prNumber: number;
  mergeCommitSha: string;
  closingIssueNumbers: readonly number[];
  nowIso: string;
}): PrMergeTransitionResult[] {
  const results: PrMergeTransitionResult[] = [];
  const targets = new Set<number>(params.closingIssueNumbers);

  for (const issueNumber of targets) {
    const session = params.store.getSessionByIssueNumber(params.repoId, issueNumber);
    if (!session) continue;

    if (params.repoConfig.releaseFlow) {
      params.store.updateSession(session.repoId, session.issueId, {
        phase: "merged_pending_release",
        linkedPrNumber: params.prNumber,
        mergedCommitSha: params.mergeCommitSha,
        pendingReleaseNotice: true,
        updatedAt: params.nowIso,
      });
      results.push({
        issueNumber,
        nextPhase: "merged_pending_release",
        pendingReleaseNotice: true,
        milestoneComment: null,
        opId: null,
      });
    } else {
      const opId = buildDeterministicOpId({
        repo: params.repoFullName,
        issueNumber,
        actionType: "post_milestone_comment",
        discriminator: `pr-merged-${params.prNumber}-${params.mergeCommitSha.slice(0, 12)}`,
      });
      const milestoneComment = `This fix was merged in PR #${params.prNumber} (\`${params.mergeCommitSha.slice(0, 8)}\`) on \`${params.repoConfig.defaultBranch}\`.`;
      params.store.updateSession(session.repoId, session.issueId, {
        phase: "done",
        linkedPrNumber: params.prNumber,
        mergedCommitSha: params.mergeCommitSha,
        pendingReleaseNotice: false,
        updatedAt: params.nowIso,
      });
      results.push({
        issueNumber,
        nextPhase: "done",
        pendingReleaseNotice: false,
        milestoneComment,
        opId,
      });
    }
  }

  return results;
}

export interface ReleaseCallbackCandidate {
  session: IssueSessionRow;
  tagName: string;
  releaseUrl: string;
  mergeCommitSha: string;
  opId: string;
  commentMarkdown: string;
  proofDetail: string;
}

/**
 * Evaluates all `merged_pending_release` sessions for a repository when `release.published` arrives.
 * Strictly requires `git merge-base --is-ancestor <merge_sha> <release_tag>` to prove inclusion.
 */
export function findVerifiedReleaseCallbacks(params: {
  store: IntakeStore;
  repoId: number;
  repoDir: string;
  tagName: string;
  releaseUrl: string;
  prerelease?: boolean;
  draft?: boolean;
  checker?: AncestorChecker;
}): { matched: ReleaseCallbackCandidate[]; skipped: Array<{ issueNumber: number; reason: string }> } {
  if (params.draft || params.prerelease) {
    return { matched: [], skipped: [] };
  }
  const checker = params.checker ?? gitAncestorChecker;
  const pending = params.store.listPendingReleaseSessions(params.repoId);
  const matched: ReleaseCallbackCandidate[] = [];
  const skipped: Array<{ issueNumber: number; reason: string }> = [];

  for (const session of pending) {
    const sha = session.mergedCommitSha;
    if (!sha) {
      skipped.push({ issueNumber: session.issueNumber, reason: "missing merged_commit_sha" });
      continue;
    }
    const proof = checker.isAncestor(params.repoDir, sha, params.tagName);
    if (!proof.included) {
      skipped.push({ issueNumber: session.issueNumber, reason: proof.detail });
      continue;
    }
    const opId = buildDeterministicOpId({
      repo: session.repoFullName,
      issueNumber: session.issueNumber,
      actionType: "post_milestone_comment",
      discriminator: `release-${params.tagName}-${sha.slice(0, 12)}`,
    });
    const prRef = session.linkedPrNumber ? ` (implemented in #${session.linkedPrNumber})` : "";
    const commentMarkdown = [
      `This has now shipped in **[${params.tagName}](${params.releaseUrl})**${prRef}.`,
      "",
      `Verified commit \`${sha.slice(0, 8)}\` is included in release tag \`${params.tagName}\`. Please give \`${params.tagName}\` a try and let us know if you still run into any issues!`,
    ].join("\n");

    matched.push({
      session,
      tagName: params.tagName,
      releaseUrl: params.releaseUrl,
      mergeCommitSha: sha,
      opId,
      commentMarkdown,
      proofDetail: proof.detail,
    });
  }

  return { matched, skipped };
}
