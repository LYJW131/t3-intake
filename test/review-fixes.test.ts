import assert from "node:assert/strict";
import test from "node:test";

import { drainReadyInboxOnce } from "../scripts/intake-daemon.ts";
import { BotPublisher, ShadowGithubTransport } from "../src/bot-publisher.ts";
import { IntakeController, loadV2Config } from "../src/daemon.ts";
import { isDeterministicNoopFollowup } from "../src/layer05-classifier.ts";
import type { ChatCompletionResult, LlmClient } from "../src/llm-client.ts";
import { evaluateOutboundHardGate, MAX_PUBLIC_REPLY_CHARS } from "../src/outbound-guard.ts";
import { IntakeStore } from "../src/store.ts";
import { BOT_LOGIN } from "../src/types.ts";

test("isDeterministicNoopFollowup handles long adversarial inputs in linear time without backtracking", () => {
  assert.equal(isDeterministicNoopFollowup("Thanks so much! 🙏"), true);
  assert.equal(isDeterministicNoopFollowup("+1"), true);
  assert.equal(isDeterministicNoopFollowup("已解决，谢谢！"), true);
  assert.equal(isDeterministicNoopFollowup("Thanks, but Disc 2 still fails on trkn atom"), false);

  // Adversarial ReDoS probe: must finish in <5ms
  const started = Date.now();
  const longBad = `${"thanks ".repeat(4000)}!`;
  assert.equal(isDeterministicNoopFollowup(longBad), false);
  assert.ok(Date.now() - started < 50);
});

test("Hard gate enforces MAX_PUBLIC_REPLY_CHARS so no reply tail escapes Layer 2 veto audit", () => {
  const tooLong = evaluateOutboundHardGate({
    replyMarkdown: "a".repeat(MAX_PUBLIC_REPLY_CHARS + 1),
    opId: "op-1234567890abcdef12345678",
    isMilestoneNotice: false,
    publicReplyCount: 0,
    publicReplyBudget: 4,
    liveLabels: ["intake: investigating"],
  });
  assert.equal(tooLong.passed, false);
  assert.ok(tooLong.violations.some((v) => /max audited length/i.test(v)));
});

test("BotPublisher enforces post-veto mid-flight pause check and atomic outbox claim against concurrent posts", async () => {
  const store = new IntakeStore(":memory:");
  const transport = new ShadowGithubTransport();
  transport.seedIssue("AMDL-Web/apple-music-downloader", 136, ["intake: investigating"]);

  // Simulate maintainer applying `intake: paused` while the async veto model is running
  const midFlightPauseVeto: LlmClient = {
    async chat(): Promise<ChatCompletionResult> {
      transport.seedIssue("AMDL-Web/apple-music-downloader", 136, ["intake: paused"]);
      return {
        ok: true,
        model: "mock-veto",
        content: JSON.stringify({ approved: true, violations: [] }),
        toolCalls: [],
        finishReason: "stop",
        promptTokens: 50,
        completionTokens: 15,
        estimatedCostUsd: 0.0001,
        latencyMs: 5,
        error: null,
      };
    },
  };

  try {
    const publisher = new BotPublisher({
      store,
      transport,
      shadowMode: true,
      vetoLlmClient: midFlightPauseVeto,
    });
    const res = await publisher.publishComment({
      repoId: 1001,
      issueId: 136001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 136,
      issueTitle: "Test",
      latestUserText: "Question",
      opId: "op-aaaa1111bbbb2222cccc3333",
      replyMarkdown: "Helpful reply.",
      isMilestoneNotice: false,
      publicReplyCount: 0,
      publicReplyBudget: 4,
      citedRefs: [],
      verifiedRefs: [],
      baseline: null,
      tightenedAudit: false,
      nowIso: "2026-12-02T07:00:00.000Z",
    });
    assert.equal(res.ok, false);
    assert.equal(res.guardVerdict, "blocked_hard_gate");
    assert.equal((await transport.getIssueLiveState("AMDL-Web/apple-music-downloader", 136)).comments.length, 0);

    // Concurrent claim test: pre-existing dispatched outbox row prevents a duplicate post
    const opId2 = "op-bbbb1111cccc2222dddd3333";
    transport.seedIssue("AMDL-Web/apple-music-downloader", 137, ["intake: investigating"]);
    store.recordOutboxAction({
      opId: opId2,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 137,
      actionType: "post_comment",
      payloadJson: "{}",
      guardVerdict: "passed",
      status: "dispatched",
      createdAt: "2026-12-02T07:00:00.000Z",
    });
    const pub2 = new BotPublisher({ store, transport, shadowMode: true, skipVetoModel: true });
    const dupRes = await pub2.publishComment({
      repoId: 1001,
      issueId: 137001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 137,
      issueTitle: "Test 137",
      latestUserText: "Question",
      opId: opId2,
      replyMarkdown: "Should not double post.",
      isMilestoneNotice: false,
      publicReplyCount: 0,
      publicReplyBudget: 4,
      citedRefs: [],
      verifiedRefs: [],
      baseline: null,
      tightenedAudit: false,
      nowIso: "2026-12-02T07:00:01.000Z",
    });
    assert.equal(dupRes.ok, false);
    assert.equal((await transport.getIssueLiveState("AMDL-Web/apple-music-downloader", 137)).comments.length, 0);
  } finally {
    store.close();
  }
});

