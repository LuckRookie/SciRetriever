/// <reference types="vite/client" />
import {
  Component,
  Fragment,
  Suspense,
  createElement,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LibraryCounts } from "@sciretriever/contracts";
import {
  Button,
  Drawer,
  ErrorNotice,
  EmptyState,
  IconButton,
  Menu,
  PageHeader,
  SplitPane,
  ToastProvider,
  useToast,
} from "../components/index.js";
import { MotionProvider } from "../motion/index.js";
import { ApiClient, ApiError, type EntryKind } from "../data/api.js";
import {
  ApiContext,
  subscribeInvalidation,
  invalidateLibraryContents,
  invalidateMaterials,
} from "../data/query.js";
import {
  useUrlState,
  navigate,
  navigationAllowed,
  sourceParameterKeys,
  type ReaderMode,
  type Section,
} from "../data/url.js";
import {
  preferences,
  readThemeChoice,
  bindTheme,
  THEME_KEY,
  THEME_TIME_KEYS,
  type Theme,
  type ThemeChoice,
} from "../data/preferences.js";
import {
  emptyQuery,
  readLibraryCounts,
  viewSort,
  readLiterature,
  paperTitle,
  type LiteratureChoice,
} from "../data/library.js";
import { recordReadingOpen } from "../data/folders.js";
import {
  parseTaskDetail,
  runningTaskCount,
  taskCountText,
} from "../data/tasks.js";
import { isEnded, progress, useProgress } from "../data/progress.js";
import {
  detailProgress,
  endTask,
  setTaskStop,
  syncActiveTasks,
} from "../data/progress-tasks.js";
import { ProgressArea } from "./ProgressArea.js";
import { FileDrop } from "./FileDrop.js";
import {
  folderPaths,
  LibraryFolders,
  useFolders,
  withoutScope,
} from "../features/library/Folders.js";
import { taskTabs } from "../features/tasks/TaskPage.js";
import { PROCESSING_TOP } from "../features/processing/ProcessingPage.js";
import { useIssueCount } from "../data/archive.js";
import { pacedInterval } from "../data/polling.js";
import { isCollecting, useOpenBatches } from "../data/intake-batches.js";
import { readSharedShows, startSharedView } from "../data/shared-view.js";
import { syncSharedShows } from "../data/shared-show-progress.js";
import {
  runningBatchCount,
  syncCollectingBatches,
} from "../data/intake-progress.js";
import { createReadingState, closeReadingState } from "../../reading/state.js";
import { READER_PAINTED, ShellContext } from "./context.js";
import { topBarLayout } from "../features/reader/geometry.js";
import { Icon } from "./icon.js";
import { CommandPalette } from "./CommandPalette.js";
import {
  currentAfterClose,
  cycleTab,
  keepUnsaved,
  loadTabs,
  recordClose,
  reopenTabs,
  saveTabs,
  tabsOwner,
  tabsToClose,
  unsavedPapers,
  usedOrder,
  type CloseKind,
  type ClosedTabs,
  type PaperTab,
} from "./paper-tabs.js";
import {
  ContextMenu,
  type ContextMenuRequest,
} from "../features/reader/input/ContextMenu.js";
import {
  commandItem,
  type ReaderCommand,
} from "../features/reader/input/commands.js";
import { sectionLabels, errorMessage } from "../strings.js";
import { warmInterfaceFonts } from "../styles/warm-fonts.js";

const NAVIGATION_KEY = "sciretriever:panel:navigation-open:v1";
const processingLabel = "加工";
/** At this width or less the sidebar is a drawer on every page (page specs “开合”). */
const NARROW = "(max-width: 720px)";
function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const media = window.matchMedia(NARROW);
    const change = () => setNarrow(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return narrow;
}

/**
 * Route chunks load on first visit; once the shell is idle the rest are fetched
 * too. A page whose code is already here renders directly: going through
 * `lazy` would still suspend once, and React holds a revealed boundary back for
 * about 300 ms, which was most of a first section switch.
 */
const warm: (() => Promise<unknown>)[] = [];
function page<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
) {
  let loaded: ComponentType<P> | undefined;
  const fetch = () =>
    load().then((module) => {
      loaded = module.default;
      return module;
    });
  warm.push(fetch);
  const Lazy = lazy(fetch);
  return function Page(props: P) {
    // One instance keeps the component it mounted with, so warming never remounts it.
    const [View] = useState<ComponentType<P>>(() => loaded ?? Lazy);
    return createElement(View, props);
  };
}
function warmPages(): () => void {
  let stopped = false,
    handle = 0;
  const run = async () => {
    warmInterfaceFonts();
    for (const load of warm) {
      if (stopped) return;
      await load().catch(() => undefined);
    }
  };
  const schedule = () => {
    if (stopped) return;
    handle =
      typeof requestIdleCallback === "function"
        ? requestIdleCallback(() => void run(), { timeout: 4000 })
        : window.setTimeout(() => void run(), 1500);
  };
  // Opened on a paper: compiling other pages in the reader's network gaps
  // delayed its first screen; warm them once it is drawn, or after 6 s.
  const reading = new URLSearchParams(location.search).has("literature");
  let wait = 0;
  if (reading) {
    const go = () => {
      window.clearTimeout(wait);
      window.removeEventListener(READER_PAINTED, go);
      schedule();
    };
    window.addEventListener(READER_PAINTED, go);
    wait = window.setTimeout(go, 6000);
  } else schedule();
  return () => {
    stopped = true;
    window.clearTimeout(wait);
    if (typeof cancelIdleCallback === "function") cancelIdleCallback(handle);
    else window.clearTimeout(handle);
  };
}

