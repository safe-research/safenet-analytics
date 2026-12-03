// Verifies the Sentinels section against chain data, independently of Dune
// (docs/metrics/sentinels.md#verification).
//
//   - Recounts membership, every (request, Sentinel) response state, fee rewards, bonds and slashes
//     from Gnosis Chain RPC logs with the same rules as the SQL (scripts/lib/sentinels.ts), and
//     compares them with the latest Dune results. Each result reports the highest block it read
//     (through_block); the recount stops at exactly that block, and judges open windows at the
//     block Dune judged them (as_of_block of sentinel_overview).
//   - Reconciles the panels with each other over the same population: overview = verdict
//     breakdown = sum of the heatmap days; coverage buckets = valid reveals on decided requests;
//     per-Sentinel fee rewards = the Network & revenue fee allocation.
//   - Checks the contract rules: every claim's bondReturn equals bond minus the slash rule, and
//     every ruled dispute's slashed total equals the slashes of its losers.
//   - Reads balances and the SAFE distributor: each Sentinel's USDC.e balanceOf (available bond
//     token), the distributor's merkleRoot() against the latest published root, and
//     cumulativeClaimed() of every Sentinel. A root ENS pins and set on chain in the last days but not
//     synced yet is a warning, not an issue (scripts/lib/rewards-sync.ts).
//   - With --traces, recounts reverted commit and reveal calls with trace_filter (slow).
//   - Recounts arbitration rates (by proposal-time cohort), resolution times (freeze to ruling) and
//     open arbitrations (scripts/lib/arbitration.ts), and each dispute's timestamps and durations,
//     at each result's through_block and its computed_at; reconciles them with the dispute table.
//   - Recounts the realized APR per period (fees, slashes, time-weighted locked and available capital).
//   - Lists representative cases with explorer links for a manual check on safenet-explorer.eth.limo.
//
//   node scripts/verify-sentinels.ts [--rpc URL] [--eth-rpc URL] [--state dune/.preview/<track>.json]
//     [--traces] [--out FILE]

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { DuneClient } from "../src/dune.ts";
import { loadKnownSafes } from "../src/known-traffic.ts";
import { safeTxUrl, txUrl } from "../src/links.ts";
import { loadParticipants } from "../src/participants.ts";
import { EVENTS, FEE_TOKEN, ORACLE_FUNCTIONS, AEGIS, REWARDS_DISTRIBUTOR, SAFE_TOKEN } from "../src/safenet.ts";
import { loadSentinelRewards } from "../src/sentinel-rewards.ts";
import { loadState } from "../src/state.ts";
import { buildRequests, day, fetchSafenetLogs, rpcClient, status, upTo, usdc } from "./lib/recount.ts";
import { pendingPublication, pendingSyncWarning } from "./lib/rewards-sync.ts";
import { DEFAULT_ETH_RPC } from "./lib/staking.ts";
import { arbitrationState, hoursToRuling, openHours, rateDaily, rateWindows, resolution } from "./lib/arbitration.ts";
import {
  apr,
  buildResponses,
  buildTerms,
  currentStatus,
  lockedChanges,
  periodFlows,
  requestWindowClosed,
  sentinelTotals,
  timeWeighted,
  type CapitalChange,
  type Response,
} from "./lib/sentinels.ts";

const { values: args } = parseArgs({
  options: {
    rpc: { type: "string", default: process.env.GNOSIS_RPC_URL || "https://rpc.gnosischain.com" },
    // The SAFE distributor: eth_call and (pending sync) eth_getLogs, which publicnode refuses without a token.
    "eth-rpc": { type: "string", default: process.env.ETHEREUM_RPC_URL || DEFAULT_ETH_RPC },
    state: { type: "string" },
    traces: { type: "boolean", default: false },
    out: { type: "string", default: "verification/sentinels.local.json" },
  },
});

const rpc = rpcClient(args.rpc!);
const eth = rpcClient(args["eth-rpc"]!);
const mismatches: Record<string, unknown>[] = [];
const issues: string[] = [];
// Not failures: an expected, temporary state (a reward period set on chain but not synced yet).
const warnings: string[] = [];
const near = (a: number, b: number) => Math.abs(a - b) < 5e-7;
const compare = (where: string, column: string, rpcValue: number | null, duneValue: unknown) => {
  const d = duneValue === null || duneValue === undefined ? null : Number(duneValue);
  if (rpcValue === null || d === null ? rpcValue !== d : !near(rpcValue, d)) mismatches.push({ where, column, rpc: rpcValue, dune: d });
};
const addressOf = (row: Record<string, unknown>) => String(row.address ?? "").toLowerCase();
// Dune timestamps ("2026-10-20 12:34:56.000 UTC") as Unix seconds.
const duneTime = (v: unknown) => (v === null || v === undefined ? null : Date.parse(String(v).replace(" UTC", "Z").replace(" ", "T")) / 1000);
const call = (to: string, data: string, block: number | "latest", client = rpc) =>
  client.call<string>("eth_call", [{ to, data }, typeof block === "number" ? `0x${block.toString(16)}` : block]);
const addressArg = (a: string) => a.slice(2).padStart(64, "0");

// ---------------------------------------------------------------------------------------------
// Dune results (optional)

const QUERIES = [
  "sentinel_overview",
  "sentinel_windows",
  "sentinel_participation_daily",
  "sentinel_verdicts",
  "sentinel_coverage",
  "sentinel_disputes",
  "sentinel_earnings",
  "sentinel_bonds",
  "sentinel_apr",
  "fee_allocation",
  "arbitration_windows",
  "arbitration_daily",
  "arbitration_resolution",
] as const;
type Result = Awaited<ReturnType<DuneClient["latestResults"]>>;
const dune: Partial<Record<(typeof QUERIES)[number], Result>> = {};
const key = process.env.DUNE_API_KEY;
const state = await loadState(args.state);
if (key) {
  const client = new DuneClient(key);
  for (const q of QUERIES) {
    const id = state.queries[q]?.id;
    // A preview query whose SQL equals production's is not executed and has no result: skipped.
    if (id) dune[q] = await client.latestResults(id).catch(() => undefined);
  }
}
const boundOf = (r?: Result) => (r?.rows.length ? Math.max(...r.rows.map((x) => Number(x.through_block ?? 0))) : undefined);

