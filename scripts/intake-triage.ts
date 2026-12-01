#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { quote } from "../src/harm.ts";
import {
  DEFAULT_JEV_THRESHOLDS,
  callJevTriage,
  evaluateTriage,
  type TriageDecision,
} from "../src/jev-triage.ts";
import {
  BOT_LOGIN,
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

function parseIssueFromGithubEvent(eventPath: string): IssueInput | null {
  const payload = JSON.parse(fs.readFileSync(eventPath, "utf8")) as {
    repository?: { full_name?: string };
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

  const issue = parseIssueFromGithubEvent(values.event);
  if (!issue) {
    console.error("Event payload does not contain a valid GitHub issue.");
    return 2;
  }

  const botLogin = BOT_LOGIN;
  if ((issue.commentAuthor ?? issue.author).toLowerCase() === botLogin.toLowerCase()) {
    console.log(`Skipped self-triggered event from ${quote(botLogin)}.`);
    return 0;
  }

  const reposConfig = JSON.parse(fs.readFileSync(values["repos-config"], "utf8")) as ReposConfigFile;
  const contributors = JSON.parse(fs.readFileSync(values.contributors, "utf8")) as ContributorRegistry;
  const thresholds: JevThresholdsConfig = fs.existsSync(values.thresholds)
    ? (JSON.parse(fs.readFileSync(values.thresholds, "utf8")) as JevThresholdsConfig)
    : DEFAULT_JEV_THRESHOLDS;

  const repoConfig = reposConfig.repos[issue.repo];
  const replyGate: ReplyGatePolicy = repoConfig?.replyGate ?? reposConfig.defaults.replyGate;

  const jevResult = values["skip-jev"]
    ? {
        ok: false,
        scores: { harm: null, missingInfo: null, forkPatch: null, deepT3: null },
        error: "Jev skipped via --skip-jev; degraded to read-only review.",
      }
    : await callJevTriage(issue, { config: thresholds, apiKey: env.TYPESAFE_API_KEY });

  const decision = evaluateTriage({
    issue,
    contributors,
    thresholds,
    replyGate,
    jevResult,
  });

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
    decision,
    stamp,
    suggestedComment: defaultSuggestedComment(decision),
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
      }),
    );
  }

  console.log(
    `Triage completed for ${quote(`${issue.repo}#${issue.issueNumber}`)}: route=${quote(decision.route)}, label=${quote(decision.targetLabel)}, flags=${quote(decision.flags)}, jevDegraded=${decision.jevDegraded}`,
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
