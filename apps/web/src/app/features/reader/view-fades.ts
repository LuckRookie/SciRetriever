import { duration, easing } from "./motion-tokens.js";

/**
 * Spec 6.1: switching views, the old one fades out (--dur-1, --ease-in)
 * over the new one fading in (--dur-2, --ease-out). The old layer stays
 * where it was on screen while the shared scroll area `host` moves for the
 * new one; only opacity animates, so reduced motion keeps it.
 */
export function createViewFades(host: HTMLElement) {
  const fades = new Map<HTMLElement, () => void>();
  return {
    out(layer: HTMLElement) {
      const before = host.scrollTop;
      layer.dataset.leaving = "true";
      const follow = () => {
        layer.style.transform = `translateY(${host.scrollTop - before}px)`;
      };
      host.addEventListener("scroll", follow, { passive: true });
      const animation = layer.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: duration("--dur-1", 120),
        easing: easing("--ease-in", "ease-in"),
        fill: "forwards",
      });
      const done = () => {
        if (!fades.has(layer)) return;
        fades.delete(layer);
        host.removeEventListener("scroll", follow);
        animation.cancel();
        delete layer.dataset.leaving;
        layer.style.removeProperty("transform");
      };
      fades.set(layer, done);
      animation.onfinish = done;
    },
    in(layer: HTMLElement) {
      fades.get(layer)?.();
      layer.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: duration("--dur-2", 180),
        easing: easing("--ease-out", "ease-out"),
      });
    },
    /** Ends a layer's fading out at once; all of them without one. */
    end(layer?: HTMLElement) {
      if (layer) fades.get(layer)?.();
      else for (const done of [...fades.values()]) done();
    },
  };
}
