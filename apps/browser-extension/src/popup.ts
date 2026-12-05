import { readPage, type WebPageData } from "./page.js";
import {
  CaptureError,
  folderTree,
  KEY_REFUSED,
  LibraryClient,
  manualIdentifier,
  normalizeAddress,
  originPattern,
  pdfName,
  sha256,
  withIdentifier,
  type CaptureResult,
  type DuplicateDecision,
  type FileStatus,
  type Folder,
  type Lookup,
} from "./capture.js";

const app = document.getElementById("app")!;
const footer = document.getElementById("footer")!;

/**
 * The library's address and the Web key, kept in the extension's own local
 * storage, never synced (ADR 0075, revised 2026-12-04). A device token kept
 * by an earlier version is no longer accepted and is dropped.
 */
interface Connection {
  address: string;
  key: string;
}
const DEFAULT_ADDRESS = "http://localhost:4174";
async function stored(): Promise<Connection | null> {
  const value = await chrome.storage.local.get(["address", "key", "token"]);
  if (value.token !== undefined) await chrome.storage.local.remove(["token"]);
  return typeof value.address === "string" && typeof value.key === "string"
    ? { address: value.address, key: value.key }
    : null;
}
async function storedAddress(): Promise<string> {
  const { address } = await chrome.storage.local.get(["address"]);
  return typeof address === "string" ? address : DEFAULT_ADDRESS;
}
/** The key was refused: forget it and ask for it again. */
async function keyExpired() {
  await chrome.storage.local.remove(["key"]);
  await connect("密钥已失效，请重新填写");
}
const refused = (error: unknown) =>
  error instanceof CaptureError && error.code === KEY_REFUSED;

/** A small element builder: tag, attributes, children. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | boolean> = {},
  ...children: (Node | string | null)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes))
    if (value === true) element.setAttribute(name, "");
    else if (value !== false) element.setAttribute(name, value);
  for (const child of children) if (child !== null) element.append(child);
  return element;
}
function show(...children: (Node | string | null)[]) {
  app.replaceChildren(...children.filter((child) => child !== null));
}
const message = (text: string) => (error: unknown) =>
  error instanceof CaptureError ? error.message : text;

function setFooter(connection: Connection | null) {
  footer.replaceChildren(
    ...(connection
      ? [
          h("span", {}, `已连接 ${connection.address}`),
          button("设置", () => settings(connection), "text"),
        ]
      : []),
  );
}
function button(
  label: string,
  onClick: () => void | Promise<void>,
  variant: "primary" | "secondary" | "text" = "secondary",
) {
  const element = h(
    "button",
    { type: "button", "data-variant": variant },
    label,
  );
  element.addEventListener("click", () => void onClick());
  return element;
}

/**
 * Not connected: the library's address and the Web key. The key is tried
 * once against the library and kept only when it is accepted.
 */
async function connect(note: string | null = null) {
  setFooter(null);
  const address = h("input", {
    id: "address",
    type: "url",
    value: await storedAddress(),
    autocomplete: "off",
    spellcheck: "false",
  });
  const key = h("input", {
    id: "key",
    type: "password",
    autocomplete: "off",
  });
  const status = h("p", { class: "note", role: "status" }, note ?? "");
  const submit = button(
    "连接",
    async () => {
      let origin: string;
      try {
        origin = normalizeAddress(address.value);
      } catch (error) {
        status.textContent = message("地址格式不对。")(error);
        return;
      }
      if (!key.value) {
        status.textContent = "请填写 Web 密钥。";
        key.focus();
        return;
      }
      // Asked inside the click: the browser only grants it on a user gesture.
      if (
        !(await chrome.permissions.request({
          origins: [originPattern(origin)],
        }))
      ) {
        status.textContent = `没有访问 ${origin} 的权限，扩展无法连接`;
        return;
      }
      submit.disabled = true;
      status.textContent = "正在连接…";
      try {
        await new LibraryClient(origin, key.value).folders();
        await chrome.storage.local.set({ address: origin, key: key.value });
        await start();
      } catch (error) {
        submit.disabled = false;
        status.textContent =
          error instanceof CaptureError && error.code === "unreachable"
            ? `${error.message}。文献库在服务器上时，请检查端口映射是否开着。`
            : refused(error)
              ? "密钥不对"
              : message("连接失败。")(error);
      }
    },
    "primary",
  );
  show(
    h("h1", {}, "连接文献库"),
    h("label", { for: "address" }, "文献库地址"),
    address,
    h("label", { for: "key" }, "Web 密钥"),
    key,
    h(
      "p",
      { class: "note" },
      "密钥在运行文献库那台电脑的 ~/.sciretriever/web-key，可以问你的 Agent",
    ),
    h("div", { class: "actions" }, submit),
    status,
  );
  (address.value ? key : address).focus();
}