const Tags = page(() => import("../features/tags/Tags.js"));
const Snapshots = page(() => import("../features/archive/Snapshots.js"));
const Archive = page(() => import("../features/archive/Archive.js"));
const Duplicates = page(() => import("../features/tasks/Duplicates.js"));
const Library = page(() => import("../features/library/Library.js"));
const Reader = page(() => import("../features/reader/Reader.js"));
// Lab and Gallery are developer-only demo pages kept out of the repository in
// the git-ignored ../dev/ directory; on a clean checkout the glob is empty and
// these two views render nothing.
const devPages = import.meta.glob<{ default: ComponentType }>(
  "../dev/{Lab,Gallery}.tsx",
);
const devPage = (name: string) => {
  const load = devPages[`../dev/${name}.tsx`];
  return load ? lazy(load) : () => null;
};
const Lab = devPage("Lab"),
  Gallery = devPage("Gallery");
const Tasks = page(() => import("../features/tasks/Tasks.js"));
const Agents = page(() => import("../features/agents/Agents.js"));
const SourceStatistics = page(
  () => import("../features/tasks/SourceStatistics.js"),
);
const Browser = page(() => import("../features/browser/Browser.js"));
const Retrieval = page(() => import("../features/retrieval/Retrieval.js"));
const Insights = page(() => import("../features/insights/Insights.js"));
const Settings = page(() => import("../features/settings/Settings.js"));
const Processing = page(() => import("../features/processing/Processing.js"));
const Synthesis = page(() => import("../features/archive/Snapshots.js"));
const Intake = page(() => import("../features/intake/Intake.js"));
const Maintenance = page(
  () => import("../features/maintenance/Maintenance.js"),
);

class PageBoundary extends Component<
  { children: ReactNode; resetKey: string },
  { error: string | null }
> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(error: unknown) {
    return { error: errorMessage(error) };
  }
  override componentDidCatch() {
    console.warn("The active workspace view failed to render.");
  }
  override componentDidUpdate(
    previous: Readonly<{ children: ReactNode; resetKey: string }>,
  ) {
    if (previous.resetKey !== this.props.resetKey && this.state.error)
      this.setState({ error: null });
  }
  override render() {
    return this.state.error ? (
      <div className="page-recovery">
        <ErrorNotice
          message={`当前页面未能显示。已保存的材料不受影响。${this.state.error}`}
          onRetry={() => this.setState({ error: null })}
        />
        <Button
          onPress={() =>
            navigate({ view: "lib", literature: null }, { clearSource: true })
          }
        >
          返回文献库
        </Button>
      </div>
    ) : (
      this.props.children
    );
  }
}
export function Application() {
  const [api] = useState(
    () =>
      new ApiClient(
        (document.documentElement.dataset.entry ?? "workspace") as EntryKind,
      ),
  );
  const queries = useQueryClient();
  const connection = useQuery({
    queryKey: ["workspace", "connection", api.kind],
    queryFn: ({ signal }) => api.connect(signal),
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    const unsubscribe = subscribeInvalidation(api, queries);
    return () => {
      unsubscribe();
      api.close();
    };
  }, [api, queries]);
  useEffect(
    () => (connection.isSuccess ? warmPages() : undefined),
    [connection.isSuccess],
  );
  return (
    <PageBoundary resetKey="application">
      <ApiContext.Provider value={api}>
        <MotionProvider
          preference={
            preferences.read("sciretriever:motion:v1") === "reduced"
              ? "reduced"
              : preferences.read("sciretriever:motion:v1") === "full"
                ? "full"
                : "system"
          }
        >
          <ToastProvider>
            {connection.isPending ? (
              <div className="application-loading" role="status">
                正在连接文献库…
              </div>
            ) : connection.isError ? (
              <div className="page-recovery">
                <ErrorNotice
                  message={errorMessage(connection.error)}
                  onRetry={() => void connection.refetch()}
                />
              </div>
            ) : (
              <Workspace api={api} />
            )}
          </ToastProvider>
        </MotionProvider>
      </ApiContext.Provider>
    </PageBoundary>
  );
}
/** A route this service does not have (an older service). */
const absentRoute = (error: unknown) =>
  error instanceof ApiError &&
  (error.code === "endpoint-not-found" || error.code === "http-404");
