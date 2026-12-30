import { lazy, Suspense } from "react";
const ImportView = lazy(() => import("./features/imports/ImportView").then((module) => ({ default: module.ImportView })));
import { confirmLeave } from "./unsavedChanges";
import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { getJson, libraryCapturesUrl } from "./api";
import type { Task } from "./components/TaskCard";
import { useTaskMonitor } from "./useTaskMonitor";
import { ArchiveView, type ArchiveStatus } from "./features/system/ArchiveView";
import { LightroomView, type LightroomManifest, type LightroomManifestScope } from "./features/system/LightroomView";
import { DevelopmentView } from "./features/system/DevelopmentView";
import type { EditableSettings, SettingsStatus, SystemCapabilities } from "./features/system/types";
import { SettingsView } from "./features/system/SettingsView";
import { EquipmentView } from "./features/equipment/EquipmentView";
import type { EquipmentCatalog, EquipmentDraft, EquipmentItem, EquipmentKind } from "./features/equipment/types";
import { StatisticsView, type Statistics } from "./features/statistics/StatisticsView";
import { AnalysisView } from "./features/analysis/AnalysisView";
import type { AiPreflight, AnalysisOverview, QualityItem, QualityResponse, QualityReviewFilter, ReviewPayload, WorkItemFilter, WorkItemStatus } from "./features/analysis/types";
import type { GroupCapture, SimilarityAgeFilter, SimilarityConfidenceFilter, SimilarityGroupDetail, SimilarityGroupsResponse, SimilarityReviewFilter } from "./features/similarity/types";
import { BurstsView } from "./features/similarity/BurstsView";
import { loadGroups } from "./features/similarity/loadGroups";
import type { CaptureDetail, DetailMode, DetailOpenOptions, EditParameters, EditRecipe } from "./features/details/types";
import { adjacentCaptureIds, canNavigateDetail, captureContext, prefetchAdjacentImages, resolveDetailNavigation, type DetailNavigationScope } from "./features/details/detailNavigation";
import { CaptureDetailPanel } from "./features/details/CaptureDetailPanel";
import type { CaptureTagDimension } from "./features/details/types";
import type { Overview } from "./features/overview/types";
import type { EventsResponse, LibraryCapturesResponse, LibraryFilters, LibraryQuery, LibrarySection, PhotoExportOptions, PhotoExportResult } from "./features/library/types";
import { createAlbumActions } from "./features/library/albumActions";
import { LibraryView } from "./features/library/LibraryView";
import { AlbumProgress, loadBookmark, useAlbumProgress, type Bookmark } from "./features/library/AlbumProgress";
import { HomeView } from "./features/home/HomeView";
import { formatDate } from "./formatters";
import { navigationHash, readNavigationState, type AppView } from "./navigationState";
import { createLatestRequestGuard } from "./requestGuard";
import { initialResourceRevisions, invalidateResources, visibleResources, type PageResource, type ResourceMutation } from "./pageResources";
import { usePageResource } from "./usePageResource";
import "./styles.css";

type View = AppView;
type Theme = "light" | "dark";
const initialNavigation = readNavigationState();

type Toast = { id: number; kind: "success" | "error"; message: string; actionLabel?: string; action?: () => void };


