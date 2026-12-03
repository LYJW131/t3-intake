import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { drainReadyInboxOnce } from "../scripts/intake-daemon.ts";
import { BotPublisher, ShadowGithubTransport } from "../src/bot-publisher.ts";
import { IntakeController, loadV2Config } from "../src/daemon.ts";
import type { ChatCompletionRequest, ChatCompletionResult, LlmClient } from "../src/llm-client.ts";
import { IntakeStore } from "../src/store.ts";
import { extractClosingIssueNumbers, verifyGithubWebhookSignature } from "../src/webhook.ts";

function initTempGitRepo(): { dir: string; mergeSha: string; oldTag: string; newTag: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-intake-git-"));
  const git = (args: string[]) => {
    const r = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Tester",
        GIT_AUTHOR_EMAIL: "tester@example.com",
        GIT_COMMITTER_NAME: "Tester",
        GIT_COMMITTER_EMAIL: "tester@example.com",
      },
    });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };

  git(["init", "-b", "main"]);
  fs.mkdirSync(path.join(dir, "internal/media"), { recursive: true });
  fs.writeFileSync(path.join(dir, "internal/media/paths.go"), "package media\n// {TrackNumber} is per-disc\n");
  fs.writeFileSync(path.join(dir, "internal/media/mp4.go"), "package media\n// TrackNumber: int16(song.TrackNumber)\n");
  git(["add", "."]);
  git(["commit", "-m", "chore: initial v2.1.1 baseline"]);
  git(["tag", "v2.1.1"]);

  // Simulate PR merge commit fixing issue #136
  fs.appendFileSync(path.join(dir, "internal/media/mp4.go"), "// reset_track_number_per_disc support\n");
  git(["add", "."]);
  git(["commit", "-m", "feat(media): add per-disc trkn reset option (#139)"]);
  const mergeSha = git(["rev-parse", "HEAD"]);
  git(["tag", "v2.1.2"]);

  return { dir, mergeSha, oldTag: "v2.1.1", newTag: "v2.1.2" };
}

test("webhook HMAC-SHA256 verification and closing keyword extraction", () => {
  const body = JSON.stringify({ action: "opened" });
  const secret = "test-webhook-secret";
  const goodSig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  assert.equal(verifyGithubWebhookSignature(body, goodSig, secret), true);
  assert.equal(verifyGithubWebhookSignature(body, "sha256=deadbeef", secret), false);
  assert.equal(verifyGithubWebhookSignature(body, goodSig, "wrong-secret"), false);

  assert.deepEqual(extractClosingIssueNumbers("Fixes #136 and closes: #138; also Resolves #136"), [136, 138]);
});

