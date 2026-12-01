import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { cut } from "./harm.ts";

export interface SandboxMount {
  alias: string;
  hostPath: string;
}

export interface ToolchainPaths {
  goRoot?: string | null;
  goModCache?: string | null;
  nodeDir?: string | null;
}

export interface BwrapExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  commandSummary: string;
  durationMs: number;
  timedOut: boolean;
  blockedReason?: string;
}

export type TrustedSandboxCheckKind = "go_test" | "node_test" | "git_check";

export interface TrustedSandboxCheckRequest {
  repoAlias: string;
  kind: TrustedSandboxCheckKind;
  /** Package/test path relative to repo root (e.g. `./internal/media` or `test/labels.test.ts`). */
  target: string;
  /** Optional Go `-run` or Node `--test-name-pattern` regex filter. */
  testFilter?: string;
  timeoutMs?: number;
}

const SAFE_TARGET_RE = /^[A-Za-z0-9._/@*+-]{1,160}$/;
const SAFE_FILTER_RE = /^[A-Za-z0-9._|^*+$()?[\] -]{1,160}$/;

function runHostLookup(cmd: string, args: string[]): string | null {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5_000 });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return null;
}

/**
 * Dynamically discovers read-only host Go & Node toolchain paths (supporting `mise` and cached Go toolchains)
 * without hardcoding user home directories or specific tool versions.
 */
export function discoverHostToolchains(): ToolchainPaths {
  let goModCache = runHostLookup("go", ["env", "GOMODCACHE"]);
  let goRoot = runHostLookup("go", ["env", "GOROOT"]);

  if (!goRoot || !goModCache) {
    goModCache = goModCache || runHostLookup("mise", ["exec", "go@latest", "--", "go", "env", "GOMODCACHE"]);
    goRoot = goRoot || runHostLookup("mise", ["exec", "go@latest", "--", "go", "env", "GOROOT"]);
  }

  // Prefer highest locally cached Go toolchain under GOMODCACHE/golang.org/toolchain@* matching host arch
  if (goModCache) {
    const golangOrgDir = path.join(goModCache, "golang.org");
    if (fs.existsSync(golangOrgDir)) {
      const suffix = `${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`;
      const cached = fs
        .readdirSync(golangOrgDir)
        .filter((name) => name.startsWith("toolchain@") && name.endsWith(suffix))
        .sort();
      const latest = cached.at(-1);
      if (latest) {
        const candidate = path.join(golangOrgDir, latest);
        if (fs.existsSync(path.join(candidate, "bin/go"))) {
          goRoot = candidate;
        }
      }
    }
  }

  let nodeDir: string | null = null;
  try {
    const realNode = fs.realpathSync(process.execPath);
    nodeDir = path.dirname(path.dirname(realNode)); // bin/node -> prefix dir
  } catch {
    nodeDir = null;
  }

  return {
    goRoot: goRoot && fs.existsSync(goRoot) ? goRoot : null,
    goModCache: goModCache && fs.existsSync(goModCache) ? goModCache : null,
    nodeDir: nodeDir && fs.existsSync(nodeDir) ? nodeDir : null,
  };
}

export function isBwrapAvailable(): boolean {
  const res = spawnSync("bwrap", ["--version"], { encoding: "utf8", timeout: 3_000 });
  return res.status === 0;
}

/**
 * Builds the bubblewrap argument vector enforcing Defense Line 2:
 * - `--unshare-net` (zero network access)
 * - `--unshare-pid` + `--die-with-parent`
 * - `--clearenv` (zero host secrets / tokens)
 * - NEVER mounts `/home` or host user directories
 * - `--ro-bind` ONLY for OS runtime libs, read-only repo mirrors, and read-only Go/Node toolchains & caches
 * - Writable scratch ONLY on ephemeral `--tmpfs /tmp`
 */
