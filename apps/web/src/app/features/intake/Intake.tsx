import "../processing/processing.css";
import { useEffect, useState } from "react";
import {
  Button,
  EmptyState,
  PageHeader,
  Tabs,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { navigate, useUrlState } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { IntakeRecords } from "./IntakeRecords.js";
import { BatchPage } from "./Batch.js";
import { Discovery } from "./Discovery.js";
import { Dropzone } from "./Dropzone.js";
import { Lookup } from "./Lookup.js";

/**
 * The intake page (page specs “添加文献”): three ways papers come in — 检索,
 * 指定文献 and 文件 — above every batch they formed. Saving a web page is the
 * browser extension's, set up under “设置 → Agent 与扩展”, and importing from
 * Zotero an Agent's work, so neither has a tab here. A batch opens on this
 * page, its id in the address.
 */
export const INTAKE_TABS = [
  { id: "search", label: "检索" },
  { id: "lookup", label: "指定文献" },
  { id: "files", label: "文件" },
] as const;

export default function Intake() {
  const api = useApi(),
    shell = useShell(),
    batch = useUrlState().parameters.get("session");
  // Words handed from the reader open 指定文献 (reading-experience 3.5).
  const handed = shell.lookupText !== null;
  const [tab, setTab] = useState(handed ? "lookup" : "search"),
    [run, setRun] = useState<{ running: boolean; batch: string | null }>({
      running: false,
      batch: null,
    });
  useEffect(() => {
    if (handed && !run.running) setTab("lookup");
  }, [handed, run.running]);
  if (api.kind !== "workspace")
    return (
      <EmptyState
        title="此入口不能添加文献"
        description="请从完整工作台查找或导入。"
      />
    );
  return (
    <section className="feature-page intake-page">
      <PageHeader
        title="添加文献"
        note={
          batch ? undefined : (
            <p className="intake-elsewhere">
              在网页上收藏：
              <Button
                variant="text"
                size="compact"
                onPress={() =>
                  navigate(
                    { view: "set", setting: "agents", literature: null },
                    { clearSource: true },
                  )
                }
              >
                安装浏览器扩展
              </Button>
            </p>
          )
        }
      />
      {batch ? (
        <BatchPage id={batch} />
      ) : (
        <>
          <Tabs
            label="添加文献的方式"
            value={tab}
            onChange={(value) => {
              // A discovery still waiting keeps its tab until it returns.
              if (!run.running) setTab(value);
            }}
            items={INTAKE_TABS}
          >
            {tab === "search" ? (
              <Discovery
                onRun={(running, made) =>
                  setRun((current) => ({
                    running,
                    batch: made ?? current.batch,
                  }))
                }
              />
            ) : tab === "lookup" ? (
              <Lookup />
            ) : (
              <Dropzone />
            )}
          </Tabs>
          <IntakeRecords submitting={run.running} highlight={run.batch} />
        </>
      )}
    </section>
  );
}