test("end-to-end v2 lifecycle: multi-turn #136 correction -> L2 escalation -> Fixes #136 merged_pending_release -> git merge-base Release callback (exempt from 4-reply budget)", async () => {
  const gitRepo = initTempGitRepo();
  const store = new IntakeStore(":memory:");
  const transport = new ShadowGithubTransport();

  try {
    const { reposConfig, contributors } = loadV2Config("config/repos.json", "config/contributors.json");
    // Bind coordinator thread for lyjwpage test as well
    reposConfig.repos["LYJW131/lyjwpage"]!.coordinatorThreadId = "coordinator-lyjwpage-test";

    let turnCounter = 0;
    const mockL1: LlmClient = {
      async chat(req: ChatCompletionRequest): Promise<ChatCompletionResult> {
        // Inspect the system/user prompt to script deterministic 2-turn behavior
        const userMsg = req.messages.find((m) => m.role === "user")?.content ?? "";
        const alreadyRead = req.messages.some((m) => m.role === "tool");

        if (!alreadyRead) {
          turnCounter += 1;
          const fileToRead = turnCounter === 1 ? "internal/media/paths.go" : "internal/media/mp4.go";
          return {
            ok: true,
            model: "mock-l1",
            content: null,
            toolCalls: [
              {
                id: `call-read-${turnCounter}`,
                type: "function",
                function: {
                  name: "read_repo_file",
                  arguments: JSON.stringify({ repo_alias: "amdl", file_path: fileToRead }),
                },
              },
            ],
            finishReason: "tool_calls",
            promptTokens: 200,
            completionTokens: 40,
            estimatedCostUsd: 0.001,
            latencyMs: 20,
            error: null,
          };
        }

        if (userMsg.includes("trkn atom")) {
          // Turn 2: user corrected us -> falsify old hypothesis & escalate to Layer 2!
          return {
            ok: true,
            model: "mock-l1",
            content: null,
            toolCalls: [
              {
                id: "call-escalate",
                type: "function",
                function: {
                  name: "propose_escalate_to_dev",
                  arguments: JSON.stringify({
                    reply_markdown:
                      "Good catch — verified `internal/media/mp4.go` passes `song.TrackNumber` directly to `trkn` without a per-disc reset toggle. Escalating this to engineering.",
                    problem_summary: "Need optional per-disc trkn atom normalization in internal/media/mp4.go",
                    reproduction_evidence: "Read internal/media/mp4.go confirming raw TrackNumber is written.",
                    affected_files: ["internal/media/mp4.go", "internal/config/config.go"],
                    head_vs_release_status: "Missing on both main HEAD and v2.1.1",
                    updated_goal: "Support resetting embedded MP4 trkn atom per disc",
                    cited_refs: ["internal/media/mp4.go"],
                    newly_falsified_hypotheses: [
                      {
                        hypothesis: "User only needed filename placeholder {TrackNumber}",
                        falsified_by: "User follow-up clarifying embedded MP4 trkn atom requirement",
                      },
                    ],
                  }),
                },
              },
            ],
            finishReason: "tool_calls",
            promptTokens: 300,
            completionTokens: 120,
            estimatedCostUsd: 0.002,
            latencyMs: 25,
            error: null,
          };
        }

        // Turn 1: answer with existing {TrackNumber:02d}
        return {
          ok: true,
          model: "mock-l1",
          content: null,
          toolCalls: [
            {
              id: "call-reply-1",
              type: "function",
              function: {
                name: "propose_reply",
                arguments: JSON.stringify({
                  reply_markdown:
                    "Good news — `{TrackNumber:02d}` is already supported in `v2.1.1` (see `internal/media/paths.go`). Does switching `{SongNumber:02d}` to `{TrackNumber:02d}` solve your case?",
                  target_phase: "waiting_user",
                  updated_goal: "Verify if {TrackNumber:02d} satisfies per-disc numbering",
                  cited_refs: ["internal/media/paths.go", "v2.1.1"],
                  open_questions: ["Does switching {SongNumber:02d} to {TrackNumber:02d} solve your case?"],
                }),
              },
            },
          ],
          finishReason: "tool_calls",
          promptTokens: 250,
          completionTokens: 90,
          estimatedCostUsd: 0.001,
          latencyMs: 20,
          error: null,
        };
      },
    };

    const publisher = new BotPublisher({
      store,
      transport,
      shadowMode: true,
      skipVetoModel: true,
    });

    const controller = new IntakeController({
      store,
      reposConfig,
      contributors,
      publisher,
      mirrorsByAlias: { amdl: gitRepo.dir },
      l1LlmClient: mockL1,
      skipLayer05Model: true,
    });

    // Turn 1: New issue #136
    const t1 = await controller.processIssueTurn({
      repoId: 1001,
      issueId: 136000,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 136,
      title: "Add per-disc track numbering",
      body: "Disc 2 starts at 35 instead of 01.",
      author: "pro8648278",
      existingLabels: [],
      nowIso: "2026-12-02T01:00:00.000Z",
    });
    assert.equal(t1.finalPhase, "waiting_user");
    assert.equal(t1.publishOutcome?.ok, true);
    assert.equal(t1.session.publicReplyCount, 1);

    // Turn 2: User corrects assumption ("trkn atom") via coalesced webhook inbox
    controller.ingestWebhook(
      "issue_comment",
      "del-c2-a",
      {
        action: "created",
        repository: { id: 1001, full_name: "AMDL-Web/apple-music-downloader", default_branch: "main" },
        issue: {
          id: 136000,
          number: 136,
          title: "Add per-disc track numbering",
          body: "Disc 2 starts at 35 instead of 01.",
          state: "open",
          user: { login: "pro8648278" },
          labels: [{ name: "intake: waiting-user" }],
        },
        comment: {
          id: 5002,
          body: "Actually I need the embedded MP4 trkn atom reset per disc, not just filenames!",
          user: { login: "pro8648278" },
        },
      },
      "2026-12-02T01:05:00.000Z",
    );

    // Should NOT drain before 90s coalesce window
    assert.equal(await drainReadyInboxOnce(store, controller, "2026-12-02T01:05:30.000Z"), 0);
    // Drains cleanly after 90s
    assert.equal(await drainReadyInboxOnce(store, controller, "2026-12-02T01:06:35.000Z"), 1);

    const afterT2 = store.getSession(1001, 136000)!;
    assert.equal(afterT2.phase, "active");
    assert.equal(afterT2.caseSummary.falsifiedHypotheses.length, 1);
    assert.equal(afterT2.publicReplyCount, 2);

    // Artificially exhaust conversational reply budget to 4/4 to prove release milestone callback STILL succeeds!
    store.updateSession(1001, 136000, {
      incrementPublicReply: true,
      updatedAt: "2026-12-02T01:07:00.000Z",
    });
    store.updateSession(1001, 136000, {
      incrementPublicReply: true,
      updatedAt: "2026-12-02T01:07:01.000Z",
    });
    assert.equal(store.getSession(1001, 136000)!.publicReplyCount, 4);

    // PR #139 merges with Fixes #136 (GitHub closes issue, but phase MUST stay merged_pending_release!)
    store.updateSession(1001, 136000, { githubState: "closed", updatedAt: "2026-12-02T01:10:00.000Z" });
    const mergeTransitions = await controller.processPullRequestMerged({
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      prNumber: 139,
      mergeCommitSha: gitRepo.mergeSha,
      closingIssueNumbers: [136],
      nowIso: "2026-12-02T01:10:01.000Z",
    });
    assert.equal(mergeTransitions[0]?.nextPhase, "merged_pending_release");
    assert.equal(store.getSession(1001, 136000)!.phase, "merged_pending_release");
    assert.equal(store.getSession(1001, 136000)!.githubState, "closed");
    assert.equal(store.getSession(1001, 136000)!.pendingReleaseNotice, true);

    // Release v2.1.1 does NOT contain mergeSha -> real git merge-base MUST skip!
    const oldRel = await controller.processReleasePublished({
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      tagName: gitRepo.oldTag,
      releaseUrl: "https://github.com/AMDL-Web/apple-music-downloader/releases/tag/v2.1.1",
      nowIso: "2026-12-02T01:15:00.000Z",
    });
    assert.equal(oldRel.notifiedIssues.length, 0);
    assert.equal(oldRel.skippedIssues.length, 1);
    assert.equal(store.getSession(1001, 136000)!.phase, "merged_pending_release");

    // Release v2.1.2 DOES contain mergeSha -> real git merge-base confirms & posts milestone callback (even at 4/4 budget!)
    const newRel = await controller.processReleasePublished({
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      tagName: gitRepo.newTag,
      releaseUrl: "https://github.com/AMDL-Web/apple-music-downloader/releases/tag/v2.1.2",
      nowIso: "2026-12-02T01:20:00.000Z",
    });
    assert.equal(newRel.notifiedIssues.length, 1);
    assert.equal(newRel.notifiedIssues[0]?.publishOutcome.ok, true);
    assert.match(newRel.notifiedIssues[0]?.publishOutcome.renderedComment ?? "", /v2\.1\.2/);

    const finalSession = store.getSession(1001, 136000)!;
    assert.equal(finalSession.phase, "done");
    assert.equal(finalSession.pendingReleaseNotice, false);
    assert.equal(finalSession.releasedInTag, "v2.1.2");
    assert.equal(finalSession.milestoneNoticeCount, 1);
  } finally {
    store.close();
    fs.rmSync(gitRepo.dir, { recursive: true, force: true });
  }
});

