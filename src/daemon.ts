import fs from "node:fs";
import path from "node:path";

import type { BotPublisher, PublishCommentOutcome } from "./bot-publisher.ts";
import type { SandboxMount, ToolchainPaths } from "./bwrap-sandbox.ts";
import { detectAccidentalSecrets } from "./harm.ts";
import { classifyLayer05, type Layer05Result } from "./layer05-classifier.ts";
import { runL1MaintainerTurn, type L1TurnResult } from "./l1-maintainer.ts";
import type { LlmClient } from "./llm-client.ts";
import { ReadonlyMirrorPool, resolveRepoDualBaseline } from "./mirror-pool.ts";
import { buildDeterministicOpId } from "./op-key.ts";
import {
  findVerifiedReleaseCallbacks,
  gitAncestorChecker,
  handlePullRequestMerged,
  type AncestorChecker,
} from "./release-tracker.ts";
import { resolveRepoContext } from "./repo-context.ts";
import type { IntakeStore, IssueSessionRow } from "./store.ts";
import {
  BOT_LOGIN,
  PHASE_TO_PROGRESS_LABEL,
  type CaseSummary,
  type ContributorRegistry,
  type DownstreamModelRoute,
  type EscalationDossier,
  type FlagLabel,
  type IssueInput,
  type LocalReposOverride,
  type RepoConfig,
  type RepoDualBaseline,
  type ReposConfigFile,
  type SessionPhase,
} from "./types.ts";
import { normalizeGithubWebhookEvent, type NormalizedWebhookEvent } from "./webhook.ts";

/**
 * Rule 5: Re-read config files fresh from disk; fail closed if invalid/unreadable.
 */
export function loadV2Config(
  reposConfigPath: string,
  contributorsPath: string,
  options: { localOverridePath?: string; env?: Record<string, string | undefined> } = {},
): { reposConfig: ReposConfigFile; contributors: ContributorRegistry; localOverride: LocalReposOverride } {
  const env = options.env ?? process.env;
  const base = JSON.parse(fs.readFileSync(reposConfigPath, "utf8")) as ReposConfigFile;
  if (base.version !== 2 || !base.repos || typeof base.repos !== "object") {
    throw new Error(`Invalid v2 repos config at ${reposConfigPath}`);
  }
  const contributors = JSON.parse(fs.readFileSync(contributorsPath, "utf8")) as ContributorRegistry;
  if (contributors.version !== 1 || !contributors.tiers) {
    throw new Error(`Invalid contributors config at ${contributorsPath}`);
  }

  let localOverride: LocalReposOverride = {};
  if (options.localOverridePath && fs.existsSync(options.localOverridePath)) {
    localOverride = JSON.parse(fs.readFileSync(options.localOverridePath, "utf8")) as LocalReposOverride;
  }

  const mergedRepos: Record<string, RepoConfig> = {};
  for (const [repoName, cfg] of Object.entries(base.repos)) {
    const localRepo = localOverride.repos?.[repoName];
    const envCoord = cfg.coordinatorThreadEnv ? env[cfg.coordinatorThreadEnv]?.trim() : undefined;
    mergedRepos[repoName] = {
      ...cfg,
      projectId: localRepo?.projectId ?? cfg.projectId,
      coordinatorThreadId: envCoord || localRepo?.coordinatorThreadId || cfg.coordinatorThreadId,
      localPath: localRepo?.localPath ?? localOverride.mirrors?.[cfg.alias] ?? cfg.localPath,
    };
  }

  return {
    reposConfig: {
      ...base,
      dispatcherThreadId: env.T3_DISPATCHER_THREAD_ID?.trim() || localOverride.dispatcherThreadId || base.dispatcherThreadId,
      l1ProjectId: localOverride.l1ProjectId ?? base.l1ProjectId,
      repos: mergedRepos,
    },
    contributors,
    localOverride,
  };
}

export function resolveDownstreamModelRoute(params: {
  repoConfig: RepoConfig;
  layer05: Layer05Result;
}): DownstreamModelRoute | null {
  const routing = params.repoConfig.modelRouting;
  if (!routing?.enabled) return null;

  const complexity = params.layer05.complexity ?? routing.defaultComplexity ?? "simple";
  const tier = complexity === "complex" ? routing.complex : routing.simple;

  return {
    complexity,
    l1Model: tier.l1Model,
    l1ReasoningEffort: tier.l1ReasoningEffort ?? "medium",
    t3Target: {
      providerInstanceId: tier.t3ProviderInstanceId ?? "antigravity",
      model: tier.t3Model,
      options: {
        thought_level: tier.t3ThoughtLevel ?? "medium",
      },
    },
    reason: params.layer05.complexityReason,
  };
}

