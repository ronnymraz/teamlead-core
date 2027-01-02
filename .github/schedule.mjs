import assert from "node:assert/strict";

// Approximate seconds from Actions run 53297120291. A number schedules the whole file.
// Arrays split files using test/suite.mjs, in registration order (including generated cases).
// Windows TAP measured serial cases. Divide concurrent macOS case times by suite concurrency.
// Only the balance depends on these estimates. New files and cases need no entry here.
const windows = {
  commands: 32,
  config: 254,
  docs: [9, 35, 130, 101, 113, 66, 51, 139, 107, 31, 20, 23, 38, 38, 34, 10],
  flow: [
    80, 87, 26, 36, 25, 111, 34, 28, 42, 17, 46, 89, 56, 32, 36, 23, 25, 58, 46, 17, 49, 85, 60, 27, 42, 18, 45, 47, 53,
    20, 55, 29, 25, 68, 65, 44, 31, 61, 58, 88, 43, 44, 45, 27, 4, 21, 53, 34, 26, 47, 28, 19, 28, 32, 67, 236, 164, 92,
    137, 49, 105, 39, 141, 61, 83, 115, 66, 18, 53, 94, 35, 71, 49, 36, 72, 48, 60, 38,
  ],
  grok: [210, 2, 88, 10, 7, 5, 49, 3, 7, 51, 15, 56, 8, 32, 87, 4, 4],
  install: 17,
  jobs: [
    103, 41, 23, 10, 32, 148, 98, 40, 100, 29, 93, 130, 42, 28, 46, 32, 42, 149, 169, 90, 89, 149, 167, 24, 1, 33, 76,
    132, 58, 3, 64, 35, 64, 6, 95, 54,
  ],
  land: [
    99, 74, 49, 150, 101, 50, 99, 62, 78, 61, 109, 48, 139, 59, 60, 105, 95, 19, 108, 106, 93, 57, 98, 145, 90, 179,
    108, 70, 152, 64, 60, 48, 44, 44, 75, 99, 73, 61, 97, 130, 307, 352, 228, 77, 164, 157, 96,
  ],
  lead: [
    2, 4, 57, 2, 5, 36, 46, 112, 91, 24, 71, 100, 107, 106, 1, 3, 26, 28, 56, 4, 4, 25, 44, 87, 27, 17, 69, 85, 87, 51,
    44, 30, 113, 5, 6, 5, 55, 5, 5, 60, 42, 41, 214, 134, 164, 69, 49, 7, 47, 2, 2, 1, 129, 7, 4, 89, 26, 3, 3,
  ],
  pulls: [
    137, 74, 100, 106, 154, 134, 87, 74, 174, 137, 208, 147, 113, 47, 210, 124, 95, 123, 198, 59, 111, 204, 104, 62,
    167, 135, 262, 192, 178, 110, 107, 109, 97, 120, 168, 129, 133, 138, 256, 193, 315, 356, 431, 72, 130, 72, 145, 147,
    80, 54, 100, 66, 82, 138, 112, 57, 75, 137, 139, 112, 119, 87, 125, 164, 163, 110, 169, 92, 112, 310, 124, 81, 67,
    132, 85, 115, 67, 58, 69, 70, 123, 77, 120, 76, 98, 109, 87, 63, 187, 135, 130, 104, 113, 45, 69, 68, 115, 73, 53,
    46, 58, 86, 95, 93, 107, 82, 111, 171, 209, 87, 204, 91, 103, 160, 118, 62, 57, 83, 128,
  ],
  recover: 143,
  store: 18,
  "windows-jobs": [26, 36, 124, 88, 50, 41, 78, 41, 23, 5, 4, 15],
  "windows-paths": 218,
  world: 343,
};

const macos = {
  commands: 21,
  config: 68,
  docs: 103,
  flow: [
    6, 6, 3, 5, 2, 4, 2, 3, 3, 2, 3, 7, 4, 2, 3, 4, 4, 4, 2, 2, 5, 6, 3, 2, 4, 4, 4, 4, 4, 3, 6, 2, 3, 5, 3, 3, 6, 6, 4,
    10, 6, 10, 6, 5, 2, 6, 7, 8, 6, 5, 5, 6, 2, 2, 10, 17, 19, 16, 16, 7, 11, 7, 11, 10, 9, 6, 7, 3, 10, 7, 4, 8, 5, 6,
    8, 6, 8, 6,
  ],
  grok: 91,
  install: 37,
  jobs: 198,
  land: [
    14, 16, 7, 13, 10, 10, 9, 8, 9, 7, 10, 8, 14, 5, 6, 8, 9, 5, 8, 8, 5, 5, 5, 11, 6, 10, 9, 6, 14, 6, 6, 6, 6, 8, 11,
    14, 6, 7, 6, 10, 20, 18, 15, 10, 11, 10, 9,
  ],
  lead: 313,
  pulls: [
    12, 10, 12, 13, 17, 10, 9, 9, 16, 11, 14, 11, 9, 8, 12, 6, 4, 6, 7, 5, 4, 5, 4, 3, 6, 5, 8, 7, 8, 6, 7, 4, 2, 6, 6,
    5, 4, 5, 12, 10, 11, 11, 14, 5, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 3, 3, 3, 4, 4, 4, 2, 3, 3, 4, 4, 5, 6, 9, 2, 3,
    1, 2, 2, 4, 3, 2, 2, 2, 3, 3, 3, 3, 3, 3, 4, 3, 5, 4, 2, 3, 4, 3, 3, 3, 3, 3, 2, 2, 2, 3, 4, 4, 3, 2, 3, 6, 7, 5, 6,
    4, 4, 6, 4, 3, 2, 2, 3,
  ],
  recover: 67,
  store: 11,
  "windows-jobs": 189,
  "windows-paths": 199,
  world: 49,
};

export function schedule(files, os, count) {
  assert(os === "windows" || os === "macos");
  assert(Number.isSafeInteger(count) && count >= 1);
  const times = os === "windows" ? windows : macos;
  // Four simultaneous chains of Git and PowerShell jobs contended on hosted Windows.
  const parallel = 3;

  // Give the next longest case to the least loaded process across all runners.
  // Group its cases by file so each process pays for the file's setup just once.
  assert(files.length, "No test files found");
  const work = files.flatMap((file) => {
    const name = file.slice(0, -".test.mjs".length);
    const estimate = Object.hasOwn(times, name) ? times[name] : 60;
    const cases = Array.isArray(estimate) ? estimate : [estimate];
    assert(cases.length, `Empty timings for ${file}`);
    return cases.map((seconds, index) => ({ file, seconds, index, size: cases.length }));
  });
  const lanes = Array.from({ length: count * parallel }, () => ({ seconds: 0, files: new Map() }));
  for (const { file, seconds, index, size } of work.sort((a, b) => b.seconds - a.seconds)) {
    const lane = lanes.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
    lane.seconds += seconds;
    if (!lane.files.has(file)) lane.files.set(file, Array(size).fill(0));
    lane.files.get(file)[index] = 1;
  }

  return Array.from({ length: count }, (_, i) => lanes.slice(i * parallel, (i + 1) * parallel));
}
