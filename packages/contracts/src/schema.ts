/**
 * Contract schema DSL: single source for runtime parsing (with field paths)
 * and JSON Schema 2020-12 emission (`strict` for Ajv2020, `wire` for tools/list).
 *
 * Known strict-schema vs runtime-parser differences (always wider-or-equal, so
 * any input accepted by `parseSchema` is also accepted by Ajv2020):
 * - Control-character / lone-surrogate rules (`noControl`) are not emitted.
 * - `pattern` is omitted when `trim`/`nfc` or normalizing text modes run first.
 * - `maxLength` is omitted when `noControl: "contract"` trims before checking.
 * - `minLength` emits `Math.ceil(min / 2)` for UTF-16 length vs code points.
 * - `jsonValue` emits `{}` (unconstrained); `exact: false` drops unknown keys
 *   on output while setting `additionalProperties: true`.
 */
import {
  ContractValidationError,
  type ContractValidationField,
} from "./index.js";
import { INVALID_CONTRACT_TEXT } from "./text-rules.js";
import {
  DEFAULT_SIG_DEPTH,
  DEFAULT_SIG_LEN,
  opReqField,
  sigAtom,
  sigNoDesc,
  sigObject,
  sigOf,
  sigRange,
  sigTypedRange,
  toWireSignature,
  wireStubType,
  type SigCtx,
  type WireSignatureOptions,
} from "./schema-signature.js";
export {
  DEFAULT_SIG_DEPTH,
  DEFAULT_SIG_LEN,
  toWireSignature,
  type WireSignatureOptions,
};

export type JsonSchema = Record<string, unknown>;
export type JsonSchemaMode = "strict" | "wire";
export interface JsonSchemaOptions {
  readonly mode?: JsonSchemaMode;
  readonly stubs?: Readonly<Record<string, string>>;
  readonly signature?: WireSignatureOptions;
}
export interface SchemaMeta {
  readonly description?: string;
  readonly stubKey?: string;
  readonly wireSignature?: boolean | WireSignatureOptions;
}
type Issues = ContractValidationField[];
type Presence = "optional" | "defaulted";
type Scalar = string | number;
type JsonCtx = {
  readonly mode: JsonSchemaMode;
  readonly stubs: Readonly<Record<string, string>>;
  readonly signature: WireSignatureOptions | undefined;
};
type Shape = Record<string, Schema<unknown>>;
export type TextMode =
  | boolean
  | "contract"
  | "tag"
  | "folder"
  | "format"
  | "multiline";
export interface Schema<T> {
  readonly kind: string;
  readonly _type?: T;
  readonly _presence?: Presence;
  readonly _meta?: SchemaMeta | undefined;
  readonly _parse: (v: unknown, p: string, i: Issues) => T;
  readonly _toJson: (o: JsonCtx) => JsonSchema;
  readonly _toSig: (c: SigCtx) => string;
}
export interface ObjSchema<T> extends Schema<T> {
  readonly kind: "object";
  readonly _shape: Shape;
}
export type Infer<S> = S extends Schema<infer T> ? T : never;
type KeysBy<S extends Shape, P> = {
  [K in keyof S]: S[K] extends { _presence: P } ? K : never;
}[keyof S];
type Prettify<T> = { [K in keyof T]: T[K] } & {};
type ObjOut<S extends Shape> = Prettify<
  {
    readonly [K in Exclude<keyof S, KeysBy<S, "optional">>]: Infer<S[K]>;
  } & { readonly [K in KeysBy<S, "optional">]?: Infer<S[K]> }
>;
type Bounds = SchemaMeta & { min?: number; max?: number };
type StrOpts = Bounds & {
  pattern?: RegExp;
  trim?: boolean;
  nfc?: boolean;
  noControl?: TextMode;
};