export interface L2EscalationDispatch {
  repo: string;
  issueNumber: number;
  routeMode: "worktree" | "coordinator";
  targetProjectId: string | null;
  targetCoordinatorThreadId: string | null;
  dossier: EscalationDossier;
  modelRoute: DownstreamModelRoute | null;
  deferredByConcurrencyCap: boolean;
}

export interface ProcessIssueTurnOutcome {
  repo: string;
  issueNumber: number;
  session: IssueSessionRow;
  layer05: Layer05Result;
  modelRoute: DownstreamModelRoute | null;
  l1: L1TurnResult | null;
  publishOutcome: PublishCommentOutcome | null;
  l2Escalation: L2EscalationDispatch | null;
  finalPhase: SessionPhase;
  dispatcherAlert: string | null;
}

export interface ReleaseProcessOutcome {
  repo: string;
  tagName: string;
  retryable: boolean;
  notifiedIssues: Array<{
    issueNumber: number;
    mergeCommitSha: string;
    proofDetail: string;
    publishOutcome: PublishCommentOutcome;
  }>;
  skippedIssues: Array<{ issueNumber: number; reason: string; retryableError?: boolean }>;
}

export interface IntakeControllerOptions {
  store: IntakeStore;
  reposConfig: ReposConfigFile;
  contributors: ContributorRegistry;
  publisher: BotPublisher;
  orchestratorRoot?: string;
  mirrorsByAlias?: Record<string, string>;
  baselineOverrides?: Record<string, RepoDualBaseline>;
  toolchains?: ToolchainPaths;
  fastLlmClient?: LlmClient | null;
  l1LlmClient?: LlmClient | null;
  fastModel?: string;
  l1Model?: string;
  skipLayer05Model?: boolean;
  ancestorChecker?: AncestorChecker;
}

/**
 * Deterministic SQLite-backed v2 Intake Controller (`rog` local control plane):
 * - Single state owner & single writer
 * - 90s burst comment coalescing via `inbox_events`
 * - Layer 0.5 pre-classifier -> Layer 1 stateful maintainer (multi-repo mirror + bwrap) -> bot-publisher (Dual-Layer Outbound Guard)
 * - Decoupled `Fixes #N` -> `merged_pending_release` -> `release.published` (`git merge-base --is-ancestor`) -> release callback
 * - Coordinator boundary strictly enforced for `LYJW131/lyjwpage`
 */
export class IntakeController {
  private readonly store: IntakeStore;
  private readonly reposConfig: ReposConfigFile;
  private readonly contributors: ContributorRegistry;
  private readonly publisher: BotPublisher;
  private readonly orchestratorRoot: string;
  private readonly mirrorsByAlias: Record<string, string>;
  private readonly baselineOverrides: Record<string, RepoDualBaseline>;
  private readonly toolchains?: ToolchainPaths;
  private readonly fastLlmClient: LlmClient | null;
  private readonly l1LlmClient: LlmClient | null;
  private readonly fastModel?: string;
  private readonly l1Model?: string;
  private readonly skipLayer05Model: boolean;
  private readonly ancestorChecker: AncestorChecker;

  constructor(options: IntakeControllerOptions) {
    this.store = options.store;
    this.reposConfig = options.reposConfig;
    this.contributors = options.contributors;
    this.publisher = options.publisher;
    this.orchestratorRoot = options.orchestratorRoot ?? process.cwd();
    this.mirrorsByAlias = { ...(options.mirrorsByAlias ?? {}) };
    this.baselineOverrides = { ...(options.baselineOverrides ?? {}) };
    this.toolchains = options.toolchains;
    this.fastLlmClient = options.fastLlmClient ?? null;
    this.l1LlmClient = options.l1LlmClient ?? null;
    this.fastModel = options.fastModel;
    this.l1Model = options.l1Model;
    this.skipLayer05Model = Boolean(options.skipLayer05Model);
    this.ancestorChecker = options.ancestorChecker ?? gitAncestorChecker;
  }

  /**
   * Accepts a GitHub webhook event into SQLite `inbox_events` with delivery_id dedup
   * and 90-second coalescing for burst comments on the same issue.
   */
  ingestWebhook(
    eventName: string,
    deliveryId: string,
    payload: Record<string, unknown>,
    receivedAtIso = new Date().toISOString(),
  ): { accepted: boolean; inserted: boolean; normalized: NormalizedWebhookEvent | null; coalesceUntil: string | null } {
    const normalized = normalizeGithubWebhookEvent(eventName, deliveryId, payload, receivedAtIso);
    if (!normalized) {
      return { accepted: false, inserted: false, normalized: null, coalesceUntil: null };
    }
    const repoCfg = this.reposConfig.repos[normalized.repoFullName];
    if (!repoCfg || !repoCfg.enabled) {
      return { accepted: false, inserted: false, normalized, coalesceUntil: null };
    }

    const issueNumber =
      normalized.kind === "issue" || normalized.kind === "issue_comment" ? normalized.issueNumber : null;
    const coalesceWindowSeconds =
      normalized.kind === "issue_comment" ? this.reposConfig.defaults.coalesceWindowSeconds : 0;

    const { inserted, coalesceUntil } = this.store.enqueueInboxEvent({
      deliveryId,
      repoId: normalized.repoId,
      repoFullName: normalized.repoFullName,
      eventType: eventName,
      issueNumber,
      payloadJson: JSON.stringify(normalized),
      receivedAt: receivedAtIso,
      coalesceWindowSeconds,
    });

    return { accepted: true, inserted, normalized, coalesceUntil };
  }

