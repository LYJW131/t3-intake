#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface LeakRule {
  id: string;
  description: string;
  pattern: RegExp;
  skipFiles?: readonly string[];
}

const LEAK_RULES: readonly LeakRule[] = [
  {
    id: "local-home-path",
    description: "Absolute local home directory path (e.g. /home/<user> or /Users/<user>)",
    pattern: /\/(?:home|Users)\/[A-Za-z0-9._-]+\//,
    skipFiles: ["test/outbound-guard.test.ts"],
  },
  {
    id: "internal-mcp-thread-uuid",
    description: "Real internal T3 mcp:<uuid> thread ID leaked into public repo",
    pattern: /\bmcp:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
    skipFiles: ["test/outbound-guard.test.ts"],
  },
  {
    id: "private-key-material",
    description: "PEM private key block",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    skipFiles: ["test/outbound-guard.test.ts", "test/harm.test.ts", "test/bot-publisher.test.ts"],
  },
  {
    id: "secret-token-prefix",
    description: "Hardcoded GitHub / OpenAI / Anthropic / Cloudflare token pattern",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9-]{20,}|sk-[A-Za-z0-9]{32,})\b/,
    skipFiles: ["test/outbound-guard.test.ts", "test/harm.test.ts"],
  },
  {
    id: "private-lan-ip",
    description: "Private LAN / Tailscale IP address",
    pattern: /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/,
    skipFiles: ["test/outbound-guard.test.ts"],
  },
  {
    id: "forbidden-workflows-write",
    description: "Workflow grants forbidden workflows: write permission",
    pattern: /^\s*(?:permission-)?workflows:\s*write\b/m,
    skipFiles: ["src/harm.ts", "test/harm.test.ts", "test/workflows.test.ts", "evals/triage-dataset.json"],
  },
];

function listCandidateFiles(rootDir: string): string[] {
  const git = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (git.status === 0) {
    return git.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== "scripts/privacy-check.ts");
  }
  throw new Error(`git ls-files failed: ${git.stderr}`);
}

export function scanRepositoryForLeaks(rootDir = process.cwd()): { file: string; ruleId: string; description: string; match: string }[] {
  const findings: { file: string; ruleId: string; description: string; match: string }[] = [];
  for (const relPath of listCandidateFiles(rootDir)) {
    const fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    const text = fs.readFileSync(fullPath, "utf8");
    for (const rule of LEAK_RULES) {
      if (rule.skipFiles?.includes(relPath)) continue;
      const m = rule.pattern.exec(text);
      if (m) {
        findings.push({
          file: relPath,
          ruleId: rule.id,
          description: rule.description,
          match: m[0].slice(0, 80),
        });
      }
    }
  }
  return findings;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const findings = scanRepositoryForLeaks(process.cwd());
  if (findings.length > 0) {
    console.error("Privacy / secret leak check FAILED:");
    for (const f of findings) {
      console.error(`  - [${f.ruleId}] ${f.file}: ${f.description} (matched: ${JSON.stringify(f.match)})`);
    }
    process.exitCode = 1;
  } else {
    console.log("Privacy / secret / internal-path leak check PASSED (0 findings across tracked & untracked non-ignored files).");
  }
}
