import type { WritingMember, WritingRole } from "@sciretriever/contracts";

/** The account behind an actor `account:<id>/web-session:<session>`. */
export const accountOf = (actor: string): string =>
  /^account:([^/]+)/u.exec(actor)?.[1] ?? actor;

export const mayWrite = (role: WritingRole): boolean =>
  role === "owner" || role === "editor";

/** Notes on the text; a reviewer writes them and leaves the text alone. */
export const mayNote = (role: WritingRole): boolean => role !== "viewer";

export const ROLES: Record<WritingRole, string> = {
  owner: "拥有者",
  editor: "可编辑",
  reviewer: "审阅",
  viewer: "只读",
};

/** What a person is known by in a circle: the first character of the name. */
export const initial = (name: string): string =>
  ([...name.trim()][0] ?? "?").toUpperCase();

/** How many colours there are: `--person-1` and on in `tokens.css`. */
export const PERSON_COLOURS = 8;
/**
 * Each person's colour in one manuscript, from 1 (page specs “人的颜色”): the
 * members by the order they joined, then one no member has, chosen by the
 * account, for whoever is only in its history.
 */
export function personColours(
  members: readonly Pick<WritingMember, "account_id">[],
): (account: string) => number {
  const own = new Map(
    members.map(({ account_id }, i) => [account_id, (i % PERSON_COLOURS) + 1]),
  );
  const free = Array.from({ length: PERSON_COLOURS }, (_, i) => i + 1).filter(
    (colour) => ![...own.values()].includes(colour),
  );
  const left = free.length ? free : [1, 2, 3, 4, 5, 6, 7, 8];
  return (account) => {
    const mine = own.get(account);
    if (mine) return mine;
    let sum = 0;
    for (const character of account)
      sum = (sum * 31 + character.codePointAt(0)!) % 65_521;
    return left[sum % left.length]!;
  };
}
