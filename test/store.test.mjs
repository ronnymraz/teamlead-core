import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { listRuns, locked, mainCheckout } from "../teamlead-v2/store.mjs";
import { execAsync, spawn, WINDOWS } from "./tools.mjs";
import { begin, change, sandbox, world } from "./world.mjs";

const store = new URL("../teamlead-v2/store.mjs", import.meta.url).href;

describe("state on disk", { concurrency: 4 }, () => {
  test("processes that share a lock never overlap, even when some are killed while holding it", async (t) => {
    const { dir, env } = sandbox(t);
    const script = `
      import fs from "node:fs";
      import { locked } from ${JSON.stringify(store)};
      const [file, lock, rounds, die] = process.argv.slice(1);
      for (let round = 0; round < Number(rounds); round++)
        await locked(lock, async () => {
          const value = Number(fs.readFileSync(file, "utf8"));
          if (die) {
            const holders = fs.readdirSync(lock).map((name) => name.split("@")[0]);
            await new Promise((done) => process.stdout.write(holders.join(","), done));
            process.kill(process.pid, "SIGKILL");
          }
          await new Promise((done) => setTimeout(done, Math.random() * 3));
          fs.writeFileSync(file, String(value + 1));
        });`;
    const file = join(dir, "count");
    const lock = join(dir, "x/.lock");
    const holders = () => fs.readdirSync(lock).map((name) => Number(name.split("@")[0]));
    fs.writeFileSync(file, "0");
    const run = (...args) =>
      execAsync(process.execPath, ["--input-type=module", "-e", script, file, lock, ...args], { env });
    const victim = async () => {
      const dying = run("1", "die");
      // Windows reports a self-kill as exit code 1, which alone could also mean an exception.
      await assert.rejects(dying, {
        code: WINDOWS ? 1 : null,
        signal: WINDOWS ? null : "SIGKILL",
        stdout: String(dying.child.pid),
        stderr: "",
      });
      return dying.child.pid;
    };
    const workers = Array.from({ length: 8 }, () => run("25"));
    const victims = Array.from({ length: 4 }, victim);
    await Promise.all([...workers, ...victims]);

    // A killed holder cannot release the lock. Make it go last so recovery is always exercised.
    const last = await victim();
    assert.deepEqual(holders(), [last]);
    const count = await locked(lock, () => {
      assert.deepEqual(holders(), [process.pid]);
      return fs.readFileSync(file, "utf8");
    });
    assert.equal(count, "200");
    assert.deepEqual(fs.readdirSync(join(dir, "x")), [], "nothing is left behind");
  });

  test("a lock that someone holds makes others wait and then say who", async (t) => {
    const { dir, env } = sandbox(t);
    const lock = join(dir, ".lock");
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { env });
    fs.mkdirSync(lock);
    fs.writeFileSync(join(lock, [holder.pid, Date.now(), "x"].join("@")), "");
    await assert.rejects(
      locked(lock, () => {}, { wait: 100 }),
      /Another TeamLead command holds/,
    );
    await assert.rejects(
      locked(lock, () => {}, { wait: 1, busy: "Landing already runs." }),
      /Landing already runs/,
    );
  });

  test("the main checkout is found from folders and worktrees without running Git", async (t) => {
    const w = world(t);
    fs.mkdirSync(join(w.root, "deep/er"), { recursive: true });
    w.git("worktree", "add", "-q", join(w.dir, "tree"));
    assert.equal(mainCheckout(join(w.root, "deep/er")), w.root);
    assert.equal(mainCheckout(join(w.dir, "tree")), w.root);
    assert.equal(mainCheckout(w.home), null);
  });

  test("state stays out of the project's commits, and a linked folder is refused", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    w.write({ ".teamlead/memory/MEMORY.md": "private\n" });
    assert.equal(w.git("status", "--porcelain"), "");
    assert.equal(fs.readFileSync(join(w.root, ".teamlead/runs/active"), "utf8").trim(), w.run().id);
    const x = world(t);
    fs.symlinkSync(w.dir, join(x.root, ".teamlead"), "junction");
    await x.lead.refuses("plan", /is a symbolic link/, { goal: "x", changes: [change("a")] });
  });

  test("state from another version is refused instead of guessed at", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const file = join(w.root, ".teamlead/runs", w.run().id + ".json");
    fs.writeFileSync(file, JSON.stringify({ ...w.run(), version: 9 }));
    await w.lead.refuses("go", /state version 9/);
  });

  test("the list of runs is made again when it is missing or damaged", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const list = join(w.root, ".teamlead/runs/index.json");
    const before = JSON.parse(fs.readFileSync(list, "utf8"));
    fs.writeFileSync(list, '[{"id":');
    assert.deepEqual(listRuns(w.root), before);
    fs.rmSync(list);
    assert.match(await w.lead.tl("go"), /STATUS/);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(list, "utf8")).map(({ id }) => id),
      [before[0].id],
    );
  });
});
