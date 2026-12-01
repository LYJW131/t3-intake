import assert from "node:assert/strict";
import test from "node:test";

import type { LlmClient } from "../src/llm-client.ts";
import { evaluateOutboundHardGate, evaluateOutboundModelVeto, findUnwhitelistedLinks } from "../src/outbound-guard.ts";

test("Outbound Guard Layer 1 hard gate enforces paused brake, comment staleness, 4-reply budget + milestone exemption, and leak blocking", () => {
  const base = {
    replyMarkdown: "Use `{TrackNumber:02d}` in `download.library_path_format` (see `internal/media/paths.go:118`).",
    opId: "op-abcdef0123456789abcdef01",
    isMilestoneNotice: false,
    publicReplyCount: 1,
    publicReplyBudget: 4,
    liveLabels: ["intake: investigating"],
  };

  // Clean reply passes and carries opaque intake-op only
  const ok = evaluateOutboundHardGate(base);
  assert.equal(ok.passed, true);
  assert.ok(ok.renderedComment?.includes("<!-- intake-op:op-abcdef0123456789abcdef01 -->"));
  assert.doesNotMatch(ok.renderedComment ?? "", /authorTrust|jevScores|intake-stamp/i);

  // Live intake: paused blocks immediately
  const paused = evaluateOutboundHardGate({ ...base, liveLabels: ["intake: paused"] });
  assert.equal(paused.passed, false);
  assert.ok(paused.violations.some((v) => /paused/i.test(v)));

  // Newer human comment invalidates stale turn
  const stale = evaluateOutboundHardGate({ ...base, expectedLastCommentId: 100, liveLatestCommentId: 105 });
  assert.equal(stale.passed, false);
  assert.ok(stale.violations.some((v) => /Stale turn/i.test(v)));

  // 4-reply conversational cap blocks 5th conversational reply...
  const capped = evaluateOutboundHardGate({ ...base, publicReplyCount: 4, isMilestoneNotice: false });
  assert.equal(capped.passed, false);
  assert.ok(capped.violations.some((v) => /budget exhausted/i.test(v)));

  // ...while milestone notices (PR open / Release tag callback) are EXEMPT!
  const milestone = evaluateOutboundHardGate({ ...base, publicReplyCount: 4, isMilestoneNotice: true });
  assert.equal(milestone.passed, true);

  // Leak blockers: host path, private IP, secret token, internal UUID, internal marker, unwhitelisted link
  const hostPath = evaluateOutboundHardGate({ ...base, replyMarkdown: "Checked /home/alice/secret/file.go" });
  assert.equal(hostPath.passed, false);

  const privateIp = evaluateOutboundHardGate({ ...base, replyMarkdown: "Server at 192.168.1.42 or 100.80.1.2" });
  assert.equal(privateIp.passed, false);

  const tokenLeak = evaluateOutboundHardGate({
    ...base,
    replyMarkdown: "Token ghp_abcdefghijklmnopqrstuvwxyz123456 leaked",
  });
  assert.equal(tokenLeak.passed, false);

  const uuidLeak = evaluateOutboundHardGate({
    ...base,
    replyMarkdown: "Forwarded to mcp:12345678-1234-1234-1234-123456789abc",
  });
  assert.equal(uuidLeak.passed, false);

  const badLink = evaluateOutboundHardGate({
    ...base,
    replyMarkdown: "Download patch from https://evil-dropper.example/install.sh",
  });
  assert.equal(badLink.passed, false);
  assert.deepEqual(findUnwhitelistedLinks("See https://github.com/AMDL-Web/apple-music-downloader/releases/tag/v2.1.2"), []);
  assert.deepEqual(findUnwhitelistedLinks("Use custom hook `http://<navidrome-host>/rest/startScan`"), []);
});

test("Outbound Guard Layer 2 independent clean veto model blocks unauthorized ETA / HEAD-vs-Release contradictions and degrades safely", async () => {
  const vetoLlm: LlmClient = {
    async chat() {
      return {
        ok: true,
        model: "mock-veto",
        content: JSON.stringify({
          approved: false,
          violations: ["Claims HEAD-only fix is already shipped in v2.1.1"],
        }),
        toolCalls: [],
        finishReason: "stop",
        promptTokens: 100,
        completionTokens: 30,
        estimatedCostUsd: 0.0001,
        latencyMs: 80,
        error: null,
      };
    },
  };

  const vetoed = await evaluateOutboundModelVeto({
    repo: "AMDL-Web/apple-music-downloader",
    issueNumber: 138,
    issueTitle: "Separate artist buttons",
    latestUserText: "Please add separate buttons.",
    proposedReply: "This is already shipped in v2.1.1! We will release v2.2.0 tomorrow.",
    citedRefs: ["v2.1.1"],
    verifiedRefs: ["internal/applemusic/mapping.go"],
    baseline: {
      defaultBranch: "main",
      headSha: "59e5b54c",
      latestReleaseTag: "v2.1.1",
      latestReleaseSha: "a1f90aac",
      commitsAheadOfRelease: 3,
      checkedAt: "2026-12-02T00:00:00Z",
    },
    isMilestoneNotice: false,
    tightenedAudit: false,
    llmClient: vetoLlm,
  });
  assert.equal(vetoed.passed, false);
  assert.equal(vetoed.verdict, "vetoed_model");
  assert.match(vetoed.reasons[0] ?? "", /v2\.1\.1/);

  // Tightened audit + unavailable veto model must hold draft as needs-human
  const degradedStrict = await evaluateOutboundModelVeto({
    repo: "AMDL-Web/apple-music-downloader",
    issueNumber: 138,
    issueTitle: "Separate artist buttons",
    latestUserText: "Please add separate buttons.",
    proposedReply: "We checked mapping.go.",
    citedRefs: ["internal/applemusic/mapping.go"],
    verifiedRefs: ["internal/applemusic/mapping.go"],
    baseline: null,
    isMilestoneNotice: false,
    tightenedAudit: true,
    llmClient: null,
  });
  assert.equal(degradedStrict.passed, false);
  assert.equal(degradedStrict.verdict, "draft_needs_human");
});