const MAX_ISSUES = 100;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const discValues = (disc: Schema<unknown>) => {
  const j = disc._toJson({ mode: "strict", stubs: {}, signature: undefined });
  return Object.hasOwn(j, "const")
    ? [j.const]
    : Array.isArray(j.enum)
      ? j.enum
      : [];
};
const CTRL = {
  true: /[\p{Cc}\uD800-\uDFFF]/u,
  tag: /[\p{Cc}\uD800-\uDFFF]/u,
  format: /[\p{Cc}\p{Cf}]/u,
  folder: /[\p{Cc}\p{Cf}]/u,
  // eslint-disable-next-line no-control-regex
  multiline: /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u,
};
const root = (p: string) => p || "$";
const jk = (p: string, k: string) => (p ? `${p}.${k}` : k);
const setOwn = (o: Record<string, unknown>, k: string, value: unknown) =>
  Object.defineProperty(o, k, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const push = (i: Issues, p: string, reason: string) => {
  if (i.length < MAX_ISSUES) i.push({ path: root(p), reason });
};
const emit = (s: Schema<unknown>, o: JsonCtx): JsonSchema => {
  if (o.mode === "wire") {
    const k = s._meta?.stubKey;
    if (k && Object.hasOwn(o.stubs, k))
      return { type: wireStubType(s.kind), description: o.stubs[k] };
    const ws = s._meta?.wireSignature;
    if (ws) {
      const opts = typeof ws === "object" ? ws : o.signature;
      if (s.kind === "discriminated-union")
        return s._toJson({ ...o, signature: opts });
      return {
        type: wireStubType(s.kind),
        description: toWireSignature(s, { ...opts, stubs: o.stubs }),
      };
    }
  }
  return s._toJson(o);
};
const freezeDeep = <T>(v: T): T => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    for (const c of Object.values(v)) freezeDeep(c);
    Object.freeze(v);
  }
  return v;
};
const uKey = (v: unknown): string => {
  if (typeof v === "string") return JSON.stringify(v);
  if (v === null || typeof v !== "object") return `${typeof v}:${String(v)}`;
  if (Array.isArray(v)) return `[${v.map(uKey).join(",")}]`;
  const kv = Object.entries(v).sort(([a], [b]) => +(a > b) - +(a < b));
  return `{${kv.map(([k, x]) => `${JSON.stringify(k)}:${uKey(x)}`).join(",")}}`;
};
const numField = (t: string, v?: number) => (v === undefined ? {} : { [t]: v });
const chk = (v: number, o: Bounds, u: string, i: Issues, p: string) => {
  if (o.min !== undefined && v < o.min) push(i, p, `min ${o.min}${u}`);
  if (o.max !== undefined && v > o.max) push(i, p, `max ${o.max}${u}`);
};
const mk = <T>(
  kind: string,
  meta: SchemaMeta | undefined,
  _parse: Schema<T>["_parse"],
  j: Schema<T>["_toJson"],
  _toSig: Schema<T>["_toSig"],
): Schema<T> => ({
  kind,
  _meta: meta,
  _parse,
  _toJson: (o) =>
    meta?.description ? { ...j(o), description: meta.description } : j(o),
  _toSig,
});
const compilePattern = (re: RegExp): RegExp => {
  if (re.flags !== "" && re.flags !== "u")
    throw new Error(`str pattern flags must be '' or 'u': ${re.flags}`);
  return new RegExp(re.source, "u");
};
export const str = (o: StrOpts = {}): Schema<string> => {
  const re = o.pattern ? compilePattern(o.pattern) : undefined;
  const m = o.noControl;
  const isContract = m === "contract";
  const isTag = m === true || m === "tag";
  const isFolder = m === "folder" || m === "format";
  const normalizes = Boolean(
    o.trim || o.nfc || isContract || isTag || isFolder,
  );
  return mk(
    "string",
    o,
    (v, p, i) => {
      if (typeof v !== "string") return (push(i, p, "expected string"), "");
      let out: string;
      if (isContract) {
        out = v.normalize("NFC").trim();
        if (INVALID_CONTRACT_TEXT.test(out))
          return (push(i, p, "invalid characters"), "");
        if (o.max !== undefined && out.length > o.max)
          return (push(i, p, `max ${o.max} chars`), "");
      } else {
        if (m && CTRL[String(m) as keyof typeof CTRL].test(v))
          return (push(i, p, "invalid characters"), "");
        if (o.max !== undefined && v.length > o.max)
          return (push(i, p, `max ${o.max} chars`), "");
        out = isFolder
          ? v.trim().normalize("NFC")
          : isTag
            ? v.normalize("NFC").trim()
            : v;
        if (!isFolder && !isTag) {
          if (o.nfc) out = out.normalize("NFC");
          if (o.trim) out = out.trim();
        }
      }
      if (o.min !== undefined && out.length < o.min)
        push(i, p, `min ${o.min} chars`);
      else if (re && !re.test(out)) push(i, p, "invalid format");
      return out;
    },
    () => ({
      type: "string",
      ...numField(
        "minLength",
        o.min === undefined ? undefined : Math.ceil(o.min / 2),
      ),
      ...(isContract ? {} : numField("maxLength", o.max)),
      ...(re && !normalizes ? { pattern: re.source } : {}),
    }),
    () => sigTypedRange("str", o.min, o.max),
  );
};
const pat = (k: string, re: RegExp, msg: string, m?: SchemaMeta) =>
  mk(
    k,
    m,
    (v, p, i) =>
      typeof v === "string" && re.test(v) ? v : (push(i, p, msg), ""),
    (o) =>
      o.mode === "wire"
        ? { type: "string" }
        : { type: "string", pattern: re.source },
    () => k,
  );