function Workspace({ api }: { api: ApiClient }) {
  const notify = useToast();
  const route = useUrlState(),
    [themes, setThemes] = useState<ThemeChoice>(readThemeChoice),
    [selected, setSelected] = useState<ReadonlySet<string>>(new Set()),
    [reading] = useState(createReadingState),
    // Spec 1.8.3: after a reload the open tabs come back from session storage.
    // Kept per account, so another account signing in here sees none of them.
    [tabsKey] = useState(() => tabsOwner(api.actor, api.accounts)),
    [tabs, setTabs] = useState<PaperTab[]>(() => loadTabs(tabsKey)),
    [closed, setClosed] = useState<ClosedTabs[]>([]),
    [tabMenu, setTabMenu] = useState<ContextMenuRequest | null>(null),
    // The sidebar docked beside the page, as the person left it (page specs
    // “开合”); on the reader page and on narrow screens it is a drawer instead.
    [navigationOpen, setNavigationOpen] = useState(
      () => preferences.read(NAVIGATION_KEY) !== "closed",
    ),
    [drawer, setDrawer] = useState(false),
    narrow = useNarrow(),
    [search, setSearch] = useState(false),
    // Spec 1.3: the top bar's slot for the reader's controls, and its width.
    [readerBar, setReaderBar] = useState<HTMLElement | null>(null),
    [readerBarWidth, setReaderBarWidth] = useState(0),
    [readerFocus, setReaderFocus] = useState(false),
    // In focus mode, the top bar shown over the desk for a while (spec 1.7).
    [peek, setPeek] = useState(false),
    // Seeds handed from the library to citation expansion, page state only.
    [citationSeeds, setCitationSeeds] = useState<
      readonly LiteratureChoice[] | null
    >(null),
    topBar = useRef<HTMLElement>(null);
  const expandCitations = useCallback((seeds: readonly LiteratureChoice[]) => {
    setCitationSeeds(seeds);
    navigate(
      { view: "disc", literature: null, session: null, results: null },
      { clearSource: true },
    );
  }, []);
  const takeCitationSeeds = useCallback(() => setCitationSeeds(null), []);
  // Words handed from the reader to 指定文献, page state only.
  const [lookupText, setLookupText] = useState<string | null>(null);
  const lookUp = useCallback((text: string) => {
    setLookupText(text);
    navigate(
      { view: "disc", literature: null, session: null, results: null },
      { clearSource: true },
    );
  }, []);
  const takeLookupText = useCallback(() => setLookupText(null), []);
  const [width, setWidth] = useState(() => {
    const value = preferences.read("sciretriever:panel:navigation:v1");
    return value && /^\d+px$/.test(value)
      ? Math.max(200, Math.min(420, Number.parseInt(value)))
      : 244;
  });
  useEffect(() => bindTheme(themes), [themes]);
  const setTheme = (theme: Theme) => {
    setThemes((current) => ({ ...current, theme }));
    preferences.write(THEME_KEY, theme);
  };
  // Pages share one scroll container; each route starts at the top and the
  // library restores its own remembered position afterwards.
  const content = useRef<HTMLElement>(null),
    mounted = useRef(false);
  useLayoutEffect(() => {
    // A new page starts at its top; the first one already does, and scrolling
    // it would force a layout before the first paint.
    if (mounted.current) content.current?.scrollTo({ top: 0 });
    mounted.current = true;
  }, [route.section, route.literature]);
  const activePaper = useQuery({
    queryKey: ["literature", route.literature],
    queryFn: ({ signal }) => readLiterature(api, route.literature!, signal),
    enabled: !!route.literature && route.section !== "web",
  });
  useEffect(() => {
    if (!route.literature || route.section === "web") return;
    setTabs((current) => {
      const old = current.find((tab) => tab.id === route.literature);
      const tab = {
        id: route.literature!,
        title: activePaper.data
          ? paperTitle(activePaper.data)
          : (old?.title ?? "文献"),
        mode: route.readerChosen ? route.reader : old?.mode,
        source: Object.fromEntries(
          sourceParameterKeys.flatMap((key) =>
            route.parameters.has(key)
              ? [[key, route.parameters.get(key)!]]
              : [],
          ),
        ),
      };
      return old
        ? current.map((item) => (item.id === tab.id ? tab : item))
        : [...current, tab];
    });
  }, [route, activePaper.data]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearch(true);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  // Shares the folder tree's counts query instead of running a library search.
  const count = useQuery({
    queryKey: ["library", "counts", emptyQuery()],
    queryFn: ({ signal }) => readLibraryCounts(api, emptyQuery(), signal),
    enabled: api.workspace.readiness === "ready",
  });
  const tasks = useQuery({
    queryKey: ["tasks", "activity"],
    queryFn: ({ signal }) =>
      api.read("/api/tasks?limit=100&status_group=active", signal),
    enabled: api.kind === "workspace",
    refetchInterval: (query) => pacedInterval(query, 5000),
  });
  // “m 需处理” beside 任务: the archive issues' total.
  const issues = useIssueCount();
  const lastTasks = useRef<string | null>(null);
  const taskQueries = useQueryClient();
  useEffect(() => {
    if (!tasks.data) return;
    const current = JSON.stringify(tasks.data.tasks);
    if (lastTasks.current !== null && lastTasks.current !== current)
      invalidateMaterials(taskQueries);
    lastTasks.current = current;
  }, [tasks.data, taskQueries]);
  // “进行中” follows the server's tasks: the active list adds the ones
  // already running (an Agent's too) and moves the followed ones on; a
  // followed task the list no longer has is read once and ended.
  const shown = useProgress();
  const working = shown.items.filter((item) => !isEnded(item));
  // The ring turns only while something runs; an Agent's “给你看” does not.
  const turning = working.some((item) => item.state === "running");
  useEffect(() => {
    const list = (tasks.data as { tasks?: unknown } | undefined)?.tasks;
    if (!Array.isArray(list)) return;
    const gone = syncActiveTasks(list as Record<string, unknown>[]);
    const controller = new AbortController();
    for (const id of gone)
      void api
        .read(`/api/tasks/${encodeURIComponent(id)}`, controller.signal)
        .then((value) => endTask(parseTaskDetail(value)))
        .catch(() => undefined);
    return () => controller.abort();
  }, [tasks.data, api]);
  // Batches still being formed, whoever started them, stay in “进行中”
  // across reloads: read by state on open and now and then (page specs
  // “进行中”). The same read has the running ones, counted beside 任务.
  const batches = useOpenBatches(15_000);
  // “n 进行中” beside 任务: running tasks (queued ones are not) and the
  // open batches but a stopped sending (page specs “任务与 Agent 会话”).
  const running =
    runningTaskCount(tasks.data) + runningBatchCount(batches.data?.items ?? []);
  // A restored batch names the folder kept on it.
  const folderItems = useFolders().data?.items;
  useEffect(() => {
    if (!batches.data) return;
    const paths = new Map(
      folderPaths(folderItems ?? []).map((path) => [path.id, path.label]),
    );
    syncCollectingBatches(
      api,
      batches.data.items.filter(isCollecting),
      batches.data.at,
      () => invalidateLibraryContents(taskQueries),
      undefined,
      (id) => paths.get(id) ?? null,
    );
  }, [batches.data, folderItems, api, taskQueries]);
  // 共同视野 (page specs “整体信息架构”): this tab hands the service what it
  // shows; an Agent's “给你看” is read with “进行中”'s refresh.
  useEffect(
    () => (api.kind === "workspace" ? startSharedView(api) : undefined),
    [api],
  );
  const shows = useQuery({
    queryKey: ["shared-view", "shows"],
    queryFn: ({ signal }) => readSharedShows(api, signal),
    enabled: api.kind === "workspace",
    // A service without the routes has nothing to show: asked no more.
    retry: (failures, error) => !absentRoute(error) && failures < 3,
    refetchInterval: (query) =>
      absentRoute(query.state.error) ? false : pacedInterval(query, 5000),
  });
  // 打开 on a paper: the shell's own tab opening (set where it is made).
  const openPaperRef = useRef<(id: string, mode?: ReaderMode) => void>(
    () => undefined,
  );
  useEffect(() => {
    if (!shows.data) return;
    const paths = new Map(
      folderPaths(folderItems ?? []).map((path) => [path.id, path.label]),
    );
    syncSharedShows(shows.data, {
      api,
      folderName: (id) => paths.get(id) ?? null,
      openPaper: (id, mode) => openPaperRef.current(id, mode),
      changed: () =>
        void taskQueries.invalidateQueries({
          queryKey: ["shared-view", "shows"],
        }),
    });
  }, [shows.data, folderItems, api, taskQueries]);
  // 停止 on a task's item: the task page's own cancel.
  useEffect(
    () =>
      setTaskStop(async (id) => {
        await api.request(`/api/tasks/${encodeURIComponent(id)}/cancel`, {});
        void taskQueries.invalidateQueries({ queryKey: ["tasks"] });
      }),
    [api, taskQueries],
  );
  // A task without a count in the list (one paper, a recognition), started
  // here or not: its detail gives the stage (“获取中”, “解析 PDF”) or the
  // papers read so far.
  const followed = working
    .filter((item) => item.taskId && !item.count)
    .map((item) => item.taskId!)
    .join(" ");
  const details = useQueries({
    queries: (followed ? followed.split(" ") : []).map((id) => ({
      queryKey: ["tasks", "progress", id],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        parseTaskDetail(
          await api.read(`/api/tasks/${encodeURIComponent(id)}`, signal),
        ),
      refetchInterval: (query: Parameters<typeof pacedInterval>[0]) =>
        pacedInterval(query, 3000),
    })),
  });
  const detailStamp = details.map((query) => query.dataUpdatedAt).join(" ");
  useEffect(() => {
    for (const query of details) {
      const detail = query.data;
      if (!detail) continue;
      const item = progress.byTask(String(detail.job.job_id));
      if (!item) continue;
      const { stage, count } = detailProgress(detail);
      if (detail.job.status === "running")
        progress.update(item.id, {
          ...(stage ? { stage } : {}),
          ...(count ? { count } : {}),
        });
      endTask(detail);
    }
    // Each read's answer once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailStamp]);
  /** Without a view the reader picks one: the remembered view, else what the paper has (spec 6.4). */
  const showPaper = (
    id: string,
    mode?: ReaderMode,
    source: Record<string, string> = {},
    title?: string,
  ) => {
    setTabs((current) => {
      const old = current.find((tab) => tab.id === id);
      const tab = { id, mode, source, title: title ?? old?.title ?? "文献" };
      return old
        ? current.map((item) => (item.id === id ? tab : item))
        : [...current, tab];
    });
    // Another paper, or another view of this one, opens in the full text's own layer.
    navigate(
      { literature: id, reader: mode ?? null, layer: null, ...source },
      { clearSource: true },
    );
  };
  /** Intentional opens are recorded for "recently read"; tab switches are not. */
  const openPaper: typeof showPaper = (...args) => {
    showPaper(...args);
    recordOpen(args[0]);
  };
  openPaperRef.current = openPaper;
  /** Several at once: a tab each, in the given order; `show` (else the first) is shown. */
  const openPapers = (
    papers: readonly { id: string; title: string }[],
    show?: string,
  ) => {
    const first = papers.find((paper) => paper.id === show) ?? papers[0];
    if (!first) return;
    setTabs((current) => [
      ...current,
      ...papers
        .filter((paper) => !current.some((tab) => tab.id === paper.id))
        .map((paper) => ({
          id: paper.id,
          mode: undefined,
          source: {},
          title: paper.title,
        })),
    ]);
    navigate({ literature: first.id, reader: null }, { clearSource: true });
    for (const paper of papers) recordOpen(paper.id);
  };
  const recordOpen = (id: string) => {
    if (api.kind !== "workspace") return;
    recordReadingOpen(api, id)
      .then((opened) => {
        // Counting the whole library is expensive and shares the reader's
        // database worker, so a first open only bumps the sidebar count and
        // every library query refreshes at its next natural read.
        if (opened.open_count === 1)
          taskQueries.setQueryData<LibraryCounts>(
            ["library", "counts", emptyQuery()],
            (counts) =>
              counts && {
                ...counts,
                recently_opened: Math.min(100, counts.recently_opened + 1),
              },
          );
        void taskQueries.invalidateQueries({
          queryKey: ["library"],
          refetchType: "none",
        });
      })
      .catch(() => undefined);
  };
  const go = (section: Section) => {
    navigate(
      { view: section, literature: null, results: null },
      { clearSource: true },
    );
    setDrawer(false);
  };
  // The library entry leaves a folder or "recently read" scope, keeping filters.
  const openLibrary = () => {
    navigate(
      {
        view: "lib",
        literature: null,
        // The collected papers: no working set and no search words; the
        // view's own sort unless another was chosen (page specs “文献库”).
        query: JSON.stringify({
          ...withoutScope(route.query),
          text: null,
          intake_batch_ids: [],
          discovery_run_ids: [],
          collection_scope: undefined,
        }),
        ...(route.sort === viewSort(route.query) ||
        route.sort === "collected-desc" ||
        route.sort === "intake-desc"
          ? { sort: null }
          : {}),
      },
      { clearSource: true },
    );
    setDrawer(false);
  };
  const available = (section: Section) =>
    api.kind === "workspace" ||
    ["lib", "ins", "ask", "syn", "ext"].includes(section);
  const placeSections = (["disc", "ask", "task"] as const).filter(available),
    processingSections = (["ext", "snapshots", "tags", "ins"] as const).filter(
      available,
    );
  const inProcessing =
    !route.literature &&
    (processingSections as readonly Section[]).includes(route.section);
  /** “n 进行中 · m 需处理”, leaving out a zero; nothing when both are. */
  const taskCount = taskCountText(running, issues.data ?? 0);
  const isCurrent = (section: Section) =>
    section === "task"
      ? // Its five tabs; the browser tab names the paper it watches.
        taskTabs.includes(route.section) &&
        (!route.literature || route.section === "web")
      : route.section === section &&
        !route.literature &&
        // A folder, “recently read” or a batch is marked in its own entry.
        !(
          section === "lib" &&
          (route.query.folder ||
            route.query.recently_opened ||
            route.query.deleted ||
            route.query.intake_batch_ids.length ||
            route.query.collection_scope === "candidates")
        );
  // The collected papers, not the whole library (page specs “整体信息架构”).
  const libraryCount = count.isPending
    ? "…"
    : (count.data?.collection_counts?.collected.toLocaleString() ?? "");
  const sectionButton = (section: Section) => (
    <Button
      variant="text"
      aria-current={isCurrent(section) ? "page" : false}
      icon={<Icon name={section} />}
      onPress={() => (section === "lib" ? openLibrary() : go(section))}
    >
      {sectionLabels[section]}
      {section === "lib" && (
        <span className="navigation-count">{libraryCount}</span>
      )}
      {section === "task" && taskCount && !turning ? (
        <span className="navigation-count">{taskCount}</span>
      ) : null}
    </Button>
  );
  const closeDrawer = () => setDrawer(false);
  const navigation = (
    <>
      {/* The library and its folders scroll; the other pages stay at the
          bottom whatever the folders' number (page specs “侧栏”). */}
      <div className="navigation-content">
        <div className="navigation-group navigation-library">
          {api.kind === "workspace" ? (
            // The library is the folder tree's root (page specs “侧栏”).
            <LibraryFolders
              library={{
                current: isCurrent("lib"),
                count: libraryCount,
                open: openLibrary,
              }}
              onNavigate={closeDrawer}
            />
          ) : available("lib") ? (
            sectionButton("lib")
          ) : null}
        </div>
      </div>
      <div className="navigation-footer navigation-group">
        {placeSections.map((section) =>
          section === "task" && turning ? (
            // While work runs, a small turning ring before the count; it
            // opens “进行中” (page specs “侧栏”). The count is the task
            // page's own: running tasks and issues, never the panel's items
            // (what waits for you is said on the panel's chip).
            <div key={section} className="navigation-task">
              {sectionButton(section)}
              <button
                type="button"
                className="navigation-task-count"
                aria-label={
                  taskCount ? `${taskCount}，展开进行中` : "展开进行中"
                }
                onClick={() => progress.setCollapsed(false)}
              >
                <span className="progress-ring" aria-hidden="true" />
                {taskCount}
              </button>
            </div>
          ) : (
            <Fragment key={section}>{sectionButton(section)}</Fragment>
          ),
        )}
        {processingSections[0] ? (
          // One entrance; its pages are tabs of the same page (page specs
          // “整体信息架构”).
          <Button
            variant="text"
            aria-current={inProcessing ? "page" : false}
            icon={<Icon name="ext" />}
            onPress={() => {
              navigate(
                { view: processingSections[0]!, ...PROCESSING_TOP },
                { clearSource: true },
              );
              setDrawer(false);
            }}
          >
            {processingLabel}
          </Button>
        ) : null}
        {api.kind !== "query" ? (
          <Button
            variant="text"
            aria-current={isCurrent("set") ? "page" : false}
            icon={<Icon name="set" />}
            onPress={() => go("set")}
          >
            {api.kind === "maintenance" ? "高级维护" : "设置"}
          </Button>
        ) : null}
      </div>
    </>
  );
  const page =
    (api.kind !== "workspace" &&
      ["disc", "task", "web", "stats"].includes(route.section)) ||
    (api.kind === "query" && route.section === "set") ? (
      <EmptyState
        title="当前入口不提供这项操作"
        description="此入口用于查询已保存材料。发现、持久任务、浏览器操作和配置由完整工作台提供。"
        action={<Button onPress={() => go("lib")}>返回文献库</Button>}
      />
    ) : route.section === "agent" ? (
      <Agents />
    ) : route.section === "stats" ? (
      <SourceStatistics />
    ) : route.section === "web" ? (
      <Browser />
    ) : route.literature ? (
      <Reader />
    ) : route.section === "tags" ? (
      <Tags />
    ) : route.section === "snapshots" ? (
      <Snapshots />
    ) : route.section === "archive" ? (
      <Archive />
    ) : route.section === "dups" ? (
      <Duplicates />
    ) : route.section === "lib" ? (
      <Library />
    ) : route.section === "lab" ? (
      <Lab />
    ) : route.section === "gallery" ? (
      <Gallery />
    ) : route.section === "task" ? (
      <Tasks />
    ) : route.section === "ask" ? (
      <Retrieval />
    ) : route.section === "set" ? (
      api.kind === "maintenance" ? (
        <Maintenance />
      ) : (
        <Settings />
      )
    ) : route.section === "ext" ? (
      <Processing />
    ) : route.section === "syn" ? (
      <Synthesis />
    ) : route.section === "disc" ? (
      <Intake />
    ) : (
      <Insights />
    );
  // Navigating closes the navigation drawer.
  useEffect(() => {
    setDrawer(false);
  }, [route.section, route.literature]);
  // The reader page docks no sidebar: the top bar, and navigation in a drawer.
  const readerPage =
    !route.error &&
    !!route.literature &&
    !["agent", "stats", "web"].includes(route.section) &&
    !(
      (api.kind !== "workspace" &&
        ["disc", "task", "web", "stats"].includes(route.section)) ||
      (api.kind === "query" && route.section === "set")
    );
  // Leaving the reader page leaves focus mode.
  useEffect(() => {
    if (!readerPage) setReaderFocus(false);
  }, [readerPage]);
  /**
   * Spec 1.7: in focus mode the pointer resting within 8 px of the window's
   * top for 150 ms brings the top bar back over the desk; 400 ms after the
   * pointer leaves it, it folds up again.
   */
  useEffect(() => {
    if (!readerPage || !readerFocus) {
      setPeek(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined,
      shown = false;
    const set = (value: boolean, after: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        shown = value;
        setPeek(value);
      }, after);
    };
    const move = (event: PointerEvent) => {
      const bar = topBar.current?.getBoundingClientRect();
      const over = !!bar && shown && event.clientY <= bar.bottom;
      if (over) return clearTimeout(timer);
      if (event.clientY <= 8) {
        if (!shown) set(true, 150);
      } else if (shown) set(false, 400);
      else clearTimeout(timer);
    };
    window.addEventListener("pointermove", move, { passive: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", move);
    };
  }, [readerPage, readerFocus]);
  useEffect(() => saveTabs(tabs, tabsKey), [tabs, tabsKey]);
  // The order tabs were used in, for the one that follows a close (spec 1.8.3).
  const used = useRef<string[]>([]);
  useEffect(() => {
    if (route.literature)
      used.current = usedOrder(used.current, route.literature);
  }, [route.literature]);
  const tabsNow = useRef(tabs);
  tabsNow.current = tabs;
  /** Shows `next`, or the page the reader was entered from when none is left. */
  const showAfterClose = (next: string | null, force = false) => {
    const tab = tabsNow.current.find((item) => item.id === next);
    if (tab) {
      navigate(
        { literature: tab.id, reader: tab.mode ?? null, ...tab.source },
        { clearSource: true, force },
      );
    } else
      navigate(
        { view: route.section, literature: null, results: null },
        { clearSource: true, force },
      );
  };
  /**
   * Spec 1.8.3: closing never asks; a batch leaves tabs with unsaved
   * proofread edits open and says so, and offers to undo; closing the
   * current tab shows the one last used. Every close is recorded.
   */
  const closeTabs = async (kind: CloseKind, on: string) => {
    const all = tabsNow.current;
    const { closing: ids, kept } = keepUnsaved(
      kind,
      tabsToClose(all, kind, on),
      unsavedPapers,
    );
    if (!ids.length) return;
    const closing = new Set(ids),
      current = route.literature ?? null;
    // A single unsaved tab asks the editor's own question first.
    let force = false;
    if (current && closing.has(current) && kind === "one") {
      if (!(await navigationAllowed())) return;
      force = true;
    }
    const next =
      kind === "others"
        ? on
        : currentAfterClose(all, used.current, closing, current);
    const record: ClosedTabs = {
      tabs: all.flatMap((tab, index) =>
        closing.has(tab.id) ? [{ tab, index }] : [],
      ),
      current,
    };
    setClosed((records) => recordClose(records, record));
    setTabs((items) => items.filter((item) => !closing.has(item.id)));
    used.current = used.current.filter((id) => !closing.has(id));
    for (const id of ids) closeReadingState(reading, id);
    if (current !== next || (current && closing.has(current)))
      showAfterClose(next, force);
    if (ids.length > 1 || kept.length)
      notify({
        message:
          `已关闭 ${ids.length} 篇文献` +
          (kept.length ? `；${kept.length} 篇有未保存的修改，未关闭` : ""),
        action: { label: "撤销", onPress: () => reopen(record) },
        replace: "reader-tabs-closed",
      });
  };
  /** Opens the tabs of the last close again, in their places (spec 1.8.3). */
  const reopen = (which?: ClosedTabs) => {
    const record = which ?? closed.at(-1);
    if (!record) return;
    setClosed((records) => records.filter((item) => item !== record));
    setTabs((items) => reopenTabs(items, record));
    const back =
      record.current && record.tabs.some(({ tab }) => tab.id === record.current)
        ? record.current
        : (record.tabs.at(-1)?.tab.id ?? null);
    const tab = record.tabs.find((item) => item.tab.id === back)?.tab;
    if (tab)
      navigate(
        { literature: tab.id, reader: tab.mode ?? null, ...tab.source },
        { clearSource: true },
      );
  };
  const cycle = (step: 1 | -1) => {
    const next = cycleTab(tabsNow.current, route.literature ?? null, step);
    const tab = tabs.find((item) => item.id === next);
    if (tab && tab.id !== route.literature)
      showPaper(tab.id, tab.mode, tab.source, tab.title);
  };
  /** The tab's own menu (spec 1.8.3), for the tab right-clicked. */
  const tabCommands = (on: string): ReaderCommand[] => {
    const at = tabs.findIndex((tab) => tab.id === on);
    return [
      { id: "tab-close", label: "关闭", run: () => void closeTabs("one", on) },
      {
        id: "tab-close-others",
        enabled: tabs.length > 1,
        run: () => void closeTabs("others", on),
      },
      {
        id: "tab-close-right",
        enabled: at >= 0 && at < tabs.length - 1,
        run: () => void closeTabs("right", on),
      },
      { id: "tab-close-all", run: () => void closeTabs("all", on) },
      { id: "tab-reopen", enabled: closed.length > 0, run: () => reopen() },
    ];
  };
  const openTabMenu = (on: string, x: number, y: number, keyboard: boolean) =>
    setTabMenu({
      x,
      y,
      keyboard,
      label: "标签页",
      items: tabCommands(on).map((command, index) =>
        commandItem(command, index === 4 ? { divider: true } : {}),
      ),
    });
  const paperTab = (tab: PaperTab) => (
    <div
      className="paper-tab"
      key={tab.id}
      title={tab.title}
      data-selected={route.literature === tab.id || undefined}
      data-paper-tab={tab.id}
      // Spec 1.8.3: the middle button closes a tab, with no autoscroll.
      onMouseDown={(event) => {
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        void closeTabs("one", tab.id);
      }}
      onContextMenu={(event) => {
        if (event.shiftKey) return;
        event.preventDefault();
        openTabMenu(tab.id, event.clientX, event.clientY, false);
      }}
    >
      <Button
        variant="text"
        aria-current={route.literature === tab.id ? "page" : false}
        icon={<Icon name="file" />}
        onPress={() => showPaper(tab.id, tab.mode, tab.source, tab.title)}
      >
        {tab.title}
      </Button>
      <IconButton
        size="inline"
        variant="text"
        aria-label={`关闭文献 ${tab.title}`}
        icon={<Icon name="close" />}
        onPress={() => void closeTabs("one", tab.id)}
      />
    </div>
  );
  const content_ = (
    <main className="workspace-content" ref={content}>
      <PageBoundary resetKey={`${route.section}:${route.literature ?? ""}`}>
        {/* The reader stays mounted across papers: it keeps the old
            picture until the new paper can show (spec 5.1). */}
        <Suspense
          key={route.literature ? "reader" : route.section}
          fallback={
            <div className="page-recovery" role="status">
              正在打开…
            </div>
          }
        >
          {route.error ? (
            // Reading experience 9.0 “地址无效”: one page, one sentence, the
            // way back; the invalid parameters themselves are never shown.
            <section className="page-recovery page-not-found">
              <PageHeader title="未找到此页面" />
              <p>地址可能有误，或该内容已不存在。</p>
              <Button
                variant="text"
                onPress={() =>
                  navigate({
                    ...Object.fromEntries(
                      [...route.parameters.keys()].map((key) => [key, null]),
                    ),
                    view: "lib",
                  })
                }
              >
                回到文献库
              </Button>
            </section>
          ) : (
            page
          )}
        </Suspense>
      </PageBoundary>
    </main>
  );
  // Below 1180 px only the current paper's tab shows, the others in a menu;
  // below 640 px no tab shows (spec 1.3).
  const current = tabs.find((tab) => tab.id === route.literature),
    others = tabs.filter((tab) => tab.id !== route.literature),
    barLayout = topBarLayout(readerBarWidth),
    allTabs = barLayout.tabs === "all",
    noTabs = barLayout.tabs === "none";
  useLayoutEffect(() => {
    const bar = topBar.current;
    if (!bar) return;
    const measure = () => setReaderBarWidth(bar.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  // The sidebar docks beside every page but the reader's, unless the window is narrow.
  const docked = navigationOpen && !readerPage && !narrow;
  const toggleNavigation = () => {
    if (readerPage || narrow) return setDrawer(true);
    setNavigationOpen(!navigationOpen);
    preferences.write(NAVIGATION_KEY, navigationOpen ? "closed" : "open");
  };
  /** The page outside the reader, named in the top bar's first tab (page specs “顶栏”). */
  const workspaceName = taskTabs.includes(route.section)
    ? sectionLabels.task
    : (processingSections as readonly Section[]).includes(route.section)
      ? processingLabel
      : route.section === "set"
        ? api.kind === "maintenance"
          ? "高级维护"
          : "设置"
        : sectionLabels[route.section];
  const topBarElement = (
    <header
      className={`workspace-header top-bar${readerPage ? " reader-topbar" : ""}`}
      ref={topBar}
      data-tabs={allTabs ? "all" : noTabs ? "none" : "current"}
    >
      <span className="brand-mark" title="SciRetriever" aria-hidden="true">
        S
      </span>
      <IconButton
        aria-label={docked ? "收起导航" : "打开导航"}
        aria-expanded={docked}
        icon={<Icon name="sidebar" />}
        onPress={toggleNavigation}
      />
      <div className="workspace-tab" data-selected={!readerPage || undefined}>
        <Button
          variant="text"
          aria-current={readerPage ? false : "page"}
          // From a paper: back to the page it was opened from, as it was left.
          onPress={() => (readerPage ? showAfterClose(null) : undefined)}
        >
          {workspaceName}
        </Button>
      </div>
      {noTabs ? null : (
        <div
          className="workspace-tabs reader-topbar-tabs"
          role="navigation"
          aria-label="阅读标签"
        >
          {allTabs ? tabs.map(paperTab) : current ? paperTab(current) : null}
          {!allTabs && others.length ? (
            <Menu
              label={
                current
                  ? `另 ${others.length} 篇`
                  : `打开的 ${others.length} 篇`
              }
              variant="text"
              className="reader-topbar-others"
              items={[
                ...others.map((tab) => ({
                  id: tab.id,
                  label: tab.title,
                  onAction: () =>
                    showPaper(tab.id, tab.mode, tab.source, tab.title),
                })),
                // Spec 1.3: the batch closes end the menu.
                ...(current
                  ? tabCommands(current.id)
                      .filter(
                        (command) =>
                          command.id === "tab-close-others" ||
                          command.id === "tab-close-all",
                      )
                      .map((command, index) =>
                        commandItem(command, {
                          id: `${command.id}-menu`,
                          divider: index === 0,
                        }),
                      )
                  : []),
              ]}
            />
          ) : null}
        </div>
      )}
      <div className="reader-topbar-tools" ref={setReaderBar} />
      <ContextMenu
        request={tabMenu}
        onClose={() => setTabMenu(null)}
        onRetarget={(event, element) => {
          const on =
            element?.closest<HTMLElement>("[data-paper-tab]")?.dataset.paperTab;
          if (on) openTabMenu(on, event.clientX, event.clientY, false);
          else setTabMenu(null);
        }}
      />
    </header>
  );
  return (
    <ShellContext.Provider
      value={{
        selected,
        setSelected,
        openPaper,
        openPapers,
        notify,
        citationSeeds,
        expandCitations,
        takeCitationSeeds,
        lookupText,
        lookUp,
        takeLookupText,
        readerBar: readerPage ? readerBar : null,
        readerBarWidth: readerPage ? readerBarWidth : 0,
        readerFocus: readerPage && readerFocus,
        setReaderFocus,
        reading,
        tabs: {
          list: tabs,
          current: route.literature ?? null,
          show: (id) => {
            const tab = tabs.find((item) => item.id === id);
            if (tab) showPaper(tab.id, tab.mode, tab.source, tab.title);
          },
          close: (kind, on) =>
            void closeTabs(kind, on ?? route.literature ?? ""),
          reopen: () => reopen(),
          canReopen: closed.length > 0,
          cycle,
          openMenu: openTabMenu,
        },
        theme: themes.theme,
        setTheme,
        themes,
        setThemeTime: (time, value) => {
          setThemes((current) => ({ ...current, [time]: value }));
          preferences.write(THEME_TIME_KEYS[time], value);
        },
      }}
    >
      <div
        className="application-shell"
        data-reader-page={readerPage ? "" : undefined}
        data-focus={(readerPage && readerFocus) || undefined}
        data-peek={(readerPage && readerFocus && peek) || undefined}
      >
        {topBarElement}
        <div className="workspace-body">
          {/* One tree whether the sidebar is docked or not, so opening and
              closing it never remounts the page. */}
          <SplitPane
            label="导航栏宽度"
            width={width}
            collapsed={!docked}
            onWidthChange={(value) => {
              setWidth(value);
              preferences.write(
                "sciretriever:panel:navigation:v1",
                `${value}px`,
              );
            }}
            min={200}
            max={420}
            defaultWidth={244}
            side={
              docked ? (
                <aside className="navigation" aria-label="主导航">
                  {navigation}
                </aside>
              ) : null
            }
          >
            <div className="workspace-main">{content_}</div>
          </SplitPane>
        </div>
      </div>
      <Drawer
        title="导航"
        side="start"
        className="reader-navigation"
        isOpen={drawer && !docked}
        onOpenChange={setDrawer}
      >
        {navigation}
      </Drawer>
      <CommandPalette isOpen={search} onOpenChange={setSearch} />
      <FileDrop />
      <ProgressArea reader={!!route.literature && route.section !== "web"} />
    </ShellContext.Provider>
  );
}
