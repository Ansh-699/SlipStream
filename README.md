<h1 align="center">Slipstream</h1>
<p align="center">
  <img src="frontend/assets/banner-slipstream.png" alt="Slipstream" width="620" height="300" />
</p>

<p align="center">
  <a href="https://slipstream.ansht.in"><strong>Devnet demo</strong></a> &nbsp;·&nbsp;
  <a href="https://slipstream.ansht.in/docs">Docs</a>
</p>

<p align="center">
  <a href="https://github.com/Ansh-699/SlipStream/actions/workflows/ci.yml"><img src="https://github.com/Ansh-699/SlipStream/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT" />
  <img src="https://img.shields.io/badge/Solana-devnet-14F195.svg" alt="Solana devnet" />
</p>

Slipstream is a **SOL perpetual futures exchange on Solana devnet**. A
[MagicBlock](https://www.magicblock.xyz/) Ephemeral Rollup matches orders by
price and time. The Solana program holds USDC and records settled positions.

> **Devnet status · 12 December 2026** — Settlement is behind. The
> [demo](https://slipstream.ansht.in/) reports a large gap between the rollup
> and Solana. The [status endpoint](https://slipstream.ansht.in/api/status)
> also reports stale funding. You can explore the [order book](https://slipstream.ansht.in/trade)
> without a wallet. Trades may stay pending and withdrawals may be delayed.
> Avoid new trades and deposits while settlement is stalled.

## What runs where

- **On the rollup**, the order book and a user-funded trading credit support
  limit and market orders. An expiring session key can place and cancel orders.
- **On Solana**, the vault, free collateral and positions remain on the base
  layer (L1). The user decides how much credit to delegate. The demo trusts
  the rollup operator to report fills correctly and has no fraud proofs.
- **Keepers** relay fills to L1, update funding, process trigger orders
  and liquidate undercollateralized positions. Matching alone does not
  update a settled position.

## How it does it

```mermaid
flowchart TB
  subgraph FE["Frontend · Next.js"]
    UI["Wallet · Margin × Leverage Order Form<br/>Live Pyth Charts · Order Book · Positions"]
  end

  subgraph ER["MagicBlock ER · ~10ms blocks"]
    OB["OrderBook (612KB)<br/>delegated execution"]
    TC["TradingCredit<br/>capped per-market allowance<br/>delegated during a session"]
  end

  subgraph L1["Solana L1"]
    BASE["free_collateral · Vault<br/>Positions · Funding<br/>(never delegated)"]
  end

  KEEP["Keepers (pm2 bots)<br/>settlement · funding · liquidation · twap · expiry"]

  UI -->|"/api/rpc/er (orders)"| OB
  UI -->|"/api/rpc/base (positions, balances)"| BASE
  BASE -->|"fund_trading_credit (capped)"| TC
  OB -->|"commit via small FillLog"| BASE
  KEEP --> OB
  KEEP --> BASE
```

- **Program** (`programs/`): written in Rust using **Pinocchio**.
  The 612 KB order book is one flat `#[repr(C)]`/`Pod` account read via **zero-copy**
  slices and grown in 10 KB chunks (Solana's per-CPI growth cap). 44 instructions,
  including keeper-executed SL/TP triggers and a mark-price freshness gate that
  refuses to settle closes off a stale/dead price feed.
- **Settlement** (`FillLog` pipeline): because the 612 KB book can't be committed to L1
  (size cap + a verified 10-commit-per-account limit), a tiny ~8 KB epoch-rotatable
  FillLog carries fills L1-ward: `mirror_fills` (ER) → `commit_fill_log` (ER→L1) →
  `settle_from_log` (L1). The book stays delegated forever, never committed.
- **Client SDK** (`client/`): PDA derivation, account decoders, instruction builders.
- **Keepers** (`keepers/`): off-chain bots that crank funding, liquidation, TWAP, expiry,
  and the settlement pipeline.
- **Frontend** (`frontend/`): Next.js app; routes all RPC through same-origin proxies to
  avoid CORS and stream live Pyth prices.

📖 **Full technical deep-dive:** [`docs/`](./docs/README.md) — 8 docs covering the
architecture, PDA storage, ephemeral rollups, the settlement pipeline, margin/funding/
liquidation math, session keys, the problems-and-solutions tour, and a glossary.

## Diagnosing settlement

The order book reports the next **unused** fill ID. The L1 market records the
last settled sequence. Subtracting these values counts one extra ID, and the
difference alone cannot tell you whether a missing fill is recoverable.
The funding timestamp in `/api/status` measures a separate keeper.

On 12 December 2026 the Solana cursor was 49,784. The rollup ring retained
IDs 57,991–62,086. The next required fill (49,785) was absent from the ring
and the market 0 logs checked on both ledgers (epochs 0–699). Recovering
the missing range requires historical records. Restarting the keeper alone
cannot replace those records.

1. Compare the L1 cursor across reads. Locate the next expected sequence in
   the committed fill logs and the rollup ring before rotating epochs.
2. Check the deployed program version and keeper logs. The
   [mirror instruction](programs/slipstream/src/instructions/mirror_fills.rs)
   drains copied entries. The [keeper](keepers/src/fill-log-keeper.ts)
   limits rotation when settlement stops advancing. A frontend deploy
   updates neither component.
3. For a blocked entry, check whether its missing accounts can be restored.
   [The recovery instruction](docs/04-settlement-and-the-fill-log.md)
   requires authority approval and cannot reconstruct a missing sequence.
   Verify recovery against a new L1 settlement and a separate funding update.

## Run / check locally

### Prerequisites
- Node 22 (the version used by CI). See the [frontend configuration](frontend/README.md)
  for RPC settings and optional embedded wallet sign-in.
- Rust and the Solana CLI with `cargo build-sbf` to build and test the program.

### Frontend
```bash
cd frontend
npm ci
npm run dev          # http://localhost:3000
```
The build reads live on-chain addresses from the committed `deploy.json` (copied into the
app by `scripts/copy-manifest.mjs`). No env vars are required to run against the live
devnet deployment. To point at a different RPC, set `BASE_RPC_UPSTREAM` / `ER_RPC_UPSTREAM`
(see [`frontend/README.md`](./frontend/README.md)).

### Verify functionality
```bash
# Program: lint + unit/mollusk tests (build the .so first — the mollusk tests
# execute the real compiled program). This is exactly what CI runs (see
# .github/workflows/ci.yml) — the two -A flags are intentional, not omitted:
# clippy::too-many-arguments trips on a few internal helpers that are clearer
# flat than split, and unexpected_cfgs is pinocchio's own entrypoint! macro
# expansion, not this crate's code.
cargo clippy -p slipstream --locked -- -D warnings -A clippy::too-many-arguments -A unexpected_cfgs
cargo build-sbf --manifest-path programs/slipstream/Cargo.toml
cargo test --manifest-path programs/slipstream/Cargo.toml --locked  # math/oracle unit tests
cargo test --manifest-path tests/unit/Cargo.toml --locked           # mollusk tests

# Frontend production build (type-checks + compiles)
cd frontend && npm run build
```

### Keepers (optional, for a self-hosted deployment)
```bash
cd keepers
cp .env.example .env       # set BASE_RPC / ER_RPC / KEEPER_KEYPAIR
npm ci --prefix ../client
npm ci
npm run funding            # or: liquidation · twap · expiry · fill-log-keeper
```

### On-chain addresses (devnet)
Source of truth is [`deploy.json`](./deploy.json). Current deployment:

| | Address |
|---|---|
| Program | `7qujfsb4ZPbQHYVZdqiXq1r8tVAMyyukX94obPqXbVwz` |
| Market (SOL-PERP) | `ECUp8pXzVLzxjVs8mtKBJma3mdcHf8zSC4cqPeBy8MPy` |
| OrderBook | `83zMFL6cHjgXkQ7KRNcgtHaZ1fhyNgxhM8aMpPpEnMqe` |
| Pyth SOL/USD feed | `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` |

## Repository layout

```
slipstream/
├── programs/slipstream/       # On-chain program (Pinocchio, Rust) — 44 instructions
├── client/                    # TypeScript client SDK (PDAs, decoders, ix builders)
├── keepers/                   # Off-chain bots (flat src/*.ts): fill-log, funding,
│   │                          #   liquidation+triggers, twap, expiry, market-maker, taker
│   ├── ecosystem.config.js    # pm2 process definitions
│   └── data/fills.db          # SQLite fills indexer (gitignored, keeper-written)
├── frontend/                  # Next.js trading UI (+ /api/rpc, /api/trades, /api/status)
├── tests/unit/                # Rust unit + mollusk (in-SVM) program tests
├── docs/                      # 8 technical docs + architecture diagrams
├── .github/workflows/ci.yml   # clippy + mollusk tests + tsc/eslint
└── deploy.json                # Live on-chain addresses (source of truth)
```

---

## Devnet trust model

| Property | Devnet design | Required for mainnet |
| --- | --- | --- |
| Fund safety | OrderBook (non-financial) + a capped, user-funded TradingCredit allowance delegated; `free_collateral`/vault/Position never delegated | Same boundary, plus fraud proofs / verifier |
| Fraud proofs | None | Required |
| Oracle model | Pyth fallback when Switchboard is unavailable | True dual-oracle + divergence + restricted mode |
| Oracle account binding | Not validated against market feeds | Must assert passed account == market feed |
| Switchboard On-Demand sigs | Not verified | Must verify |
| ER environment | Devnet only | Validate the target network and operator assumptions |
| TWAP | Self-computed on-chain accumulator | Same |

---

