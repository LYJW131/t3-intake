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

test("config/repos.json v2 registers self-test repo and all 4 pilot repos with exact routing & release constraints", () => {
  const cfg = JSON.parse(readRel("config/repos.json")) as ReposConfigFile;
  assert.equal(cfg.version, 2);
  assert.equal(cfg.bot.login, BOT_LOGIN);
  assert.equal(cfg.bot.appId, BOT_APP_ID);
  assert.equal(cfg.bot.clientId, BOT_CLIENT_ID);
  assert.equal(cfg.defaults.publicReplyBudget, 4);
  assert.equal(cfg.defaults.coalesceWindowSeconds, 90);
  assert.equal(cfg.defaults.forkPolicy, "no-untrusted-exec");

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
    assert.equal(repo.replyGate, "guarded-auto-v2");
    assert.equal(repo.forkPolicy, "no-untrusted-exec");
    assert.equal(repo.publicReplyBudget, 4);
  }

  // Release-flow repos vs direct-deploy repos
  assert.equal(cfg.repos["AMDL-Web/apple-music-downloader"]?.releaseFlow, true);
  assert.deepEqual(cfg.repos["AMDL-Web/apple-music-downloader"]?.relatedRepos, ["amcore-go"]);
  assert.equal(cfg.repos["LYJW131/ringo"]?.releaseFlow, true);
  assert.equal(cfg.repos["LYJW131/mygo-music-apple-music"]?.releaseFlow, true);
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.releaseFlow, false);

  // lyjwpage must enforce coordinator routing and forbid direct worktree launch
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.routeMode, "coordinator");
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.disallowDirectWorktree, true);
  assert.equal(cfg.repos["LYJW131/lyjwpage"]?.coordinatorThreadId, undefined);
});

test("v2 removes cloud Actions triage outpost workflows and keeps only repo ci.yml", () => {
  const wfDir = path.join(ROOT, ".github/workflows");
  const workflows = fs.readdirSync(wfDir).sort();
  assert.deepEqual(workflows, ["ci.yml"]);

  const ci = readRel(".github/workflows/ci.yml");
  assert.match(ci, /^permissions:\s*\{\}/m);
  assert.doesNotMatch(ci, /^\s*(?:permission-)?workflows:\s*write/m);
  assert.doesNotMatch(ci, /secrets\.AVATAR_APP_PRIVATE_KEY/);

  assert.equal(fs.existsSync(path.join(ROOT, "examples/caller-intake.yml")), false);
});

test("privacy scanner reports zero leaks across repository", () => {
  const findings = scanRepositoryForLeaks(ROOT);
  assert.deepEqual(findings, []);
});
