# fillwatch: design

## Problem

When a swap built by the 0x API reverts, the person who sees it first is usually an integrator's
support engineer, holding a transaction hash and a user who wants to know what happened. The
explorer shows `execution reverted` and maybe an error name. Getting from there to "the market
maker's RFQ quote expired 9 seconds before your transaction landed; requote" means decoding
Settler calldata, reading a call trace, knowing which Permit2 signature belongs to whom, and
checking the wallet's state at the right moment. That takes an engineer who knows Settler
internals, and it happens many times a day across every integrator.

fillwatch does that work from one input, `(chainId, txHash)`, and returns:

- a **code** from a small fixed set (`SLIPPAGE`, `TAKER_ALLOWANCE`, `RFQ_MAKER_FAILED`, …), so
  failures can be counted, alerted on and routed;
- **who has to act** (`user`, `integrator`, `market`, `maker`, `token`, `attacker`), which
  decides whether the fix is "requote", "change your integration" or "nothing, it's working";
- a summary a support agent can paste to a user, a concrete fix, and the **evidence**, where
  every claim can be checked onchain.

## Non-goals

- Pending or dropped transactions (only mined ones have a trace).
- Successful trades that filled worse than expected (a different question: execution quality).
- Being an official 0x tool. It uses only public chain data and 0x's open-source contracts.

## Pipeline

```
tx hash
  │
  ├─ fetch tx + receipt
  ├─ decode ──────────── AllowanceHolder.exec → Settler.execute(slippage, actions[], zid)
  │                       actions decoded with ISettlerActions ABI (generated from 0x-settler source)
  │
  ├─ in parallel:
  │   ├─ trace ────────── debug_traceTransaction (callTracer) → root-cause frame
  │   ├─ evidence ─────── state at parent block: allowance, balance, Permit2 nonce bitmap,
  │   │                   EIP-7702 code, Deployer.deployInfo(settler), taker's earlier txs in block
  │   ├─ top-of-block ─── eth_call of the same tx on the parent state, with the real block's
  │   │   replay          number and timestamp
  │   └─ route probe ──── same calldata with minAmountOut = 2²⁵⁶−1: Settler reverts with
  │                       TooMuchSlippage(actual), which is the exact output of this route at
  │                       the start of the block
  │
  └─ diagnose ────────── ordered rules over all of the above → Diagnosis
```

### Why trace first, state second

The first version checked the wallet's allowance at the parent block and blamed a missing
approval if it was too low. A real transaction (`0xfb7d81d5…`) disproved that: the user approved
AllowanceHolder **earlier in the same block**, so the pre-block allowance was 0, but the
trade's `transferFrom` succeeded. It actually failed later, in a pool. The rule now is that the
trace is ground truth and pre-block state is a hint:

- funding (allowance/balance) is blamed only if the trace shows the taker's pull failed;
- without a trace, it is blamed only if the taker sent nothing else earlier in the block;
- the taker's earlier same-block transactions are always listed as evidence.

This case is a regression test (`test/unit.test.ts`) on the recorded real trace.

### Finding the root cause in a trace

A reverted frame's revert is caused by its **last** failing child (nothing runs after a
revert), unless that child's failure was caught. Settler and venues catch failures on purpose
(SELECT trials, probing `balanceOf`), so earlier failing children are ignored. Walking down the
last failing child while its revert bytes equal its parent's finds where a bubbled revert
started. Where the bytes change, the parent raised its own error: report both the parent's error
and the child that triggered it.

### Counterfactual replays

Replays answer "what would have changed the outcome?", which a trace alone can't:

| Replay | Question it answers |
|---|---|
| Same tx on parent state | Did something earlier in the block break it (competition, sandwich), or was it doomed when it was signed? |
| `minAmountOut = 2²⁵⁶−1` | How much would this route have delivered? Uses Settler's own slippage error as a quoting oracle; no simulation of venue math needed. |
| Gas limit × 3 | Was gas really the problem, or did it revert for another reason near the limit? |

Replays run on the parent block's state **with the failed transaction's block number and
timestamp overridden**. Without the timestamp override, an RFQ quote that expired 9 seconds
before inclusion replays successfully (the parent block is 12 seconds earlier), and the tool
would wrongly blame competition inside the block. Found on `0xf17aa623…`.

### Decoding calldata the way Settler does

