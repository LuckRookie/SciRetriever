import { NOTE_LIMITS, normalizeNoteBody } from "@sciretriever/contracts";

/*
 * Deterministic HTML-to-Markdown conversion for Zotero item notes
 * (ADR 0080, literature materials 6.4.9). Pure function, zero I/O.
 */

type HtmlNode =
  | { readonly kind: "text"; readonly value: string }
  | {
      readonly kind: "element";
      readonly tag: string;
      readonly attrs: Readonly<Record<string, string>>;
      readonly children: HtmlNode[];
    };

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style"]);

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  times: "\u00d7",
  divide: "\u00f7",
  plusmn: "\u00b1",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bull: "\u2022",
  middot: "\u00b7",
  deg: "\u00b0",
  mu: "\u03bc",
  alpha: "\u03b1",
  beta: "\u03b2",
  gamma: "\u03b3",
  delta: "\u03b4",
  le: "\u2264",
  ge: "\u2265",
  ne: "\u2260",
  approx: "\u2248",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,15}));/gu,
    (match, hex?: string, dec?: string, name?: string) => {
      if (hex !== undefined || dec !== undefined) {
        const cp =
          hex !== undefined
            ? Number.parseInt(hex, 16)
            : Number.parseInt(dec!, 10);
        if (
          !Number.isFinite(cp) ||
          cp <= 0 ||
          cp > 0x10ffff ||
          (cp >= 0xd800 && cp <= 0xdfff)
        )
          return "";
        return String.fromCodePoint(cp);
      }
      const mapped = name ? NAMED_ENTITIES[name] : undefined;
      return mapped ?? match;
    },
  );
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re =
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const m of raw.matchAll(re)) {
    const key = m[1]!.toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function parseHtml(html: string): HtmlNode[] {
  const root: HtmlNode[] = [];
  const stack: { tag: string; children: HtmlNode[] }[] = [
    { tag: "#root", children: root },
  ];
  let i = 0;
  const len = html.length;

  const pushText = (text: string) => {
    if (!text) return;
    stack[stack.length - 1]!.children.push({
      kind: "text",
      value: decodeHtmlEntities(text),
    });
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));

    // Comment
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    // Processing instruction / doctype
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Find tag end outside quotes
    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < len) {
      const ch = html[gt]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      gt++;
    }
    if (gt >= len) {
      pushText(html.slice(lt));
      break;
    }

    const inside = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!inside) continue;

    // Closing tag
    if (inside.startsWith("/")) {
      const closeTag = inside.slice(1).trim().toLowerCase().split(/\s+/u)[0];
      if (!closeTag) continue;
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]!.tag === closeTag) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const trimmed = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = trimmed.search(/[\s/]/u);
    const tag = (
      spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
    ).toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/u.test(tag)) {
      pushText(html.slice(lt, gt + 1));
      continue;
    }
    const attrText = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);
    const attrs = parseAttributes(attrText);

    // Raw text elements (<script>, <style>): skip content until matching close tag
    if (RAW_TEXT_TAGS.has(tag)) {
      if (!selfClosing) {
        const closeRe = new RegExp(`</${tag}\\s*>`, "iu");
        const rest = html.slice(i);
        const match = closeRe.exec(rest);
        i = match ? i + match.index + match[0].length : len;
      }
      continue;
    }

    // Auto-close implicit tags (<p> before block, <li> before <li>, <tr>/<td>/<th>)
    const top = stack[stack.length - 1]!.tag;
    if (top === "p" && BLOCK_TAGS.has(tag) && tag !== "p") stack.pop();
    else if (tag === "p" && top === "p") stack.pop();
    else if (tag === "li" && top === "li") stack.pop();
    else if ((tag === "td" || tag === "th") && (top === "td" || top === "th"))
      stack.pop();
    else if (tag === "tr" && (top === "td" || top === "th" || top === "tr")) {
      while (
        stack.length > 1 &&
        ["td", "th", "tr"].includes(stack[stack.length - 1]!.tag)
      )
        stack.pop();
    }

    const node: Extract<HtmlNode, { kind: "element" }> = {
      kind: "element",
      tag,
      attrs,
      children: [],
    };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing && !VOID_TAGS.has(tag)) {
      stack.push({ tag, children: node.children });
    }
  }
  return root;
}

