import {
  canonicalJsonBytes,
  ContractValidationError,
  parsePublicSourceUrl,
} from "./index.js";
import { importObject } from "./intake.js";

export const WEB_PAGE_LIMITS = {
  bytes: 512 * 1024,
  meta: 500,
  json_ld: 5,
  json_ld_bytes: 64 * 1024,
  links: 50,
  link_url_chars: 2048,
  link_text_chars: 200,
} as const;

export type WebPageLinkKind = "a" | "link" | "embed" | "object" | "iframe";
const WEB_PAGE_LINK_KINDS = new Set<string>([
  "a",
  "link",
  "embed",
  "object",
  "iframe",
]);

export interface WebPageLink {
  readonly kind: WebPageLinkKind;
  readonly url: string;
  readonly type: string | null;
  readonly text: string | null;
}
export function parseIntakeFileName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    new TextEncoder().encode(value).byteLength > 255 ||
    /[/\\\p{Cc}\p{Cf}]/u.test(value) ||
    value === "." ||
    value === ".."
  )
    throw new ContractValidationError();
  return value;
}
export function parseIntakeRelativePath(
  value: unknown,
  fileName: string,
): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    !value ||
    new TextEncoder().encode(value).byteLength > 1024 ||
    /[\\\p{Cc}\p{Cf}]/u.test(value) ||
    /^[a-zA-Z]:/u.test(value)
  )
    throw new ContractValidationError();
  const parts = value.split("/");
  if (
    parts.some((p) => !p || p === "." || p === "..") ||
    parts.at(-1) !== fileName
  )
    throw new ContractValidationError();
  return value;
}
/** Persist only an ordinary address; never persist credentials, query strings or fragments. */
export function intakeSourceUrl(value: string): string | null {
  try {
    const url = new URL(value);
    url.search = "";
    url.hash = "";
    return parsePublicSourceUrl(url.href);
  } catch {
    return null;
  }
}
/** Original page values; interpretation belongs to the server adapter. */
export interface WebPageData {
  readonly url: string;
  readonly title: string | null;
  readonly meta: readonly {
    readonly attribute: "name" | "property";
    readonly key: string;
    readonly content: string;
  }[];
  readonly json_ld: readonly string[];
  readonly is_pdf: boolean;
  readonly links?: readonly WebPageLink[];
}
function raw(value: unknown): string {
  if (typeof value !== "string") throw new ContractValidationError();
  return value;
}
function parseWebPageLinks(value: unknown): {
  readonly rawLinks: readonly {
    readonly kind: string;
    readonly url: string;
    readonly type: string | null;
    readonly text: string | null;
  }[];
  readonly links: readonly WebPageLink[];
} {
  if (!Array.isArray(value) || value.length > WEB_PAGE_LIMITS.links)
    throw new ContractValidationError();
  const rawLinks: {
    readonly kind: string;
    readonly url: string;
    readonly type: string | null;
    readonly text: string | null;
  }[] = [];
  const links: WebPageLink[] = [];
  for (const item of value) {
    const v = importObject(item, ["kind", "url", "type", "text"]);
    const kind = raw(v.kind);
    const rawUrl = raw(v.url);
    if (rawUrl.length > WEB_PAGE_LIMITS.link_url_chars)
      throw new ContractValidationError();
    const type = v.type === null ? null : raw(v.type);
    const text = v.text === null ? null : raw(v.text);
    if (text !== null && text.length > WEB_PAGE_LIMITS.link_text_chars)
      throw new ContractValidationError();
    rawLinks.push({ kind, url: rawUrl, type, text });
    if (!WEB_PAGE_LINK_KINDS.has(kind)) continue;
    let url: string;
    try {
      url = parsePublicSourceUrl(rawUrl);
    } catch {
      continue;
    }
    links.push({ kind: kind as WebPageLinkKind, url, type, text });
  }
  return { rawLinks, links };
}
export function parseWebPageData(value: unknown): WebPageData {
  const r = importObject(
    value,
    ["url", "title", "meta", "json_ld", "is_pdf"],
    ["links"],
  );
  if (
    !Array.isArray(r.meta) ||
    r.meta.length > WEB_PAGE_LIMITS.meta ||
    !Array.isArray(r.json_ld) ||
    r.json_ld.length > WEB_PAGE_LIMITS.json_ld ||
    typeof r.is_pdf !== "boolean"
  )
    throw new ContractValidationError();
  const parsedLinks =
    r.links === undefined ? undefined : parseWebPageLinks(r.links);
  const base: WebPageData = {
    url: parsePublicSourceUrl(r.url),
    title: r.title === null ? null : raw(r.title),
    meta: r.meta.map((value) => {
      const v = importObject(value, ["attribute", "key", "content"]);
      if (v.attribute !== "name" && v.attribute !== "property")
        throw new ContractValidationError();
      return {
        attribute: v.attribute,
        key: raw(v.key),
        content: raw(v.content),
      };
    }),
    json_ld: r.json_ld.map((value) => {
      const text = raw(value);
      if (
        new TextEncoder().encode(text).byteLength >
        WEB_PAGE_LIMITS.json_ld_bytes
      )
        throw new ContractValidationError();
      return text;
    }),
    is_pdf: r.is_pdf,
  };
  if (
    canonicalJsonBytes(
      parsedLinks === undefined
        ? base
        : { ...base, links: parsedLinks.rawLinks },
    ).byteLength > WEB_PAGE_LIMITS.bytes
  )
    throw new ContractValidationError();
  return parsedLinks === undefined
    ? base
    : { ...base, links: parsedLinks.links };
}