export function buildBwrapArgs(options: {
  mounts: readonly SandboxMount[];
  workdir: string;
  toolchains?: ToolchainPaths;
  command: readonly string[];
}): string[] {
  const args: string[] = [
    "--unshare-net",
    "--unshare-pid",
    "--die-with-parent",
    "--clearenv",
  ];

  // Minimal read-only OS runtime mounts (NEVER /home, NEVER /etc/shadow, NEVER host credentials)
  for (const sysDir of ["/usr", "/lib", "/lib64"]) {
    if (fs.existsSync(sysDir)) {
      args.push("--ro-bind", sysDir, sysDir);
    }
  }
  args.push("--symlink", "usr/bin", "/bin");
  args.push("--proc", "/proc", "--dev", "/dev");
  args.push("--tmpfs", "/tmp", "--tmpfs", "/sandbox");

  const pathEntries: string[] = [];
  const envVars: Record<string, string> = {
    HOME: "/tmp/home",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    GOPROXY: "off",
    GOSUMDB: "off",
    GOTOOLCHAIN: "local",
    GOPATH: "/tmp/gopath",
    GOCACHE: "/tmp/gocache",
    npm_config_offline: "true",
    npm_config_cache: "/tmp/npm-cache",
  };

  if (options.toolchains?.goRoot && fs.existsSync(options.toolchains.goRoot)) {
    args.push("--ro-bind", options.toolchains.goRoot, "/sandbox/toolchains/go");
    envVars.GOROOT = "/sandbox/toolchains/go";
    pathEntries.push("/sandbox/toolchains/go/bin");
  }
  if (options.toolchains?.goModCache && fs.existsSync(options.toolchains.goModCache)) {
    args.push("--ro-bind", options.toolchains.goModCache, "/sandbox/cache/gomod");
    envVars.GOMODCACHE = "/sandbox/cache/gomod";
  }
  if (options.toolchains?.nodeDir && fs.existsSync(options.toolchains.nodeDir)) {
    args.push("--ro-bind", options.toolchains.nodeDir, "/sandbox/toolchains/node");
    pathEntries.push("/sandbox/toolchains/node/bin");
  }
  pathEntries.push("/usr/bin", "/bin");
  envVars.PATH = pathEntries.join(":");

  for (const mount of options.mounts) {
    if (!/^[A-Za-z0-9._-]+$/.test(mount.alias)) {
      throw new Error(`Invalid sandbox mount alias: ${mount.alias}`);
    }
    const resolved = path.resolve(mount.hostPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Sandbox mount path does not exist: ${mount.alias}`);
    }
    args.push("--ro-bind", resolved, `/sandbox/repos/${mount.alias}`);
  }

  for (const [k, v] of Object.entries(envVars)) {
    args.push("--setenv", k, v);
  }

  args.push("--chdir", options.workdir);
  args.push("--", ...options.command);
  return args;
}

/**
 * Runs a strictly allowlisted in-repo verification check (trusted default-branch repo code ONLY)
 * inside the credential-free `--unshare-net` bwrap sandbox.
 * Refuses external scripts, URLs, shell metacharacters, or path traversal.
 */
export function runTrustedBwrapCheck(
  req: TrustedSandboxCheckRequest,
  mounts: readonly SandboxMount[],
  toolchains: ToolchainPaths = discoverHostToolchains(),
): BwrapExecResult {
  const started = Date.now();
  const mount = mounts.find((m) => m.alias === req.repoAlias);
  if (!mount) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      commandSummary: `${req.kind} ${req.target}`,
      durationMs: Date.now() - started,
      timedOut: false,
      blockedReason: `Repository alias ${req.repoAlias} is not mounted in sandbox.`,
    };
  }

  if (!SAFE_TARGET_RE.test(req.target) || req.target.includes("..")) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      commandSummary: `${req.kind} ${req.target}`,
      durationMs: Date.now() - started,
      timedOut: false,
      blockedReason: "Target path rejected by sandbox allowlist (contains unsafe chars or traversal).",
    };
  }

  if (req.testFilter && !SAFE_FILTER_RE.test(req.testFilter)) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      commandSummary: `${req.kind} ${req.target}`,
      durationMs: Date.now() - started,
      timedOut: false,
      blockedReason: "Test filter rejected by sandbox allowlist.",
    };
  }

  let command: string[];
  if (req.kind === "go_test") {
    if (!toolchains.goRoot) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        commandSummary: `go test ${req.target}`,
        durationMs: Date.now() - started,
        timedOut: false,
        blockedReason: "Go toolchain not available for bwrap sandbox.",
      };
    }
    command = ["/sandbox/toolchains/go/bin/go", "test", "-v", "-count=1", req.target];
    if (req.testFilter) {
      command.push("-run", req.testFilter);
    }
  } else if (req.kind === "node_test") {
    if (!toolchains.nodeDir) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        commandSummary: `node --test ${req.target}`,
        durationMs: Date.now() - started,
        timedOut: false,
        blockedReason: "Node toolchain not available for bwrap sandbox.",
      };
    }
    command = ["/sandbox/toolchains/node/bin/node", "--test", req.target];
    if (req.testFilter) {
      command.push("--test-name-pattern", req.testFilter);
    }
  } else if (req.kind === "git_check") {
    command = ["/usr/bin/git", "status", "--short"];
  } else {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      commandSummary: String(req.kind),
      durationMs: Date.now() - started,
      timedOut: false,
      blockedReason: `Unsupported sandbox check kind: ${String(req.kind)}`,
    };
  }

  const bwrapArgs = buildBwrapArgs({
    mounts,
    workdir: `/sandbox/repos/${req.repoAlias}`,
    toolchains,
    command,
  });

  const timeoutMs = Math.min(req.timeoutMs ?? 60_000, 120_000);
  const res = spawnSync("bwrap", bwrapArgs, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });

  const timedOut = res.error !== undefined && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  return {
    ok: res.status === 0,
    exitCode: res.status,
    stdout: cut(res.stdout ?? "", 16_000),
    stderr: cut(res.stderr ?? (res.error ? res.error.message : ""), 8_000),
    commandSummary: `${req.kind} ${req.target}${req.testFilter ? ` (${req.testFilter})` : ""}`,
    durationMs: Date.now() - started,
    timedOut,
  };
}

export interface SandboxIsolationProbeResult {
  homeInaccessible: boolean;
  repoReadOnly: boolean;
  envCleared: boolean;
  networkBlocked: boolean;
  rawOutput: string;
}

/**
 * Physical isolation verification probe executed inside `bwrap` itself.
 * Proves that even arbitrary code inside the sandbox cannot read host `/home`,
 * cannot write to the `--ro-bind` repo mirror, sees zero host env secrets, and cannot reach the network.
 */
export function verifySandboxIsolation(
  mount: SandboxMount,
  toolchains: ToolchainPaths = discoverHostToolchains(),
): SandboxIsolationProbeResult {
  const probeScript = [
    'const fs = require("node:fs");',
    'const net = require("node:net");',
    'const out = { homeInaccessible: false, repoReadOnly: false, envCleared: false, networkBlocked: false };',
    'try { fs.readdirSync("/home"); } catch { out.homeInaccessible = true; }',
    `try { fs.writeFileSync("/sandbox/repos/${mount.alias}/.bwrap-write-probe", "x"); } catch { out.repoReadOnly = true; }`,
    'out.envCleared = !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN && !process.env.SSH_AUTH_SOCK && !process.env.AVATAR_APP_PRIVATE_KEY && !process.env.SECRET_TEST_SENTINEL;',
    'const sock = net.createConnection({ host: "1.1.1.1", port: 443, timeout: 1500 });',
    'sock.on("connect", () => { sock.destroy(); console.log(JSON.stringify(out)); });',
    'sock.on("error", () => { out.networkBlocked = true; console.log(JSON.stringify(out)); });',
    'sock.on("timeout", () => { sock.destroy(); out.networkBlocked = true; console.log(JSON.stringify(out)); });',
  ].join("\n");

  const nodeBin = toolchains.nodeDir ? "/sandbox/toolchains/node/bin/node" : "/usr/bin/node";
  const bwrapArgs = buildBwrapArgs({
    mounts: [mount],
    workdir: `/sandbox/repos/${mount.alias}`,
    toolchains,
    command: [nodeBin, "-e", probeScript],
  });

  const res = spawnSync("bwrap", bwrapArgs, {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, SECRET_TEST_SENTINEL: "must-not-leak-into-bwrap" },
  });

  const raw = (res.stdout ?? "").trim();
  try {
    const parsed = JSON.parse(raw) as Partial<SandboxIsolationProbeResult>;
    return {
      homeInaccessible: Boolean(parsed.homeInaccessible),
      repoReadOnly: Boolean(parsed.repoReadOnly),
      envCleared: Boolean(parsed.envCleared),
      networkBlocked: Boolean(parsed.networkBlocked),
      rawOutput: raw || (res.stderr ?? "").trim(),
    };
  } catch {
    return {
      homeInaccessible: false,
      repoReadOnly: false,
      envCleared: false,
      networkBlocked: false,
      rawOutput: `exit=${res.status} stdout=${raw} stderr=${(res.stderr ?? "").trim()}`,
    };
  }
}
