import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { listRuns, locked, mainCheckout } from "../teamlead-v2/store.mjs";
import { begin, change, world } from "./world.mjs";

const store = new URL("../teamlead-v2/store.mjs", import.meta.url).href;
const folder = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "teamlead-store-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe("state on disk", { concurrency: 4 }, () => {
  test("processes that share a lock never overlap, even when some are killed while holding it", async (t) => {
    const dir = folder(t);
    const script = `
      import fs from "node:fs";
      import { locked } from ${JSON.stringify(store)};
      const [file, lock, rounds, die] = process.argv.slice(1);
      for (let round = 0; round < Number(rounds); round++)
        await locked(lock, async () => {
          const value = Number(fs.readFileSync(file, "utf8"));
          if (die) process.kill(process.pid, "SIGKILL");
          await new Promise((done) => setTimeout(done, Math.random() * 3));
          fs.writeFileSync(file, String(value + 1));
        });`;
    const file = join(dir, "count");
    fs.writeFileSync(file, "0");
    const run = (...args) =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, file, join(dir, "x/.lock"), ...args]);
    const workers = Array.from({ length: 8 }, () => run("25"));
    const victims = Array.from({ length: 4 }, () => run("1", "die").catch(() => {}));
    await Promise.all([...workers, ...victims]);
    assert.equal(fs.readFileSync(file, "utf8"), "200");
    assert.deepEqual(fs.readdirSync(join(dir, "x")), [], "nothing is left behind");
  });

  test("a lock that someone holds makes others wait and then say who", async (t) => {
    const lock = join(folder(t), ".lock");
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"]);
    t.after(() => holder.kill());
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
    fs.symlinkSync(w.dir, join(x.root, ".teamlead"));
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
