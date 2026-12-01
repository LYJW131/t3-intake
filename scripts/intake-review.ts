#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  GEMINI_HYDROGEN_MODEL,
  runReadonlyReviewWithHydrogen,
  type GoogleAuthConfig,
} from "../src/gemini.ts";
import { quote } from "../src/harm.ts";
import { canAutoReply } from "../src/jev-triage.ts";
import type { IssueInput } from "../src/types.ts";
import type { TriageArtifact } from "./intake-triage.ts";

function listRepoFiles(cwd: string): string[] {
  const git = spawnSync("git", ["ls-files"], { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (git.status !== 0) return [];
  return git.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".t3-intake/"))
    .slice(0, 200);
}

function parseIssueFromEvent(eventPath: string): IssueInput | null {
  const payload = JSON.parse(fs.readFileSync(eventPath, "utf8")) as {
    repository?: { full_name?: string };
    issue?: { number?: number; title?: string; body?: string | null; user?: { login?: string } };
    comment?: { id?: number; body?: string | null; user?: { login?: string } };
  };
  if (!payload.repository?.full_name || !payload.issue?.number || !payload.issue.user?.login) return null;
  return {
    repo: payload.repository.full_name,
    issueNumber: payload.issue.number,
    title: payload.issue.title ?? "",
    body: payload.issue.body ?? "",
    author: payload.issue.user.login,
    commentId: payload.comment?.id ?? null,
    commentBody: payload.comment?.body ?? null,
    commentAuthor: payload.comment?.user?.login ?? null,
  };
}

export async function runReadonlyReviewCli(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      event: { type: "string", default: env.GITHUB_EVENT_PATH ?? "" },
      in: { type: "string", default: "" },
      out: { type: "string", default: "" },
      cwd: { type: "string", default: process.cwd() },
    },
  });

  if (!values.in || !fs.existsSync(values.in) || !values.event || !fs.existsSync(values.event)) {
    console.error("Missing --in triage artifact or --event payload.");
    return 2;
  }

  const artifact = JSON.parse(fs.readFileSync(values.in, "utf8")) as TriageArtifact;
  const issue = parseIssueFromEvent(values.event);
  if (!issue) {
    console.error("Invalid GitHub event payload.");
    return 2;
  }

  const auth: GoogleAuthConfig = {
    accessToken: env.GOOGLE_ACCESS_TOKEN,
    projectId: env.GCP_PROJECT_ID,
    location: env.GCP_LOCATION || "global",
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL || GEMINI_HYDROGEN_MODEL,
  };

  const files = listRepoFiles(values.cwd);
  const verdict = await runReadonlyReviewWithHydrogen(issue, files, auth);

  if (verdict.ok) {
    if (verdict.route === "clarify") {
      artifact.decision.route = "clarify";
      artifact.decision.targetLabel = "intake: waiting-user";
      artifact.stamp.label = "intake: waiting-user";
      artifact.decision.autoReply = canAutoReply("clarify", artifact.replyGate, {
        questionCount: verdict.clarifyQuestions.length || 2,
      });
      if (verdict.clarifyQuestions.length > 0 && artifact.decision.autoReply.allowed) {
        artifact.suggestedComment = [
          `收到反馈！为了准确复现定位，请帮忙补充以下 ${verdict.clarifyQuestions.length} 项信息（请脱敏 Token / 凭据）：`,
          ...verdict.clarifyQuestions.map((q, i) => `${i + 1}. ${q}`),
        ].join("\n");
      }
    } else if (verdict.route === "handoff") {
      artifact.decision.route = "handoff";
      artifact.decision.targetLabel = "intake: handoff";
      artifact.stamp.label = "intake: handoff";
      artifact.decision.autoReply = canAutoReply("ack", artifact.replyGate);
      if (artifact.decision.autoReply.allowed) {
        artifact.suggestedComment = "收到，已通过前哨只读预审并进入深度排查队列，有进展会同步更新。";
      }
    } else if (verdict.route === "faq_draft") {
      artifact.decision.route = "faq_draft";
      artifact.decision.targetLabel = "intake: needs-human";
      artifact.stamp.label = "intake: needs-human";
      artifact.decision.autoReply = canAutoReply("faq_answer", artifact.replyGate);
      artifact.suggestedComment = null;
    } else {
      artifact.decision.route = "harm_escalate";
      artifact.decision.targetLabel = "intake: needs-human";
      artifact.stamp.label = "intake: needs-human";
      artifact.decision.autoReply = null;
      artifact.suggestedComment = null;
    }
    artifact.decision.reasons.push(`Layer 1 read-only review (${verdict.model}): ${verdict.reason}`);
  } else {
    artifact.decision.reasons.push(`Layer 1 read-only review degraded: ${verdict.error ?? "unknown"}`);
  }

  const outPath = values.out || values.in;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  console.log(
    `Read-only review completed for ${quote(`${issue.repo}#${issue.issueNumber}`)}: ok=${verdict.ok}, route=${quote(artifact.decision.route)}, label=${quote(artifact.stamp.label)}`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runReadonlyReviewCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`Read-only review failed: ${quote(error instanceof Error ? error.message : String(error))}`);
      process.exitCode = 1;
    },
  );
}
