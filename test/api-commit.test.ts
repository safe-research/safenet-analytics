import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commitEntries, ConflictError, parseRawDiff, TREE_MODES, type GitHubRequest, type StagedEntry } from "../scripts/lib/api-commit.ts";

const REPO = "org/repo";

// A fake Git Data API: refs map to commits, commits to trees, trees to path → blob. moveOnce moves a
// branch just before our first ref update, as another job would, and answers with `status`.
function fakeGitHub(opts: { heads?: Record<string, string>; moveOnce?: { branch: string; to: string; status?: number } } = {}) {
  const heads = new Map(Object.entries(opts.heads ?? {}));
  const commits = new Map<string, { tree: string; parents: string[]; message: string }>([["c0", { tree: "t0", parents: [], message: "init" }]]);
  const trees = new Map<string, Map<string, string>>([["t0", new Map([["keep.txt", "b-keep"], ["old.txt", "b-old"]])]]);
  const blobs = new Map<string, string>();
  let moveOnce = opts.moveOnce;
  const calls: string[] = [];
  let n = 0;
  const request: GitHubRequest = async (method, path, body: any) => {
    calls.push(`${method} ${path.replace(`/repos/${REPO}`, "")}`);
    const p = path.replace(`/repos/${REPO}/git/`, "");
    if (method === "POST" && p === "blobs") {
      const sha = `b${++n}`;
      blobs.set(sha, Buffer.from(body.content, "base64").toString("latin1"));
      return { status: 201, data: { sha } };
    }
    if (method === "GET" && p.startsWith("ref/heads/")) {
      const sha = heads.get(p.slice("ref/heads/".length));
      return sha ? { status: 200, data: { object: { sha } } } : { status: 404, data: { message: "Not Found" } };
    }
    if (method === "GET" && p.startsWith("commits/")) return { status: 200, data: { tree: { sha: commits.get(p.slice(8))!.tree } } };
    if (method === "GET" && p.startsWith("trees/")) {
      const t = trees.get(p.slice("trees/".length).replace("?recursive=1", ""))!;
      return { status: 200, data: { truncated: false, tree: [...t].map(([path, sha]) => ({ path, type: "blob", sha })) } };
    }
    if (method === "POST" && p === "trees") {
      // Like GitHub: every entry needs a supported mode, also deletions (sha: null).
      const bad = body.tree.find((e: { mode: string }) => !TREE_MODES.has(e.mode));
      if (bad) return { status: 422, data: { message: `tree.mode ${bad.mode} is invalid` } };
      const files = new Map(body.base_tree ? trees.get(body.base_tree) : []);
      for (const e of body.tree) e.sha === null ? files.delete(e.path) : files.set(e.path, e.sha);
      const existing = [...trees].find(([, t]) => JSON.stringify([...t].sort()) === JSON.stringify([...files].sort()));
      if (existing) return { status: 201, data: { sha: existing[0] } };
      const sha = `t${++n}`;
      trees.set(sha, files);
      return { status: 201, data: { sha } };
    }
    if (method === "POST" && p === "commits") {
      const sha = `c${++n}`;
      commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message });
      return { status: 201, data: { sha, verification: { verified: true } } };
    }
    if (method === "POST" && p === "refs") {
      const branch = body.ref.slice("refs/heads/".length);
      if (heads.has(branch)) return { status: 422, data: { message: "Reference already exists" } };
      heads.set(branch, body.sha);
      return { status: 201, data: {} };
    }
    if (method === "PATCH" && p.startsWith("refs/heads/")) {
      const branch = p.slice("refs/heads/".length);
      let status = 422;
      if (moveOnce?.branch === branch) {
        heads.set(branch, moveOnce.to);
        status = moveOnce.status ?? 422;
        moveOnce = undefined;
      }
      if (!body.force && commits.get(body.sha)!.parents[0] !== heads.get(branch)) return { status, data: { message: "Update is not a fast forward" } };
      heads.set(branch, body.sha);
      return { status: 200, data: {} };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const files = (branch: string) => {
    const tree = trees.get(commits.get(heads.get(branch)!)!.tree)!;
    return Object.fromEntries([...tree].map(([path, blob]) => [path, blobs.get(blob) ?? blob]));
  };
  return { request, heads, commits, trees, calls, files };
}

