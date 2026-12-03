export const BOT_LOGIN = "lyjw131[bot]";
export const BOT_APP_ID = 5201294;
export const BOT_CLIENT_ID = "Iv23liSmKTDKh0bxIfzB";

export const PROGRESS_LABEL_NAMES = [
  "intake: investigating",
  "intake: waiting-user",
  "intake: active",
  "intake: pr-open",
  "intake: merged-pending-release",
  "intake: needs-human",
  "intake: paused",
  "intake: done",
  "intake: rejected",
] as const;

export type ProgressLabel = (typeof PROGRESS_LABEL_NAMES)[number];

export const FLAG_LABEL_NAMES = [
  "intake: harm-flagged",
  "intake: extra-care",
  "intake: duplicate",
  "intake: fork-patch",
] as const;

export type FlagLabel = (typeof FLAG_LABEL_NAMES)[number];
export type IntakeLabel = ProgressLabel | FlagLabel;

export type SessionPhase =
  | "investigating"
  | "waiting_user"
  | "active"
  | "pr_open"
  | "merged_pending_release"
  | "needs_human"
  | "paused"
  | "done"
  | "rejected";

export const PHASE_TO_PROGRESS_LABEL: Record<SessionPhase, ProgressLabel> = {
  investigating: "intake: investigating",
  waiting_user: "intake: waiting-user",
  active: "intake: active",
  pr_open: "intake: pr-open",
  merged_pending_release: "intake: merged-pending-release",
  needs_human: "intake: needs-human",
  paused: "intake: paused",
  done: "intake: done",
  rejected: "intake: rejected",
};

export type AuthorTrust = "blocked" | "extra_care" | "watched" | "normal" | "maintainer" | "bot";

export type ReplyGatePolicy = "all-confirm" | "ask-info-auto" | "guarded-auto-v2" | "full-auto-comment";
export type ForkPolicy = "no-untrusted-exec" | "actions-then-human";
export type RouteMode = "worktree" | "coordinator";
export type IssueComplexity = "simple" | "complex";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface RepoModelTierConfig {
  l1Model: string;
  l1ReasoningEffort?: ReasoningEffort;
  t3ProviderInstanceId?: string;
  t3Model: string;
  t3ThoughtLevel?: ReasoningEffort;
}

export interface RepoModelRoutingConfig {
  enabled: boolean;
  defaultComplexity?: IssueComplexity;
  simple: RepoModelTierConfig;
  complex: RepoModelTierConfig;
}

export interface DownstreamModelRoute {
  complexity: IssueComplexity;
  l1Model: string;
  l1ReasoningEffort?: ReasoningEffort;
  t3Target: {
    providerInstanceId: string;
    model: string;
    options: {
      thought_level: ReasoningEffort;
    };
  };
  reason: string;
}

export interface JevScores {
  harm: number | null;
  missingInfo: number | null;
  forkPatch: number | null;
  deepT3: number | null;
}

export interface DimensionThreshold {
  low: number;
  high: number;
}

export interface JevThresholdsConfig {
  version: 1;
  model: string;
  endpoint: string;
  timeoutMs: number;
  thresholds: {
    harm: DimensionThreshold;
    missingInfo: DimensionThreshold;
    forkPatch: DimensionThreshold;
    deepT3: DimensionThreshold;
  };
}

export interface ContributorRegistry {
  version: 1;
  policy: {
    agentMayProposeBlockOnly: boolean;
    humanApprovalRequiredForBlocking: boolean;
    notes?: string;
  };
  maintainers: string[];
  bots: string[];
  tiers: {
    blocked: string[];
    extraCare: string[];
    watched: string[];
  };
}

export interface RepoConfig {
  alias: string;
  pilotWave: number;
  enabled: boolean;
  defaultBranch: string;
  routeMode: RouteMode;
  disallowDirectWorktree: boolean;
  releaseFlow: boolean;
  relatedRepos?: string[];
  coordinatorThreadEnv?: string;
  coordinatorThreadId?: string;
  projectId?: string;
  localPath?: string;
  replyGate: ReplyGatePolicy;
  forkPolicy: ForkPolicy;
  publicReplyBudget?: number;
  maxAutoTurns: number;
  enableBwrapChecks: boolean;
  ignoreLabels?: string[];
  allowedLinkDomains?: string[];
  modelRouting?: RepoModelRoutingConfig;
  notes?: string;
}

