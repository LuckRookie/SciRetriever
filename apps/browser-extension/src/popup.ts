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
  type Account,
  type CaptureResult,
  type FileOutcome,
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
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes))
    if (value === true) element.setAttribute(name, "");
    else if (value !== false) element.setAttribute(name, value);
  for (const child of children)
    if (child !== null && child !== undefined) element.append(child);
  return element;
}
function show(...children: (Node | string | null | undefined)[]) {
  app.replaceChildren(
    ...children.filter(
      (child): child is Node | string => child !== null && child !== undefined,
    ),
  );
}
const message = (text: string) => (error: unknown) =>
  error instanceof CaptureError ? error.message : text;

/** The connection the footer shows, so a late answer does not outlive it. */
let footerFor: Connection | null = null;
/**
 * “已连接”: the address, and on a service with accounts whose library it
 * is (technical 10 §9.4), the account first so a narrow footer keeps it.
 */
function setFooter(
  connection: Connection | null,
  account: Account | null = null,
) {
  footerFor = connection;
  const who = account
    ? account.display_name === account.username
      ? account.username
      : `${account.display_name}（${account.username}）`
    : null;
  const text = connection
    ? `已连接 ${who ? `${who} · ` : ""}${connection.address}`
    : "";
  footer.replaceChildren(
    ...(connection
      ? [
          h("span", { title: text }, text),
          button("设置", () => settings(connection), "text"),
        ]
      : []),
  );
}
/**
 * Asks whose key it is and adds the account to the footer. A library that
 * cannot say, or refuses, leaves the footer as it is: the page's own
 * requests report the error.
 */
