import assert from "node:assert/strict";
import { clearCapacity } from "../simulated-capacity.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDir = fileURLToPath(new URL("../teamlead-v2", import.meta.url));
const cli = join(coreDir, "tl.mjs");
const preload = new URL("process.mjs", import.meta.url).href;
const argv = ["--max-old-space-size=96", "--import", preload, cli];
const defaultLimits = { timeout: 15000, killSignal: "SIGKILL", maxBuffer: 16 * 2 ** 20 };
const digest = (path) => createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const uuidTail = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function fixture(t, budgets = {}) {
  const maxCalls = budgets.maxCalls ?? 144;
  const maxCpuMicros = budgets.maxCpuMicros ?? 30_000_000;
  const maxCliKiB = budgets.maxCliKiB ?? 192 * 1024;
  const maxBytes = budgets.maxBytes ?? 4 * 2 ** 20;
  const maxFiles = budgets.maxFiles ?? 256;
  const limits = { ...defaultLimits, ...(budgets.timeout ? { timeout: budgets.timeout } : {}) };

  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tl-endurance-")));
  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    cleaned = true;
  }
  if (t?.after) t.after(cleanup);

  let clockMs = budgets.initialClockMs ?? null;
  let clockTz = budgets.tz ?? null;

  const home = join(root, "home");
  fs.mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ALLOW_PROTOCOL: "",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  function git(cwd, ...args) {
    const config = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];
    return execFileSync("git", [...config, ...args], { ...limits, cwd, env, encoding: "utf8" }).trim();
  }
  const primary = join(root, "primary");
  let base;
  let configHash;
  try {
    git(root, "init", "--template=", "-q", "-b", "main", primary);
    // All copies inherit these local settings, including Git invoked by
    // the CLI with a fresh environment. Keep the loose-object audit strict.
    git(primary, "config", "--local", "maintenance.auto", "false");
    git(primary, "config", "--local", "gc.auto", "0");
    configHash = digest(join(primary, ".git/config"));
    git(primary, "commit", "--allow-empty", "-qm", "base");
    base = git(primary, "rev-parse", "HEAD");
  } catch (error) {
    cleanup();
    throw error;
  }
  function snapshot(name) {
    const copy = join(root, name);
    fs.cpSync(primary, copy, { recursive: true });
    return copy;
  }

  const stats = { calls: 0, cpuMicros: 0, peakCliKiB: 0 };
  function clockEnv() {
    return {
      ...(clockMs !== null ? { ENDURANCE_CLOCK_MS: String(clockMs) } : {}),
      ...(clockTz !== null ? { TZ: clockTz } : {}),
    };
  }
  function options(cwd, lead, extraEnv = {}) {
    budgets.signal?.throwIfAborted();
    assert.ok(++stats.calls <= maxCalls, `CLI invocation budget (${stats.calls}/${maxCalls})`);
    const childEnv = { ...env, ...clockEnv(), ...extraEnv };
    if (lead !== undefined && lead !== null) childEnv.T3CODE_THREAD_ID = lead;
    return { ...limits, cwd, env: childEnv };
  }
  function measure(output) {
    const { maxRSS, userCPUTime, systemCPUTime } = JSON.parse(output);
    stats.cpuMicros += userCPUTime + systemCPUTime;
    stats.peakCliKiB = Math.max(maxRSS, stats.peakCliKiB);
    assert.ok(stats.cpuMicros < maxCpuMicros, "CLI CPU budget");
    assert.ok(maxRSS < maxCliKiB, "CLI resident memory budget");
  }
  function invoke(cwd, lead, args, data, extraEnv = {}, script = cli) {
    const reading = (row) => row?.catalog && !row.capacity
      ? { ...row, capacity: clearCapacity(row.catalog, clockMs ?? Date.now()) } : row;
    if (args[0] === "event") data = Array.isArray(data) ? data.map(reading) : reading(data);
    if (args[0] === "ready" && data) data = { ...reading(data),
      byHost: Object.fromEntries(Object.entries(data.byHost ?? {}).map(([id, row]) => [id, reading(row)])) };
    const entryArgv =
      script === cli ? argv : ["--max-old-space-size=96", "--import", preload, script];
    const result = spawnSync(process.execPath, [...entryArgv, ...args], {
      ...options(cwd, lead, extraEnv),
      input: data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    measure(result.output[3]);
    return result;
  }
  function isTextCommand(args) {
    return (
      args[0] === "recover" ||
      args[0] === "board" ||
      (args[0] === "handoff" && args[1] === "digest")
    );
  }
  function run(lead, args, data, rejection, extraEnv = {}) {
    const { status, stdout, stderr } = invoke(primary, lead, args, data, extraEnv);
    assert.equal(status, rejection ? 1 : 0, [lead, ...args, stderr, stdout.slice(0, 300)].join(" "));
    if (rejection) return assert.match(stderr, rejection);
    return isTextCommand(args) ? stdout : JSON.parse(stdout);
  }
  function probeScript(scriptName, lead, args, data, extraEnv = {}) {
    const { status, stdout, stderr } = invoke(
      primary,
      lead,
      args,
      data,
      extraEnv,
      join(coreDir, scriptName),
    );
    assert.equal(status, 0, [scriptName, lead, ...args, stderr].join(" "));
    return stdout ? JSON.parse(stdout) : null;
  }

  function offlineClaim(cwd, event) {
    const before = invoke(cwd, event.lead, ["show"]);
    assert.equal(before.status, 0, before.stderr);
    const { status, stdout, stderr } = invoke(cwd, event.lead, ["event"], event);
    if (status === 1) {
      assert.equal(stderr.trim(), "Copied scheduler is not authoritative");
      const after = invoke(cwd, event.lead, ["show"]);
      assert.equal(after.status, 0, after.stderr);
      assert.equal(after.stdout, before.stdout);
      return false;
    }
    assert.equal(status, 0, stderr);
    const task = JSON.parse(stdout).tasks.find(([id]) => id === event.id);
    assert.deepEqual(task, [event.id, "reserved", event.key]);
    return true;
  }

  async function interrupt(event, contend) {
    const opts = options(primary, event.lead);
    const child = spawn(process.execPath, [...argv, "event"], {
      ...opts,
      env: { ...opts.env, INTERRUPT_BOARD: "1" },
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
    });
    let usage = "";
    child.stdio[3].on("data", (chunk) => (usage += chunk));
    const closed = once(child, "close");
    child.stdin.end(JSON.stringify(event));
    try {
      const [signal] = await Promise.race([once(child.stdout, "data"), closed]);
      assert.equal(String(signal), "locked");
      contend();
    } finally {
      child.stdio[4].end();
      const [code] = await closed;
      assert.equal(code, 77);
      measure(usage);
    }
  }

  async function crash(
    lead,
    args,
    data,
    { mode = "before", target = "board.json", occurrence = 1, sigkill = false, contend } = {},
  ) {
    const crashEnv = {
      ENDURANCE_CRASH: `${mode}:${target}:${occurrence}`,
      ...(sigkill ? { ENDURANCE_CRASH_SIGKILL: "1" } : {}),
    };
    const expectedCode = mode === "before" ? 78 : 77;
    const payload = data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data);
    if (!contend) {
      const result = spawnSync(process.execPath, [...argv, ...args], {
        ...options(primary, lead, crashEnv),
        input: payload,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      });
      assert.ifError(result.error);
      if (sigkill) assert.equal(result.signal, "SIGKILL");
      else assert.equal(result.status, expectedCode, result.stderr);
      measure(result.output[3]);
      return result;
    }
    const opts = options(primary, lead, { ...crashEnv, ENDURANCE_CRASH_WAIT: "1" });
    const child = spawn(process.execPath, [...argv, ...args], {
      ...opts,
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
    });
    let usage = "";
    child.stdio[3].on("data", (chunk) => (usage += chunk));
    const closed = once(child, "close");
    child.stdin.end(payload);
    try {
      const [signal] = await Promise.race([once(child.stdout, "data"), closed]);
      assert.equal(String(signal), "locked");
      contend();
    } finally {
      child.stdio[4].end();
      const [code, termSignal] = await closed;
      if (sigkill) assert.equal(termSignal, "SIGKILL");
      else assert.equal(code, expectedCode);
      measure(usage);
    }
  }

  function footprint() {
    let bytes = 0;
    let files = 0;
    function count(dir) {
      for (const name of fs.readdirSync(dir)) {
        const path = join(dir, name);
        const stat = fs.lstatSync(path);
        if (stat.isDirectory()) count(path);
        else {
          bytes += stat.size;
          files++;
        }
      }
    }
    count(root);
    assert.ok(bytes < maxBytes && files < maxFiles, `fixture storage budget (${bytes}B, ${files} files)`);
    return { bytes, files };
  }

  // Register exact campaign artifacts, never a blanket exclusion for .teamlead,
  // ignored files, or a directory copied from the primary.
  const artifacts = new Map();
  const crashFiles = new Set();
  function expectFile(path, hash) {
    assert.ok(path.startsWith(root + sep), "Artifact outside fixture");
    artifacts.set(path, hash);
  }
  function expectCrashFile(dir, before) {
    const added = fs.readdirSync(dir).filter((name) =>
      !before.includes(name) && name.startsWith("board.json.") && uuidTail.test(name));
    assert.equal(added.length, 1, "Expected one orphan from interrupted board rename");
    const path = join(dir, added[0]);
    assert.ok(fs.lstatSync(path).isFile());
    expectFile(path, digest(path));
    crashFiles.add(path);
  }
  function auditStorage(heads) {
    const filesExpected = new Map(artifacts);
    const dirs = new Set([home]);
    const unexpected = [];
    for (const [repo, head] of heads) {
      if (git(repo, "rev-parse", "HEAD") !== head) unexpected.push(repo + ": HEAD");
      if (git(repo, "diff", "--name-only", head, "--")) unexpected.push(repo + ": tracked changes");
      for (const name of git(repo, "ls-tree", "-r", "-z", "--name-only", head).split("\0")) {
        if (name) filesExpected.set(join(repo, name), undefined);
      }
      filesExpected.set(join(repo, ".git/config"), configHash);
      for (const host of ["local", "east", "west"]) {
        const key = createHash("sha256").update(JSON.stringify(["local", host])).digest("hex");
        const path = join(repo, ".git", "teamlead-capacity-" + key + ".json");
        if (fs.existsSync(path)) {
          const { observedAt } = JSON.parse(fs.readFileSync(path, "utf8"));
          assert.ok(Number.isSafeInteger(observedAt));
          filesExpected.set(path, createHash("sha256").update(JSON.stringify({ hostCeiling: 10, observedAt })).digest("hex"));
        }
      }
      for (const name of ["HEAD", "index", "COMMIT_EDITMSG", "refs/heads/main",
        "logs/HEAD", "logs/refs/heads/main"]) filesExpected.set(join(repo, ".git", name), undefined);
      for (const name of ["objects", "objects/info", "objects/pack", "refs/tags"]) dirs.add(join(repo, ".git", name));
    }
    for (const path of filesExpected.keys()) {
      for (let dir = dirname(path); dir !== root; dir = dirname(dir)) dirs.add(dir);
    }
    let bytes = 0;
    let files = 0;
    let tempOrphans = 0;
    let tempOrphanBytes = 0;
    function walk(dir) {
      for (const name of fs.readdirSync(dir)) {
        const path = join(dir, name);
        const stat = fs.lstatSync(path);
        const rel = relative(root, path).split(sep).join("/");
        if (stat.isDirectory()) {
          if (!dirs.has(path) && !/^[^/]+\/\.git\/objects\/[a-f0-9]{2}$/.test(rel)) unexpected.push(rel);
          walk(path);
          continue;
        }
        bytes += stat.size;
        files++;
        const hash = filesExpected.get(path);
        const known = filesExpected.delete(path);
        const object = /^[^/]+\/\.git\/objects\/[a-f0-9]{2}\/[a-f0-9]{38}$/.test(rel);
        if (!stat.isFile() || (!known && !object) || (hash && digest(path) !== hash)) unexpected.push(rel);
        if (crashFiles.has(path)) {
          tempOrphans++;
          tempOrphanBytes += stat.size;
        }
      }
    }
    walk(root);
    for (const missing of filesExpected.keys()) unexpected.push("missing " + relative(root, missing));
    assert.ok(bytes < maxBytes && files < maxFiles, `fixture storage budget (${bytes}B, ${files} files)`);
    return { bytes, files, tempOrphans, tempOrphanBytes, escapedWrites: unexpected.length, unexpected };
  }

  function setClock(ms, tz = clockTz) {
    clockMs = ms;
    if (tz !== undefined) clockTz = tz;
    return clockMs;
  }
  function advanceClock(deltaMs) {
    assert.ok(clockMs !== null, "Initialize clock before advancing");
    clockMs += deltaMs;
    return clockMs;
  }
  function getClock() {
    return clockMs;
  }

  return {
    root,
    home,
    primary,
    expectFile,
    expectCrashFile,
    git,
    base,
    snapshot,
    invoke,
    run,
    probeScript,
    offlineClaim,
    interrupt,
    crash,
    footprint,
    auditStorage,
    setClock,
    advanceClock,
    getClock,
    cleanup,
    stats,
    budgets: { maxCalls, maxCpuMicros, maxCliKiB, maxBytes, maxFiles },
  };
}