function hasClass(attrs: Readonly<Record<string, string>>, name: string) {
  const cls = attrs.class;
  if (!cls) return false;
  return cls
    .trim()
    .split(/\s+/u)
    .some((token) => token.toLowerCase() === name);
}

function rawText(nodes: readonly HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") out += node.value;
    else if (node.tag === "br") out += "\n";
    else out += rawText(node.children);
  }
  return out;
}

function collapseSpaces(value: string): string {
  return value.replace(/[ \t\r\n\f\u00a0]+/gu, " ");
}

function cleanInline(value: string): string {
  return value
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .trim();
}

function isHttpUrl(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || /[\p{Cc}\p{Cf}\s]/u.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    return trimmed;
  } catch {
    return null;
  }
}

function wrapInlineCode(code: string): string {
  let fenceLen = 1;
  while (code.includes("`".repeat(fenceLen))) fenceLen++;
  const fence = "`".repeat(fenceLen);
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

function wrapCodeBlock(code: string): string {
  const normalized = code.replace(/\r\n?/gu, "\n").replace(/^\n+|\n+$/gu, "");
  let fenceLen = 3;
  while (normalized.includes("`".repeat(fenceLen))) fenceLen++;
  const fence = "`".repeat(fenceLen);
  return `${fence}\n${normalized}\n${fence}`;
}

function wrapMath(raw: string, block: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (block) {
    if (
      trimmed.startsWith("$$") &&
      trimmed.endsWith("$$") &&
      trimmed.length >= 4
    )
      return trimmed;
    return `$$${trimmed}$$`;
  }
  if (
    trimmed.startsWith("$") &&
    trimmed.endsWith("$") &&
    !trimmed.startsWith("$$") &&
    trimmed.length >= 2
  )
    return trimmed;
  return `$${trimmed}$`;
}

function renderInlineNodes(nodes: readonly HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      out += collapseSpaces(node.value);
      continue;
    }
    const { tag, attrs, children } = node;
    if (tag === "br") {
      out = out.replace(/[ \t]+$/u, "") + "\n";
      continue;
    }
    if (tag === "img") {
      out += "[图片未导入]";
      continue;
    }
    if (hasClass(attrs, "math")) {
      out += wrapMath(rawText(children), false);
      continue;
    }
    if (tag === "code") {
      const text = collapseSpaces(rawText(children)).trim();
      if (text) out += wrapInlineCode(text);
      continue;
    }
    if (tag === "strong" || tag === "b") {
      const inner = cleanInline(renderInlineNodes(children));
      if (inner) out += `**${inner}**`;
      continue;
    }
    if (tag === "em" || tag === "i") {
      const inner = cleanInline(renderInlineNodes(children));
      if (inner) out += `*${inner}*`;
      continue;
    }
    if (tag === "s" || tag === "del") {
      const inner = cleanInline(renderInlineNodes(children));
      if (inner) out += `~~${inner}~~`;
      continue;
    }
    if (tag === "u") {
      out += renderInlineNodes(children);
      continue;
    }
    if (tag === "a") {
      const inner = cleanInline(renderInlineNodes(children));
      const href = attrs.href ? isHttpUrl(attrs.href) : null;
      if (href) {
        const text = inner || href;
        out += `[${text}](${href})`;
      } else {
        out += inner;
      }
      continue;
    }
    // Zotero citation / highlight spans and any other inline wrapper: emit text/children
    out += renderInlineNodes(children);
  }
  return out;
}

function hasNestedTable(nodes: readonly HtmlNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "element") {
      if (node.tag === "table") return true;
      if (hasNestedTable(node.children)) return true;
    }
  }
  return false;
}

