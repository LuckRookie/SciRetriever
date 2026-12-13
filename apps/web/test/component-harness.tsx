import { useRef, useState } from "react";
import {
  Badge,
  Button,
  Dialog,
  Disclosure,
  Drawer,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  PageHeader,
  SearchField,
  SegmentedControl,
  Select,
  SplitPane,
  Switch,
  Tabs,
  TextField,
  literatureTone,
  useToast,
} from "../src/app/components/index.js";
import { useMotionPreference } from "../src/app/motion/index.js";
import { statusLabels } from "../src/app/strings.js";

/**
 * Test-only host for shared components under the production CSP: each control
 * the component tests drive, with synthetic content and no services.
 */
const materialStates = [
  "READY",
  "ASSET_READY",
  "ARCHIVING",
  "ARCHIVE_FAILED",
  "UNAVAILABLE",
  "UNREVIEWED",
  "EXCLUDED",
] as const;
const badgeStates = [
  "metadata",
  "pdf",
  "ready",
  "running",
  "partial",
  "stale",
  "completed",
  "failed",
  "unavailable",
] as const;
function DisclosureDraft() {
  const [draft, setDraft] = useState("");
  return <TextField label="折叠区草稿" value={draft} onChange={setDraft} />;
}
let toastCallerRenders = 0;
/** A component that calls notify, counting its renders. */
function ToastCaller() {
  const notify = useToast();
  toastCallerRenders += 1;
  return (
    <>
      <Button onPress={() => notify("示例提示")}>显示提示</Button>
      <output aria-label="提示调用方渲染次数">{toastCallerRenders}</output>
    </>
  );
}
export default function ComponentHarness() {
  const [text, setText] = useState(""),
    [search, setSearch] = useState(""),
    [choice, setChoice] = useState("all"),
    [view, setView] = useState("pdf"),
    [tab, setTab] = useState("library"),
    [dialog, setDialog] = useState(false),
    [drawer, setDrawer] = useState(false),
    [count, setCount] = useState(0),
    [width, setWidth] = useState(260),
    [pending, setPending] = useState(false),
    [submissions, setSubmissions] = useState(0);
  const finish = useRef<(() => void) | null>(null);
  const motion = useMotionPreference();
  return (
    <main>
      <PageHeader title="共享组件" />
      <Switch
        isSelected={motion.reduced}
        onChange={(value) => motion.setPreference(value ? "reduced" : "full")}
      >
        减少动效
      </Switch>
      <div>
        {materialStates.map((state) => (
          <span
            key={state}
            className="paper-status"
            data-state={state}
            data-tone={literatureTone(state)}
          >
            {statusLabels[state]}
          </span>
        ))}
        {badgeStates.map((status) => (
          <Badge key={status} status={status} />
        ))}
      </div>
      <div>
        <Button variant="primary">主要操作</Button>
        <Button>次要操作</Button>
        <Button variant="text">文字操作</Button>
        <Button variant="danger">移除示例</Button>
        <Button
          variant="process"
          icon={<Icon name="spark" />}
          confirm={{
            title: "确认示例加工",
            description: "离线行为演示，不调用模型。",
            scope: "3 篇合成文献",
            service: "无外部服务",
            confirmLabel: "执行示例",
          }}
          onPress={async () => {
            await new Promise((resolve) => setTimeout(resolve, 350));
            setCount((value) => value + 1);
          }}
        >
          示例加工
        </Button>
        <output aria-label="加工执行次数">已执行 {count} 次</output>
        <Button size="compact">紧凑操作</Button>
        <Button
          onPress={async () => {
            setPending(true);
            setSubmissions((value) => value + 1);
            await new Promise<void>((resolve) => {
              finish.current = resolve;
            });
            finish.current = null;
            setPending(false);
          }}
        >
          提交反馈示例
        </Button>
        <Button isDisabled={!pending} onPress={() => finish.current?.()}>
          完成反馈示例
        </Button>
        <output aria-label="反馈示例提交次数">{submissions}</output>
        <Button isPending>正在提交</Button>
        <Button isDisabled disabledReason="尚无已采用的 PDF，无法解析。">
          解析
        </Button>
        <IconButton aria-label="刷新示例">
          <Icon name="refresh" />
        </IconButton>
        <IconButton size="compact" aria-label="添加示例">
          <Icon name="plus" />
        </IconButton>
      </div>
      <SearchField label="搜索示例" value={search} onChange={setSearch} />
      <Select
        label="材料范围"
        value={choice}
        onChange={setChoice}
        options={[
          { value: "all", label: "全部材料" },
          { value: "pdf", label: "已有 PDF" },
          { value: "missing", label: "尚未解析", disabled: true },
        ]}
      />
      <SegmentedControl
        label="阅读视图示例"
        value={view}
        onChange={setView}
        items={[
          { id: "pdf", label: "PDF" },
          { id: "document", label: "全文" },
          { id: "summary", label: "总结" },
        ]}
      />
      <Tabs
        label="分区示例"
        value={tab}
        onChange={setTab}
        items={[
          { id: "library", label: "文献库" },
          { id: "materials", label: "材料" },
        ]}
      >
        <p>{tab}</p>
      </Tabs>
      <Disclosure title="查看覆盖范围">
        <DisclosureDraft />
      </Disclosure>
      <Disclosure title="查看长内容">
        {Array.from({ length: 30 }, (_, index) => (
          <p key={index}>合成长段落 {index + 1}</p>
        ))}
      </Disclosure>
      <Menu
        label="更多操作"
        items={[
          { id: "view", label: "查看示例", onAction: () => {} },
          { id: "copy", label: "复制示例", onAction: () => {} },
        ]}
      />
      <Button onPress={() => setDialog(true)}>打开对话框</Button>
      <ToastCaller />
      <Button onPress={() => setDrawer(true)}>打开活动抽屉</Button>
      <Dialog title="对话框示例" isOpen={dialog} onOpenChange={setDialog}>
        <TextField label="对话框输入" value={text} onChange={setText} />
      </Dialog>
      <Drawer title="活动示例" isOpen={drawer} onOpenChange={setDrawer}>
        <EmptyState title="无进行中的任务" />
      </Drawer>
      <SplitPane
        label="示例侧栏宽度"
        width={width}
        onWidthChange={setWidth}
        min={180}
        max={360}
        defaultWidth={260}
        side={<div>信息栏</div>}
      >
        <div>阅读区域</div>
      </SplitPane>
    </main>
  );
}
