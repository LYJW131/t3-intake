#!/usr/bin/env node
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  BotPublisher,
  ShadowGithubTransport,
  loadRestrictedAppPrivateKey,
  mintMinimalInstallationToken,
  type GithubTransport,
} from "../src/bot-publisher.ts";
import { discoverHostToolchains } from "../src/bwrap-sandbox.ts";
import { IntakeController, loadV2Config, type L2EscalationDispatch } from "../src/daemon.ts";
import { quote } from "../src/harm.ts";
import { isBotActor } from "../src/jev-triage.ts";
import type { LabelCommandRunner, LabelSpec } from "../src/labels.ts";
import { DEFAULT_FAST_MODEL, DEFAULT_L1_MODEL, createMagpieLlmClient } from "../src/llm-client.ts";
import type { PublicCommentRecord } from "../src/op-key.ts";
import { IntakeStore } from "../src/store.ts";
import type { IntakeLabel } from "../src/types.ts";
import { verifyGithubWebhookSignature, type NormalizedWebhookEvent } from "../src/webhook.ts";

/**
 * Live GitHub REST API transport backed strictly by short-lived `lyjw131[bot]` Installation Tokens
 * scoped to `issues: write` ONLY (never `workflows: write`, never `contents: write`).
 */
export function createLiveGithubTransport(params: {
  appId: number;
  privateKeyPath: string;
  apiBaseUrl?: string;
}): GithubTransport {
  const apiBase = (params.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");

  async function authedFetch(repo: string, apiPath: string, init: RequestInit = {}): Promise<Response> {
    const pem = loadRestrictedAppPrivateKey(params.privateKeyPath);
    const minted = await mintMinimalInstallationToken({
      appId: params.appId,
      privateKeyPem: pem,
      repoFullName: repo,
      apiBaseUrl: apiBase,
    });
    if (!minted.ok) {
      throw new Error(minted.error);
    }
    return fetch(`${apiBase}${apiPath}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${minted.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "t3-intake-publisher",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  return {
    async getIssueLiveState(repo: string, issueNumber: number): Promise<{ labels: string[]; comments: PublicCommentRecord[] }> {
      const [labelsRes, commentsRes] = await Promise.all([
        authedFetch(repo, `/repos/${repo}/issues/${issueNumber}/labels?per_page=100`),
        authedFetch(repo, `/repos/${repo}/issues/${issueNumber}/comments?per_page=100`),
      ]);
      if (!labelsRes.ok) throw new Error(`Failed reading labels: HTTP ${labelsRes.status}`);
      if (!commentsRes.ok) throw new Error(`Failed reading comments: HTTP ${commentsRes.status}`);
      const labelsData = (await labelsRes.json()) as Array<{ name?: string }>;
      const commentsData = (await commentsRes.json()) as Array<{ id?: number; user?: { login?: string }; body?: string }>;
      return {
        labels: labelsData.map((l) => l.name ?? "").filter(Boolean),
        comments: commentsData
          .filter((c) => typeof c.id === "number" && c.user?.login)
          .map((c) => ({ id: c.id!, author: c.user!.login!, body: c.body ?? "" })),
      };
    },

    async postIssueComment(repo: string, issueNumber: number, body: string) {
      const res = await authedFetch(repo, `/repos/${repo}/issues/${issueNumber}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body }),
      });
      if (!res.ok) {
        return { ok: false as const, error: `POST comment failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}` };
      }
      const data = (await res.json()) as { id?: number };
      return { ok: true as const, commentId: String(data.id ?? "") };
    },

    createLabelRunner(): LabelCommandRunner {
      return {
        async ensureLabel(repo: string, spec: LabelSpec) {
          const createRes = await authedFetch(repo, `/repos/${repo}/labels`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: spec.name, color: spec.color, description: spec.description }),
          });
          if (createRes.status === 422) {
            await authedFetch(repo, `/repos/${repo}/labels/${encodeURIComponent(spec.name)}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ color: spec.color, description: spec.description }),
            });
          }
        },
        async addLabels(repo: string, issueNumber: number, labels: readonly IntakeLabel[]) {
          const res = await authedFetch(repo, `/repos/${repo}/issues/${issueNumber}/labels`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ labels }),
          });
          if (!res.ok) throw new Error(`addLabels failed: HTTP ${res.status}`);
        },
        async removeLabel(repo: string, issueNumber: number, label: IntakeLabel) {
          const res = await authedFetch(
            repo,
            `/repos/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
            { method: "DELETE" },
          );
          if (!res.ok && res.status !== 404) throw new Error(`removeLabel failed: HTTP ${res.status}`);
        },
      };
    },
  };
}