  private buildMirrorsForRepo(repoConfig: RepoConfig): {
    pool: ReadonlyMirrorPool;
    mounts: SandboxMount[];
    primaryDir: string | null;
  } {
    const entries: Array<{ alias: string; hostPath: string; defaultBranch?: string }> = [];
    const primaryDir = this.mirrorsByAlias[repoConfig.alias] ?? repoConfig.localPath ?? null;
    if (primaryDir && fs.existsSync(primaryDir)) {
      entries.push({ alias: repoConfig.alias, hostPath: path.resolve(primaryDir), defaultBranch: repoConfig.defaultBranch });
    }
    for (const relAlias of repoConfig.relatedRepos ?? []) {
      const relDir = this.mirrorsByAlias[relAlias];
      if (relDir && fs.existsSync(relDir)) {
        entries.push({ alias: relAlias, hostPath: path.resolve(relDir) });
      }
    }
    return {
      pool: new ReadonlyMirrorPool(entries),
      mounts: entries.map((e) => ({ alias: e.alias, hostPath: e.hostPath })),
      primaryDir: primaryDir && fs.existsSync(primaryDir) ? path.resolve(primaryDir) : null,
    };
  }

  private getDualBaseline(repoFullName: string, repoConfig: RepoConfig, primaryDir: string | null, nowIso: string): RepoDualBaseline {
    const override = this.baselineOverrides[repoFullName];
    if (override) return override;
    if (primaryDir) {
      return resolveRepoDualBaseline(primaryDir, { configuredDefaultBranch: repoConfig.defaultBranch, nowIso });
    }
    return {
      defaultBranch: repoConfig.defaultBranch,
      headSha: "unknown",
      latestReleaseTag: null,
      latestReleaseSha: null,
      commitsAheadOfRelease: null,
      checkedAt: nowIso,
    };
  }

  /**
   * Processes one Issue turn (either a newly opened issue or one or more coalesced follow-up comments).
   */
  async processIssueTurn(params: {
    repoId: number;
    issueId: number;
    repoFullName: string;
    issueNumber: number;
    title: string;
    body: string;
    author: string;
    authorAssociation?: string | null;
    githubState?: "open" | "closed";
    existingLabels: readonly string[];
    incomingComments?: Array<{
      commentId: number;
      author: string;
      authorAssociation?: string | null;
      body: string;
      createdAt: string;
      updatedAt?: string;
      deleted?: boolean;
    }>;
    isFollowUpComment?: boolean;
    nowIso?: string;
  }): Promise<ProcessIssueTurnOutcome> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const repoConfig = this.reposConfig.repos[params.repoFullName];
    if (!repoConfig || !repoConfig.enabled) {
      throw new Error(`Repository not enabled in v2 config: ${params.repoFullName}`);
    }

    let session = this.store.getOrCreateSession({
      repoId: params.repoId,
      issueId: params.issueId,
      repoFullName: params.repoFullName,
      issueNumber: params.issueNumber,
      title: params.title,
      author: params.author,
      githubState: params.githubState ?? "open",
      nowIso,
    });

    // Persist incremental comments (supports edits & deletions; redacts accidental secrets before persistence)
    let latestIncomingCommentId = 0;
    let combinedNewCommentBody = "";
    let latestCommentAuthor: string | null = null;
    for (const c of params.incomingComments ?? []) {
      const isBot = c.author.toLowerCase() === BOT_LOGIN.toLowerCase() || c.author.toLowerCase().endsWith("[bot]");
      if (c.deleted) {
        this.store.markCommentDeleted(params.repoId, c.commentId, c.updatedAt ?? nowIso);
      } else {
        const hasSecret = !isBot && detectAccidentalSecrets({ commentBody: c.body }).detected;
        const storedBody = hasSecret ? "[REDACTED: accidental secret/credential detected]" : c.body;
        this.store.upsertComment({
          repoId: params.repoId,
          issueId: params.issueId,
          commentId: c.commentId,
          author: c.author,
          authorAssociation: c.authorAssociation ?? null,
          body: storedBody,
          isBot,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt ?? c.createdAt,
        });
        if (!isBot) {
          latestIncomingCommentId = Math.max(latestIncomingCommentId, c.commentId);
          latestCommentAuthor = c.author;
          combinedNewCommentBody = combinedNewCommentBody ? `${combinedNewCommentBody}\n\n${c.body}` : c.body;
        }
      }
    }

