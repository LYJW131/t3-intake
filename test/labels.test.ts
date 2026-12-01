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

test("INTAKE_LABEL_SPECS defines every progress and flag label with valid hex color", () => {
  for (const name of [...PROGRESS_LABEL_NAMES, ...FLAG_LABEL_NAMES]) {
    const spec = INTAKE_LABEL_SPECS[name];
    assert.ok(spec, `missing spec for ${name}`);
    assert.match(spec.color, /^[0-9a-f]{6}$/);
    assert.ok(spec.description.length > 5);
  }
});

test("planLabelSync replaces mutually exclusive progress labels while preserving non-intake labels and stackable flags", () => {
  const plan = planLabelSync({
    currentLabels: ["bug", "priority: high", "intake: triaging", "intake: fork-patch"],
    targetProgress: "intake: actions-running",
    addFlags: ["intake: extra-care"],
  });

  assert.equal(plan.noop, false);
  assert.deepEqual(plan.toRemove, ["intake: triaging"]);
  assert.deepEqual(plan.toAdd, ["intake: actions-running", "intake: extra-care"]);
  assert.deepEqual(
    [...plan.finalIntakeLabels].sort(),
    ["intake: actions-running", "intake: extra-care", "intake: fork-patch"],
  );
});

test("planLabelSync is idempotent and reports noop when labels already match", () => {
  const plan = planLabelSync({
    currentLabels: ["bug", "intake: active", "intake: fork-patch"],
    targetProgress: "intake: active",
    addFlags: ["intake: fork-patch"],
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
    currentLabels: ["intake: handoff"],
    targetProgress: "intake: active",
  });
  const res = await applyLabelSyncPlan("LYJW131/ringo", 12, plan, runner);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [
    "ensure:LYJW131/ringo:intake: active:1d76db",
    "remove:LYJW131/ringo#12:intake: handoff",
    "add:LYJW131/ringo#12:intake: active",
  ]);
});

test("isValidTransition enforces intake state machine edges", () => {
  assert.equal(isValidTransition(null, "intake: triaging"), true);
  assert.equal(isValidTransition("intake: triaging", "intake: waiting-user"), true);
  assert.equal(isValidTransition("intake: waiting-user", "intake: triaging"), true);
  assert.equal(isValidTransition("intake: handoff", "intake: active"), true);
  assert.equal(isValidTransition("intake: active", "intake: needs-human"), true);
  assert.equal(isValidTransition("intake: active", "intake: paused"), true);
  assert.equal(isValidTransition("intake: waiting-user", "intake: pr-open"), false);
  assert.equal(isValidTransition("intake: rejected", "intake: active"), false);
});