export const uuid = (m?: SchemaMeta) =>
  pat("uuid", UUID_RE, "expected uuid", m);
export const sha256 = (m?: SchemaMeta) =>
  pat("sha256", SHA256_RE, "expected 64-char sha256", m);
const numeric = (k: "integer" | "number", o: Bounds = {}) =>
  mk(
    k,
    o,
    (v, p, i) => {
      const ok =
        typeof v === "number" &&
        (k === "integer" ? Number.isSafeInteger(v) : Number.isFinite(v));
      if (!ok) return (push(i, p, `expected ${k}`), 0);
      chk(v, o, "", i, p);
      return v;
    },
    (jo) => ({
      type: k,
      ...numField(
        "minimum",
        o.min ??
          (k === "integer" && jo.mode === "strict"
            ? Number.MIN_SAFE_INTEGER
            : undefined),
      ),
      ...numField(
        "maximum",
        o.max ??
          (k === "integer" && jo.mode === "strict"
            ? Number.MAX_SAFE_INTEGER
            : undefined),
      ),
    }),
    () => sigTypedRange(k === "integer" ? "int" : "num", o.min, o.max),
  );
export const int = (o?: Bounds) => numeric("integer", o);
export const num = (o?: Bounds) => numeric("number", o);
export const bool = (m?: SchemaMeta) =>
  mk(
    "boolean",
    m,
    (v, p, i) =>
      typeof v === "boolean" ? v : (push(i, p, "expected boolean"), false),
    () => ({ type: "boolean" }),
    () => "bool",
  );
export const jsonValue = (m?: SchemaMeta): Schema<unknown> =>
  mk(
    "json",
    m,
    (v) => v,
    () => ({}),
    () => "any",
  );
export const lit = <const V extends Scalar>(val: V, m?: SchemaMeta) =>
  mk(
    "literal",
    m,
    (v, p, i) =>
      v === val ? val : (push(i, p, `expected ${JSON.stringify(val)}`), val),
    () => ({ const: val }),
    () => sigAtom(val),
  );
export function enumOf<const V extends readonly Scalar[]>(
  values: V,
  m?: SchemaMeta,
): Schema<V[number]> {
  const set = new Set<unknown>(values);
  return mk(
    "enum",
    m,
    (v, p, i) => {
      if (!set.has(v)) push(i, p, `expected one of: ${values.join(", ")}`);
      return v as V[number];
    },
    () => ({ enum: [...values] }),
    () => values.map(sigAtom).join("|"),
  );
}
export const nullable = <T>(s: Schema<T>, m?: SchemaMeta): Schema<T | null> =>
  mk(
    "nullable",
    m,
    (v, p, i) => (v === null ? null : s._parse(v, p, i)),
    (o) => ({ anyOf: [emit(s, o), { type: "null" }] }),
    (c) => `${sigOf(s, c)}|null`,
  );