// ---------------------------------------------------------------------------------------------
// Chain

const head = await rpc.finalized();
const bounds = Object.values(dune).map(boundOf).filter((b): b is number => !!b);
const allLogs = await fetchSafenetLogs(rpc, Math.max(head, ...bounds));
const operational = new Set((await loadKnownSafes()).filter((s) => s.category === "operational").map((s) => `${s.chain_id}:${s.address}`));
const labels = new Map((await loadParticipants()).participants.filter((p) => p.role === "sentinel").map((p) => [p.address, p.label]));
const nameOf = (a: string) => labels.get(a) ?? a;

// Reverted commit and reveal calls (optional; public trace_filter is limited to 100 blocks per call)

type Reverted = { sentinel: string; requestId: string; call: "commit" | "reveal"; block: number; tx: string };
let reverted: Reverted[] | undefined;
if (args.traces) {
  reverted = [];
  const calls = new Map<string, "commit" | "reveal">([
    [ORACLE_FUNCTIONS.commit.selector, "commit"],
    [ORACLE_FUNCTIONS.reveal.selector, "reveal"],
  ]);
  const to = Math.max(head, ...bounds);
  const ranges: [number, number][] = [];
  for (let s = AEGIS.sentinelOracle.deployBlock; s <= to; s += 100) ranges.push([s, Math.min(s + 99, to)]);
  let next = 0;
  type Trace = { error?: string; blockNumber: number; transactionHash: string; action: { from: string; input?: string } };
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < ranges.length) {
        const [a, b] = ranges[next++];
        const traces = await rpc.call<Trace[]>("trace_filter", [
          { fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}`, toAddress: [AEGIS.sentinelOracle.address] },
        ]);
        for (const t of traces) {
          const call = calls.get((t.action.input ?? "").slice(0, 10));
          if (t.error && call)
            reverted!.push({ sentinel: t.action.from.toLowerCase(), requestId: `0x${t.action.input!.slice(10, 74)}`, call, block: t.blockNumber, tx: t.transactionHash });
        }
      }
    }),
  );
}
const revertedCommitsUpTo = (block: number) =>
  reverted && new Set(reverted.filter((x) => x.call === "commit" && x.block <= block).map((x) => `${x.requestId}:${x.sentinel}`));

async function recount(block: number, asOfBlock = block) {
  const logs = upTo(allLogs, block);
  const { requests, issues } = await buildRequests(rpc, logs, operational);
  const terms = buildTerms(logs.oracleLogs);
  return { requests, terms, issues, responses: buildResponses(requests, terms, asOfBlock, revertedCommitsUpTo(block)), asOfBlock };
}
type Recount = Awaited<ReturnType<typeof recount>>;
const sentinelsOf = (rec: Recount) => [...new Set(rec.terms.map((t) => t.sentinel))].sort();

const atHead = await recount(head);
issues.push(...atHead.issues);

// ---------------------------------------------------------------------------------------------
// Contract-rule checks (independent of Dune)

for (const x of atHead.responses)
  if (x.claimed && x.bond - x.bondReturned !== x.slashDue)
    issues.push(`claim of ${x.sentinel} on ${x.request.requestId}: bondReturn ${x.bondReturned} is not bond ${x.bond} minus slash ${x.slashDue}`);
for (const r of atHead.requests.filter((r) => r.outcome?.event === "DisputeResolved")) {
  const due = atHead.responses.filter((x) => x.request === r && x.slashReason === "dispute_lost").reduce((s, x) => s + x.slashDue, 0n);
  if (due !== r.outcome!.slashed) issues.push(`dispute ${r.requestId}: DisputeResolved.slashed ${r.outcome!.slashed} but losers' slashes ${due}`);
}
for (const x of atHead.responses)
  if (x.committed && !x.eligible) issues.push(`${x.sentinel} committed on ${x.request.requestId} while not a member`);

// ---------------------------------------------------------------------------------------------
// Balances and SAFE rewards at the finalized head / latest Ethereum block

const sentinels = sentinelsOf(atHead);
const headTime = await rpc.blockTime({ blockNumber: String(head) }); // Unix time of the finalized head
const balances: Record<string, number> = {};
for (const s of sentinels) balances[s] = usdc(BigInt(await call(FEE_TOKEN.address, `0x70a08231${addressArg(s)}`, head)));

// sentinel_bonds reads Sentinel USDC.e transfers from the oracle's deployment on. That gives the
// balance only if no Sentinel held USDC.e before: check transfers since then against balanceOf.
// The transfers, with their block and time, are also the available capital of sentinel_apr.
const walletChanges: (CapitalChange & { block: number })[] = [];
const transferTo = Math.max(head, ...bounds);
for (const s of sentinels) {
  const topic = `0x${addressArg(s)}`;
  const [inbound, outbound] = await Promise.all([
    rpc.getLogs(FEE_TOKEN.address, [EVENTS.Transfer.topic0, null, topic], AEGIS.sentinelOracle.deployBlock, transferTo),
    rpc.getLogs(FEE_TOKEN.address, [EVENTS.Transfer.topic0, topic], AEGIS.sentinelOracle.deployBlock, transferTo),
  ]);
  for (const [logs, sign] of [[inbound, 1n], [outbound, -1n]] as const)
    for (const l of logs)
      walletChanges.push({ sentinel: s, kind: "wallet", t: await rpc.blockTime(l), delta: sign * BigInt(l.data), block: Number(l.blockNumber) });
  const net = walletChanges.filter((c) => c.sentinel === s && c.block <= head).reduce((x, c) => x + c.delta, 0n);
  if (!near(usdc(net), balances[s])) issues.push(`${nameOf(s)}: USDC.e transfers since deployment ${usdc(net)} but balanceOf ${balances[s]}`);
}

const published = await loadSentinelRewards();
const latestRoot = published.roots.at(-1)?.merkle_root;
const onchainRoot = (await call(REWARDS_DISTRIBUTOR.address, "0x2eb4a7ab", "latest", eth)).toLowerCase();
if (latestRoot !== onchainRoot) {
  // Only when ENS pins the same root (pendingPublication reads it), as in verify:rewards-apr.
  const pending = await pendingPublication(eth, {
    onChainRoot: onchainRoot,
    committedRoots: published.roots.map((r) => r.merkle_root),
    // merkleRoot() is read at "latest": search the logs up to the same block.
    head: Number(await eth.call<string>("eth_blockNumber", [])),
  });
  if (pending) warnings.push(pendingSyncWarning(pending));
  else issues.push(`distributor root ${onchainRoot} is not the latest published root ${latestRoot}`);
}
const safeClaimed: Record<string, number> = {};
for (const s of sentinels)
  safeClaimed[s] = Number(BigInt(await call(REWARDS_DISTRIBUTOR.address, `0xa9919576${addressArg(s)}`, "latest", eth))) / 10 ** SAFE_TOKEN.decimals;
const safePublished: Record<string, number | null> = Object.fromEntries(
  sentinels.map((s) => {
    const e = published.entries.find((x) => x.address === s && x.merkle_root === latestRoot);
    // Published = cumulative + withheld until KYC (allocated, not yet claimable), as on the dashboard.
    return [s, e ? Number(BigInt(e.cumulative_amount) + BigInt(e.kyc_amount)) / 10 ** SAFE_TOKEN.decimals : null];
  }),
);

// ---------------------------------------------------------------------------------------------
// Comparison with Dune, each result at its own through_block

const asOfOf = (r?: Result) => (r?.rows.length ? Math.max(...r.rows.map((x) => Number(x.as_of_block ?? 0))) : undefined);
const overviewAsOf = asOfOf(dune.sentinel_overview);
const recountFor = async (r: Result) => recount(boundOf(r)!, overviewAsOf ?? boundOf(r)!);

async function compareOverview(r: Result) {
  const rec = await recountFor(r);
  for (const s of sentinelsOf(rec)) {
    const row = r.rows.find((x) => addressOf(x) === s) ?? {};
    const t = sentinelTotals(rec.responses, s);
    const where = `sentinel_overview ${nameOf(s)}`;
    for (const c of ["eligible_requests", "commits", "valid_reveals", "secure", "insecure", "missing_responses", "pending"] as const)
      compare(where, c, t[c], row[c]);
    compareNoCommit(where, t, row.no_commit, row.reverted_commit);
    if (reverted) compare(where, "reverted_calls", reverted.filter((x) => x.sentinel === s && x.block <= boundOf(r)!).length, row.reverted_calls);
    compare(where, "participation_rate", t.participation_rate, row.participation_rate);
    const status = currentStatus(rec.terms, s, rec.asOfBlock);
    const label = { active: "Active", scheduled: "Scheduled (not yet active)", removed: "Removed" }[status!];
    if (row.current_status !== label) mismatches.push({ where, column: "current_status", rpc: label, dune: row.current_status });
  }
  if (r.rows.length !== sentinelsOf(rec).length) mismatches.push({ where: "sentinel_overview", column: "rows", rpc: sentinelsOf(rec).length, dune: r.rows.length });
}

async function compareVerdicts(r: Result) {
  const rec = await recountFor(r);
  for (const s of sentinelsOf(rec)) {
    const row = r.rows.find((x) => addressOf(x) === s);
    const t = sentinelTotals(rec.responses, s);
    const where = `sentinel_verdicts ${nameOf(s)}`;
    if (!row) {
      if (t.secure + t.insecure + t.missing_responses + t.no_commit > 0) mismatches.push({ where, column: "row", rpc: "present", dune: "missing" });
      continue;
    }
    compare(where, "secure_all", t.secure, row.secure_all);
    compare(where, "insecure_all", t.insecure, row.insecure_all);
    compare(where, "missing_all", t.missing_responses, row.missing_all);
    compareNoCommit(where, t, row.no_commit_all, row.reverted_commit_all);
  }
}

async function compareDaily(r: Result) {
  const rec = await recountFor(r);
  for (const row of r.rows) {
    const d = String(row.day).slice(0, 10);
    const s = addressOf(row);
    const xs = rec.responses.filter((x) => x.sentinel === s && x.request.covered && x.eligible && x.windowClosed && day(x.request.proposedAt) === d);
    const where = `sentinel_participation_daily ${d} ${nameOf(s)}`;
    compare(where, "eligible_requests", xs.length, row.eligible_requests);
    compare(where, "valid_reveals", xs.filter((x) => x.valid).length, row.valid_reveals);
  }
}

async function compareWindows(r: Result) {
  const rec = await recountFor(r);
  for (const s of sentinelsOf(rec)) {
    const row = r.rows.find((x) => addressOf(x) === s);
    const t = sentinelTotals(rec.responses, s);
    if (!row) continue;
    compare(`sentinel_windows ${nameOf(s)}`, "eligible_all", t.eligible_requests, row.eligible_all);
    compare(`sentinel_windows ${nameOf(s)}`, "rate_all", t.participation_rate, row.rate_all);
  }
}

async function compareCoverage(r: Result) {
  const rec = await recountFor(r);
  const decided = rec.requests.filter((x) => x.covered && requestWindowClosed(x, rec.asOfBlock));
  const reveals = (x: (typeof decided)[number]) => x.votes.filter((v) => v.approved !== null).length;
  for (const row of r.rows) {
    const b = Number(row.valid_responses);
    compare(`sentinel_coverage ${b}`, "requests_all", decided.filter((x) => reveals(x) === b).length, row.requests_all);
  }
  compare("sentinel_coverage", "pending_requests", rec.requests.filter((x) => x.covered && !requestWindowClosed(x, rec.asOfBlock)).length, r.rows[0]?.pending_requests);
  const max = Math.max(0, ...decided.map(reveals));
  for (let b = 0; b <= max; b++) if (!r.rows.some((row) => Number(row.valid_responses) === b)) mismatches.push({ where: `sentinel_coverage ${b}`, column: "bucket", rpc: "present", dune: "missing" });
}

async function compareDisputes(r: Result) {
  const rec = await recountFor(r);
  const disputed = rec.requests.filter((x) => x.disputed);
  compare("sentinel_disputes", "rows", disputed.length, r.rows.length);
  for (const q of disputed) {
    const row = r.rows.find((x) => String(x.request_id).toLowerCase() === q.requestId);
    const where = `sentinel_disputes ${q.requestId.slice(0, 10)}`;
    if (!row) {
      mismatches.push({ where, column: "row", rpc: "present", dune: "missing" });
      continue;
    }
    const { ruling } = status(q);
    const expected = { secure: "Secure", insecure: "Insecure", none: null, awaiting: null, null: null }[String(ruling) as "secure"];
    if ((row.ruling ?? null) !== expected) mismatches.push({ where, column: "ruling", rpc: expected, dune: row.ruling });
    compare(where, "secure_votes", q.votes.filter((v) => v.approved === true).length, row.secure_votes);
    compare(where, "insecure_votes", q.votes.filter((v) => v.approved === false).length, row.insecure_votes);
    compare(where, "slashed_usdc", usdc(q.outcome?.slashed ?? 0n), row.slashed_usdc);
    // Timing: proposal, freeze (DisputeTriggered), terminal outcome, and the durations.
    compare(where, "proposed_at", q.proposedAt, duneTime(row.proposed_at));
    compare(where, "triggered_at", q.disputedAt, duneTime(row.triggered_at));
    compare(where, "outcome_at", q.outcome?.time ?? null, duneTime(row.outcome_at));
    compare(where, "hours_to_ruling", hoursToRuling(q), row.hours_to_ruling as number | null);
    compare(where, "open_hours", openHours(q, duneTime(row.computed_at)!), row.open_hours as number | null);
  }
}

// Arbitration rate by proposal-time window, judged at the query's own execution time.
async function compareArbitrationWindows(r: Result) {
  const rec = await recountFor(r);
  for (const exp of rateWindows(rec.requests, duneTime(r.rows[0].computed_at)!)) {
    const row = r.rows.find((x) => x.time_window === exp.time_window);
    const where = `arbitration_windows ${exp.time_window}`;
    if (!row) {
      mismatches.push({ where, column: "row", rpc: "present", dune: "missing" });
      continue;
    }
    for (const [column, value] of Object.entries(exp)) if (column !== "time_window") compare(where, column, value as number | null, row[column]);
    const label = exp.arbitration_rate === null ? "no requests" : `${(100 * exp.arbitration_rate).toFixed(2)}%`;
    if (row.arbitration_rate_label !== label) mismatches.push({ where, column: "arbitration_rate_label", rpc: label, dune: row.arbitration_rate_label });
  }
}

async function compareArbitrationDaily(r: Result) {
  const rec = await recountFor(r);
  const lastDay = String(r.rows.at(-1)!.day).slice(0, 10);
  const expected = rateDaily(rec.requests, Date.parse(`${lastDay}T00:00:00Z`) / 1000);
  compare("arbitration_daily", "rows", expected.length, r.rows.length);
  for (const exp of expected) {
    const row = r.rows.find((x) => String(x.day).slice(0, 10) === exp.day) ?? {};
    const where = `arbitration_daily ${exp.day}`;
    compare(where, "requests", exp.requests, row.requests);
    compare(where, "arbitrated", exp.arbitrated, row.arbitrated);
    compare(where, "arbitration_pct", exp.arbitration_rate === null ? null : 100 * exp.arbitration_rate, row.arbitration_pct);
    compare(where, "still_voting", exp.still_voting, row.still_voting);
  }
}

async function compareArbitrationResolution(r: Result) {
  const rec = await recountFor(r);
  for (const exp of resolution(rec.requests, duneTime(r.rows[0].computed_at)!)) {
    const row = r.rows.find((x) => x.time_window === exp.time_window);
    const where = `arbitration_resolution ${exp.time_window}`;
    if (!row) {
      mismatches.push({ where, column: "row", rpc: "present", dune: "missing" });
      continue;
    }
    for (const [column, value] of Object.entries(exp)) if (column !== "time_window") compare(where, column, value as number | null, row[column]);
    const label = (h: number | null) => (h === null ? "no ruled cases" : `${h.toFixed(1)} h`);
    if (row.median_label !== label(exp.median_hours)) mismatches.push({ where, column: "median_label", rpc: label(exp.median_hours), dune: row.median_label });
    if (row.p90_label !== label(exp.p90_hours)) mismatches.push({ where, column: "p90_label", rpc: label(exp.p90_hours), dune: row.p90_label });
    if (row.max_label !== label(exp.max_hours)) mismatches.push({ where, column: "max_label", rpc: label(exp.max_hours), dune: row.max_label });
  }
}

// Earnings and bonds list the Sentinels that were ever eligible or committed.
const withResponses = (rec: Recount) => sentinelsOf(rec).filter((s) => rec.responses.some((x) => x.sentinel === s));

async function compareEarnings(r: Result) {
  const rec = await recountFor(r);
  for (const s of withResponses(rec)) {
    const row = r.rows.find((x) => addressOf(x) === s) ?? {};
    const t = sentinelTotals(rec.responses, s);
    const where = `sentinel_earnings ${nameOf(s)}`;
    compare(where, "fee_accrued_usdc", usdc(t.fee_accrued), row.fee_accrued_usdc);
    compare(where, "fee_claimed_usdc", usdc(t.fee_claimed), row.fee_claimed_usdc);
    compare(where, "fee_outstanding_usdc", usdc(t.fee_accrued - t.fee_claimed), row.fee_outstanding_usdc);
    compare(where, "safe_claimed", safeClaimed[s] ?? 0, row.safe_claimed);
    if (safePublished[s] === null && !String(row.safe_published ?? "").startsWith("No allocation published"))
      mismatches.push({ where, column: "safe_published", rpc: "none published", dune: row.safe_published });
  }
  // The same per-Sentinel fee rewards as the Network & revenue fee allocation.
  const alloc = dune.fee_allocation;
  if (alloc && boundOf(alloc) === boundOf(r))
    for (const row of r.rows) {
      const a = alloc.rows.find((x) => x.section === "Sentinel fee rewards" && String(x.recipient ?? "").toLowerCase().includes(addressOf(row)));
      if (a) {
        compare(`fee_allocation vs sentinel_earnings ${row.name}`, "accrued", Number(a.accrued_usdc), row.fee_accrued_usdc);
        compare(`fee_allocation vs sentinel_earnings ${row.name}`, "paid", Number(a.paid_usdc), row.fee_claimed_usdc);
      }
    }
}

async function compareBonds(r: Result) {
  const rec = await recountFor(r);
  const block = boundOf(r)!;
  for (const s of withResponses(rec)) {
    const row = r.rows.find((x) => addressOf(x) === s) ?? {};
    const t = sentinelTotals(rec.responses, s);
    const where = `sentinel_bonds ${nameOf(s)}`;
    compare(where, "available_usdc", usdc(BigInt(await call(FEE_TOKEN.address, `0x70a08231${addressArg(s)}`, block))), row.available_usdc);
    compare(where, "locked_usdc", usdc(t.locked), row.locked_usdc);
    compare(where, "posted_usdc", usdc(t.posted), row.posted_usdc);
    compare(where, "returned_usdc", usdc(t.returned), row.returned_usdc);
    compare(where, "slashed_confirmed_usdc", usdc(t.slashed_confirmed), row.slashed_confirmed_usdc);
    compare(where, "slashed_unclaimed_usdc", usdc(t.slashed_unclaimed), row.slashed_unclaimed_usdc);
    compare(where, "slash_rule_mismatches", 0, row.slash_rule_mismatches);
  }
}

// Completed Aegis reward periods [from, to) as of a Unix time: two weeks each, the first ending
// 2026-10-27 00:00 UTC (as staking_period_stake and sentinel_apr).
const aprPeriods = (until: number) => {
  const out: [number, number][] = [];
  for (let to = 1793059200; to <= until; to += 1209600) out.push([to - 1209600, to]);
  return out;
};
// The published Sentinel grant of the period ending at `to`: the change of sentinelAmount from the last
// root before the period to the period's last root; null while the period is not published.
const grantFor = (s: string, to: number) => {
  const until = (x: { rewards_until: string }) => Date.parse(x.rewards_until) / 1000;
  const root = published.roots.filter((x) => until(x) === to).at(-1)?.merkle_root;
  if (!root) return null;
  const prev = published.roots.filter((x) => until(x) < to).at(-1)?.merkle_root;
  const amount = (r?: string) => BigInt(published.entries.find((e) => e.merkle_root === r && e.address === s)?.sentinel_amount ?? "0");
  return Number(amount(root) - amount(prev)) / 10 ** SAFE_TOKEN.decimals;
};

// Realized APR rows recounted from the chain, with the same row set as sentinel_apr: every Sentinel
// and every published grant recipient, in every period completed by `until`, that held capital,
// earned or was slashed, or received a grant. The SAFE price is Dune's, so it is not here.
function aprRows(responses: Response[], changes: CapitalChange[], candidates: string[], until: number) {
  return aprPeriods(until).flatMap(([from, to]) =>
    candidates.flatMap((s) => {
      const f = periodFlows(responses, s, from, to);
      const locked = timeWeighted(changes, s, "locked", from, to) / 1e6;
      const wallet = timeWeighted(changes, s, "wallet", from, to) / 1e6;
      const net = usdc(f.fees - f.slashed);
      const grant = grantFor(s, to);
      if (!(locked + wallet > 0) && f.fees === f.slashed && !((grant ?? 0) > 0)) return [];
      return [{ from, to, sentinel: s, fees: usdc(f.fees), slashed: usdc(f.slashed), net, locked, wallet, grant }];
    }),
  );
}
const aprCandidates = (rec: Recount) => [...new Set([...sentinelsOf(rec), ...published.entries.map((e) => e.address)])];

// Realized APR per completed period: fees, slashes and time-weighted capital recounted from the chain;
// the SAFE grant from the published proofs (sentinelAmount); the SAFE price as Dune read it. The rows
// must be exactly the expected (period, Sentinel) pairs, with periods derived independently of them:
// - with rows: completed by the RPC time of their through_block (the latest decoded Safenet event; the
//   wallet transfers are capped at the same block), and every row's through_t must equal it;
// - empty: a completed execution must still list every period that ended a day before it finished
//   (a day covers Dune's ingestion delay), recounted at the finalized head.
async function compareApr(r: Result) {
  const empty = r.rows.length === 0;
  const rec = empty ? atHead : await recountFor(r);
  const block = empty ? head : boundOf(r)!;
  // The cutoff is the RPC time of the result's through_block, never Dune's own through_t, which is
  // checked against it: an earlier through_t would otherwise hide a dropped newest period.
  let until: number;
  if (empty) until = Date.parse(r.execution_ended_at ?? "") / 1000 - 86400;
  else {
    until = await rpc.blockTime({ blockNumber: String(block) });
    for (const t of new Set(r.rows.map((x) => (x.through_t === null || x.through_t === undefined ? null : Number(x.through_t)))))
      compare("sentinel_apr", "through_t = time of through_block", until, t);
  }
  if (!Number.isFinite(until)) return void mismatches.push({ where: "sentinel_apr", column: "cutoff", rpc: "a completed execution", dune: r.execution_ended_at ?? null });
  const changes = [...lockedChanges(rec.responses), ...walletChanges.filter((c) => c.block <= block)];
  const expected = aprRows(rec.responses, changes, aprCandidates(rec), until);
  const key = (from: number, s: string) => `${from}:${s}`;
  const label = (from: number, s: string) => `sentinel_apr ${new Date(from * 1000).toISOString().slice(0, 10)} ${nameOf(s)}`;
  const byKey = new Map(r.rows.map((x) => [key(duneTime(x.period_start)!, addressOf(x)), x]));
  for (const e of expected) {
    const row = byKey.get(key(e.from, e.sentinel));
    if (!row) {
      mismatches.push({ where: label(e.from, e.sentinel), column: "row", rpc: "expected", dune: "no row" });
      continue;
    }
    byKey.delete(key(e.from, e.sentinel));
    const where = label(e.from, e.sentinel);
    compare(where, "fees_usdc", e.fees, row.fees_usdc);
    compare(where, "slashed_usdc", e.slashed, row.slashed_usdc);
    compare(where, "capital_locked_usdc", e.locked, row.capital_locked_usdc);
    compare(where, "capital_wallet_usdc", e.wallet, row.capital_wallet_usdc);
    compare(where, "safe_grant", e.grant, row.safe_grant);
    const price = row.safe_price_usd === null || row.safe_price_usd === undefined ? null : Number(row.safe_price_usd);
    const total = e.grant === null || price === null ? null : e.net + e.grant * price;
    // Rates to 1e-6 relative: the capital is a double average.
    const rate = (column: string, mine: number | null) => {
      const d = row[column] === null || row[column] === undefined ? null : Number(row[column]);
      if (mine === null || d === null ? mine !== d : Math.abs(mine - d) > 1e-6 * Math.max(1, Math.abs(mine))) mismatches.push({ where, column, rpc: mine, dune: d });
    };
    rate("fee_apr_locked", apr(e.net, e.locked));
    rate("fee_apr_total", apr(e.net, e.locked + e.wallet));
    rate("total_apr_locked", apr(total, e.locked));
    rate("total_apr_total", apr(total, e.locked + e.wallet));
  }
  for (const row of byKey.values())
    mismatches.push({ where: label(duneTime(row.period_start)!, addressOf(row)), column: "row", rpc: "not expected", dune: "row" });
}

// Panels against each other, in the same execution population.
function reconcile() {
  const o = dune.sentinel_overview;
  const v = dune.sentinel_verdicts;
  if (o && v && boundOf(o) === boundOf(v))
    for (const row of o.rows) {
      const vr = v.rows.find((x) => addressOf(x) === addressOf(row));
      const total = vr ? ["secure_all", "insecure_all", "missing_all", "reverted_commit_all", "no_commit_all"].reduce((s, c) => s + Number(vr[c] ?? 0), 0) : 0;
      compare(`overview vs verdicts ${row.name}`, "eligible = secure + insecure + missing + reverted + no commit", Number(row.eligible_requests), total);
      compare(`overview vs verdicts ${row.name}`, "valid reveals = secure + insecure", Number(row.valid_reveals), Number(vr?.secure_all ?? 0) + Number(vr?.insecure_all ?? 0));
    }
  const w = dune.sentinel_windows;
  if (o && w && boundOf(o) === boundOf(w))
    for (const row of o.rows) {
      const wr = w.rows.find((x) => addressOf(x) === addressOf(row));
      if (wr) compare(`overview vs windows ${row.name}`, "eligible all time", Number(row.eligible_requests), Number(wr.eligible_all));
    }
}

// Without traces, a reverted commit cannot be told from no commit: compare their sum.
function compareNoCommit(where: string, t: ReturnType<typeof sentinelTotals>, noCommit: unknown, revertedCommit: unknown) {
  if (reverted) {
    compare(where, "no_commit", t.no_commit, noCommit);
    compare(where, "reverted_commit", t.reverted_commit, revertedCommit);
  } else compare(where, "no_commit + reverted_commit", t.no_commit, Number(noCommit ?? 0) + Number(revertedCommit ?? 0));
}

const compared: string[] = [];
const run = async (q: (typeof QUERIES)[number], f: (r: Result) => Promise<void>, { empty = false } = {}) => {
  const r = dune[q];
  // An empty result is compared only where the comparison can judge it (completed execution).
  if (r?.rows.length || (empty && r?.state === "QUERY_STATE_COMPLETED")) await f(r!), compared.push(q);
};
await run("sentinel_overview", compareOverview);
await run("sentinel_verdicts", compareVerdicts);
await run("sentinel_participation_daily", compareDaily);
await run("sentinel_windows", compareWindows);
await run("sentinel_coverage", compareCoverage);
await run("sentinel_disputes", compareDisputes);
await run("sentinel_earnings", compareEarnings);
await run("sentinel_bonds", compareBonds);
await run("sentinel_apr", compareApr, { empty: true });
await run("arbitration_windows", compareArbitrationWindows);
await run("arbitration_daily", compareArbitrationDaily);
await run("arbitration_resolution", compareArbitrationResolution);
reconcile();
reconcileArbitration();

// The arbitration panels against each other and against the dispute table, where their results
// end at the same block (Charter chains; the dispute table also lists test traffic, marked).
function reconcileArbitration() {
  const w = dune.arbitration_windows;
  const all = w?.rows.find((x) => x.time_window === "Aegis, all time");
  const sameBlock = (a?: Result, b?: Result) => a && b && boundOf(a) === boundOf(b);
  const n = (v: unknown) => Number(v ?? 0);
  const t = dune.sentinel_disputes;
  if (all && sameBlock(w, t)) {
    const covered = t!.rows.filter((x) => !String(x.safe_chain).includes("(test traffic)"));
    compare("windows vs dispute table", "arbitrated (all time) = disputes on Charter chains", n(all.arbitrated), covered.length);
    const byStatus = (s: string) => covered.filter((x) => x.arbitration_status === s).length;
    compare("windows vs dispute table", "awaiting", n(all.awaiting), byStatus("Awaiting ruling"));
    compare("windows vs dispute table", "ruled secure", n(all.ruled_secure), covered.filter((x) => x.ruling === "Secure").length);
    compare("windows vs dispute table", "ruled insecure", n(all.ruled_insecure), covered.filter((x) => x.ruling === "Insecure").length);
    compare("windows vs dispute table", "out of scope", n(all.out_of_scope), byStatus("Out of scope (no ruling)"));
    compare("windows vs dispute table", "timed out", n(all.timed_out), byStatus("Arbitration timed out (no ruling)"));
  }
  const d = dune.arbitration_daily;
  if (all && sameBlock(w, d)) {
    compare("windows vs daily", "requests (all time) = sum of days", n(all.requests), d!.rows.reduce((s, x) => s + n(x.requests), 0));
    compare("windows vs daily", "arbitrated (all time) = sum of days", n(all.arbitrated), d!.rows.reduce((s, x) => s + n(x.arbitrated), 0));
  }
  const res = dune.arbitration_resolution;
  const since = res?.rows.find((x) => x.time_window === "Ruled since Aegis start");
  if (all && since && sameBlock(w, res)) {
    compare("windows vs resolution", "ruled secure + insecure = ruled cases", n(all.ruled_secure) + n(all.ruled_insecure), n(since.ruled_cases));
    compare("windows vs resolution", "out of scope", n(all.out_of_scope), n(since.out_of_scope));
    compare("windows vs resolution", "timed out", n(all.timed_out), n(since.timed_out));
    compare("windows vs resolution", "awaiting = open arbitrations", n(all.awaiting), n(since.open_arbitrations));
  }
}

// ---------------------------------------------------------------------------------------------
// Representative cases for a manual check on safenet-explorer.eth.limo

const deadlines = new Map(atHead.requests.map((r) => [r.requestId, r]));
const lateCommit = (x: Reverted) => x.block > (deadlines.get(x.requestId)?.commitDeadline ?? Infinity);

const caseOf = (label: string, f: (x: Response) => boolean) => {
  const x = [...atHead.responses].reverse().find(f);
  return (
    x && {
      case: label,
      sentinel: nameOf(x.sentinel),
      state: x.state,
      request_status: status(x.request),
      safe_tx: safeTxUrl(x.request.chainId, x.request.safeTxHash),
      proposal_tx: txUrl(100, x.request.proposalTx),
      outcome_tx: x.request.outcome ? txUrl(100, x.request.outcome.tx) : null,
      votes: x.request.votes.map((v) => `${nameOf(v.sentinel)}: ${v.approved === null ? "committed, not revealed" : v.approved ? "secure" : "insecure"}${v.reason ? ` (${v.reason})` : ""}`),
    }
  );
};
const firstActive = atHead.terms.map((t) => t.activeFromBlock).sort((a, b) => a - b)[0];
const representative = [
  caseOf("secure vote", (x) => x.state === "secure"),
  caseOf("insecure vote", (x) => x.state === "insecure"),
  caseOf("no commit (abstain or offline)", (x) => x.state === "no_commit"),
  caseOf("commit reverted (late or invalid)", (x) => x.state === "reverted_commit"),
  caseOf("missing response", (x) => x.state === "missing_response"),
  caseOf("pending", (x) => x.state.startsWith("pending")),
  caseOf("disputed, ruled secure", (x) => status(x.request).ruling === "secure"),
  caseOf("disputed, ruled insecure", (x) => status(x.request).ruling === "insecure"),
  caseOf("disputed, out of scope or timed out", (x) => status(x.request).ruling === "none"),
  caseOf("disputed, awaiting ruling", (x) => status(x.request).ruling === "awaiting"),
].filter(Boolean);

// Representative arbitration cases, one per state where one exists, with the timestamps and
// durations the dashboard shows (open cases aged as of this run).
const runTime = Date.now() / 1000;
const iso = (t: number | null) => (t === null ? null : new Date(t * 1000).toISOString().replace(".000Z", "Z"));
const arbitrationCases = (["ruled_secure", "ruled_insecure", "awaiting", "out_of_scope", "timed_out"] as const).map((state) => {
  const r = [...atHead.requests].reverse().find((x) => x.covered && arbitrationState(x) === state);
  if (!r) return { state, case: "none so far" };
  const hours = hoursToRuling(r);
  const open = openHours(r, runTime);
  return {
    state,
    request_id: r.requestId,
    safe_tx: safeTxUrl(r.chainId, r.safeTxHash),
    proposed_at: iso(r.proposedAt),
    proposal_tx: txUrl(100, r.proposalTx),
    disputed_at: iso(r.disputedAt),
    dispute_tx: r.disputeTx && txUrl(100, r.disputeTx),
    dispute_block: r.disputedBlock,
    arbitration_deadline_block: r.arbitrationDeadline,
    outcome: r.outcome?.event ?? null,
    outcome_at: iso(r.outcome?.time ?? null),
    outcome_tx: r.outcome ? txUrl(100, r.outcome.tx) : null,
    hours_to_ruling: hours === null ? null : Number(hours.toFixed(3)),
    open_hours: open === null ? null : Number(open.toFixed(3)),
  };
});
for (const r of atHead.requests.filter((x) => x.disputed)) {
  if (r.disputedBlock !== null && r.arbitrationDeadline !== null && r.arbitrationDeadline <= r.disputedBlock)
    issues.push(`dispute ${r.requestId}: arbitration deadline ${r.arbitrationDeadline} not after the freeze block ${r.disputedBlock}`);
  if (r.outcome && r.disputedAt !== null && r.outcome.time < r.disputedAt) issues.push(`dispute ${r.requestId}: outcome before the freeze`);
  if (r.outcome && !["DisputeResolved", "DisputeOutOfScope", "ArbitrationTimedOut"].includes(r.outcome.event))
    issues.push(`dispute ${r.requestId}: ended with ${r.outcome.event}`);
}

// ---------------------------------------------------------------------------------------------

const report = {
  generated_at: new Date().toISOString(),
  rpc: new URL(args.rpc!).host,
  finalized_block: head,
  membership: atHead.terms.map((t) => ({
    sentinel: nameOf(t.sentinel),
    address: t.sentinel,
    scheduled_block: t.scheduledBlock,
    active_from_block: t.activeFromBlock,
    removed_block: t.removedBlock,
    status_now: currentStatus(atHead.terms, t.sentinel, head),
  })),
  first_active_block: firstActive,
  first_request_block: Math.min(...atHead.requests.map((r) => r.proposedBlock)),
  requests: atHead.requests.length,
  open_response_windows: atHead.requests.filter((r) => !requestWindowClosed(r, head)).length,
  sentinels: Object.fromEntries(
    sentinels.map((s) => {
      const t = sentinelTotals(atHead.responses, s);
      return [
        nameOf(s),
        {
          ...t,
          fee_accrued: usdc(t.fee_accrued),
          fee_claimed: usdc(t.fee_claimed),
          posted: usdc(t.posted),
          locked: usdc(t.locked),
          returned: usdc(t.returned),
          slashed_confirmed: usdc(t.slashed_confirmed),
          slashed_unclaimed: usdc(t.slashed_unclaimed),
          available_usdc: balances[s],
          safe_published: safePublished[s],
          safe_claimed: safeClaimed[s],
          reverted_calls: reverted?.filter((x) => x.sentinel === s).length,
          reverted_commits_late: reverted?.filter((x) => x.sentinel === s && x.call === "commit" && lateCommit(x)).length,
        },
      ];
    }),
  ),
  coverage: Object.fromEntries(
    Object.entries(
      Object.groupBy(
        atHead.requests.filter((r) => r.covered && requestWindowClosed(r, head)),
        (r) => String(r.votes.filter((v) => v.approved !== null).length),
      ),
    ).map(([k, v]) => [k, v?.length]),
  ),
  // Completed Aegis reward periods at the finalized head, recounted from the chain (sentinel_apr). The
  // SAFE price is Dune's, so the SAFE part is in SAFE here, and the APRs are the fee part only.
  realized_apr: aprRows(
    atHead.responses,
    [...lockedChanges(atHead.responses), ...walletChanges.filter((c) => c.block <= head)],
    aprCandidates(atHead),
    headTime,
  ).map((x) => ({
    period: `${iso(x.from)!.slice(0, 10)} – ${iso(x.to - 86400)!.slice(0, 10)}`,
    sentinel: nameOf(x.sentinel),
    fees_usdc: x.fees,
    slashed_usdc: x.slashed,
    capital_locked_usdc: x.locked,
    capital_wallet_usdc: x.wallet,
    safe_grant: x.grant,
    fee_apr_locked: apr(x.net, x.locked),
    fee_apr_total: apr(x.net, x.locked + x.wallet),
  })),
  safe_rewards: {
    distributor: REWARDS_DISTRIBUTOR.address,
    onchain_root: onchainRoot,
    latest_published_root: latestRoot,
    published_source: `${published.source}@${published.ref}`,
    sentinel_entries: published.entries.length,
  },
  arbitration: {
    as_of: iso(runTime),
    windows: rateWindows(atHead.requests, runTime),
    resolution: resolution(atHead.requests, runTime),
    cases: arbitrationCases,
    // A Safe transaction proposed again (a later epoch) is a new request and counted separately.
    repeated_proposals: (() => {
      const groups = Object.values(Object.groupBy(atHead.requests.filter((r) => r.covered), (r) => `${r.chainId}:${r.safeTxHash}`)).filter((g) => g!.length > 1);
      return {
        safe_transactions: groups.length,
        requests: groups.reduce((n, g) => n + g!.length, 0),
        disputed_requests: groups.reduce((n, g) => n + g!.filter((r) => r.disputed).length, 0),
      };
    })(),
  },
  issues,
  warnings,
  dune: key ? { compared, bounds: Object.fromEntries(Object.entries(dune).map(([k, r]) => [k, boundOf(r)])), as_of_block: overviewAsOf, mismatches } : { skipped: "DUNE_API_KEY not set" },
  representative,
};
await mkdir(dirname(args.out!), { recursive: true });
await writeFile(args.out!, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ...report, representative: representative.length }, null, 2));
for (const w of warnings) console.log(`::warning::${w}`);
if (issues.length || mismatches.length) process.exitCode = 1;
