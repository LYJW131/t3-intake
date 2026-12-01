import {
  FLAG_LABEL_NAMES,
  PROGRESS_LABEL_NAMES,
  type FlagLabel,
  type IntakeLabel,
  type ProgressLabel,
} from "./types.ts";

export interface LabelSpec {
  name: IntakeLabel;
  color: string;
  kind: "progress" | "flag";
  description: string;
}

export const INTAKE_LABEL_SPECS: Record<IntakeLabel, LabelSpec> = {
  "intake: triaging": {
    name: "intake: triaging",
    color: "bfd4f2",
    kind: "progress",
    description: "Issue entered Layer 0.5 Jev triage or Layer 1 read-only review",
  },
  "intake: waiting-user": {
    name: "intake: waiting-user",
    color: "fbca04",
    kind: "progress",
    description: "Bot asked up to 2 clarifying questions; waiting for author reply",
  },
  "intake: actions-running": {
    name: "intake: actions-running",
    color: "5319e7",
    kind: "progress",
    description: "Running isolated zero-write reproduction or external fork check in Actions",
  },
  "intake: handoff": {
    name: "intake: handoff",
    color: "0e8a16",
    kind: "progress",
    description: "Passed outpost triage with intake-stamp; ready for Layer 2 T3 pickup",
  },
  "intake: active": {
    name: "intake: active",
    color: "1d76db",
    kind: "progress",
    description: "Bound to a Layer 2 T3 thread; author follow-ups wake the thread",
  },
  "intake: pr-open": {
    name: "intake: pr-open",
    color: "006b75",
    kind: "progress",
    description: "Draft PR opened by lyjw131[bot]; awaiting checks and maintainer review",
  },
  "intake: needs-human": {
    name: "intake: needs-human",
    color: "d93f0b",
    kind: "progress",
    description: "Automation paused; escalated to maintainer for human decision",
  },
  "intake: paused": {
    name: "intake: paused",
    color: "cfd3d7",
    kind: "progress",
    description: "Manual emergency mute; webhook filters drop new comments",
  },
  "intake: done": {
    name: "intake: done",
    color: "0e8a16",
    kind: "progress",
    description: "Resolved and closed after merge/callback",
  },
  "intake: rejected": {
    name: "intake: rejected",
    color: "e4e669",
    kind: "progress",
    description: "Rejected due to blocklist, spam, or confirmed malicious intent",
  },
  "intake: harm-flagged": {
    name: "intake: harm-flagged",
    color: "b60205",
    kind: "flag",
    description: "Harm, social engineering, or prompt injection detected",
  },
  "intake: fork-patch": {
    name: "intake: fork-patch",
    color: "c5def5",
    kind: "flag",
    description: "Includes external fork code/patch; enforces actions-then-human policy",
  },
  "intake: extra-care": {
    name: "intake: extra-care",
    color: "e99695",
    kind: "flag",
    description: "Author is on extra-care contributor tier; requires extra human review",
  },
};

const PROGRESS_SET = new Set<string>(PROGRESS_LABEL_NAMES);
const FLAG_SET = new Set<string>(FLAG_LABEL_NAMES);

export function isProgressLabel(label: string): label is ProgressLabel {
  return PROGRESS_SET.has(label);
}

export function isFlagLabel(label: string): label is FlagLabel {
  return FLAG_SET.has(label);
}

export function isIntakeLabel(label: string): label is IntakeLabel {
  return PROGRESS_SET.has(label) || FLAG_SET.has(label);
}

export function getCurrentProgressLabel(labels: readonly string[]): ProgressLabel | null {
  for (const label of labels) {
    if (isProgressLabel(label)) return label;
  }
  return null;
}

export function getCurrentFlagLabels(labels: readonly string[]): FlagLabel[] {
  return [...new Set(labels.filter(isFlagLabel))];
}

export interface LabelSyncInput {
  currentLabels: readonly string[];
  targetProgress: ProgressLabel;
  addFlags?: readonly FlagLabel[];
  removeFlags?: readonly FlagLabel[];
  /** When set, replaces all existing intake attribute flags with this exact set. */
  replaceFlags?: readonly FlagLabel[];
}

