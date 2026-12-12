import { PUBLIC_FALLBACKS, rpcPost } from "@/lib/rpc-failover";

// The rollup reports the next unused fill ID. Solana reports the last
// settled ID. A gap alone cannot tell us why settlement is behind.
const BASE_UPSTREAM = process.env.BASE_RPC_UPSTREAM || PUBLIC_FALLBACKS.base;
const ER_UPSTREAM = process.env.ER_RPC_UPSTREAM || PUBLIC_FALLBACKS.er;

async function readAccount(
  layer: "base" | "er",
  address: string,
  dataSlice?: { offset: number; length: number }
) {
  const primary = layer === "base" ? BASE_UPSTREAM : ER_UPSTREAM;
  const out = await rpcPost(primary, PUBLIC_FALLBACKS[layer], {
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [address, { encoding: "base64", ...(dataSlice ? { dataSlice } : {}) }],
  });
  const b64 = (out?.json as { result?: { value?: { data?: string[] } } })?.result?.value?.data?.[0];
  return typeof b64 === "string" ? Buffer.from(b64, "base64") : null;
}

async function readLag(): Promise<{ nextFill: number; settled: number } | null> {
  try {
    // Imported inside the try: @/lib/manifest THROWS on evaluation when
    // deploy.json is absent, and the landing page must not 500 because a build
    // artefact is missing.
    const { MARKET, ORDER_BOOK } = await import("@/lib/manifest");
    const { decodeMarket } = await import("@/lib/slipstream/accounts");

    // EACH ACCOUNT FROM THE LAYER THAT ACTUALLY OWNS IT. The market lives on
    // L1. The order book is DELEGATED, so on L1 it is owned by the delegation
    // program and its data is a stale pre-delegation snapshot -- measured
    // 2026-09-04, L1 reports nextFillSequence = 10 while the ER reports 53,734.
    // Reading the book from base would have printed a settlement lag that is not
    // merely wrong but negative; the `nextFill < settled` guard below caught it,
    // which is the only reason a nonsense number never shipped.
    const [marketBuf, bookHeader] = await Promise.all([
      readAccount("base", MARKET.toBase58()),
      // Header only. decodeOrderBook refuses a short buffer by design, and the
      // full account is ~626 KB -- an absurd read for one u64, on every
      // revalidation, for a line of text.
      readAccount("er", ORDER_BOOK.toBase58(), { offset: 0, length: 48 }),
    ]);
    if (!marketBuf || !bookHeader || bookHeader.length < 48) return null;

    const settled = decodeMarket(marketBuf).lastSettledSequence;
    // nextFillSequence is u64 LE at byte 40 (accounts.ts:475). Read here rather
    // than via decodeOrderBook for the reason above.
    const nextFill = Number(bookHeader.readBigUInt64LE(40));
    if (!Number.isSafeInteger(nextFill) || !Number.isSafeInteger(settled) || nextFill <= settled) return null;
    return { nextFill, settled };
  } catch {
    return null;
  }
}

export async function SettlementStatus() {
  const lag = await readLag();

  return (
    <p className="mt-6 text-[14px] leading-relaxed text-[var(--t-text-2)] tnum">
      {lag ? (
        <>
          {lag.nextFill - lag.settled > 1 && (
            <strong>Settlement is behind. Positions may stay pending. </strong>
          )}
          Solana last settled fill {lag.settled.toLocaleString("en-US")}.
          The next rollup fill ID is {lag.nextFill.toLocaleString("en-US")}.
        </>
      ) : (
        "Settlement status is unavailable. Avoid trading until settlement resumes."
      )}
    </p>
  );
}

/**
 * The three addresses this page's claims rest on, linked to the explorer.
 *
 * The only element here a sceptic can actually check. It lives in this file
 * because it needs the same guarded @/lib/manifest import as the lag reader —
 * that module throws at evaluation when deploy.json is missing, so both have to
 * reach it inside a try rather than at module scope.
 */
export async function VerifyLinks() {
  let rows: { label: string; address: string; layer: "base" | "er" }[];
  let href: (a: string, l: "base" | "er") => string;
  try {
    const { PROGRAM_ID, MARKET, ORDER_BOOK, explorerAddress } = await import("@/lib/manifest");
    href = explorerAddress;
    rows = [
      { label: "Program", address: PROGRAM_ID.toBase58(), layer: "base" },
      { label: "Market", address: MARKET.toBase58(), layer: "base" },
      { label: "Order book", address: ORDER_BOOK.toBase58(), layer: "er" },
    ];
  } catch {
    return null;
  }

  return (
    <div className="mt-8">
      <h2 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--t-text-3)]">
        Verify it yourself
      </h2>
      <ul className="mt-3 space-y-1.5">
        {rows.map((r) => (
          <li key={r.label} className="flex flex-wrap items-baseline gap-x-3 text-[13px]">
            <span className="w-[86px] shrink-0 text-[var(--t-text-3)]">{r.label}</span>
            <a
              href={href(r.address, r.layer)}
              target="_blank"
              rel="noopener noreferrer"
              className="tnum break-all text-[var(--t-link)] underline underline-offset-4"
            >
              {r.address}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
