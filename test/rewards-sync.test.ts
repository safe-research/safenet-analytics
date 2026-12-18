import assert from "node:assert/strict";
import { test } from "node:test";
import { rewardsSyncBody } from "../scripts/lib/rewards-sync.ts";
import type { ValidatorRewardRoot } from "../src/validator-rewards.ts";

const OLD = `0x${"aa".repeat(32)}`;
const NEW = `0x${"bb".repeat(32)}`;
const root = (until: string, merkle_root: string, token_total: string): ValidatorRewardRoot => ({
  commit: `0x${"07".repeat(32)}`,
  published_at: "2026-12-02T14:51:59.000Z",
  rewards_until: until,
  merkle_root,
  kind: "period",
  token_total,
  sentinel_token_total: "92307692307692307692304",
  unpaid_amount: "483",
  source: "ipfs",
  cid: "bafynew",
  ens_block: 26543151,
});
const prev = root("2026-11-10T00:00:00.000Z", OLD, "4946141620961516425047620");
const next = root("2026-11-24T00:00:00.000Z", NEW, "5169218544038439501970714");
const latest_check = { merkle_root: NEW, addresses: 890, sum_cumulative: "5169218544038439501970714", sum_kyc: "0", token_total: "5169218544038439501970714" };
const split = {
  rewards_until: next.rewards_until,
  split_source: "derived",
  recipients: 853,
  payouts_checked: 883,
  max_diff: "0",
  budget: "192307692307692307692809",
  unpaid: "483",
  stake_rewards: "184911191497201207005739",
  commission: "7396500810491100686587",
  sentinel_grants: "30769230769230769230768",
};

test("the pull request description describes each new root and links the issue", () => {
  const body = rewardsSyncBody({
    before: { roots: [prev] },
    after: { roots: [prev, next], latest_check, split_checks: [split] },
    issue: 22,
    onDistributor: true,
    changedFiles: ["dune/data/validator-rewards.json"],
    syncOutput: "distributor root = latest\n",
  });
  for (const line of [
    "| Period | 2026-11-10 → 2026-11-24 |",
    `| Merkle root | \`${NEW}\` |`,
    "| Set on distributor | yes |",
    "| tokenTotal (cumulative) | 5,169,218.54 SAFE (Sentinels 92,307.69 SAFE), 890 proofs add up to it |",
    "| Period budget | 192,307.69 SAFE: stake rewards 184,911.19 SAFE, commission 7,396.50 SAFE, Sentinel grants 30,769.23 SAFE, unpaid 483 base units |",
    "| Commission split | verified: 883 payouts reproduced (max difference 0 base units), 853 recipients |",
    "- `dune/data/validator-rewards.json`",
    "distributor root = latest",
    "Closes #22. Synced by `.github/workflows/sync-rewards.yml`.",
  ])
    assert.ok(body.includes(line), line);
  assert.equal((body.match(/\| Period \|/g) ?? []).length, 1, "only the new root");
});

test("without a derived split, the description says so", () => {
  const body = rewardsSyncBody({ before: { roots: [prev] }, after: { roots: [prev, next], latest_check, split_checks: [] }, onDistributor: false, changedFiles: [] });
  assert.match(body, /\| Commission split \| \*\*not derivable\*\*/);
  assert.match(body, /\| Set on distributor \| \*\*not yet\*\*/);
  assert.doesNotMatch(body, /Closes #/);
  assert.doesNotMatch(body, /Sync output/);
});

test("Aegis periods are two weeks, the first one after the gap week following Beta", () => {
  const beta = root("2026-10-06T00:00:00.000Z", `0x${"01".repeat(32)}`, "4499987774807670271201970");
  const first = root("2026-10-27T00:00:00.000Z", `0x${"02".repeat(32)}`, "4723064697884593348124545");
  const second = root("2026-11-10T00:00:00.000Z", `0x${"03".repeat(32)}`, "4946141620961516425047620");
  const body = rewardsSyncBody({
    before: { roots: [beta] },
    after: { roots: [beta, first, second], latest_check: { ...latest_check, merkle_root: second.merkle_root }, split_checks: [] },
    onDistributor: null,
    changedFiles: [],
  });
  assert.ok(body.includes("| Period | 2026-10-13 → 2026-10-27 |"), body);
  assert.ok(body.includes("| Period | 2026-10-27 → 2026-11-10 |"));
});
