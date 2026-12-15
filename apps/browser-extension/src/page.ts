/**
 * The page's original data as the library takes it (`WebPageData`, product
 * interface 2.4.2; literature and materials 6.4.5): the address, the title,
 * every `meta` with a `name` or `property`, the schema.org JSON-LD text,
 * whether the page is itself a PDF, and the links that look like a PDF
 * (left out when there are none).
 * Nothing is interpreted here: the library's `web-page` adapter reads the
 * bibliography and decides which link, if any, is the PDF.
 */
export interface WebPageData {
  url: string;
  title: string | null;
  meta: { attribute: "name" | "property"; key: string; content: string }[];
  json_ld: string[];
  is_pdf: boolean;
  links?: PageLink[];
}
/** A link on the page that may be its PDF, as the page has it. */
interface PageLink {
  kind: "a" | "link" | "embed" | "object" | "iframe";
  url: string;
  type: string | null;
  text: string | null;
}

/**
 * Collects the page's data within the contract's limits: at most 500 `meta`,
 * at most 5 JSON-LD blocks of 64 KiB each, at most 50 links, 512 KiB in all.
 * It is injected into the page with `chrome.scripting.executeScript`, so
 * everything it uses is declared inside it.
 */
export function readPage(): WebPageData {
  const META = 500,
    BLOCKS = 5,
    BLOCK_BYTES = 64 * 1024,
    LINKS = 50,
    LINK_URL = 2048,
    LINK_TEXT = 200,
    TOTAL_BYTES = 512 * 1024;
  // As the library measures it, and as `withIdentifier` does: NFC text.
  const bytes = (value: unknown) =>
    new TextEncoder().encode(
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === "string" ? item.normalize("NFC") : item,
      ),
    ).byteLength;
  const meta: WebPageData["meta"] = [];
  for (const element of document.querySelectorAll(
    "meta[name], meta[property]",
  )) {
    if (meta.length >= META) break;
    const name = element.getAttribute("name");
    const attribute = name !== null ? "name" : "property";
    const key = name ?? element.getAttribute("property") ?? "";
    const content = element.getAttribute("content");
    if (!key || content === null) continue;
    meta.push({ attribute, key, content });
  }
  const json_ld: string[] = [];
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    if (json_ld.length >= BLOCKS) break;
    const text = script.textContent ?? "";
    // A block over the limit is left out whole: a cut one is not JSON.
    if (text.trim() && new TextEncoder().encode(text).byteLength <= BLOCK_BYTES)
      json_ld.push(text);
  }
  // Broad on purpose: which link is the PDF is the library's to decide, so
  // its rules can change without a new extension.
  const ADDRESS = {
    a: "href",
    link: "href",
    embed: "src",
    iframe: "src",
    object: "data",
  } as const;
  const isKind = (name: string): name is PageLink["kind"] =>
    Object.hasOwn(ADDRESS, name);
  const links: PageLink[] = [];
  const seen = new Set<string>();
  for (const element of document.querySelectorAll(
    "a[href], link[href], embed[src], iframe[src], object[data]",
  )) {
    if (links.length >= LINKS) break;
    const kind = element.localName;
    if (!isKind(kind)) continue;
    let url: URL;
    try {
      url = new URL(
        element.getAttribute(ADDRESS[kind]) ?? "",
        document.baseURI,
      );
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (url.href.length > LINK_URL || seen.has(url.href)) continue;
    const type = element.getAttribute("type");
    const words = (element.textContent ?? "").replace(/\s+/gu, " ").trim();
    if (![type, url.href, words].some((part) => /pdf/iu.test(part ?? "")))
      continue;
    // Cut at whole characters, within 200 by either way of counting them.
    let cut = "";
    for (const character of words) {
      if (cut.length + character.length > LINK_TEXT) break;
      cut += character;
    }
    const text = cut || null;
    seen.add(url.href);
    links.push({ kind, url: url.href, type, text });
  }
  const page: WebPageData = {
    url: location.href,
    title: document.title || null,
    meta,
    json_ld,
    is_pdf:
      document.contentType === "application/pdf" ||
      /\.pdf(?:$|[?#])/iu.test(location.pathname),
    ...(links.length ? { links } : {}),
  };
  // Within 512 KiB: the links go first, then the JSON-LD, then `meta`, each
  // from the end. A page with no link left has no `links` at all.
  while (bytes(page) > TOTAL_BYTES && links.length) links.pop();
  if (!links.length) delete page.links;
  while (bytes(page) > TOTAL_BYTES && page.json_ld.length) page.json_ld.pop();
  while (bytes(page) > TOTAL_BYTES && page.meta.length) page.meta.pop();
  return page;
}
