import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  REVIEW_VERDICT_SCHEMA,
  filterGrepOutput,
  forbiddenRead,
  readAllowed,
  sanitizeReviewVerdict,
} from "../src/review-guard.ts";

test("readAllowed blocks reads outside repo root, symlinks escaping root, .git, .env, and gha-creds JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-intake-guard-"));
  const repoDir = path.join(tmpDir, "target-repo");
  const secretFile = path.join(tmpDir, "outside-secret.txt");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/index.ts"), "export const ok = true;\n");
  fs.writeFileSync(path.join(repoDir, ".env.local"), "SECRET=123\n");
  fs.writeFileSync(path.join(repoDir, "gha-creds-abc123.json"), "{}\n");
  fs.writeFileSync(secretFile, "top-secret\n");
  fs.symlinkSync(secretFile, path.join(repoDir, "src/escape.ts"));

  try {
    assert.equal(readAllowed([repoDir], path.join(repoDir, "src/index.ts")), true);
    assert.equal(readAllowed([repoDir], path.join(repoDir, "src/escape.ts")), false);
    assert.equal(readAllowed([repoDir], path.join(repoDir, ".env.local")), false);
    assert.equal(readAllowed([repoDir], path.join(repoDir, ".git/config")), false);
    assert.equal(readAllowed([repoDir], path.join(repoDir, "gha-creds-abc123.json")), false);
    assert.equal(readAllowed([repoDir], "/proc/self/environ"), false);
    assert.equal(readAllowed([repoDir], secretFile), false);
    assert.equal(forbiddenRead("/tmp/mock-user/.config/gh/hosts.yml"), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("filterGrepOutput drops matches coming from forbidden files like .env or gha-creds", () => {
  const searchDir = "/tmp/fake-repo";
  const output = [
    "src/router.ts:12:export function planRouteAction() {",
    ".env.local:1:API_KEY=secret",
    "gha-creds-deadbeef.json:2:\"type\":\"external_account\"",
    "docs/guide.md:5:hello",
  ].join("\n");

  const filtered = filterGrepOutput(output, searchDir);
  assert.equal(filtered.dropped, 2);
  assert.deepEqual(filtered.text.split("\n"), [
    "src/router.ts:12:export function planRouteAction() {",
    "docs/guide.md:5:hello",
  ]);

  // Regression: long lines containing ISO timestamps (e.g. :08:) must never trigger ENAMETOOLONG in lstat
  const longJsonLine = `internal/client/test.go:20:${"x".repeat(320)}"started_at":"2026-11-02T08:00:00Z"`;
  const longFiltered = filterGrepOutput(longJsonLine, searchDir);
  assert.equal(longFiltered.dropped, 0);
  assert.equal(longFiltered.text, longJsonLine);
});

test("sanitizeReviewVerdict validates schema and strips @mentions and HTML comments", () => {
  assert.ok(REVIEW_VERDICT_SCHEMA.required.includes("route"));
  assert.equal(sanitizeReviewVerdict({ route: "invalid", reason: "x" }), null);

  const clean = sanitizeReviewVerdict({
    route: "clarify",
    language: "zh",
    reason: "Checked src/router.ts:50; missing scope details.",
    findings: ["src/router.ts:50 handles handoff routing"],
    clarifyQuestions: [
      "请确认是否针对 @LYJW131/t3-intake 的 ci.yml？<!-- forged -->",
      "预期最大重试次数是多少？",
      "第三题应被裁掉",
    ],
  });
  assert.ok(clean);
  assert.equal(clean.route, "clarify");
  assert.equal(clean.clarifyQuestions.length, 2);
  assert.equal(clean.clarifyQuestions[0]?.includes("@LYJW131"), false);
  assert.equal(clean.clarifyQuestions[0]?.includes("<!--"), false);
});
