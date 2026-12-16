import { expect, it } from "vitest";
import type { Route } from "playwright";
import type { WebPageData } from "../src/page.js";
import {
  extension,
  library,
  lookup,
  memory,
  ORIGIN,
  page,
  PDF,
  refuse,
  chooseFolder,
} from "./extension-harness.js";

/**
 * Collecting in the service worker (page specs “收藏中”): the popup asks
 * for the PDF's site and hands the rest over; it may close at once. The
 * popup and the worker are two pages over one stand-in extension API.
 */
const BADGE = {
  running: { text: "…", color: "#605e58" },
  done: { text: "✓", color: "#2f5a40" },
  problem: { text: "!", color: "#9a3a32" },
};
/** The library has answered the save; the worker then has a moment to finish. */
async function settled(seen: { path: string }[]) {
  await expect
    .poll(() => seen.some((r) => r.path === "/api/v1/intake/pages/save"))
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 500));
}
/** A PDF held back until `release` is called, then served. */
function heldPdf() {
  let release = () => undefined as void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let asked = false;
  return {
    release,
    asked: () => asked,
    pdf: async (route: Route) => {
      asked = true;
      await released;
      await route.fulfill({
        status: 200,
        contentType: "application/pdf",
        body: Buffer.from("%PDF-1.7\nsynthetic\n"),
      });
    },
  };
}

it("finishes in the background when the popup is closed at once, with the badge on that tab, and shows the result once (page specs “收藏中”)", async () => {
  let pdfCookie: string | null = null;
  const held = heldPdf();
  const profile = await extension({
    library: library(lookup()),
    pdf: async (route) => {
      pdfCookie = route.request().headers().cookie ?? null;
      await held.pdf(route);
    },
  });
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    await chooseFolder(first, "电解质");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    await first.getByText("正在下载 PDF…").waitFor();
    await first.getByText("可以关掉弹窗，收藏会在后台完成。").waitFor();
    await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.running);
    await first.close();
    await expect.poll(held.asked).toBe(true);
    held.release();
    await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.done);
    // Collected: the folder is the most recent one (page specs “选文件夹”).
    expect(profile.state.local["recent-folders"]).toEqual([
      "00000000-0000-4000-8000-0000000000f1",
    ]);
    // Downloaded with the publisher's cookie, saved, then the bytes sent.
    expect(pdfCookie).toBe("session=publisher");
    expect(profile.seen.map((r) => r.path).slice(-2)).toEqual([
      "/api/v1/intake/pages/save",
      "/api/v1/intake/batches/00000000-0000-4000-8000-0000000000b1/files/00000000-0000-4000-8000-0000000000c1/bytes",
    ]);
    expect(profile.seen.every((r) => r.cookie === null)).toBe(true);
    // Opened again on this page: the result, then it and the badge are gone.
    const second = await profile.open("popup");
    await second
      .getByText("已收藏到当天的「网页收藏」，并放入文件夹「电解质」。")
      .waitFor();
    await second.getByText("PDF 已上传。").waitFor();
    await second.getByText("已收藏", { exact: true }).waitFor();
    await expect.poll(() => profile.state.badges[1]?.text).toBe("");
    expect(profile.state.session).toEqual({});
    await second.close();
    const third = await profile.open("popup");
    await third.getByRole("button", { name: "收藏", exact: true }).waitFor();
    expect(await third.getByText("PDF 已上传。").count()).toBe(0);
  } finally {
    await profile.context.close();
  }
}, 60000);

it("shows the step of a capture still running on this tab, with nothing to press, and its result when it ends while open", async () => {
  const held = heldPdf();
  const profile = await extension({
    library: library(lookup()),
    pdf: held.pdf,
  });
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    await expect.poll(held.asked).toBe(true);
    await first.close();
    const again = await profile.open("popup");
    await again.getByText("正在下载 PDF…").waitFor();
    await again.getByText("可以关掉弹窗，收藏会在后台完成。").waitFor();
    expect(await again.getByRole("button").count()).toBe(1); // 设置 only
    held.release();
    await again.getByText("PDF 已上传。").waitFor();
    await expect.poll(() => profile.state.badges[1]?.text).toBe("");
    expect(profile.state.session).toEqual({});
  } finally {
    await profile.context.close();
  }
}, 60000);

