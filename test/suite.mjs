// Each file runs in its own process. Register cases round-robin, including cases generated in loops.
// Local runs and nested test commands in the sandbox keep the normal Node test runner.
import assert from "node:assert/strict";
import { describe as suite, test as register } from "node:test";

const shard = process.env.TEAMLEAD_TEST_SHARD;
const [number, total] = (shard ?? "0/1").split("/").map(Number);
assert(Number.isSafeInteger(number) && Number.isSafeInteger(total) && number >= 0 && number < total);

let index = 0;
function selected(...args) {
  if (index++ % total === number) return register(...args);
}
function serial(name, options, body) {
  if (typeof options === "function") return suite(name, { concurrency: 1 }, options);
  return suite(name, { ...options, concurrency: 1 }, body);
}

export const test = shard ? selected : register;
export const describe = shard ? serial : suite;
