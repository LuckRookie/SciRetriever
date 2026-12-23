import { randomId } from "../../../browser-platform.js";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseConfigurationApplyState } from "@sciretriever/contracts";
import { Button } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import { errorMessage } from "../../strings.js";
import { ProblemDiagnostics } from "./problem.js";
import { readSourceDirectory, sourceDirectoryKey } from "./SourceDirectory.js";
import "./sources.css";

const moving = ["pending", "waiting", "draining", "stopping", "starting"];

/**
 * Page header: how the saved configuration comes into effect. The service
 * applies a save by itself; the button is for what it leaves to a person: a
 * new library or file location, an edited configuration file, a failure.
 */
export function ApplyConfiguration() {
  const api = useApi(),
    queries = useQueryClient(),
    // Said until the service's state moves on.
    [failure, setFailure] = useState({ at: "", said: "" });
  const directory = useQuery({
    queryKey: sourceDirectoryKey,
    queryFn: ({ signal }) => readSourceDirectory(api, signal),
  });
  const apply = useQuery({
    queryKey: ["configuration", "apply"],
    queryFn: async ({ signal }) =>
      parseConfigurationApplyState(
        (await api.read("/api/configuration/apply", signal)).result,
      ),
    refetchInterval: (query) =>
      pacedInterval(
        query,
        moving.includes(query.state.data?.state ?? "") ? 1000 : false,
      ),
  });
  // When a restart ends, what was read before it still says a restart is
  // required; read it again so the button does not come back.
  const wasMoving = useRef(false),
    nowMoving = moving.includes(apply.data?.state ?? "");
  useEffect(() => {
    if (wasMoving.current && !nowMoving)
      void queries.invalidateQueries({ queryKey: ["configuration"] });
    wasMoving.current = nowMoving;
  }, [nowMoving, queries]);
  const state = apply.data,
    required = directory.data?.restart_required === true;
  if (!state || !directory.data) return null;
  const post = async (path: string, body: unknown) => {
    let said = "";
    try {
      await api.request(path, body);
    } catch (error) {
      said = errorMessage(error);
    }
    await queries.invalidateQueries({ queryKey: ["configuration"] });
    setFailure({ at: state.updated_at, said });
  };
  if (!state.managed)
    return required ? (
      <span className="apply-configuration" role="status">
        重启服务后生效
      </span>
    ) : null;
  if (!nowMoving && !required) return null;
  const waiting =
    ["pending", "waiting"].includes(state.state) &&
    Object.values(state.blockers).some((n) => n > 0);
  const failed =
    failure.said && failure.at === state.updated_at
      ? `应用失败：${failure.said}`
      : state.state !== "failed"
        ? ""
        : state.reason
          ? // Refused before anything was stopped: often a key still to fill in.
            `尚未应用：${state.reason}`
          : "应用失败";
  return (
    <span className="apply-configuration">
      {nowMoving ? (
        <>
          <span role="status">
            {waiting ? "当前任务结束后生效" : "正在应用…"}
          </span>
          {state.can_cancel ? (
            <Button
              size="compact"
              onPress={() =>
                void post("/api/configuration/apply-cancel", {
                  request_id: state.request_id,
                  runtime_id: state.runtime_id,
                })
              }
            >
              取消
            </Button>
          ) : null}
        </>
      ) : (
        <>
          {failed ? <span className="problem-label">{failed}</span> : null}
          {failed === "应用失败" ? (
            <ProblemDiagnostics problem={state.problem} />
          ) : null}
          <Button
            variant="primary"
            // Pressed right after a save, the directory shown may still be
            // the one before it, whose revision the service refuses as a
            // conflict: the apply names the revision saved now.
            onPress={async () => {
              const saved = await queries.fetchQuery({
                queryKey: sourceDirectoryKey,
                queryFn: ({ signal }) => readSourceDirectory(api, signal),
              });
              await post("/api/configuration/apply", {
                request_id: randomId(),
                target_binding_revision: saved.binding_revision,
                runtime_id: state.runtime_id,
              });
            }}
          >
            应用配置
          </Button>
        </>
      )}
    </span>
  );
}
