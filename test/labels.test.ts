import assert from "node:assert/strict";
import test from "node:test";

import {
  INTAKE_LABEL_SPECS,
  applyLabelSyncPlan,
  isValidTransition,
  planLabelSync,
  type LabelCommandRunner,
} from "../src/labels.ts";
import { FLAG_LABEL_NAMES, PROGRESS_LABEL_NAMES } from "../src/types.ts";

test("INTAKE_LABEL_SPECS defines every v2 progress and flag label with valid hex color", () => {
  for (const name of [...PROGRESS_LABEL_NAMES, ...FLAG_LABEL_NAMES]) {
    const spec = INTAKE_LABEL_SPECS[name];
    assert.ok(spec, `missing spec for ${name}`);
    assert.match(spec.color, /^[0-9a-f]{6}$/);
    assert.ok(spec.description.length > 5);
  }
  assert.ok(PROGRESS_LABEL_NAMES.includes("intake: investigating"));
  assert.ok(PROGRESS_LABEL_NAMES.includes("intake: merged-pending-release"));
  assert.ok(FLAG_LABEL_NAMES.includes("intake: duplicate"));
});

test("planLabelSync replaces mutually exclusive progress labels while preserving non-intake labels and stackable flags", () => {
  const plan = planLabelSync({
    currentLabels: ["bug", "priority: high", "intake: investigating", "intake: fork-patch"],
    targetProgress: "intake: merged-pending-release",
    addFlags: ["intake: extra-care"],
  });

  assert.equal(plan.noop, false);
  assert.deepEqual(plan.toRemove, ["intake: investigating"]);
  assert.deepEqual(plan.toAdd, ["intake: extra-care", "intake: merged-pending-release"]);
  assert.deepEqual(
    [...plan.finalIntakeLabels].sort(),
    ["intake: extra-care", "intake: fork-patch", "intake: merged-pending-release"],
  );
});

test("planLabelSync is idempotent and reports noop when labels already match", () => {
  const plan = planLabelSync({
    currentLabels: ["bug", "intake: active", "intake: duplicate"],
    targetProgress: "intake: active",
    addFlags: ["intake: duplicate"],
  });
  assert.equal(plan.noop, true);
  assert.deepEqual(plan.toAdd, []);
  assert.deepEqual(plan.toRemove, []);
});

test("applyLabelSyncPlan invokes ensureLabel, removeLabel, and addLabels in order", async () => {
  const calls: string[] = [];
  const runner: LabelCommandRunner = {
    async ensureLabel(repo, spec) {
      calls.push(`ensure:${repo}:${spec.name}:${spec.color}`);
    },
    async removeLabel(repo, issue, label) {
      calls.push(`remove:${repo}#${issue}:${label}`);
    },
    async addLabels(repo, issue, labels) {
      calls.push(`add:${repo}#${issue}:${labels.join(",")}`);
    },
  };

  const plan = planLabelSync({
    currentLabels: ["intake: pr-open"],
    targetProgress: "intake: merged-pending-release",
  });
  const res = await applyLabelSyncPlan("AMDL-Web/apple-music-downloader", 136, plan, runner);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [
    "ensure:AMDL-Web/apple-music-downloader:intake: merged-pending-release:5319e7",
    "remove:AMDL-Web/apple-music-downloader#136:intake: pr-open",
    "add:AMDL-Web/apple-music-downloader#136:intake: merged-pending-release",
  ]);
});

test("isValidTransition enforces v2 intake state machine edges", () => {
  assert.equal(isValidTransition(null, "intake: investigating"), true);
  assert.equal(isValidTransition("intake: investigating", "intake: waiting-user"), true);
  assert.equal(isValidTransition("intake: waiting-user", "intake: investigating"), true);
  assert.equal(isValidTransition("intake: investigating", "intake: active"), true);
  assert.equal(isValidTransition("intake: active", "intake: pr-open"), true);
  assert.equal(isValidTransition("intake: pr-open", "intake: merged-pending-release"), true);
  assert.equal(isValidTransition("intake: merged-pending-release", "intake: done"), true);
  assert.equal(isValidTransition("intake: active", "intake: paused"), true);
  assert.equal(isValidTransition("intake: waiting-user", "intake: pr-open"), false);
  assert.equal(isValidTransition("intake: rejected", "intake: active"), false);
});
