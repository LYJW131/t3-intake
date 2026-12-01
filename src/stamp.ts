import { isFlagLabel, isProgressLabel } from "./labels.ts";
import {
  BOT_LOGIN,
  type AuthorTrust,
  type FlagLabel,
  type IntakeStampV1,
  type JevScores,
  type ReproStatus,
} from "./types.ts";

export const STAMP_PREFIX = "<!-- intake-stamp ";
export const STAMP_SUFFIX = " -->";

const AUTHOR_TRUST_VALUES = new Set<AuthorTrust>([
  "blocked",
  "extra_care",
  "watched",
  "normal",
  "maintainer",
  "bot",
]);

const REPRO_STATUS_VALUES = new Set<ReproStatus>([
  "not_run",
  "skipped",
  "reproduced_in_actions",
  "not_reproduced",
  "sandbox_failed",
  "blocked_harm",
]);

function isFiniteScoreOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1);
}

export function validateIntakeStamp(value: unknown): { ok: true; stamp: IntakeStampV1 } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "Stamp payload must be a JSON object." };
  }
  const obj = value as Record<string, unknown>;
  if (obj.v !== 1) return { ok: false, error: `Unsupported stamp version: ${String(obj.v)}.` };
  if (typeof obj.runId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(obj.runId)) {
    return { ok: false, error: "Invalid runId." };
  }
  if (obj.issueCommentId !== null && (!Number.isSafeInteger(obj.issueCommentId) || (obj.issueCommentId as number) <= 0)) {
    return { ok: false, error: "Invalid issueCommentId." };
  }
  if (typeof obj.authorTrust !== "string" || !AUTHOR_TRUST_VALUES.has(obj.authorTrust as AuthorTrust)) {
    return { ok: false, error: `Invalid authorTrust: ${String(obj.authorTrust)}.` };
  }
  if (!obj.jevScores || typeof obj.jevScores !== "object" || Array.isArray(obj.jevScores)) {
    return { ok: false, error: "Missing jevScores object." };
  }
  const scores = obj.jevScores as Record<string, unknown>;
  if (
    !isFiniteScoreOrNull(scores.harm) ||
    !isFiniteScoreOrNull(scores.missingInfo) ||
    !isFiniteScoreOrNull(scores.forkPatch) ||
    !isFiniteScoreOrNull(scores.deepT3)
  ) {
    return { ok: false, error: "jevScores fields must each be a number in [0, 1] or null." };
  }
  if (typeof obj.label !== "string" || !isProgressLabel(obj.label)) {
    return { ok: false, error: `Invalid progress label: ${String(obj.label)}.` };
  }
  if (!Array.isArray(obj.flags) || obj.flags.some((f) => typeof f !== "string" || !isFlagLabel(f))) {
    return { ok: false, error: "Invalid flags array." };
  }
  if (typeof obj.reproStatus !== "string" || !REPRO_STATUS_VALUES.has(obj.reproStatus as ReproStatus)) {
    return { ok: false, error: `Invalid reproStatus: ${String(obj.reproStatus)}.` };
  }
  if (obj.artifactUrl !== null && (typeof obj.artifactUrl !== "string" || !/^https:\/\/\S+$/.test(obj.artifactUrl))) {
    return { ok: false, error: "Invalid artifactUrl; must be https URL or null." };
  }
  if (!Array.isArray(obj.droppedPaths) || obj.droppedPaths.some((p) => typeof p !== "string")) {
    return { ok: false, error: "Invalid droppedPaths array." };
  }
  if (
    obj.findings !== undefined &&
    (!Array.isArray(obj.findings) || obj.findings.some((f) => typeof f !== "string"))
  ) {
    return { ok: false, error: "Invalid findings array." };
  }

  const normalizedScores: JevScores = {
    harm: scores.harm,
    missingInfo: scores.missingInfo,
    forkPatch: scores.forkPatch,
    deepT3: scores.deepT3,
  };

  const stamp: IntakeStampV1 = {
    v: 1,
    runId: obj.runId,
    issueCommentId: obj.issueCommentId as number | null,
    authorTrust: obj.authorTrust as AuthorTrust,
    jevScores: normalizedScores,
    label: obj.label,
    flags: [...new Set(obj.flags as FlagLabel[])],
    reproStatus: obj.reproStatus as ReproStatus,
    artifactUrl: obj.artifactUrl as string | null,
    droppedPaths: [...(obj.droppedPaths as string[])],
  };
  if (Array.isArray(obj.findings) && obj.findings.length > 0) {
    stamp.findings = [...(obj.findings as string[])];
  }

  return { ok: true, stamp };
}

export function serializeIntakeStamp(stamp: IntakeStampV1, { pretty = false } = {}): string {
  const checked = validateIntakeStamp(stamp);
  if (!checked.ok) throw new Error(`Cannot serialize invalid intake-stamp: ${checked.error}`);
  const json = pretty ? JSON.stringify(checked.stamp, null, 2) : JSON.stringify(checked.stamp);
  if (json.includes("-->")) {
    throw new Error("Serialized intake-stamp unexpectedly contains HTML comment terminator.");
  }
  return `${STAMP_PREFIX}${json}${STAMP_SUFFIX}`;
}

export function parseIntakeStamp(text: string): { ok: true; stamp: IntakeStampV1 } | { ok: false; error: string } {
  const start = text.indexOf(STAMP_PREFIX);
  if (start === -1) return { ok: false, error: "No intake-stamp comment found." };
  const jsonStart = start + STAMP_PREFIX.length;
  const end = text.indexOf(STAMP_SUFFIX, jsonStart);
  if (end === -1) return { ok: false, error: "Unterminated intake-stamp HTML comment." };
  const rawJson = text.slice(jsonStart, end).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "intake-stamp body is not valid JSON." };
  }
  return validateIntakeStamp(parsed);
}

/**
 * Neutralizes HTML comments inside human-facing Markdown before appending a trusted stamp,
 * preventing untrusted text echoed into a bot comment from forging an intake-stamp.
 */
export function renderBotCommentWithStamp(markdownBody: string, stamp: IntakeStampV1): string {
  const safeBody = markdownBody.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;").trim();
  const serialized = serializeIntakeStamp(stamp);
  return safeBody ? `${serialized}\n\n${safeBody}` : serialized;
}

export interface CommentRecord {
  id: number;
  author: string;
  body: string;
}

/**
 * Machine-readable contract: ONLY reads hidden JSON stamps posted by the trusted bot account.
 * Never parses natural language (Chinese or English) and ignores fake stamps posted by other users.
 */
export function extractLatestTrustedStamp(
  comments: readonly CommentRecord[],
  trustedBotLogin = BOT_LOGIN,
): { commentId: number; stamp: IntakeStampV1 } | null {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (!comment || comment.author !== trustedBotLogin) continue;
    const parsed = parseIntakeStamp(comment.body);
    if (parsed.ok) {
      return { commentId: comment.id, stamp: parsed.stamp };
    }
  }
  return null;
}
