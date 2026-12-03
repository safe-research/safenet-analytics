// Prints the description of a rewards-sync pull request: what the sync added compared with the
// committed data (new roots, period, budget, commission split), what changed and what to check
// (scripts/lib/rewards-sync.ts rewardsSyncBody). Run by .github/workflows/sync-rewards.yml after
// committing the sync, with --base HEAD~1: the data before the sync.
//
//   node scripts/rewards-sync-body.ts [--issue N] [--sync-output FILE [--omit-log]] [--base REF]
//
// --omit-log keeps what the sync output says about the distributor but leaves the log out (shorter).

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { parseArgs } from "node:util";
import { loadValidatorRewards, VALIDATOR_REWARDS_PATH, type ValidatorRewardData } from "../src/validator-rewards.ts";
import { rewardsSyncBody } from "./lib/rewards-sync.ts";

const { values: args } = parseArgs({
  options: {
    issue: { type: "string" },
    "sync-output": { type: "string" },
    "omit-log": { type: "boolean", default: false },
    base: { type: "string", default: "HEAD" },
  },
});

const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const path = relative(git("rev-parse", "--show-toplevel").trim(), VALIDATOR_REWARDS_PATH);
const before = JSON.parse(git("show", `${args.base}:${path}`)) as ValidatorRewardData;
const after = await loadValidatorRewards();
const syncOutput = args["sync-output"] ? await readFile(args["sync-output"], "utf8") : undefined;
// sync-validator-rewards.ts ends with "distributor root = latest" or "distributor root 0x… (latest not set on chain yet)".
const distributor = syncOutput?.match(/distributor root (= latest|0x[0-9a-f]+ \(latest not set on chain yet\))/)?.[1];

process.stdout.write(
  rewardsSyncBody({
    before,
    after,
    issue: args.issue ? Number(args.issue) : undefined,
    onDistributor: distributor === undefined ? null : distributor === "= latest",
    changedFiles: git("diff", "--name-only", args.base, "--", "dune").split("\n").filter(Boolean),
    syncOutput: args["omit-log"] ? undefined : syncOutput,
  }),
);
