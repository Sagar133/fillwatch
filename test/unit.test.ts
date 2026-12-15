/**
 * Offline tests. Traces and calldata are real mainnet data recorded into test/fixtures, so these
 * run without network access and still exercise the code on what Settler actually produces.
 */
import { readFileSync } from "node:fs";
import { encodeErrorResult, parseAbi, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { decodeAllowanceHolderMisuse, decodeLikeSettler, decodeTrade } from "../src/decode.js";
import { diagnose, type Context } from "../src/diagnose.js";
import { decodeRevert, describeRevert } from "../src/errors.js";
import type { Evidence } from "../src/evidence.js";
import { findRootCause, takerPull, type Frame } from "../src/trace.js";

const load = (p: string) => JSON.parse(readFileSync(new URL(`./fixtures/${p}`, import.meta.url), "utf8"));
const tx = (p: string) => {
  const t = load(`tx/${p}.json`);
  return { ...t, value: BigInt(t.value) };
};

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const TAKER = "0x1111111111111111111111111111111111111111" as Address;

describe("decodeRevert", () => {
  it("decodes Settler's TooMuchSlippage", () => {
    const data = encodeErrorResult({
      abi: parseAbi(["error TooMuchSlippage(address token, uint256 expected, uint256 actual)"]),
      errorName: "TooMuchSlippage",
      args: [WETH, 100n, 99n],
    });
    const r = decodeRevert(data);
    expect(r).toMatchObject({ kind: "custom", name: "TooMuchSlippage", source: "settler", args: { expected: 100n, actual: 99n } });
  });

  it("decodes Permit2 errors seen in real failures", () => {
    expect(decodeRevert("0x756688fe")).toMatchObject({ kind: "custom", name: "InvalidNonce", source: "permit2" });
    expect(describeRevert(decodeRevert("0xcd21db4f000000000000000000000000000000000000000000000000000000006b211bba"))).toBe(
      "SignatureExpired(deadline=1797331898)",
    );
  });

  it("decodes Error(string) and Panic", () => {
    const s = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["ERC20: transfer amount exceeds allowance"] });
    expect(decodeRevert(s)).toEqual({ kind: "string", message: "ERC20: transfer amount exceeds allowance" });
    const p = encodeErrorResult({ abi: parseAbi(["error Panic(uint256)"]), errorName: "Panic", args: [0x11n] });
    expect(decodeRevert(p)).toMatchObject({ kind: "panic", meaning: "arithmetic overflow or underflow" });
  });

  it("treats empty and unknown data distinctly", () => {
    expect(decodeRevert("0x").kind).toBe("empty");
    expect(decodeRevert("0xdeadbeef").kind).toBe("unknown");
  });
});