it("shows a finished result on its own page only, an anchor aside; for another page it is dropped with its badge", async () => {
  const earlier = {
    state: "done",
    url: page.url,
    outcome: {
      kind: "collected",
      known: false,
      title: "Earlier",
      summary: "已收藏到当天的「网页收藏」。",
      notes: ["PDF 已上传。"],
      complete: true,
    },
  };
  const profile = await extension({
    library: library(lookup()),
    session: { "capture:1": earlier },
    current: { ...page, url: `${page.url}#figures` },
  });
  try {
    profile.state.badges[1] = BADGE.done;
    await profile.open("background");
    const same = await profile.open("popup");
    await same.getByRole("heading", { name: "Earlier" }).waitFor();
    await same.getByText("PDF 已上传。").waitFor();
    await same.close();
    profile.state.session["capture:1"] = earlier;
    profile.state.badges[1] = BADGE.done;
    profile.state.current = { ...page, url: "https://journal.test/other" };
    const other = await profile.open("popup");
    await other.getByRole("button", { name: "收藏", exact: true }).waitFor();
    expect(await other.getByText("Earlier").count()).toBe(0);
    expect(profile.state.session).toEqual({});
    expect(profile.state.badges[1]?.text).toBe("");
  } finally {
    await profile.context.close();
  }
}, 60000);

it("marks a capture a stopped worker left running as interrupted, and says so once (page specs “收藏中”)", async () => {
  const profile = await extension({
    library: library(lookup()),
    session: {
      "capture:1": {
        state: "running",
        url: page.url,
        title: "Argyrodite electrolyte one",
        step: "upload",
        worker: "an-earlier-worker",
      },
    },
  });
  try {
    await profile.open("background");
    await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.problem);
    const tab = await profile.open("popup");
    await tab.getByText("收藏中断", { exact: true }).waitFor();
    await tab
      .getByText(
        "收藏中断。已保存的照常在库里；PDF 没交上的，再收藏一次即可补上。",
      )
      .waitFor();
    // 重试 reads the page anew.
    await tab.getByRole("button", { name: "重试", exact: true }).click();
    await tab.getByRole("button", { name: "收藏", exact: true }).waitFor();
    expect(profile.state.session).toEqual({});
  } finally {
    await profile.context.close();
  }
}, 60000);

it("forgets a key refused in the background; the next popup asks to connect and says why", async () => {
  const profile = await extension({
    library: (path) =>
      path === "/api/v1/intake/pages/save"
        ? refuse(401)
        : library(lookup())(path),
  });
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    await first.close();
    await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.problem);
    // The key is gone; the choice “收藏” was pressed with stays.
    expect(memory(first)).toEqual({
      address: ORIGIN,
      [`last-folder:${ORIGIN}`]: "",
    });
    const next = await profile.open("popup");
    await next.getByRole("heading", { name: "连接文献库" }).waitFor();
    await next.getByText("连接已被收回，请重新连接", { exact: true }).waitFor();
    expect(profile.state.session).toEqual({});
  } finally {
    await profile.context.close();
  }
}, 60000);