function showAccount(connection: Connection) {
  new LibraryClient(connection.address, connection.key)
    .account()
    .then((account) => {
      if (account && footerFor === connection) setFooter(connection, account);
    })
    .catch(() => undefined);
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

/** Where the key comes from, on a service with accounts and on a single library. */
const KEY_WHERE =
  "用账号登录文献库的，在网页“设置 → Agent 接入”中新建钥匙；只用密码登录的，密钥保存在运行文献库的计算机上的 ~/.sciretriever/web-key，也可向 Agent 询问。";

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
        status.textContent = message("地址格式有误。")(error);
        return;
      }
      if (!key.value) {
        status.textContent = "请填写密钥。";
        key.focus();
        return;
      }
      // Asked inside the click: the browser only grants it on a user gesture.
      if (
        !(await chrome.permissions.request({
          origins: [originPattern(origin)],
        }))
      ) {
        status.textContent = `未获得访问 ${origin} 的权限，无法连接`;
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
            ? `${error.message}。文献库部署在服务器上时，请检查端口映射是否已开启。`
            : refused(error)
              ? "密钥无效，请重新填写"
              : message("连接失败。")(error);
      }
    },
    "primary",
  );
  show(
    h("h1", {}, "连接文献库"),
    h("label", { for: "address" }, "文献库地址"),
    address,
    h("label", { for: "key" }, "密钥"),
    key,
    // Technical 10 §9.4: on a service with accounts each person makes their
    // own key; the key file on the server is the administrator's alone.
    h("p", { class: "note" }, KEY_WHERE),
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
    h("p", { class: "note" }, "端口映射变更后在此修改地址，无需重新连接。"),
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
            status.textContent = message("地址格式有误。")(error);
            return;
          }
          if (
            !(await chrome.permissions.request({
              origins: [originPattern(address)],
            }))
          ) {
            status.textContent = `未获得访问 ${address} 的权限。`;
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
    h("h1", {}, reachable ? "出现错误" : `无法连接 ${connection.address}`),
    h(
      "p",
      { class: "note" },
      reachable
        ? message("文献库的回复无法识别。")(error)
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
  showAccount(connection);
  show(h("p", { class: "note", role: "status" }, "正在读取页面…"));
  // The page is read once, as it is; the library reads its bibliography.
  const page = await readCurrentPage();
  if (!page) {
    show(
      h("h1", {}, "无法读取此页面"),
      h(
        "p",
        { class: "note" },
        "浏览器内置页面与扩展商店页面无法读取，请在文献页面使用。",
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
    h("h1", {}, "未在此页面读取到书目，无法收藏"),
    h("p", { class: "note" }, "填写 DOI 或 arXiv 号后重新查询。"),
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
            status.textContent = "无法识别 DOI 或 arXiv 号，请检查。";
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

const badge = (
  text: string,
  tone: "done" | "pending" | "candidate" | "problem",
) => h("span", { class: "badge", "data-tone": tone }, text);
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
    h("option", { value: "" }, "不放入文件夹"),
    ...folderTree(folders).map(({ folder, depth }) =>
      h(
        "option",
        { value: folder.folder_id },
        `${"\u3000".repeat(depth)}${folder.name}`,
      ),
    ),
  );
}

/**
 * What “收藏” sends. A page that is itself a PDF is saved as that PDF: the
 * library refuses it without the file (product interface 2.4.2), so the
 * PDF is not optional there and a failed download is not saved.
 */
interface Collect {
  folder_ids: string[];
  folderName: string | null;
  withPdf: boolean;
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
    : [h("li", {}, "未读取到 DOI 或 arXiv 号")];
  const folder = folderSelect(folders);
  const folderName = () =>
    folders.find((f) => f.folder_id === folder.value)?.name ?? null;
  const withPdf = h("input", {
    id: "with-pdf",
    type: "checkbox",
    checked: true,
  });
  const pdfPage = page.is_pdf;
  // A PDF the library would gain: the page has one, and the paper has none.
  const newPdf = !!found.pdf_url && !(found.found && found.has_pdf);
  const sendsPdf = () => pdfPage || (newPdf && withPdf.checked);
  const pdfChoice =
    newPdf && !pdfPage
      ? h("label", { class: "check" }, withPdf, "连同 PDF")
      : null;
  const collect = button(
    pdfPage ? "收藏此 PDF" : "收藏",
    () =>
      save(client, page, found, {
        folder_ids: folder.value ? [folder.value] : [],
        folderName: folderName(),
        withPdf: sendsPdf(),
      }),
    "primary",
  );
  // ADR 0067 §2: found may be the library's paper or a candidate.
  const inLibrary = found.found && found.collected !== false;
  if (found.found) {
    // ADR 0079 §3: the same paper, or the most similar one, is taken for
    // the library's; collecting files it, adds the PDF it lacks, and takes
    // a candidate into the library (ADR 0067 §3).
    const idle = () => {
      const nothing = inLibrary && !folder.value && !(newPdf && sendsPdf());
      collect.disabled = nothing;
      if (nothing) collect.title = "已在库；选择文件夹后可将其放入";
      else collect.removeAttribute("title");
    };
    folder.addEventListener("change", idle);
    withPdf.addEventListener("change", idle);
    idle();
    const pdfState = found.has_pdf ? "已有 PDF" : "尚无 PDF";
    show(
      inLibrary
        ? badge(`已在库 · ${pdfState}`, "done")
        : badge(`候选 · ${pdfState}`, "candidate"),
      h("h1", {}, found.library_title ?? found.metadata.title ?? "（无标题）"),
      found.matched_by === "similarity"
        ? h("p", { class: "note" }, "按书目相似度匹配到文献库中的文献")
        : null,
      h("label", { for: "folder" }, "文件夹"),
      folder,
      pdfChoice,
      h("div", { class: "actions" }, collect),
    );
    return;
  }
  show(
    h("h1", {}, found.metadata.title ?? page.title ?? "（页面无标题）"),
    found.metadata.authors.length || found.metadata.publication_year
      ? h("p", { class: "byline" }, authorsLine(found.metadata))
      : null,
    h("ul", { class: "identifiers" }, ...ids),
    h("label", { for: "folder" }, "文件夹"),
    folder,
    pdfPage
      ? null
      : (pdfChoice ??
          h("p", { class: "note" }, "页面上未找到 PDF，仅收藏书目。")),
    h("div", { class: "actions" }, collect),
  );
}

/** Downloads with the browser's own network and sign-in; nothing of it goes to the library. */
async function downloadPdf(
  url: string,
): Promise<{ bytes: ArrayBuffer; source_url: string } | { failure: string }> {
  const origin = originPattern(url);
  if (!(await chrome.permissions.request({ origins: [origin] })))
    return { failure: `未获得访问 ${new URL(url).host} 的权限` };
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
      : { failure: "下载内容不是 PDF，可能需要登录，或无全文权限" };
  } catch {
    return { failure: "网络请求失败，请检查网络后重试" };
  }
}

/** Every way the library settles the PDF (`IntakeFileStatus.status`). */
const FILE_RESULTS: Record<FileOutcome, string> = {
  uploaded: "PDF 已上传。",
  existing: "文献库已有相同的 PDF。",
  attached: "文献库已有另一份 PDF，这份已存为附件。",
  conflict: "文献库已有另一份 PDF，未替换。",
  pending: "PDF 尚未上传，可重试。",
};
/** A reason as one sentence: the library's messages end with “。” already. */
const sentence = (text: string) => `${text.replace(/[。.]$/u, "")}。`;

/** Nothing was collected: what went wrong, and 重试. */
function notCollected(title: string | null, reason: string, retry: () => void) {
  show(
    badge("未收藏", "problem"),
    h("h1", {}, title ?? "未收藏"),
    h("p", {}, sentence(reason)),
    h("div", { class: "actions" }, button("重试", retry, "primary")),
  );
}

async function save(
  client: LibraryClient,
  page: WebPageData,
  preview: Lookup,
  choice: Collect,
) {
  const { folder_ids, folderName, withPdf } = choice;
  const retry = () => void save(client, page, preview, choice);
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
  // A PDF page without its file is refused by the library: not sent.
  if (page.is_pdf && !pdf)
    return notCollected(
      title,
      `PDF 未能下载：${pdfFailure ?? "页面上未找到 PDF"}`,
      retry,
    );
  const request = {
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
  };
  let result: CaptureResult;
  try {
    status.textContent = "正在收藏…";
    result = await client.save(request);
  } catch (error) {
    if (refused(error)) return keyExpired();
    status.textContent = message("收藏失败，请重试。")(error);
    return;
  }
  let file = result.file;
  if (pdf && file?.status === "pending") {
    try {
      status.textContent = "正在上传 PDF…";
      if (file.action === "hash") file = await client.hash(result, pdf.sha256);
      // A different PDF than the library's is asked for in full (ADR 0080).
      if (file.status === "pending" && file.action === "upload")
        file = await client.bytes(
          result,
          new Blob([pdf.bytes], { type: "application/pdf" }),
        );
    } catch (error) {
      if (refused(error)) return keyExpired();
      pdfFailure = message("PDF 上传失败，请重试。")(error);
    }
  }
  if (page.is_pdf) {
    // The PDF is the item: nothing is in the library until it is accepted.
    if (pdfFailure || !file || file.status === "pending")
      return notCollected(
        title,
        `PDF 未收藏：${pdfFailure ?? FILE_RESULTS.pending}`,
        retry,
      );
    // The first receipt came before recognition; the same request now
    // returns what the library made of it.
    try {
      result = await client.save(request);
    } catch (error) {
      if (refused(error)) return keyExpired();
    }
  }
  // Already in the library before this: the paper the preview showed, not
  // a candidate. A new paper or a collected candidate is newly collected.
  const known =
    result.disposition !== null &&
    result.disposition !== "created" &&
    preview.found &&
    preview.collected !== false &&
    result.literature_id === preview.literature_id;
  const existing =
    result.disposition !== null && result.disposition !== "created";
  const shown = (existing ? result.library_title : null) ?? title;
  const named = `《${shown ?? "无标题"}》`;
  const filed = folderName && !result.missing_folder_ids.length;
  const added =
    file && (file.status === "uploaded" || file.status === "attached");
  show(
    badge(known ? "已在库" : "已收藏", "done"),
    h("h1", {}, shown ?? "已收藏"),
    h(
      "p",
      {},
      known
        ? filed
          ? `已将${named}放入文件夹「${folderName}」。`
          : added && !pdfFailure
            ? `已为${named}添加 PDF。`
            : `文献库已有${named}。`
        : // The library forms one batch of collected pages per day, named
          // by its own date.
          `已收藏到当天的「网页收藏」${filed ? `，并放入文件夹「${folderName}」` : ""}。`,
    ),
    result.missing_folder_ids.length
      ? h("p", { class: "note" }, "所选文件夹已不存在，未放入。")
      : null,
    h(
      "p",
      { class: "note" },
      pdfFailure
        ? `PDF 未收藏：${sentence(pdfFailure)}`
        : file
          ? (FILE_RESULTS[file.status] ?? "")
          : withPdf
            ? ""
            : "仅收藏书目。",
    ),
    ["completed", "pending"].includes(result.metadata.status)
      ? null
      : h("p", { class: "note" }, "文献来源暂时无法补全书目，现有书目已保存。"),
  );
}

void start();
