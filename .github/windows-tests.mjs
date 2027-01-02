// Keep the documented local rerun command: node .github/windows-tests.mjs 3 16.
process.argv.splice(2, 0, "windows");
await import("./tests.mjs");