it("asks for the PDF's site in the click: refused, the bibliography is saved and says the PDF is not in; a PDF page is not saved", async () => {
  const profile = await extension({
    permission: false,
    library: library(lookup(), { file: null }),
  });
  try {
    await profile.open("background");
    const tab = await profile.open("popup");
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.getByText("已收藏到当天的「网页收藏」。").waitFor();
    await tab
      .getByText("PDF 未收藏：未获得访问 localhost:4199 的权限。")
      .waitFor();
    expect(profile.state.asked).toEqual([[`${ORIGIN}/*`]]);
    const save = profile.seen.find(
      (r) => r.path === "/api/v1/intake/pages/save",
    )!;
    expect((save.body as { request: { file: unknown } }).request.file).toBe(
      null,
    );
    // Shown while open, so the badge is already cleared.
    expect(profile.state.badges[1]?.text).toBe("");
  } finally {
    await profile.context.close();
  }
  const pdfPage: WebPageData = {
    url: PDF,
    title: "abc.pdf",
    meta: [],
    json_ld: [],
    is_pdf: true,
  };
  const pdf = await extension({
    permission: false,
    current: pdfPage,
    library: library(lookup()),
  });
  try {
    await pdf.open("background");
    const tab = await pdf.open("popup");
    await tab.getByRole("button", { name: "收藏此 PDF", exact: true }).click();
    await tab.getByText("未收藏", { exact: true }).waitFor();
    await tab
      .getByText("PDF 未能下载：未获得访问 localhost:4199 的权限。")
      .waitFor();
    expect(pdf.seen.some((r) => r.path === "/api/v1/intake/pages/save")).toBe(
      false,
    );
    expect(pdf.state.badges).toEqual({});
  } finally {
    await pdf.context.close();
  }
}, 60000);

it("keeps the badge “!” when the PDF did not get in, and drops the capture of a tab that closed", async () => {
  const held = heldPdf();
  const profile = await extension({
    library: library(lookup(), { file: null }),
    pdf: async (route) => {
      await held.pdf(route).catch(() => undefined);
    },
  });
  try {
    await profile.open("background");
    const tab = await profile.open("popup");
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.close();
    await expect.poll(held.asked).toBe(true);
    // The tab closes before the end: nothing is kept for it.
    profile.state.closed.add(1);
    await profile.state.fire("removed", 1);
    held.release();
    await expect
      .poll(() => profile.seen.some((r) => r.path.endsWith("/pages/save")))
      .toBe(true);
    await expect.poll(() => profile.state.session).toEqual({});
  } finally {
    await profile.context.close();
  }
  const failing = await extension({
    library: library(lookup(), { file: null }),
    pdf: (route) => route.fulfill({ status: 403, body: "Forbidden" }),
  });
  try {
    await failing.open("background");
    const tab = await failing.open("popup");
    await tab.getByRole("button", { name: "收藏", exact: true }).click();
    await tab.close();
    await expect.poll(() => failing.state.badges[1]).toEqual(BADGE.problem);
    const again = await failing.open("popup");
    await again.getByText("PDF 未收藏：网站返回 403。").waitFor();
  } finally {
    await failing.context.close();
  }
}, 60000);

it("keeps a connection made while an earlier capture ran: the old key refused, the capture writes nothing (M01, R01)", async () => {
  const held = heldPdf();
  const profile = await extension({
    library: (path) =>
      path === "/api/v1/intake/pages/save"
        ? refuse(401)
        : library(lookup())(path),
    pdf: held.pdf,
  });
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    await expect.poll(held.asked).toBe(true);
    await first.close();
    // From tab B: 设置 → 重新连接, and the library hands over a new key.
    profile.state.tabId = 2;
    const other = await profile.open("popup");
    await other.getByRole("button", { name: "设置", exact: true }).click();
    await other.getByRole("button", { name: "重新连接", exact: true }).click();
    await expect.poll(() => profile.state.tabs.created).toHaveLength(1);
    expect(profile.state.session).toEqual({});
    expect(profile.state.badges[1]?.text).toBe("");
    profile.state.local.key = "web-key-2";
    held.release();
    await settled(profile.seen);
    expect(profile.state.local.key).toBe("web-key-2");
    expect(profile.state.session).toEqual({});
    expect(profile.state.badges[1]?.text).toBe("");
    profile.state.tabId = 1;
    const back = await profile.open("popup");
    await back.getByRole("button", { name: "收藏", exact: true }).waitFor();
    expect(await back.getByText(/未收藏|已收藏/u).count()).toBe(0);
    expect(await back.locator("footer").textContent()).toContain("已连接");
  } finally {
    await profile.context.close();
  }
}, 60000);

