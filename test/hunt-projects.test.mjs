// Problems found by using TeamLead on clones of real projects.
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { begin, calls, change, commit, jobs, pass, until, world } from "./world.mjs";

/** The owner keeps installed packages in an ignored folder, and setup links it into fresh checkouts. */
function linked(t, settings = {}) {
  const w = world(t, {
    files: { ".gitignore": "deps/\n" },
    settings: { setup: 'ln -sfn "$TEAMLEAD_MAIN/deps" deps', check: "sh deps/check.sh", ...settings },
  });
  w.write({ "deps/check.sh": "true\n", "deps/big": "took ten minutes to install\n" });
  return w;
}

test("a folder that setup links from the main checkout is not committed over the owner's own folder", async (t) => {
  const w = linked(t);
  const { workers } = await begin(w, [change("a")]);
  await pass(workers.a, { "a.txt": "a\n" }); // Commits with git add -A, like most agents.
  const out = await w.lead.tl("go");
  assert.match(out, /FINISHED/);
  assert.equal(fs.readFileSync(join(w.root, "deps/big"), "utf8"), "took ten minutes to install\n");
});

test("a folder that setup links from the main checkout does not stop finish or landing", async (t) => {
  const w = linked(t);
  const { workers } = await begin(w, [change("a")]);
  w.write({ "other.txt": "someone else\n" });
  w.git("add", "-A");
  w.git("commit", "-qm", "Move the base branch on, so landing has to check the combination");
  const worker = workers.a;
  commit(worker, { "a.txt": "a\n" });
  if (w.gitIn(worker.dir, "ls-files", "deps")) {
    w.gitIn(worker.dir, "rm", "-q", "--cached", "deps");
    w.gitIn(worker.dir, "commit", "-q", "--amend", "--no-edit");
  }
  const out = await worker.tl("finish");
  assert.match(out, /ready for review/);
  await pass(worker, { "b.txt": "b\n" });
  assert.match(await w.lead.tl("go"), /FINISHED/);
});