export function optional<T>(s: Schema<T>) {
  if (s._presence === "defaulted")
    throw new Error("cannot wrap defaulted schema in optional");
  return { ...s, _presence: "optional" } as Schema<T> & {
    _presence: "optional";
  };
}
export function defaulted<T>(s: Schema<T>, val: T) {
  const frozen = freezeDeep(parseSchema(s, val));
  // The inner schema keeps the stub key: the default must wrap its projection.
  const description = s._meta?.description;
  const def = JSON.stringify(frozen);
  return {
    ...s,
    _meta: description === undefined ? undefined : { description },
    _presence: "defaulted",
    _parse: (v: unknown, p: string, i: Issues) =>
      v === undefined ? frozen : s._parse(v, p, i),
    _toJson: (o: JsonCtx) => ({ ...emit(s, o), default: frozen }),
    _toSig: (c) => `${sigNoDesc(s, c)}=${def}`,
  } as Schema<T> & { _presence: "defaulted" };
}
export const arr = <T>(
  item: Schema<T>,
  o: Bounds & { unique?: boolean } = {},
): Schema<readonly T[]> =>
  mk(
    "array",
    o,
    (v, p, i) => {
      if (!Array.isArray(v))
        return (push(i, p, "expected array"), Object.freeze([]));
      if (o.max !== undefined && v.length > o.max)
        return (push(i, p, `max ${o.max} items`), Object.freeze([]));
      if (o.min !== undefined && v.length < o.min)
        push(i, p, `min ${o.min} items`);
      const seen = o.unique ? new Set<string>() : undefined;
      const out: T[] = [];
      for (let idx = 0; idx < v.length && i.length < MAX_ISSUES; idx++) {
        const ep = `${p}[${idx}]`;
        const parsed = item._parse(v[idx], ep, i);
        if (seen) {
          const k = uKey(parsed);
          if (seen.has(k)) push(i, ep, "duplicate item");
          seen.add(k);
        }
        out.push(parsed);
      }
      return Object.freeze(out);
    },
    (jo) => ({
      type: "array",
      items: emit(item, jo),
      ...numField("minItems", o.min),
      ...numField("maxItems", o.max),
      ...(o.unique ? { uniqueItems: true } : {}),
    }),
    (c) =>
      `[${sigOf(item, c)}]${sigRange(o.min, o.max)}${o.unique ? " unique" : ""}`,
  );
export function obj<S extends Shape>(
  shape: S,
  o: SchemaMeta & { exact?: boolean } = {},
): ObjSchema<ObjOut<S>> {
  const exact = o.exact ?? true;
  const keys = Object.keys(shape);
  const keySet = new Set(keys);
  const required = keys.filter((k) => !shape[k]!._presence);
  const base = mk<ObjOut<S>>(
    "object",
    o,
    (v, p, i) => {
      if (!isObj(v))
        return (
          push(i, p, "must be an object"),
          Object.freeze({}) as ObjOut<S>
        );
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (i.length >= MAX_ISSUES) break;
        const f = shape[k]!;
        if (!Object.hasOwn(v, k) || v[k] === undefined) {
          if (f._presence === "defaulted")
            setOwn(out, k, f._parse(undefined, jk(p, k), i));
          else if (!f._presence) push(i, jk(p, k), "missing required field");
        } else setOwn(out, k, f._parse(v[k], jk(p, k), i));
      }
      if (exact)
        for (const k of Object.keys(v)) {
          if (i.length >= MAX_ISSUES) break;
          if (!keySet.has(k)) push(i, jk(p, k), "unexpected field");
        }
      return Object.freeze(out) as ObjOut<S>;
    },
    (jo) => ({
      type: "object",
      properties: Object.fromEntries(keys.map((k) => [k, emit(shape[k]!, jo)])),
      required,
      additionalProperties: !exact,
    }),
    (c) => sigObject(shape, keys, c),
  );
  return { ...base, kind: "object", _shape: shape };
}
export const union = <const V extends readonly Schema<unknown>[]>(
  variants: V,
  m?: SchemaMeta,
): Schema<Infer<V[number]>> =>
  mk(
    "union",
    m,
    (v, p, i) => {
      for (const variant of variants) {
        const local: Issues = [];
        const parsed = variant._parse(v, p, local);
        if (!local.length) return parsed as Infer<V[number]>;
      }
      push(i, p, "does not match any allowed input shape");
      return undefined as Infer<V[number]>;
    },
    (o) => ({ anyOf: variants.map((v) => emit(v, o)) }),
    (c) => variants.map((v) => sigOf(v, c)).join("|"),
  );
export function discriminatedUnion<
  const K extends string,
  const V extends readonly ObjSchema<Record<string, unknown>>[],
