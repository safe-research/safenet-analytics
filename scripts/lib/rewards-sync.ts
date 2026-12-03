// A reward period that is set on the SAFE distributor but not synced into dune/data yet
// (docs/metrics/staking.md, Validation → Realized APR; docs/metrics/sentinels.md#verification).
//
// Every distribution moves the distributor's merkleRoot() (and the ENS pin) ahead of the committed
// rewards data until someone merges the rewards-sync/* pull request that .github/workflows/sync-rewards.yml
// prepares. The verifications report that gap as a warning, not an issue, while it is young: ENS pins
// the distributor's root (the two sources agree), the root is not among the committed roots (a newer
// one, not an older one set again) and its MerkelRootUpdated event is at most PENDING_SYNC_GRACE_DAYS
// old. After that it is an issue again, so a broken sync or a forgotten pull request does not go
// unnoticed. Checks of live chain data (claims) use the pending root's published proofs meanwhile.

import { txUrl } from "../../src/links.ts";
import { contenthashHistory, fetchRewardsDb, type RewardsProof } from "../../src/rewards-ipfs.ts";
import { EVENTS, REWARDS_DISTRIBUTOR } from "../../src/safenet.ts";
import { AEGIS_REWARDS_START, aegisPeriodOf, type ValidatorRewardData } from "../../src/validator-rewards.ts";
import type { Rpc } from "./recount.ts";

export const PENDING_SYNC_GRACE_DAYS = 7;
// Ethereum blocks per day (12 s slots); the log search covers the grace window with a day to spare.
const ETH_BLOCKS_PER_DAY = 7200;

export type PendingSync = { root: string; set_at: string; tx: string; age_days: number };

export async function pendingRewardsSync(
  eth: Pick<Rpc, "getLogs" | "blockTime">,
  {
    onChainRoot,
    ensRoot,
    committedRoots,
    head,
    now = Date.now() / 1000,
  }: { onChainRoot: string; ensRoot: string | undefined; committedRoots: string[]; head: number; now?: number },
): Promise<PendingSync | null> {
  const root = onChainRoot.toLowerCase();
  if (ensRoot?.toLowerCase() !== root) return null;
  if (committedRoots.some((r) => r.toLowerCase() === root)) return null;
  const from = Math.max(REWARDS_DISTRIBUTOR.deployBlock, head - (PENDING_SYNC_GRACE_DAYS + 1) * ETH_BLOCKS_PER_DAY);
  const logs = await eth.getLogs(REWARDS_DISTRIBUTOR.address, [EVENTS.MerkelRootUpdated.topic0], from, head);
  // MerkelRootUpdated(bytes32 oldRoot, bytes32 newRoot): the new root is the second data word.
  const set = logs.findLast((l) => `0x${l.data.slice(66, 130)}`.toLowerCase() === root);
  if (!set) return null;
  const t = await eth.blockTime(set);
  const age_days = (now - t) / 86400;
  if (age_days > PENDING_SYNC_GRACE_DAYS) return null;
  return { root, set_at: new Date(t * 1000).toISOString(), tx: txUrl(1, set.transactionHash) ?? set.transactionHash, age_days: Math.round(age_days * 10) / 10 };
}

export type PendingPublication = PendingSync & { cid: string; proofs: Map<string, RewardsProof> };

// The pending sync with the rewards DB ENS pins (proofs by lowercase address), for verifications that
// do not read ENS themselves. Null if the distributor's root is committed, or not pending as above.
export async function pendingPublication(
  eth: Pick<Rpc, "call" | "getLogs" | "blockTime">,
  { onChainRoot, committedRoots, head, gateway, now }: { onChainRoot: string; committedRoots: string[]; head: number; gateway?: string; now?: number },
): Promise<PendingPublication | null> {
  if (committedRoots.some((r) => r.toLowerCase() === onChainRoot.toLowerCase())) return null;
  const cid = (await contenthashHistory(eth, { fromBlock: REWARDS_DISTRIBUTOR.deployBlock, toBlock: head })).history.at(-1)?.cid;
  if (!cid) return null;
  const db = await fetchRewardsDb(cid, gateway);
  const pending = await pendingRewardsSync(eth, { onChainRoot, ensRoot: db.index.merkleRoot, committedRoots, head, now });
  return pending && { ...pending, cid, proofs: db.proofs };
}

export const pendingSyncWarning = (p: PendingSync) =>
  `distributor root ${p.root} (set ${p.set_at.slice(0, 16).replace("T", " ")} UTC, ${p.tx}) is not synced yet: merge the rewards-sync pull request ` +
  `(pending ${p.age_days} days; an issue after ${PENDING_SYNC_GRACE_DAYS})`;

// ---------------------------------------------------------------------------------------------
// Description of the rewards-sync pull request (the sync workflow prefills it in the compare link)

const SAFE_UNIT = 10n ** 18n;
const safe = (v: string | bigint) => {
  const cents = (BigInt(v) * 100n + SAFE_UNIT / 2n) / SAFE_UNIT;
  return `${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")} SAFE`;
};
const day = (iso: string) => iso.slice(0, 10);
const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const short = (hex: string) => `${hex.slice(0, 10)}…${hex.slice(-4)}`;

