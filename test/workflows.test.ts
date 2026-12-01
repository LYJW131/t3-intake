import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { scanRepositoryForLeaks } from "../scripts/privacy-check.ts";
import { BOT_APP_ID, BOT_CLIENT_ID, BOT_LOGIN, type ReposConfigFile } from "../src/types.ts";

const ROOT = process.cwd();

function readRel(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("config/repos.json registers self-test repo and all 4 pilot repos with exact routing constraints", () => {
  const cfg = JSON.parse(readRel("config/repos.json")) as ReposConfigFile;
  assert.equal(cfg.bot.login, BOT_LOGIN);
  assert.equal(cfg.bot.appId, BOT_APP_ID);
  assert.equal(cfg.bot.clientId, BOT_CLIENT_ID);

  const expectedRepos = [
    "LYJW131/t3-intake",
    "AMDL-Web/apple-music-downloader",
    "LYJW131/ringo",
    "LYJW131/mygo-music-apple-music",
    "LYJW131/lyjwpage",
  ];
  assert.deepEqual(Object.keys(cfg.repos).sort(), [...expectedRepos].sort());

  for (const name of expectedRepos) {
    const repo = cfg.repos[name];
    assert.ok(repo);
    assert.equal(repo.replyGate, "ask-info-auto");
    assert.equal(repo.forkPolicy, "actions-then-human");
    assert.equal(repo.maxAutoTurns, 5);
  }

  // lyjwpage must enforce coordinator routing and forbid direct worktree launch
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.routeMode, "coordinator");
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.disallowDirectWorktree, true);
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.coordinatorThreadId, undefined);
});

test("intake-triage.yml enforces zero-secret untrusted jobs and minimal lyjw131[bot] publish permissions", () => {
  const yml = readRel(".github/workflows/intake-triage.yml");
  assert.match(yml, /^permissions:\s*\{\}/m);
  assert.match(yml, /workflow_call:/);
  assert.match(yml, /actions\/create-github-app-token@v3/);
  assert.match(yml, /Iv23liSmKTDKh0bxIfzB/);
  assert.match(yml, /permission-issues:\s*write/);
  assert.match(yml, /permission-pull-requests:\s*write/);
  assert.doesNotMatch(yml, /^\s*(?:permission-)?workflows:\s*write/m);
  assert.doesNotMatch(yml, /^\s*(?:permission-)?contents:\s*write/m);

  // AVATAR_APP_PRIVATE_KEY must NEVER appear in triage or readonly_review jobs
  const triageSection = yml.slice(yml.indexOf("  triage:"), yml.indexOf("  publish:"));
  assert.doesNotMatch(triageSection, /secrets\.AVATAR_APP_PRIVATE_KEY/);
  assert.doesNotMatch(triageSection, /create-github-app-token/);

  // GitHub Actions rejects secrets.* references inside if: expressions
  for (const wf of ["intake-triage.yml", "intake-sandbox.yml", "self-intake.yml", "ci.yml"]) {
    const content = readRel(`.github/workflows/${wf}`);
    assert.doesNotMatch(content, /^\s*if:.*secrets\./m, `${wf} must not reference secrets.* inside if:`);
  }
});

test("intake-sandbox.yml runs zero-secret bubblewrap sandbox with Docker stopped", () => {
  const yml = readRel(".github/workflows/intake-sandbox.yml");
  assert.match(yml, /^permissions:\s*\{\}/m);
  assert.doesNotMatch(yml, /secrets\.AVATAR_APP_PRIVATE_KEY/);
  assert.doesNotMatch(yml, /^\s*(?:permission-)?workflows:\s*write/m);
  assert.match(yml, /systemctl stop docker\.socket docker\.service/);
  assert.match(yml, /bwrap /);
});

test("examples/caller-intake.yml stays concise (~24 lines), keyless OIDC read-only, and filters lyjw131[bot] self-triggers", () => {
  const caller = readRel("examples/caller-intake.yml");
  const lines = caller.trim().split("\n");
  assert.ok(lines.length <= 26, `expected concise caller <= 26 lines, got ${lines.length}`);
  assert.match(caller, /LYJW131\/t3-intake\/\.github\/workflows\/intake-triage\.yml@main/);
  assert.match(caller, /lyjw131\[bot\]/);
  assert.match(caller, /^permissions:\s*\{\}/m);
  assert.match(caller, /contents:\s*read/);
  assert.match(caller, /issues:\s*read/);
  assert.match(caller, /id-token:\s*write/);
  assert.doesNotMatch(caller, /(?:contents|issues|pull-requests|workflows):\s*write\b/);
});

test("harness settings disable hooks and lock down permissions", () => {
  const review = JSON.parse(readRel("harness/review-settings.json"));
  assert.equal(review.disableAllHooks, true);
  assert.equal(review.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.ok(review.permissions.deny.includes("Bash"));

  const sandbox = JSON.parse(readRel("harness/sandbox-settings.json"));
  assert.equal(sandbox.disableAllHooks, true);
  assert.equal(sandbox.sandbox.enabled, true);
  assert.equal(sandbox.sandbox.failIfUnavailable, true);
  assert.equal(sandbox.sandbox.network.strictAllowlist, true);
});

test("privacy scanner reports zero leaks across repository", () => {
  const findings = scanRepositoryForLeaks(ROOT);
  assert.deepEqual(findings, []);
});
