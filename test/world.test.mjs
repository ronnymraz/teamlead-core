import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { begin, change, checking, commit, HELD, hold, jobs, sandbox, until, world } from "./world.mjs";

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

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
});
