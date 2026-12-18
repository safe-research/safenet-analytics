// JSON-RPC client and log helpers for the rewards sync scripts (Gnosis Chain and Ethereum).

export type Log = {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
  blockTimestamp?: string;
};

export function rpcClient(url: string) {
  let id = 0;
  const call = async <T>(method: string, params: unknown[]): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      // A dropped connection is retried like a server error.
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      }).catch((e: Error) => new Response(JSON.stringify({ error: { message: e.message } }), { status: 599 }));
      const body = (await res.json().catch(() => ({}))) as { result?: T; error?: { message: string } };
      if (res.ok && body.result !== undefined) return body.result;
      // Public RPCs rate-limit shared CI addresses (429): wait longer and try more often then.
      const limited = res.status === 429;
      if (attempt >= (limited ? 7 : 4)) throw new Error(`${method} failed: ${res.status} ${body.error?.message ?? ""}`);
      await new Promise((r) => setTimeout(r, (limited ? 3000 : 1000) * 2 ** Math.min(attempt, 5)));
    }
  };

  // Block range per eth_getLogs request; the Staking scan passes its own (ETH_LOG_STEP).
  const STEP = 200_000;
  const getLogs = async (address: string, topics: (string | string[] | null)[], from: number, to: number, step = STEP) => {
    const logs: Log[] = [];
    for (let start = from; start <= to; start += step) {
      const end = Math.min(start + step - 1, to);
      logs.push(
        ...(await call<Log[]>("eth_getLogs", [{ address, topics, fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}` }])),
      );
    }
    return logs.sort(order);
  };

  const times = new Map<number, number>();
  const blockTime = async (log: Pick<Log, "blockNumber" | "blockTimestamp">): Promise<number> => {
    if (log.blockTimestamp) return Number(log.blockTimestamp);
    const n = Number(log.blockNumber);
    let t = times.get(n);
    if (t === undefined) {
      t = Number((await call<{ timestamp: string }>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false])).timestamp);
      times.set(n, t);
    }
    return t;
  };

  const finalized = async () => Number((await call<{ number: string }>("eth_getBlockByNumber", ["finalized", false])).number);

  return { call, getLogs, blockTime, finalized };
}

export type Rpc = ReturnType<typeof rpcClient>;

export const order = (a: Log, b: Log) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex);
export const word = (data: string, i: number) => BigInt(`0x${data.slice(2 + 64 * i, 2 + 64 * (i + 1)) || "0"}`);
export const topicAddress = (topic: string) => `0x${topic.slice(26)}`.toLowerCase();