// `base`: the blob the checkout had at the path (null: new file).
const add = (path: string, text: string | Buffer, base: string | null = null): StagedEntry => ({ path, mode: "100644", base, sha: `local-${path}`, contents: Buffer.from(text) });
const del = (path: string, base: string): StagedEntry => ({ path, mode: "100644", base, sha: null, contents: null });
const sha = (c: string) => c.repeat(40);

test("parses git's raw diff; a deletion keeps the file's mode, an addition has no base", () => {
  const out = `:100644 100644 ${sha("a")} ${sha("b")} M\0dune/state.json\0:000000 100644 ${sha("0")} ${sha("c")} A\0shots/a b.png\0:100755 000000 ${sha("d")} ${sha("0")} D\0old.sh\0`;
  assert.deepEqual(parseRawDiff(out), [
    { path: "dune/state.json", mode: "100644", base: sha("a"), sha: sha("b") },
    { path: "shots/a b.png", mode: "100644", base: null, sha: sha("c") },
    { path: "old.sh", mode: "100755", base: sha("d"), sha: null },
  ]);
  assert.deepEqual(parseRawDiff(""), []);
});

test("commits staged additions and deletions on top of the branch head, keeping other files", async () => {
  const gh = fakeGitHub({ heads: { main: "c0" } });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const r = await commitEntries(gh.request, { repo: REPO, branch: "main", message: "Record state", entries: [add("state.json", "{}"), add("a.png", png), del("old.txt", "b-old")], baseCommit: "c0" });
  assert.ok(r);
  assert.equal(r.verified, true);
  assert.equal(r.attempts, 1);
  assert.equal(gh.heads.get("main"), r.sha);
  assert.deepEqual(gh.commits.get(r.sha)!.parents, ["c0"]);
  assert.deepEqual(gh.files("main"), { "keep.txt": "b-keep", "state.json": "{}", "a.png": png.toString("latin1") });
});

test("refuses a mode GitHub rejects before uploading anything", async () => {
  const gh = fakeGitHub({ heads: { main: "c0" } });
  await assert.rejects(commitEntries(gh.request, { repo: REPO, branch: "main", message: "m", entries: [{ ...del("old.txt", "b-old"), mode: "000000" }], baseCommit: "c0" }), /unsupported mode 000000/);
  assert.deepEqual(gh.calls, []);
});

for (const status of [422, 409]) test(`when the branch moved meanwhile (HTTP ${status}), commits again on top of the new head`, async () => {
  const moved = fakeGitHub({ heads: { main: "c0" }, moveOnce: { branch: "main", to: "c-other", status } });
  // Another job commits other.txt on main between our read of the head and our ref update.
  moved.commits.set("c-other", { tree: "t-other", parents: ["c0"], message: "other" });
  moved.trees.set("t-other", new Map([["keep.txt", "b-keep"], ["old.txt", "b-old"], ["other.txt", "b-other"]]));

  const r = await commitEntries(moved.request, { repo: REPO, branch: "main", message: "Record state", entries: [add("state.json", "{}")], baseCommit: "c0" });
  assert.ok(r);
  assert.equal(r.attempts, 2);
  assert.deepEqual(moved.commits.get(r.sha)!.parents, ["c-other"]);
  assert.equal(moved.files("main")["other.txt"], "b-other");
  assert.equal(moved.files("main")["state.json"], "{}");
  // The blob is uploaded once, not per attempt.
  assert.equal(moved.calls.filter((c) => c === "POST /git/blobs").length, 1);
});

