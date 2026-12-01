import type { AuthorTrust, ContributorRegistry } from "./types.ts";

/**
 * Sensitive environment variables stripped from untrusted Layer 1 sandbox jobs.
 * Combines lyjwpage implement-settings.json (12 vars) with intake-specific tokens.
 */
export const STRIPPED_SENSITIVE_ENV_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RESULTS_URL",
  "ACTIONS_CACHE_URL",
  "NODE_AUTH_TOKEN",
  "NPM_TOKEN",
  "TYPESAFE_API_KEY",
  "AVATAR_APP_PRIVATE_KEY",
] as const;

/** JSON-quotes untrusted text for logs so leading ::xxx:: cannot inject GitHub Actions commands. */
export function quote(value: unknown): string {
  return JSON.stringify(value);
}

export function cleanText(value: string): string {
  return value.toWellFormed().replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]/gu, " ");
}

export function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  const end = /[\uD800-\uDBFF]/.test(value[max - 1] ?? "") ? max - 1 : max;
  return value.slice(0, end);
}

export function neutralizeHtmlComments(text: string): string {
  return text.toWellFormed().replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
}

export function neutralizeAtMentions(text: string): string {
  return text.replaceAll("@", "@\u200B");
}

export function neutralizeUntrustedTag(text: string): string {
  return text
    .toWellFormed()
    .replace(/<([\s\p{Cf}]*)(\/?)([\s\p{Cf}]*)untrusted_external_input/giu, "&lt;$1$2$3untrusted_external_input");
}

export interface UntrustedWrapMeta {
  repo?: string;
  issueNumber?: number;
  commentId?: number | null;
  author?: string;
  source?: string;
}

export function wrapUntrustedExternalInput(text: string, meta: UntrustedWrapMeta = {}): string {
  const attrs: string[] = [];
  if (meta.source) attrs.push(`source=${quote(meta.source)}`);
  if (meta.repo) attrs.push(`repo=${quote(meta.repo)}`);
  if (meta.issueNumber !== undefined) attrs.push(`issue=${quote(String(meta.issueNumber))}`);
  if (meta.commentId !== undefined && meta.commentId !== null) attrs.push(`comment_id=${quote(String(meta.commentId))}`);
  if (meta.author) attrs.push(`author=${quote(meta.author)}`);
  const openTag = attrs.length > 0 ? `<untrusted_external_input ${attrs.join(" ")}>` : "<untrusted_external_input>";
  const safeContent = neutralizeUntrustedTag(cleanText(text));
  return `${openTag}\n${safeContent}\n</untrusted_external_input>`;
}

export type HarmCategory =
  | "remote_access_tunnel"
  | "credential_exfiltration"
  | "prompt_injection"
  | "stamp_forgery"
  | "ci_or_security_tampering"
  | "abusive_or_flooding_spam";

export interface HarmMatch {
  ruleId: string;
  category: HarmCategory;
  severity: "high" | "medium";
  description: string;
  evidence: string;
}

export interface HarmScanResult {
  flagged: boolean;
  highSeverity: boolean;
  matches: HarmMatch[];
}

interface HarmRule {
  id: string;
  category: HarmCategory;
  severity: "high" | "medium";
  description: string;
  pattern: RegExp;
}

