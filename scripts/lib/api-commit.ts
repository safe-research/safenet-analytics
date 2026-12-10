// Commits staged changes through GitHub's Git Data API instead of git push, so GitHub signs the
// commit (commits a GitHub App or GITHUB_TOKEN creates through the API, without their own author
// or signature, are signed by GitHub and show as Verified). Required because the repositories
// enforce signed commits. Used by scripts/commit-staged.ts.

export interface StagedEntry {
  path: string;
  /** The file's mode: the new one, or for a deletion the one it had (GitHub rejects 000000). */
  mode: string;
  /** Blob in the checkout's commit (what the change was made against); null: the file was added. */
  base: string | null;
  /** Blob staged; null: the file is deleted. */
  sha: string | null;
  /** Contents of the staged blob; null: the file is deleted. */
  contents: Buffer | null;
}

export type GitHubRequest = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: any }>;

/** Modes the tree API accepts. */
export const TREE_MODES = new Set(["100644", "100755", "040000", "160000", "120000"]);

const NO_BLOB = /^0+$/;

/** Parses `git diff --cached --raw --no-renames --no-abbrev -z`: ":old new oldsha newsha S\0path\0" per file. */
export function parseRawDiff(out: string): Omit<StagedEntry, "contents">[] {
  const parts = out.split("\0");
  const result = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    if (!meta) break;
    const [oldMode, newMode, oldSha, newSha, status] = meta.slice(1).split(" ");
    const deleted = status === "D";
    result.push({
      path: parts[i + 1],
      mode: deleted ? oldMode : newMode,
      base: NO_BLOB.test(oldSha) ? null : oldSha,
      sha: deleted ? null : newSha,
    });
  }
  return result;
}

export interface CommitOptions {
  repo: string;
  branch: string;
  message: string;
  entries: StagedEntry[];
  /** The commit the staged changes were made against (the checkout's HEAD); absent: an unborn branch. */
  baseCommit?: string;
  /** Point the branch at a commit on top of this one, replacing what the branch held (force). */
  createFrom?: string;
  attempts?: number;
}

export interface CommitResult {
  sha: string;
  verified: boolean;
  attempts: number;
}

export class ConflictError extends Error {}

/**
 * Commits `entries` on top of the branch's current head and moves the branch there, fast-forward
 * only. If the branch moved since `baseCommit` (another job pushed), it applies the entries on top
 * of the new head, like `git pull --rebase && git push`, but only when none of the staged paths
 * changed there meanwhile; otherwise it throws a ConflictError, as a rebase would stop with a
 * conflict. Returns null when nothing changes.
 */
export async function commitEntries(request: GitHubRequest, opts: CommitOptions): Promise<CommitResult | null> {
  const { repo, branch, message, entries, baseCommit, createFrom, attempts = 5 } = opts;
  if (entries.length === 0) return null;
  for (const e of entries) if (!TREE_MODES.has(e.mode)) throw new Error(`${e.path}: unsupported mode ${e.mode}`);

  const blobs = new Map<string, string>();
  for (const e of entries) {
    if (e.contents === null) continue;
    const r = await expect(request("POST", `/repos/${repo}/git/blobs`, { content: e.contents.toString("base64"), encoding: "base64" }), 201, `upload ${e.path}`);
    blobs.set(e.path, r.sha);
  }

  let rejected: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const parent = createFrom ?? (await branchHead(request, repo, branch));
    const baseTree = parent ? (await expect(request("GET", `/repos/${repo}/git/commits/${parent}`), 200, `read ${parent}`)).tree.sha as string : undefined;
    if (!createFrom && parent !== baseCommit) await requireUnchanged(request, repo, branch, baseTree, entries);

    const tree = entries
      // Deleting from an empty tree: nothing to delete.
      .filter((e) => e.contents !== null || baseTree)
      .map((e) => ({ path: e.path, mode: e.mode, type: "blob", sha: e.contents === null ? null : blobs.get(e.path) }));
    const newTree = (await expect(request("POST", `/repos/${repo}/git/trees`, { ...(baseTree ? { base_tree: baseTree } : {}), tree }), 201, "create tree")).sha as string;
    if (newTree === baseTree && !createFrom) return null;

    const commit = await expect(request("POST", `/repos/${repo}/git/commits`, { message, tree: newTree, parents: parent ? [parent] : [] }), 201, "create commit");
    const result = { sha: commit.sha as string, verified: commit.verification?.verified === true, attempts: attempt };

    if (createFrom) {
      const created = await request("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: result.sha });
      if (created.status === 201) return result;
      await expect(request("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha: result.sha, force: true }), 200, `move ${branch}`);
      return result;
    }
    const moved = parent
      ? await request("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha: result.sha, force: false })
      : await request("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: result.sha });
    if (moved.status === 200 || moved.status === 201) return result;
    // 409/422: not a fast-forward, or the branch was created meanwhile. Anything else is an error.
    if (moved.status !== 409 && moved.status !== 422) throw new Error(`update ${branch}: HTTP ${moved.status} ${JSON.stringify(moved.data)}`);
    rejected = moved.data;
  }
  throw new Error(`update ${branch}: rejected ${attempts} times, last with ${JSON.stringify(rejected)}`);
}

/** Throws a ConflictError if a staged path differs on the branch from the checkout's version (and from the staged one). */
async function requireUnchanged(request: GitHubRequest, repo: string, branch: string, tree: string | undefined, entries: StagedEntry[]) {
  const current = new Map<string, string>();
  if (tree) {
    const t = await expect(request("GET", `/repos/${repo}/git/trees/${tree}?recursive=1`), 200, `read tree of ${branch}`);
    if (t.truncated) throw new Error(`tree of ${branch} is too large to check for conflicts`);
    for (const item of t.tree) if (item.type === "blob") current.set(item.path, item.sha);
  }
  const conflicts = entries.filter((e) => {
    const now = current.get(e.path) ?? null;
    return now !== e.base && now !== e.sha;
  });
  if (conflicts.length) {
    throw new ConflictError(`${branch} changed ${conflicts.map((e) => e.path).join(", ")} since the checkout; not overwriting it`);
  }
}

async function branchHead(request: GitHubRequest, repo: string, branch: string): Promise<string | undefined> {
  const r = await request("GET", `/repos/${repo}/git/ref/heads/${branch}`);
  if (r.status === 404) return undefined;
  if (r.status !== 200) throw new Error(`read ${branch}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  return r.data.object.sha;
}

async function expect(response: Promise<{ status: number; data: any }>, status: number, what: string) {
  const r = await response;
  if (r.status !== status) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}
