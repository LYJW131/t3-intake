import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BotPublisher,
  ShadowGithubTransport,
  createGithubAppJwt,
  loadRestrictedAppPrivateKey,
  mintMinimalInstallationToken,
} from "../src/bot-publisher.ts";
import type { FetchLike } from "../src/jev-triage.ts";
import { renderPublicCommentWithOpKey } from "../src/op-key.ts";
import { IntakeStore } from "../src/store.ts";
import { BOT_APP_ID, BOT_LOGIN } from "../src/types.ts";

test("loadRestrictedAppPrivateKey enforces 0600 permissions and mintMinimalInstallationToken requests issues:write ONLY", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-intake-key-"));
  const keyPath = path.join(dir, "bot.pem");
  try {
    fs.writeFileSync(keyPath, pem, { mode: 0o644 });
    fs.chmodSync(keyPath, 0o644);
    assert.throws(() => loadRestrictedAppPrivateKey(keyPath), /0600/);

    fs.chmodSync(keyPath, 0o600);
    const loaded = loadRestrictedAppPrivateKey(keyPath);
    assert.ok(loaded.includes("PRIVATE KEY"));

    const jwt = createGithubAppJwt(BOT_APP_ID, loaded, 1_700_000_000);
    assert.equal(jwt.split(".").length, 3);

    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/installation")) {
        return { ok: true, status: 200, json: async () => ({ id: 999 }), text: async () => "" };
      }
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return {
        ok: true,
        status: 201,
        json: async () => ({ token: "ghs_ephemeral_token_value", expires_at: "2026-12-02T07:00:00Z" }),
        text: async () => "",
      };
    };

    const res = await mintMinimalInstallationToken({
      privateKeyPem: loaded,
      repoFullName: "AMDL-Web/apple-music-downloader",
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(capturedBodies[0]?.permissions, { issues: "write" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BotPublisher crash recovery reconciles existing <!-- intake-op:<op_id> --> without double-posting", async () => {
  const store = new IntakeStore(":memory:");
  const transport = new ShadowGithubTransport();
  const opId = "op-fedcba9876543210fedcba98";

  try {
    // Simulate a prior crash: GitHub ALREADY received the bot comment with opId,
    // but SQLite outbox never recorded confirmation!
    transport.seedIssue("AMDL-Web/apple-music-downloader", 136, ["intake: investigating"], [
      {
        id: 777001,
        author: BOT_LOGIN,
        body: renderPublicCommentWithOpKey("Already posted before crash.", opId),
      },
    ]);

    const publisher = new BotPublisher({
      store,
      transport,
      shadowMode: true,
      skipVetoModel: true,
    });

    const outcome = await publisher.publishComment({
      repoId: 1001,
      issueId: 136001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 136,
      issueTitle: "Track numbering",
      latestUserText: "How to reset per disc?",
      opId,
      replyMarkdown: "Already posted before crash.",
      isMilestoneNotice: false,
      publicReplyCount: 0,
      publicReplyBudget: 4,
      citedRefs: ["internal/media/paths.go"],
      verifiedRefs: ["internal/media/paths.go"],
      baseline: null,
      tightenedAudit: false,
      nowIso: "2026-12-02T03:00:00.000Z",
    });

    assert.equal(outcome.ok, true);
    assert.equal(outcome.reconciledExisting, true);
    assert.equal(outcome.githubCommentId, "777001");
    // Must still have ONLY 1 comment on GitHub (no duplicate post!)
    const live = await transport.getIssueLiveState("AMDL-Web/apple-music-downloader", 136);
    assert.equal(live.comments.length, 1);
    assert.equal(store.getOutboxAction(opId)?.status, "confirmed");
  } finally {
    store.close();
  }
});