/** Address and disconnect; the key stays when only the address changes. */
function settings(connection: Connection) {
  const input = h("input", {
    id: "address",
    type: "url",
    value: connection.address,
  });
  const status = h("p", { class: "note", role: "status" });
  show(
    h("h1", {}, "设置"),
    h("label", { for: "address" }, "文献库地址"),
    input,
    h("p", { class: "note" }, "端口映射变了时改这里，不需要重新连接。"),
    h(
      "div",
      { class: "actions" },
      button("返回", start, "text"),
      button("断开连接", async () => {
        await chrome.storage.local.remove(["key"]);
        await connect("已删除本机保存的密钥。");
      }),
      button(
        "保存地址",
        async () => {
          let address: string;
          try {
            address = normalizeAddress(input.value);
          } catch (error) {
            status.textContent = message("地址格式不对。")(error);
            return;
          }
          if (
            !(await chrome.permissions.request({
              origins: [originPattern(address)],
            }))
          ) {
            status.textContent = `没有访问 ${address} 的权限。`;
            return;
          }
          await chrome.storage.local.set({ address });
          await start();
        },
        "primary",
      ),
    ),
    status,
  );
}

function unreachable(connection: Connection, error: unknown) {
  const reachable = !(
    error instanceof CaptureError && error.code === "unreachable"
  );
  if (refused(error)) return void keyExpired();
  show(
    h("h1", {}, reachable ? "出错了" : `连不上 ${connection.address}`),
    h(
      "p",
      { class: "note" },
      reachable
        ? message("文献库没有给出可识别的回复。")(error)
        : "文献库在服务器上时，请检查端口映射是否开着。",
    ),
    h(
      "div",
      { class: "actions" },
      button("修改地址", () => settings(connection), "text"),
      button("重试", start, "primary"),
    ),
  );
}

async function readCurrentPage(): Promise<WebPageData | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) return null;
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readPage,
    });
    return frame?.result ?? null;
  } catch {
    // Browser pages and the store cannot be read.
    return null;
  }
}

async function start() {
  const connection = await stored();
  if (!connection) return connect();
  setFooter(connection);
  show(h("p", { class: "note", role: "status" }, "正在读取页面…"));
  // The page is read once, as it is; the library reads its bibliography.
  const page = await readCurrentPage();
  if (!page) {
    show(
      h("h1", {}, "读不了这个页面"),
      h(
        "p",
        { class: "note" },
        "浏览器自带的页面和扩展商店不能读取，请在文献页面上使用。",
      ),
    );
    return;
  }
  await lookup(connection, page);
}

function askIdentifier(connection: Connection, page: WebPageData) {
  const input = h("input", {
    id: "identifier",
    type: "text",
    placeholder: "10.xxxx/… 或 2401.01234",
  });
  const status = h("p", { class: "note", role: "status" });
  show(
    h("h1", {}, "这一页没有读到书目，无法收藏"),
    h("p", { class: "note" }, "填上 DOI 或 arXiv 号后再查一次。"),
    h("label", { for: "identifier" }, "DOI 或 arXiv 号"),
    input,
    h(
      "div",
      { class: "actions" },
      button(
        "继续",
        async () => {
          const identifier = manualIdentifier(input.value);
          if (!identifier) {
            status.textContent = "没认出 DOI 或 arXiv 号，请检查。";
            return;
          }
          await lookup(connection, withIdentifier(page, identifier));
        },
        "primary",
      ),
    ),
    status,
  );
  input.focus();
}

const badge = (text: string, tone: "done" | "pending") =>
  h("span", { class: "badge", "data-tone": tone }, text);
const authorsLine = (metadata: Lookup["metadata"]) => {
  const names = metadata.authors
    .slice(0, 3)
    .map((author) => author.display_name)
    .join(", ");
  const more = metadata.authors.length > 3 ? " 等" : "";
  return [names + more, metadata.publication_year?.toString()]
    .filter(Boolean)
    .join(" · ");
};

