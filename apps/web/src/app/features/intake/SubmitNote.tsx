import { Button } from "../../components/index.js";
import { useAccount } from "../../data/accounts.js";
import { navigate } from "../../data/url.js";

/**
 * Beside a stopped “开始发现” or “开始扩展” (page specs “添加文献 · 检索”), why
 * it is stopped: no seeds; or, the sources read, none in use. An
 * administrator is taken to the sources; a member, who has no 管理 section,
 * is told whom to ask.
 */
export function SubmitNote({
  unseeded,
  sourceless,
}: {
  unseeded: boolean;
  sourceless: boolean;
}) {
  const member = useAccount().data?.role === "member";
  if (unseeded)
    return <span className="intake-submit-note">请选择种子文献</span>;
  if (!sourceless) return null;
  return member ? (
    <span className="intake-submit-note">
      书目来源未启用，请管理员在设置中启用
    </span>
  ) : (
    <span className="intake-submit-note">
      书目来源未启用。
      <Button
        variant="text"
        size="inline"
        onPress={() =>
          navigate({ view: "set", setting: "acquire", literature: null })
        }
      >
        配置来源
      </Button>
    </span>
  );
}
