/**
 * Formatted text pasted from a web page, as Markdown (page specs “笔记”):
 * headings, paragraphs, lists, links, emphasis and code; anything else
 * gives its words. A small converter of the browser's own parse, nothing
 * fetched, nothing run.
 */
export function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out = blocks(doc.body, 0)
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return out;
}
const BLOCK = new Set([
  "P",
  "DIV",
  "SECTION",
  "ARTICLE",
  "HEADER",
  "FOOTER",
  "MAIN",
  "ASIDE",
  "FIGURE",
  "FIGCAPTION",
  "TABLE",
  "TR",
]);
const inline = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE)
    return (node.nodeValue ?? "").replace(/\s+/gu, " ");
  if (!(node instanceof Element)) return "";
  const inner = () => [...node.childNodes].map(inline).join("");
  switch (node.tagName) {
    case "STRONG":
    case "B": {
      const text = inner().trim();
      return text ? `**${text}**` : "";
    }
    case "EM":
    case "I": {
      const text = inner().trim();
      return text ? `*${text}*` : "";
    }
    case "CODE": {
      const text = node.textContent ?? "";
      return text ? `\`${text.replace(/`/gu, "\\`")}\`` : "";
    }
    case "A": {
      const text = inner().trim(),
        href = node.getAttribute("href") ?? "";
      return /^https?:/iu.test(href) && text ? `[${text}](${href})` : text;
    }
    case "BR":
      return "\n";
    case "IMG":
    case "SCRIPT":
    case "STYLE":
      return "";
    default:
      return inner();
  }
};
function blocks(root: Element, depth: number): string {
  let out = "",
    line = "";
  const end = () => {
    const text = line.replace(/[ \t]+\n/gu, "\n").trim();
    if (text) out += `${text}\n\n`;
    line = "";
  };
  for (const node of root.childNodes) {
    if (!(node instanceof Element)) {
      line += inline(node);
      continue;
    }
    const tag = node.tagName;
    const heading = /^H([1-6])$/u.exec(tag);
    if (heading) {
      end();
      const text = inline(node).trim();
      if (text) out += `${"#".repeat(Number(heading[1]))} ${text}\n\n`;
    } else if (tag === "UL" || tag === "OL") {
      end();
      out += list(node, depth) + "\n";
    } else if (tag === "PRE") {
      end();
      out += `\`\`\`\n${(node.textContent ?? "").replace(/\n$/u, "")}\n\`\`\`\n\n`;
    } else if (tag === "BLOCKQUOTE") {
      end();
      out +=
        blocks(node, depth)
          .trim()
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n") + "\n\n";
    } else if (tag === "HR") {
      end();
      out += "---\n\n";
    } else if (BLOCK.has(tag) || tag === "TD" || tag === "TH") {
      end();
      out += blocks(node, depth);
    } else line += inline(node);
  }
  end();
  return out;
}
function list(node: Element, depth: number): string {
  const ordered = node.tagName === "OL";
  let n = Number(node.getAttribute("start") ?? 1) || 1;
  let out = "";
  for (const item of node.children) {
    if (item.tagName !== "LI") continue;
    const marker = ordered ? `${n++}. ` : "- ";
    const pad = "  ".repeat(depth);
    let text = "",
      nested = "";
    for (const child of item.childNodes)
      if (
        child instanceof Element &&
        (child.tagName === "UL" || child.tagName === "OL")
      )
        nested += list(child, depth + 1);
      else if (child instanceof Element && BLOCK.has(child.tagName))
        text += ` ${blocks(child, depth).trim()}`;
      else text += inline(child);
    out += `${pad}${marker}${text.replace(/\s+/gu, " ").trim()}\n${nested}`;
  }
  return out;
}