it("forgets every tab's result on disconnecting, so none shows afterwards (M01)", async () => {
  const profile = await extension({ library: library(lookup()) });
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    await first.close();
    await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.done);
    profile.state.tabId = 2;
    const other = await profile.open("popup");
    await other.getByRole("button", { name: "设置", exact: true }).click();
    await other.getByRole("button", { name: "断开连接", exact: true }).click();
    await other.getByText("已断开。", { exact: true }).waitFor();
    expect(profile.state.session).toEqual({});
    expect(profile.state.badges[1]?.text).toBe("");
    profile.state.tabId = 1;
    const back = await profile.open("popup");
    await back.getByRole("heading", { name: "连接文献库" }).waitFor();
    expect(await back.getByText(/已收藏/u).count()).toBe(0);
  } finally {
    await profile.context.close();
  }
}, 60000);

it("does not say where a PDF page went without its final receipt: refused, or still without a paper (M05)", async () => {
  const pdfPage: WebPageData = {
    url: PDF,
    title: "abc.pdf",
    meta: [],
    json_ld: [],
    is_pdf: true,
  };
  const unavailable = {
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ protocol_version: 1, code: "unavailable" }),
  };
  for (const second of [unavailable, null]) {
    let saves = 0;
    const profile = await extension({
      current: pdfPage,
      library: (path) => {
        if (path !== "/api/v1/intake/pages/save")
          return library(lookup())(path);
        if (saves++ === 1 && second) return second;
        return library(lookup(), {
          literature_id: null,
          disposition: null,
        })(path);
      },
    });
    try {
      await profile.open("background");
      const first = await profile.open("popup");
      await chooseFolder(first, "电解质");
      await first
        .getByRole("button", { name: "收藏此 PDF", exact: true })
        .click();
      await first.close();
      await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.problem);
      expect(saves).toBe(2);
      const again = await profile.open("popup");
      await again.getByText("已收藏", { exact: true }).waitFor();
      await again
        .getByText(
          "PDF 已收进文献库，暂时没能确认是哪一篇和是否放入文件夹，可在文献库查看。",
        )
        .waitFor();
      expect(await again.getByText(/放入文件夹「/u).count()).toBe(0);
    } finally {
      await profile.context.close();
    }
  }
}, 60000);

it("leaves a capture of the page the tab showed before to that page: this page's preview, “收藏” waiting until it ends (C01)", async () => {
  const held = heldPdf();
  const profile = await extension({
    library: library(lookup()),
    pdf: held.pdf,
  });
  try {
    await profile.open("background");
    const first = await profile.open("popup");
    await first.getByRole("button", { name: "收藏", exact: true }).click();
    await expect.poll(held.asked).toBe(true);
    await first.close();
    profile.state.current = { ...page, url: "https://journal.test/article/b" };
    const next = await profile.open("popup");
    const collect = next.getByRole("button", { name: "收藏", exact: true });
    await collect.waitFor();
    expect(await collect.isDisabled()).toBe(true);
    expect(await collect.getAttribute("title")).toBe(
      "这个标签页正在收藏上一页",
    );
    expect(await next.getByText("正在下载 PDF…").count()).toBe(0);
    held.release();
    await expect.poll(() => collect.isDisabled()).toBe(false);
    // The result is the earlier page's: not shown here, and kept.
    expect(await next.getByText("PDF 已上传。").count()).toBe(0);
    expect(profile.state.badges[1]).toEqual(BADGE.done);
    expect(profile.state.session["capture:1"]).toMatchObject({
      state: "done",
      url: page.url,
    });
  } finally {
    await profile.context.close();
  }
}, 60000);

