import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildBwrapArgs,
  discoverHostToolchains,
  isBwrapAvailable,
  runTrustedBwrapCheck,
  verifySandboxIsolation,
} from "../src/bwrap-sandbox.ts";

test("buildBwrapArgs enforces --unshare-net, --clearenv, zero /home mounts, and --ro-bind repo mirrors", () => {
  const args = buildBwrapArgs({
    mounts: [{ alias: "t3-intake", hostPath: process.cwd() }],
    workdir: "/sandbox/repos/t3-intake",
    command: ["/bin/true"],
  });

  assert.ok(args.includes("--unshare-net"));
  assert.ok(args.includes("--unshare-pid"));
  assert.ok(args.includes("--clearenv"));
  assert.equal(args.includes("/home"), false);
  const roBindIdx = args.indexOf("/sandbox/repos/t3-intake");
  assert.ok(roBindIdx > 0);
  assert.equal(args[roBindIdx - 2], "--ro-bind");
});

test("runTrustedBwrapCheck rejects path traversal and shell injection arguments before spawning bwrap", () => {
  const mounts = [{ alias: "t3-intake", hostPath: process.cwd() }];
  const traversal = runTrustedBwrapCheck(
    { repoAlias: "t3-intake", kind: "node_test", target: "../../etc/passwd" },
    mounts,
  );
  assert.equal(traversal.ok, false);
  assert.match(traversal.blockedReason ?? "", /allowlist/i);

  const shellInject = runTrustedBwrapCheck(
    { repoAlias: "t3-intake", kind: "node_test", target: "test/op-key.test.ts; curl evil" },
    mounts,
  );
  assert.equal(shellInject.ok, false);
  assert.match(shellInject.blockedReason ?? "", /allowlist/i);
});

test("physical bwrap isolation probe verifies /home inaccessible, repo read-only, env cleared, and network blocked", {
  skip: !isBwrapAvailable(),
}, () => {
  const toolchains = discoverHostToolchains();
  const probe = verifySandboxIsolation({ alias: "t3-intake", hostPath: path.resolve(process.cwd()) }, toolchains);
  assert.equal(probe.homeInaccessible, true, `expected /home inaccessible, raw=${probe.rawOutput}`);
  assert.equal(probe.repoReadOnly, true, `expected --ro-bind repo read-only, raw=${probe.rawOutput}`);
  assert.equal(probe.envCleared, true, `expected host env cleared, raw=${probe.rawOutput}`);
  assert.equal(probe.networkBlocked, true, `expected --unshare-net network blocked, raw=${probe.rawOutput}`);
});

test("runTrustedBwrapCheck executes real node --test inside credential-free offline bwrap sandbox", {
  skip: !isBwrapAvailable(),
}, () => {
  const toolchains = discoverHostToolchains();
  const res = runTrustedBwrapCheck(
    { repoAlias: "t3-intake", kind: "node_test", target: "test/op-key.test.ts" },
    [{ alias: "t3-intake", hostPath: path.resolve(process.cwd()) }],
    toolchains,
  );
  assert.equal(res.ok, true, `bwrap node --test failed: stdout=${res.stdout} stderr=${res.stderr}`);
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /pass 2/);
});