function collectTableRows(
  node: Extract<HtmlNode, { kind: "element" }>,
): Extract<HtmlNode, { kind: "element" }>[] {
  const rows: Extract<HtmlNode, { kind: "element" }>[] = [];
  for (const child of node.children) {
    if (child.kind !== "element") continue;
    if (child.tag === "tr") rows.push(child);
    else if (
      child.tag === "thead" ||
      child.tag === "tbody" ||
      child.tag === "tfoot"
    ) {
      rows.push(...collectTableRows(child));
    }
  }
  return rows;
}

function renderTable(node: Extract<HtmlNode, { kind: "element" }>): string {
  const rows = collectTableRows(node);
  if (!rows.length) return "";
  let canGfm = true;
  const parsedRows: string[][] = [];
  let expectedCols: number | null = null;

  for (const row of rows) {
    const cells = row.children.filter(
      (c): c is Extract<HtmlNode, { kind: "element" }> =>
        c.kind === "element" && (c.tag === "td" || c.tag === "th"),
    );
    if (!cells.length) continue;
    const rowValues: string[] = [];
    for (const cell of cells) {
      const colspan = Number.parseInt(cell.attrs.colspan ?? "1", 10);
      const rowspan = Number.parseInt(cell.attrs.rowspan ?? "1", 10);
      if (
        (Number.isFinite(colspan) && colspan > 1) ||
        (Number.isFinite(rowspan) && rowspan > 1) ||
        hasNestedTable(cell.children)
      ) {
        canGfm = false;
      }
      const value = cleanInline(renderInlineNodes(cell.children)).replace(
        /\n+/gu,
        " ",
      );
      rowValues.push(value);
    }
    if (expectedCols === null) expectedCols = rowValues.length;
    else if (rowValues.length !== expectedCols) canGfm = false;
    parsedRows.push(rowValues);
  }

  if (!parsedRows.length || !expectedCols) return "";
  if (canGfm) {
    const esc = (cell: string) => cell.replace(/\|/gu, "\\|");
    const header = `| ${parsedRows[0]!.map(esc).join(" | ")} |`;
    const sep = `| ${parsedRows[0]!.map(() => "---").join(" | ")} |`;
    const body = parsedRows
      .slice(1)
      .map((r) => `| ${r.map(esc).join(" | ")} |`);
    return [header, sep, ...body].join("\n");
  }
  // Fallback for merged cells, nested tables, or ragged rows: one line per row joined by "；"
  return parsedRows
    .map((r) => r.filter((c) => c.length > 0).join("；"))
    .filter((line) => line.length > 0)
    .join("\n\n");
}

function renderList(
  node: Extract<HtmlNode, { kind: "element" }>,
  depth: number,
): string {
  const ordered = node.tag === "ol";
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  let itemIndex = 0;
  for (const child of node.children) {
    if (child.kind !== "element" || child.tag !== "li") continue;
    itemIndex++;
    const prefix = ordered ? `${itemIndex}. ` : "- ";
    const inlineParts: HtmlNode[] = [];
    const nestedLists: Extract<HtmlNode, { kind: "element" }>[] = [];
    const extraBlocks: string[] = [];

    const flushInline = () => {
      if (!inlineParts.length) return;
      const text = cleanInline(renderInlineNodes(inlineParts));
      inlineParts.length = 0;
      if (text) extraBlocks.push(text);
    };

    for (const sub of child.children) {
      if (sub.kind === "element" && (sub.tag === "ul" || sub.tag === "ol")) {
        flushInline();
        nestedLists.push(sub);
      } else if (sub.kind === "element" && BLOCK_TAGS.has(sub.tag)) {
        flushInline();
        const block = renderBlockElement(sub, depth + 1);
        if (block) extraBlocks.push(block);
      } else {
        inlineParts.push(sub);
      }
    }
    flushInline();

    const first = extraBlocks.shift() ?? "";
    const firstLines = first.split("\n");
    lines.push(`${indent}${prefix}${firstLines[0] ?? ""}`);
    for (const cont of firstLines.slice(1)) {
      lines.push(`${indent}  ${cont}`);
    }
    for (const block of extraBlocks) {
      for (const bLine of block.split("\n")) {
        lines.push(bLine ? `${indent}  ${bLine}` : "");
      }
    }
    for (const nested of nestedLists) {
      const rendered = renderList(nested, depth + 1);
      if (rendered) lines.push(rendered);
    }
  }
  return lines.join("\n");
}

