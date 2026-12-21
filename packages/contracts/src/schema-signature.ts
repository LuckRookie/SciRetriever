/** Compact single-line wire signature projection for the contract schema DSL. */
export interface WireSignatureOptions {
  readonly maxLen?: number;
  readonly maxDepth?: number;
  readonly stubs?: Readonly<Record<string, string>>;
}
export interface SigCtx {
  readonly depth: number;
  readonly maxDepth: number;
  readonly stubs: Readonly<Record<string, string>>;
  readonly state: { truncated: boolean };
}
interface SigNode {
  readonly kind: string;
  readonly _presence?: "optional" | "defaulted";
  readonly _meta?:
    | {
        readonly description?: string;
        readonly stubKey?: string;
      }
    | undefined;
  readonly _toSig: (c: SigCtx) => string;
}

export const DEFAULT_SIG_LEN = 1400;
export const DEFAULT_SIG_DEPTH = 3;
const SIG_TRUNC_SUFFIX = "…; more_tools({tool})";
const SIG_KEYWORDS = new Set([
  "str",
  "int",
  "num",
  "bool",
  "any",
  "uuid",
  "sha256",
  "null",
  "unique",
]);

export const sigAtom = (v: string | number): string => {
  if (typeof v === "number") return String(v);
  return SIG_KEYWORDS.has(v) || v === "" || /[\s|{},:[\]()="]/u.test(v)
    ? JSON.stringify(v)
    : v;
};
export const sigRange = (min?: number, max?: number) =>
  min !== undefined && max !== undefined
    ? min === max
      ? `${min}`
      : `${min}..${max}`
    : min !== undefined
      ? `${min}..`
      : max !== undefined
        ? `..${max}`
        : "";
export const sigTypedRange = (t: string, min?: number, max?: number) => {
  const r = sigRange(min, max);
  return r ? `${t} ${r}` : t;
};
export const sigNoDesc = (node: SigNode, c: SigCtx): string => {
  const k = node._meta?.stubKey;
  return k && Object.hasOwn(c.stubs, k) ? c.stubs[k]! : node._toSig(c);
};
export const sigOf = (node: SigNode, c: SigCtx): string => {
  const k = node._meta?.stubKey;
  if (k && Object.hasOwn(c.stubs, k)) return c.stubs[k]!;
  const raw = node._toSig(c);
  const d = node._meta?.description;
  return d ? `${raw} ${JSON.stringify(d)}` : raw;
};
export const sigObject = (
  shape: Record<string, SigNode>,
  keys: readonly string[],
  c: SigCtx,
) => {
  if (c.depth >= c.maxDepth) {
    c.state.truncated = true;
    return "{…}";
  }
  const next: SigCtx = { ...c, depth: c.depth + 1 };
  return `{${keys.map((k) => `${k}${shape[k]!._presence ? "?" : ""}:${sigOf(shape[k]!, next)}`).join(",")}}`;
};
export const opReqField = (
  shape: Record<string, SigNode>,
  key: string,
): SigNode | undefined => {
  const rest = Object.keys(shape).filter((k) => k !== key);
  return rest.length === 1 &&
    rest[0] === "request" &&
    shape.request!.kind === "object"
    ? shape.request!
    : undefined;
};
export const wireStubType = (kind: string): "object" | "array" => {
  if (kind === "array") return "array";
  if (kind === "object" || kind === "union" || kind === "discriminated-union")
    return "object";
  throw new Error(
    `wireSignature is only supported on object or array schemas, got: ${kind}`,
  );
};
const topBranchEnd = (raw: string, limit: number): number => {
  let depth = 0;
  let inStr = false;
  let lastPipe = -1;
  for (let i = 0; i < raw.length && i <= limit; i++) {
    const ch = raw[i]!;
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === "|" && depth === 0) lastPipe = i;
  }
  return lastPipe;
};
export function toWireSignature(
  schema: SigNode,
  o: WireSignatureOptions = {},
): string {
  const maxLen = o.maxLen ?? DEFAULT_SIG_LEN;
  const maxDepth = o.maxDepth ?? DEFAULT_SIG_DEPTH;
  const ctx: SigCtx = {
    depth: 0,
    maxDepth,
    stubs: o.stubs ?? {},
    state: { truncated: false },
  };
  const raw = sigOf(schema, ctx);
  if (raw.length > maxLen) {
    const limit = Math.max(0, maxLen - SIG_TRUNC_SUFFIX.length);
    const branchEnd = topBranchEnd(raw, limit);
    let end = branchEnd > 0 ? branchEnd : limit;
    if (
      end > 0 &&
      raw.charCodeAt(end - 1) >= 0xd800 &&
      raw.charCodeAt(end - 1) <= 0xdbff
    )
      end--;
    return `${raw.slice(0, end)}${SIG_TRUNC_SUFFIX}`;
  }
  if (ctx.state.truncated)
    return raw.endsWith("…")
      ? `${raw}; more_tools({tool})`
      : `${raw}${SIG_TRUNC_SUFFIX}`;
  return raw;
}