    // If this was a follow-up comment trigger containing ONLY bot/deleted comments, never wake Layer 0.5 or L1.
    if (params.isFollowUpComment && !combinedNewCommentBody) {
      return {
        repo: params.repoFullName,
        issueNumber: params.issueNumber,
        session,
        layer05: {
          verdict: "ignore",
          wakeL1: false,
          allowPublicReply: false,
          tightenedAudit: false,
          targetPhase: null,
          addFlags: [],
          authorTrust: "bot",
          harmMatches: [],
          secretMatches: [],
          forkDetected: false,
          modelBackend: "deterministic",
          modelDegraded: false,
          complexity: "simple",
          complexityReason: "Ignored bot-only or deleted follow-up comment delivery.",
          reasons: ["Ignored bot-only or deleted follow-up comment delivery."],
          estimatedCostUsd: 0,
        },
        modelRoute: null,
        l1: null,
        publishOutcome: null,
        l2Escalation: null,
        finalPhase: session.phase,
        dispatcherAlert: null,
      };
    }

    // Preserve merged_pending_release invariant: follow-up comments must NOT overwrite pending release notice phase.
    const preservePendingRelease = session.pendingReleaseNotice || session.phase === "merged_pending_release";

    const issueInput: IssueInput = {
      repo: params.repoFullName,
      repoId: params.repoId,
      issueId: params.issueId,
      issueNumber: params.issueNumber,
      title: params.title,
      body: params.body,
      author: params.author,
      authorAssociation: params.authorAssociation ?? undefined,
      commentId: latestIncomingCommentId || null,
      commentBody: combinedNewCommentBody || null,
      commentAuthor: latestCommentAuthor,
      existingLabels: [...params.existingLabels],
    };

    const dayUtc = nowIso.slice(0, 10);
    // Check daily budget cap (Budget 3) BEFORE invoking any paid Layer 0.5 or Layer 1 models!
    const preCheckDailyUsage = this.store.getDailyBudgetUsage(dayUtc);
    const budgetExhausted = preCheckDailyUsage.estimatedCostUsd >= this.reposConfig.defaults.dailyModelBudgetUsd;

    // 1. Layer 0.5 Local Pre-Classifier (skip paid Stage B model if daily cap already reached)
    const layer05 = await classifyLayer05({
      issue: issueInput,
      isFollowUpComment: Boolean(params.isFollowUpComment && combinedNewCommentBody),
      contributors: this.contributors,
      ignoreLabels: repoConfig.ignoreLabels,
      llmClient: this.fastLlmClient,
      model: this.fastModel,
      skipModel: this.skipLayer05Model || budgetExhausted,
    });

    if (layer05.estimatedCostUsd > 0) {
      this.store.recordDailyBudgetUsage(dayUtc, 0, layer05.estimatedCostUsd, nowIso);
    }

    const modelRoute = resolveDownstreamModelRoute({ repoConfig, layer05 });

    // Handle Layer 0.5 early stops (ignore / noop_followup / reject / block_harm / security_or_secret_leak)
    if (!layer05.wakeL1) {
      let finalPhase: SessionPhase = session.phase;
      let dispatcherAlert: string | null = null;

      if (layer05.targetPhase) {
        finalPhase = preservePendingRelease ? "merged_pending_release" : layer05.targetPhase;
        const summary: CaseSummary = {
          ...session.caseSummary,
          turnHistory: [
            ...session.caseSummary.turnHistory,
            {
              turn: session.caseSummary.turnHistory.length + 1,
              commentId: latestIncomingCommentId || null,
              actor: latestCommentAuthor ?? params.author,
              summary: layer05.reasons.join("; "),
              proposalKind: layer05.verdict === "noop_followup" ? "noop" : "needs_human",
              at: nowIso,
            },
          ],
        };
        session = this.store.updateSession(session.repoId, session.issueId, {
          phase: finalPhase,
          lastCommentId: latestIncomingCommentId || session.lastCommentId,
          caseSummary: summary,
          updatedAt: nowIso,
        });
        await this.publisher.syncIntakeLabels({
          repoFullName: params.repoFullName,
          issueNumber: params.issueNumber,
          targetProgress: PHASE_TO_PROGRESS_LABEL[finalPhase],
          addFlags: layer05.addFlags,
          opId: buildDeterministicOpId({
            repo: params.repoFullName,
            issueNumber: params.issueNumber,
            actionType: "sync_intake_labels",
            discriminator: `l05-${layer05.verdict}-${latestIncomingCommentId}`,
          }),
          nowIso,
        });
        if (layer05.targetPhase === "needs_human") {
          dispatcherAlert = `[needs-human] ${params.repoFullName}#${params.issueNumber}: ${layer05.reasons.join("; ")}`;
        }
      } else if (layer05.verdict === "noop_followup" && latestIncomingCommentId > 0) {
        session = this.store.updateSession(session.repoId, session.issueId, {
          lastCommentId: latestIncomingCommentId,
          updatedAt: nowIso,
        });
      }

      return {
        repo: params.repoFullName,
        issueNumber: params.issueNumber,
        session,
        layer05,
        modelRoute,
        l1: null,
        publishOutcome: null,
        l2Escalation: null,
        finalPhase,
        dispatcherAlert,
      };
    }

