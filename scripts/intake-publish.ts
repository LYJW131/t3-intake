#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { quote } from "../src/harm.ts";
import { canAutoReply } from "../src/jev-triage.ts";
import {
  applyLabelSyncPlan,
  planLabelSync,
  type LabelCommandRunner,
  type LabelSpec,
} from "../src/labels.ts";
import { renderBotCommentWithStamp, validateIntakeStamp } from "../src/stamp.ts";
import type { IntakeLabel } from "../src/types.ts";
import type { TriageArtifact } from "./intake-triage.ts";

function runGh(args: string[], token: string): string {
  const result = spawnSync("gh", args, {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: token },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${quote(result.stderr.trim().slice(0, 300))}`);
  }
  return result.stdout;
}

function createGhLabelRunner(token: string): LabelCommandRunner {
  return {
    async ensureLabel(repo: string, spec: LabelSpec) {
      runGh(
        [
          "label",
          "create",
          spec.name,
          "--repo",
          repo,
          "--color",
          spec.color,
          "--description",
          spec.description,
          "--force",
        ],
        token,
      );
    },
    async addLabels(repo: string, issueNumber: number, labels: readonly IntakeLabel[]) {
      const args = ["api", "-X", "POST", `repos/${repo}/issues/${issueNumber}/labels`, "--silent"];
      for (const label of labels) args.push("-f", `labels[]=${label}`);
      runGh(args, token);
    },
    async removeLabel(repo: string, issueNumber: number, label: IntakeLabel) {
      runGh(
        [
          "api",
          "-X",
          "DELETE",
          `repos/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
          "--silent",
        ],
        token,
      );
    },
  };
}

function fetchCurrentLabels(repo: string, issueNumber: number, token: string): string[] {
  const out = runGh(["api", `repos/${repo}/issues/${issueNumber}/labels`, "--jq", ".[].name"], token);
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function postIssueComment(repo: string, issueNumber: number, body: string, token: string): void {
  runGh(
    [
      "api",
      "-X",
      "POST",
      `repos/${repo}/issues/${issueNumber}/comments`,
      "-f",
      `body=${body}`,
      "--silent",
    ],
    token,
  );
}

export async function runPublishCli(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      in: { type: "string", default: "" },
      "dry-run": { type: "boolean", default: false },
    },
  });

  if (!values.in || !fs.existsSync(values.in)) {
    console.error(`Missing triage artifact JSON: ${quote(values.in)}`);
    return 2;
  }

  const artifact = JSON.parse(fs.readFileSync(values.in, "utf8")) as TriageArtifact;
  if (artifact.version !== 1 || !artifact.repo || !Number.isInteger(artifact.issueNumber)) {
    console.error("Invalid triage artifact schema.");
    return 2;
  }
  const stampCheck = validateIntakeStamp(artifact.stamp);
  if (!stampCheck.ok) {
    console.error(`Invalid intake-stamp in artifact: ${quote(stampCheck.error)}`);
    return 2;
  }

  const token = env.GH_TOKEN || env.GITHUB_TOKEN || "";
  if (!values["dry-run"] && !token) {
    console.error("Missing GH_TOKEN / GITHUB_TOKEN for publish job.");
    return 1;
  }

  const currentLabels = values["dry-run"] ? [] : fetchCurrentLabels(artifact.repo, artifact.issueNumber, token);
  if (currentLabels.includes("intake: paused")) {
    console.log("Issue has manual 'intake: paused' emergency brake; skipping label/comment publish.");
    return 0;
  }

  const syncPlan = planLabelSync({
    currentLabels,
    targetProgress: stampCheck.stamp.label,
    addFlags: stampCheck.stamp.flags,
  });

  // Re-verify auto-reply gate inside trusted publish job (defense-in-depth).
  let publicBody = "";
  if (artifact.decision.autoReply && artifact.suggestedComment) {
    const gate = canAutoReply(artifact.decision.autoReply.kind, artifact.replyGate);
    if (gate.allowed) {
      publicBody = artifact.suggestedComment;
    }
  }
  const commentBody = renderBotCommentWithStamp(publicBody, stampCheck.stamp);

  if (values["dry-run"]) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          repo: artifact.repo,
          issueNumber: artifact.issueNumber,
          syncPlan,
          commentBody,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  await applyLabelSyncPlan(artifact.repo, artifact.issueNumber, syncPlan, createGhLabelRunner(token));
  postIssueComment(artifact.repo, artifact.issueNumber, commentBody, token);
  console.log(
    `Published intake result for ${quote(`${artifact.repo}#${artifact.issueNumber}`)}: label=${quote(stampCheck.stamp.label)}, added=${quote(syncPlan.toAdd)}, removed=${quote(syncPlan.toRemove)}`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runPublishCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`Publish failed: ${quote(error instanceof Error ? error.message : String(error))}`);
      process.exitCode = 1;
    },
  );
}