test("LYJW131/lyjwpage strictly enforces coordinator routeMode and direct-deploy merge completion", async () => {
  const store = new IntakeStore(":memory:");
  const transport = new ShadowGithubTransport();
  try {
    const { reposConfig, contributors } = loadV2Config("config/repos.json", "config/contributors.json");
    reposConfig.repos["LYJW131/lyjwpage"]!.coordinatorThreadId = "coord-lyjwpage";

    const mockL1: LlmClient = {
      async chat(): Promise<ChatCompletionResult> {
        return {
          ok: true,
          model: "mock-l1",
          content: null,
          toolCalls: [
            {
              id: "esc-page",
              type: "function",
              function: {
                name: "propose_escalate_to_dev",
                arguments: JSON.stringify({
                  reply_markdown: null,
                  problem_summary: "Fix mobile header overlap on 375px viewport",
                  reproduction_evidence: "Verified CSS flex-wrap in footer.tsx",
                  affected_files: ["src/components/footer.tsx"],
                  head_vs_release_status: "Missing on main",
                  updated_goal: "Fix mobile header overlap",
                  cited_refs: ["src/components/footer.tsx"],
                }),
              },
            },
          ],
          finishReason: "tool_calls",
          promptTokens: 100,
          completionTokens: 80,
          estimatedCostUsd: 0.001,
          latencyMs: 10,
          error: null,
        };
      },
    };

    const controller = new IntakeController({
      store,
      reposConfig,
      contributors,
      publisher: new BotPublisher({ store, transport, shadowMode: true, skipVetoModel: true }),
      l1LlmClient: mockL1,
      skipLayer05Model: true,
    });

    const out = await controller.processIssueTurn({
      repoId: 2002,
      issueId: 824000,
      repoFullName: "LYJW131/lyjwpage",
      issueNumber: 824,
      title: "Add RSS link to footer",
      body: "Please add /rss.xml link to footer.",
      author: "visitor_ui",
      existingLabels: [],
      nowIso: "2026-12-02T02:00:00.000Z",
    });

    assert.equal(out.l2Escalation?.routeMode, "coordinator");
    assert.equal(out.l2Escalation?.targetCoordinatorThreadId, "coord-lyjwpage");

    // Direct-deploy repo (releaseFlow: false) transitions directly to done on PR merge
    const merged = await controller.processPullRequestMerged({
      repoId: 2002,
      repoFullName: "LYJW131/lyjwpage",
      prNumber: 825,
      mergeCommitSha: "abcdef1234567890",
      closingIssueNumbers: [824],
      nowIso: "2026-12-02T02:10:00.000Z",
    });
    assert.equal(merged[0]?.nextPhase, "done");
    assert.equal(store.getSession(2002, 824000)!.pendingReleaseNotice, false);
  } finally {
    store.close();
  }
});

