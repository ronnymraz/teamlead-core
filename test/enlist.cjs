// Every Node process of a test loads this through NODE_OPTIONS. It notes the process, so that the end of the test can
// stop what still runs in the background.
const fs = require("node:fs");
const { join } = require("node:path");

const folder = process.env.TEST_PROCESSES;
const note = join(folder, String(process.pid));
try {
  fs.writeFileSync(note, "");
} catch {
  process.exit(1); // The test has ended and its folder is gone.
}
process.on("exit", () => fs.rmSync(note, { force: true }));
if (fs.existsSync(join(folder, "closed"))) process.exit(1); // The test is ending.
