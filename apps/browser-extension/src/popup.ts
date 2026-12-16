import { folderPicker, heldLine } from "./folder-picker.js";
import { readPage, type WebPageData } from "./page.js";
import {
  CaptureError,
  KEY_REFUSED,
  LibraryClient,
  manualIdentifier,
  normalizeAddress,
  originPattern,
  withIdentifier,
  type AccountAnswer,
  type Folder,
  type Lookup,
} from "./capture.js";
import {
  downloads,
  dropCapture,
  dropCaptures,
  onCapture,
  readCapture,
  recentFolders,
  sentence,
  takeKeyRefused,
  titleOf,
  type Capture,
  type CollectRequest,
  type Outcome,
} from "./collect.js";
import {
  followUpBoxes,
  keepLastFolder,
  keptFollowUp,
  lastFolder,
} from "./choices.js";
import {
  beginConnect,
  claimPending,
  readPending,
  storedConnection,
  type Connection,
} from "./connect.js";

const app = document.getElementById("app")!;
const footer = document.getElementById("footer")!;

const DEFAULT_ADDRESS = "http://localhost:4174";
async function storedAddress(): Promise<string> {
  const { address } = await chrome.storage.local.get(["address"]);
  return typeof address === "string" ? address : DEFAULT_ADDRESS;
}
const TAKEN_BACK = "连接已被收回，请重新连接";
/** The key was refused (revoked, or the account stopped): connect again. */
async function keyExpired() {
  await chrome.storage.local.remove(["key"]);
  await connect(TAKEN_BACK);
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
/** The library asks for a newer extension: nothing else is shown. */
let retired = false;
function show(...children: (Node | string | null | undefined)[]) {
  if (retired) return;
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
/** The key is an account's (a service with accounts), as the library said. */
let accountKnown = false;
/**
 * “已连接”: the address, and on a service with accounts whose library it
 * is (technical 10 §9.4), the account first so a narrow footer keeps it.
 */
function setFooter(
  connection: Connection | null,
  { account, update }: AccountAnswer = { account: null, update: "none" },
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
          update === "suggested" ? h("p", {}, NEWER) : null,
        ].filter((child) => child !== null)
      : []),
  );
}
const NEWER = "有新版扩展，可在文献库“找文献 → 网页”下载";
/**
 * Asks whose key it is and adds the account to the footer, with a line when
 * a newer extension is worth having; one this version cannot do without
 * is the only thing shown. A library that cannot say, or refuses, leaves
 * the footer as it is: the page's own requests report the error.
 */