/** “文件夹”: not filed by default, the tree indented by level. */
function folderSelect(folders: Folder[]) {
  return h(
    "select",
    { id: "folder" },
    h("option", { value: "" }, "不放进文件夹"),
    ...folderTree(folders).map(({ folder, depth }) =>
      h(
        "option",
        { value: folder.folder_id },
        `${"\u3000".repeat(depth)}${folder.name}`,
      ),
    ),
  );
}

async function lookup(connection: Connection, page: WebPageData) {
  const client = new LibraryClient(connection.address, connection.key);
  show(h("p", { class: "note", role: "status" }, "正在查询文献库…"));
  let found: Lookup;
  let folders: Folder[] = [];
  try {
    [found, folders] = await Promise.all([
      client.lookup(page),
      // The folder list is a convenience: without it the page goes unfiled.
      client.folders().catch(() => []),
    ]);
  } catch (error) {
    return unreachable(connection, error);
  }
  const identifiers = found.metadata.identifiers;
  // A title is enough to collect; only a page with neither asks for an identifier.
  if (!found.found && !identifiers.length && !found.metadata.title?.trim())
    return askIdentifier(connection, page);
  const ids = identifiers.length
    ? identifiers.map((id) =>
        h("li", {}, `${id.namespace === "doi" ? "DOI" : "arXiv"} ${id.value}`),
      )
    : [h("li", {}, "没有读到 DOI 或 arXiv 号")];
  if (found.found) {
    show(
      badge(
        found.has_pdf ? "已在库 · 已有 PDF" : "已在库 · 还没有 PDF",
        "done",
      ),
      h("h1", {}, found.library_title ?? found.metadata.title ?? "（无标题）"),
      h("ul", { class: "identifiers" }, ...ids),
      !found.has_pdf && found.pdf_url
        ? h(
            "div",
            { class: "actions" },
            button(
              "补上 PDF",
              () => save(client, page, found, [], true, undefined),
              "primary",
            ),
          )
        : null,
    );
    return;
  }
  const withPdf = h("input", {
    id: "with-pdf",
    type: "checkbox",
    checked: true,
  });
  const folder = folderSelect(folders);
  let decision: DuplicateDecision | undefined;
  const collect = button(
    "收藏",
    () =>
      save(
        client,
        page,
        found,
        folder.value ? [folder.value] : [],
        !!found.pdf_url && withPdf.checked,
        decision,
      ),
    "primary",
  );
  // Literature and materials 6.4.8: the paper may already be in the library;
  // nothing is collected until the user chooses.
  const candidates = found.possible_duplicates;
  const choices: HTMLButtonElement[] = [];
  const choose = (next: DuplicateDecision, chosen: HTMLButtonElement) => {
    decision = next;
    for (const choice of choices)
      choice.setAttribute("aria-pressed", String(choice === chosen));
    collect.disabled = false;
    collect.textContent =
      next.kind === "merge" ? "并入并收藏" : "作为新文献收藏";
  };
  let duplicates: HTMLElement | null = null;
  if (candidates.length) {
    collect.disabled = true;
    const rows = candidates.map((candidate) => {
      const merge: HTMLButtonElement = button(
        "并入这一篇",
        () =>
          choose(
            { kind: "merge", literature_id: candidate.literature_id },
            merge,
          ),
        "text",
      );
      choices.push(merge);
      return h(
        "li",
        {},
        h(
          "span",
          {},
          [
            candidate.title,
            candidate.first_author,
            candidate.publication_year?.toString(),
          ]
            .filter(Boolean)
            .join(" · "),
        ),
        merge,
      );
    });
    const asNew: HTMLButtonElement = button(
      "作为新文献收藏",
      () => choose({ kind: "new" }, asNew),
      "text",
    );
    choices.push(asNew);
    duplicates = h(
      "section",
      { class: "duplicates", "aria-label": "库里可能已有这篇" },
      h("h2", {}, "库里可能已有这篇"),
      h("ul", {}, ...rows),
      asNew,
    );
  }
  show(
    h("h1", {}, found.metadata.title ?? page.title ?? "（页面上没有标题）"),
    found.metadata.authors.length || found.metadata.publication_year
      ? h("p", { class: "byline" }, authorsLine(found.metadata))
      : null,
    h("ul", { class: "identifiers" }, ...ids),
    h("label", { for: "folder" }, "文件夹"),
    folder,
    found.pdf_url
      ? h("label", { class: "check" }, withPdf, "连同 PDF")
      : h("p", { class: "note" }, "页面上没有找到 PDF，只收藏书目。"),
    duplicates,
    h("div", { class: "actions" }, collect),
  );
}