test("does not overwrite a staged file that changed on the branch since the checkout", async () => {
  // Cleanup checked out c0 and deletes old.txt; meanwhile a preview of the same track rewrote it.
  const gh = fakeGitHub({ heads: { main: "c-redeployed" } });
  gh.commits.set("c-redeployed", { tree: "t-redeployed", parents: ["c0"], message: "redeploy" });
  gh.trees.set("t-redeployed", new Map([["keep.txt", "b-keep"], ["old.txt", "b-new"]]));
  await assert.rejects(commitEntries(gh.request, { repo: REPO, branch: "main", message: "Clean up", entries: [del("old.txt", "b-old")], baseCommit: "c0" }), ConflictError);
  assert.equal(gh.heads.get("main"), "c-redeployed");
  // A file added since an unborn checkout conflicts too.
  await assert.rejects(commitEntries(gh.request, { repo: REPO, branch: "main", message: "Preview", entries: [add("old.txt", "x")] }), /changed old.txt/);
});

test("gives up with the rejection when the branch keeps moving", async () => {
  const gh = fakeGitHub({ heads: { main: "c0" } });
  const request: GitHubRequest = async (method, path, body) =>
    method === "PATCH" ? { status: 422, data: { message: "Repository rule violations found" } } : gh.request(method, path, body);
  await assert.rejects(commitEntries(request, { repo: REPO, branch: "main", message: "m", entries: [add("x", "1")], baseCommit: "c0", attempts: 3 }), /rejected 3 times.*Repository rule violations/);
});

test("starts a branch that does not exist yet, without parents", async () => {
  const gh = fakeGitHub();
  const r = await commitEntries(gh.request, { repo: REPO, branch: "dune-preview-state", message: "Preview", entries: [add("previews/pr-1.json", "{}"), del("gone.json", "b-gone")] });
  assert.ok(r);
  assert.deepEqual(gh.commits.get(r.sha)!.parents, []);
  assert.deepEqual(gh.files("dune-preview-state"), { "previews/pr-1.json": "{}" });
});

test("--create-from replaces an existing branch with a commit on top of the given commit", async () => {
  const gh = fakeGitHub({ heads: { "rewards-sync/x": "c-stale" } });
  gh.commits.set("c-stale", { tree: "t0", parents: ["c0"], message: "stale" });
  const r = await commitEntries(gh.request, { repo: REPO, branch: "rewards-sync/x", message: "Sync", entries: [add("dune/data.json", "[]")], createFrom: "c0" });
  assert.ok(r);
  assert.equal(gh.heads.get("rewards-sync/x"), r.sha);
  assert.deepEqual(gh.commits.get(r.sha)!.parents, ["c0"]);
  assert.ok(gh.calls.includes("PATCH /git/refs/heads/rewards-sync/x"));
});

test("nothing staged, or nothing different from the head: no commit", async () => {
  const gh = fakeGitHub({ heads: { main: "c0" } });
  assert.equal(await commitEntries(gh.request, { repo: REPO, branch: "main", message: "m", entries: [] }), null);
  assert.deepEqual(gh.calls, []);
  gh.trees.get("t0")!.set("same.txt", "b1"); // the first uploaded blob gets sha b1
  assert.equal(await commitEntries(gh.request, { repo: REPO, branch: "main", message: "m", entries: [add("same.txt", "x", "b1")], baseCommit: "c0" }), null);
  assert.equal(gh.heads.get("main"), "c0");
});

test("reads entries from a real git index (staged additions, modifications, deletions)", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-commit-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "b.txt"), "b");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(dir, "a.txt"), "a2");
    writeFileSync(join(dir, "c d.txt"), "c");
    git("rm", "-q", "b.txt");
    git("add", "-A");
    const entries = parseRawDiff(git("diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z"));
    const blob = (path: string) => git("rev-parse", `HEAD:${path}`).trim();
    assert.deepEqual(
      entries.map((e) => [e.path, e.mode, e.base, e.sha === null ? null : git("cat-file", "blob", e.sha)]),
      [["a.txt", "100644", blob("a.txt"), "a2"], ["b.txt", "100644", blob("b.txt"), null], ["c d.txt", "100644", null, "c"]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
