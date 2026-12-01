import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyGithubWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const providedHex = signatureHeader.slice("sha256=".length).trim();
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;

  const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(providedHex, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Extracts issue numbers referenced via GitHub closing keywords (Fixes/Closes/Resolves #N).
 */
export function extractClosingIssueNumbers(text: string): number[] {
  const numbers = new Set<number>();
  const re = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) numbers.add(n);
  }
  return [...numbers].sort((a, b) => a - b);
}

export type NormalizedWebhookEvent =
  | {
      kind: "issue";
      deliveryId: string;
      action: string;
      senderLogin: string | null;
      repoId: number;
      repoFullName: string;
      defaultBranch: string;
      issueId: number;
      issueNumber: number;
      title: string;
      body: string;
      author: string;
      authorAssociation: string | null;
      githubState: "open" | "closed";
      labels: string[];
      timestamp: string;
    }
  | {
      kind: "issue_comment";
      deliveryId: string;
      action: string;
      senderLogin: string | null;
      repoId: number;
      repoFullName: string;
      defaultBranch: string;
      issueId: number;
      issueNumber: number;
      issueTitle: string;
      issueBody: string;
      issueAuthor: string;
      githubState: "open" | "closed";
      labels: string[];
      commentId: number;
      commentBody: string;
      commentAuthor: string;
      commentAuthorAssociation: string | null;
      timestamp: string;
    }
  | {
      kind: "pull_request";
      deliveryId: string;
      action: string;
      repoId: number;
      repoFullName: string;
      prNumber: number;
      prTitle: string;
      prBody: string;
      headSha: string;
      merged: boolean;
      mergeCommitSha: string | null;
      closingIssueNumbers: number[];
      timestamp: string;
    }
  | {
      kind: "release";
      deliveryId: string;
      action: string;
      repoId: number;
      repoFullName: string;
      tagName: string;
      targetCommitish: string | null;
      releaseUrl: string;
      prerelease: boolean;
      draft: boolean;
      timestamp: string;
    };

export function normalizeGithubWebhookEvent(
  eventName: string,
  deliveryId: string,
  payload: Record<string, unknown>,
  fallbackNowIso = new Date().toISOString(),
): NormalizedWebhookEvent | null {
  const repo = payload.repository as
    | { id?: number; full_name?: string; default_branch?: string }
    | undefined;
  if (!repo?.id || !repo.full_name) return null;

  const action = typeof payload.action === "string" ? payload.action : "";
  const senderLogin =
    typeof (payload.sender as { login?: unknown } | undefined)?.login === "string"
      ? ((payload.sender as { login: string }).login)
      : null;

  if (eventName === "issues") {
    const issue = payload.issue as
      | {
          id?: number;
          number?: number;
          title?: string;
          body?: string | null;
          state?: string;
          user?: { login?: string };
          author_association?: string;
          labels?: Array<{ name?: string }>;
          updated_at?: string;
          created_at?: string;
        }
      | undefined;
    if (!issue?.id || !issue.number || !issue.user?.login) return null;
    return {
      kind: "issue",
      deliveryId,
      action,
      senderLogin,
      repoId: repo.id,
      repoFullName: repo.full_name,
      defaultBranch: repo.default_branch ?? "main",
      issueId: issue.id,
      issueNumber: issue.number,
      title: issue.title ?? "",
      body: issue.body ?? "",
      author: issue.user.login,
      authorAssociation: issue.author_association ?? null,
      githubState: issue.state === "closed" ? "closed" : "open",
      labels: (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
      timestamp: issue.updated_at ?? issue.created_at ?? fallbackNowIso,
    };
  }

  if (eventName === "issue_comment") {
    const issue = payload.issue as
      | {
          id?: number;
          number?: number;
          title?: string;
          body?: string | null;
          state?: string;
          pull_request?: unknown;
          user?: { login?: string };
          labels?: Array<{ name?: string }>;
        }
      | undefined;
    const comment = payload.comment as
      | {
          id?: number;
          body?: string | null;
          user?: { login?: string };
          author_association?: string;
          updated_at?: string;
          created_at?: string;
        }
      | undefined;
    // v2 Phase 0-1 focuses on GitHub Issues only (ignore PR review comments).
    if (!issue?.id || !issue.number || issue.pull_request || !comment?.id || !comment.user?.login) {
      return null;
    }
    return {
      kind: "issue_comment",
      deliveryId,
      action,
      senderLogin,
      repoId: repo.id,
      repoFullName: repo.full_name,
      defaultBranch: repo.default_branch ?? "main",
      issueId: issue.id,
      issueNumber: issue.number,
      issueTitle: issue.title ?? "",
      issueBody: issue.body ?? "",
      issueAuthor: issue.user?.login ?? "",
      githubState: issue.state === "closed" ? "closed" : "open",
      labels: (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
      commentId: comment.id,
      commentBody: comment.body ?? "",
      commentAuthor: comment.user.login,
      commentAuthorAssociation: comment.author_association ?? null,
      timestamp: comment.updated_at ?? comment.created_at ?? fallbackNowIso,
    };
  }

  if (eventName === "pull_request") {
    const pr = payload.pull_request as
      | {
          number?: number;
          title?: string;
          body?: string | null;
          merged?: boolean;
          merge_commit_sha?: string | null;
          head?: { sha?: string };
          merged_at?: string | null;
          updated_at?: string;
        }
      | undefined;
    if (!pr?.number || !pr.head?.sha) return null;
    const titleAndBody = `${pr.title ?? ""}\n${pr.body ?? ""}`;
    return {
      kind: "pull_request",
      deliveryId,
      action,
      repoId: repo.id,
      repoFullName: repo.full_name,
      prNumber: pr.number,
      prTitle: pr.title ?? "",
      prBody: pr.body ?? "",
      headSha: pr.head.sha,
      merged: Boolean(pr.merged),
      mergeCommitSha: pr.merge_commit_sha ?? null,
      closingIssueNumbers: extractClosingIssueNumbers(titleAndBody),
      timestamp: pr.merged_at ?? pr.updated_at ?? fallbackNowIso,
    };
  }

  if (eventName === "release") {
    const release = payload.release as
      | {
          tag_name?: string;
          target_commitish?: string | null;
          html_url?: string;
          prerelease?: boolean;
          draft?: boolean;
          published_at?: string | null;
          created_at?: string;
        }
      | undefined;
    if (!release?.tag_name) return null;
    return {
      kind: "release",
      deliveryId,
      action,
      repoId: repo.id,
      repoFullName: repo.full_name,
      tagName: release.tag_name,
      targetCommitish: release.target_commitish ?? null,
      releaseUrl: release.html_url ?? `https://github.com/${repo.full_name}/releases/tag/${encodeURIComponent(release.tag_name)}`,
      prerelease: Boolean(release.prerelease),
      draft: Boolean(release.draft),
      timestamp: release.published_at ?? release.created_at ?? fallbackNowIso,
    };
  }

  return null;
}
