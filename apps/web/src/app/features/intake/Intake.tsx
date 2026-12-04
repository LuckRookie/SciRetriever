import "../processing/processing.css";
import { useEffect, useState } from "react";
import { EmptyState, PageHeader, Tabs } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { useUrlState } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { IntakeRecords } from "./IntakeRecords.js";
import { BatchPage } from "./Batch.js";
import { Discovery } from "./Discovery.js";
import { Dropzone } from "./Dropzone.js";
import { WebIntake } from "./Extension.js";
import { Lookup } from "./Lookup.js";
import { ZoteroIntake } from "./Zotero.js";

/**
 * The intake page (page specs “找文献”): five ways papers come in — 检索,
 * 指定文献, 文件, Zotero and 网页 — above every batch they formed. A batch opens on
 * this page, its id in the address.
 */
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
        title="此入口不能找文献"
        description="请从完整工作台查找或导入。"
      />
    );
  return (
    <section className="feature-page intake-page">
      <PageHeader title="找文献" />
      {batch ? (
        <BatchPage id={batch} />
      ) : (
        <>
          <Tabs
            label="找文献的方式"
            value={tab}
            onChange={(value) => {
              // A discovery still waiting keeps its tab until it returns.
              if (!run.running) setTab(value);
            }}
            items={[
              { id: "search", label: "检索" },
              { id: "lookup", label: "指定文献" },
              { id: "files", label: "文件" },
              { id: "zotero", label: "Zotero" },
              { id: "web", label: "网页" },
            ]}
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
            ) : tab === "files" ? (
              <Dropzone />
            ) : tab === "zotero" ? (
              <ZoteroIntake />
            ) : (
              <WebIntake />
            )}
          </Tabs>
          <IntakeRecords submitting={run.running} highlight={run.batch} />
        </>
      )}
    </section>
  );
}