    // Check daily budget cap (Budget 3) before waking Layer 1
    const dailyUsage = this.store.getDailyBudgetUsage(dayUtc);
    if (dailyUsage.estimatedCostUsd >= this.reposConfig.defaults.dailyModelBudgetUsd) {
      const capPhase: SessionPhase = preservePendingRelease ? "merged_pending_release" : "needs_human";
      session = this.store.updateSession(session.repoId, session.issueId, {
        phase: capPhase,
        updatedAt: nowIso,
      });
      return {
        repo: params.repoFullName,
        issueNumber: params.issueNumber,
        session,
        layer05,
        modelRoute,
        l1: null,
        publishOutcome: null,
        l2Escalation: null,
        finalPhase: capPhase,
        dispatcherAlert: `Daily model budget cap reached ($${dailyUsage.estimatedCostUsd.toFixed(2)}).`,
      };
    }

    // Transition into `investigating` unless preserving `merged_pending_release`
    if (!preservePendingRelease) {
      session = this.store.updateSession(session.repoId, session.issueId, {
        phase: "investigating",
        updatedAt: nowIso,
      });
      await this.publisher.syncIntakeLabels({
        repoFullName: params.repoFullName,
        issueNumber: params.issueNumber,
        targetProgress: "intake: investigating",
        addFlags: layer05.addFlags,
        opId: buildDeterministicOpId({
          repo: params.repoFullName,
          issueNumber: params.issueNumber,
          actionType: "sync_intake_labels",
          discriminator: `investigating-${latestIncomingCommentId}`,
        }),
        nowIso,
      });
    }

    // 2. Build read-only multi-repo mirror pool + Dual Baseline (HEAD + Release Tag)
    const { pool, mounts, primaryDir } = this.buildMirrorsForRepo(repoConfig);
    const baseline = this.getDualBaseline(params.repoFullName, repoConfig, primaryDir, nowIso);
    const resolvedCtx = resolveRepoContext({
      alias: repoConfig.alias,
      orchestratorRoot: this.orchestratorRoot,
      targetRepoRoot: primaryDir ?? undefined,
    });

    if (!this.l1LlmClient) {
      throw new Error("L1 LLM client is required to execute Layer 1 maintainer turn.");
    }

    const explicitL1Model = this.l1Model?.trim() || undefined;
    const l1Model = explicitL1Model ?? modelRoute?.l1Model;
    const l1ReasoningEffort = explicitL1Model ? undefined : modelRoute?.l1ReasoningEffort;

    // 3. Execute Layer 1 Stateful Maintainer turn
    const l1 = await runL1MaintainerTurn({
      store: this.store,
      session,
      issueBody: params.body,
      repoConfig,
      baseline,
      mirrorPool: pool,
      sandboxMounts: mounts,
      toolchains: this.toolchains,
      repoContext: resolvedCtx.content,
      forkDetected: layer05.forkDetected,
      llmClient: this.l1LlmClient,
      model: l1Model,
      reasoningEffort: l1ReasoningEffort,
      maxToolSteps: this.reposConfig.defaults.maxToolStepsPerTurn,
      publicReplyBudget: repoConfig.publicReplyBudget ?? this.reposConfig.defaults.publicReplyBudget,
    });

    this.store.recordDailyBudgetUsage(dayUtc, l1.toolSteps, l1.estimatedCostUsd, nowIso);

    // Merge new evidence + newly falsified hypotheses into persistent CaseSummary
    const updatedCaseSummary: CaseSummary = {
      ...session.caseSummary,
      currentGoal: l1.proposal.updatedGoal,
      baseline,
      verifiedEvidence: [
        ...session.caseSummary.verifiedEvidence,
        ...l1.proposal.newEvidence.map((ev) => ({
          ...ev,
          baselineBranch: baseline.defaultBranch,
          baselineHeadSha: baseline.headSha,
          latestReleaseTag: baseline.latestReleaseTag,
          verifiedAt: nowIso,
        })),
      ],
      falsifiedHypotheses: [
        ...session.caseSummary.falsifiedHypotheses,
        ...l1.proposal.newlyFalsifiedHypotheses.map((f) => ({
          ...f,
          at: nowIso,
        })),
      ],
      openQuestions: l1.proposal.kind === "propose_reply" ? l1.proposal.openQuestions : [],
      turnHistory: [
        ...session.caseSummary.turnHistory,
        {
          turn: session.caseSummary.turnHistory.length + 1,
          commentId: latestIncomingCommentId || null,
          actor: latestCommentAuthor ?? params.author,
          summary: l1.proposal.updatedGoal,
          proposalKind:
            l1.proposal.kind === "propose_reply"
              ? "reply"
              : l1.proposal.kind === "propose_escalate_to_dev"
                ? "escalate_to_dev"
                : "needs_human",
          at: nowIso,
        },
      ],
    };