it("drops a capture that succeeds after disconnecting or connecting anew: no result, no badge, no recent folder (R01)", async () => {
  for (const action of ["断开连接", "重新连接"] as const) {
    const held = heldPdf();
    const profile = await extension({
      library: library(lookup()),
      pdf: held.pdf,
    });
    try {
      await profile.open("background");
      const first = await profile.open("popup");
      await chooseFolder(first, "电解质");
      await first.getByRole("button", { name: "收藏", exact: true }).click();
      await expect.poll(held.asked).toBe(true);
      await first.close();
      profile.state.tabId = 2;
      const other = await profile.open("popup");
      await other.getByRole("button", { name: "设置", exact: true }).click();
      await other.getByRole("button", { name: action, exact: true }).click();
      await expect.poll(() => profile.state.local.key).toBeUndefined();
      if (action === "重新连接") profile.state.local.key = "web-key-2";
      held.release();
      await settled(profile.seen);
      expect(profile.state.session).toEqual({});
      expect(profile.state.badges[1]?.text).toBe("");
      expect(profile.state.local["recent-folders"]).toBeUndefined();
      profile.state.tabId = 1;
      const back = await profile.open("popup");
      await back
        .getByRole("heading", {
          name:
            action === "断开连接" ? "连接文献库" : "Argyrodite electrolyte one",
        })
        .waitFor();
      // No result; the folder “收藏” was pressed with is still the default.
      expect(await back.getByText(/已收藏|放入文件夹「/u).count()).toBe(0);
    } finally {
      await profile.context.close();
    }
  }
}, 60000);

it("takes a key refused only on the second save, after the PDF went in, as any refused key: forgotten and said; a connection made meanwhile kept (page specs “收藏之后”)", async () => {
  for (const meanwhile of [false, true]) {
    let saved = 0;
    let local: Record<string, unknown> | null = null;
    const profile = await extension({
      stored: {
        address: ORIGIN,
        key: "web-key-1",
        [`follow-up:${ORIGIN}`]: { acquire_pdf: true, archive: false },
      },
      library: (path) => {
        if (path !== "/api/v1/intake/pages/save")
          return library(lookup())(path);
        if (saved++ === 0)
          return library(lookup(), {
            follow_up: { acquire_pdf: "pending", archive: null },
          })(path);
        // Connected anew while the PDF went up: the old key is refused.
        if (meanwhile && local) local.key = "web-key-2";
        return refuse(401);
      },
    });
    local = profile.state.local;
    try {
      await profile.open("background");
      const first = await profile.open("popup");
      await first.getByRole("button", { name: "收藏", exact: true }).click();
      await first.close();
      const saves = () =>
        profile.seen.filter((r) => r.path === "/api/v1/intake/pages/save");
      await expect.poll(() => saves().length).toBe(2);
      expect(profile.seen.some((r) => r.path.endsWith("/bytes"))).toBe(true);
      expect(saves()[1]!.body).toEqual(saves()[0]!.body);
      if (!meanwhile) {
        await expect.poll(() => profile.state.badges[1]).toEqual(BADGE.problem);
        expect(profile.state.local.key).toBeUndefined();
        const next = await profile.open("popup");
        await next.getByRole("heading", { name: "连接文献库" }).waitFor();
        await next
          .getByText("连接已被收回，请重新连接", { exact: true })
          .waitFor();
      } else {
        await settled(profile.seen);
        expect(profile.state.local.key).toBe("web-key-2");
        expect(profile.state.session).toEqual({});
        expect(profile.state.badges[1]?.text ?? "").toBe("");
        const next = await profile.open("popup");
        await next.getByRole("button", { name: "收藏", exact: true }).waitFor();
        expect(await next.getByText(/连接已被收回|已收藏/u).count()).toBe(0);
        expect(await next.locator("footer").textContent()).toContain("已连接");
      }
    } finally {
      await profile.context.close();
    }
  }
}, 60000);
