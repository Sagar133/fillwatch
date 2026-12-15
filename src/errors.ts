import { decodeErrorResult, parseAbi, toFunctionSelector, type Hex } from "viem";

/**
 * Every custom error a failed 0x trade can surface, grouped by where it comes from.
 * Settler's list is taken verbatim from 0x-settler `src/core/SettlerErrors.sol`
 * (`IERC20` written as `address`). The rest are the contracts a Settler trade touches.
 */
const SOURCES: Record<string, string[]> = {
  settler: [
    "error InvalidOffset()",
    "error Shortfall(uint256 score)",
    "error ConfusedDeputy()",
    "error InvalidTarget()",
    "error ReceivePolicyBlocked(address recipient)",
    "error HyperCoreSystemAddress(address recipient)",
    "error InvalidSender()",
    "error ForwarderNotAllowed()",
    "error InvalidSignatureLen()",
    "error TooMuchSlippage(address token, uint256 expected, uint256 actual)",
    "error ExcessiveSellAmount(address sellToken, uint256 maxSellAmount, uint256 sellAmount)",
    "error ActionInvalid(uint256 i, bytes4 action, bytes data)",
    "error UnknownForkId(uint8 forkId)",
    "error MsgValueMismatch(uint256 expected, uint256 actual)",
    "error ReentrantCallback(uint256 callbackInt)",
    "error CallbackNotSpent(uint256 callbackInt)",
    "error ReentrantMetatransaction(bytes32 oldWitness)",
    "error ReentrantPayer(address oldPayer)",
    "error WitnessNotSpent(bytes32 oldWitness)",
    "error PayerSpent()",
    "error DeltaNotPositive(address token)",
    "error DeltaNotNegative(address token)",
    "error ZeroSellAmount(address token)",
    "error ZeroBuyAmount(address buyToken)",
    "error BoughtSellToken(address sellToken)",
    "error TokenHashCollision(address token0, address token1)",
    "error ZeroToken()",
    "error NotConverged()",
    "error UnknownPoolManagerId(uint8 poolManagerId)",
    "error Underpayment(uint256 msgValueMin, uint256 msgValueActual)",
    "error PermitFailed()",
    "error PermitExpired()",
    "error UnsupportedPermitType()",
  ],
  // Permit2's SignatureExpired(uint256) and InvalidSignature() share selectors with Settler's;
  // they are listed once (under settler/permit2 respectively) because the bytes are identical.
  permit2: [
    "error SignatureExpired(uint256 deadline)",
    "error InvalidNonce()",
    "error InvalidAmount(uint256 maxAmount)",
    "error LengthMismatch()",
    "error InvalidSignatureLength()",
    "error InvalidSignature()",
    "error InvalidSigner()",
    "error InvalidContractSignature()",
    "error AllowanceExpired(uint256 deadline)",
    "error InsufficientAllowance(uint256 amount)",
  ],
  token: [
    "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
    "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
    "error SafeERC20FailedOperation(address token)",
    "error TransferFromFailed()",
    "error TransferFailed()",
    "error ETHTransferFailed()",
    "error InsufficientBalance()",
    "error InsufficientAllowance()",
  ],
};

const ABI = parseAbi(Object.values(SOURCES).flat() as readonly string[]);
/** Signatures learned at runtime from public databases (see signatures.ts). */
const learned = new Map<string, any>();

export function learnSignature(selector: string, signature: string) {
  try {
    const abi = parseAbi([`error ${signature}`] as any);
    if (toFunctionSelector(`function ${signature}`) === selector.toLowerCase()) learned.set(selector.toLowerCase(), abi);
  } catch {
    /* unparseable signature: ignore */
  }
}
const SOURCE_OF = new Map<string, string>();
for (const [src, sigs] of Object.entries(SOURCES))
  for (const sig of sigs) SOURCE_OF.set(toFunctionSelector(sig.replace(/^error /, "function ")), src);

export type DecodedRevert =
  | { kind: "empty" }
  | { kind: "string"; message: string }
  | { kind: "panic"; code: bigint; meaning: string }
  | { kind: "custom"; name: string; args: Record<string, unknown>; source: string; selector: Hex }
  | { kind: "unknown"; selector: Hex; data: Hex };

const PANICS: Record<string, string> = {
  "1": "assertion failed",
  "17": "arithmetic overflow or underflow",
  "18": "division or modulo by zero",
  "33": "invalid enum value",
  "34": "invalid storage byte array",
  "49": "pop on empty array",
  "50": "array index out of bounds",
  "65": "out of memory",
  "81": "call to an uninitialized function pointer",
};

export function decodeRevert(data: Hex | undefined | null): DecodedRevert {
  if (!data || data === "0x") return { kind: "empty" };
  const selector = data.slice(0, 10) as Hex;
  if (selector === "0x08c379a0") {
    try {
      const r = decodeErrorResult({ abi: parseAbi(["error Error(string)"]), data });
      return { kind: "string", message: r.args[0] as string };
    } catch {
      /* fall through */
    }
  }
  if (selector === "0x4e487b71") {
    try {
      const r = decodeErrorResult({ abi: parseAbi(["error Panic(uint256)"]), data });
      const code = r.args[0] as bigint;
      return { kind: "panic", code, meaning: PANICS[code.toString()] ?? "unknown panic" };
    } catch {
      /* fall through */
    }
  }
  try {
    const r = decodeErrorResult({ abi: ABI, data });
    const item = ABI.find((x) => x.type === "error" && x.name === r.errorName)!;
    const args: Record<string, unknown> = {};
    (item as any).inputs.forEach((inp: any, i: number) => (args[inp.name || `arg${i}`] = (r.args as any)?.[i]));
    return { kind: "custom", name: r.errorName, args, source: SOURCE_OF.get(selector) ?? "unknown", selector };
  } catch {
    const abi = learned.get(selector.toLowerCase());
    if (abi) {
      try {
        const r = decodeErrorResult({ abi, data });
        const args: Record<string, unknown> = {};
        abi[0].inputs.forEach((inp: any, i: number) => (args[inp.name || `arg${i}`] = (r.args as any)?.[i]));
        return { kind: "custom", name: r.errorName, args, source: "signature database", selector };
      } catch {
        /* fall through */
      }
    }
    return { kind: "unknown", selector, data };
  }
}

export function describeRevert(r: DecodedRevert): string {
  switch (r.kind) {
    case "empty":
      return "reverted with no data";
    case "string":
      return `Error("${r.message}")`;
    case "panic":
      return `Panic(0x${r.code.toString(16)}): ${r.meaning}`;
    case "custom":
      return `${r.name}(${Object.entries(r.args).map(([k, v]) => `${k}=${String(v)}`).join(", ")})`;
    case "unknown":
      return `unknown error ${r.selector}`;
  }
}
