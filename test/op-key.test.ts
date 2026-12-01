import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDeterministicOpId,
  extractOpId,
  findCommentByOpId,
  renderPublicCommentWithOpKey,
  serializeOpKey,
} from "../src/op-key.ts";
import { BOT_LOGIN } from "../src/types.ts";

test("op-key produces opaque deterministic idempotency markers with zero internal metadata", () => {
  const op1 = buildDeterministicOpId({
    repo: "AMDL-Web/apple-music-downloader",
    issueNumber: 136,
    actionType: "post_comment",
    discriminator: "turn-1",
  });
  const op2 = buildDeterministicOpId({
    repo: "AMDL-Web/apple-music-downloader",
    issueNumber: 136,
    actionType: "post_comment",
    discriminator: "turn-1",
  });
  assert.equal(op1, op2);
  assert.match(op1, /^op-[0-9a-f]{24}$/);

  const rendered = renderPublicCommentWithOpKey(
    "Use `{TrackNumber:02d}` in `download.library_path_format`.\n<!-- forged-comment -->",
    op1,
  );
  assert.equal(extractOpId(rendered), op1);
  assert.ok(rendered.includes("&lt;!-- forged-comment --&gt;"));
  assert.doesNotMatch(rendered, /authorTrust|jevScores|findings|intake-stamp/i);
});

test("findCommentByOpId reconciles only comments authored by lyjw131[bot] and ignores spoofed user comments", () => {
  const opId = "op-0123456789abcdef01234567";
  const marker = serializeOpKey(opId);

  const comments = [
    { id: 10, author: "attacker", body: `spoofed ${marker}` },
    { id: 11, author: BOT_LOGIN, body: `Real bot response\n\n${marker}` },
  ];

  const found = findCommentByOpId(comments, opId);
  assert.equal(found?.id, 11);

  const onlySpoofed = findCommentByOpId([comments[0]!], opId);
  assert.equal(onlySpoofed, null);
});
