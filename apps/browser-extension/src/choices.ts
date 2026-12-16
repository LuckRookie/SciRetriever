import type { FollowUp } from "./capture.js";

/**
 * The choice “收藏” was last pressed with, in the extension's own storage
 * and kept for each library address apart (page specs “选文件夹” and
 * “收藏之后”): the folder, “” for none, and the two “收藏之后” boxes. The
 * next popup starts from it.
 */
const folderKey = (address: string) => `last-folder:${address}`;
const followUpKey = (address: string) => `follow-up:${address}`;

export async function lastFolder(address: string): Promise<string> {
  const key = folderKey(address);
  const { [key]: value } = await chrome.storage.local.get([key]);
  return typeof value === "string" ? value : "";
}
export async function keepLastFolder(
  address: string,
  id: string,
): Promise<void> {
  await chrome.storage.local.set({ [folderKey(address)]: id });
}
export async function keptFollowUp(address: string): Promise<FollowUp> {
  const key = followUpKey(address);
  const { [key]: value } = await chrome.storage.local.get([key]);
  const kept = (value && typeof value === "object" ? value : {}) as Partial<
    Record<keyof FollowUp, unknown>
  >;
  return {
    acquire_pdf: kept.acquire_pdf === true,
    archive: kept.archive === true,
  };
}

/**
 * “收藏之后”: two boxes under a quiet heading, “解析全文” with its cost
 * beside it. Each change is kept for the address until changed again.
 */
export function followUpBoxes(
  address: string,
  kept: FollowUp,
  onChange: () => void,
): { element: HTMLElement; readonly value: FollowUp } {
  const box = (id: string, checked: boolean) =>
    Object.assign(document.createElement("input"), {
      id,
      type: "checkbox",
      checked,
    });
  const acquire = box("acquire-pdf", kept.acquire_pdf);
  const archive = box("archive", kept.archive);
  const value = () => ({
    acquire_pdf: acquire.checked,
    archive: archive.checked,
  });
  const line = (input: HTMLInputElement, text: string, aside?: string) => {
    const label = document.createElement("label");
    label.className = "check";
    label.append(input, text);
    if (aside)
      label.append(
        Object.assign(document.createElement("span"), {
          className: "note",
          textContent: aside,
        }),
      );
    input.addEventListener("change", () => {
      void chrome.storage.local
        .set({ [followUpKey(address)]: value() })
        .catch(() => undefined);
      onChange();
    });
    return label;
  };
  const heading = Object.assign(document.createElement("p"), {
    id: "follow-up",
    className: "note",
    textContent: "收藏之后",
  });
  const element = document.createElement("div");
  element.className = "follow-up";
  element.setAttribute("role", "group");
  element.setAttribute("aria-labelledby", heading.id);
  element.append(
    heading,
    line(acquire, "获取 PDF"),
    line(archive, "解析全文", "调用模型，产生费用"),
  );
  return {
    element,
    get value() {
      return value();
    },
  };
}
