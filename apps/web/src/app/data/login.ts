/**
 * Asked before the login page takes this one's place. One that answers false
 * has something that would be lost with the page, so the page stays; it says
 * why itself, and this is asked again at the next refusal.
 */
export const beforeLogin = new Set<() => Promise<boolean>>();

let leaving: Promise<boolean> | null = null;
/** The login ended: to its page, and here again after it. False when the page stays. */
export function toLogin(): Promise<boolean> {
  return (leaving ??= Promise.all([...beforeLogin].map((ask) => ask())).then(
    (answers) => {
      const go = answers.every(Boolean);
      if (go)
        location.replace(
          `/auth?next=${encodeURIComponent(location.pathname + location.search)}`,
        );
      else leaving = null;
      return go;
    },
  ));
}
