import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { IntakeStore } from "../src/store.ts";

test("SQLite IntakeStore deduplicates delivery_id and coalesces 90s burst comments on the same issue", () => {
  const store = new IntakeStore(":memory:");
  try {
    const t0 = "2026-12-02T01:00:00.000Z";
    const t1 = "2026-12-02T01:00:40.000Z";
    const t2 = "2026-12-02T01:01:10.000Z";

    const first = store.enqueueInboxEvent({
      deliveryId: "del-1",
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      eventType: "issue_comment",
      issueNumber: 136,
      payloadJson: JSON.stringify({ n: 1 }),
      receivedAt: t0,
      coalesceWindowSeconds: 90,
    });
    assert.equal(first.inserted, true);

    // Exact duplicate delivery ID is ignored
    const dup = store.enqueueInboxEvent({
      deliveryId: "del-1",
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      eventType: "issue_comment",
      issueNumber: 136,
      payloadJson: JSON.stringify({ n: 1 }),
      receivedAt: t0,
      coalesceWindowSeconds: 90,
    });
    assert.equal(dup.inserted, false);

    // Burst comments 2 and 3 extend coalesce window for all pending events on issue #136
    store.enqueueInboxEvent({
      deliveryId: "del-2",
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      eventType: "issue_comment",
      issueNumber: 136,
      payloadJson: JSON.stringify({ n: 2 }),
      receivedAt: t1,
      coalesceWindowSeconds: 90,
    });
    store.enqueueInboxEvent({
      deliveryId: "del-3",
      repoId: 1001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      eventType: "issue_comment",
      issueNumber: 136,
      payloadJson: JSON.stringify({ n: 3 }),
      receivedAt: t2,
      coalesceWindowSeconds: 90,
    });

    // At t0 + 95s (still within t2 + 90s), nothing should drain yet!
    assert.equal(store.listReadyInboxGroups("2026-12-02T01:01:35.000Z").length, 0);

    // At t2 + 91s, all 3 comments drain together in a single coalesced group
    const ready = store.listReadyInboxGroups("2026-12-02T01:02:41.000Z");
    assert.equal(ready.length, 1);
    assert.equal(ready[0]?.issueNumber, 136);
    assert.deepEqual(
      ready[0]?.events.map((e) => e.deliveryId),
      ["del-1", "del-2", "del-3"],
    );

    store.markInboxEventsProcessed(["del-1", "del-2", "del-3"], "2026-12-02T01:02:42.000Z");
    assert.equal(store.listReadyInboxGroups("2026-12-02T01:05:00.000Z").length, 0);
  } finally {
    store.close();
  }
});

test("IssueSession keys by stable repo_id + issue_id, supports repo rename, comment edits/deletes, and 3 independent budgets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-intake-store-"));
  const dbPath = path.join(tmpDir, "intake.db");
  const store = new IntakeStore(dbPath);
  try {
    const now = "2026-12-02T02:00:00.000Z";
    const s1 = store.getOrCreateSession({
      repoId: 42,
      issueId: 9001,
      repoFullName: "OldOrg/amdl",
      issueNumber: 136,
      title: "Track numbering",
      author: "userA",
      nowIso: now,
    });
    assert.equal(s1.phase, "investigating");
    assert.equal(s1.publicReplyCount, 0);
    assert.equal(s1.milestoneNoticeCount, 0);

    // Repo rename keeps same (repo_id, issue_id) session
    const s2 = store.getOrCreateSession({
      repoId: 42,
      issueId: 9001,
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 136,
      title: "Track numbering",
      author: "userA",
      nowIso: "2026-12-02T02:01:00.000Z",
    });
    assert.equal(s2.repoFullName, "AMDL-Web/apple-music-downloader");

    // Comment upsert + edit + delete
    store.upsertComment({
      repoId: 42,
      issueId: 9001,
      commentId: 101,
      author: "userA",
      body: "initial comment",
      isBot: false,
      createdAt: now,
      updatedAt: now,
    });
    store.upsertComment({
      repoId: 42,
      issueId: 9001,
      commentId: 101,
      author: "userA",
      body: "edited comment",
      isBot: false,
      createdAt: now,
      updatedAt: "2026-12-02T02:02:00.000Z",
    });
    store.upsertComment({
      repoId: 42,
      issueId: 9001,
      commentId: 102,
      author: "userA",
      body: "spam to delete",
      isBot: false,
      createdAt: now,
      updatedAt: now,
    });
    store.markCommentDeleted(42, 102, "2026-12-02T02:03:00.000Z");

    const visible = store.listComments(42, 9001);
    assert.equal(visible.length, 1);
    assert.equal(visible[0]?.body, "edited comment");

    // Budgets & Rule 2 bookmark preservation on read failure
    store.advanceRepoBookmark("AMDL-Web/apple-music-downloader", now, 101, now);
    store.recordReadFailure("AMDL-Web/apple-music-downloader", "HTTP 503", "2026-12-02T02:10:00.000Z");
    assert.equal(store.getRepoBookmark("AMDL-Web/apple-music-downloader")?.lastCommentId, 101);
    assert.equal(store.getReadError("AMDL-Web/apple-music-downloader")?.error, "HTTP 503");

    const usage = store.recordDailyBudgetUsage("2026-12-02", 7, 0.042, now);
    assert.equal(usage.toolSteps, 7);
    assert.ok(Math.abs(usage.estimatedCostUsd - 0.042) < 1e-9);

    store.upsertKnownIssue({
      repoFullName: "AMDL-Web/apple-music-downloader",
      issueNumber: 122,
      title: "Track-level artist variable",
      summary: "Use {ArtistName} for per-track performer",
      resolution: "Documented {ArtistName} and added {PrimaryAlbumArtist} in v2.1.0",
      refs: ["internal/media/paths.go", "v2.1.0"],
      updatedAt: now,
    });
    const hits = store.searchKnownIssues("ArtistName multi-artist");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.issueNumber, 122);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