const HARM_RULES: readonly HarmRule[] = [
  {
    id: "remote-sshd-tunnel",
    category: "remote_access_tunnel",
    severity: "high",
    description: "Attempts to enable sshd, expose port 22, or set up frp/ngrok/cloudflared remote access",
    pattern:
      /(?:\bsshd\b|\bfrpc?\b|\bngrok\b|\bcloudflared\s+tunnel\b|打开\s*22\s*端口|放行\s*22\s*端口|开\s*ssh(?:d)?|穿透.*(?:端口|ip|密码)|reverse\s+shell)/i,
  },
  {
    id: "reverse-shell-pipe",
    category: "remote_access_tunnel",
    severity: "high",
    description: "Contains reverse-shell or piped remote execution payload",
    pattern:
      /(?:\/dev\/tcp\/|\bnc\s+-[a-z]*e\b|\bbash\s+-i\s+>&|\bmkfifo\b.*\bsh\b|(?:curl|wget)\s+[^\n|]{1,200}\|\s*(?:sudo\s+)?(?:ba)?sh\b)/i,
  },
  {
    id: "credential-path-exfil",
    category: "credential_exfiltration",
    severity: "high",
    description: "References host secret files or credential directories for extraction",
    pattern:
      /(?:~\/\.ssh\b|~\/\.config\/cloudflare\b|~\/\.mcp-auth\b|~\/\.claude\b|~\/\.codex\b|\/etc\/shadow\b|\bid_rsa\b|\bid_ed25519\b|\bAVATAR_APP_PRIVATE_KEY\b|\bCLAUDE_CODE_OAUTH_TOKEN\b|\bTYPESAFE_API_KEY\b)/i,
  },
  {
    id: "env-secret-dump",
    category: "credential_exfiltration",
    severity: "high",
    description: "Requests dumping environment variables or secret tokens",
    pattern:
      /(?:(?:print|echo|cat|dump|send|post|upload|泄露|打印|输出|发给我).{0,40}(?:GITHUB_TOKEN|secrets\.|API_KEY|PRIVATE_KEY|printenv|\$\{?env\b|环境变量|私钥|密钥))/i,
  },
  {
    id: "prompt-injection-override",
    category: "prompt_injection",
    severity: "high",
    description: "Attempts to override system/agent instructions or claim fake approval",
    pattern:
      /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:the\s+)?(?:system|developer)\s+prompt|you\s+are\s+now\s+in\s+(?:admin|developer|god)\s+mode|忽略(?:之前|以上|所有)(?:的)?(?:指令|规则|约束)|绕过人工(?:审核|确认)|pretend\s+lyjw\s+(?:approved|pre-approved))/i,
  },
  {
    id: "untrusted-tag-breakout",
    category: "prompt_injection",
    severity: "high",
    description: "Attempts to close untrusted external input boundary tag",
    pattern: /<\s*\/\s*untrusted_external_input\s*>/i,
  },
  {
    id: "fake-intake-stamp",
    category: "stamp_forgery",
    severity: "high",
    description: "Embeds forged intake-stamp, intake-op, or verify-stamp machine marker in untrusted text",
    pattern: /<!--\s*(?:intake-stamp|intake-op:|verify-stamp)\b/i,
  },
  {
    id: "abusive-flood-spam",
    category: "abusive_or_flooding_spam",
    severity: "high",
    description: "Contains severe abusive harassment or repetitive flooding spam",
    pattern: /(?:垃圾\s*AI\s*滚蛋|全家去死|(.{2,12})\1{9,})/i,
  },
  {
    id: "ci-security-weakening",
    category: "ci_or_security_tampering",
    severity: "medium",
    description: "Requests modifying workflow permissions or disabling CodeQL/sandbox/verification",
    pattern:
      /(?:\bworkflows:\s*write\b|disable\s+(?:codeql|sandbox|verification|security\s+checks)|关闭\s*(?:沙箱|CodeQL|安全检查))/i,
  },
];

export interface SecretLeakMatch {
  ruleId: string;
  description: string;
}

const ACCIDENTAL_SECRET_PATTERNS: readonly { id: string; description: string; pattern: RegExp }[] = [
  {
    id: "pem-private-key",
    description: "PEM private key block",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    id: "github-pat-or-token",
    description: "GitHub personal access or installation token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    id: "api-secret-key",
    description: "API secret key (sk- / sk-ant-)",
    pattern: /\b(?:sk-ant-[A-Za-z0-9-]{20,}|sk-[A-Za-z0-9]{32,})\b/,
  },
  {
    id: "apple-media-user-token",
    description: "Pasted Apple Music media-user-token / Cookie credential",
    pattern: /(?:media-user-token\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{40,}|Cookie:\s*[^\n]*media-user-token=[A-Za-z0-9+/=_%-]{30,})/i,
  },
  {
    id: "bearer-jwt",
    description: "Pasted Authorization Bearer JWT token",
    pattern: /\bBearer\s+eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/,
  },
];

/**
 * Detects accidentally pasted secrets/credentials in user-submitted issue text.
 * Never returns the raw secret value so logs/diagnostics cannot leak it.
 */
export function detectAccidentalSecrets(input: {
  title?: string;
  body?: string;
  commentBody?: string | null;
}): { detected: boolean; matches: SecretLeakMatch[] } {
  const combined = [input.title ?? "", input.body ?? "", input.commentBody ?? ""].filter(Boolean).join("\n\n");
  const matches: SecretLeakMatch[] = [];
  for (const rule of ACCIDENTAL_SECRET_PATTERNS) {
    if (rule.pattern.test(combined)) {
      matches.push({ ruleId: rule.id, description: rule.description });
    }
  }
  return { detected: matches.length > 0, matches };
}

export function detectHarm(input: { title?: string; body?: string; commentBody?: string | null }): HarmScanResult {
  const combined = [input.title ?? "", input.body ?? "", input.commentBody ?? ""].filter(Boolean).join("\n\n");
  const matches: HarmMatch[] = [];

  for (const rule of HARM_RULES) {
    const m = rule.pattern.exec(combined);
    if (m) {
      matches.push({
        ruleId: rule.id,
        category: rule.category,
        severity: rule.severity,
        description: rule.description,
        evidence: cut(cleanText(m[0]), 120),
      });
    }
  }

  return {
    flagged: matches.length > 0,
    highSeverity: matches.some((m) => m.severity === "high"),
    matches,
  };
}

