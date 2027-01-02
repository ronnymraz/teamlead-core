import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { schedule } from "../.github/schedule.mjs";
import { describe, test } from "./suite.mjs";
import { execAsync, execFileSync, shell, spawn, spawnSync } from "./tools.mjs";
import { begin, change, checking, commit, HELD, hold, jobs, sandbox, until, words, world } from "./world.mjs";

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const project = fileURLToPath(new URL("..", import.meta.url));
/** Runs Node with a temporary folder that only the sandboxes of that process use. Returns what is left in there. */
async function apart(place, name, args, env = {}) {
  const temp = join(place.dir, name);
  fs.mkdirSync(temp);
  const variables = { ...place.env, TMPDIR: temp, TEMP: temp, TMP: temp, ...env };
  try {
    await execAsync(process.execPath, args, { cwd: place.dir, env: variables });
  } catch (error) {
    // TAP reports the message. Nested tests write their failures to stdout.
    for (const output of [error.stdout, error.stderr])
      if (output && !error.message.includes(output)) error.message += "\n" + output;
    throw error;
  }
  return fs.readdirSync(temp).filter((entry) => entry.startsWith("teamlead-"));
}

describe("the sandbox of a test", { concurrency: 3 }, () => {
  test("programs find no settings, accounts or servers outside of it", (t) => {
    const w = world(t);
    const places = JSON.parse(
      w.lead.exec(process.execPath, ["-p", "JSON.stringify([os.homedir(), os.tmpdir(), process.env.TEAMLEAD_CACHE])"]),
    );
    for (const place of places) assert.ok(place.startsWith(w.dir), place);
    const origins = w.git("config", "--list", "--show-origin", "--name-only").split("\n");
    const files = origins.map((line) => line.split("\t")[0]);
    assert.equal(new Set(files).size, 2, `one in the home folder and one in the project: ${files}`);
    assert.equal(w.lead.exec("gh", ["--version"]).trim(), "gh version 2.0.0");
    assert.equal(w.lead.exec("ssh", ["-G", "github-work"]).trim(), "hostname github.com");
    assert.throws(() => w.git("ls-remote", "https://github.com/acme/app"), /transport 'https' not allowed/);
  });

  test("Git finds the same helpers inside the sandbox", (t) => {
    const w = world(t);
    const env = { ...w.env, PATH: process.env.PATH };
    const helpers = execFileSync("git", ["--exec-path"], { env, cwd: w.root, encoding: "utf8" });
    assert.equal(w.git("--exec-path"), helpers.trim());
  });

  test("concurrent projects have independent checkouts, settings and GitHub repositories", async (t) => {
    const first = world(t, { github: true, settings: { check: "none" } });
    const second = world(t, { github: true });
    const push = async (w, text) => {
      w.commitAsOwner({ "base.txt": text });
      w.github((state) => (state.title = text));
      const child = w.start("git", ["push", "-q"], { cwd: w.root, env: w.env });
      assert.deepEqual(await once(child, "close"), [0, null]);
      assert.equal(w.gitIn(join(w.env.FAKE_GITHUB, "acme/app.git"), "show", "main:base.txt"), text);
      assert.equal(w.github().title, text);
    };
    await Promise.all([push(first, "one"), push(second, "two")]);
    await first.close();
    assert.equal(second.git("config", "--local", "teamlead.check"), "sh check.sh");
    assert.equal(second.git("status", "--porcelain"), "");
    const fresh = world(t, { github: true });
    assert.equal(fresh.git("diff-files", "--name-only"), "");
    fresh.git("fetch", "-q");
    assert.equal(fresh.landed("base.txt", "@{upstream}"), "one\ntwo\nthree\nfour\nfive");
    assert.deepEqual(fresh.github(), { pulls: [] });
  });

  test("the GitHub stand-in receives stdin unchanged through EOF and can ignore an open pipe", async (t) => {
    const w = world(t, { github: true });
    const options = { cwd: w.root, env: w.env, timeout: 15000 };
    const args = ["pr", "create", "--body-file", "-"];
    for (const body of ["", "\uFEFFRésumé 🧪\r\n\0\x1a".repeat(8192)]) {
      execFileSync("gh", args, { ...options, input: Buffer.from(body) });
      assert.equal(w.github().pulls.at(-1).body, body);
    }
    const child = w.start("gh", ["--version"], options);
    assert.deepEqual(await once(child, "close"), [0, null]);
  });

  test("npm and other programs on Node stay off the network, and a test that tries it fails", async (t) => {
    const w = world(t, { files: { "package-lock.json": '{"name":"app","lockfileVersion":3,"packages":{}}\n' } });
    const connections = join(w.processes, "connections");
    w.lead.exec("sh", ["-c", "npm ci && npm install --no-package-lock"]); // A new home folder, so npm never looked.
    assert.equal(fs.existsSync(connections) && fs.readFileSync(connections, "utf8"), false);
    const other = sandbox(t);
    const ask = 'fetch("http://127.0.0.1:4873").catch((error) => console.log(error.cause.code))';
    const { stdout } = await execAsync(process.execPath, ["-e", ask], { env: other.env });
    assert.equal(stdout.trim(), "ENETUNREACH");
    await assert.rejects(other.close(), /wanted to connect/);
  });

  test("the stand-ins are used from any folder, also when they are not executable there", async (t) => {
    const place = sandbox(t);
    const copy = join(place.dir, `O'Neil${delimiter} the (core)`);
    for (const folder of ["test", "teamlead-v2"])
      fs.cpSync(join(project, folder), join(copy, folder), { recursive: true });
    fs.copyFileSync(join(project, "package.json"), join(copy, "package.json"));
    const traps = join(place.dir, "traps");
    fs.mkdirSync(traps);
    for (const name of ["gh", "ssh"]) {
      fs.chmodSync(join(copy, "test/bin", name), 0o644);
      fs.writeFileSync(join(traps, name), `#!/bin/sh\necho ${name} >> "$TRAPPED"\n`, { mode: 0o755 });
    }
    const script = join(copy, "test/use.mjs");
    fs.writeFileSync(
      script,
      `import assert from "node:assert/strict";
import { World } from "./world.mjs";
const w = new World({ github: true }); // It fetches through ssh.
assert.match(w.lead.exec("gh", ["--version"]), /gh version 2\\.0\\.0/);
assert.match(w.lead.exec("ssh", ["-G", "github-work"]), /hostname github\\.com/);
await w.close();\n`,
    );
    const trapped = join(place.dir, "trapped");
    const PATH = [traps, process.env.PATH].join(delimiter);
    assert.deepEqual(await apart(place, "temp", [script], { PATH, TRAPPED: trapped }), []);
    assert.equal(fs.existsSync(trapped), false);
  });

  test("tests pass in a temporary folder with characters that mean something to shells and patterns", async (t) => {
    const names = "another way of landing is shown|a command in a worktree that was removed|forbids force pushes";
    const files = ["lead", "flow", "pulls"].map((name) => join(project, `test/${name}.test.mjs`));
    const args = ["--test", "--test-concurrency=1", "--test-name-pattern", names, ...files];
    assert.deepEqual(await apart(sandbox(t), "Jane O'Neil (local) [a+b]", args), []);
  });

  test("one that could not be set up leaves nothing behind", async (t) => {
    const script = `import { World } from ${JSON.stringify(new URL("world.mjs", import.meta.url).href)};
      try { new World({ files: { "a.txt": null } }); } catch { process.exit(0); }
      process.exit(1);`;
    assert.deepEqual(await apart(sandbox(t), "temp", ["--input-type=module", "-e", script]), []);
  });

  test("its end stops a shell that waits for input before it deletes the folder", async (t) => {
    const place = sandbox(t);
    const waiting = place.start(shell(), ["-c", "echo ready; read go"], { cwd: place.home, env: place.env });
    await once(waiting.stdout, "data");
    let before;
    waiting.on("exit", () => (before = fs.existsSync(place.home)));
    await place.close();
    assert.equal(before, true, "its folder was deleted first, or it still runs");
  });

  test("words of a command keep what their quotes protect", () => {
    const path = String.raw`C:\Temp\Jane O'Neil (local) [a+b]\app`;
    assert.deepEqual(words(`-C "${path}" go`), ["-C", path, "go"]);
    assert.deepEqual(words("-C 'Jane O''Neil' go"), ["-C", "Jane O'Neil", "go"]);
    assert.deepEqual(words("-C '/O'\\''Neil/my app' go 'a'"), ["-C", "/O'Neil/my app", "go", "a"]);
  });

  test("its end stops what still runs for the test and then deletes it", async (t) => {
    const w = world(t, { files: HELD });
    hold(w); // Nothing that waits for this ends by itself.
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    const finishing = assert.rejects(a.tl("finish")); // The command is cut off.
    await checking(w);
    const server = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600_000)"], { env: w.env });
    const notes = () => fs.readdirSync(w.processes).map(Number);
    await until("the server is noted", () => notes().includes(server.pid));
    const running = [...notes(), ...jobs(w).map((job) => job.pid)].filter(alive);
    assert.ok(running.length >= 3, "the command, the check and the server");
    await w.close();
    await finishing;
    assert.deepEqual(running.filter(alive), []);
    assert.equal(fs.existsSync(w.dir), false);
  });

  test("its end leaves a program alone that has the process id of one that was killed", async (t) => {
    const place = sandbox(t);
    const env = { ...place.env, NODE_OPTIONS: "" }; // It does not belong to the test.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600_000)"], { env });
    t.after(() => other.kill());
    await once(other, "spawn");
    const note = join(place.processes, String(other.pid));
    fs.writeFileSync(note, "");
    const before = new Date(Date.now() - 60_000);
    fs.utimesSync(note, before, before);
    await place.close();
    assert.ok(alive(other.pid));
  });

  test("the hosted schedules partition the suite and balance the measured case times", () => {
    const files = fs
      .readdirSync(join(project, "test"))
      .filter((file) => file.endsWith(".test.mjs"))
      .sort();
    for (const [os, count, parallel] of [
      ["macos", 3, 3],
      ["windows", 16, 3],
    ]) {
      const runners = schedule(files, os, count);
      assert.equal(runners.length, count);
      assert.ok(runners.every((runner) => runner.length === parallel));
      const lanes = runners.flat();
      const times = lanes.map((lane) => lane.seconds);
      assert.ok(Math.max(...times) <= 1.1 * Math.min(...times), `${os} estimates: ${times}`);
      for (const file of files) {
        const masks = lanes.map((lane) => lane.files.get(file)).filter(Boolean);
        assert.ok(masks.length, file);
        if (masks.length > 1) {
          const source = fs.readFileSync(join(project, "test", file), "utf8");
          assert.match(source, /import .*\btest\b.* from "\.\/suite\.mjs"/, file);
        }
        for (const index of masks[0].keys()) {
          assert.equal(masks.filter((mask) => mask[index]).length, 1, `${os} ${file} case ${index}`);
        }
      }
    }
  });

  test("CI runs generated cases and new files exactly once and keeps failures from any process", (t) => {
    const w = world(t);
    const runner = join(project, ".github/tests.mjs");
    w.write({
      "test/suite.mjs": fs.readFileSync(join(project, "test/suite.mjs")),
      "test/flow.test.mjs": `
        import { describe, test } from "./suite.mjs";
        describe("generated", { concurrency: 6 }, () => {
          for (let i = 0; i < 90; i++) test("case-" + i, () => {
            if (i === 0) throw new Error("first case failed");
          });
        });`,
      "test/new.test.mjs": 'import { test } from "node:test"; test("case-90", () => {});',
      "test/other.test.mjs": 'import { test } from "./suite.mjs"; test("case-91", () => {});',
    });
    const run = (...args) =>
      spawnSync(process.execPath, [runner, ...args], { cwd: w.root, env: w.env, encoding: "utf8" });
    for (const os of ["macos", "windows"]) {
      const results = ["1", "2"].map((n) => run(os, n, "2"));
      for (const { status, stdout, stderr } of results) {
        assert.match(stdout, /# Subtest: case-/, stderr);
        assert.equal(status, stdout.includes("first case failed") ? 1 : 0, stdout + stderr);
      }
      const output = results.map((r) => r.stdout).join("");
      assert.match(output, /first case failed/);
      const cases = Array.from(output.matchAll(/# Subtest: case-(\d+)/g), (match) => Number(match[1]));
      assert.deepEqual(
        cases.sort((a, b) => a - b),
        Array.from({ length: 92 }, (_, i) => i),
      );
    }
    assert.notEqual(run("windows", "0", "2").status, 0);
    assert.notEqual(run("macos", "3", "2").status, 0);
  });

  test("an idle CI process can run a file queued behind a busy one", (t) => {
    const w = world(t);
    // Equal estimates put d behind a. Once b and c finish, one must take d to release a.
    for (const [here, other] of [
      ["a", "d"],
      ["b", "c"],
      ["c", "b"],
      ["d", "a"],
    ]) {
      w.write({
        [`test/${here}.test.mjs`]: `
        import fs from "node:fs";
        import { test } from "node:test";
        test("wait for the other file", { timeout: 15000 }, async (t) => {
          fs.writeFileSync("${here}", "");
          while (!fs.existsSync("${other}") && !t.signal.aborted) await new Promise(done => setTimeout(done, 20));
        });`,
      });
    }
    const run = spawnSync(process.execPath, [join(project, ".github/windows-tests.mjs"), "1", "1"], {
      cwd: w.root,
      env: w.env,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    for (const file of ["a", "b", "c", "d"]) assert.ok(fs.existsSync(join(w.root, file)));
  });
});
