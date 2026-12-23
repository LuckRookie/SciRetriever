import type { MarkRect } from "@sciretriever/contracts";
import type { PageBox } from "./contract.js";

/** The box around a mark's rectangles as a region (0–1000) of its page, whose own size this is. */
export function regionOf(
  rects: readonly MarkRect[],
  { width, height }: { width: number; height: number },
): PageBox {
  const share = (value: number, of: number) =>
    Math.min(1000, Math.max(0, (value / of) * 1000));
  return [
    share(Math.min(...rects.map((r) => r[0])), width),
    share(Math.min(...rects.map((r) => r[1])), height),
    share(Math.max(...rects.map((r) => r[0] + r[2])), width),
    share(Math.max(...rects.map((r) => r[1] + r[3])), height),
  ];
}
/**
 * Answers whether the reader has left `el` where it is now: pages taking
 * their own size keep it there (spec 4.2), only a scroll moves it.
 */
export function resting(body: HTMLElement, el: HTMLElement): () => boolean {
  const top = el.getBoundingClientRect().top,
    left = body.scrollLeft;
  return () =>
    Math.abs(el.getBoundingClientRect().top - top) < 2 &&
    Math.abs(body.scrollLeft - left) < 2;
}
/**
 * Spec 3.5: from the full text, a 2 px line left of the paragraph's region
 * on its page; it fades after 3 s or at the reader's next scroll.
 */
export function createLocator(body: HTMLElement) {
  let off = () => {};
  const show = (host: HTMLElement, region: PageBox) => {
    off();
    const el = document.createElement("div");
    el.className = "reading-pdf-locator";
    el.setAttribute("aria-hidden", "true");
    el.style.top = `${region[1] / 10}%`;
    el.style.height = `${Math.max(0, region[3] - region[1]) / 10}%`;
    el.style.left = `calc(${region[0] / 10}% - 8px)`;
    host.append(el);
    let rests = () => true;
    const onScroll = () => {
      if (!rests()) off();
    };
    const timer = setTimeout(() => off(), 3000);
    // The next scroll by the reader, not the one that brought the page here.
    const arm = requestAnimationFrame(() =>
      requestAnimationFrame(() => (rests = resting(body, host))),
    );
    body.addEventListener("scroll", onScroll, { passive: true });
    off = () => {
      off = () => {};
      clearTimeout(timer);
      cancelAnimationFrame(arm);
      body.removeEventListener("scroll", onScroll);
      el.dataset.fading = "true";
      // Gone once faded; at once where no transition runs.
      const remove = () => el.remove();
      el.addEventListener("transitionend", remove, { once: true });
      setTimeout(remove, 400);
    };
  };
  return { show, off: () => off() };
}
