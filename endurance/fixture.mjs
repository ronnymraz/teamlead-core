import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../teamlead-v2/tl.mjs", import.meta.url));
const argv = [
  "--max-old-space-size=96",
  "--import",
  new URL("process.mjs", import.meta.url).href,
  cli,
];
const limits = { timeout: 10000, killSignal: "SIGKILL", maxBuffer: 2 ** 20 };

export function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tl-endurance-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: root,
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
  git(root, "init", "--template=", "-q", "-b", "main", primary);
  git(primary, "commit", "--allow-empty", "-qm", "base");
  const base = git(primary, "rev-parse", "HEAD");
  function snapshot(name) {
    const copy = join(root, name);
    fs.cpSync(primary, copy, { recursive: true });
    return copy;
  }

  const stats = { calls: 0, cpuMicros: 0, peakCliKiB: 0 };
  function options(cwd, lead) {
    assert.ok(++stats.calls <= 144, "CLI invocation budget");
    return { ...limits, cwd, env: { ...env, T3CODE_THREAD_ID: lead } };
  }
  function measure(output) {
    const { maxRSS, userCPUTime, systemCPUTime } = JSON.parse(output);
    stats.cpuMicros += userCPUTime + systemCPUTime;
    stats.peakCliKiB = Math.max(maxRSS, stats.peakCliKiB);
    assert.ok(stats.cpuMicros < 30_000_000, "CLI CPU budget");
    assert.ok(maxRSS < 192 * 1024, "CLI resident memory budget");
  }
  function invoke(cwd, lead, args, data) {
    const result = spawnSync(process.execPath, [...argv, ...args], {
      ...options(cwd, lead),
      input: typeof data === "string" ? data : JSON.stringify(data),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    measure(result.output[3]);
    return result;
  }
  function run(lead, args, data, rejection) {
    const { status, stdout, stderr } = invoke(primary, lead, args, data);
    assert.equal(status, rejection ? 1 : 0, [lead, ...args, stderr, stdout.slice(0, 300)].join(" "));
    if (rejection) return assert.match(stderr, rejection);
    return args[0] === "recover" ? stdout : JSON.parse(stdout);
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
    assert.ok(bytes < 4 * 2 ** 20 && files < 256, "fixture storage budget");
    return { bytes, files };
  }
  return { primary, git, base, snapshot, run, offlineClaim, interrupt, footprint, stats };
}
