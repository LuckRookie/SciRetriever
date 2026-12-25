interface LetterCheck {
  /** Text whose letters lose the part below the line, and the box that cuts it. */
  cut: string[];
  /** Which of the kinds below had visible text to measure. */
  kinds: string[];
}

/** The parts of the site whose text must have been measured somewhere. */
export const letterKinds = {
  folder: ".folder-name",
  button: ".ui-button-label",
  badge: ".ui-badge",
  row: ".paper-row .paper-title",
  setting: ".ui-row-name",
  menu: ".ui-menu-item",
} as const;

/**
 * Runs in the page: for every visible line of text, how far “gypqj” hangs
 * below its baseline in the font it is set in, against the bottom of every box
 * around it that cuts what overflows downwards. A box that scrolls can show
 * what lies below, so its bottom is the end of what it scrolls.
 */
export async function collectCutLetters(
  kinds: Record<string, string>,
): Promise<LetterCheck> {
  const slack = 0.5;
  const pen = document.createElement("canvas").getContext("2d")!;
  const fonts = new Map<string, Promise<TextMetrics>>();
  const metrics = (font: string) => {
    const known = fonts.get(font);
    if (known) return known;
    const read = document.fonts.load(font, "gypqj").then(() => {
      pen.font = font;
      return pen.measureText("gypqj");
    });
    fonts.set(font, read);
    return read;
  };
  const name = (el: Element) =>
    `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join("")}`;
  /** How far down a line's letters may reach inside this box; null: any distance. */
  const floor = (box: Element, style: CSSStyleDeclaration) => {
    const rect = box.getBoundingClientRect();
    // A mask leaves nothing outside the box it is painted on.
    if (style.maskImage !== "none")
      return { bottom: rect.bottom, scrolls: false };
    const paints = /paint|strict|content/u.test(style.contain);
    if (
      style.display === "inline" ||
      (style.overflowY === "visible" && !paints)
    )
      return null;
    const bottom = rect.bottom - parseFloat(style.borderBottomWidth);
    if (!/auto|scroll/u.test(style.overflowY))
      return { bottom, scrolls: false };
    const below = box.scrollHeight - box.clientHeight - box.scrollTop;
    return {
      bottom: bottom + below,
      scrolls: box.scrollHeight > box.clientHeight,
    };
  };
  /** The nearest box that cuts a line from `top` to `bottom` part way, if any. */
  const cutter = (el: Element, top: number, bottom: number) => {
    let position = "static";
    for (let box: Element | null = el; box; box = box.parentElement) {
      const style = getComputedStyle(box);
      const holds = style.transform !== "none" || style.contain !== "none";
      // An absolute or fixed box is cut only from its containing block outwards.
      const passed =
        !holds &&
        (position === "fixed" ||
          (position === "absolute" && style.position === "static"));
      if (passed) continue;
      position = style.position;
      const limit = floor(box, style);
      if (!limit) continue;
      if (top < limit.bottom - slack && bottom > limit.bottom + slack)
        return { box, over: bottom - limit.bottom };
      if (limit.scrolls) return null;
    }
    return null;
  };
  const cut = new Set<string>();
  const seen = new Set<string>();
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const el = node.parentElement!;
    if (
      !node.textContent!.trim() ||
      // Formulas and drawings place their own glyphs; hidden labels are for
      // screen readers.
      el.closest(".katex, svg, script, style") ||
      !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      continue;
    const style = getComputedStyle(el);
    // Transparent text only holds the place of a mark.
    if (style.writingMode !== "horizontal-tb" || / 0\)$/u.test(style.color))
      continue;
    // `style.font` is empty beside any setting the shorthand cannot say.
    const m = await metrics(
      `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
    );
    const line = document.createRange();
    line.selectNodeContents(node);
    for (const rect of line.getClientRects()) {
      if (rect.width <= 1 || !rect.height) continue;
      // A line's rectangle is the font's own height, whatever the line height.
      const scale =
        rect.height / (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent);
      const baseline = rect.top + m.fontBoundingBoxAscent * scale;
      const found = cutter(
        el,
        baseline - m.actualBoundingBoxAscent * scale,
        baseline + m.actualBoundingBoxDescent * scale,
      );
      for (const [kind, selector] of Object.entries(kinds))
        if (el.closest(selector)) seen.add(kind);
      if (found && found.box.getBoundingClientRect().width > 1)
        cut.add(
          `${name(el)} “${node.textContent!.trim().slice(0, 24)}” ${found.over.toFixed(1)}px cut by ${name(found.box)}`,
        );
    }
  }
  return { cut: [...cut], kinds: [...seen] };
}