function isBlockElement(
  node: HtmlNode,
): node is Extract<HtmlNode, { kind: "element" }> {
  if (node.kind !== "element") return false;
  return BLOCK_TAGS.has(node.tag);
}

function renderBlockElement(
  node: Extract<HtmlNode, { kind: "element" }>,
  listDepth: number,
): string {
  const { tag, attrs, children } = node;
  if (hasClass(attrs, "math")) {
    return wrapMath(rawText(children), true);
  }
  if (/^h[1-6]$/u.test(tag)) {
    const level = Number(tag[1]);
    const text = cleanInline(renderInlineNodes(children)).replace(/\n+/gu, " ");
    return text ? `${"#".repeat(level)} ${text}` : "";
  }
  if (tag === "p") {
    return cleanInline(renderInlineNodes(children));
  }
  if (tag === "pre") {
    return wrapCodeBlock(rawText(children));
  }
  if (tag === "blockquote") {
    const inner = renderBlocks(children, listDepth);
    if (!inner) return "";
    return inner
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
  }
  if (tag === "ul" || tag === "ol") {
    return renderList(node, listDepth);
  }
  if (tag === "table") {
    return renderTable(node);
  }
  if (tag === "hr") {
    return "---";
  }
  return renderBlocks(children, listDepth);
}

function renderBlocks(nodes: readonly HtmlNode[], listDepth = 0): string {
  const blocks: string[] = [];
  let inlineBuf: HtmlNode[] = [];

  const flushInline = () => {
    if (!inlineBuf.length) return;
    const text = cleanInline(renderInlineNodes(inlineBuf));
    inlineBuf = [];
    if (text) blocks.push(text);
  };

  for (const node of nodes) {
    if (isBlockElement(node)) {
      flushInline();
      const rendered = renderBlockElement(node, listDepth);
      if (rendered) blocks.push(rendered);
    } else {
      inlineBuf.push(node);
    }
  }
  flushInline();
  return blocks.join("\n\n");
}

function stripZoteroWrapper(nodes: HtmlNode[]): HtmlNode[] {
  const nonEmpty = nodes.filter(
    (n) => !(n.kind === "text" && n.value.trim() === ""),
  );
  if (
    nonEmpty.length === 1 &&
    nonEmpty[0]!.kind === "element" &&
    nonEmpty[0]!.tag === "div" &&
    "data-schema-version" in nonEmpty[0]!.attrs
  ) {
    return nonEmpty[0]!.children;
  }
  return nodes;
}

function stripIllegalControls(value: string): string {
  // Keep LF/CR/TAB; strip other C0/DEL control chars rejected by normalizeNoteBody.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}

export type ZoteroNoteConversion =
  | { readonly ok: true; readonly markdown: string }
  | {
      readonly ok: false;
      readonly reason: "note-too-long";
      readonly preview: string;
    };

/**
 * Convert a Zotero note HTML string into normalized Markdown per spec 6.4.9.
 */
export function zoteroHtmlToMarkdown(html: string): ZoteroNoteConversion {
  const parsed = stripZoteroWrapper(parseHtml(html));
  const raw = stripIllegalControls(renderBlocks(parsed)).trim();
  const normalized = normalizeNoteBody(raw);
  if (!normalized.ok) {
    const preview = raw
      .replace(/\r\n?/gu, "\n")
      .normalize("NFC")
      .slice(0, 100)
      .trim();
    return {
      ok: false,
      reason: "note-too-long",
      preview,
    };
  }
  if (normalized.value.length > NOTE_LIMITS.body) {
    return {
      ok: false,
      reason: "note-too-long",
      preview: normalized.value.slice(0, 100).trim(),
    };
  }
  return { ok: true, markdown: normalized.value };
}