>(key: K, variants: V, m?: SchemaMeta): Schema<Infer<V[number]>> {
  const byTag = new Map<unknown, ObjSchema<Record<string, unknown>>>();
  const branches: {
    tag: string;
    variant: ObjSchema<Record<string, unknown>>;
  }[] = [];
  for (const variant of variants) {
    const disc = variant._shape[key];
    if (!disc) throw new Error(`missing discriminator key: ${key}`);
    if (disc._presence)
      throw new Error(`discriminator '${key}' cannot be optional or defaulted`);
    const vals = discValues(disc);
    if (!vals.length)
      throw new Error(`discriminator '${key}' must be lit or enumOf`);
    for (const val of vals) {
      if (byTag.has(val)) throw new Error(`duplicate tag: ${String(val)}`);
      byTag.set(val, variant);
    }
    branches.push({
      tag:
        vals.length > 1
          ? `(${vals.map((v) => sigAtom(v as Scalar)).join("|")})`
          : sigAtom(vals[0] as Scalar),
      variant,
    });
  }
  const allowed = [...byTag.keys()].map(String).join(", ");
  const isOpRequestEnvelope =
    (key === "operation" || key === "kind") &&
    variants.every((v) => Boolean(opReqField(v._shape, key)));
  const envRequired = variants.every((v) => !v._shape.request?._presence)
    ? [key, "request"]
    : [key];
  const self: Schema<Infer<V[number]>> = mk(
    "discriminated-union",
    m,
    (v, p, i) => {
      if (!isObj(v))
        return (push(i, p, "must be an object"), undefined as Infer<V[number]>);
      const match = Object.hasOwn(v, key) ? byTag.get(v[key]) : undefined;
      if (!match) {
        push(i, jk(p, key), `expected one of: ${allowed}`);
        return undefined as Infer<V[number]>;
      }
      return match._parse(v, p, i) as Infer<V[number]>;
    },
    (o) =>
      o.mode === "wire" && isOpRequestEnvelope
        ? {
            type: "object",
            properties: {
              [key]: { enum: [...byTag.keys()] },
              request: {
                type: "object",
                description: toWireSignature(self, {
                  ...o.signature,
                  stubs: o.stubs,
                }),
              },
            },
            required: envRequired,
            additionalProperties: false,
          }
        : { oneOf: variants.map((v) => emit(v, o)) },
    (c) =>
      branches
        .map(({ tag, variant }) => {
          const req = isOpRequestEnvelope
            ? opReqField(variant._shape, key)
            : undefined;
          if (req) return `${tag}${sigOf(req, c)}${req._presence ? "?" : ""}`;
          const body = sigObject(
            variant._shape,
            Object.keys(variant._shape),
            c,
          );
          const vd = variant._meta?.description;
          return vd ? `${body} ${JSON.stringify(vd)}` : body;
        })
        .join("|"),
  );
  return self;
}
export const refine = <S extends Schema<unknown>>(
  inner: S,
  check: (value: Infer<S>) => readonly ContractValidationField[],
  m?: SchemaMeta,
): S =>
  ({
    ...inner,
    _meta: m ? { ...inner._meta, ...m } : inner._meta,
    _parse: (v: unknown, p: string, i: Issues) => {
      const start = i.length;
      const parsed = inner._parse(v, p, i);
      if (i.length === start)
        for (const e of check(parsed as Infer<S>)) {
          const ep =
            !e.path || e.path === "$"
              ? root(p)
              : p
                ? `${p}${e.path[0] === "[" ? "" : "."}${e.path}`
                : e.path;
          push(i, ep, e.reason);
        }
      return parsed;
    },
    _toJson: (o: JsonCtx) => {
      const base = inner._toJson(o);
      return m?.description ? { ...base, description: m.description } : base;
    },
  }) as S;
export function parseSchema<T>(schema: Schema<T>, value: unknown, p = ""): T {
  const issues: Issues = [];
  const parsed = schema._parse(value, p, issues);
  if (issues.length)
    throw new ContractValidationError(
      issues.map((x) => x.path),
      issues,
    );
  return parsed;
}
export const toJsonSchema = (s: Schema<unknown>, o: JsonSchemaOptions = {}) =>
  emit(s, {
    mode: o.mode ?? "strict",
    stubs: o.stubs ?? {},
    signature: o.signature,
  });