export interface ReposConfigFile {
  version: 2;
  bot: {
    login: string;
    appId: number;
    clientId: string;
  };
  defaults: {
    ingress: string[];
    replyGate: ReplyGatePolicy;
    forkPolicy: ForkPolicy;
    publicReplyBudget: number;
    maxAutoTurns: number;
    maxConcurrentActive: number;
    coalesceWindowSeconds: number;
    bookmarkFallbackIntervalMinutes: number;
    maxClarifyQuestions: number;
    maxToolStepsPerTurn: number;
    dailyModelBudgetUsd: number;
  };
  dispatcherThreadId?: string;
  l1ProjectId?: string;
  repos: Record<string, RepoConfig>;
}

export interface LocalReposOverride {
  dispatcherThreadId?: string;
  l1ProjectId?: string;
  dbPath?: string;
  botPrivateKeyPath?: string;
  webhookSecret?: string;
  magpieBaseUrl?: string;
  mirrors?: Record<string, string>;
  repos?: Record<
    string,
    {
      projectId?: string;
      coordinatorThreadId?: string;
      localPath?: string;
    }
  >;
}

export interface IssueInput {
  repo: string;
  repoId?: number;
  issueId?: number;
  issueNumber: number;
  title: string;
  body: string;
  author: string;
  authorAssociation?: string;
  commentId?: number | null;
  commentBody?: string | null;
  commentAuthor?: string | null;
  existingLabels?: string[];
  createdAt?: string;
}

export type AutoReplyKind =
  | "ack"
  | "clarify"
  | "diagnostic_summary"
  | "technical_conclusion"
  | "commitment"
  | "pr_merge"
  | "release_callback"
  | "faq_answer"
  | "guarded_reply"
  | "milestone_notice";

export interface RepoDualBaseline {
  defaultBranch: string;
  headSha: string;
  latestReleaseTag: string | null;
  latestReleaseSha: string | null;
  commitsAheadOfRelease: number | null;
  checkedAt: string;
}

export interface CaseEvidence {
  source: "code" | "bwrap_test" | "git" | "issue_history" | "release";
  ref: string;
  summary: string;
  baselineBranch: string;
  baselineHeadSha: string;
  latestReleaseTag: string | null;
  verifiedAt: string;
}

export interface FalsifiedHypothesis {
  hypothesis: string;
  falsifiedBy: string;
  at: string;
}

export interface TurnHistoryEntry {
  turn: number;
  commentId: number | null;
  actor: string;
  summary: string;
  proposalKind: "reply" | "escalate_to_dev" | "needs_human" | "noop" | "milestone";
  at: string;
}

export interface CaseSummary {
  title: string;
  author: string;
  currentGoal: string;
  baseline: RepoDualBaseline | null;
  verifiedEvidence: CaseEvidence[];
  falsifiedHypotheses: FalsifiedHypothesis[];
  openQuestions: string[];
  turnHistory: TurnHistoryEntry[];
}

export interface EscalationDossier {
  repo: string;
  issueNumber: number;
  title: string;
  problemSummary: string;
  reproductionEvidence: string;
  affectedFiles: string[];
  headVsReleaseStatus: string;
  suggestedTestCmd?: string | null;
  falsifiedHypotheses: string[];
  routeMode: RouteMode;
  targetCoordinatorThreadId?: string | null;
}

export type L1Proposal =
  | {
      kind: "propose_reply";
      replyMarkdown: string;
      targetPhase: "waiting_user" | "done";
      updatedGoal: string;
      newEvidence: Omit<CaseEvidence, "baselineBranch" | "baselineHeadSha" | "latestReleaseTag" | "verifiedAt">[];
      newlyFalsifiedHypotheses: Omit<FalsifiedHypothesis, "at">[];
      citedRefs: string[];
      openQuestions: string[];
    }
  | {
      kind: "propose_escalate_to_dev";
      replyMarkdown: string | null;
      escalationDossier: Omit<EscalationDossier, "repo" | "issueNumber" | "title" | "routeMode" | "targetCoordinatorThreadId">;
      updatedGoal: string;
      newEvidence: Omit<CaseEvidence, "baselineBranch" | "baselineHeadSha" | "latestReleaseTag" | "verifiedAt">[];
      newlyFalsifiedHypotheses: Omit<FalsifiedHypothesis, "at">[];
      citedRefs: string[];
    }
  | {
      kind: "propose_needs_human";
      reason: string;
      internalSummary: string;
      draftReply: string | null;
      addFlags: FlagLabel[];
      updatedGoal: string;
      newEvidence: Omit<CaseEvidence, "baselineBranch" | "baselineHeadSha" | "latestReleaseTag" | "verifiedAt">[];
      newlyFalsifiedHypotheses: Omit<FalsifiedHypothesis, "at">[];
    };