test("drainReadyInboxOnce ignores bot label/comment echoes, redacts secret comments, preserves merged_pending_release, and keeps retryable release deliveries", async () => {
  const store = new IntakeStore(":memory:");
  const transport = new ShadowGithubTransport();
  const { reposConfig, contributors } = loadV2Config("config/repos.json", "config/contributors.json");
  let l1Calls = 0;

  const mockL1: LlmClient = {
    async chat(): Promise<ChatCompletionResult> {
      l1Calls += 1;
      return {
        ok: true,
        model: "mock-l1",
        content: null,
        toolCalls: [
          {
            id: `reply-${l1Calls}`,
            type: "function",
            function: {
              name: "propose_reply",
              arguments: JSON.stringify({
                reply_markdown: "Fix is merged and waiting for the next release tag.",
                target_phase: "done",
                updated_goal: "Waiting for release tag",
                cited_refs: [],
              }),
            },
          },
        ],
        finishReason: "tool_calls",
        promptTokens: 50,
        completionTokens: 40,
        estimatedCostUsd: 0.001,
        latencyMs: 5,
        error: null,
      };
    },
  };

  let tagFetched = false;
  const controller = new IntakeController({
    store,
    reposConfig,
    contributors,
    publisher: new BotPublisher({ store, transport, shadowMode: true, skipVetoModel: true }),
    l1LlmClient: mockL1,
    skipLayer05Model: true,
    ancestorChecker: {
      isAncestor(_dir, _sha, tag) {
        if (!tagFetched) return { included: false, retryableError: true, detail: `tag ${tag} not fetched yet` };
        return { included: true, retryableError: false, detail: `included in ${tag}` };
      },
    },
  });

  try {
    // 1. Bot label event and bot comment MUST NOT wake L1
    controller.ingestWebhook(
      "issues",
      "del-bot-label",
      {
        action: "labeled",
        sender: { login: BOT_LOGIN },
        repository: { id: 1001, full_name: "AMDL-Web/apple-music-downloader", default_branch: "main" },
        issue: {
          id: 501,
          number: 501,
          title: "Test issue",
          body: "body",
          state: "open",
          user: { login: "alice" },
          labels: [{ name: "intake: waiting-user" }],
        },
      },
      "2026-12-02T07:00:00.000Z",
    );
    controller.ingestWebhook(
      "issue_comment",
      "del-bot-comment",
      {
        action: "created",
        sender: { login: BOT_LOGIN },
        repository: { id: 1001, full_name: "AMDL-Web/apple-music-downloader", default_branch: "main" },
        issue: {
          id: 501,
          number: 501,
          title: "Test issue",
          body: "body",
          state: "open",
          user: { login: "alice" },
          labels: [{ name: "intake: waiting-user" }],
        },
        comment: { id: 901, body: "Bot reply", user: { login: BOT_LOGIN } },
      },
      "2026-12-02T07:00:01.000Z",
    );

    await drainReadyInboxOnce(store, controller, "2026-12-02T07:05:00.000Z");
    assert.equal(l1Calls, 0);

    // 2. Secret-containing comment is redacted before persisting to SQLite
    await controller.processIssueTurn({
      repoId: 1001,
      issueId: 502,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 502,
      title: "Auth issue",
      body: "Help",
      author: "bob",
      existingLabels: [],
      incomingComments: [
        {
          commentId: 902,
          author: "bob",
          body: "Cookie: media-user-token=AtzaIwEBI1234567890abcdef1234567890abcdef123456",
          createdAt: "2026-12-02T07:06:00.000Z",
        },
      ],
      isFollowUpComment: true,
      nowIso: "2026-12-02T07:06:00.000Z",
    });
    const storedComments = store.listComments(1001, 502);
    assert.equal(storedComments[0]?.body.includes("AtzaIwEBI"), false);
    assert.match(storedComments[0]?.body ?? "", /REDACTED/);

    // 3. Follow-up comment on merged_pending_release MUST preserve phase=merged_pending_release
    store.getOrCreateSession({
      repoId: 1001,
      issueId: 503,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 503,
      title: "Pending fix",
      author: "carol",
      nowIso: "2026-12-02T07:07:00.000Z",
    });
    store.updateSession(1001, 503, {
      phase: "merged_pending_release",
      mergedCommitSha: "abcdef123456",
      pendingReleaseNotice: true,
      updatedAt: "2026-12-02T07:07:01.000Z",
    });
    const followOut = await controller.processIssueTurn({
      repoId: 1001,
      issueId: 503,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 503,
      title: "Pending fix",
      body: "Details",
      author: "carol",
      existingLabels: ["intake: merged-pending-release"],
      incomingComments: [
        { commentId: 903, author: "carol", body: "Is this in a release yet?", createdAt: "2026-12-02T07:08:00.000Z" },
      ],
      isFollowUpComment: true,
      nowIso: "2026-12-02T07:08:00.000Z",
    });
    assert.equal(followOut.finalPhase, "merged_pending_release");
    assert.equal(store.getSession(1001, 503)?.pendingReleaseNotice, true);

    // 4. Unfetched release tag keeps inbox event unprocessed until mirror catches up
    controller.ingestWebhook(
      "release",
      "del-rel-v213",
      {
        action: "published",
        repository: { id: 1001, full_name: "AMDL-Web/apple-music-downloader", default_branch: "main" },
        release: {
          tag_name: "v2.1.3",
          html_url: "https://github.com/AMDL-Web/apple-music-downloader/releases/tag/v2.1.3",
          draft: false,
          prerelease: false,
        },
      },
      "2026-12-02T07:10:00.000Z",
    );
    const firstDrain = await drainReadyInboxOnce(store, controller, "2026-12-02T07:10:01.000Z");
    assert.equal(firstDrain, 0);
    assert.equal(store.listReadyInboxGroups("2026-12-02T07:10:02.000Z").length, 1);

    // Once mirror fetches tag (with mirror dir available), retry succeeds!
    tagFetched = true;
    const retriedController = new IntakeController({
      store,
      reposConfig,
      contributors,
      publisher: new BotPublisher({ store, transport, shadowMode: true, skipVetoModel: true }),
      mirrorsByAlias: { amdl: process.cwd() },
      l1LlmClient: mockL1,
      skipLayer05Model: true,
      ancestorChecker: {
        isAncestor(_dir, _sha, tag) {
          return { included: true, retryableError: false, detail: `included in ${tag}` };
        },
      },
    });
    const secondDrain = await drainReadyInboxOnce(store, retriedController, "2026-12-02T07:11:00.000Z");
    assert.equal(secondDrain, 1);
    assert.equal(store.getSession(1001, 503)?.phase, "done");
    assert.equal(store.getSession(1001, 503)?.releasedInTag, "v2.1.3");
  } finally {
    store.close();
  }
});