export interface DrainOptions {
  nowIso?: string;
  onEscalation?: (dispatch: L2EscalationDispatch) => Promise<void> | void;
}

const ACTIONABLE_ISSUE_ACTIONS = new Set(["opened", "edited"]);

/**
 * Drains ready coalesced inbox event groups from SQLite and executes them serially.
 * - Filters bot-authored and state-only webhooks (labeled/unlabeled/closed/reopened) so bot writes never trigger loops.
 * - Isolates per-group errors so one disabled/failing repository never stalls other queued deliveries.
 * - Preserves retryable release deliveries (e.g. unfetched local git tag) for retry on a subsequent tick.
 */
export async function drainReadyInboxOnce(
  store: IntakeStore,
  controller: IntakeController,
  nowOrOptions: string | DrainOptions = new Date().toISOString(),
): Promise<number> {
  const opts: DrainOptions = typeof nowOrOptions === "string" ? { nowIso: nowOrOptions } : nowOrOptions;
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const groups = store.listReadyInboxGroups(nowIso);
  let processedGroups = 0;

  for (const group of groups) {
    const parsedEvents = group.events.map((e) => JSON.parse(e.payloadJson) as NormalizedWebhookEvent);
    const deliveryIds = group.events.map((e) => e.deliveryId);
    let keepForRetry = false;

    try {
      const releaseEvents = parsedEvents.filter(
        (e): e is Extract<NormalizedWebhookEvent, { kind: "release" }> => e.kind === "release",
      );
      for (const rel of releaseEvents) {
        if (rel.action === "published") {
          const outcome = await controller.processReleasePublished({
            repoId: rel.repoId,
            repoFullName: rel.repoFullName,
            tagName: rel.tagName,
            releaseUrl: rel.releaseUrl,
            prerelease: rel.prerelease,
            draft: rel.draft,
            nowIso,
          });
          if (outcome.retryable) {
            keepForRetry = true;
          }
        }
      }

      const prEvents = parsedEvents.filter(
        (e): e is Extract<NormalizedWebhookEvent, { kind: "pull_request" }> => e.kind === "pull_request",
      );
      for (const pr of prEvents) {
        if (pr.action === "closed" && pr.merged && pr.mergeCommitSha) {
          await controller.processPullRequestMerged({
            repoId: pr.repoId,
            repoFullName: pr.repoFullName,
            prNumber: pr.prNumber,
            mergeCommitSha: pr.mergeCommitSha,
            closingIssueNumbers: pr.closingIssueNumbers,
            nowIso,
          });
        }
      }

      const issueEvents = parsedEvents.filter(
        (e): e is Extract<NormalizedWebhookEvent, { kind: "issue" | "issue_comment" }> =>
          e.kind === "issue" || e.kind === "issue_comment",
      );
      if (issueEvents.length > 0) {
        const latest = issueEvents.at(-1)!;

        // Sync state-only issue updates (closed/reopened/paused) without waking L1
        const existingSession = store.getSession(latest.repoId, latest.issueId);
        if (existingSession && existingSession.githubState !== latest.githubState) {
          store.updateSession(existingSession.repoId, existingSession.issueId, {
            githubState: latest.githubState,
            updatedAt: nowIso,
          });
        }

        const hasActionableIssueEvent = issueEvents.some(
          (e) =>
            e.kind === "issue" &&
            ACTIONABLE_ISSUE_ACTIONS.has(e.action) &&
            !isBotActor(e.senderLogin ?? e.author),
        );
        const commentEvents = issueEvents.filter(
          (e): e is Extract<NormalizedWebhookEvent, { kind: "issue_comment" }> => e.kind === "issue_comment",
        );
        const hasActionableHumanComment = commentEvents.some(
          (c) => c.action !== "deleted" && !isBotActor(c.commentAuthor),
        );

        // Persist bot/deleted comments for history without triggering a new turn
        if (!hasActionableIssueEvent && !hasActionableHumanComment) {
          for (const c of commentEvents) {
            if (c.action === "deleted") {
              store.markCommentDeleted(c.repoId, c.commentId, c.timestamp);
            } else if (existingSession) {
              store.upsertComment({
                repoId: c.repoId,
                issueId: c.issueId,
                commentId: c.commentId,
                author: c.commentAuthor,
                authorAssociation: c.commentAuthorAssociation,
                body: c.commentBody,
                isBot: isBotActor(c.commentAuthor),
                createdAt: c.timestamp,
                updatedAt: c.timestamp,
              });
            }
          }
        } else {
          const incomingComments = commentEvents.map((c) => ({
            commentId: c.commentId,
            author: c.commentAuthor,
            authorAssociation: c.commentAuthorAssociation,
            body: c.commentBody,
            createdAt: c.timestamp,
            updatedAt: c.timestamp,
            deleted: c.action === "deleted",
          }));

          const turnOutcome = await controller.processIssueTurn({
            repoId: latest.repoId,
            issueId: latest.issueId,
            repoFullName: latest.repoFullName,
            issueNumber: latest.issueNumber,
            title: latest.kind === "issue" ? latest.title : latest.issueTitle,
            body: latest.kind === "issue" ? latest.body : latest.issueBody,
            author: latest.kind === "issue" ? latest.author : latest.issueAuthor,
            githubState: latest.githubState,
            existingLabels: latest.labels,
            incomingComments,
            isFollowUpComment: hasActionableHumanComment && !hasActionableIssueEvent,
            nowIso,
          });

          if (turnOutcome.l2Escalation) {
            if (opts.onEscalation) {
              await opts.onEscalation(turnOutcome.l2Escalation);
            } else {
              const routeSummary = turnOutcome.l2Escalation.modelRoute
                ? ` complexity=${quote(turnOutcome.l2Escalation.modelRoute.complexity)} model=${quote(turnOutcome.l2Escalation.modelRoute.t3Target.model)} thought_level=${quote(turnOutcome.l2Escalation.modelRoute.t3Target.options.thought_level)}`
                : "";
              console.log(
                `[L2-ESCALATION] ${quote(`${turnOutcome.repo}#${turnOutcome.issueNumber}`)} routeMode=${quote(turnOutcome.l2Escalation.routeMode)} coordinator=${quote(turnOutcome.l2Escalation.targetCoordinatorThreadId)} deferred=${turnOutcome.l2Escalation.deferredByConcurrencyCap}${routeSummary}`,
              );
            }
          }
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith("Repository not enabled in v2 config:")) {
        // Safely discard deliveries for repositories disabled after enqueue so shared queue never stalls
        console.warn(`Skipping disabled repository delivery: ${quote(msg)}`);
      } else {
        console.error(`Inbox group failed for ${quote(`${group.repoFullName}#${group.issueNumber ?? "event"}`)}: ${quote(msg)}`);
        keepForRetry = true;
      }
    }

    if (!keepForRetry) {
      store.markInboxEventsProcessed(deliveryIds, nowIso);
      processedGroups += 1;
    }
  }

  return processedGroups;
}

export async function runDaemonCli(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowNegative: true,
    options: {
      port: { type: "string", default: process.env.INTAKE_PORT ?? "8787" },
      host: { type: "string", default: "127.0.0.1" },
      "repos-config": { type: "string", default: "config/repos.json" },
      contributors: { type: "string", default: "config/contributors.json" },
      "local-config": { type: "string", default: "config/repos.local.json" },
      db: { type: "string", default: "" },
      shadow: { type: "boolean", default: true },
      "fast-model": { type: "string", default: DEFAULT_FAST_MODEL },
      "l1-model": { type: "string", default: DEFAULT_L1_MODEL },
    },
  });

  const { reposConfig, contributors, localOverride } = loadV2Config(
    values["repos-config"],
    values.contributors,
    { localOverridePath: values["local-config"] },
  );

  // Separate default shadow DB so shadow testing never consumes live deliveries or reply budgets
  const defaultDbName = values.shadow ? "intake-shadow.db" : "intake.db";
  const defaultDbPath = path.join(os.homedir(), ".local/share/t3-intake", defaultDbName);
  const dbPath = values.db || (values.shadow ? defaultDbPath : localOverride.dbPath || defaultDbPath);
  const store = new IntakeStore(dbPath);
  const llm = createMagpieLlmClient({ baseUrl: localOverride.magpieBaseUrl });
  const webhookSecret = process.env.INTAKE_WEBHOOK_SECRET || localOverride.webhookSecret || "";

  let transport: GithubTransport;
  if (values.shadow) {
    transport = new ShadowGithubTransport();
  } else {
    const keyPath = process.env.BOT_APP_PRIVATE_KEY_PATH || localOverride.botPrivateKeyPath;
    if (!keyPath) {
      throw new Error("Live mode requires BOT_APP_PRIVATE_KEY_PATH or localOverride.botPrivateKeyPath (0600 PEM).");
    }
    transport = createLiveGithubTransport({ appId: reposConfig.bot.appId, privateKeyPath: keyPath });
  }

  const publisher = new BotPublisher({
    store,
    transport,
    shadowMode: values.shadow,
    vetoLlmClient: llm,
    vetoModel: values["fast-model"],
  });

  const controller = new IntakeController({
    store,
    reposConfig,
    contributors,
    publisher,
    mirrorsByAlias: localOverride.mirrors,
    toolchains: discoverHostToolchains(),
    fastLlmClient: llm,
    l1LlmClient: llm,
    fastModel: values["fast-model"],
    l1Model: values["l1-model"],
  });

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: values.shadow ? "shadow" : "live", version: 2 }));
      return;
    }

    if (req.method === "POST" && req.url === "/webhook") {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 2 * 1024 * 1024) chunks.push(chunk);
      });
      req.on("end", () => {
        if (total > 2 * 1024 * 1024) {
          res.writeHead(413).end("payload too large");
          return;
        }
        const raw = Buffer.concat(chunks);
        const sig = req.headers["x-hub-signature-256"] as string | undefined;
        const eventName = String(req.headers["x-github-event"] ?? "");
        const deliveryId = String(req.headers["x-github-delivery"] ?? "");

        if (!webhookSecret || !verifyGithubWebhookSignature(raw, sig, webhookSecret)) {
          res.writeHead(401).end("invalid signature");
          return;
        }
        if (!deliveryId || !eventName) {
          res.writeHead(400).end("missing github webhook headers");
          return;
        }
        try {
          const payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          const ingested = controller.ingestWebhook(eventName, deliveryId, payload);
          res.writeHead(202, { "content-type": "application/json" });
          res.end(JSON.stringify({ accepted: ingested.accepted, inserted: ingested.inserted, coalesceUntil: ingested.coalesceUntil }));
        } catch (error) {
          res.writeHead(400).end(`invalid json: ${quote(error instanceof Error ? error.message : String(error))}`);
        }
      });
      return;
    }

    res.writeHead(404).end("not found");
  });

  // Serialize drain ticks so long-running L1 turns never overlap with the next 5s tick
  let drainInFlight: Promise<void> | null = null;
  const triggerSerializedDrain = () => {
    if (drainInFlight) return;
    drainInFlight = drainReadyInboxOnce(store, controller)
      .then(() => {})
      .catch((err) => {
        console.error(`Drain loop error: ${quote(err instanceof Error ? err.message : String(err))}`);
      })
      .finally(() => {
        drainInFlight = null;
      });
  };

  const drainTimer = setInterval(triggerSerializedDrain, 5_000);
  drainTimer.unref();

  const port = Number(values.port) || 8787;
  server.listen(port, values.host, () => {
    console.log(
      `t3-intake v2 daemon listening on http://${values.host}:${port} (mode=${values.shadow ? "shadow" : "live"}, db=${quote(dbPath)})`,
    );
  });

  await new Promise<void>((resolve) => {
    process.on("SIGINT", () => {
      clearInterval(drainTimer);
      server.close(() => {
        Promise.resolve(drainInFlight).finally(() => {
          store.close();
          resolve();
        });
      });
    });
  });

  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runDaemonCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`Daemon failed: ${quote(error instanceof Error ? error.message : String(error))}`);
      process.exitCode = 1;
    },
  );
}
