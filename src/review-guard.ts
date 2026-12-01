import fs from "node:fs";
import path from "node:path";

import { cleanText, cut, neutralizeAtMentions, neutralizeHtmlComments } from "./harm.ts";

export function inside(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const FORBIDDEN_READ_PATTERNS: readonly RegExp[] = [
  /^\/proc(\/|$)/,
  /^\/sys(\/|$)/,
  /\/\.git(\/|$)/,
  /\/\.t3-intake(\/|$)/,
  /\/\.config\/gh(\/|$)/,
  /\/\.config\/cloudflare(\/|$)/,
  /\/\.ssh(\/|$)/,
  /\/\.claude(\/|$)/,
  /\/\.mcp-auth(\/|$)/,
  /\/\.git-credentials$/,
  /\/\.env(\.[^/]*)?$/,
  /\/\.dev\.vars$/,
  /\/gha-creds-[^/]+\.json$/,
];

export function realPath(target: string, depth = 0): string {
  try {
    return fs.realpathSync(target);
  } catch {
    if (depth > 40) return target;
    let link: fs.Stats | undefined;
    try {
      link = fs.lstatSync(target, { throwIfNoEntry: false });
    } catch {
      return target;
    }
    if (link?.isSymbolicLink()) {
      return realPath(path.resolve(path.dirname(target), fs.readlinkSync(target)), depth + 1);
    }
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realPath(parent, depth + 1), path.basename(target));
  }
}

export function forbiddenRead(target: string): boolean {
  const normalized = path.resolve(target);
  const resolved = realPath(normalized);
  return [normalized, resolved].some((candidate) => FORBIDDEN_READ_PATTERNS.some((pattern) => pattern.test(candidate)));
}

export function realInside(dir: string, target: string): boolean {
  return inside(dir, target) && inside(realPath(dir), realPath(target));
}

export function readAllowed(roots: readonly string[], target: string): boolean {
  return roots.some((root) => realInside(root, target)) && !forbiddenRead(target);
}

export function filterGrepOutput(text: string, searchDir: string): { text: string; dropped: number } {
  let dropped = 0;
  const kept = text.split("\n").filter((line) => {
    const firstMatch = /^([^:\0]+?)[:-]\d+[:-]/.exec(line);
    const prefix = firstMatch?.[1];
    if (!prefix || prefix.length > 260) return true;
    if (!forbiddenRead(path.resolve(searchDir, prefix))) return true;
    dropped += 1;
    return false;
  });
  return { text: kept.join("\n"), dropped };
}

export const REVIEW_VERDICT_SCHEMA = {
  type: "object",
  properties: {
    route: {
      type: "string",
      enum: ["clarify", "handoff", "needs_human", "faq_draft"],
      description:
        "clarify: missing essential info (provide 1-2 questions); handoff: concrete bug/feature ready for Layer 2; needs_human: harm/policy/ambiguity needing maintainer; faq_draft: usage/FAQ question answerable from inspected code/docs (never auto-posted).",
    },
    language: {
      type: "string",
      enum: ["zh", "en"],
      description: "Language matching the issue author (zh for Chinese, en otherwise).",
    },
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "Concise factual justification grounded in files you inspected.",
    },
    findings: {
      type: "array",
      items: { type: "string" },
      maxItems: 6,
      description: "Specific repo file paths (e.g. src/router.ts:120) and verified code facts.",
    },
    clarifyQuestions: {
      type: "array",
      items: { type: "string" },
      maxItems: 2,
      description: "Only when route is clarify: 1-2 specific, non-redundant questions for the author.",
    },
    faqDraft: {
      type: "string",
      maxLength: 800,
      description: "Only when route is faq_draft: factual draft answer for maintainer review (never auto-posted).",
    },
  },
  required: ["route", "language", "reason"],
  additionalProperties: false,
} as const;

export interface SanitizedReviewVerdict {
  route: "clarify" | "handoff" | "needs_human" | "faq_draft";
  language: "zh" | "en";
  reason: string;
  findings: string[];
  clarifyQuestions: string[];
  faqDraft: string | null;
}

const VALID_ROUTES = new Set(["clarify", "handoff", "needs_human", "faq_draft"]);

export function sanitizeReviewVerdict(raw: unknown): SanitizedReviewVerdict | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.route !== "string" || !VALID_ROUTES.has(obj.route)) return null;
  if (typeof obj.reason !== "string" || !obj.reason.trim()) return null;

  const language: "zh" | "en" = obj.language === "en" ? "en" : "zh";
  const sanitizeLine = (text: string, maxLen: number) =>
    cut(neutralizeAtMentions(neutralizeHtmlComments(cleanText(text).replace(/\s+/g, " ").trim())), maxLen);

  const findings = Array.isArray(obj.findings)
    ? obj.findings
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 6)
        .map((item) => sanitizeLine(item, 240))
    : [];

  const clarifyQuestions = Array.isArray(obj.clarifyQuestions)
    ? obj.clarifyQuestions
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 2)
        .map((item) => sanitizeLine(item, 220))
    : [];

  const faqDraft =
    typeof obj.faqDraft === "string" && obj.faqDraft.trim()
      ? cut(neutralizeAtMentions(neutralizeHtmlComments(cleanText(obj.faqDraft).trim())), 800)
      : null;

  return {
    route: obj.route as SanitizedReviewVerdict["route"],
    language,
    reason: sanitizeLine(obj.reason, 500),
    findings,
    clarifyQuestions,
    faqDraft,
  };
}
