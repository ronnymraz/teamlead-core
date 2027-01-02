// CI partitions registrations, including generated tests. Repeat the partition for
// any cases beyond the timing sample. Local and nested tests keep Node's defaults.
import assert from "node:assert/strict";
import { describe as suite, test as register } from "node:test";

const shard = process.env.TEAMLEAD_TEST_SHARD;
if (shard !== undefined) assert(/^(macos|windows):[01]*1[01]*$/.test(shard));
const [os, mask] = (shard ?? "").split(":");

let index = 0;
function selected(...args) {
  if (mask[index++ % mask.length] === "1") return register(...args);
}
function serial(name, options, body) {
  if (typeof options === "function") return suite(name, { concurrency: 1 }, options);
  return suite(name, { ...options, concurrency: 1 }, body);
}

export const test = mask && mask !== "1" ? selected : register;
export const describe = os === "windows" ? serial : suite;
