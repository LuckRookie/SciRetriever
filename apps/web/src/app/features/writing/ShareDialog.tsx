import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  WritingManuscript,
  WritingMember,
  WritingRole,
} from "@sciretriever/contracts";
import {
  Button,
  ConfirmDialog,
  Dialog,
  ErrorNotice,
  Menu,
  SuggestField,
  Switch,
} from "../../components/index.js";
import {
  peopleQuery,
  removeMember,
  setMember,
  updateManuscript,
  writingKeys,
} from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { Avatar } from "./People.js";
import { ROLES, personColours } from "./persons.js";

/** 分享 (page specs “分享”), for the owner: each choice holds at once. */
export function ShareDialog({
  about,
  me,
  onClose,
}: {
  about: WritingManuscript;
  me: string;
  onClose: () => void;
}) {
  const queries = useQueryClient(),
    people = useQuery({ ...peopleQuery, refetchOnMount: "always" });
  const [name, setName] = useState(""),
    /** A new field for each person: the old one's list would open again over the members. */
    [added, setAdded] = useState(0),
    [failure, setFailure] = useState<string | null>(null),
    [handing, setHanding] = useState<WritingMember | null>(null),
    [busy, setBusy] = useState(false);
  const change = async (work: Promise<WritingManuscript>) => {
    setBusy(true);
    setFailure(null);
    try {
      queries.setQueryData(
        writingKeys.manuscript(about.manuscript_id),
        await work,
      );
      void queries.invalidateQueries({ queryKey: writingKeys.list });
      return true;
    } catch (error) {
      setFailure(errorMessage(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const give = (account: string, role: WritingRole) =>
    change(setMember(about.manuscript_id, account, role));
  const colourOf = personColours(about.members);
  const others = (people.data ?? []).filter((one) => one.account_id !== me),
    outside = others.filter(
      (one) =>
        !about.members.some(({ account_id }) => account_id === one.account_id),
    ),
    words = name.trim().toLowerCase();
  return (
    <Dialog
      title="分享这份稿件"
      isOpen
      onOpenChange={onClose}
      className="writing-share"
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
      ) : people.data && !others.length ? (
        <p>组里还没有别的账号，请管理员在“设置 → 账号”里添加。</p>
      ) : people.data && !outside.length ? (
        <p>组里的人都已经在这份稿件里。</p>
      ) : (
        <SuggestField
          key={added}
          label="加人"
          width="full"
          placeholder="输入组内成员的名字"
          text={name}
          onTextChange={setName}
          selected=""
          onSelect={(account) => {
            if (!account) return;
            setAdded((count) => count + 1);
            void give(account, "editor");
          }}
          suggestions={outside
            .filter((one) => one.display_name.toLowerCase().includes(words))
            .map((one) => ({ value: one.account_id, label: one.display_name }))}
        />
      )}
      {failure ? <ErrorNotice message={failure} /> : null}
      <ul aria-label="成员" aria-busy={busy}>
        {about.members.map((member) => {
          const { account_id: account, role } = member;
          const choice = (to: WritingRole) => ({
            id: to,
            label: ROLES[to],
            checked: role === to,
            onAction: () => {
              if (role !== to) void give(account, to);
            },
          });
          return (
            <li key={account}>
              <Avatar name={member.display_name} colour={colourOf(account)} />
              <span>{account === me ? "你" : member.display_name}</span>
              {role === "owner" ? (
                <small>{ROLES.owner}</small>
              ) : (
                <Menu
                  label={ROLES[role]}
                  variant="text"
                  indicator
                  items={[
                    choice("editor"),
                    choice("reviewer"),
                    choice("viewer"),
                    {
                      id: "owner",
                      label: "转交给他…",
                      divider: true,
                      onAction: () => setHanding(member),
                    },
                    {
                      id: "remove",
                      label: "移出",
                      onAction: () =>
                        void change(removeMember(about.manuscript_id, account)),
                    },
                  ]}
                />
              )}
            </li>
          );
        })}
      </ul>
      <p className="writing-share-note">
        他们能看到这份稿件和它的参考文献，看不到你的文献库。
      </p>
      <AgentsSwitch about={about} />
      <ConfirmDialog
        title={`转交给${handing?.display_name ?? ""}`}
        description={<p>转交后你变成可编辑，只有他能再转回来。</p>}
        isOpen={!!handing}
        onOpenChange={() => setHanding(null)}
        confirmLabel="转交"
        isPending={busy}
        {...(failure ? { errorMessage: failure } : {})}
        onConfirm={async () => {
          if (await give(handing!.account_id, "owner")) onClose();
        }}
      />
    </Dialog>
  );
}

/** Whether the members' Agents may read it and write notes. */
function AgentsSwitch({ about }: { about: WritingManuscript }) {
  const queries = useQueryClient();
  /** What was chosen, until the server has answered. */
  const [wanted, setWanted] = useState<boolean | null>(null),
    [failure, setFailure] = useState<string | null>(null);
  const choose = async (agents: boolean) => {
    if (wanted !== null) return;
    setWanted(agents);
    setFailure(null);
    try {
      queries.setQueryData(
        writingKeys.manuscript(about.manuscript_id),
        await updateManuscript(about.manuscript_id, { agents }),
      );
    } catch (error) {
      setFailure(errorMessage(error));
    }
    setWanted(null);
  };
  return (
    <div className="writing-share-agents">
      <span>让 Agent 参与</span>
      <Switch
        aria-label="让 Agent 参与"
        isSelected={wanted ?? about.agents}
        onChange={(on) => void choose(on)}
      />
      <small>
        成员的 Agent
        能读这份稿件、写批注，不能改正文。读到的内容会发给各人所用的模型服务。
      </small>
      {failure ? <ErrorNotice message={`没有改成：${failure}`} /> : null}
    </div>
  );
}