function showAccount(connection: Connection) {
  new LibraryClient(connection.address, connection.key)
    .account()
    .then((answer) => {
      if (footerFor !== connection) return;
      accountKnown = answer.account !== null;
      if (answer.update === "required") {
        show(h("p", {}, NEWER));
        retired = true;
        footer.replaceChildren();
      } else setFooter(connection, answer);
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

/**
 * “连接” to the address typed in `input`: the browser is asked for that
 * address inside the click (it grants only on a user gesture), then the
 * library's page opens to sign in and allow it (technical 10 §9.6), any
 * key kept for the old address is forgotten, and the popup closes.
 */
function connectButton(label: string, input: HTMLInputElement, status: Node) {
  const submit = button(
    label,
    async () => {
      let origin: string;
      try {
        origin = normalizeAddress(input.value);
      } catch (error) {
        status.textContent = message("地址格式有误。")(error);
        return;
      }
      if (
        !(await chrome.permissions.request({
          origins: [originPattern(origin)],
        }))
      ) {
        status.textContent = `未获得访问 ${origin} 的权限，无法连接`;
        return;
      }
      submit.disabled = true;
      await chrome.storage.local.remove(["key"]);
      await dropCaptures();
      await beginConnect(origin);
      window.close();
    },
    "primary",
  );
  return submit;
}
const addressInput = (value: string) =>
  h("input", {
    id: "address",
    type: "url",
    value,
    autocomplete: "off",
    spellcheck: "false",
  });

/** Not connected: the library's address alone. */
async function connect(note: string | null = null) {
  setFooter(null);
  const address = addressInput(await storedAddress());
  const status = h("p", { class: "note", role: "status" }, note ?? "");
  show(
    h("h1", {}, "连接文献库"),
    h("label", { for: "address" }, "文献库地址"),
    address,
    h("div", { class: "actions" }, connectButton("连接", address, status)),
    h(
      "p",
      { class: "note" },
      "按“连接”后会打开文献库的网页，在那里登录并允许。",
    ),
    status,
  );
  address.focus();
}

/**
 * The address and disconnect. Changing the address is connecting again,
 * allowed anew in that library's page. Disconnecting forgets the key here
 * only: on a service with accounts it is still listed to be revoked there.
 */
function settings(connection: Connection) {
  const input = addressInput(connection.address);
  const status = h("p", { class: "note", role: "status" });
  show(
    h("h1", {}, "设置"),
    h("label", { for: "address" }, "文献库地址"),
    input,
    h(
      "div",
      { class: "actions" },
      button("返回", start, "text"),
      button("断开连接", async () => {
        await chrome.storage.local.remove(["key"]);
        await dropCaptures();
        await connect(
          accountKnown
            ? "已断开。这把钥匙仍列在文献库“设置 → Agent 接入”里，可以在那里吊销。"
            : "已断开。",
        );
      }),
      connectButton("重新连接", input, status),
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

async function readCurrentPage(tabId: number): Promise<WebPageData | null> {
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      func: readPage,
    });
    return frame?.result ?? null;
  } catch {
    // Browser pages and the store cannot be read.
    return null;
  }
}

async function start() {
  // Allowed while the service worker was not there to take the key.
  const pending = (await storedConnection()) ? null : await readPending();
  if (pending) await claimPending(pending);
  const connection = await storedConnection();
  if (connection) {
    setFooter(connection);
    showAccount(connection);
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabUrl = tab?.url;
  if (tab?.id !== undefined && (await resume(tab.id))) return;
  if (!connection) return connect((await takeKeyRefused()) ? TAKEN_BACK : null);
  show(h("p", { class: "note", role: "status" }, "正在读取页面…"));
  // The page is read once, as it is; the library reads its bibliography.
  const page = tab?.id === undefined ? null : await readCurrentPage(tab.id);
  if (!page || tab?.id === undefined) {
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
  await lookup(connection, page, tab.id);
}

function askIdentifier(
  connection: Connection,
  page: WebPageData,
  tabId: number,
) {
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
          await lookup(connection, withIdentifier(page, identifier), tabId);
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

async function lookup(
  connection: Connection,
  page: WebPageData,
  tabId: number,
) {
  const client = new LibraryClient(connection.address, connection.key);
  show(h("p", { class: "note", role: "status" }, "正在查询文献库…"));
  let found: Lookup;
  let folders: Folder[] = [];
  let recent: string[] = [];
  let chosen = "";
  let followUp = { acquire_pdf: false, archive: false };
  try {
    [found, folders, recent, chosen, followUp] = await Promise.all([
      client.lookup(page),
      // The folder list is a convenience: without it the page goes unfiled.
      client.folders().catch(() => []),
      recentFolders(),
      lastFolder(connection.address),
      keptFollowUp(connection.address),
    ]);
  } catch (error) {
    return unreachable(connection, error);
  }
  const identifiers = found.metadata.identifiers;
  // A title is enough to collect; only a page with neither asks for an identifier.
  if (!found.found && !identifiers.length && !found.metadata.title?.trim())
    return askIdentifier(connection, page, tabId);
  const ids = identifiers.length
    ? identifiers.map((id) =>
        h("li", {}, `${id.namespace === "doi" ? "DOI" : "arXiv"} ${id.value}`),
      )
    : [h("li", {}, "未读取到 DOI 或 arXiv 号")];
  // The folders it is already in; a library before 0.3.1 names none.
  const held = found.folder_ids ?? [];
  // The choice last collected with, here as with every library apart.
  const folder = folderPicker(folders, recent, held, chosen, () => idle());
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
  // “收藏之后”: done by the library afterwards, kept as last set.
  const afterwards = followUpBoxes(connection.address, followUp, () => idle());
  const collect = button(
    pdfPage ? "收藏此 PDF" : "收藏",
    () => {
      // Kept on the press, not awaited: the PDF's site is asked for inside
      // the click.
      void keepLastFolder(connection.address, folder.value).catch(
        () => undefined,
      );
      return collectPage({
        tabId,
        page,
        preview: found,
        folder_ids: folder.value ? [folder.value] : [],
        folderName: folder.name,
        withPdf: sendsPdf(),
        follow_up: afterwards.value,
      });
    },
    "primary",
  );
  // ADR 0067 §2: found may be the library's paper or a candidate.
  const inLibrary = found.found && found.collected !== false;
  // ADR 0079 §3: the same paper, or the most similar one, is taken for the
  // library's; collecting files it, adds the PDF it lacks, and takes a
  // candidate into the library (ADR 0067 §3). One capture per tab: while
  // the tab is still collecting the page it showed before, “收藏” waits.
  const idle = () => {
    const there = held.includes(folder.value);
    // Asked to fetch the PDF it lacks: that is something to do.
    const nothing =
      inLibrary &&
      (!folder.value || there) &&
      !(newPdf && sendsPdf()) &&
      !(afterwards.value.acquire_pdf && !found.has_pdf);
    collect.disabled = earlier || nothing;
    if (earlier) collect.title = "这个标签页正在收藏上一页";
    else if (nothing)
      collect.title = there
        ? "已在这个文件夹"
        : "已在库；选择文件夹后可将其放入";
    else collect.removeAttribute("title");
  };
  withPdf.addEventListener("change", idle);
  idle();
  earlierDone = idle;
  if (found.found) {
    const pdfState = found.has_pdf ? "已有 PDF" : "尚无 PDF";
    const places = inLibrary ? heldLine(folders, held) : null;
    show(
      inLibrary
        ? badge(`已在库 · ${pdfState}`, "done")
        : badge(`候选 · ${pdfState}`, "candidate"),
      places ? h("p", { class: "note" }, places) : null,
      h("h1", {}, found.library_title ?? found.metadata.title ?? "（无标题）"),
      found.matched_by === "similarity"
        ? h("p", { class: "note" }, "按书目相似度匹配到文献库中的文献")
        : null,
      h("label", { for: "folder" }, "文件夹"),
      folder.element,
      pdfChoice,
      afterwards.element,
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
    folder.element,
    pdfPage
      ? null
      : (pdfChoice ??
          h("p", { class: "note" }, "页面上未找到 PDF，仅收藏书目。")),
    afterwards.element,
    h("div", { class: "actions" }, collect),
  );
}

/** Nothing was collected: what went wrong, and 重试. */
function notCollected(title: string | null, reason: string, retry: () => void) {
  show(
    badge("未收藏", "problem"),
    h("h1", {}, title ?? "未收藏"),
    h("p", {}, sentence(reason)),
    h("div", { class: "actions" }, button("重试", retry, "primary")),
  );
}

/**
 * “收藏”: the PDF's site is asked for here, inside the click (the browser
 * grants only on a user gesture, and only to a page), and the rest is
 * handed to the service worker, which finishes it when the popup closes.
 * Refused, the bibliography is saved without the PDF; a PDF page is not
 * saved at all.
 */
async function collectPage(request: Omit<CollectRequest, "pdfAllowed">) {
  const title = titleOf(request);
  const retry = () => void collectPage(request);
  const url = downloads(request) ? request.preview.pdf_url : null;
  const pdfAllowed = url
    ? await chrome.permissions.request({ origins: [originPattern(url)] })
    : true;
  if (url && !pdfAllowed && request.page.is_pdf)
    return notCollected(
      title,
      `PDF 未能下载：未获得访问 ${new URL(url).host} 的权限`,
      retry,
    );
  tabUrl ??= request.page.url;
  follow(request.tabId, retry);
  progress(title, url && pdfAllowed ? "download" : "save");
  const accepted = await chrome.runtime
    .sendMessage({ type: "collect", request: { ...request, pdfAllowed } })
    .catch(() => null);
  // false: this tab's capture was already running, and is followed.
  if (accepted !== true && accepted !== false && following) {
    following = null;
    notCollected(title, "收藏失败，请重试", retry);
  }
}

/**
 * The capture the popup is showing, and what 重试 does on its result: the
 * same collect when this popup began it, else reading the page anew.
 */
let following: { tabId: number; retry: () => void } | null = null;
let listening = false;
/** The page in the tab the popup was opened on: captures of others are not its own. */
let tabUrl: string | undefined;
/**
 * The tab is still collecting a page it showed before: its progress and
 * result are not shown here, and “收藏” waits until it ends.
 */
let earlier = false;
let earlierDone: (() => void) | null = null;
function follow(tabId: number, retry: () => void) {
  following = { tabId, retry };
  if (listening) return;
  listening = true;
  onCapture(tabId, settle);
}

/**
 * Opened on a tab with a capture of this page: still running, its step,
 * with no “收藏” to press; finished, its result once. One of the page the
 * tab showed before: still running, this page's own preview, “收藏”
 * waiting; finished, dropped as another page's. The
 * worker is woken first: one the browser stopped midway marks its capture
 * interrupted before it answers. A refused key is said where the popup
 * asks to connect again.
 */
async function resume(tabId: number) {
  await chrome.runtime.sendMessage({ type: "ready" }).catch(() => undefined);
  follow(tabId, () => void start());
  const capture = await readCapture(tabId);
  if (capture?.state === "running" && !samePage(capture.url, tabUrl)) {
    earlier = true;
    return false;
  }
  if (
    capture?.state === "done" &&
    (capture.outcome.kind === "refused" || !samePage(capture.url, tabUrl))
  ) {
    following = null;
    await dropCapture(tabId);
    return false;
  }
  if (!capture) following = null;
  else settle(capture);
  return capture !== null;
}
const samePage = (a: string, b: string | undefined) => {
  const page = (url: string) => {
    try {
      const parsed = new URL(url);
      parsed.hash = "";
      return parsed.href;
    } catch {
      return url;
    }
  };
  return b !== undefined && page(a) === page(b);
};

/** A change of the followed capture: its step, or its result, shown once. */
function settle(capture: Capture) {
  const current = following;
  if (!current) return;
  // Another page's capture in this tab: its result is left for that page.
  if (!samePage(capture.url, tabUrl)) {
    if (capture.state === "done" && earlier) {
      earlier = false;
      earlierDone?.();
    }
    return;
  }
  if (capture.state === "running") return progress(capture.title, capture.step);
  following = null;
  void dropCapture(current.tabId);
  if (capture.outcome.kind === "refused")
    return void takeKeyRefused().then(() => connect(TAKEN_BACK));
  outcome(capture.outcome, current.retry);
}

const STEPS = {
  download: "正在下载 PDF…",
  save: "正在收藏…",
  upload: "正在上传 PDF…",
} as const;
function progress(title: string | null, step: keyof typeof STEPS) {
  show(
    h("h1", {}, title ?? "收藏"),
    h("p", { role: "status" }, STEPS[step]),
    h("p", { class: "note" }, "可以关掉弹窗，收藏会在后台完成。"),
  );
}

function outcome(result: Outcome, retry: () => void) {
  switch (result.kind) {
    case "collected":
      return show(
        badge(result.known ? "已在库" : "已收藏", "done"),
        h("h1", {}, result.title ?? "已收藏"),
        h("p", {}, result.summary),
        ...result.notes.map((note) => h("p", { class: "note" }, note)),
      );
    case "not-collected":
      return notCollected(result.title, result.reason, retry);
    case "interrupted":
      return show(
        badge("收藏中断", "problem"),
        h("h1", {}, result.title ?? "收藏中断"),
        h(
          "p",
          {},
          "收藏中断。已保存的照常在库里；PDF 没交上的，再收藏一次即可补上。",
        ),
        h("div", { class: "actions" }, button("重试", start, "primary")),
      );
    case "refused":
      return void connect(TAKEN_BACK);
    default: {
      const unhandled: never = result;
      return unhandled;
    }
  }
}

void start();
