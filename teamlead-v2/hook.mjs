import fs from "node:fs";
import { hook } from "./recovery.mjs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
console.log(
  JSON.stringify(
    hook(input, { T3CODE_THREAD_ID: process.env.T3CODE_THREAD_ID, TEAMLEAD_HOOK: process.argv[2] }),
  ),
);
