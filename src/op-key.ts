import { createHash } from "node:crypto";

import { BOT_LOGIN } from "./types.ts";

/**
 * v2 opaque idempotency marker embedded in public bot comments.
 * Strictly contains NO authorTrust, NO model scores, NO internal diagnostics, NO findings.
 */
export const OP_KEY_PREFIX = "<!-- intake-op:";
export const OP_KEY_SUFFIX = " -->";

const VALID_OP_ID_RE = /^[a-z0-9][a-z0-9._-]{3,95}$/;

export function isValidOpId(opId: string): boolean {
  return VALID_OP_ID_RE.test(opId);
}

export function buildDeterministicOpId(parts: {
  repo: string;
  issueNumber: number;
  actionType: string;
  discriminator: string;
}): string {
  const hash = createHash("sha256")
    .update(`${parts.repo}#${parts.issueNumber}:${parts.actionType}:${parts.discriminator}`)
    .digest("hex")
    .slice(0, 24);
  return `op-${hash}`;
}

export function serializeOpKey(opId: string): string {
  if (!isValidOpId(opId)) {
    throw new Error(`Invalid intake op_id: ${JSON.stringify(opId)}`);
  }
  return `${OP_KEY_PREFIX}${opId}${OP_KEY_SUFFIX}`;
}

export function extractOpId(text: string): string | null {
  const start = text.indexOf(OP_KEY_PREFIX);
  if (start === -1) return null;
  const idStart = start + OP_KEY_PREFIX.length;
  const end = text.indexOf(OP_KEY_SUFFIX, idStart);
  if (end === -1) return null;
  const candidate = text.slice(idStart, end).trim();
  return isValidOpId(candidate) ? candidate : null;
}

/**
 * Neutralizes any HTML comments inside human-facing markdown before appending
 * the opaque idempotency key `<!-- intake-op:<op_id> -->`.
 * Guarantees zero internal metadata leakage in public GitHub comments.
 */
export function renderPublicCommentWithOpKey(markdownBody: string, opId: string): string {
  const safeBody = markdownBody
    .toWellFormed()
    .replaceAll("<!--", "&lt;!--")
    .replaceAll("-->", "--&gt;")
    .trim();
  const marker = serializeOpKey(opId);
  return safeBody ? `${safeBody}\n\n${marker}` : marker;
}

export interface PublicCommentRecord {
  id: number;
  author: string;
  body: string;
}

/**
 * Crash-recovery reconciliation: checks whether a comment with the exact opaque op_id
 * authored by the trusted bot already exists on GitHub, preventing duplicate posts.
 */
export function findCommentByOpId(
  comments: readonly PublicCommentRecord[],
  opId: string,
  trustedBotLogin = BOT_LOGIN,
): PublicCommentRecord | null {
  if (!isValidOpId(opId)) return null;
  const botLower = trustedBotLogin.toLowerCase();
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (!comment || comment.author.toLowerCase() !== botLower) continue;
    if (extractOpId(comment.body) === opId) {
      return comment;
    }
  }
  return null;
}
