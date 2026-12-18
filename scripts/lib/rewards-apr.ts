// Time-weighted stake per (staker, validator) over a reward period, for the commission-split
// derivation (scripts/lib/derive-split.ts). It mirrors dune/queries/staking_period_stake in
// TypeScript, from RPC logs, with exact integer stake-seconds.

import type { StakingEvent } from "./staking.ts";

export type Period = { from: number; to: number }; // unix seconds; [from, to)

export type StakerSet = { validator: string; staker: string; time: number }; // Aegis ValidatorStakerSet

export type PairStake = { staker: string; validator: string; all: bigint; registered: bigint; self: bigint };

const overlap = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));

// Stake-seconds of every (staker, validator) over the period, by the rules of staking_period_stake:
// deposits add and withdrawal requests subtract at their block time; `registered` only while the
// validator is registered in the Staking contract; `self` the registered part while the staker is
// the validator's registered staker. Events must be in chain order.
export function periodStake(events: StakingEvent[], period: Period, stakerSets: StakerSet[]): Map<string, PairStake> {
  const END = 9_999_999_999;
  const registrations = new Map<string, { from: number; to: number; on: boolean }[]>();
  const segments = new Map<string, { from: number; to: number; balance: bigint }[]>();
  const balances = new Map<string, bigint>();
  for (const e of events) {
    if (e.event === "validator_updated") {
      const r = registrations.get(e.validator!) ?? [];
      if (r.length) r[r.length - 1].to = e.time;
      r.push({ from: e.time, to: END, on: !!e.isRegistered });
      registrations.set(e.validator!, r);
    } else if (e.event === "deposit" || e.event === "withdrawal_requested") {
      const k = `${e.staker}:${e.validator}`;
      const b = (balances.get(k) ?? 0n) + (e.event === "deposit" ? e.amount : -e.amount);
      balances.set(k, b);
      const s = segments.get(k) ?? [];
      if (s.length) s[s.length - 1].to = e.time;
      s.push({ from: e.time, to: END, balance: b });
      segments.set(k, s);
    }
  }
  const sets = [...stakerSets].sort((a, b) => a.time - b.time);
  const stakerIntervals = (validator: string) => {
    const s = sets.filter((x) => x.validator === validator);
    return s.map((x, i) => ({ staker: x.staker, from: x.time, to: s[i + 1]?.time ?? END }));
  };
  const out = new Map<string, PairStake>();
  for (const [k, segs] of segments) {
    const [staker, validator] = k.split(":");
    const regs = (registrations.get(validator) ?? []).filter((r) => r.on);
    const own = stakerIntervals(validator).filter((x) => x.staker === staker);
    let all = 0n;
    let registered = 0n;
    let self = 0n;
    for (const s of segs) {
      if (s.balance <= 0n) continue;
      const f = Math.max(s.from, period.from);
      const t = Math.min(s.to, period.to);
      if (t <= f) continue;
      all += s.balance * BigInt(t - f);
      for (const r of regs) {
        const rf = Math.max(f, r.from);
        const rt = Math.min(t, r.to);
        if (rt <= rf) continue;
        registered += s.balance * BigInt(rt - rf);
        for (const o of own) self += s.balance * BigInt(overlap(rf, rt, o.from, o.to));
      }
    }
    if (all > 0n) out.set(k, { staker, validator, all, registered, self });
  }
  return out;
}
