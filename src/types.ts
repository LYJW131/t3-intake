export const BOT_LOGIN = "lyjw131[bot]";
export const BOT_APP_ID = 5201294;
export const BOT_CLIENT_ID = "Iv23liSmKTDKh0bxIfzB";

export const PROGRESS_LABEL_NAMES = [
  "intake: triaging",
  "intake: waiting-user",
  "intake: actions-running",
  "intake: handoff",
  "intake: active",
  "intake: pr-open",
  "intake: needs-human",
  "intake: paused",
  "intake: done",
  "intake: rejected",
] as const;

export type ProgressLabel = (typeof PROGRESS_LABEL_NAMES)[number];

export const FLAG_LABEL_NAMES = [
  "intake: harm-flagged",
  "intake: fork-patch",
  "intake: extra-care",
] as const;

export type FlagLabel = (typeof FLAG_LABEL_NAMES)[number];
export type IntakeLabel = ProgressLabel | FlagLabel;

export type AuthorTrust = "blocked" | "extra_care" | "watched" | "normal" | "maintainer" | "bot";

export type ReplyGatePolicy = "all-confirm" | "ask-info-auto" | "full-auto-comment";
export type ForkPolicy = "actions-then-human" | "actions-then-docker";
export type RouteMode = "worktree" | "coordinator";

export type ReproStatus =
  | "not_run"
  | "skipped"
  | "reproduced_in_actions"
  | "not_reproduced"
  | "sandbox_failed"
  | "blocked_harm";

export interface JevScores {
  harm: number | null;
  missingInfo: number | null;
  forkPatch: number | null;
  deepT3: number | null;
}

export interface IntakeStampV1 {
  v: 1;
  runId: string;
  issueCommentId: number | null;
  authorTrust: AuthorTrust;
  jevScores: JevScores;
  label: ProgressLabel;
  flags: FlagLabel[];
  reproStatus: ReproStatus;
  artifactUrl: string | null;
  droppedPaths: string[];
  findings?: string[];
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
  coordinatorThreadEnv?: string;
  coordinatorThreadId?: string;
  projectId?: string;
  replyGate: ReplyGatePolicy;
  forkPolicy: ForkPolicy;
  maxAutoTurns: number;
  enableReadonlyReview: boolean;
  enableSandboxExec: boolean;
  ignoreLabels?: string[];
  notes?: string;
}

export interface ReposConfigFile {
  version: 1;
  bot: {
    login: string;
    appId: number;
    clientId: string;
  };
  defaults: {
    ingress: string[];
    replyGate: ReplyGatePolicy;
    forkPolicy: ForkPolicy;
    maxAutoTurns: number;
    maxConcurrentActive: number;
    coalesceWindowSeconds: number;
    bookmarkFallbackIntervalMinutes: number;
    maxClarifyQuestions: number;
  };
  dispatcherThreadId?: string;
  repos: Record<string, RepoConfig>;
}

export interface LocalReposOverride {
  dispatcherThreadId?: string;
  repos?: Record<
    string,
    {
      projectId?: string;
      coordinatorThreadId?: string;
    }
  >;
}

export interface IssueInput {
  repo: string;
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
  | "faq_answer";
