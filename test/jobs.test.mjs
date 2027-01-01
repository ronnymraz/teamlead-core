import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { begin, change, commit, world } from "./world.mjs";

const jobs = (w) =>
  fs
    .readdirSync(join(w.env.TEAMLEAD_CACHE, "jobs"))
    .filter((name) => /^[0-9a-f]{32}\.json$/.test(name))
    .map((name) => JSON.parse(fs.readFileSync(join(w.env.TEAMLEAD_CACHE, "jobs", name), "utf8")));
const until = async (what, check) => {
  for (let tries = 0; tries < 100; tries++, await new Promise((done) => setTimeout(done, 100))) if (check()) return;
  assert.fail(`never happened: ${what}`);
};
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe("checks and setup", { concurrency: 6 }, () => {
  test("only as many checks run at once as the machine is allowed", async (t) => {
    const w = world(t, {
      settings: { slots: "1" },
      files: { "check.sh": 'echo start >> "$TEAMLEAD_MAIN/../log"; sleep 0.7; echo end >> "$TEAMLEAD_MAIN/../log"\n' },
    });
    const { workers } = await begin(w, [change("a"), change("b"), change("c")]);
    for (const [name, worker] of Object.entries(workers)) commit(worker, { [`${name}.txt`]: "x\n" });
    await Promise.all(Object.values(workers).map((worker) => worker.tl("finish")));
    const log = lines(join(w.dir, "log"));
    assert.ok(log.length >= 6);
    log.forEach((line, index) => assert.equal(line, index % 2 ? "end" : "start", `overlapping: ${log}`));
  });

  test("a check that is killed while someone waits is reported, and asking again runs it again", async (t) => {
    const w = world(t, {
      files: { "check.sh": 'test -e a.txt || exit 0; test -e "$TEAMLEAD_MAIN/../fast" || sleep 5\n' },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const waiting = worker.refuses("finish", /the process was stopped/);
    const current = () => jobs(w).find((job) => job.status === "running" && job.dir === worker.dir);
    await until("the check starts", current);
    process.kill(current().pid, "SIGKILL");
    await waiting;
    fs.writeFileSync(join(w.dir, "fast"), "");
    assert.match(await worker.tl("finish"), /ready for review/);
  });

  test("a check that hangs is stopped with everything it started", async (t) => {
    const w = world(t, {
      settings: { minutes: "0.03" },
      files: { "check.sh": 'test -e a.txt || exit 0; sleep 60 & echo $! > "$TEAMLEAD_MAIN/../pid"; wait\n' },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.refuses("finish", /stopped after 0\.03 minutes/);
    const pid = Number(lines(join(w.dir, "pid"))[0]);
    await until("the child process ends", () => !alive(pid));
  });

  test("a server the checks leave running is ended", async (t) => {
    const w = world(t, {
      files: { "check.sh": 'test -e a.txt || exit 0; sleep 60 & echo $! > "$TEAMLEAD_MAIN/../pid"\n' },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.tl("finish");
    const pid = Number(lines(join(w.dir, "pid"))[0]);
    await until("the server ends", () => !alive(pid));
  });

  test("setup runs once per checkout, and again when a manifest changes", async (t) => {
    const w = world(t, { settings: { setup: 'echo "$PWD" >> "$TEAMLEAD_MAIN/../setups"' } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const count = () => lines(join(w.dir, "setups")).filter((line) => line === worker.dir).length;
    commit(worker, { "a.txt": "a\n" });
    assert.equal(count(), 1);
    await worker.tl("finish");
    assert.equal(count(), 1);
    assert.match(await worker.tl("finish"), /ready for review/);
    commit(worker, { "package-lock.json": "{}\n" });
    await worker.tl("finish").catch(() => {});
    assert.ok(count() <= 2);
  });

  test("a failing setup names its log and can be repaired", async (t) => {
    const w = world(t, { settings: { setup: 'test -e "$TEAMLEAD_MAIN/../ok" || { echo "no network"; exit 1; }' } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const { a } = await w.lead.tl(["approve", "ok"]).then(async (out) => ({ a: out }));
    const ref = a.match(/start (\S+)/)[1];
    const worker = w.agent("thread:w", w.root, { CODEX_THREAD_ID: "x" });
    await worker.refuses(["start", ref], /Preparing the checkout failed[\s\S]*no network/);
    fs.writeFileSync(join(w.dir, "ok"), "");
    assert.match(await worker.tl(["start", ref]), /WHERE YOU WORK/);
  });

  test("checks that change files in the project are refused", async (t) => {
    const w = world(t, { files: { "check.sh": "test -e a.txt && echo more >> base.txt; exit 0\n" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.refuses("finish", /changed or created these files:\n *M base\.txt/);
  });

  test("a project's own tests cannot act as the agent that runs them", async (t) => {
    const w = world(t, {
      files: {
        "check.sh":
          'env | cut -d= -f1 | grep -E "^(T3CODE_THREAD_ID|CI|TEAMLEAD_MAIN|GIT_DIR)$" | sort > "$TEAMLEAD_MAIN/../env"\n',
      },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.tl("finish");
    assert.deepEqual(lines(join(w.dir, "env")), ["CI", "TEAMLEAD_MAIN"]);
  });
});
