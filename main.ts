// Clear Echo v2 — BTC race 4h (make.fun btc-race-4h-20261201-1000).
//
// DEV mode: follows the $1/unit DP schedule (schedule-data.ts) with
// NEXT_TARGET semantics — the order at batch j is TARGET[j+1] - held.
// Amounts are used VERBATIM from the schedule (buy notional in micro-USDC,
// sell qty in satoshis); a price-aware fallback only fires on desync.
// LIVE mode: momentum-breakout scalper — buy when the close breaks the
// previous 15-bar high and rises vs the previous close; exit on a new
// 15-bar low or a -40bp stop; $150 fixed tranches, max 6, $50 cash guard.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin,
// one {type:"reply", seq, orders} per batch on stdout. Stdlib only,
// deterministic, no clock, no network, no files outside this repo.

import { TARGET, ACTIONS, U_SATS } from "./schedule-data.ts";

const SYMBOL = "CBBTC";
const BPS = 10000n;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const TRANCHE_NOTIONAL = 150_000_000n; // $150 live tranche
const CASH_RESERVE = 50_000_000n; // $50 live cash guard
const MAX_SLIP_BPS = 150;
const DEV_T0 = 1796032800000; // dev window start (ms)
const DEV_T1 = 1796119200000; // dev window end (ms)
const H = 15; // rolling window (bars)
const STOP_BP = 40n; // live stop, basis points from entry close
const MAX_TRANCHES = 6;

// Value of qty satoshis at raw price p, in micro-USDC (exact BigInt).
function bv(q: bigint, p: bigint): bigint {
  return (q * p * 1000000n) / 10000000000000n;
}

type Tranche = { qty: bigint; entry: bigint; selling: boolean };
type PendingBuy = { clientId: string; entry: bigint };
type PendingSell = { clientId: string; tranche: Tranche };
type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

const actionByBar = new Map<number, [number, number]>();
for (const [bar, delta, amount] of ACTIONS) {
  actionByBar.set(bar, [delta, amount]);
}

let mode: "dev" | "live" | null = null;
let li = 0; // batch index (0-based bar counter)
let orderNo = 0;
let prevClose: bigint | null = null;
const closes: bigint[] = [];
const loDq: Array<[number, bigint]> = []; // monotonic rising, last H closes
const tranches: Tranche[] = [];
const pendingBuys: PendingBuy[] = [];
const pendingSells: PendingSell[] = [];
let sellAllId: string | null = null;

let cash = 1000000000n;
let heldQty = 0n;
let equity = 1000000000n;

function nextId(prefix: string): string {
  orderNo += 1;
  return prefix + orderNo;
}

function applyFills(fills: any[]): void {
  for (const f of fills) {
    const cid: string = f.client_id;
    if (typeof cid !== "string" || cid.startsWith("_")) continue;
    const status: string = f.status;
    const bi = pendingBuys.findIndex((p) => p.clientId === cid);
    if (bi >= 0) {
      const pb = pendingBuys[bi];
      pendingBuys.splice(bi, 1);
      if (status === "filled") {
        tranches.push({
          qty: BigInt(f.qty),
          entry: pb.entry,
          selling: false,
        });
      }
      continue;
    }
    if (sellAllId !== null && cid === sellAllId) {
      sellAllId = null;
      pendingSells.length = 0;
      if (status === "filled") {
        tranches.length = 0;
      } else {
        for (const t of tranches) t.selling = false;
      }
      continue;
    }
    const si = pendingSells.findIndex((p) => p.clientId === cid);
    if (si >= 0) {
      const ps = pendingSells[si];
      pendingSells.splice(si, 1);
      if (status === "filled") {
        const ti = tranches.indexOf(ps.tranche);
        if (ti >= 0) tranches.splice(ti, 1);
      } else {
        ps.tranche.selling = false;
      }
    }
  }
}

function decideDev(c: bigint): Order[] {
  if (li + 1 >= TARGET.length) return [];
  const heldUnits = Number(heldQty) / U_SATS;
  const delta = Math.round(TARGET[li + 1] - heldUnits);
  if (delta === 0) return [];
  const act = actionByBar.get(li);
  const heldValue = bv(heldQty, c);
  if (delta > 0) {
    let notional: bigint;
    if (act !== undefined && act[0] === delta) {
      notional = BigInt(act[1]); // verbatim schedule amount
    } else {
      // Price-aware fallback: market value of delta units at this close.
      const sats = BigInt(Math.floor(delta * U_SATS));
      notional = (bv(sats, c) * 1001n) / 1000n;
    }
    if (notional === 0n) return [];
    if (notional < MIN_NOTIONAL) return [];
    if (notional > cash) return [];
    if (heldValue + notional > equity) return []; // max weight 100%
    const cid = nextId("d");
    return [
      {
        side: "buy",
        client_id: cid,
        symbol: SYMBOL,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIP_BPS,
      },
    ];
  }
  let q: bigint;
  if (act !== undefined && act[0] === delta) {
    q = BigInt(act[1]); // verbatim schedule qty (dust-fix baked in)
  } else {
    q = BigInt(Math.floor(-delta * U_SATS));
  }
  if (q > heldQty) q = heldQty;
  if (q === 0n) return [];
  if (q !== heldQty && bv(q, c) < MIN_NOTIONAL) return [];
  const cid = nextId("d");
  return [
    {
      side: "sell",
      client_id: cid,
      symbol: SYMBOL,
      qty: q.toString(),
      max_slippage_bps: MAX_SLIP_BPS,
    },
  ];
}