describe("findRootCause on real traces", () => {
  it("follows a bubbled revert from AllowanceHolder down to the token", () => {
    const rc = findRootCause(load("traces/0xfb7d81d5.json"))!;
    expect(rc.bubbled).toBe(true);
    expect(rc.path[0].to.toLowerCase()).toBe("0x0000000000001ff3684f28c67538d4d072c22734");
    // The real failure is a pool rejecting the swap, not the allowance: the taker approved
    // earlier in the same block, which pre-block state misses and the trace shows.
    expect(describeRevert(decodeRevert(rc.origin.output))).toBe('Error("IG")');
    expect(takerPull(load("traces/0xfb7d81d5.json"), "0xeb7ee9d33bc1f63952f5c084eff4d4bf62fde2e8")).toBe("ok");
  });

  it("finds the out-of-gas frame five calls deep inside a BASIC action", () => {
    const rc = findRootCause(load("traces/0xe5ab5d55.json"))!;
    expect(rc.path.length).toBeGreaterThanOrEqual(5);
    expect(rc.origin.error).toMatch(/out of gas/);
  });

  it("stops at Permit2 for an RFQ maker's spent nonce", () => {
    const rc = findRootCause(load("traces/0x7cabd579.json"))!;
    expect(rc.origin.to.toLowerCase()).toBe("0x000000000022d473030f116ddee9f6b43ac78ba3");
    expect(rc.origin.output).toBe("0x756688fe");
  });

  it("ignores failed calls that were caught", () => {
    // Settler probes and tolerates some failing calls; only the last failing child causes the revert.
    const tree: Frame = {
      type: "CALL", from: TAKER, to: WETH, input: "0x", error: "execution reverted", output: "0xaaaa",
      calls: [
        { type: "CALL", from: WETH, to: USDC, input: "0x01", error: "execution reverted", output: "0xbbbb" },
        { type: "CALL", from: WETH, to: TAKER, input: "0x02", error: "execution reverted", output: "0xaaaa" },
      ],
    };
    const rc = findRootCause(tree)!;
    expect(rc.origin.to).toBe(TAKER);
  });

  it("reports when a parent replaced its child's error with its own", () => {
    const tree: Frame = {
      type: "CALL", from: TAKER, to: WETH, input: "0x", error: "execution reverted", output: "0xaaaa",
      calls: [{ type: "CALL", from: WETH, to: USDC, input: "0x01", error: "execution reverted", output: "0xbbbb" }],
    };
    const rc = findRootCause(tree)!;
    expect(rc.bubbled).toBe(false);
    expect(rc.origin.to).toBe(WETH);
    expect(rc.cause?.to).toBe(USDC);
  });
});

describe("decoding", () => {
  it("decodes an AllowanceHolder trade", () => {
    const t = decodeTrade(tx("0xba886eac"))!;
    expect(t.entry).toBe("AllowanceHolder.exec");
    expect(t.sell?.via).toBe("AllowanceHolder");
    expect(t.actions.map((a) => a.name)).toEqual(["TRANSFER_FROM", "UNISWAPV2", "BASIC", "POSITIVE_SLIPPAGE", "BASIC"]);
    expect(t.nonStandardEncoding).toBe(false);
  });

  it("decodes hand-built calldata the way Settler does, not the way Solidity does", () => {
    // A bot declared a 0xffff-byte length for its first action, running past the end of calldata.
    // Solidity's decoder rejects that; Settler's CalldataDecoder reads zeros and executes it.
    const t = tx("0xf17aa623");
    expect(decodeLikeSettler(t.input)).not.toBeNull();
    const trade = decodeTrade(t)!;
    expect(trade.nonStandardEncoding).toBe(true);
    expect(trade.actions.map((a) => a.name)).toEqual(["TRANSFER_FROM", "RFQ", "POSITIVE_SLIPPAGE"]);
  });

  it("recognises AllowanceHolder.exec aimed at Permit2 as misuse, not a trade", () => {
    const t = tx("0x61796c69");
    expect(decodeTrade(t)).toBeNull();
    const m = decodeAllowanceHolderMisuse(t)!;
    expect(m.targetName).toBe("Permit2");
    expect(m.victim?.toLowerCase()).toBe("0x17b6faf2ed1a05dd378f2d5050b200a8c0d2c800");
  });
});