function App() {
  const [view, setView] = useState<View>(initialNavigation.view);
  const [workbenchPhoto, setWorkbenchPhoto] = useState<number | null>(null);
  useEffect(() => { if (view !== "lightroom") setWorkbenchPhoto(null); }, [view]);
  const [showDevelopment, setShowDevelopment] = useState(() => window.localStorage.getItem("tangerine-show-development") !== "off");
  const [lastWorkspaceView, setLastWorkspaceView] = useState<View>(() => {
    const saved = window.localStorage.getItem("tangerine-last-workspace") as View | null;
    return saved && saved !== "home" ? saved : "library";
  });
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = window.localStorage.getItem("tangerine-theme");
    return saved === "dark" ? "dark" : "light";
  });
  const [libraryCaptures, setLibraryCaptures] = useState<LibraryCapturesResponse | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [libraryLoadError, setLibraryLoadError] = useState<string | null>(null);
  const [libraryLandingSection, setLibraryLandingSection] = useState<LibrarySection>(initialNavigation.librarySection);
  const [libraryOffset, setLibraryOffset] = useState(initialNavigation.libraryOffset);
  const [libraryQuery, setLibraryQuery] = useState<LibraryQuery>(initialNavigation.libraryQuery);
  const [collectionFilter, setCollectionFilter] = useState<number | null>(null);
  const [albumOffset, setAlbumOffset] = useState(0);
  const [albumPageSize, setAlbumPageSize] = useState(40);
  const [events, setEvents] = useState<EventsResponse | null>(null);
  const [quality, setQuality] = useState<QualityResponse | null>(null);
  const [qualityOffset, setQualityOffset] = useState(0);
  const [qualityPageSize, setQualityPageSize] = useState(40);
  const [qualityFilter, setQualityFilter] = useState<QualityReviewFilter>("problems");
  const [qualityWorkflowFilter, setQualityWorkflowFilter] = useState<WorkItemFilter>("open");
  const [qualitySearch, setQualitySearch] = useState("");
  const [qualityAlbumId, setQualityAlbumId] = useState("");
  const [similarityGroups, setSimilarityGroups] = useState<SimilarityGroupsResponse | null>(null);
  const [groupOffset, setGroupOffset] = useState(0);
  const [groupPageSize, setGroupPageSize] = useState(40);
  const [groupReviewFilter, setGroupReviewFilter] = useState<SimilarityReviewFilter>("pending");
  const [groupConfidenceFilter, setGroupConfidenceFilter] = useState<SimilarityConfidenceFilter>("all");
  const [groupAgeFilter, setGroupAgeFilter] = useState<SimilarityAgeFilter>("all");
  const [groupAlbumId, setGroupAlbumId] = useState("");
  const [selectedGroup, setSelectedGroup] = useState<SimilarityGroupDetail | null>(null);
  const [captureDetail, setCaptureDetail] = useState<CaptureDetail | null>(null);
  const [urlCaptureId, setUrlCaptureId] = useState<number | null>(initialNavigation.captureId);
  const [detailMode, setDetailMode] = useState<DetailMode>("browse");
  const [detailInitialImmersive, setDetailInitialImmersive] = useState(false);
  const [detailContext, setDetailContext] = useState<number[]>([]);
  const [detailNavigationScope, setDetailNavigationScope] = useState<DetailNavigationScope>("fixed");
  const [detailNavigating, setDetailNavigating] = useState(false);
  const [detailReturnCaptureId, setDetailReturnCaptureId] = useState<number | null>(null);
  const [detailReturnsToLibrary, setDetailReturnsToLibrary] = useState(false);
  const [lightroomManifest, setLightroomManifest] = useState<LightroomManifest | null>(null);
  const acceptedHash = useRef(window.location.hash);
  const [workQueueRevision, setWorkQueueRevision] = useState(0);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const libraryRequestGuard = useRef(createLatestRequestGuard());
  const resumedPage = useRef<{ query: LibraryQuery; offset: number } | null>(null);
  const albumRequestGuard = useRef(createLatestRequestGuard());
  const qualityRequestGuard = useRef(createLatestRequestGuard());
  const similarityRequestGuard = useRef(createLatestRequestGuard());
  const groupDetailGuard = useRef(createLatestRequestGuard());
  const closeGroup = () => { groupDetailGuard.current.invalidate(); setSelectedGroup(null); };
  useEffect(() => { groupDetailGuard.current.invalidate(); return () => groupDetailGuard.current.invalidate(); }, [view, groupAlbumId, libraryQuery.albumId]);
  const captureRequestSequence = useRef(0);
  const detailRequest = useRef<AbortController | null>(null);
  const detailNavigationPending = useRef<number | null>(null);
  const detailSourceKey = JSON.stringify([view, libraryQuery, libraryLandingSection, workspaceRevision]);
  const detailSourceKeyRef = useRef(detailSourceKey);
  detailSourceKeyRef.current = detailSourceKey;
  const toastSequence = useRef(0);
  const reviewQueues = useRef(new Map<number, Promise<void>>());
  const reviewVersions = useRef(new Map<number, number>());
  const reviewAggregateTimer = useRef<number | null>(null);

  const [resourceRevisions, setResourceRevisions] = useState(initialResourceRevisions);
  const [readRetry, setReadRetry] = useState(0);
  const [readErrors, setReadErrors] = useState<Record<string, string>>({});
  const reportReadError = useCallback((url: string, message: string | null) => {
    setReadErrors((current) => {
      if ((current[url] ?? null) === message) return current;
      const next = { ...current };
      if (message === null) delete next[url]; else next[url] = message;
      return next;
    });
  }, []);
  const activeAlbumContext = view === "library" ? Boolean(libraryQuery.albumId && libraryQuery.albumId !== "__unassigned__")
    : view === "bursts" ? Boolean(groupAlbumId) : view === "analysis" ? Boolean(qualityAlbumId) : false;
  const visible = visibleResources(view, activeAlbumContext, libraryLandingSection);
  const resourceKey = (name: PageResource) => `${view}:${resourceRevisions[name]}:${readRetry}`;
  const [overview] = usePageResource<Overview>("/api/overview", visible.has("overview"), resourceKey("overview"), reportReadError);
  const [libraryFilters] = usePageResource<LibraryFilters>("/api/library/filters", visible.has("filters"), resourceKey("filters"), reportReadError);
  const [analysis] = usePageResource<AnalysisOverview>("/api/analysis/overview", visible.has("analysis"), resourceKey("analysis"), reportReadError);
  const [aiPreflight] = usePageResource<AiPreflight>("/api/ai/preflight", visible.has("preflight"), resourceKey("preflight"), reportReadError);
  const [statistics] = usePageResource<Statistics>("/api/statistics", visible.has("statistics"), resourceKey("statistics"), reportReadError);
  const [equipment, setEquipment] = usePageResource<EquipmentCatalog>("/api/equipment", visible.has("equipment"), resourceKey("equipment"), reportReadError);
  const [archive, setArchive] = usePageResource<ArchiveStatus>("/api/archive/status", visible.has("archive"), resourceKey("archive"), reportReadError);
  const [activeLibraryBaseline, setActiveLibraryBaseline] = usePageResource<ArchiveStatus>("/api/active-library/baseline/status", visible.has("activeBaseline"), resourceKey("activeBaseline"), reportReadError);
  const [capabilities] = usePageResource<SystemCapabilities>("/api/system/capabilities", visible.has("capabilities"), resourceKey("capabilities"), reportReadError);
  const [settingsStatus, setSettingsStatus] = usePageResource<SettingsStatus>("/api/settings", visible.has("settings"), resourceKey("settings"), reportReadError);
  const [homePhotos] = usePageResource<LibraryCapturesResponse>("/api/library/captures?limit=8&offset=0&sort=newest",
    visible.has("homePhotos"), resourceKey("homePhotos"), reportReadError);
  const [similaritySummary] = usePageResource<SimilarityGroupsResponse>("/api/similarity-groups?limit=1&offset=0&review_filter=all",
    visible.has("similaritySummary"), resourceKey("similaritySummary"), reportReadError);
  const [qualitySummary] = usePageResource<QualityResponse>("/api/quality?limit=1&offset=0&review_filter=all&workflow_filter=all",
    visible.has("qualitySummary"), resourceKey("qualitySummary"), reportReadError);
  const invalidate = useCallback((mutation: ResourceMutation) => {
    setResourceRevisions((current) => invalidateResources(current, mutation));
  }, []);
  const progressAlbum = view === "library" && /^[1-9]\d*$/.test(libraryQuery.albumId) ? libraryQuery.albumId : "";
  const selection = useAlbumProgress(progressAlbum, workspaceRevision);
  const [resuming, setResuming] = useState(false);
  const resumeRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    setResuming(false);
    return () => { resumeRequest.current?.abort(); };
  }, [detailSourceKey, libraryOffset, selectedGroup?.id]);
  const libraryEnabled = visible.has("library");
  const albumsEnabled = visible.has("albums");
  const qualityEnabled = visible.has("quality");
  const similarityEnabled = visible.has("similarity");

  const pushToast = useCallback((kind: Toast["kind"], message: string, actionLabel?: string, action?: () => void) => {
    const id = ++toastSequence.current;
    setToasts((current) => [...current.slice(-3), { id, kind, message, actionLabel, action }]);
    window.setTimeout(
      () => setToasts((current) => current.filter((toast) => toast.id !== id)),
      kind === "error" ? 6000 : action ? 8000 : 2400,
    );
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    window.localStorage.setItem("tangerine-theme", theme);
  }, [theme]);
  useEffect(() => {
    if (view === "home") return;
    setLastWorkspaceView(view);
    window.localStorage.setItem("tangerine-last-workspace", view);
  }, [view]);
  useEffect(() => {
    const hash = navigationHash({ view, librarySection: libraryLandingSection, libraryOffset, libraryQuery, captureId: urlCaptureId });
    acceptedHash.current = hash;
    if (window.location.hash === hash) return;
    const previous = readNavigationState();
    if (previous.view !== view || (urlCaptureId !== null && previous.captureId !== urlCaptureId)) {
      window.history.pushState(null, "", hash);
    } else {
      window.history.replaceState(null, "", hash);
    }
  }, [libraryLandingSection, libraryOffset, libraryQuery, urlCaptureId, view]);
  useEffect(() => {
    const applyNavigation = () => {
      const navigation = readNavigationState();
      const requestSequence = ++captureRequestSequence.current;
      detailRequest.current?.abort();
      const controller = new AbortController();
      detailRequest.current = controller;
      detailNavigationPending.current = null;
      setDetailNavigating(false);
      setDetailContext([]);
      setDetailNavigationScope(navigation.view === "library" ? "library" : "fixed");
      setDetailInitialImmersive(false);
      setDetailReturnsToLibrary(navigation.view === "library");
      setDetailReturnCaptureId(null);
      setView(navigation.view);
      setLibraryLandingSection(navigation.librarySection);
      setLibraryOffset(navigation.libraryOffset);
      setLibraryQuery(navigation.libraryQuery);
      setUrlCaptureId(navigation.captureId);
      if (!navigation.captureId) {
        setCaptureDetail(null);
        return;
      }
      void getJson<CaptureDetail>(`/api/captures/${navigation.captureId}`, { signal: controller.signal, cache: "no-store" })
        .then((detail) => {
          if (requestSequence !== captureRequestSequence.current) return;
          setCaptureDetail(detail);
          setDetailMode(navigation.view === "bursts" ? "select" : navigation.view === "analysis" ? "analyze" : "browse");
        })
        .catch((reason: Error) => {
          if (requestSequence !== captureRequestSequence.current) return;
          setError(reason.message);
          setCaptureDetail(null);
          setUrlCaptureId(null);
        });
    };
    if (initialNavigation.captureId) applyNavigation();
    const onHashChange = () => {
      if (window.location.hash === acceptedHash.current) return;
      if (!confirmLeave()) { window.history.pushState(null, "", acceptedHash.current); return; }
      applyNavigation();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => { window.removeEventListener("hashchange", onHashChange); detailRequest.current?.abort(); };
  }, []);
  useEffect(() => {
    if (view === "bursts") return;
    setSelectedGroup(null);
    setGroupAlbumId("");
  }, [view]);

  const refreshLibrary = useCallback(async (mutation: ResourceMutation = "catalog") => {
    setWorkspaceRevision((current) => current + 1);
    invalidate(mutation);
  }, [invalidate]);

  const refreshAfterTask = useCallback(async () => {
    await refreshLibrary("task");
    setWorkQueueRevision((current) => current + 1);
  }, [refreshLibrary]);

  const { task, acceptTask, syncTask } = useTaskMonitor(refreshAfterTask, reportReadError);

  useEffect(() => {
    const restored = resumedPage.current;
    resumedPage.current = null;
    if (!libraryEnabled) { setLibraryCaptures(null); setLibraryLoading(true); return; }
    // Resume already loaded this exact page, including its current folded covers.
    if (restored?.query === libraryQuery && restored.offset === libraryOffset) return;
    const controller = new AbortController();
    const requestToken = libraryRequestGuard.current.begin();
    setLibraryLoading(true);
    setLibraryLoadError(null);
    // The search field already debounces its draft. Page changes must start now.
    getJson<LibraryCapturesResponse>(libraryCapturesUrl(libraryQuery, libraryOffset), { signal: controller.signal })
      .then((result) => { if (libraryRequestGuard.current.isCurrent(requestToken)) setLibraryCaptures(result); })
      .catch((reason: Error) => { if (reason.name !== "AbortError" && libraryRequestGuard.current.isCurrent(requestToken)) setLibraryLoadError(reason.message); })
      .finally(() => { if (libraryRequestGuard.current.isCurrent(requestToken)) setLibraryLoading(false); });
    return () => { libraryRequestGuard.current.invalidate(); controller.abort(); };
  }, [libraryOffset, libraryQuery, libraryEnabled, resourceRevisions.library, readRetry]);

  useEffect(() => {
    if (!albumsEnabled) { setEvents(null); return; }
    reportReadError("albums", null);
    const controller = new AbortController();
    const requestToken = albumRequestGuard.current.begin();
    const filter = collectionFilter == null ? "" : "&collection_id=" + collectionFilter;
    getJson<EventsResponse>(`/api/albums?limit=${albumPageSize}&offset=${albumOffset}${filter}`, { signal: controller.signal })
      .then((result) => { if (albumRequestGuard.current.isCurrent(requestToken)) setEvents(result); })
      .catch((reason: Error) => { if (reason.name !== "AbortError" && albumRequestGuard.current.isCurrent(requestToken)) reportReadError("albums", reason.message); });
    return () => { albumRequestGuard.current.invalidate(); controller.abort(); reportReadError("albums", null); };
  }, [albumOffset, albumPageSize, albumsEnabled, collectionFilter, resourceRevisions.albums, readRetry]);

  useEffect(() => {
    if (!qualityEnabled) { setQuality(null); return; }
    reportReadError("quality", null);
    const controller = new AbortController();
    const requestToken = qualityRequestGuard.current.begin();
    const timer = window.setTimeout(() => {
      const parameters = new URLSearchParams({ limit: String(qualityPageSize), offset: String(qualityOffset), review_filter: qualityFilter, workflow_filter: qualityWorkflowFilter });
      if (qualitySearch.trim()) parameters.set("search", qualitySearch.trim());
      if (qualityAlbumId) parameters.set("album_id", qualityAlbumId);
      getJson<QualityResponse>(`/api/quality?${parameters}`, { signal: controller.signal })
        .then((result) => { if (qualityRequestGuard.current.isCurrent(requestToken)) setQuality(result); })
        .catch((reason: Error) => { if (reason.name !== "AbortError" && qualityRequestGuard.current.isCurrent(requestToken)) reportReadError("quality", reason.message); });
    }, qualitySearch ? 250 : 0);
    return () => { qualityRequestGuard.current.invalidate(); window.clearTimeout(timer); controller.abort(); reportReadError("quality", null); };
  }, [qualityAlbumId, qualityFilter, qualityOffset, qualityPageSize, qualitySearch, qualityWorkflowFilter, qualityEnabled, resourceRevisions.quality, readRetry]);

  useEffect(() => {
    if (!similarityEnabled) { setSimilarityGroups(null); return; }
    reportReadError("similarity", null);
    const cancel = loadGroups({ limit: groupPageSize, offset: groupOffset, reviewFilter: groupReviewFilter,
      albumId: groupAlbumId, confidenceFilter: groupConfidenceFilter, ageFilter: groupAgeFilter },
      similarityRequestGuard.current, setSimilarityGroups, (message) => reportReadError("similarity", message));
    return () => { cancel(); reportReadError("similarity", null); };
  }, [groupAgeFilter, groupAlbumId, groupConfidenceFilter, groupOffset, groupPageSize, groupReviewFilter, similarityEnabled, resourceRevisions.similarity, readRetry]);

  const startScan = async (albumId?: number) => {
    if (!albumId) return;
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ album_id: albumId }),
      }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const cancelTask = async () => {
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/tasks/current/cancel", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const startVisual = async () => {
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/visual/analyze", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const startQuality = async () => {
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/quality/analyze", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const startDetailBackfill = async () => {
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/detail-data/backfill", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const resumeDetailBackfill = async () => {
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/detail-data/backfill/resume", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const startAi = async (mode: "benchmark" | "recommended", limit: number) => {
    if (mode === "recommended" && !window.confirm(`将分析最多 ${limit} 张推荐照片。任务可暂停、继续和取消，确认现在加载本地模型吗？`)) return;
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/ai/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, limit }),
      }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const pauseAi = async () => {
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/ai/runs/current/pause", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const pauseTask = async () => {
    if (!task?.stage.startsWith("detail-")) {
      await pauseAi();
      return;
    }
    setError(null);
    try {
      acceptTask(await getJson<Task>("/api/detail-data/backfill/pause", { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const resumeAi = async (runId: number) => {
    setError(null);
    try {
      acceptTask(await getJson<Task>(`/api/ai/runs/${runId}/resume`, { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const retryAiFailures = async (runId: number) => {
    setError(null);
    try {
      acceptTask(await getJson<Task>(`/api/ai/runs/${runId}/retry-failures`, { method: "POST" }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const applyReview = useCallback((captureId: number, review: ReviewPayload) => {
    const patchQuality = (item: QualityItem) => item.capture_id === captureId ? {
      ...item,
      user_rating: review.user_rating,
      user_pick: Number(review.user_pick),
      user_reject: Number(review.user_reject),
      user_note: review.user_note,
      selection_reasons: review.selection_reasons ?? item.selection_reasons,
    } : item;
    const patchGroup = (item: GroupCapture) => item.capture_id === captureId ? {
      ...item,
      user_rating: review.user_rating,
      user_pick: Number(review.user_pick),
      user_reject: Number(review.user_reject),
      user_note: review.user_note,
      selection_reasons: review.selection_reasons ?? item.selection_reasons,
    } : item;
    setQuality((current) => current ? { ...current, items: current.items.map(patchQuality) } : current);
    setSelectedGroup((current) => current ? { ...current, items: current.items.map(patchGroup) } : current);
    setLibraryCaptures((current) => current ? {
      ...current,
      items: current.items.map((item) => item.id === captureId ? {
        ...item,
        user_rating: review.user_rating,
        user_pick: Number(review.user_pick),
        user_reject: Number(review.user_reject),
        user_note: review.user_note,
      } : item),
    } : current);
    setCaptureDetail((current) => current && current.id === captureId ? {
      ...current,
      user_rating: review.user_rating,
      user_pick: Number(review.user_pick),
      user_reject: Number(review.user_reject),
      user_note: review.user_note,
      selection_reasons: review.selection_reasons ?? current.selection_reasons,
    } : current);
  }, []);

  useEffect(() => () => {
    if (reviewAggregateTimer.current != null) window.clearTimeout(reviewAggregateTimer.current);
  }, []);

  const scheduleReviewAggregateRefresh = () => {
    if (reviewAggregateTimer.current != null) window.clearTimeout(reviewAggregateTimer.current);
    reviewAggregateTimer.current = window.setTimeout(() => invalidate("review"), 250);
  };

  const syncAnalysisSubjectTags = async () => {
    setError(null);
    try {
      const result = await getJson<{ synchronized_captures: number; tag_links: number }>("/api/analysis/subject-tags/sync", { method: "POST" });
      await refreshLibrary("tags");
      pushToast("success", `已从 ${result.synchronized_captures} 条现有结果同步 ${result.tag_links} 个分析题材标签`);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const clearAnalysisSubjectTags = async () => {
    if (!window.confirm("只会清除模型生成的题材标签，人工与导入标签不受影响；之后可从已有模型结果重新同步。确认继续吗？")) return;
    setError(null);
    try {
      const result = await getJson<{ removed_links: number }>("/api/analysis/subject-tags", { method: "DELETE" });
      await refreshLibrary("tags");
      pushToast("success", `已清除 ${result.removed_links} 个分析题材标签，可随时重新同步`);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const saveReview = async (captureId: number, review: ReviewPayload) => {
    applyReview(captureId, review);
    setSimilarityGroups((current) => {
      if (!current || !selectedGroup?.items.some((item) => item.capture_id === captureId)) return current;
      const pickCount = selectedGroup.items.reduce((total, item) => total + Number(
        item.capture_id === captureId ? review.user_pick : Boolean(item.user_pick),
      ), 0);
      const rejectCount = selectedGroup.items.reduce((total, item) => total + Number(
        item.capture_id === captureId ? review.user_reject : Boolean(item.user_reject),
      ), 0);
      const status = pickCount
        ? "picked" as const
        : rejectCount >= selectedGroup.items.length ? "skipped" as const : "pending" as const;
      const before = current.items.find((item) => item.id === selectedGroup.id);
      const pendingDelta = before
        ? Number(status === "pending") - Number(before.review_status === "pending")
        : 0;
      return {
        ...current,
        pending_count: current.pending_count + pendingDelta,
        items: current.items.map((item) => item.id === selectedGroup.id
          ? { ...item, pick_count: pickCount, reject_count: rejectCount, review_status: status }
          : item),
      };
    });
    const version = (reviewVersions.current.get(captureId) ?? 0) + 1;
    reviewVersions.current.set(captureId, version);
    const previousRequest = reviewQueues.current.get(captureId) ?? Promise.resolve();
    const request = previousRequest.catch(() => undefined).then(async () => {
      try {
        await getJson(`/api/reviews/${captureId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...review,
            selection_session_id: selectedGroup?.items.some((item) => item.capture_id === captureId)
              ? selectedGroup.selection_session_id
              : undefined,
          }),
        });
        if (reviewVersions.current.get(captureId) === version) {
          pushToast("success", "已保存评价");
          scheduleReviewAggregateRefresh();
        }
      } catch (reason) {
        if (reviewVersions.current.get(captureId) === version) {
          pushToast("error", `保存失败：${(reason as Error).message}`);
          // The current detail and comparison stay open across a library refresh.
          // Reconcile optimistic stars with the actual saved review on rejection.
          try {
            const saved = await getJson<CaptureDetail>(`/api/captures/${captureId}`, { cache: "no-store" });
            if (reviewVersions.current.get(captureId) === version) {
              applyReview(captureId, {
                user_rating: saved.user_rating, user_pick: Boolean(saved.user_pick),
                user_reject: Boolean(saved.user_reject), user_note: saved.user_note,
                selection_reasons: saved.selection_reasons,
              });
            }
          } catch { /* Keep the original write error visible. */ }
          await refreshLibrary("review");
        }
      }
    });
    reviewQueues.current.set(captureId, request);
    void request.finally(() => {
      if (reviewQueues.current.get(captureId) === request) reviewQueues.current.delete(captureId);
    });
  };

  const saveAiReview = async (analysisId: number, verdict: "accurate" | "partial" | "inaccurate" | null, note: string | null) => {
    setError(null);
    try {
      const saved = await getJson<{ user_verdict: "accurate" | "partial" | "inaccurate" | null; user_note: string | null; reviewed_at: string | null }>(`/api/ai/analyses/${analysisId}/review`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_verdict: verdict, user_note: note }),
      });
      setCaptureDetail((current) => current ? {
        ...current,
        ai_analyses: current.ai_analyses.map((item) => item.id === analysisId ? { ...item, ...saved } : item),
      } : current);
      setWorkQueueRevision((current) => current + 1);
      invalidate("aiReview");
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    }
  };

  const openGroup = async (groupId: number) => {
    const token = groupDetailGuard.current.begin();
    setError(null);
    try {
      const group = await getJson<SimilarityGroupDetail>(`/api/similarity-groups/${groupId}`);
      if (!groupDetailGuard.current.isCurrent(token)) return;
      const pending = !group.items.some((item) => Boolean(item.user_pick))
        && group.items.some((item) => !item.user_reject);
      if (!pending) {
        setSelectedGroup(group);
        return;
      }
      const session = await getJson<{ id: number }>(
        `/api/similarity-groups/${groupId}/selection-session`, { method: "POST" },
      );
      if (groupDetailGuard.current.isCurrent(token)) setSelectedGroup({ ...group, selection_session_id: session.id });
    } catch (reason) {
      if (groupDetailGuard.current.isCurrent(token)) setError((reason as Error).message);
    }
  };

  const saveCaptureTags = async (
    captureId: number,
    tags: Array<{ dimension: CaptureTagDimension; name: string }>,
  ) => {
    setError(null);
    try {
      const saved = await getJson<Pick<CaptureDetail, "tags">>(`/api/captures/${captureId}/tags`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags }),
      });
      setCaptureDetail((current) => current && current.id === captureId ? { ...current, tags: saved.tags } : current);
      invalidate("tags");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const saveEditRecipe = async (
    captureId: number,
    parameters: EditParameters,
    status: EditRecipe["status"],
    sourceAnalysisId: number | null,
    note: string | null,
  ) => {
    setError(null);
    try {
      const saved = await getJson<EditRecipe>(`/api/captures/${captureId}/edit-recipe`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parameters, status, source_analysis_id: sourceAnalysisId, note }),
      });
      setCaptureDetail((current) => current && current.id === captureId ? { ...current, edit_recipes: [saved, ...current.edit_recipes].slice(0, 10) } : current);
      invalidate("editing");
      pushToast("success", status === "accepted" ? "已标记采用参数方案" : status === "dismissed" ? "已记录暂不采用" : "已保存参数草稿");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const restoreEditRecipe = async (captureId: number, revisionId: number) => {
    setError(null);
    try {
      const restored = await getJson<EditRecipe>(`/api/captures/${captureId}/edit-recipe/${revisionId}/restore`, { method: "POST" });
      setCaptureDetail((current) => current && current.id === captureId ? { ...current, edit_recipes: [restored, ...current.edit_recipes].slice(0, 10) } : current);
      invalidate("editing");
      pushToast("success", `已从版本 ${revisionId} 恢复为新草稿`);
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const batchTagCaptures = async (
    captureIds: number[],
    dimension: CaptureTagDimension,
    name: string,
    action: "add" | "remove",
  ) => {
    setError(null);
    try {
      const saved = await getJson<{ affected_count: number }>("/api/captures/tags/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capture_ids: captureIds, dimension, name, action }),
      });
      await refreshLibrary("tags");
      pushToast("success", `${action === "add" ? "已标记" : "已移除"} ${saved.affected_count} 张照片`);
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const saveWorkItem = async (
    sourceKind: "quality" | "ai",
    subjectId: number,
    status: Exclude<WorkItemStatus, "new" | "reappeared">,
  ) => {
    setError(null);
    try {
      await getJson(`/api/work-items/${sourceKind}/${subjectId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, ...(status === "snoozed" ? { snooze_days: 7 } : {}) }),
      });
      setWorkQueueRevision((current) => current + 1);
      invalidate("workQueue");
      pushToast("success", status === "snoozed" ? "已推迟 7 天" : "待办状态已更新");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const saveWorkItems = async (
    sourceKind: "quality" | "ai",
    subjectIds: number[],
    status: Exclude<WorkItemStatus, "new" | "reappeared">,
  ) => {
    setError(null);
    try {
      const result = await getJson<{ affected_count: number }>("/api/work-items/batch", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_kind: sourceKind, subject_ids: subjectIds, status, ...(status === "snoozed" ? { snooze_days: 7 } : {}) }),
      });
      setWorkQueueRevision((current) => current + 1);
      invalidate("workQueue");
      pushToast("success", `已更新 ${result.affected_count} 项待办`);
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const batchReviewCaptures = async (
    captureIds: number[],
    rating: number | null,
    selection: "picked" | "rejected" | "clear" | null,
  ) => {
    setError(null);
    try {
      const saved = await getJson<{ affected_count: number }>("/api/reviews/batch", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capture_ids: captureIds, rating, selection }),
      });
      await refreshLibrary("review");
      pushToast("success", `已更新 ${saved.affected_count} 张照片的评价`);
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const restoreGroupingRevision = async (revisionId: number, useBefore = false) => {
    setError(null);
    try {
      await getJson(`/api/similarity-group-revisions/${revisionId}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ use_before: useBefore }),
      });
      setSelectedGroup(null);
      await refreshLibrary("grouping");
      pushToast("success", useBefore ? "已撤销本次分组调整" : "已恢复所选分组版本");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const editGrouping = async (captureId: number, action: "exclude" | "split_before" | "auto") => {
    setError(null);
    try {
      const result = await getJson<{ revision_id?: number }>(`/api/captures/${captureId}/similarity-override`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      setSelectedGroup(null);
      await refreshLibrary("grouping");
      if (result.revision_id) pushToast("success", action === "auto" ? "已恢复自动识别" : "分组已更新", "撤销", () => void restoreGroupingRevision(result.revision_id!, true));
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const saveGrouping = async (groupId: number, groups: number[][], excludedIds: number[]) => {
    setError(null);
    try {
      const result = await getJson<{ revision_id: number; group_ids: number[] }>("/api/similarity-groups/manual", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_group_id: groupId, groups, excluded_ids: excludedIds }),
      });
      setGroupOffset(0);
      await refreshLibrary("grouping");
      if (result.group_ids[0]) {
        setSelectedGroup(await getJson<SimilarityGroupDetail>(`/api/similarity-groups/${result.group_ids[0]}`));
      } else {
        setSelectedGroup(null);
      }
      const groupLabel = result.group_ids.length ? `已保存为 ${result.group_ids.length} 个相似组，正在显示第一组` : "照片已作为普通单张移出相似组";
      pushToast("success", groupLabel, "撤销", () => void restoreGroupingRevision(result.revision_id, true));
      return result;
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const openLibraryWith = (changes: Partial<LibraryQuery>) => {
    setLibraryLandingSection("photos");
    setLibraryOffset(0);
    setLibraryCaptures(null);
    setLibraryQuery((current) => ({ ...current, albumId: "", category: "", camera: "", lens: "", rating: "", selection: "", quality: "", tagSubject: "", tagStatus: "", tagProblem: "", tagLocation: "", selectionReason: "", modelProblem: "", reviewCondition: "", dateFrom: "", dateTo: "", search: "", ...changes }));
    setView("library");
  };

  const resumeAlbum = async (mark: Bookmark) => {
    if (mark.query.albumId !== progressAlbum || resuming || !confirmLeave()) return;
    const sequence = ++captureRequestSequence.current;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = resumeRequest.current = controller;
    const current = () => !controller.signal.aborted && sequence === captureRequestSequence.current;
    setResuming(true);
    try {
      await reviewQueues.current.get(mark.id);
      if (!current()) return;
      const { page, context, detail } = await loadBookmark(mark, controller.signal);
      if (!current()) return;
      libraryRequestGuard.current.invalidate();
      if (libraryQuery !== mark.query || libraryOffset !== page.offset) {
        resumedPage.current = { query: mark.query, offset: page.offset };
      }
      setLibraryQuery(mark.query);
      setLibraryOffset(page.offset);
      setLibraryCaptures(page);
      setLibraryLoadError(null);
      setLibraryLoading(false);
      if (!detail) {
        pushToast("error", page.count
          ? "上次的照片已移出或不再符合筛选，已返回上次浏览的附近页。"
          : "上次的筛选已无匹配照片，可清除筛选后继续。");
        return;
      }
      setDetailReturnCaptureId(null);
      setCaptureDetail(detail);
      setUrlCaptureId(detail.id);
      setDetailMode("browse");
      setDetailInitialImmersive(true);
      setDetailNavigationScope("library");
      setDetailReturnsToLibrary(true);
      setDetailContext(context);
    } catch (reason) {
      if (current()) pushToast("error", "无法继续选片，已保留进度。" + (reason as Error).message);
    } finally {
      if (resumeRequest.current === controller) {
        resumeRequest.current = null;
        setResuming(false);
      }
    }
  };

  const openCapture = async (captureId: number, context?: number[], mode?: DetailMode, options: DetailOpenOptions = {}) => {
    const requestSequence = ++captureRequestSequence.current;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    detailNavigationPending.current = null;
    setDetailNavigating(false);
    const sourceKey = detailSourceKeyRef.current;
    const isCurrent = () => requestSequence === captureRequestSequence.current && sourceKey === detailSourceKeyRef.current && !controller.signal.aborted;
    setError(null);
    try {
      // Wait for an optimistic rating write before reading the authoritative detail.
      await reviewQueues.current.get(captureId);
      if (!isCurrent()) return;
      const detail = await getJson<CaptureDetail>(`/api/captures/${captureId}`, { signal: controller.signal, cache: "no-store" });
      if (!isCurrent()) return;
      setCaptureDetail(detail);
      setUrlCaptureId(captureId);
      setDetailMode(mode ?? (view === "bursts" ? "select" : view === "analysis" ? "analyze" : "browse"));
      setDetailInitialImmersive(options.immersive ?? false);
      setDetailNavigationScope(options.navigation ?? "fixed");
      setDetailReturnsToLibrary(view === "library" && options.navigation === "library");
      setDetailReturnCaptureId(null);
      setDetailContext(context ?? []);
    } catch (reason) {
      if (!isCurrent()) return;
      setError((reason as Error).message);
    }
  };

  // Deep links restore a page context only if the requested photo is actually on it.
  useEffect(() => {
    if (detailNavigationScope !== "library" || !captureDetail || detailContext.length || !libraryCaptures || libraryCaptures.offset !== libraryOffset) return;
    const context = captureContext(libraryCaptures.items);
    if (context.includes(captureDetail.id)) setDetailContext(context);
  }, [captureDetail?.id, detailContext, detailNavigationScope, libraryCaptures, libraryOffset]);

  useEffect(() => {
    if (!captureDetail) return;
    return prefetchAdjacentImages(adjacentCaptureIds(captureDetail.id, detailContext));
  }, [captureDetail?.id, detailContext]);

  useEffect(() => {
    if (detailReturnCaptureId == null || captureDetail || view !== "library") return;
    const frame = window.requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-capture-id="${detailReturnCaptureId}"]`);
      if (card) {
        card.scrollIntoView({ block: "center", inline: "nearest" });
        card.focus({ preventScroll: true });
      }
      setDetailReturnCaptureId(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [captureDetail, detailReturnCaptureId, libraryCaptures, view]);

  const closeCaptureDetail = () => {
    if (!confirmLeave()) return false;
    captureRequestSequence.current += 1;
    detailRequest.current?.abort();
    detailNavigationPending.current = null;
    setDetailNavigating(false);
    if (detailReturnsToLibrary && captureDetail) {
      const cover = libraryCaptures?.items.find(item => item.selection_capture_ids.includes(captureDetail.id));
      setDetailReturnCaptureId(cover?.id ?? captureDetail.id);
    }
    setCaptureDetail(null);
    setUrlCaptureId(null);
    setDetailContext([]);
    return true;
  };

  const navigateDetail = async (direction: 1 | -1) => {
    if (!captureDetail || detailNavigationPending.current != null) return;
    if (!canNavigateDetail(captureDetail.id, detailContext, detailNavigationScope, libraryCaptures, direction)) return;
    if (!confirmLeave()) return;
    const requestSequence = ++captureRequestSequence.current;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    detailNavigationPending.current = requestSequence;
    setDetailNavigating(true);
    const sourceKey = detailSourceKeyRef.current;
    const isCurrent = () => requestSequence === captureRequestSequence.current && sourceKey === detailSourceKeyRef.current && !controller.signal.aborted;
    try {
      const result = await resolveDetailNavigation({
        id: captureDetail.id, context: detailContext, scope: detailNavigationScope,
        page: libraryCaptures, direction, isCurrent,
        loadPage: (offset) => getJson<LibraryCapturesResponse>(libraryCapturesUrl(libraryQuery, offset), { signal: controller.signal }),
        loadCapture: async (id) => {
          await reviewQueues.current.get(id);
          if (!isCurrent()) throw new DOMException("Navigation cancelled", "AbortError");
          return getJson<CaptureDetail>(`/api/captures/${id}`, { signal: controller.signal, cache: "no-store" });
        },
      });
      if (!result || !isCurrent()) return;
      if (result.page) {
        libraryRequestGuard.current.invalidate();
        setLibraryCaptures(result.page);
        setLibraryOffset(result.page.offset);
      }
      setDetailContext(result.context);
      setCaptureDetail(result.detail);
      setUrlCaptureId(result.id);
    } catch (reason) {
      if (isCurrent()) pushToast("error", (reason as Error).message);
    } finally {
      if (detailNavigationPending.current === requestSequence) {
        detailNavigationPending.current = null;
        setDetailNavigating(false);
      }
    }
  };

  const createBaseline = async () => {
    if (!window.confirm("建立新的原片逻辑基线？这只记录当前索引，不读取、复制或修改照片。")) return;
    setError(null);
    try {
      await getJson("/api/archive/baselines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setArchive(await getJson<ArchiveStatus>("/api/archive/status"));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const createActiveBaseline = async () => {
    if (!window.confirm("为当前活动图库建立新的逻辑基线？这不会读取文件内容或修改照片。")) return;
    setError(null);
    try {
      await getJson("/api/active-library/baselines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setActiveLibraryBaseline(await getJson<ArchiveStatus>("/api/active-library/baseline/status"));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const checkIntegrity = async (scope: "archive" | "active") => {
    setError(null);
    try {
      const result = await getJson<ArchiveStatus>(`/api/integrity/check/${scope}`, { method: "POST" });
      if (scope === "archive") setArchive(result);
      else setActiveLibraryBaseline(result);
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const { updateEvent, createAlbum, createAlbumType, deleteAlbumType, renameAlbumType, assignToAlbum } = createAlbumActions({
    setError, setEvents, setAlbumOffset, invalidate, refreshLibrary, pushToast,
  });

  const generateManifest = async (scope: LightroomManifestScope, albumId?: number) => {
    setError(null);
    try {
      setLightroomManifest(await getJson<LightroomManifest>("/api/lightroom/manifest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope, album_id: albumId ?? null }) }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const saveSettings = async (next: EditableSettings) => {
    setError(null);
    try {
      const result = await getJson<SettingsStatus>("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      setSettingsStatus(result);
      pushToast("success", "配置已保存，重启应用后生效");
      return result;
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const changeEquipmentOwnership = async (kind: "camera" | "lens" | "accessory", key: string, owned: boolean) => {
    setError(null);
    try {
      const result = await getJson<EquipmentCatalog>("/api/equipment/ownership", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, key, owned }),
      });
      setEquipment(result);
      pushToast("success", owned ? "已加入我的设备" : "已标记为未拥有");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const saveEquipmentItem = async (draft: EquipmentDraft) => {
    setError(null);
    try {
      const payload = {
        ...draft,
        filter_thread_mm: draft.filter_thread_mm ? Number(draft.filter_thread_mm) : null,
        thread_mm: draft.thread_mm ? Number(draft.thread_mm) : null,
      };
      const result = await getJson<EquipmentCatalog>("/api/equipment/items", {
        method: draft.key ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      setEquipment(result);
      pushToast("success", draft.key ? "设备信息已更新" : "设备已添加");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const deleteEquipmentItem = async (kind: EquipmentKind, item: EquipmentItem) => {
    setError(null);
    try {
      const result = await getJson<EquipmentCatalog>("/api/equipment/items", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, key: item.inventory_key }),
      });
      setEquipment(result);
      pushToast("success", "设备已从管理清单移除");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const changeEquipmentVisibility = async (kind: EquipmentKind, item: EquipmentItem, visible: boolean) => {
    setError(null);
    try {
      const result = await getJson<EquipmentCatalog>("/api/equipment/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, key: item.inventory_key, visible }),
      });
      setEquipment(result);
      pushToast("success", visible ? "设备已恢复显示" : "设备已隐藏，可在页面底部恢复");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const exportPhotos = async (captureIds: number[], options: PhotoExportOptions) => {
    setError(null);
    try {
      return await getJson<PhotoExportResult>("/api/exports/photos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          capture_ids: captureIds,
          max_edge: options.maxEdge,
          quality: 90,
          include_jpeg: options.includeJpeg,
          include_raw: options.includeRaw,
          original_jpeg: options.originalJpeg,
        }),
      });
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const requestView = (nextView: View) => {
    if (nextView !== view && !confirmLeave()) return false;
    setView(nextView);
    return true;
  };

  const saveIntegrityInvestigation = async (
    scope: "archive" | "active",
    relativePath: string,
    status: "pending" | "confirmed" | "ignored" | "snoozed" | "resolved",
  ) => {
    setError(null);
    try {
      await getJson("/api/integrity/investigations", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, relative_path: relativePath, status, ...(status === "snoozed" ? { snooze_days: 7 } : {}) }),
      });
      invalidate("integrity");
      pushToast("success", status === "snoozed" ? "完整性差异已推迟 7 天" : "调查状态已更新");
    } catch (reason) {
      setError((reason as Error).message);
      throw reason;
    }
  };

  const albumWorkspaceCounts = (albumId: string | number) => {
    const id = Number(albumId);
    const groups = view === "bursts" ? similarityGroups : similaritySummary;
    const analyzed = view === "analysis" ? quality : qualitySummary;
    return {
      photos: libraryFilters ? libraryFilters.albums.find((album) => album.id === id)?.capture_count ?? 0 : null,
      similarityGroups: groups ? groups.albums.find((album) => album.id === id)?.total_count ?? 0 : null,
      qualityResults: analyzed ? analyzed.albums.find((album) => album.id === id)?.analyzed_count ?? 0 : null,
    };
  };

  const pageMeta = {
    imports: ["IMPORT", "导入新照片", "选择来源、复制校验、入库与正式归档"],
    home: ["OVERVIEW", "首页概览", ""],
    library: ["LIBRARY", "照片图库", "浏览、整理并管理全部拍摄单元"],
    bursts: ["REVIEW", "相似选片", "比较连拍与相似画面，留下真正需要的版本"],
    analysis: ["ANALYSIS / REVIEW", "质量分析", "批量运行技术检测与本地模型，在单张详情中复核结果"],
    statistics: ["STATISTICS", "摄影统计", "从器材、参数和选片结果理解拍摄习惯"],
    equipment: ["EQUIPMENT", "设备管理", "器材档案与实际使用统计"],
    lightroom: ["DEVELOP", "后期工作台", "筛选照片，按需显影、比较与保存作品"],
    archive: ["SYSTEM / MAINTENANCE", "系统维护", "按需检查活动图库与历史存档完整性"],
    settings: ["SETTINGS", "应用设置", "随时调整目录与本地能力；保存不会移动任何照片或数据库"],
  }[view];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">T</span><div><strong>Tangerine</strong><span>Photo Assistant</span></div></div>
        <nav aria-label="主要功能">
          <span className="nav-group-label">照片管理</span>
          <button aria-current={view === "imports" ? "page" : undefined} title="导入新照片" className={`nav-item ${view === "imports" ? "active" : ""}`} onClick={() => requestView("imports")}><span>入</span>导入新照片</button>
          <button aria-current={view === "home" ? "page" : undefined} title="首页概览" className={`nav-item ${view === "home" ? "active" : ""}`} onClick={() => requestView("home")}><span>首</span>首页概览</button>
          <button aria-current={view === "library" ? "page" : undefined} title="照片图库" className={`nav-item ${view === "library" ? "active" : ""}`} onClick={() => { if (requestView("library")) setLibraryLandingSection("photos"); }}><span>图</span>照片图库</button>
          <button aria-current={view === "bursts" ? "page" : undefined} title="相似选片" className={`nav-item ${view === "bursts" ? "active" : ""}`} onClick={() => requestView("bursts")}><span>选</span>相似选片</button>
          <span className="nav-group-label system-label">分析学习</span>
          <button aria-current={view === "analysis" ? "page" : undefined} title="质量分析" className={`nav-item ${view === "analysis" ? "active" : ""}`} onClick={() => requestView("analysis")}><span>析</span>质量分析</button>
          <button aria-current={view === "statistics" ? "page" : undefined} title="摄影统计" className={`nav-item ${view === "statistics" ? "active" : ""}`} onClick={() => requestView("statistics")}><span>统</span>摄影统计</button>
          <span className="nav-group-label system-label">工具</span>
          <button aria-current={view === "equipment" ? "page" : undefined} title="设备管理" className={`nav-item ${view === "equipment" ? "active" : ""}`} onClick={() => requestView("equipment")}><span>器</span>设备管理</button>
          {showDevelopment && <button aria-current={view === "lightroom" ? "page" : undefined} title="后期工作台" className={`nav-item ${view === "lightroom" ? "active" : ""}`} onClick={() => requestView("lightroom")}><span>修</span>后期工作台</button>}
          <span className="nav-group-label system-label">系统</span>
          <button aria-current={view === "archive" ? "page" : undefined} title="系统维护" className={`nav-item ${view === "archive" ? "active" : ""}`} onClick={() => requestView("archive")}><span>维</span>系统维护</button>
          <button aria-current={view === "settings" ? "page" : undefined} title="应用设置" className={`nav-item ${view === "settings" ? "active" : ""}`} onClick={() => requestView("settings")}><span>设</span>应用设置</button>
        </nav>
        <div className="privacy-note"><span className="status-dot" /><div><strong>本地离线</strong><small>照片与人脸数据不离开电脑</small></div></div>
      </aside>

      <main>
        <header className="topbar">
          <div><span className="eyebrow">{pageMeta[0]}</span><h1>{pageMeta[1]}</h1></div>
          <div className="topbar-tools">
            <button className="theme-toggle" onClick={() => setTheme((current) => current === "light" ? "dark" : "light")} aria-label={`切换到${theme === "light" ? "深色" : "浅色"}主题`}>
              <span aria-hidden="true">{theme === "light" ? "☀" : "◐"}</span>
              {theme === "light" ? "浅色" : "深色"}
            </button>
            <div className="scan-meta"><span>上次扫描</span><strong>{formatDate(overview?.latest_scan?.finished_at)}</strong></div>
          </div>
        </header>
        {error && <div className="error-banner" role="alert">{error}</div>}
        {Object.keys(readErrors).length > 0 && <div className="error-banner" role="alert">
          <span>{Object.values(readErrors).join("；")}</span>
          <button onClick={() => { setReadRetry((current) => current + 1); syncTask(); }}>重试读取</button>
        </div>}
        {view === "home" && <HomeView openImport={() => setView("imports")} readErrors={readErrors} overview={overview} statistics={statistics} archive={archive} activeBaseline={activeLibraryBaseline} library={homePhotos} filters={libraryFilters} similarity={similaritySummary} task={task} capabilities={capabilities} firstRun={overview?.capture_total === 0 && !overview.latest_scan} openPhotos={() => { setLibraryLandingSection("photos"); setView("library"); }} openSetup={() => setView("settings")} openAlbums={() => { setLibraryLandingSection("albums"); setView("library"); }} openAlbum={(albumId) => { setLibraryLandingSection("photos"); setLibraryOffset(0); setLibraryQuery((current) => ({ ...current, albumId: String(albumId), collapseGroups: true })); setView("library"); }} openBursts={() => setView("bursts")} openAnalysis={() => { setQualityWorkflowFilter("open"); setQualityFilter("problems"); setView("analysis"); }} openStatistics={() => setView("statistics")} continueLabel={({ imports: "导入新照片", library: "照片图库", bursts: "相似选片", analysis: "质量分析", statistics: "摄影统计", equipment: "设备管理", lightroom: "后期工作台", archive: "系统维护", settings: "应用设置", home: "首页概览" } as Record<View, string>)[lastWorkspaceView]} continueWork={() => setView(lastWorkspaceView)} openUnassigned={() => { setLibraryLandingSection("photos"); setLibraryOffset(0); setLibraryQuery((current) => ({ ...current, albumId: "__unassigned__", collapseGroups: false })); setView("library"); }} openMaintenance={() => setView("archive")} openCapture={openCapture} />}
        {view === "imports" && <Suspense fallback={<p role="status">正在载入导入页面…</p>}><ImportView filters={libraryFilters} task={task} acceptTask={acceptTask} openAlbum={(id) => { setLibraryLandingSection("photos"); setLibraryOffset(0); setLibraryQuery((current) => ({...current, albumId: String(id), collapseGroups: true})); setView("library"); }} /></Suspense>}
        {view === "library" && <LibraryView openImport={() => setView("imports")}
          albumProgress={<AlbumProgress progress={selection.progress} error={selection.error}
            retry={selection.retry} resume={resumeAlbum} busy={resuming} />}
          overview={overview} library={libraryCaptures} albums={events} filters={libraryFilters} equipment={equipment} query={libraryQuery}
          requestedSection={libraryLandingSection} changeSection={setLibraryLandingSection}
          pageState={{ offset: libraryOffset, loading: libraryLoading, error: libraryLoadError,
            prefetchAllowed: !readErrors["/api/tasks/current"] && task?.status === "idle" && !urlCaptureId && !captureDetail && !selectedGroup }}
          updateQuery={(changes) => { setLibraryOffset(0); setLibraryCaptures(null); setLibraryQuery((current) => ({ ...current, ...changes })); }}
          task={task} acceptTask={acceptTask} startScan={startScan} cancelTask={cancelTask} updateAlbum={updateEvent}
          createAlbum={createAlbum} createAlbumType={createAlbumType} renameAlbumType={renameAlbumType} deleteAlbumType={deleteAlbumType} assignToAlbum={assignToAlbum} batchTag={batchTagCaptures} batchReview={batchReviewCaptures}
          openCapture={openCapture} selectedGroup={selectedGroup} openGroup={openGroup} closeGroup={closeGroup} saveReview={saveReview} editGrouping={editGrouping} saveGrouping={saveGrouping} restoreGroupingRevision={restoreGroupingRevision} exportPhotos={exportPhotos} changePage={setLibraryOffset}
          changePageSize={(limit) => { setLibraryOffset(0); setLibraryQuery((current) => ({ ...current, pageSize: limit })); }}
          collectionFilter={collectionFilter} selectCollection={id => {
            setEvents(null); setAlbumOffset(0); setCollectionFilter(id);
          }}
          changeAlbumPage={setAlbumOffset} changeAlbumPageSize={(limit) => { setAlbumOffset(0); setAlbumPageSize(limit); }}
          albumWorkspaceCounts={albumWorkspaceCounts(libraryQuery.albumId)}
          refreshLibrary={() => void refreshLibrary()}
          openAlbumBursts={(albumId) => { setGroupOffset(0); setGroupReviewFilter("pending"); setGroupAlbumId(String(albumId)); setSelectedGroup(null); setView("bursts"); }}
          openAlbumQuality={(albumId) => { setQualityOffset(0); setQualityAlbumId(String(albumId)); setView("analysis"); }}
        />}
        {view === "bursts" && <BurstsView groups={similarityGroups} selectedGroup={selectedGroup} task={task} startVisual={startVisual} openGroup={openGroup} closeGroup={closeGroup} openCapture={openCapture} saveReview={saveReview} editGrouping={editGrouping} saveGrouping={saveGrouping} restoreGroupingRevision={restoreGroupingRevision} cancelTask={cancelTask} changeGroupPage={setGroupOffset} changeGroupPageSize={(limit) => { setGroupOffset(0); setGroupPageSize(limit); }} reviewFilter={groupReviewFilter} setReviewFilter={(filter) => { setGroupOffset(0); setGroupReviewFilter(filter); }} confidenceFilter={groupConfidenceFilter} setConfidenceFilter={(filter) => { setGroupOffset(0); setGroupConfidenceFilter(filter); }} ageFilter={groupAgeFilter} setAgeFilter={(filter) => { setGroupOffset(0); setGroupAgeFilter(filter); }} refreshSimilarity={refreshLibrary} albumId={groupAlbumId} setAlbumId={(albumId) => { setGroupOffset(0); setSelectedGroup(null); setGroupReviewFilter("pending"); setGroupAlbumId(albumId); }} albumWorkspaceCounts={albumWorkspaceCounts(groupAlbumId)} openAlbumPhotos={(albumId) => { setLibraryLandingSection("photos"); setLibraryOffset(0); setLibraryQuery((current) => ({ ...current, albumId: String(albumId), collapseGroups: true })); setView("library"); }} openAlbumQuality={(albumId) => { setQualityOffset(0); setQualityAlbumId(String(albumId)); setView("analysis"); }} />}
        {view === "analysis" && <AnalysisView analysis={analysis} preflight={aiPreflight} quality={quality} qualityFilter={qualityFilter} qualityWorkflowFilter={qualityWorkflowFilter} qualitySearch={qualitySearch} setQualityFilter={(filter) => { setQualityOffset(0); setQualityFilter(filter); }} setQualityWorkflowFilter={(filter) => { setQualityOffset(0); setQualityWorkflowFilter(filter); }} setQualitySearch={(search) => { setQualityOffset(0); setQualitySearch(search); }} qualityAlbumId={qualityAlbumId} setQualityAlbumId={(albumId) => { setQualityOffset(0); setQualityAlbumId(albumId); }} albumWorkspaceCounts={albumWorkspaceCounts(qualityAlbumId)} openAlbumPhotos={(albumId) => { setLibraryLandingSection("photos"); setLibraryOffset(0); setLibraryQuery((current) => ({ ...current, albumId: String(albumId), collapseGroups: true })); setView("library"); }} openAlbumBursts={(albumId) => { setGroupOffset(0); setGroupReviewFilter("pending"); setGroupAlbumId(String(albumId)); setSelectedGroup(null); setView("bursts"); }} task={task} startQuality={startQuality} startDetailBackfill={startDetailBackfill} resumeDetailBackfill={resumeDetailBackfill} startAi={startAi} syncAnalysisSubjectTags={syncAnalysisSubjectTags} clearAnalysisSubjectTags={clearAnalysisSubjectTags} saveReview={saveReview} saveWorkItem={saveWorkItem} saveWorkItems={saveWorkItems} workQueueRevision={workQueueRevision} cancelTask={cancelTask} pauseTask={pauseTask} resumeAi={resumeAi} retryAiFailures={retryAiFailures} openCapture={openCapture} changeQualityPage={setQualityOffset} changeQualityPageSize={(limit) => { setQualityOffset(0); setQualityPageSize(limit); }} />}
        {view === "statistics" && <StatisticsView loadError={readErrors["/api/statistics"]} statistics={statistics} openLibraryWith={openLibraryWith} />}
        {view === "equipment" && <EquipmentView equipment={equipment} changeOwnership={changeEquipmentOwnership} saveItem={saveEquipmentItem} deleteItem={deleteEquipmentItem} changeVisibility={changeEquipmentVisibility} />}
        {view === "archive" && <ArchiveView archive={archive} activeLibrary={activeLibraryBaseline} createBaseline={createBaseline} createActiveBaseline={createActiveBaseline} checkIntegrity={checkIntegrity} saveInvestigation={saveIntegrityInvestigation} />}
        {view === "lightroom" && <DevelopmentView initialPhoto={workbenchPhoto} filters={libraryFilters} revision={resourceKey("library")} openCapture={openCapture}>
          <LightroomView revision={resourceKey("lightroom")} manifest={lightroomManifest} capabilities={capabilities}
            albums={libraryFilters?.albums ?? []} generateManifest={generateManifest} />
        </DevelopmentView>}
        {view === "settings" && <SettingsView status={settingsStatus} task={task} save={saveSettings} firstRun={overview?.capture_total === 0 && !overview.latest_scan}
          showDevelopment={showDevelopment} changeDevelopment={enabled => {
            window.localStorage.setItem("tangerine-show-development", enabled ? "on" : "off");
            setShowDevelopment(enabled);
          }} />}
        {captureDetail && <CaptureDetailPanel detail={captureDetail}
          onViewed={progressAlbum ? () => selection.viewed({
            id: captureDetail.id, stem: captureDetail.stem, offset: libraryOffset, query: libraryQuery,
          }) : undefined}
          progressLabel={selection.error || (selection.progress && (selection.progress.warning ||
            `已浏览 ${selection.progress.seen.size} / ${selection.progress.members.size}`)) || undefined}
          openWorkbench={showDevelopment && view !== "lightroom" ? () => {
            if (!closeCaptureDetail()) return;
            setDetailReturnCaptureId(null);
            setWorkbenchPhoto(captureDetail.id);
            setView("lightroom");
          } : undefined} mode={detailMode} initialImmersive={detailInitialImmersive} close={closeCaptureDetail} saveAiReview={saveAiReview} saveReview={saveReview} saveTags={saveCaptureTags} saveEditRecipe={saveEditRecipe} restoreEditRecipe={restoreEditRecipe} navigate={(direction) => void navigateDetail(direction)} navigating={detailNavigating} hasPrev={canNavigateDetail(captureDetail.id, detailContext, detailNavigationScope, libraryCaptures, -1)} hasNext={canNavigateDetail(captureDetail.id, detailContext, detailNavigationScope, libraryCaptures, 1)} />}
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => <div key={toast.id} role={toast.kind === "error" ? "alert" : "status"} className={`toast ${toast.kind}`}><span>{toast.message}</span>{toast.action && <button onClick={() => { toast.action?.(); setToasts((current) => current.filter((item) => item.id !== toast.id)); }}>{toast.actionLabel}</button>}</div>)}
        </div>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
