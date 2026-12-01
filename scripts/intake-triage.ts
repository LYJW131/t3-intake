#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  GEMINI_DECISION_MODEL,
  GEMINI_HYDROGEN_MODEL,
  callGeminiDecisions,
  callHydrogenStructuredTriage,
  generateClarifyingQuestions,
  hasGoogleAuth,
  type DecisionTriageResult,
  type GoogleAuthConfig,
} from "../src/gemini.ts";
import { quote } from "../src/harm.ts";
import {
  DEFAULT_JEV_THRESHOLDS,
  callJevTriage,
  checkPreTriageIgnore,
  evaluateTriage,
  type TriageDecision,
} from "../src/jev-triage.ts";
import {
  fetchDefaultBranchRepoContext,
  resolveRepoContext,
  type RepoContextSource,
} from "../src/repo-context.ts";
import {
  type ContributorRegistry,
  type IntakeStampV1,
  type IssueInput,
  type JevThresholdsConfig,
  type ReplyGatePolicy,
  type ReposConfigFile,
} from "../src/types.ts";

export interface TriageArtifact {
  version: 1;
  repo: string;
  issueNumber: number;
  replyGate: ReplyGatePolicy;
  triageBackend: DecisionTriageResult["backend"];
  clarifyModel: string | null;
  contextSource?: RepoContextSource;
  decision: TriageDecision;
  stamp: IntakeStampV1;
  suggestedComment: string | null;
}

function formatGithubOutputs(values: Record<string, string>, delimiter = `ghadelimiter_${randomBytes(16).toString("hex")}`): string {
  return Object.entries(values)
    .map(([name, value]) => {
      if (value.includes(delimiter)) throw new Error("Output value contains delimiter.");
      return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
    })
    .join("");
}

function defaultSuggestedComment(decision: TriageDecision): string | null {
  if (!decision.autoReply?.allowed) return null;
  if (decision.autoReply.kind === "ack") {
    return "收到，已通过前哨安检并进入深度排查队列，有进展会同步更新。";
  }
  if (decision.autoReply.kind === "clarify") {
    return [
      "收到反馈！为了准确复现定位，请帮忙补充以下 2 项信息：",
      "1. 当前版本号、运行环境（OS / 架构）以及复现步骤或命令；",
      "2. 完整的报错日志或预期/实际行为对比（请脱敏 Token / 凭据）。",
    ].join("\n");
  }
  if (decision.autoReply.kind === "diagnostic_summary") {
    return "收到外部 Fork / 补丁引用，已排入云端零写权限隔离沙箱进行预检与复现验证。";
  }
  return null;
}

interface ParsedGithubEvent {
  issue: IssueInput;
  defaultBranch: string | null;
}