/** Downloads with the browser's own network and sign-in; nothing of it goes to the library. */
async function downloadPdf(
  url: string,
): Promise<{ bytes: ArrayBuffer; source_url: string } | { failure: string }> {
  const origin = originPattern(url);
  if (!(await chrome.permissions.request({ origins: [origin] })))
    return { failure: `没有访问 ${new URL(url).host} 的权限` };
  try {
    const response = await fetch(url, {
      credentials: "include",
      redirect: "follow",
    });
    if (!response.ok) return { failure: `网站返回 ${response.status}` };
    const bytes = await response.arrayBuffer();
    const head = new TextDecoder().decode(new Uint8Array(bytes.slice(0, 5)));
    return head === "%PDF-"
      ? { bytes, source_url: response.url || url }
      : { failure: "下载到的不是 PDF，可能需要先登录或没有全文权限" };
  } catch {
    return { failure: "网络请求失败" };
  }
}

const FILE_RESULTS: Record<FileStatus["status"], string> = {
  uploaded: "PDF 已上传。",
  existing: "库里已有相同的 PDF。",
  conflict: "库里已有另一份 PDF，没有替换。",
  pending: "PDF 还没交上去，可以再试一次。",
};

async function save(
  client: LibraryClient,
  page: WebPageData,
  preview: Lookup,
  folder_ids: string[],
  withPdf: boolean,
  decision: DuplicateDecision | undefined,
) {
  const title = preview.metadata.title ?? page.title;
  const status = h("p", { class: "note", role: "status" }, "正在收藏…");
  show(h("h1", {}, title ?? "收藏"), status);
  let pdf: { bytes: ArrayBuffer; sha256: string; source_url: string } | null =
      null,
    pdfFailure: string | null = null;
  if (withPdf && preview.pdf_url) {
    status.textContent = "正在下载 PDF…";
    const downloaded = await downloadPdf(preview.pdf_url);
    if ("bytes" in downloaded)
      pdf = {
        bytes: downloaded.bytes,
        sha256: await sha256(downloaded.bytes),
        source_url: downloaded.source_url,
      };
    else pdfFailure = downloaded.failure;
  }
  let result: CaptureResult;
  try {
    status.textContent = "正在收藏…";
    result = await client.save({
      request_id: crypto.randomUUID(),
      page,
      folder_ids,
      file: pdf
        ? {
            file_name: pdfName(pdf.source_url, preview.metadata.identifiers),
            size_bytes: pdf.bytes.byteLength,
            sha256: pdf.sha256,
            source_url: pdf.source_url,
          }
        : null,
      ...(decision ? { duplicate_decision: decision } : {}),
    });
  } catch (error) {
    if (refused(error)) return keyExpired();
    status.textContent = message("收藏失败。")(error);
    return;
  }
  let file = result.file;
  if (pdf && file?.status === "pending") {
    try {
      status.textContent = "正在上传 PDF…";
      file =
        file.action === "hash"
          ? await client.hash(result, pdf.sha256)
          : await client.bytes(
              result,
              new Blob([pdf.bytes], { type: "application/pdf" }),
            );
    } catch (error) {
      if (refused(error)) return keyExpired();
      pdfFailure = message("PDF 上传失败。")(error);
    }
  }
  const merged =
    decision?.kind === "merge"
      ? preview.possible_duplicates.find(
          (candidate) => candidate.literature_id === decision.literature_id,
        )
      : undefined;
  // The library forms one batch of collected pages per day.
  const day = new Date().toLocaleDateString("en-CA");
  show(
    badge(
      result.disposition === "created" ? "已收藏" : "已在库，已补充",
      "done",
    ),
    h("h1", {}, title ?? "已收藏"),
    h("p", {}, `已收进“网页收藏 ${day}”。`),
    merged ? h("p", {}, `已并入库里的《${merged.title}》`) : null,
    h(
      "p",
      { class: "note" },
      pdfFailure
        ? `PDF 没有收进来：${pdfFailure}。`
        : file
          ? FILE_RESULTS[file.status]
          : withPdf
            ? ""
            : "只收藏了书目。",
    ),
    ["completed", "pending"].includes(result.metadata.status)
      ? null
      : h("p", { class: "note" }, "文献信息来源暂时没能补全，书目已保存。"),
  );
}

void start();