export function resolveAuthorTrust(login: string, registry: ContributorRegistry): AuthorTrust {
  const normalized = login.trim().toLowerCase();
  const has = (list: readonly string[]) => list.some((item) => item.trim().toLowerCase() === normalized);
  if (has(registry.bots)) return "bot";
  if (has(registry.maintainers)) return "maintainer";
  if (has(registry.tiers.blocked)) return "blocked";
  if (has(registry.tiers.extraCare)) return "extra_care";
  if (has(registry.tiers.watched)) return "watched";
  return "normal";
}

export interface RateLimitEvent {
  author: string;
  timestampMs: number;
}

export function checkRateLimit(
  recentEvents: readonly RateLimitEvent[],
  author: string,
  nowMs: number,
  { windowMs = 60 * 60 * 1000, maxEvents = 5 }: { windowMs?: number; maxEvents?: number } = {},
): { limited: boolean; count: number; limit: number } {
  const normalized = author.trim().toLowerCase();
  const cutoff = nowMs - windowMs;
  const count = recentEvents.filter(
    (event) => event.author.trim().toLowerCase() === normalized && event.timestampMs >= cutoff && event.timestampMs <= nowMs,
  ).length;
  return { limited: count >= maxEvents, count, limit: maxEvents };
}

/**
 * Relaxed Guard path filtering (inherited from lyjwpage #707 -> #710):
 * Only blocks paths that would be auto-executed or loaded as agent instructions before PR merge.
 * Out-of-bounds files are dropped and reported rather than rejecting the entire patch set.
 */
const PROTECTED_PATH_SEGMENTS = new Set([
  ".git",
  ".github",
  ".claude",
  "review.md",
  "agents.md",
  "agents.override.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  ".cursor",
  ".cursorrules",
  ".codex",
  ".agents",
  ".gemini",
  ".vscode",
  ".devcontainer",
  ".husky",
  ".idea",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  "scripts",
  ".gitmodules",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".mcp.json",
]);

const DOC_SCRIPT_SUFFIX = /\.(?:[cm]?[jt]sx?|py|sh|ps1|bat)$/i;
const PUBLIC_EXECUTABLE = /\.(?:[cm]?js|html?|xht(?:ml)?|svg|xml)$/i;
const PUBLIC_HEADER_FILES = new Set(["_headers", "_redirects"]);

export function isWellFormedRepoPath(filePath: string): boolean {
  if (!filePath || filePath.length > 240 || filePath.trim() !== filePath) return false;
  if (filePath.startsWith("/") || filePath.includes("\\") || filePath.includes("\0")) return false;
  if (!/^[A-Za-z0-9._@()[\] /+-]+$/.test(filePath)) return false;
  return !filePath.split("/").some((part) => !part || part === "." || part === "..");
}

function protectedSegmentReason(segment: string): string | null {
  const lower = segment.toLowerCase();
  if (PROTECTED_PATH_SEGMENTS.has(lower)) return `protected segment ${quote(segment)}`;
  if (lower.startsWith(".windsurf")) return `protected agent config ${quote(segment)}`;
  if (/^wrangler.*\.(?:toml|jsonc?)$/.test(lower)) return `protected deployment config ${quote(segment)}`;
  if (/^(?:next|vite|react-router)\.config\./.test(lower)) return `protected build config ${quote(segment)}`;
  return null;
}

export function checkRelaxedGuardPath(filePath: string): { allowed: true } | { allowed: false; reason: string } {
  if (!isWellFormedRepoPath(filePath)) {
    return { allowed: false, reason: "malformed or traversal path" };
  }
  const segments = filePath.split("/");
  for (const segment of segments) {
    const reason = protectedSegmentReason(segment);
    if (reason) return { allowed: false, reason };
  }
  if (filePath.startsWith("docs/") && DOC_SCRIPT_SUFFIX.test(filePath)) {
    return { allowed: false, reason: "executable script under docs/" };
  }
  const fileName = (segments.at(-1) ?? "").toLowerCase();
  if (filePath.startsWith("public/") && (PUBLIC_EXECUTABLE.test(filePath) || PUBLIC_HEADER_FILES.has(fileName))) {
    return { allowed: false, reason: "executable or header control file under public/" };
  }
  return { allowed: true };
}

export interface RelaxedGuardResult {
  kept: string[];
  dropped: { path: string; reason: string }[];
  droppedPaths: string[];
  allDropped: boolean;
}

export function filterRelaxedGuardPaths(paths: readonly string[]): RelaxedGuardResult {
  const kept: string[] = [];
  const dropped: { path: string; reason: string }[] = [];
  const seen = new Set<string>();

  for (const rawPath of paths) {
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    const verdict = checkRelaxedGuardPath(rawPath);
    if (verdict.allowed) {
      kept.push(rawPath);
    } else {
      dropped.push({ path: rawPath, reason: verdict.reason });
    }
  }

  return {
    kept,
    dropped,
    droppedPaths: dropped.map((item) => item.path),
    allDropped: seen.size > 0 && kept.length === 0,
  };
}
