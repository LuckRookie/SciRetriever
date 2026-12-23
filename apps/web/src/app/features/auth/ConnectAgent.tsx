import { useState } from "react";
import { TextField } from "../../components/fields.js";
import {
  agentKeyFailure,
  keyNameFits,
  type KeyTier,
} from "../../data/agent-keys.js";
import { agentName, checkCode, grantAgent } from "../../data/connect.js";
import { TierChoice } from "../settings/TierChoice.js";
import { ConnectCard } from "./ConnectCard.js";

/**
 * “允许 Agent 连接” (page specs): the Agent gave the person this address;
 * they compare 核对码 with the Agent's, name the key and choose its 档位.
 * The address offers a name and nothing more: the tier starts at 只读
 * whatever it says.
 */
export function ConnectAgent() {
  const parameters = new URLSearchParams(location.search);
  const request = parameters.get("request") ?? "";
  const code = checkCode(request);
  const [name, setName] = useState(() => agentName(parameters.get("name"))),
    [tier, setTier] = useState<KeyTier>("read");
  const wrong =
    name.trim() && !keyNameFits(name)
      ? agentKeyFailure("agent-key-input-invalid")
      : "";
  return (
    <ConnectCard
      title="允许 Agent 连接"
      usable={code !== null}
      granted="已允许。回到 Agent，告诉它可以继续了。"
      expired="这个连接请求已失效，请让 Agent 重新发起连接。"
      problem={(accounts) =>
        accounts && !name.trim() ? "填写钥匙的名字" : accounts ? wrong : ""
      }
      grant={(accounts, signal) =>
        grantAgent(
          accounts ? { request, name: name.trim(), tier } : { request },
          signal,
        )
      }
    >
      {(accounts, who) => (
        <>
          <p className="auth-question">
            {accounts
              ? `让这个 Agent 以 ${who}的身份使用你的文献库？`
              : "让这个 Agent 使用这个文献库？"}
          </p>
          <div className="auth-code" role="group" aria-label="核对码">
            <span className="ui-label" aria-hidden="true">
              核对码
            </span>
            <strong>{code}</strong>
            <span>
              应与 Agent 给你看的一致。不是你刚让 Agent
              发起的，或两边不一致，就不要允许。
            </span>
          </div>
          {accounts ? (
            <div className="auth-fields">
              <TextField
                label="名字"
                width="full"
                autoComplete="off"
                value={name}
                onChange={setName}
                {...(wrong ? { errorMessage: wrong } : {})}
              />
              <TierChoice value={tier} onChange={setTier} />
            </div>
          ) : null}
          <p className="auth-rule">
            {accounts
              ? "它会得到一把自己的钥匙，列在“设置 → Agent 与扩展”里，可以随时改档或收回。"
              : "它会得到这个文献库的密钥，能做全部操作。"}
          </p>
        </>
      )}
    </ConnectCard>
  );
}
