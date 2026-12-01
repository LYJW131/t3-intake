import { createSign } from "node:crypto";
import fs from "node:fs";

import type { FetchLike } from "./jev-triage.ts";
import { applyLabelSyncPlan, planLabelSync, type LabelCommandRunner, type LabelSpec } from "./labels.ts";
import type { LlmClient } from "./llm-client.ts";
import { findCommentByOpId, type PublicCommentRecord } from "./op-key.ts";
import { evaluateOutboundHardGate, evaluateOutboundModelVeto } from "./outbound-guard.ts";
import type { IntakeStore, OutboxGuardVerdict } from "./store.ts";
import {
  BOT_APP_ID,
  BOT_LOGIN,
  type FlagLabel,
  type IntakeLabel,
  type ProgressLabel,
  type RepoDualBaseline,
} from "./types.ts";

/**
 * Mints a short-lived GitHub App JWT (RS256) strictly inside the isolated publisher boundary.
 * Verifies the PEM file has restricted `0600` (no group/other bits) permissions on POSIX before reading.
 */
export function loadRestrictedAppPrivateKey(keyPath: string): string {
  const stat = fs.statSync(keyPath);
  if (!stat.isFile()) {
    throw new Error(`Bot private key path is not a regular file: ${keyPath}`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to load GitHub App private key with permissive mode ${(stat.mode & 0o777).toString(8)}; require 0600.`,
    );
  }
  return fs.readFileSync(keyPath, "utf8");
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function createGithubAppJwt(appId: number, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540, // 9 minutes (< 10m GitHub limit)
      iss: String(appId),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKeyPem));
  return `${signingInput}.${signature}`;
}

/**
 * Exchanges an App JWT for a minimal short-lived Installation Token.
 * Strictly scopes permissions to `issues: "write"` ONLY (NEVER `workflows: write`, NEVER `contents: write`).
 */
export async function mintMinimalInstallationToken(params: {
  appId?: number;
  privateKeyPem: string;
  repoFullName: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
}): Promise<{ ok: true; token: string; expiresAt: string } | { ok: false; error: string }> {
  const apiBase = (params.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = params.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const jwt = createGithubAppJwt(params.appId ?? BOT_APP_ID, params.privateKeyPem);
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${jwt}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "t3-intake-publisher",
  };

  const instRes = await fetchImpl(`${apiBase}/repos/${params.repoFullName}/installation`, {
    method: "GET",
    headers,
  });
  if (!instRes.ok) {
    return { ok: false, error: `Failed to resolve App installation for ${params.repoFullName}: HTTP ${instRes.status}` };
  }
  const inst = (await instRes.json()) as { id?: number };
  if (!inst.id) return { ok: false, error: "Installation response missing id." };

  const repoName = params.repoFullName.split("/")[1];
  const tokenRes = await fetchImpl(`${apiBase}/app/installations/${inst.id}/access_tokens`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      repositories: repoName ? [repoName] : undefined,
      // Strict least privilege: issues:write ONLY; NEVER workflows:write or contents:write.
      permissions: { issues: "write" },
    }),
  });
  if (!tokenRes.ok) {
    return { ok: false, error: `Failed to mint installation token: HTTP ${tokenRes.status}` };
  }
  const tokenData = (await tokenRes.json()) as { token?: string; expires_at?: string };
  if (!tokenData.token) return { ok: false, error: "Token response missing token." };
  return { ok: true, token: tokenData.token, expiresAt: tokenData.expires_at ?? "" };
}

export interface GithubTransport {
  getIssueLiveState(repo: string, issueNumber: number): Promise<{ labels: string[]; comments: PublicCommentRecord[] }>;
  postIssueComment(repo: string, issueNumber: number, body: string): Promise<{ ok: true; commentId: string } | { ok: false; error: string }>;
  createLabelRunner(): LabelCommandRunner;
}

/**
 * In-memory Shadow / Dry-Run transport: executes the full guard pipeline, label sync math,
 * and `intake-op` idempotency tracking with ZERO writes to GitHub.
 */
export class ShadowGithubTransport implements GithubTransport {
  readonly labelsByIssue = new Map<string, Set<string>>();
  readonly commentsByIssue = new Map<string, PublicCommentRecord[]>();
  private nextCommentId = 900_000;

  seedIssue(repo: string, issueNumber: number, labels: readonly string[], comments: readonly PublicCommentRecord[] = []): void {
    const key = `${repo}#${issueNumber}`;
    this.labelsByIssue.set(key, new Set(labels));
    this.commentsByIssue.set(key, [...comments]);
  }

  async getIssueLiveState(repo: string, issueNumber: number): Promise<{ labels: string[]; comments: PublicCommentRecord[] }> {
    const key = `${repo}#${issueNumber}`;
    return {
      labels: [...(this.labelsByIssue.get(key) ?? [])],
      comments: [...(this.commentsByIssue.get(key) ?? [])],
    };
  }

  async postIssueComment(repo: string, issueNumber: number, body: string): Promise<{ ok: true; commentId: string }> {
    const key = `${repo}#${issueNumber}`;
    const list = this.commentsByIssue.get(key) ?? [];
    const id = ++this.nextCommentId;
    list.push({ id, author: BOT_LOGIN, body });
    this.commentsByIssue.set(key, list);
    return { ok: true, commentId: String(id) };
  }

  createLabelRunner(): LabelCommandRunner {
    return {
      ensureLabel: async (_repo: string, _spec: LabelSpec) => {},
      addLabels: async (repo: string, issueNumber: number, labels: readonly IntakeLabel[]) => {
        const key = `${repo}#${issueNumber}`;
        const set = this.labelsByIssue.get(key) ?? new Set<string>();
        for (const l of labels) set.add(l);
        this.labelsByIssue.set(key, set);
      },
      removeLabel: async (repo: string, issueNumber: number, label: IntakeLabel) => {
        const key = `${repo}#${issueNumber}`;
        this.labelsByIssue.get(key)?.delete(label);
      },
    };
  }
}

export interface PublishCommentRequest {
  repoId: number;
  issueId: number;
  repoFullName: string;
  issueNumber: number;
  issueTitle: string;
  latestUserText: string;
  opId: string;
  replyMarkdown: string;
  isMilestoneNotice: boolean;
  publicReplyCount: number;
  publicReplyBudget: number;
  expectedLastCommentId?: number;
  citedRefs: readonly string[];
  verifiedRefs: readonly string[];
  baseline: RepoDualBaseline | null;
  tightenedAudit: boolean;
  allowedLinkDomains?: readonly string[];
  nowIso: string;
}

export interface PublishCommentOutcome {
  ok: boolean;
  shadow: boolean;
  reconciledExisting: boolean;
  guardVerdict: OutboxGuardVerdict;
  status: "confirmed" | "draft" | "failed";
  githubCommentId: string | null;
  renderedComment: string | null;
  violations: string[];
  estimatedCostUsd: number;
}

export interface BotPublisherOptions {
  store: IntakeStore;
  transport: GithubTransport;
  shadowMode: boolean;
  vetoLlmClient?: LlmClient | null;
  vetoModel?: string;
  skipVetoModel?: boolean;
}

/**
 * Isolated `bot-publisher` (Module ④):
 * Single controlled outbound exit executing fixed enum actions (`post_comment`, `post_milestone_comment`, `sync_intake_labels`)
 * behind Dual-Layer Outbound Guard + `<!-- intake-op:<op_id> -->` crash-safe idempotency.
 */
export class BotPublisher {
  private readonly store: IntakeStore;
  private readonly transport: GithubTransport;
  readonly shadowMode: boolean;
  private readonly vetoLlmClient: LlmClient | null;
  private readonly vetoModel?: string;
  private readonly skipVetoModel: boolean;

  constructor(options: BotPublisherOptions) {
    this.store = options.store;
    this.transport = options.transport;
    this.shadowMode = options.shadowMode;
    this.vetoLlmClient = options.vetoLlmClient ?? null;
    this.vetoModel = options.vetoModel;
    this.skipVetoModel = Boolean(options.skipVetoModel);
  }

  async publishComment(req: PublishCommentRequest): Promise<PublishCommentOutcome> {
    const actionType = req.isMilestoneNotice ? "post_milestone_comment" : "post_comment";

    // 1. Check local SQLite outbox first for exact op_id idempotency
    const existingOutbox = this.store.getOutboxAction(req.opId);
    if (existingOutbox && existingOutbox.status === "confirmed") {
      return {
        ok: true,
        shadow: this.shadowMode,
        reconciledExisting: true,
        guardVerdict: existingOutbox.guardVerdict,
        status: "confirmed",
        githubCommentId: existingOutbox.githubObjectId,
        renderedComment: null,
        violations: [],
        estimatedCostUsd: 0,
      };
    }

    // 2. Live re-read of labels + comments (Rule 3: re-verify live state right before acting)
    const live = await this.transport.getIssueLiveState(req.repoFullName, req.issueNumber);

    // Crash-recovery reconciliation: if a previous crash happened after GitHub accepted the POST
    // but before SQLite confirmed it, find the existing `<!-- intake-op:<op_id> -->` comment!
    const alreadyOnGithub = findCommentByOpId(live.comments, req.opId, BOT_LOGIN);
    if (alreadyOnGithub) {
      this.store.recordOutboxAction({
        opId: req.opId,
        repoFullName: req.repoFullName,
        issueNumber: req.issueNumber,
        actionType,
        payloadJson: JSON.stringify({ reconciled: true }),
        guardVerdict: "passed",
        status: "confirmed",
        githubObjectId: String(alreadyOnGithub.id),
        createdAt: req.nowIso,
        completedAt: req.nowIso,
      });
      this.store.updateOutboxAction(req.opId, {
        guardVerdict: "passed",
        status: "confirmed",
        githubObjectId: String(alreadyOnGithub.id),
        completedAt: req.nowIso,
      });
      return {
        ok: true,
        shadow: this.shadowMode,
        reconciledExisting: true,
        guardVerdict: "passed",
        status: "confirmed",
        githubCommentId: String(alreadyOnGithub.id),
        renderedComment: alreadyOnGithub.body,
        violations: [],
        estimatedCostUsd: 0,
      };
    }

    const liveLatestHumanCommentId = live.comments
      .filter((c) => c.author.toLowerCase() !== BOT_LOGIN.toLowerCase())
      .reduce((max, c) => Math.max(max, c.id), 0);

    // 3. Outbound Guard Layer 1: 0ms Deterministic Hard Gate
    const hardGate = evaluateOutboundHardGate({
      replyMarkdown: req.replyMarkdown,
      opId: req.opId,
      isMilestoneNotice: req.isMilestoneNotice,
      publicReplyCount: req.publicReplyCount,
      publicReplyBudget: req.publicReplyBudget,
      liveLabels: live.labels,
      expectedLastCommentId: req.expectedLastCommentId,
      liveLatestCommentId: liveLatestHumanCommentId || undefined,
      allowedLinkDomains: req.allowedLinkDomains,
    });

    if (!hardGate.passed || !hardGate.renderedComment) {
      this.store.recordOutboxAction({
        opId: req.opId,
        repoFullName: req.repoFullName,
        issueNumber: req.issueNumber,
        actionType,
        payloadJson: JSON.stringify({ draft: req.replyMarkdown, violations: hardGate.violations }),
        guardVerdict: "blocked_hard_gate",
        status: "draft",
        createdAt: req.nowIso,
      });
      return {
        ok: false,
        shadow: this.shadowMode,
        reconciledExisting: false,
        guardVerdict: "blocked_hard_gate",
        status: "draft",
        githubCommentId: null,
        renderedComment: null,
        violations: hardGate.violations,
        estimatedCostUsd: 0,
      };
    }

    // 4. Outbound Guard Layer 2: Independent Clean Lightweight Veto Model
    const veto = await evaluateOutboundModelVeto({
      repo: req.repoFullName,
      issueNumber: req.issueNumber,
      issueTitle: req.issueTitle,
      latestUserText: req.latestUserText,
      proposedReply: req.replyMarkdown,
      citedRefs: req.citedRefs,
      verifiedRefs: req.verifiedRefs,
      baseline: req.baseline,
      isMilestoneNotice: req.isMilestoneNotice,
      tightenedAudit: req.tightenedAudit,
      llmClient: this.vetoLlmClient,
      model: this.vetoModel,
      skipModel: this.skipVetoModel,
    });

    if (!veto.passed) {
      this.store.recordOutboxAction({
        opId: req.opId,
        repoFullName: req.repoFullName,
        issueNumber: req.issueNumber,
        actionType,
        payloadJson: JSON.stringify({ draft: req.replyMarkdown, violations: veto.reasons, vetoModel: veto.model }),
        guardVerdict: veto.verdict,
        status: "draft",
        createdAt: req.nowIso,
      });
      return {
        ok: false,
        shadow: this.shadowMode,
        reconciledExisting: false,
        guardVerdict: veto.verdict,
        status: "draft",
        githubCommentId: null,
        renderedComment: null,
        violations: veto.reasons,
        estimatedCostUsd: veto.estimatedCostUsd,
      };
    }

    // 4b. Re-verify live `intake: paused` right after async veto LLM call (Rule 3: re-verify immediately before acting)
    if (!this.skipVetoModel && this.vetoLlmClient) {
      const postVetoLive = await this.transport.getIssueLiveState(req.repoFullName, req.issueNumber);
      if (postVetoLive.labels.some((l) => l.trim().toLowerCase() === "intake: paused")) {
        this.store.recordOutboxAction({
          opId: req.opId,
          repoFullName: req.repoFullName,
          issueNumber: req.issueNumber,
          actionType,
          payloadJson: JSON.stringify({ draft: req.replyMarkdown, violations: ["Paused mid-flight during outbound audit."] }),
          guardVerdict: "blocked_hard_gate",
          status: "draft",
          createdAt: req.nowIso,
        });
        return {
          ok: false,
          shadow: this.shadowMode,
          reconciledExisting: false,
          guardVerdict: "blocked_hard_gate",
          status: "draft",
          githubCommentId: null,
          renderedComment: null,
          violations: ["Issue was labeled `intake: paused` while outbound audit was in flight."],
          estimatedCostUsd: veto.estimatedCostUsd,
        };
      }
    }

    // 5. Atomically claim outbox op_id BEFORE calling GitHub (prevents duplicate posts from concurrent drains)
    const claimed = this.store.recordOutboxAction({
      opId: req.opId,
      repoFullName: req.repoFullName,
      issueNumber: req.issueNumber,
      actionType,
      payloadJson: JSON.stringify({ body: hardGate.renderedComment, shadow: this.shadowMode }),
      guardVerdict: "passed",
      status: "dispatched",
      createdAt: req.nowIso,
    });
    if (!claimed.inserted) {
      return {
        ok: claimed.row.status === "confirmed",
        shadow: this.shadowMode,
        reconciledExisting: true,
        guardVerdict: claimed.row.guardVerdict,
        status: claimed.row.status === "confirmed" ? "confirmed" : "failed",
        githubCommentId: claimed.row.githubObjectId,
        renderedComment: null,
        violations: claimed.row.status === "confirmed" ? [] : ["Outbox operation already claimed by another drain."],
        estimatedCostUsd: veto.estimatedCostUsd,
      };
    }

    const postRes = await this.transport.postIssueComment(req.repoFullName, req.issueNumber, hardGate.renderedComment);
    if (!postRes.ok) {
      this.store.updateOutboxAction(req.opId, { status: "failed" });
      return {
        ok: false,
        shadow: this.shadowMode,
        reconciledExisting: false,
        guardVerdict: "passed",
        status: "failed",
        githubCommentId: null,
        renderedComment: hardGate.renderedComment,
        violations: [postRes.error],
        estimatedCostUsd: veto.estimatedCostUsd,
      };
    }

    // Rule 4: Confirm write ok:true BEFORE advancing SQLite outbox + budgets!
    this.store.updateOutboxAction(req.opId, {
      status: "confirmed",
      githubObjectId: postRes.commentId,
      completedAt: req.nowIso,
    });

    return {
      ok: true,
      shadow: this.shadowMode,
      reconciledExisting: false,
      guardVerdict: "passed",
      status: "confirmed",
      githubCommentId: postRes.commentId,
      renderedComment: hardGate.renderedComment,
      violations: [],
      estimatedCostUsd: veto.estimatedCostUsd,
    };
  }

  async syncIntakeLabels(params: {
    repoFullName: string;
    issueNumber: number;
    targetProgress: ProgressLabel;
    addFlags?: readonly FlagLabel[];
    removeFlags?: readonly FlagLabel[];
    opId: string;
    nowIso: string;
  }): Promise<{ ok: boolean; added: IntakeLabel[]; removed: IntakeLabel[]; skippedPaused?: boolean }> {
    const live = await this.transport.getIssueLiveState(params.repoFullName, params.issueNumber);
    if (
      params.targetProgress !== "intake: paused" &&
      live.labels.some((l) => l.trim().toLowerCase() === "intake: paused")
    ) {
      return { ok: false, added: [], removed: [], skippedPaused: true };
    }

    const plan = planLabelSync({
      currentLabels: live.labels,
      targetProgress: params.targetProgress,
      addFlags: params.addFlags,
      removeFlags: params.removeFlags,
    });

    if (plan.noop) {
      return { ok: true, added: [], removed: [] };
    }

    await applyLabelSyncPlan(params.repoFullName, params.issueNumber, plan, this.transport.createLabelRunner());
    this.store.recordOutboxAction({
      opId: params.opId,
      repoFullName: params.repoFullName,
      issueNumber: params.issueNumber,
      actionType: "sync_intake_labels",
      payloadJson: JSON.stringify({ targetProgress: params.targetProgress, added: plan.toAdd, removed: plan.toRemove }),
      guardVerdict: "passed",
      status: "confirmed",
      createdAt: params.nowIso,
      completedAt: params.nowIso,
    });
    return { ok: true, added: plan.toAdd, removed: plan.toRemove };
  }
}