test("IntakeController applies L0.5 complexity model routing to L1 and L2 escalation for AMDL", async () => {
  const { dir: amdlDir } = initTempGitRepo();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-intake-routing-"));
  const store = new IntakeStore(path.join(dbDir, "intake.db"));
  const { reposConfig, contributors } = loadV2Config("config/repos.json", "config/contributors.json");
  const transport = new ShadowGithubTransport();

  const capturedL1Calls: Array<{ model: string; reasoningEffort?: string }> = [];
  const mockFast: LlmClient = {
    async chat() {
      return {
        ok: true,
        model: "mock-fast",
        content: JSON.stringify({
          verdict: "proceed",
          complexity: "complex",
          confidence: 0.95,
          reason: "Cross-module decryption and concurrency bug",
        }),
        toolCalls: [],
        finishReason: "stop",
        promptTokens: 40,
        completionTokens: 20,
        estimatedCostUsd: 0.0001,
        latencyMs: 30,
        error: null,
      };
    },
  };
  const mockL1: LlmClient = {
    async chat(req) {
      capturedL1Calls.push({ model: req.model, reasoningEffort: req.reasoningEffort });
      return {
        ok: true,
        model: req.model,
        content: null,
        toolCalls: [
          {
            id: "call_esc",
            type: "function",
            function: {
              name: "propose_escalate_to_dev",
              arguments: JSON.stringify({
                updatedGoal: "Fix concurrent FairPlay decryption race in amcore-go",
                replyMarkdown: "Escalating to engineering for concurrency fix.",
                citedRefs: ["internal/media/paths.go"],
                newEvidence: [],
                newlyFalsifiedHypotheses: [],
                affectedFiles: ["internal/media/paths.go"],
                evidenceSummary: "Verified concurrent lock issue.",
                suggestedApproach: "Serialize decryption key lookup.",
              }),
            },
          },
        ],
        finishReason: "tool_calls",
        promptTokens: 100,
        completionTokens: 50,
        estimatedCostUsd: 0.001,
        latencyMs: 50,
        error: null,
      };
    },
  };

  try {
    const controller = new IntakeController({
      store,
      reposConfig,
      contributors,
      publisher: new BotPublisher({ store, transport, shadowMode: true, skipVetoModel: true }),
      orchestratorRoot: process.cwd(),
      mirrorsByAlias: { amdl: amdlDir },
      fastLlmClient: mockFast,
      l1LlmClient: mockL1,
    });

    const out = await controller.processIssueTurn({
      repoId: 1001,
      issueId: 901000,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 901,
      title: "Concurrent FairPlay decryption deadlock",
      body: "Deadlocks when downloading multiple tracks simultaneously.",
      author: "alice",
      existingLabels: [],
      nowIso: "2026-12-03T03:00:00.000Z",
    });

    assert.equal(out.layer05.complexity, "complex");
    assert.deepEqual(capturedL1Calls, [
      { model: "google/models/gemini-4-neon", reasoningEffort: "medium" },
    ]);
    assert.equal(out.modelRoute?.complexity, "complex");
    assert.deepEqual(out.l2Escalation?.modelRoute?.t3Target, {
      providerInstanceId: "antigravity",
      model: "gemini-4-neon",
      options: { thought_level: "medium" },
    });

    // Explicit l1Model override takes precedence over repo routing without inheriting Gemini reasoningEffort
    capturedL1Calls.length = 0;
    const overrideController = new IntakeController({
      store,
      reposConfig,
      contributors,
      publisher: new BotPublisher({ store, transport, shadowMode: true, skipVetoModel: true }),
      orchestratorRoot: process.cwd(),
      mirrorsByAlias: { amdl: amdlDir },
      fastLlmClient: mockFast,
      l1LlmClient: mockL1,
      l1Model: "anthropic/claude-sonnet-5-5",
    });

    await overrideController.processIssueTurn({
      repoId: 1001,
      issueId: 902000,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 902,
      title: "Concurrent FairPlay decryption deadlock 2",
      body: "Deadlocks when downloading multiple tracks simultaneously.",
      author: "alice",
      existingLabels: [],
      nowIso: "2026-12-03T03:05:00.000Z",
    });

    assert.deepEqual(capturedL1Calls, [
      { model: "anthropic/claude-sonnet-5-5", reasoningEffort: undefined },
    ]);
  } finally {
    store.close();
  }
});
