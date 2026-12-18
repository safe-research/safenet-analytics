// Staking contract events on Ethereum from RPC logs (safe-research/safenet contracts/src/Staking.sol
// at 4ed5101), for the commission-split derivation in scripts/sync-validator-rewards.ts.

import { STAKING } from "../../src/safenet.ts";
import { type Log, type Rpc, order, topicAddress, word } from "./rpc.ts";

const E = STAKING.events;
// Default Ethereum RPC. Most free public endpoints refuse this scan
// (archive token required, or 50 to 100 blocks per eth_getLogs); Tenderly's public gateway serves
// archive state and long log ranges. Blockscout's log API was tried and misses logs (a deposit in
// block 25294792), so it is not used. Override with ETHEREUM_RPC_URL or --eth-rpc.
export const DEFAULT_ETH_RPC = "https://gateway.tenderly.co/public/mainnet";
// eth_getLogs block range per request.
export const ETH_LOG_STEP = 250_000;

export type StakingEvent = {
  event: "deposit" | "withdrawal_requested" | "withdrawal_claimed" | "validator_updated" | "delay_changed" | "tokens_recovered";
  block: number;
  time: number;
  tx: string;
  logIndex: number;
  staker: string | null;
  validator: string | null;
  withdrawalId: number | null;
  amount: bigint;
  isRegistered: boolean | null;
  newDelay: bigint | null;
};

export function decodeStakingLog(log: Log, time: number): StakingEvent | null {
  const base = { block: Number(log.blockNumber), time, tx: log.transactionHash.toLowerCase(), logIndex: Number(log.logIndex) };
  const none = { staker: null, validator: null, withdrawalId: null, amount: 0n, isRegistered: null, newDelay: null };
  const t = log.topics;
  switch (t[0]) {
    case E.StakeIncreased.topic0:
      return { ...base, ...none, event: "deposit", staker: topicAddress(t[1]), validator: topicAddress(t[2]), amount: word(log.data, 0) };
    case E.WithdrawalInitiated.topic0:
      return {
        ...base,
        ...none,
        event: "withdrawal_requested",
        staker: topicAddress(t[1]),
        validator: topicAddress(t[2]),
        withdrawalId: Number(BigInt(t[3])),
        amount: word(log.data, 0),
      };
    case E.WithdrawalClaimed.topic0:
      return { ...base, ...none, event: "withdrawal_claimed", staker: topicAddress(t[1]), withdrawalId: Number(BigInt(t[2])), amount: word(log.data, 0) };
    case E.ValidatorUpdated.topic0:
      return { ...base, ...none, event: "validator_updated", validator: topicAddress(t[1]), isRegistered: word(log.data, 0) !== 0n };
    case E.WithdrawDelayChanged.topic0:
      return { ...base, ...none, event: "delay_changed", newDelay: word(log.data, 1) };
    case E.TokensRecovered.topic0:
      return { ...base, ...none, event: "tokens_recovered", amount: word(log.data, 0) };
    default:
      return null;
  }
}

export async function fetchStakingEvents(rpc: Rpc, to: number): Promise<StakingEvent[]> {
  const topics = [Object.values(E).map((e) => e.topic0)];
  const logs = (await rpc.getLogs(STAKING.address, topics, STAKING.deployBlock, to, ETH_LOG_STEP)).sort(order);
  const out: StakingEvent[] = [];
  for (const log of logs) {
    const e = decodeStakingLog(log, await rpc.blockTime(log));
    if (e) out.push(e);
  }
  return out;
}