// Aegis periods are fixed two weeks (the first starts after the gap week following Beta); a root off
// that grid (verify:rewards-apr reports it) is described from the previous period's end.
const periodStart = (end: string, previousEnd: string | undefined) => {
  if (!previousEnd || end <= AEGIS_REWARDS_START) return previousEnd;
  try {
    return aegisPeriodOf(end, previousEnd).start;
  } catch {
    return previousEnd;
  }
};

export type SyncBodyInput = {
  before: Pick<ValidatorRewardData, "roots">;
  after: Pick<ValidatorRewardData, "roots" | "latest_check" | "split_checks">;
  issue?: number;
  // From the sync output: whether the distributor's merkleRoot() is the latest synced root.
  onDistributor: boolean | null;
  changedFiles: string[];
  syncOutput?: string;
};

export function rewardsSyncBody({ before, after, issue, onDistributor, changedFiles, syncOutput }: SyncBodyInput): string {
  const known = new Set(before.roots.map((r) => r.merkle_root));
  const added = after.roots.filter((r) => !known.has(r.merkle_root));
  const latest = after.roots.at(-1)!;
  const lines: string[] = [];
  lines.push(
    added.length
      ? `Syncs ${added.length === 1 ? "a new reward root" : `${added.length} new reward roots`} published via ENS \`rewards.safenet-gov.eth\` (IPFS) into \`dune/data\`, so the dashboards show ${added.length === 1 ? "it" : "them"} after merge.`
      : "Updates the synced rewards data (no new root: the derived data changed).",
    "",
  );
  for (const r of added) {
    const previousEnd = after.roots.filter((x) => x.kind === "period" && x.rewards_until < r.rewards_until).at(-1)?.rewards_until;
    const start = periodStart(r.rewards_until, previousEnd);
    const split = after.split_checks?.find((c) => c.rewards_until === r.rewards_until);
    const isLatest = r.merkle_root === latest.merkle_root;
    const rows: [string, string][] = [
      [r.kind === "period" ? "Period" : "Reissue", r.kind === "period" ? `${start ? day(start) : "?"} → ${day(r.rewards_until)}` : `of the period ending ${day(r.rewards_until)} (KYC release)`],
      ["Published", `${minute(r.published_at)}${r.commit.startsWith("0x") ? ` · ENS tx [${short(r.commit)}](${txUrl(1, r.commit)})` : ""}`],
      ["Merkle root", `\`${r.merkle_root}\``],
      ["Set on distributor", !isLatest || onDistributor === null ? "see the sync output" : onDistributor ? "yes" : "**not yet**: claims open once it is set"],
    ];
    if (r.cid) rows.push(["Rewards DB", `[${r.cid}](https://ipfs.io/ipfs/${r.cid})${r.ens_block ? ` · ENS block ${r.ens_block}` : ""}`]);
    rows.push([
      "tokenTotal (cumulative)",
      `${safe(r.token_total)}${r.sentinel_token_total ? ` (Sentinels ${safe(r.sentinel_token_total)})` : ""}${isLatest && after.latest_check.merkle_root === r.merkle_root ? `, ${after.latest_check.addresses} proofs ${BigInt(after.latest_check.sum_cumulative) + BigInt(after.latest_check.sum_kyc) === BigInt(r.token_total) ? "add up to it" : "**do not add up to it**"}` : ""}`,
    ]);
    if (r.kind === "period")
      rows.push(
        split
          ? ["Period budget", `${safe(split.budget)}: stake rewards ${safe(split.stake_rewards)}, commission ${safe(split.commission)}, Sentinel grants ${safe(split.sentinel_grants)}, unpaid ${split.unpaid} base units`]
          : ["Period budget", "not derived (see commission split)"],
        [
          "Commission split",
          split
            ? `verified: ${split.payouts_checked} payouts reproduced (max difference ${split.max_diff} base units), ${split.recipients} recipients`
            : "**not derivable**: per-validator rewards and the delegator APR show *split not verified* (docs/metrics/staking.md#commission-split)",
        ],
      );
    lines.push("| | |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`), "");
  }
  if (changedFiles.length) lines.push("Changed (generated by `npm run sync:validator-rewards` and `sync:sentinel-rewards`, not by hand):", ...changedFiles.map((f) => `- \`${f}\``), "");
  lines.push(
    "Before merging:",
    "- [ ] *Validate* passes",
    "- [ ] Preview comment: `verify:rewards-apr` has no issues, and the realized APR of the new period is plausible next to the previous ones",
    "- [ ] Preview comment: `verify:sentinels` has no issues (SAFE published per Sentinel)",
    "",
    "After merge, *Deploy* and then *Refresh* update the Staking, Validators and Sentinels dashboards.",
    "",
  );
  if (syncOutput?.trim()) lines.push("<details><summary>Sync output</summary>", "", "```", syncOutput.trim(), "```", "", "</details>", "");
  lines.push(`${issue ? `Closes #${issue}. ` : ""}Synced by \`.github/workflows/sync-rewards.yml\`.`);
  return `${lines.join("\n")}\n`;
}
