// Check both the proposed merge and everything the PR introduced on its branch.
import { appendFileSync } from "node:fs";
import { docsOnly } from "../teamlead-v2/docs.mjs";
import { tryGit } from "../teamlead-v2/git.mjs";

const { PR_BASE, PR_HEAD, GITHUB_OUTPUT } = process.env;
const repo = process.cwd();
const merge = tryGit(repo, "rev-list", "-1", "--parents", "HEAD");
const [candidate, base, head, extra] = merge.out.split(" ");
let only = false;
if (!merge.code && !extra && base && head && base === PR_BASE && head === PR_HEAD && docsOnly(repo, base, candidate)) {
  const fork = tryGit(repo, "merge-base", "--all", base, head);
  only = !fork.code && docsOnly(repo, fork.out, head);
}
appendFileSync(GITHUB_OUTPUT, `only=${only}\n`);
console.log(only ? "Documentation only. Skipping npm test." : "Running the full suite.");