export interface LabelSyncPlan {
  ensureLabels: LabelSpec[];
  toAdd: IntakeLabel[];
  toRemove: IntakeLabel[];
  finalIntakeLabels: IntakeLabel[];
  noop: boolean;
}

export function planLabelSync(input: LabelSyncInput): LabelSyncPlan {
  const currentSet = new Set(input.currentLabels);
  const currentFlags = getCurrentFlagLabels(input.currentLabels);

  const desiredFlags = new Set<FlagLabel>(
    input.replaceFlags !== undefined ? input.replaceFlags : currentFlags,
  );
  if (input.replaceFlags === undefined) {
    for (const flag of input.addFlags ?? []) desiredFlags.add(flag);
    for (const flag of input.removeFlags ?? []) desiredFlags.delete(flag);
  }

  const desiredLabels: IntakeLabel[] = [input.targetProgress, ...desiredFlags];
  const desiredSet = new Set<string>(desiredLabels);

  const toRemove: IntakeLabel[] = [];
  for (const label of currentSet) {
    if (isProgressLabel(label) && label !== input.targetProgress) {
      toRemove.push(label);
    } else if (isFlagLabel(label) && !desiredSet.has(label)) {
      toRemove.push(label);
    }
  }

  const toAdd: IntakeLabel[] = [];
  for (const label of desiredLabels) {
    if (!currentSet.has(label)) toAdd.push(label);
  }

  const ensureLabels = desiredLabels.map((name) => INTAKE_LABEL_SPECS[name]);
  toAdd.sort();
  toRemove.sort();

  return {
    ensureLabels,
    toAdd,
    toRemove,
    finalIntakeLabels: desiredLabels,
    noop: toAdd.length === 0 && toRemove.length === 0,
  };
}

const ALLOWED_TRANSITIONS: Record<ProgressLabel, readonly ProgressLabel[]> = {
  "intake: triaging": [
    "intake: triaging",
    "intake: rejected",
    "intake: waiting-user",
    "intake: actions-running",
    "intake: needs-human",
    "intake: handoff",
    "intake: paused",
    "intake: done",
  ],
  "intake: waiting-user": [
    "intake: waiting-user",
    "intake: triaging",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: actions-running": [
    "intake: actions-running",
    "intake: needs-human",
    "intake: handoff",
    "intake: paused",
    "intake: rejected",
    "intake: done",
  ],
  "intake: handoff": [
    "intake: handoff",
    "intake: active",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: active": [
    "intake: active",
    "intake: pr-open",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: pr-open": [
    "intake: pr-open",
    "intake: needs-human",
    "intake: active",
    "intake: paused",
    "intake: done",
  ],
  "intake: needs-human": [
    "intake: needs-human",
    "intake: triaging",
    "intake: active",
    "intake: handoff",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: paused": [
    "intake: paused",
    "intake: active",
    "intake: triaging",
    "intake: needs-human",
    "intake: done",
    "intake: rejected",
  ],
  "intake: done": ["intake: done", "intake: triaging"],
  "intake: rejected": ["intake: rejected", "intake: triaging"],
};

export function isValidTransition(from: ProgressLabel | null, to: ProgressLabel): boolean {
  if (from === null) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export interface LabelCommandRunner {
  ensureLabel(repo: string, spec: LabelSpec): Promise<void>;
  addLabels(repo: string, issueNumber: number, labels: readonly IntakeLabel[]): Promise<void>;
  removeLabel(repo: string, issueNumber: number, label: IntakeLabel): Promise<void>;
}

export async function applyLabelSyncPlan(
  repo: string,
  issueNumber: number,
  plan: LabelSyncPlan,
  runner: LabelCommandRunner,
): Promise<{ ok: true; added: IntakeLabel[]; removed: IntakeLabel[] }> {
  for (const spec of plan.ensureLabels) {
    await runner.ensureLabel(repo, spec);
  }
  for (const label of plan.toRemove) {
    await runner.removeLabel(repo, issueNumber, label);
  }
  if (plan.toAdd.length > 0) {
    await runner.addLabels(repo, issueNumber, plan.toAdd);
  }
  return { ok: true, added: plan.toAdd, removed: plan.toRemove };
}