function parseIssueFromGithubEvent(eventPath: string): ParsedGithubEvent | null {
  const payload = JSON.parse(fs.readFileSync(eventPath, "utf8")) as {
    repository?: { full_name?: string; default_branch?: string };
    issue?: {
      number?: number;
      title?: string;
      body?: string | null;
      user?: { login?: string };
      author_association?: string;
      labels?: { name?: string }[];
      created_at?: string;
    };
    comment?: {
      id?: number;
      body?: string | null;
      user?: { login?: string };
    };
  };
  const repo = payload.repository?.full_name;
  const issue = payload.issue;
  if (!repo || !issue?.number || !issue.user?.login) return null;
  return {
    defaultBranch: payload.repository?.default_branch ?? null,
    issue: {
      repo,
      issueNumber: issue.number,
      title: issue.title ?? "",
      body: issue.body ?? "",
      author: issue.user.login,
      authorAssociation: issue.author_association,
      commentId: payload.comment?.id ?? null,
      commentBody: payload.comment?.body ?? null,
      commentAuthor: payload.comment?.user?.login ?? null,
      existingLabels: (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
      createdAt: issue.created_at,
    },
  };
}

async function runDecisionCascade(
  issue: IssueInput,
  options: {
    skipModel: boolean;
    googleAuth: GoogleAuthConfig;
    thresholds: JevThresholdsConfig;
    typesafeApiKey?: string;
    repoContext?: string | null;
  },
): Promise<DecisionTriageResult> {
  if (options.skipModel) {
    return {
      ok: false,
      backend: "degraded",
      scores: { harm: null, missingInfo: null, forkPatch: null, deepT3: null },
      error: "Decision model skipped via --skip-jev; degraded to read-only review.",
    };
  }

  const errors: string[] = [];

  // 1. Primary (when GEMINI_API_KEY is present): Google Gemini Decisions API (gemini-decision-1, zero output tokens).
  // Note: generativelanguage.googleapis.com restricts Service Account OAuth tokens, so pure keyless WIF goes straight to Vertex AI.
  if (options.googleAuth.apiKey?.trim()) {
    const decisionRes = await callGeminiDecisions(issue, options.googleAuth);
    if (decisionRes.ok) return decisionRes;
    if (decisionRes.error) errors.push(decisionRes.error);
  }

  // 2. Primary keyless OIDC path (Vertex AI WIF) / fallback: gemini-4-hydrogen structured JSON triage
  if (hasGoogleAuth(options.googleAuth)) {
    const hydrogenRes = await callHydrogenStructuredTriage(issue, options.googleAuth, options.repoContext);
    if (hydrogenRes.ok) return hydrogenRes;
    if (hydrogenRes.error) errors.push(hydrogenRes.error);
  }

  // 3. Optional legacy fallback: TypeSafe Jev (jev-1.14.0) if TYPESAFE_API_KEY is configured
  if (options.typesafeApiKey?.trim()) {
    const jevRes = await callJevTriage(issue, { config: options.thresholds, apiKey: options.typesafeApiKey });
    if (jevRes.ok) return { ...jevRes, backend: "jev-1.14.0" };
    if (jevRes.error) errors.push(jevRes.error);
  }

  return {
    ok: false,
    backend: "degraded",
    scores: { harm: null, missingInfo: null, forkPatch: null, deepT3: null },
    error: errors.join(" | ") || "No Google WIF/API key or TYPESAFE_API_KEY configured.",
  };
}

export async function runTriageCli(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      event: { type: "string", default: env.GITHUB_EVENT_PATH ?? "" },
      "repos-config": { type: "string", default: "config/repos.json" },
      contributors: { type: "string", default: "config/contributors.json" },
      thresholds: { type: "string", default: "config/jev-thresholds.json" },
      out: { type: "string", default: "" },
      "skip-jev": { type: "boolean", default: false },
    },
  });

  if (!values.event || !fs.existsSync(values.event)) {
    console.error(`Missing GitHub event payload: ${quote(values.event)}`);
    return 2;
  }

  const parsedEvent = parseIssueFromGithubEvent(values.event);
  if (!parsedEvent) {
    console.error("Event payload does not contain a valid GitHub issue.");
    return 2;
  }
  const { issue, defaultBranch: eventDefaultBranch } = parsedEvent;

  const reposConfig = JSON.parse(fs.readFileSync(values["repos-config"], "utf8")) as ReposConfigFile;
  const contributors = JSON.parse(fs.readFileSync(values.contributors, "utf8")) as ContributorRegistry;
  const thresholds: JevThresholdsConfig = fs.existsSync(values.thresholds)
    ? (JSON.parse(fs.readFileSync(values.thresholds, "utf8")) as JevThresholdsConfig)
    : DEFAULT_JEV_THRESHOLDS;

  const repoConfig = reposConfig.repos[issue.repo];
  const preIgnore = checkPreTriageIgnore(issue, {
    contributors,
    ignoreLabels: repoConfig?.ignoreLabels,
  });
  if (preIgnore.ignored) {
    if (env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        env.GITHUB_OUTPUT,
        formatGithubOutputs({
          route: "ignored",
          target_label: "",
          needs_readonly_review: "false",
          needs_sandbox_run: "false",
          jev_degraded: "false",
          triage_backend: "ignored",
        }),
      );
    }
    console.log(
      `Skipped ignored event for ${quote(`${issue.repo}#${issue.issueNumber}`)}: reason=${quote(preIgnore.reason)}.`,
    );
    return 0;
  }
  const replyGate: ReplyGatePolicy = repoConfig?.replyGate ?? reposConfig.defaults.replyGate;
  const orchestratorRoot = path.resolve(path.dirname(values["repos-config"]), "..");
  const defaultBranch = eventDefaultBranch || repoConfig?.defaultBranch || null;

  // Lightweight Layer 0.5 single-file fetch of default-branch `.github/intake-context.md` (no repo checkout).
  // Degrades cleanly to orchestrator fallback card if absent or unreachable.
  const fetchedRepoCard =
    !values["skip-jev"] && defaultBranch
      ? await fetchDefaultBranchRepoContext({
          repo: issue.repo,
          defaultBranch,
          githubToken: env.GITHUB_TOKEN || env.GH_TOKEN || null,
          apiBaseUrl: env.GITHUB_API_URL || undefined,
        })
      : null;

  const resolvedContext = resolveRepoContext({
    alias: repoConfig?.alias,
    orchestratorRoot,
    repoContextOverride: fetchedRepoCard,
  });
  const repoContext = resolvedContext.content;

  const googleAuth: GoogleAuthConfig = {
    accessToken: env.GOOGLE_ACCESS_TOKEN,
    projectId: env.GCP_PROJECT_ID,
    location: env.GCP_LOCATION || "global",
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL || GEMINI_HYDROGEN_MODEL,
    decisionModel: env.GEMINI_DECISION_MODEL || GEMINI_DECISION_MODEL,
  };

  const triageRes = await runDecisionCascade(issue, {
    skipModel: values["skip-jev"],
    googleAuth,
    thresholds,
    typesafeApiKey: env.TYPESAFE_API_KEY,
    repoContext,
  });

  const decision = evaluateTriage({
    issue,
    contributors,
    thresholds,
    replyGate,
    requireReviewBeforeHandoff: repoConfig?.enableReadonlyReview ?? true,
    jevResult: triageRes,
  });

  let suggestedComment = defaultSuggestedComment(decision);
  let clarifyModel: string | null = null;

  // Dynamic clarifying question generation via gemini-4-hydrogen (falls back cleanly to static template).
  if (
    !values["skip-jev"] &&
    decision.route === "clarify" &&
    decision.autoReply?.allowed &&
    hasGoogleAuth(googleAuth)
  ) {
    const generated = await generateClarifyingQuestions(
      issue,
      googleAuth,
      reposConfig.defaults.maxClarifyQuestions || 2,
      repoContext,
    );
    if (generated.ok && generated.markdown) {
      suggestedComment = generated.markdown;
      clarifyModel = generated.model;
    } else {
      console.log(`Clarify generation fallback to template: ${quote(generated.error ?? "unknown")}`);
    }
  }

  const runId = env.GITHUB_RUN_ID ? `gh-run-${env.GITHUB_RUN_ID}` : `local-${Date.now()}`;
  const artifactUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : null;

  const stamp: IntakeStampV1 = {
    v: 1,
    runId,
    issueCommentId: issue.commentId ?? null,
    authorTrust: decision.authorTrust,
    jevScores: decision.jevScores,
    label: decision.targetLabel,
    flags: decision.flags,
    reproStatus: decision.route === "harm_escalate" || decision.route === "reject" ? "blocked_harm" : "not_run",
    artifactUrl,
    droppedPaths: [],
  };

  const artifact: TriageArtifact = {
    version: 1,
    repo: issue.repo,
    issueNumber: issue.issueNumber,
    replyGate,
    triageBackend: triageRes.backend,
    clarifyModel,
    contextSource: resolvedContext.source,
    decision,
    stamp,
    suggestedComment,
  };

  if (values.out) {
    fs.mkdirSync(path.dirname(values.out), { recursive: true });
    fs.writeFileSync(values.out, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  }

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      formatGithubOutputs({
        route: decision.route,
        target_label: decision.targetLabel,
        needs_readonly_review: String(decision.needsReadonlyReview),
        needs_sandbox_run: String(decision.needsSandboxRun),
        jev_degraded: String(decision.jevDegraded),
        triage_backend: triageRes.backend,
      }),
    );
  }

  console.log(
    `Triage completed for ${quote(`${issue.repo}#${issue.issueNumber}`)}: backend=${quote(triageRes.backend)}, clarifyModel=${quote(clarifyModel)}, contextSource=${quote(resolvedContext.source)}, route=${quote(decision.route)}, label=${quote(decision.targetLabel)}, flags=${quote(decision.flags)}, degraded=${decision.jevDegraded}`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runTriageCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`Triage failed: ${quote(error instanceof Error ? error.message : String(error))}`);
      process.exitCode = 1;
    },
  );
}
