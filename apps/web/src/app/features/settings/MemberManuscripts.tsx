import type { WritingOwnedManuscript } from "@sciretriever/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Button,
  ConfirmDialog,
  Dialog,
  ErrorNotice,
  FormLine,
  Menu,
} from "../../components/index.js";
import type { ManagedAccount } from "../../data/accounts.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";
import {
  handOver,
  ownedQuery,
  peopleQuery,
  writingKeys,
} from "../../data/writing.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import { accountOf } from "../writing/persons.js";

/**
 * 稿件 in a disabled member's editor and “转交 … 的稿件” (page specs “设置 →
 * 成员”; technical 11, 3.3): an administrator sees what the account owns by
 * title and hands it over, one at a time. The service answers for disabled
 * accounts only, so nothing is asked about the others.
 */
const applies = (account: ManagedAccount, writing: boolean) =>
  writing && account.status === "disabled";

/** What a disabled account still owns; no data where the question does not arise. */
export const useOwned = (account: ManagedAccount) =>
  useQuery({
    ...ownedQuery(account.id),
    enabled: applies(account, useApi().writing),
  });

/** Why it was refused, where what the writing pages say would mislead. */
const REFUSED: Readonly<Record<string, string>> = {
  "account-not-found": "这个账号已删除，不能再转交他的稿件。",
  "account-not-disabled": "这个账号已重新启用，不能转交他的稿件。",
  "writing-person-not-found": "对方的账号已停用或已删除，没有转交。",
  "writing-not-found": "这份稿件已经不归他，没有转交。",
};
const reason = (error: unknown) =>
  (error instanceof ApiError && REFUSED[error.code]) || errorMessage(error);

export function ManuscriptsLine({ account }: { account: ManagedAccount }) {
  const { writing } = useApi();
  const owned = useOwned(account);
  const [open, setOpen] = useState(false);
  if (!applies(account, writing)) return null;
  return (
    <FormLine label="稿件">
      {owned.isError ? (
        <span className="settings-member-problem">{reason(owned.error)}</span>
      ) : owned.isPending ? (
        <span className="settings-quiet">正在读取…</span>
      ) : owned.data.length ? (
        <>
          <span>拥有 {owned.data.length} 份</span>
          <Button variant="text" size="compact" onPress={() => setOpen(true)}>
            转交…
          </Button>
        </>
      ) : (
        <span className="settings-quiet">没有他拥有的稿件</span>
      )}
      {open ? (
        <HandOverDialog
          account={account}
          manuscripts={owned.data ?? []}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </FormLine>
  );
}

interface Choice {
  readonly manuscript: WritingOwnedManuscript;
  readonly to: { readonly id: string; readonly name: string };
}

function HandOverDialog({
  account,
  manuscripts,
  onClose,
}: {
  account: ManagedAccount;
  manuscripts: readonly WritingOwnedManuscript[];
  onClose: () => void;
}) {
  const queries = useQueryClient(),
    me = accountOf(useApi().actor);
  const people = useQuery({ ...peopleQuery, refetchOnMount: "always" });
  const [asking, setAsking] = useState<Choice | null>(null);
  const hand = useMutation({
    mutationFn: ({ manuscript, to }: Choice) =>
      handOver(account.id, manuscript.manuscript_id, to.id),
    onSuccess: (left, { manuscript }) => {
      queries.setQueryData(ownedQuery(account.id).queryKey, left);
      void queries.invalidateQueries({ queryKey: writingKeys.list });
      void queries.invalidateQueries({
        queryKey: writingKeys.manuscript(manuscript.manuscript_id),
      });
      setAsking(null);
    },
    // Refused, the list may be an old one.
    onError: () =>
      queries.invalidateQueries({ queryKey: writingKeys.owned(account.id) }),
  });
  /** Those in the manuscript first, then the rest of the group. */
  const choices = (manuscript: WritingOwnedManuscript) => {
    const joined = new Set(manuscript.members.map((one) => one.account_id));
    const all = people.data ?? [],
      inside = all.filter((one) => joined.has(one.account_id)),
      outside = all.filter((one) => !joined.has(one.account_id));
    return [...inside, ...outside].map((one, index) => ({
      id: one.account_id,
      label:
        one.account_id === me ? `${one.display_name}（你）` : one.display_name,
      divider: index > 0 && index === inside.length,
      onAction: () => {
        hand.reset();
        setAsking({
          manuscript,
          to: { id: one.account_id, name: one.display_name },
        });
      },
    }));
  };
  return (
    <Dialog
      title={`转交 ${account.displayName || account.username} 的稿件`}
      isOpen
      onOpenChange={onClose}
      className="settings-handover"
      footer={
        <Button variant="primary" onPress={onClose}>
          完成
        </Button>
      }
    >
      {people.isError ? (
        <ErrorNotice
          message={errorMessage(people.error)}
          onRetry={() => void people.refetch()}
        />
      ) : null}
      {manuscripts.length ? (
        <ul aria-label="稿件">
          {manuscripts.map((item) => {
            const others = item.members
              .filter((one) => one.account_id !== account.id)
              .map((one) => one.display_name);
            return (
              <li key={item.manuscript_id}>
                <div>
                  <span>{item.title}</span>
                  <small>
                    {others.join("、") || "只有他自己"} ·{" "}
                    <span title={localTime(item.updated_at)}>
                      {shortTime(item.updated_at)} 修改
                    </span>
                  </small>
                </div>
                {people.data ? (
                  <Menu
                    label="转交给…"
                    variant="text"
                    indicator
                    items={choices(item)}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p role="status">都已转交</p>
      )}
      <ConfirmDialog
        title={`把「${asking?.manuscript.title ?? ""}」转交给 ${asking?.to.name ?? ""}？`}
        description="此后由他管理这份稿件，可以修改、分享和删除。"
        isOpen={!!asking}
        onOpenChange={() => setAsking(null)}
        confirmLabel="转交"
        isPending={hand.isPending}
        {...(hand.isError ? { errorMessage: reason(hand.error) } : {})}
        onConfirm={() => {
          if (asking) hand.mutate(asking);
        }}
      />
    </Dialog>
  );
}