describe("diagnose", () => {
  const trade = decodeTrade(tx("0xba886eac"))!;
  const sellToken = trade.sell!.token;
  const ev = (over: Partial<Evidence> = {}): Evidence => ({
    block: { number: 100n, timestamp: 1_000n, txIndex: 5, txsBefore: 5 },
    parentBlock: 99n,
    settler: { genuine: true, feature: 2, flavor: "taker-submitted", nonce: 22, status: "current" },
    taker: { address: trade.taker, code: undefined },
    tokens: {},
    nativeBalance: 10n ** 18n,
    takerEarlierInBlock: [],
    sell: { balance: trade.sell!.amount * 2n, allowance: { spender: trade.allowanceHolder!.address, spenderName: "AllowanceHolder", amount: trade.sell!.amount * 2n } },
    ...over,
  });
  const ctx = (over: Partial<Context>): Context => ({
    trade,
    tx: { hash: "0x00" as Hex, gas: 500_000n, value: 0n, from: trade.taker },
    gasUsed: 200_000n,
    rootCause: null,
    topRevert: { kind: "empty" },
    evidence: ev(),
    topOfBlock: { outcome: "revert", data: "0x", revert: { kind: "empty" } },
    achievableAtTopOfBlock: null,
    ...over,
  });

  it("slippage: says whether the price moved before or inside the block", () => {
    const tooMuch = decodeRevert(
      encodeErrorResult({ abi: parseAbi(["error TooMuchSlippage(address token, uint256 expected, uint256 actual)"]), errorName: "TooMuchSlippage", args: [WETH, 1000n, 990n] }),
    );
    const inBlock = diagnose(ctx({ topRevert: tooMuch, achievableAtTopOfBlock: 1005n }));
    expect(inBlock.code).toBe("SLIPPAGE");
    expect(inBlock.summary).toMatch(/earlier in the block/);
    const stale = diagnose(ctx({ topRevert: tooMuch, achievableAtTopOfBlock: 980n }));
    expect(stale.summary).toMatch(/stale/);
  });

  const noAllowance = () => ({ sell: { balance: 10n ** 30n, allowance: { spender: trade.allowanceHolder!.address, spenderName: "AllowanceHolder" as const, amount: 0n } } });

  it("blames a missing approval when the trace shows the pull failed", () => {
    const d = diagnose(ctx({ evidence: ev(noAllowance()), takerPull: "failed" }));
    expect(d.code).toBe("TAKER_ALLOWANCE");
    expect(d.confidence).toBe("high");
  });

  it("does not blame the approval when the trace shows the tokens were pulled", () => {
    // Regression: 0xfb7d81d5 approved earlier in the same block; pre-block allowance was 0.
    const d = diagnose(ctx({ evidence: ev(noAllowance()), takerPull: "ok" }));
    expect(d.code).not.toBe("TAKER_ALLOWANCE");
  });

  it("does not trust pre-block allowance when the taker transacted earlier in the block", () => {
    const d = diagnose(ctx({ evidence: ev({ ...noAllowance(), takerEarlierInBlock: ["0xabc" as Hex] }) }));
    expect(d.code).not.toBe("TAKER_ALLOWANCE");
  });

  it("out of gas wins when the limit was hit with no revert data", () => {
    const d = diagnose(ctx({ gasUsed: 499_000n }));
    expect(d.code).toBe("OUT_OF_GAS");
  });

  it("refuses to bless a contract the Deployer doesn't know", () => {
    const d = diagnose(ctx({ evidence: ev({ settler: { genuine: false } }) }));
    expect(d.code).toBe("SETTLER_NOT_GENUINE");
  });

  it("blames the maker, not the user, when Permit2 rejects someone else's signature", () => {
    const rc = findRootCause(load("traces/0x7cabd579.json"))!;
    const d = diagnose(ctx({ rootCause: rc, topRevert: decodeRevert("0x756688fe") }));
    expect(d.code).toBe("RFQ_MAKER_FAILED");
    expect(d.party).toBe("maker");
  });

  it("flags EIP-7702 delegated wallets when Permit2 rejects the taker's signature", () => {
    const permitTrade = decodeTrade(tx("0xf17aa623"))!;
    const d = diagnose(
      ctx({
        trade: { ...permitTrade, taker: TAKER },
        topRevert: decodeRevert(encodeErrorResult({ abi: parseAbi(["error InvalidSigner()"]), errorName: "InvalidSigner" })),
        evidence: ev({ sell: undefined, taker: { address: TAKER, code: "0xef0100aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", eip7702Delegate: "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa" } }),
      }),
    );
    expect(d.code).toBe("TAKER_SIGNATURE_EIP7702");
  });

  void sellToken;
});
