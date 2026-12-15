# fillwatch

**Why did this 0x trade fail?** Give it a transaction hash; it tells you what broke, who has to
act, and how to fix it, with onchain evidence for every claim.

```
$ npx tsx src/cli/explain.ts 0xf17aa623c6eb884ab09888034db66047eee3e698c5987a604b0ba21e3e8451d1

entry: Settler.execute   taker: 0x8D878f6A…0EB449   (hand-built calldata)
route: TRANSFER_FROM → RFQ → POSITIVE_SLIPPAGE

■ The market maker's RFQ order could not be filled   [RFQ_MAKER_FAILED, high confidence, cause: maker]

Part of this route was an RFQ order signed by a market maker (0xB7131fC8…6aEd). Permit2 rejected
the maker's side with SignatureExpired: the maker's quote expired before the transaction landed.
Nothing was wrong with the user's wallet.

Fix: Requote. RFQ quotes are short-lived; if these failures cluster on one maker, report them …

Evidence:
  • Top-level revert: SignatureExpired(deadline=1797331898)
  • Settler 0xD2666EF1…46f4 is a genuine 0x taker-submitted Settler (deployment #22), current at that block.
  • Permit2.permitWitnessTransferFrom for owner 0xB7131fC8…6aEd (an RFQ market maker) failed with SignatureExpired.
  • Signature deadline 1797331898; block timestamp 1797331907, 9s past it.
```

It works on any transaction that goes through [0x Settler](https://github.com/0xProject/0x-settler),
directly or through AllowanceHolder, on Ethereum, Base, Arbitrum, Optimism, Polygon and BNB
Chain. It is an independent project, not affiliated with 0x.

## What it does

1. **Decodes the trade.** AllowanceHolder → Settler → each action (`UNISWAPV4_VIP`, `RFQ`,
   `BASIC`, …), using ABIs generated from the 0x-settler source. If Solidity's ABI decoder
   rejects the calldata, it falls back to Settler's own lax decoding rules.
2. **Finds where it broke** in the call trace, ignoring failed calls that were caught on purpose.
3. **Checks the wallet and the contracts** as of the parent block: allowance, balance, Permit2
   nonce, EIP-7702 delegation, whether the Settler is genuine and current in the 0x Deployer
   registry, and the taker's own earlier transactions in the same block.
4. **Replays the trade** to test what would have changed the outcome: on the state before the
   block (with the real block timestamp), with more gas, and with the slippage limit set to
   2²⁵⁶−1 so that Settler's own `TooMuchSlippage` error reports what the route would have
   delivered.
5. **Diagnoses** with ordered rules into one of 17 codes.

The design and the mistakes that shaped it are in [DESIGN.md](DESIGN.md).

## Measured on real failures

The fixtures are every failed Settler transaction found in ~500 consecutive Ethereum mainnet
blocks ([scripts/find-failures.ts](scripts/find-failures.ts)), not picked examples:

| Diagnosis | Count | Example |
|---|---|---|
| `SLIPPAGE` (Settler's final check, or a pool's own minimum) | 5 | `0xba886eac` |
| `RFQ_MAKER_FAILED` (maker nonce already spent / quote expired) | 2 | `0x7cabd579`, `0xf17aa623` |
| `OUT_OF_GAS` (once five calls deep inside a 1inch route in `BASIC`) | 2 | `0xe5ab5d55` |
| `VENUE_REVERTED` | 1 | `0xfb7d81d5` |
| `ALLOWANCE_HOLDER_MISUSE` (confused-deputy probe via Permit2) | 1 | `0x61796c69` |
| not a 0x trade (rejected with 422) | 1 | `0x26cf8e98` |

## Run it

Node 20+.

```bash
npm install
npm run explain -- <txHash> --chain 1           # CLI, add --json for machine output
npm start                                       # API + web page on http://localhost:8787
npm test                                        # offline tests on recorded real traces
FILLWATCH_LIVE=1 npx vitest run test/live.test.ts   # re-explain every mainnet fixture
```

By default it uses public dRPC endpoints, which serve archive state and traces but rate-limit
quickly. For steady use, point a chain at your own archive node with tracing:

```bash
FILLWATCH_RPC_1=https://your-archive-node npm start
```

## API

`GET /v1/explain/{chainId}/{hash}` returns the diagnosis, the decoded route, the failing call
path and timings. Results for mined transactions are cached and concurrent requests are
coalesced. Typed errors: 400, 404, 422 (not a 0x trade), 429, 502 (RPC failure, never reported
as a trade failure). Schema: [openapi.json](openapi.json).

## Layout

| File | |
|---|---|
| `src/decode.ts` | AllowanceHolder/Settler/action decoding, Settler-compatible lax decoder, misuse detection |
| `src/trace.ts` | Trace fetch with retries, root-cause search, "did the taker's tokens move?" |
| `src/evidence.ts` | State before the block, Deployer registry lookups |
| `src/replay.ts` | Counterfactual `eth_call`s with block overrides, route probe |
| `src/errors.ts`, `src/signatures.ts` | Revert decoding: Settler, Permit2, tokens, then public signature DBs |
| `src/diagnose.ts` | The rules |
| `src/explain.ts`, `src/server.ts`, `src/cli/` | Orchestration, HTTP API, CLI |
| `public/index.html` | Web page, no build step |