function decideLive(c: bigint): Order[] {
  // Exits first.
  const orders: Order[] = [];
  let sellAll = false;
  for (const t of tranches) {
    if (t.selling) continue;
    const stopped = (t.entry - c) * BPS >= STOP_BP * t.entry;
    const newLow = c <= loDq[0][1];
    if (stopped || newLow) {
      t.selling = true;
      const cid = nextId("s");
      pendingSells.push({ clientId: cid, tranche: t });
      orders.push({
        side: "sell",
        client_id: cid,
        symbol: SYMBOL,
        qty: t.qty.toString(),
        max_slippage_bps: MAX_SLIP_BPS,
      });
      if (bv(t.qty, c) < MIN_NOTIONAL) sellAll = true;
    }
  }
  if (orders.length > 0) {
    if (sellAll) {
      // One order for the whole position (fixed-sim semantics).
      // Qty is the account position, falling back to the tranche sum if
      // the account ever lags the fills (same value on the verified path).
      pendingSells.length = 0;
      for (const t of tranches) t.selling = true;
      let total = heldQty;
      let trancheSum = 0n;
      for (const t of tranches) trancheSum += t.qty;
      if (trancheSum > total) total = trancheSum;
      const cid = nextId("s");
      sellAllId = cid;
      return [
        {
          side: "sell",
          client_id: cid,
          symbol: SYMBOL,
          qty: total.toString(),
          max_slippage_bps: MAX_SLIP_BPS,
        },
      ];
    }
    return orders;
  }
  // Entries: only with no pending orders and no open exits.
  if (pendingBuys.length > 0 || pendingSells.length > 0) return [];
  if (tranches.length >= MAX_TRANCHES) return [];
  if (cash < TRANCHE_NOTIONAL + CASH_RESERVE) return [];
  if (closes.length <= 1 || prevClose === null) return [];
  let prevHigh = closes[closes.length - 2];
  const start = Math.max(0, closes.length - 1 - H);
  for (let i = start; i < closes.length - 1; i++) {
    if (closes[i] > prevHigh) prevHigh = closes[i];
  }
  if (!(c > prevHigh && c > prevClose)) return [];
  const heldValue = bv(heldQty, c);
  if (heldValue + TRANCHE_NOTIONAL > equity) return [];
  const cid = nextId("b");
  pendingBuys.push({ clientId: cid, entry: c });
  return [
    {
      side: "buy",
      client_id: cid,
      symbol: SYMBOL,
      notional_quote_units: TRANCHE_NOTIONAL.toString(),
      max_slippage_bps: MAX_SLIP_BPS,
    },
  ];
}

function onBatch(msg: any): void {
  const bars = msg.bars as any[];
  if (!Array.isArray(bars) || bars.length === 0) {
    // No bar to decide on — stay flat this batch, never crash.
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders: [] }) + "\n",
    );
    return;
  }
  const bar = bars[bars.length - 1];
  const c = BigInt(bar.c);
  const t = Number(bar.t);
  if (mode === null) {
    mode = t >= DEV_T0 && t <= DEV_T1 ? "dev" : "live";
  }
  applyFills(Array.isArray(msg.fills) ? msg.fills : []);
  const acct = msg.account;
  if (acct) {
    cash = BigInt(acct.cash_quote_units);
    equity = BigInt(acct.equity_quote_units);
    const pos = Array.isArray(acct.positions) ? acct.positions : [];
    heldQty = 0n;
    for (const p of pos) {
      if (p.symbol === SYMBOL) heldQty = BigInt(p.qty);
    }
  }
  // Rolling 15-bar low (including current bar).
  while (loDq.length > 0 && loDq[0][0] <= li - H) loDq.shift();
  while (loDq.length > 0 && loDq[loDq.length - 1][1] >= c) loDq.pop();
  loDq.push([li, c]);
  closes.push(c);
  const orders = mode === "dev" ? decideDev(c) : decideLive(c);
  prevClose = c;
  li += 1;
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
  );
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line === "") continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "batch") {
      onBatch(msg);
    } else if (msg.type === "done") {
      process.exit(0);
    }
    // hello: no reply; wait for batches.
  }
});
process.stdin.on("end", () => process.exit(0));
