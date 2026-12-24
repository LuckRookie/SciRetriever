import type { ComponentProps } from "react";
import type { WritingManuscript, WritingRole } from "@sciretriever/contracts";
import { Button, ErrorNotice } from "../../components/index.js";
import { navigate } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { useRestoreFiles } from "./DeletedFiles.js";
import { mayNote, mayWrite } from "./persons.js";
import { useSession, type WritingSession } from "./session.js";

const COPY = "需要的话先从下面的源码里复制出来。";

/** What the person must know of the manuscript as a whole, over its panes. */
export function Notices({
  session,
  about,
  over,
  ...rest
}: {
  session: WritingSession;
  about: WritingManuscript | null;
  over: ComponentProps<typeof Over>["why"] | null;
} & Pick<ComponentProps<typeof Over>, "unsent" | "error" | "onReload">) {
  return (
    <>
      {over ? <Over why={over} role={about?.role ?? null} {...rest} /> : null}
      <SignedOut session={session} />
      {about && !over && mayWrite(about.role) ? (
        <WroteInDeleted session={session} deleted={about.deleted_files} />
      ) : null}
    </>
  );
}

/** What stands over a manuscript that cannot be written any more, and why. */
function Over({
  why,
  role,
  unsent,
  error,
  onReload,
}: {
  why: "gone" | "refused" | "account" | "unread";
  /** What this person could do here when it was last read; null when it never was. */
  role: WritingRole | null;
  /** Something written here did not reach the server. */
  unsent: boolean;
  error: unknown;
  onReload: () => void;
}) {
  if (why === "account")
    return (
      <div className="page-recovery">
        <ErrorNotice
          message="这个浏览器已换成别的账号登录，这份稿件停止保存。"
          retained={
            unsent
              ? `刚写的改动还没有送出。${COPY}也可以换回原来的账号再打开这份稿件，浏览器里存下的改动会接着送出。`
              : "写过的都已保存。"
          }
        />
        <Button onPress={() => location.reload()}>重新载入</Button>
      </div>
    );
  if (why === "refused")
    return (
      <div className="page-recovery">
        <ErrorNotice
          message={
            role && !mayWrite(role)
              ? `你现在${mayNote(role) ? "只能批注" : "只能看"}这份稿件，刚写的改动没有保存。`
              : "服务器没有接受刚才的改动，已停止保存。"
          }
          retained={`重新载入后，没有保存的改动会丢掉；${COPY}`}
        />
        <Button onPress={onReload}>重新载入</Button>
      </div>
    );
  const message =
    why === "unread"
      ? errorMessage(error)
      : role === "owner"
        ? "这份稿件已删除。"
        : role
          ? "你不再是这份稿件的成员，或它已被拥有者删除。"
          : "这份稿件已删除，或你不能再打开它。";
  return (
    <div className="page-recovery">
      {unsent ? (
        <ErrorNotice
          message={message}
          retained={`刚写的改动没有送出。${COPY}`}
        />
      ) : (
        <p>{message}</p>
      )}
      <Button
        onPress={() =>
          navigate({ view: "write", literature: null }, { clearSource: true })
        }
      >
        返回写作
      </Button>
    </div>
  );
}

/** The login ended, and leaving for its page would lose what was written. */
function SignedOut({ session }: { session: WritingSession }) {
  if (!useSession(session, (state) => state.signedOut)) return null;
  return (
    <div className="page-recovery">
      <ErrorNotice
        message="登录已过期，刚写的改动只在这一页。"
        retained="请不要关闭这一页。在新标签页登录后，这里会自动接着保存。"
      />
      <a href="/auth" target="_blank" rel="noreferrer">
        在新标签页登录
      </a>
    </div>
  );
}

/** Files that were deleted while this page, offline, wrote in them. */
function WroteInDeleted({
  session,
  deleted,
}: {
  session: WritingSession;
  deleted: WritingManuscript["deleted_files"];
}) {
  const into = useSession(session, (state) => state.intoDeleted),
    files = deleted.filter((file) => into.includes(file.file_id));
  const { restore, dialog } = useRestoreFiles(session.id);
  return (
    <>
      {files.length ? (
        <div className="page-recovery" role="status">
          {files.map(({ file_id, path, deleted_by }) => (
            <p key={file_id}>
              {deleted_by ? `${deleted_by} 删除了 ${path}` : `${path} 已被删除`}
              ，你离线时写的内容还在里面。
            </p>
          ))}
          <div className="writing-actions">
            <Button
              onPress={async () => {
                await restore(files);
                session.toldOfDeleted();
              }}
            >
              {files.length > 1 ? "恢复这些文件" : "恢复这个文件"}
            </Button>
            <Button variant="text" onPress={() => session.toldOfDeleted()}>
              知道了
            </Button>
          </div>
        </div>
      ) : null}
      {dialog}
    </>
  );
}
