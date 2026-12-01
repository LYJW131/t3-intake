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
  "intake: investigating": {
    name: "intake: investigating",
    color: "bfd4f2",
    kind: "progress",
    description: "Layer 1 stateful maintainer is inspecting code, history, and running sandbox checks",
  },
  "intake: waiting-user": {
    name: "intake: waiting-user",
    color: "fbca04",
    kind: "progress",
    description: "Replied with verified answer or up to 2 clarifying questions; waiting for author follow-up",
  },
  "intake: active": {
    name: "intake: active",
    color: "1d76db",
    kind: "progress",
    description: "Escalated to Layer 2 engineering thread (worktree or coordinator) after verified reproduction",
  },
  "intake: pr-open": {
    name: "intake: pr-open",
    color: "006b75",
    kind: "progress",
    description: "Linked PR opened; awaiting checks and maintainer review",
  },
  "intake: merged-pending-release": {
    name: "intake: merged-pending-release",
    color: "5319e7",
    kind: "progress",
    description: "Fix merged into default branch; awaiting release tag confirmation before notifying author",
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
    description: "Manual emergency mute; webhook and publisher immediately drop new actions",
  },
  "intake: done": {
    name: "intake: done",
    color: "0e8a16",
    kind: "progress",
    description: "Resolved and delivered (including release tag notification when applicable)",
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
    description: "Harm, social engineering, abuse, or prompt injection detected",
  },
  "intake: extra-care": {
    name: "intake: extra-care",
    color: "e99695",
    kind: "flag",
    description: "Author is on extra-care contributor tier; requires tightened review",
  },
  "intake: duplicate": {
    name: "intake: duplicate",
    color: "cfd3d7",
    kind: "flag",
    description: "Matches an existing or previously resolved issue",
  },
  "intake: fork-patch": {
    name: "intake: fork-patch",
    color: "c5def5",
    kind: "flag",
    description: "References external fork code or script; never executed locally without human approval",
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
  "intake: investigating": [
    "intake: investigating",
    "intake: waiting-user",
    "intake: active",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: waiting-user": [
    "intake: waiting-user",
    "intake: investigating",
    "intake: active",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: active": [
    "intake: active",
    "intake: pr-open",
    "intake: merged-pending-release",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: pr-open": [
    "intake: pr-open",
    "intake: active",
    "intake: merged-pending-release",
    "intake: needs-human",
    "intake: paused",
    "intake: done",
  ],
  "intake: merged-pending-release": [
    "intake: merged-pending-release",
    "intake: done",
    "intake: needs-human",
    "intake: paused",
  ],
  "intake: needs-human": [
    "intake: needs-human",
    "intake: investigating",
    "intake: active",
    "intake: paused",
    "intake: done",
    "intake: rejected",
  ],
  "intake: paused": [
    "intake: paused",
    "intake: investigating",
    "intake: active",
    "intake: needs-human",
    "intake: done",
    "intake: rejected",
  ],
  "intake: done": ["intake: done", "intake: investigating"],
  "intake: rejected": ["intake: rejected", "intake: investigating"],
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