Solidity's ABI decoder rejects some calldata that Settler executes. Settler's `CalldataDecoder`
skips bounds checks, allows negative offsets, and reads past the end of calldata as zeros. A bot
in the fixtures declares a 0xffff-byte length for its first action. fillwatch falls back to a
decoder that mirrors Settler's rules, so it can explain any transaction Settler would accept.

### Is the target even 0x?

Every Settler is registered in the Deployer (`0x00000000000004533F…`). `deployInfo(settler)`
authenticates it and gives its flavor and deployment number; `ownerOf(feature)` and
`prev(feature)` tell whether it was current, in its dwell period, or retired when the
transaction ran. `AllowanceHolder.exec` aimed at anything other than a Settler is never
produced by the 0x API. In the fixtures it is someone trying to make AllowanceHolder call
`Permit2.transferFrom` on a third party's tokens, a confused-deputy probe. That gets its own code
(`ALLOWANCE_HOLDER_MISUSE`, party `attacker`).

### Unknown errors

Errors from Settler, Permit2 and common token libraries are decoded from ABIs. Errors from the
hundreds of venues behind `BASIC` are not, so unknown selectors are looked up in public
signature databases (Sourcify's 4byte, then OpenChain) with a 3-second timeout. A match is
accepted only if it parses and its selector recomputes to the same 4 bytes. That is how
`0xbb2875c3` became `InsufficientOutput()`, which the rules then classify as slippage enforced
by the pool rather than a broken venue.

## Diagnosis rules (in order)

Order matters: the first match wins, and more specific evidence comes first.

1. Target not in the Deployer registry → `SETTLER_NOT_GENUINE`
2. Out-of-gas frame in the path, or gas ≥ 97 % used with empty revert → `OUT_OF_GAS`
   (confirmed by the ×3 gas replay)
3. `TooMuchSlippage` → `SLIPPAGE`, split into "stale before the block" vs "moved inside the
   block" using the route probe
4. Taker's pull failed (or no trace and nothing earlier in block) and allowance/balance short →
   `TAKER_ALLOWANCE` / `TAKER_BALANCE`
5. Native value errors → `NATIVE_VALUE`
6. Permit2 failure: decode the Permit2 call in the trace and compare `owner` to the taker.
   Not the taker → `RFQ_MAKER_FAILED`. Taker: spent nonce → `TAKER_PERMIT_REUSED`, expired →
   `TAKER_PERMIT_EXPIRED`, EIP-7702 code on the account → `TAKER_SIGNATURE_EIP7702`, else
   `TAKER_SIGNATURE_INVALID`
7. Settler's own deadline (`SignatureExpired` outside Permit2) → `DEADLINE`
8. A deeper frame failed: ERC-20 call → `TOKEN_REVERTED`; venue error that names an output
   minimum → `SLIPPAGE`; anything else → `VENUE_REVERTED`. The failing action is found by
   matching the frame's address against each action's arguments.
9. Retired Settler → `SETTLER_RETIRED`
10. Otherwise `UNKNOWN`, with the evidence gathered so far

## API

`GET /v1/explain/{chainId}/{hash}` (see `openapi.json`).

- Mined transactions never change, so results are cached (LRU, `cache-control: immutable`) and
  concurrent requests for the same hash share one computation.
- Errors are typed: 400 bad input, 404 not mined, 422 not a 0x trade, 429 rate limited, 502 RPC
  failure. The RPC failing is never reported as a trade failure: `eth_call` errors are checked for
  revert data before being treated as reverts.
- A per-IP token bucket protects the shared public RPCs.

## What production would need

- **RPC capacity.** Free dRPC serves archive state and traces but rate-limits quickly. A paid
  archive node per chain, or 0x's own nodes, plus a trace cache keyed by hash.
- **Backfill and stream mode.** Run every failed Settler transaction through the explainer as
  blocks arrive and store the codes. Failure rate by code × chain × integrator × source is the
  dashboard that tells the API team where quotes go wrong (for example "RFQ maker X's quotes
  expire before inclusion 3 % of the time on Base").
- **Feedback into quoting.** `SLIPPAGE` split into "stale" vs "in-block" is a direct signal for
  slippage defaults and MEV protection per pair. `OUT_OF_GAS` by source tells you which gas
  estimates are too tight.
- **Gasless and meta-transaction flows.** `executeMetaTxn` is decoded, but the counterfactual
  route probe is skipped because the taker's signature covers the slippage struct.
- **Cross-chain.** Same approach for bridge legs: decode the source-chain Settler call, then
  follow the bridge's message to the destination chain.
