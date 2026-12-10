// Commits what is staged in a git checkout to a branch on GitHub through the API, so the commit
// is signed by GitHub (scripts/lib/api-commit.ts). CI uses it instead of `git commit && git push`,
// which would make unsigned commits that the repository's rules reject.
//
//   node scripts/commit-staged.ts --branch NAME --message MSG [--cwd DIR] [--create-from SHA]
//
// Needs GH_TOKEN (with contents: write) and GITHUB_REPOSITORY. Without --create-from, the commit
// goes on top of the branch's current head on GitHub (retrying if it moves), or starts the branch
// if it does not exist. It fails instead if a staged file changed on the branch since the checkout,
// as a rebase would stop with a conflict. With --create-from, the branch is set to a commit on top
// of SHA, replacing whatever it held. Prints the commit's SHA; prints nothing when nothing is staged.

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { commitEntries, parseRawDiff, type GitHubRequest } from "./lib/api-commit.ts";

const { values: args } = parseArgs({
  options: {
    branch: { type: "string" },
    message: { type: "string" },
    cwd: { type: "string", default: "." },
    "create-from": { type: "string" },
  },
});
const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: api = "https://api.github.com" } = process.env;
if (!args.branch || !args.message) throw new Error("--branch and --message are required");
if (!token || !repo) throw new Error("GH_TOKEN and GITHUB_REPOSITORY are required");

const git = (...a: string[]) => execFileSync("git", ["-C", args.cwd!, ...a], { maxBuffer: 1024 * 1024 * 1024 });
const entries = parseRawDiff(git("diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z").toString("utf8")).map((f) => ({
  ...f,
  contents: f.sha === null ? null : git("cat-file", "blob", f.sha),
}));
// What the staged changes were made against; empty on an unborn branch (a new dune-preview-state).
let baseCommit: string | undefined;
try {
  baseCommit = git("rev-parse", "--verify", "--quiet", "HEAD").toString("utf8").trim() || undefined;
} catch {
  baseCommit = undefined;
}

const request: GitHubRequest = async (method, path, body) => {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};

const result = await commitEntries(request, { repo, branch: args.branch, message: args.message, entries, baseCommit, createFrom: args["create-from"] });
if (result) {
  if (!result.verified) console.error(`::warning::Commit ${result.sha} on ${args.branch} is not signed by GitHub; a signed-commits rule may reject it.`);
  console.log(result.sha);
} else {
  console.error(`Nothing to commit on ${args.branch}.`);
}