    let publishOutcome: PublishCommentOutcome | null = null;
    let l2Escalation: L2EscalationDispatch | null = null;
    let finalPhase: SessionPhase = "needs_human";
    let dispatcherAlert: string | null = null;
    const extraFlags: FlagLabel[] = [...layer05.addFlags];

    const latestUserText = combinedNewCommentBody || params.body;
    const replyBudget = repoConfig.publicReplyBudget ?? this.reposConfig.defaults.publicReplyBudget;

    if (l1.proposal.kind === "propose_reply") {
      const opId = buildDeterministicOpId({
        repo: params.repoFullName,
        issueNumber: params.issueNumber,
        actionType: "post_comment",
        discriminator: `turn-${updatedCaseSummary.turnHistory.length}-c${latestIncomingCommentId}`,
      });
      publishOutcome = await this.publisher.publishComment({
        repoId: session.repoId,
        issueId: session.issueId,
        repoFullName: params.repoFullName,
        issueNumber: params.issueNumber,
        issueTitle: params.title,
        latestUserText,
        opId,
        replyMarkdown: l1.proposal.replyMarkdown,
        isMilestoneNotice: false,
        publicReplyCount: session.publicReplyCount,
        publicReplyBudget: replyBudget,
        expectedLastCommentId: latestIncomingCommentId || undefined,
        citedRefs: l1.proposal.citedRefs,
        verifiedRefs: l1.verifiedRefs,
        baseline,
        tightenedAudit: layer05.tightenedAudit,
        allowedLinkDomains: repoConfig.allowedLinkDomains,
        nowIso,
      });

      if (publishOutcome.estimatedCostUsd > 0) {
        this.store.recordDailyBudgetUsage(dayUtc, 0, publishOutcome.estimatedCostUsd, nowIso);
      }

      if (publishOutcome.ok) {
        finalPhase = preservePendingRelease ? "merged_pending_release" : l1.proposal.targetPhase;
        // Record bot's own confirmed reply into issue_comments so next turn sees full thread!
        if (publishOutcome.renderedComment && publishOutcome.githubCommentId) {
          const cid = Number(publishOutcome.githubCommentId);
          if (Number.isSafeInteger(cid)) {
            this.store.upsertComment({
              repoId: session.repoId,
              issueId: session.issueId,
              commentId: cid,
              author: BOT_LOGIN,
              body: publishOutcome.renderedComment,
              isBot: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }
        // Rule 4: Only advance publicReplyCount & bookmark AFTER confirmed write ok:true!
        session = this.store.updateSession(session.repoId, session.issueId, {
          phase: finalPhase,
          incrementPublicReply: !publishOutcome.reconciledExisting,
          lastCommentId: latestIncomingCommentId || session.lastCommentId,
          caseSummary: updatedCaseSummary,
          updatedAt: nowIso,
        });
        this.store.advanceRepoBookmark(params.repoFullName, nowIso, latestIncomingCommentId, nowIso);
      } else {
        // Outbound Guard vetoed or blocked -> save draft, switch to needs_human, alert dispatcher!
        finalPhase = "needs_human";
        dispatcherAlert = `[outbound-guard:${publishOutcome.guardVerdict}] ${params.repoFullName}#${params.issueNumber}: ${publishOutcome.violations.join("; ")}`;
        session = this.store.updateSession(session.repoId, session.issueId, {
          phase: "needs_human",
          caseSummary: updatedCaseSummary,
          updatedAt: nowIso,
        });
      }
    } else if (l1.proposal.kind === "propose_escalate_to_dev" && l1.escalationDossier) {
      // Optionally post concise verified status update via Dual-Layer Outbound Guard
      if (l1.proposal.replyMarkdown && session.publicReplyCount < replyBudget) {
        const opId = buildDeterministicOpId({
          repo: params.repoFullName,
          issueNumber: params.issueNumber,
          actionType: "post_comment",
          discriminator: `escalate-turn-${updatedCaseSummary.turnHistory.length}-c${latestIncomingCommentId}`,
        });
        publishOutcome = await this.publisher.publishComment({
          repoId: session.repoId,
          issueId: session.issueId,
          repoFullName: params.repoFullName,
          issueNumber: params.issueNumber,
          issueTitle: params.title,
          latestUserText,
          opId,
          replyMarkdown: l1.proposal.replyMarkdown,
          isMilestoneNotice: false,
          publicReplyCount: session.publicReplyCount,
          publicReplyBudget: replyBudget,
          expectedLastCommentId: latestIncomingCommentId || undefined,
          citedRefs: l1.proposal.citedRefs,
          verifiedRefs: l1.verifiedRefs,
          baseline,
          tightenedAudit: layer05.tightenedAudit,
          allowedLinkDomains: repoConfig.allowedLinkDomains,
          nowIso,
        });
        if (publishOutcome.estimatedCostUsd > 0) {
          this.store.recordDailyBudgetUsage(dayUtc, 0, publishOutcome.estimatedCostUsd, nowIso);
        }
        if (publishOutcome.ok && publishOutcome.renderedComment && publishOutcome.githubCommentId) {
          const cid = Number(publishOutcome.githubCommentId);
          if (Number.isSafeInteger(cid)) {
            this.store.upsertComment({
              repoId: session.repoId,
              issueId: session.issueId,
              commentId: cid,
              author: BOT_LOGIN,
              body: publishOutcome.renderedComment,
              isBot: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }
      }

      const routeMode = repoConfig.disallowDirectWorktree ? "coordinator" : repoConfig.routeMode;
      const activeCount = this.store.countActiveL2Sessions();
      const deferred = routeMode === "worktree" && !session.l2ThreadId && activeCount >= this.reposConfig.defaults.maxConcurrentActive;

      // Coordinator repos missing coordinatorThreadId must escalate to needs_human rather than opening a direct worktree
      if (routeMode === "coordinator" && !repoConfig.coordinatorThreadId) {
        finalPhase = "needs_human";
        dispatcherAlert = `[coordinator-missing] ${params.repoFullName}#${params.issueNumber} requires coordinator routing, but coordinatorThreadId is not configured.`;
      } else {
        finalPhase = "active";
        l2Escalation = {
          repo: params.repoFullName,
          issueNumber: params.issueNumber,
          routeMode,
          targetProjectId: repoConfig.projectId ?? null,
          targetCoordinatorThreadId: routeMode === "coordinator" ? (repoConfig.coordinatorThreadId ?? null) : null,
          dossier: l1.escalationDossier,
          modelRoute,
          deferredByConcurrencyCap: deferred,
        };
      }

      session = this.store.updateSession(session.repoId, session.issueId, {
        phase: finalPhase,
        incrementPublicReply: Boolean(publishOutcome?.ok && !publishOutcome.reconciledExisting),
        lastCommentId: latestIncomingCommentId || session.lastCommentId,
        caseSummary: updatedCaseSummary,
        updatedAt: nowIso,
      });
      this.store.advanceRepoBookmark(params.repoFullName, nowIso, latestIncomingCommentId, nowIso);
    } else if (l1.proposal.kind === "propose_needs_human") {
      finalPhase = "needs_human";
      extraFlags.push(...l1.proposal.addFlags);
      dispatcherAlert = `[needs-human] ${params.repoFullName}#${params.issueNumber}: ${l1.proposal.reason}`;
      session = this.store.updateSession(session.repoId, session.issueId, {
        phase: "needs_human",
        lastCommentId: latestIncomingCommentId || session.lastCommentId,
        caseSummary: updatedCaseSummary,
        updatedAt: nowIso,
      });
    }

    await this.publisher.syncIntakeLabels({
      repoFullName: params.repoFullName,
      issueNumber: params.issueNumber,
      targetProgress: PHASE_TO_PROGRESS_LABEL[finalPhase],
      addFlags: extraFlags,
      opId: buildDeterministicOpId({
        repo: params.repoFullName,
        issueNumber: params.issueNumber,
        actionType: "sync_intake_labels",
        discriminator: `final-${finalPhase}-t${updatedCaseSummary.turnHistory.length}`,
      }),
      nowIso,
    });

    return {
      repo: params.repoFullName,
      issueNumber: params.issueNumber,
      session,
      layer05,
      modelRoute,
      l1,
      publishOutcome,
      l2Escalation,
      finalPhase,
      dispatcherAlert,
    };
  }

  /**
   * Handles PR merge (`Fixes #N`): keeps `merged_pending_release` for release-flow repos even when GitHub closes the Issue!
   */
  async processPullRequestMerged(params: {
    repoId: number;
    repoFullName: string;
    prNumber: number;
    mergeCommitSha: string;
    closingIssueNumbers: readonly number[];
    nowIso?: string;
  }) {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const repoConfig = this.reposConfig.repos[params.repoFullName];
    if (!repoConfig) return [];

    const transitions = handlePullRequestMerged({
      store: this.store,
      repoId: params.repoId,
      repoFullName: params.repoFullName,
      repoConfig,
      prNumber: params.prNumber,
      mergeCommitSha: params.mergeCommitSha,
      closingIssueNumbers: params.closingIssueNumbers,
      nowIso,
    });

    for (const tr of transitions) {
      await this.publisher.syncIntakeLabels({
        repoFullName: params.repoFullName,
        issueNumber: tr.issueNumber,
        targetProgress: PHASE_TO_PROGRESS_LABEL[tr.nextPhase],
        opId: buildDeterministicOpId({
          repo: params.repoFullName,
          issueNumber: tr.issueNumber,
          actionType: "sync_intake_labels",
          discriminator: `pr-merged-${params.prNumber}-${tr.nextPhase}`,
        }),
        nowIso,
      });
    }
    return transitions;
  }

  /**
   * Handles `release.published`: verifies each `merged_pending_release` session using
   * `git merge-base --is-ancestor <merge_sha> <release_tag>`, posts a milestone callback
   * (exempt from the 4-reply conversational budget), and transitions to `done` ONLY on `ok:true`.
   */
  async processReleasePublished(params: {
    repoId: number;
    repoFullName: string;
    tagName: string;
    releaseUrl: string;
    prerelease?: boolean;
    draft?: boolean;
    repoDirOverride?: string;
    nowIso?: string;
  }): Promise<ReleaseProcessOutcome> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const repoConfig = this.reposConfig.repos[params.repoFullName];
    if (!repoConfig) {
      return { repo: params.repoFullName, tagName: params.tagName, retryable: false, notifiedIssues: [], skippedIssues: [] };
    }
    const { primaryDir } = this.buildMirrorsForRepo(repoConfig);
    const repoDir = params.repoDirOverride ?? primaryDir;
    if (!repoDir) {
      return {
        repo: params.repoFullName,
        tagName: params.tagName,
        retryable: true,
        notifiedIssues: [],
        skippedIssues: [{ issueNumber: 0, reason: `Missing local mirror directory for ${params.repoFullName}`, retryableError: true }],
      };
    }

    const { matched, skipped, hasRetryableError } = findVerifiedReleaseCallbacks({
      store: this.store,
      repoId: params.repoId,
      repoDir,
      tagName: params.tagName,
      releaseUrl: params.releaseUrl,
      prerelease: params.prerelease,
      draft: params.draft,
      checker: this.ancestorChecker,
    });

    const dayUtc = nowIso.slice(0, 10);
    const notifiedIssues: ReleaseProcessOutcome["notifiedIssues"] = [];
    for (const cand of matched) {
      const baseline = this.getDualBaseline(params.repoFullName, repoConfig, repoDir, nowIso);
      const publishOutcome = await this.publisher.publishComment({
        repoId: cand.session.repoId,
        issueId: cand.session.issueId,
        repoFullName: params.repoFullName,
        issueNumber: cand.session.issueNumber,
        issueTitle: cand.session.caseSummary.title,
        latestUserText: `Release ${params.tagName} published`,
        opId: cand.opId,
        replyMarkdown: cand.commentMarkdown,
        isMilestoneNotice: true, // Exempt from 4-reply conversational budget!
        publicReplyCount: cand.session.publicReplyCount,
        publicReplyBudget: repoConfig.publicReplyBudget ?? this.reposConfig.defaults.publicReplyBudget,
        citedRefs: [params.tagName, cand.mergeCommitSha.slice(0, 8)],
        verifiedRefs: [params.tagName, cand.mergeCommitSha.slice(0, 8), cand.proofDetail],
        baseline: { ...baseline, latestReleaseTag: params.tagName },
        tightenedAudit: false,
        allowedLinkDomains: repoConfig.allowedLinkDomains,
        nowIso,
      });

      if (publishOutcome.estimatedCostUsd > 0) {
        this.store.recordDailyBudgetUsage(dayUtc, 0, publishOutcome.estimatedCostUsd, nowIso);
      }

      if (publishOutcome.ok) {
        this.store.updateSession(cand.session.repoId, cand.session.issueId, {
          phase: "done",
          incrementMilestoneNotice: !publishOutcome.reconciledExisting,
          pendingReleaseNotice: false,
          releasedInTag: params.tagName,
          updatedAt: nowIso,
        });
        await this.publisher.syncIntakeLabels({
          repoFullName: params.repoFullName,
          issueNumber: cand.session.issueNumber,
          targetProgress: "intake: done",
          opId: buildDeterministicOpId({
            repo: params.repoFullName,
            issueNumber: cand.session.issueNumber,
            actionType: "sync_intake_labels",
            discriminator: `released-${params.tagName}`,
          }),
          nowIso,
        });
      }

      notifiedIssues.push({
        issueNumber: cand.session.issueNumber,
        mergeCommitSha: cand.mergeCommitSha,
        proofDetail: cand.proofDetail,
        publishOutcome,
      });
    }

    return {
      repo: params.repoFullName,
      tagName: params.tagName,
      retryable: hasRetryableError,
      notifiedIssues,
      skippedIssues: skipped,
    };
  }
}
