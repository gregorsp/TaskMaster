import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  List,
  ListItemButton,
  ListItemIcon,
  Paper,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Typography,
  useMediaQuery,
  type SxProps,
  type Theme,
} from "@mui/material";
import { useTheme } from "@mui/material/styles";
import {
  ArticleOutlined as ArticleIcon,
  AutoAwesome as AutoAwesomeIcon,
  BusinessOutlined as OrganizationIcon,
  CallMerge as MergeIcon,
  Category as ThemeIcon,
  Checklist as PendingCardsIcon,
  Event as EventIcon,
  ExpandMore as ExpandMoreIcon,
  History as LogIcon,
  InfoOutlined as InfoIcon,
  MenuBook as MenuBookIcon,
  PersonOutline as PersonIcon,
  PlaceOutlined as PlaceIcon,
  Refresh as RefreshIcon,
  Timeline as TimelineIcon,
  WarningAmber as WarningIcon,
} from "@mui/icons-material";
import {
  compileWiki,
  getWikiApiErrorMessage,
  getWikiPage,
  getWikiStatus,
  listWikiPages,
  type WikiCompileResult,
  type WikiPageDetail,
  type WikiMergeEntity,
  type WikiPageSummary,
  type WikiPendingCards,
  type WikiStatus,
} from "../api/wikiApi";
import {
  buildKnowledgeWikiPages,
  getKnowledgeStatus,
  syncKnowledge,
  type KnowledgeStatus,
} from "../api/knowledgeApi";
import { getApiErrorMessage } from "../api/apiError";
import { WikiMarkdown } from "../components/wiki/WikiMarkdown";
import { EntityAiWikiSection } from "../components/wiki/EntityAiWikiSection";
import { KnowledgeStatusBar } from "../components/wiki/KnowledgeStatusBar";
import { WikiGraphPanel } from "../components/wiki/WikiGraphPanel";
import { WikiInfoButton } from "../components/wiki/WikiInfoPopover";
import { AboutWikiContent, WikiInfoPanel } from "../components/wiki/WikiInfoPanel";
import {
  aiWikiPageMetaEqual,
  entityMergeTargetForPath,
  entityMergeUrl,
  isKnowledgeEntityPagePath,
  readWikiPageFacts,
  type AiWikiPageMeta,
} from "../components/wiki/knowledgeShared";
import { EntitiesPanel } from "../components/entities/EntitiesPanel";
import { BusyArea } from "../components/common/BusyArea";
import { useActivity } from "../context/ActivityContext";
import { useNotify } from "../context/NotifyContext";
import { formatDay } from "../utils/format";

const INDEX_PATH = "wiki/index.md";
const PENDING_CARDS_PATH = "reviews/pending-cards.md";
const MAX_WIDTH = 1400;
const KNOWLEDGE_POLL_INTERVAL_MS = 2500;
const KNOWLEDGE_POLL_BOOST_MS = 20000;

/** Nur sichere, relative Wiki-/Review-Pfade aus dem `?page=`-Parameter öffnen. */
function isValidWikiPath(path: string | null | undefined): path is string {
  if (!path) return false;
  const trimmed = path.trim();
  if (trimmed !== path || trimmed.length > 512) return false;
  if (trimmed.includes("\\") || trimmed.includes("\0")) return false;
  if (!trimmed.toLowerCase().endsWith(".md")) return false;
  if (!trimmed.startsWith("wiki/") && !trimmed.startsWith("reviews/")) return false;
  return trimmed
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Beschriftung der Entitätstypen in Zusammenführungs-Prüfkarten. */
const WIKI_MERGE_ENTITY_LABELS: Record<WikiMergeEntity, string> = {
  person: "Person",
  theme: "Thema",
  place: "Ort",
  organization: "Organisation",
};

function getPageKindLabel(page: Pick<WikiPageSummary, "kind" | "path">): string {
  switch (page.kind) {
    case "wiki_index":
      return "Index";
    case "wiki_purpose":
      return "Zweck";
    case "wiki_log":
      return "Protokoll";
    case "pending_cards":
      return "Prüfkarten";
    case "wiki_page":
      if (
        /^wiki\/(themes|people|places|organizations|patterns|events|timeline)\/index\.md$/.test(
          page.path
        )
      ) {
        return "Übersicht";
      }
      if (page.path.startsWith("wiki/themes/")) return "Thema";
      if (page.path.startsWith("wiki/people/")) return "Person";
      if (page.path.startsWith("wiki/places/")) return "Ort";
      if (page.path.startsWith("wiki/organizations/")) return "Organisation";
      if (page.path.startsWith("wiki/patterns/")) return "Muster";
      if (page.path.startsWith("wiki/events/")) return "Ereignis";
      if (page.path.startsWith("wiki/timeline/")) return "Zeitachse";
      return "Seite";
    default:
      return "Seite";
  }
}

function getPageKindIcon(page: Pick<WikiPageSummary, "kind" | "path">): ReactNode {
  const iconProps = { fontSize: "small" as const };
  switch (page.kind) {
    case "wiki_index":
      return <MenuBookIcon {...iconProps} />;
    case "wiki_purpose":
      return <InfoIcon {...iconProps} />;
    case "wiki_log":
      return <LogIcon {...iconProps} />;
    case "pending_cards":
      return <PendingCardsIcon {...iconProps} />;
    case "wiki_page":
      if (page.path.startsWith("wiki/themes/")) return <ThemeIcon {...iconProps} />;
      if (page.path.startsWith("wiki/people/")) return <PersonIcon {...iconProps} />;
      if (page.path.startsWith("wiki/places/")) return <PlaceIcon {...iconProps} />;
      if (page.path.startsWith("wiki/organizations/")) {
        return <OrganizationIcon {...iconProps} />;
      }
      if (page.path.startsWith("wiki/patterns/")) return <AutoAwesomeIcon {...iconProps} />;
      if (page.path.startsWith("wiki/events/")) return <EventIcon {...iconProps} />;
      if (page.path.startsWith("wiki/timeline/")) return <TimelineIcon {...iconProps} />;
      return <ArticleIcon {...iconProps} />;
    default:
      return <ArticleIcon {...iconProps} />;
  }
}

function fallbackPageTitle(path: string): string {
  if (path === INDEX_PATH) return "Wiki-Index";
  if (path === PENDING_CARDS_PATH) return "Prüfkarten";
  const file = path.split("/").pop() ?? path;
  const base = file.replace(/\.md$/i, "").replace(/[-_]+/g, " ").trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : path;
}

function getPendingDetail(pending: WikiPendingCards): string | null {
  const conflicts = pending.conflicts?.length ?? 0;
  const merges = pending.merges?.length ?? 0;
  const parts: string[] = [];
  if (conflicts > 0) parts.push(`${conflicts} Konflikt${conflicts === 1 ? "" : "e"}`);
  if (merges > 0) parts.push(`${merges} mögliche Zusammenführung${merges === 1 ? "" : "en"}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * Beschreibt mögliche Zusammenführungen mit dem richtigen Entitätstyp
 * (Person, Thema, Ort oder Organisation) statt pauschal „Person“.
 */
function getPendingMergeDetail(merges: WikiPendingCards["merges"] | undefined): string | null {
  if (!merges || merges.length === 0) return null;
  const limit = 3;
  const items = merges.slice(0, limit).map((merge) => {
    const typeLabel = WIKI_MERGE_ENTITY_LABELS[merge.entity] ?? merge.entity;
    const labels = merge.labels?.length
      ? merge.labels.map((label) => `„${label}“`).join(" / ")
      : merge.slug;
    return `${typeLabel}: ${labels}`;
  });
  const more = merges.length > limit ? ` und ${merges.length - limit} weitere` : "";
  return `Mögliche Zusammenführungen – ${items.join("; ")}${more}.`;
}

function PageListSkeleton() {
  return (
    <Paper variant="outlined" sx={{ borderRadius: 2, overflow: "hidden" }}>
      <Stack
        direction="row"
        justifyContent="space-between"
        alignItems="center"
        sx={{ px: 1.75, py: 1.25 }}
      >
        <Typography variant="subtitle2" fontWeight={700}>
          Seiten
        </Typography>
        <Skeleton variant="rounded" width={30} height={22} />
      </Stack>
      <Divider />
      <Stack spacing={1.35} sx={{ p: 1.75 }}>
        {Array.from({ length: 6 }).map((_, index) => (
          <Stack key={index} direction="row" spacing={1} alignItems="center">
            <Skeleton variant="circular" width={18} height={18} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Skeleton variant="text" width={index % 2 === 0 ? "72%" : "56%"} />
              <Skeleton variant="text" width="32%" sx={{ fontSize: "0.7rem" }} />
            </Box>
          </Stack>
        ))}
      </Stack>
    </Paper>
  );
}

function ArticleSkeleton() {
  return (
    <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 }, borderRadius: 2, minHeight: 280 }}>
      <Skeleton variant="text" width="58%" sx={{ fontSize: "1.5rem" }} />
      <Stack direction="row" spacing={1} sx={{ mb: 2 }}>
        <Skeleton variant="rounded" width={64} height={22} />
        <Skeleton variant="rounded" width={96} height={22} />
      </Stack>
      <Skeleton variant="text" width="92%" />
      <Skeleton variant="text" width="86%" />
      <Skeleton variant="text" width="78%" />
      <Skeleton variant="text" width="88%" sx={{ mt: 1.5 }} />
      <Skeleton variant="text" width="70%" />
    </Paper>
  );
}

/**
 * Phase-6/9/10-Wiki: deterministische Wissensbibliothek aus den eigenen
 * Vault-Quellen plus optionale KI-Wissensseiten, Entitäten und Wissensgraph.
 *
 * Layout: Inhalt zuerst. Die Seite selbst ist nur die Chrome (Titel, Tabs,
 * Kompilieren); Meta-/Herkunftsinformationen, Wissensbasis-Status und Aktionen
 * stehen in der Info-Seitenleiste (Desktop) bzw. hinter `(i)` (Mobil). Die
 * drei Tabs bleiben nach dem ersten Besuch gemountet, damit ein Tab-Wechsel
 * weder Seiten noch Entitäten noch den Graphen neu lädt.
 */
export function WikiPage() {
  const notify = useNotify();
  const theme = useTheme();
  const isDesktop = useMediaQuery(theme.breakpoints.up("lg"));
  const isWide = useMediaQuery("(min-width:1360px)");
  const {
    isAreaBusy,
    activities,
    refresh: refreshActivity,
  } = useActivity();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const pageParam = searchParams.get("page");
  const activeTab: "pages" | "entities" | "graph" =
    tabParam === "graph"
      ? "graph"
      : tabParam === "entitaeten" || tabParam === "entities"
        ? "entities"
        : "pages";

  const [status, setStatus] = useState<WikiStatus | null>(null);
  const [pages, setPages] = useState<WikiPageSummary[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [compiling, setCompiling] = useState(false);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [lastCompile, setLastCompile] = useState<WikiCompileResult | null>(null);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<WikiPageDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Globale Wissensbasis: Status, Polling und Aktionen (Destillate/KI-Seiten).
  const [knowledgeStatus, setKnowledgeStatus] = useState<KnowledgeStatus | null>(null);
  const [knowledgeStatusLoading, setKnowledgeStatusLoading] = useState(true);
  const [knowledgeStatusError, setKnowledgeStatusError] = useState<string | null>(null);
  const [knowledgeActionError, setKnowledgeActionError] = useState<string | null>(null);
  const [syncingKnowledge, setSyncingKnowledge] = useState(false);
  const [buildingAllPages, setBuildingAllPages] = useState(false);
  const [knowledgePollBoost, setKnowledgePollBoost] = useState(false);
  const [aiRefreshSignal, setAiRefreshSignal] = useState(0);
  const [graphRefreshSignal, setGraphRefreshSignal] = useState(0);

  // Metadaten der aktuell geladenen KI-Wissensseite (für die Info-Seitenleiste).
  const [aiMeta, setAiMeta] = useState<AiWikiPageMeta | null>(null);
  // Ob die Entitäts-KI-Seite gerade angefordert wird (Wiki-Bereich belegt).
  const [aiBuilding, setAiBuilding] = useState(false);

  // Einmal besuchte Tabs bleiben gemountet (display: none), damit ein
  // Tab-Wechsel keine Daten neu lädt.
  const [visitedTabs, setVisitedTabs] = useState<Record<"pages" | "entities" | "graph", boolean>>(
    () => ({
      pages: activeTab === "pages",
      entities: activeTab === "entities",
      graph: activeTab === "graph",
    })
  );
  const [mobileListOpen, setMobileListOpen] = useState(false);

  const mountedRef = useRef(true);
  const compilingRef = useRef(false);
  const loadRequestRef = useRef(0);
  const initialRunRef = useRef(0);
  const detailRequestRef = useRef(0);
  const selectedPathRef = useRef<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const initialPageRef = useRef<string | null>(
    pageParam && isValidWikiPath(pageParam) ? pageParam : null
  );
  const knowledgeRequestRef = useRef(0);
  const syncingKnowledgeRef = useRef(false);
  const buildingAllRef = useRef(false);
  const areaBusyRef = useRef(false);
  const busyRef = useRef(false);
  const localBusyRef = useRef(false);
  const previousWikiBusyRef = useRef(false);
  // Zeitpunkt, zu dem der lokale Kompilierlauf fertig wurde. Der eigene Lauf
  // lädt Status/Seiten/Seite bereits selbst neu; ein unmittelbar danach
  // beobachteter busy→idle-Wechsel soll nicht ein zweites Mal reloaden.
  const localCompileFinishedAtRef = useRef(0);

  /* --------------------------- Abgeleitete Zustände ------------------------ */

  const wikiActivities = useMemo(
    () => activities.filter((activity) => activity.area === "wiki"),
    [activities]
  );
  const wikiBusyRemote = isAreaBusy("wiki");
  // Lokale Wiki-Aktionen/Initialladen belegen den Bereich (BusyArea). Das
  // Laden einer Detailseite blockiert nur den Inhaltsbereich (siehe unten).
  const areaBusy =
    wikiBusyRemote || initialLoading || compiling || syncingKnowledge || buildingAllPages || aiBuilding;
  // Für das Deaktivieren von Aktionen zählt auch das Detail-Laden.
  const busyForActions = areaBusy || detailLoading;
  areaBusyRef.current = areaBusy;
  busyRef.current = busyForActions;
  localBusyRef.current =
    initialLoading || compiling || syncingKnowledge || buildingAllPages || aiBuilding || detailLoading;

  const areaBusyLabel = compiling
    ? "Wiki wird kompiliert – Quellen werden ausgewertet, Seiten geschrieben und Prüfkarten geprüft."
    : syncingKnowledge
      ? "Wissensbasis wird aktualisiert – neue oder geänderte Quellen werden ausgewertet."
      : buildingAllPages
        ? "KI-Wissensseiten werden erzeugt bzw. aktualisiert …"
        : aiBuilding
          ? "KI-Wissensseite wird angefordert …"
          : initialLoading
            ? "Wiki wird geladen …"
            : wikiActivities[0]?.label
              ? `${wikiActivities[0].label} …`
              : "Wiki wird verarbeitet …";

  /* ------------------------------ Navigation ------------------------------- */

  const handleTabChange = (_event: unknown, value: unknown) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value === "entities") next.set("tab", "entitaeten");
        else if (value === "graph") next.set("tab", "graph");
        else next.delete("tab");
        // Merge-Parameter gehören zum Entitäten-Tab und werden beim Verlassen
        // entfernt, damit sie beim nächsten Besuch nicht erneut einen Dialog öffnen.
        if (value !== "entities") {
          next.delete("mergeEntity");
          next.delete("mergeType");
        }
        return next;
      },
      { replace: true }
    );
    if (value === "pages") {
      setMobileListOpen(!selectedPathRef.current);
    }
  };

  const tabs = (
    <Tabs
      value={activeTab}
      onChange={handleTabChange}
      aria-label="Wiki-Bereiche"
      sx={{ mb: 2, borderBottom: 1, borderColor: "divider" }}
    >
      <Tab value="pages" label="Seiten" />
      <Tab value="entities" label="Entitäten" />
      <Tab value="graph" label="Graph" />
    </Tabs>
  );

  const setPageParam = useCallback(
    (path: string | null) => {
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          if (path) next.set("page", path);
          else next.delete("page");
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const clearDetail = useCallback(
    (options?: { syncUrl?: boolean }) => {
      detailRequestRef.current += 1;
      selectedPathRef.current = null;
      setSelectedPath(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      if (options?.syncUrl !== false) setPageParam(null);
    },
    [setPageParam]
  );

  /**
   * Öffnet eine Seite. Die bisherige Seite bleibt während des Ladens sichtbar
   * (BusyArea blockiert den Inhalt und zeigt den lokalen Fortschritt); erst
   * nach Erfolg wird auf die neue Seite umgeschaltet. So wird beim Blättern
   * kein Inhalt geleert oder gemountet/entmountet.
   */
  const openPage = useCallback(
    async (path: string, options?: { syncUrl?: boolean }) => {
      const requestId = ++detailRequestRef.current;
      selectedPathRef.current = path;
      setSelectedPath(path);
      setDetailError(null);
      setDetailLoading(true);
      if (options?.syncUrl !== false) setPageParam(path);
      try {
        const page = await getWikiPage(path);
        if (!mountedRef.current || requestId !== detailRequestRef.current) return;
        setDetail(page);
        setDetailError(null);
      } catch (err) {
        if (!mountedRef.current || requestId !== detailRequestRef.current) return;
        setDetailError(getWikiApiErrorMessage(err, "Die Wiki-Seite konnte nicht geladen werden."));
      } finally {
        if (mountedRef.current && requestId === detailRequestRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [setPageParam]
  );

  const loadAll = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    try {
      const [nextStatus, nextPages] = await Promise.all([getWikiStatus(), listWikiPages()]);
      if (!mountedRef.current || requestId !== loadRequestRef.current) return null;
      setStatus(nextStatus);
      setPages(nextPages);
      setLoadError(null);
      return { status: nextStatus, pages: nextPages };
    } catch (err) {
      if (mountedRef.current && requestId === loadRequestRef.current) {
        setLoadError(getWikiApiErrorMessage(err, "Wiki konnte nicht geladen werden."));
      }
      return null;
    }
  }, []);

  const loadInitial = useCallback(async () => {
    const runId = ++initialRunRef.current;
    const requestedPage = initialPageRef.current;
    initialPageRef.current = null;
    setInitialLoading(true);
    setLoadError(null);
    const result = await loadAll();
    if (!mountedRef.current || runId !== initialRunRef.current) return;
    if (result) {
      const current = selectedPathRef.current;
      if (current && result.pages.some((page) => page.path === current)) {
        void openPage(current, { syncUrl: false });
      } else if (requestedPage) {
        // Deep-Link `?page=…`: auch öffnen, wenn die Seitenliste die Seite (noch)
        // nicht enthält – der Server entscheidet und meldet ggf. einen Fehler.
        void openPage(requestedPage, { syncUrl: false });
      } else if (result.pages.some((page) => page.path === INDEX_PATH)) {
        void openPage(INDEX_PATH, { syncUrl: false });
      } else {
        clearDetail({ syncUrl: false });
      }
    }
    if (mountedRef.current && runId === initialRunRef.current) {
      setInitialLoading(false);
    }
  }, [loadAll, openPage, clearDetail]);

  /* --------------------------- Wissensbasis-Status ------------------------- */

  const loadKnowledgeStatus = useCallback(async (kind: "initial" | "silent" = "silent") => {
    const requestId = ++knowledgeRequestRef.current;
    if (kind === "initial") setKnowledgeStatusLoading(true);
    try {
      const next = await getKnowledgeStatus();
      if (!mountedRef.current || requestId !== knowledgeRequestRef.current) return;
      setKnowledgeStatus(next);
      setKnowledgeStatusError(null);
    } catch (err) {
      if (!mountedRef.current || requestId !== knowledgeRequestRef.current) return;
      setKnowledgeStatusError(
        getApiErrorMessage(err, "Der Status der Wissensbasis konnte nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && requestId === knowledgeRequestRef.current && kind === "initial") {
        setKnowledgeStatusLoading(false);
      }
    }
  }, []);

  const triggerKnowledgePoll = useCallback(() => {
    setKnowledgePollBoost(true);
  }, []);

  const refreshKnowledgeStatus = useCallback(() => {
    void loadKnowledgeStatus("silent");
  }, [loadKnowledgeStatus]);

  const handleSyncKnowledge = useCallback(async () => {
    if (syncingKnowledgeRef.current || buildingAllRef.current || busyRef.current) return;
    syncingKnowledgeRef.current = true;
    setSyncingKnowledge(true);
    setKnowledgeActionError(null);
    try {
      const result = await syncKnowledge();
      if (!mountedRef.current) return;
      const parts: string[] = [];
      if (result.queued > 0) {
        parts.push(
          `${result.queued} Quelle${result.queued === 1 ? "" : "n"} zur Auswertung eingereiht`
        );
      }
      if (result.alreadyDone > 0) {
        parts.push(`${result.alreadyDone} bereits aktuell`);
      }
      notify(
        parts.length > 0
          ? `Wissensbasis: ${parts.join(" · ")}.`
          : "Wissensbasis ist aktuell – nichts zu tun.",
        result.queued > 0 ? "info" : "success"
      );
      if (result.queued > 0) {
        triggerKnowledgePoll();
        setGraphRefreshSignal((value) => value + 1);
      }
      await loadKnowledgeStatus("silent");
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(
        err,
        "Die Wissensbasis konnte nicht aktualisiert werden."
      );
      setKnowledgeActionError(message);
      notify(message, "error");
    } finally {
      syncingKnowledgeRef.current = false;
      if (mountedRef.current) setSyncingKnowledge(false);
      void refreshActivity();
    }
  }, [loadKnowledgeStatus, notify, refreshActivity, triggerKnowledgePoll]);

  const handleBuildAllPages = useCallback(async () => {
    if (buildingAllRef.current || syncingKnowledgeRef.current || busyRef.current) return;
    buildingAllRef.current = true;
    setBuildingAllPages(true);
    setKnowledgeActionError(null);
    try {
      const result = await buildKnowledgeWikiPages({ all: true });
      if (!mountedRef.current) return;
      if (result.queued > 0) {
        notify(
          `${result.queued} KI-Wissensseite${result.queued === 1 ? "" : "n"} werden erzeugt bzw. aktualisiert – das kann einen Moment dauern.`,
          "info"
        );
      } else {
        notify(
          result.pagePaths.length > 0
            ? "Alle KI-Wissensseiten sind bereits in der Warteschlange oder aktuell."
            : "Keine Entitätsseiten vorhanden – es gibt nichts zu aktualisieren.",
          "info"
        );
      }
      if (result.queued > 0 || result.pagePaths.length > 0) {
        triggerKnowledgePoll();
        setAiRefreshSignal((value) => value + 1);
      }
      await loadKnowledgeStatus("silent");
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(
        err,
        "Die KI-Wissensseiten konnten nicht aktualisiert werden."
      );
      setKnowledgeActionError(message);
      notify(message, "error");
    } finally {
      buildingAllRef.current = false;
      if (mountedRef.current) setBuildingAllPages(false);
      void refreshActivity();
    }
  }, [loadKnowledgeStatus, notify, refreshActivity, triggerKnowledgePoll]);

  /* ---------------------------- KI-Seiten-Metadaten ------------------------ */

  const handleAiMetaChange = useCallback((meta: AiWikiPageMeta) => {
    setAiMeta((previous) =>
      previous && aiWikiPageMetaEqual(previous, meta) ? previous : meta
    );
  }, []);

  const handleAiBusyChange = useCallback((value: boolean) => {
    setAiBuilding(value);
  }, []);

  /* ------------------------------ Kompilieren ------------------------------ */

  const handleCompile = async () => {
    if (compilingRef.current || busyRef.current) return;
    compilingRef.current = true;
    setCompiling(true);
    setCompileError(null);
    setLastCompile(null);
    setLoadError(null);

    const previousSelected = selectedPathRef.current;
    const wasUncompiled = !status?.compiled;
    const hadPages = pages.length > 0;

    try {
      const result = await compileWiki();
      if (!mountedRef.current) return;
      setLastCompile(result);
      const summary = result.changed
        ? `${result.added.length} neu, ${result.updated.length} aktualisiert, ${result.removed.length} entfernt`
        : "Keine Änderungen";
      notify(summary, result.changed ? "success" : "info");

      const reloaded = await loadAll();
      if (!mountedRef.current || !reloaded) return;
      const nextPages = reloaded.pages;
      const previousStillThere =
        !!previousSelected && nextPages.some((page) => page.path === previousSelected);
      const indexAvailable = nextPages.some((page) => page.path === INDEX_PATH);
      // Vor dem ersten Kompilieren bzw. ohne bisherige Auswahl zur Startseite springen.
      // Eine bereits geöffnete Seite bleibt erhalten, solange es sie noch gibt.
      const keepPrevious = !wasUncompiled && hadPages && previousStillThere;
      let target: string | null = null;
      if (keepPrevious && previousSelected) target = previousSelected;
      else if (indexAvailable) target = INDEX_PATH;
      else if (previousStillThere) target = previousSelected;

      if (target) {
        await openPage(target, { syncUrl: false });
        // URL an das Kompilier-Ergebnis angleichen (z. B. wenn die zuvor
        // gewählte Seite entfernt wurde oder der Index neu geöffnet wird).
        setPageParam(target);
      } else {
        clearDetail({ syncUrl: false });
        setPageParam(null);
      }
      setGraphRefreshSignal((value) => value + 1);
      localCompileFinishedAtRef.current = Date.now();
    } catch (err) {
      if (!mountedRef.current) return;
      setCompileError(getWikiApiErrorMessage(err, "Das Wiki konnte nicht kompiliert werden."));
    } finally {
      compilingRef.current = false;
      if (mountedRef.current) setCompiling(false);
      void refreshActivity();
    }
  };

  /**
   * Nach einer fremden Wiki-Aktivität (z. B. Kompilierung auf einem anderen
   * Gerät oder abgeschlossene Wissensbasis-Jobs): Status/Seiten und – falls
   * noch vorhanden – die ausgewählte Seite still neu laden. Die KI-Seite wird
   * über `aiRefreshSignal` ebenfalls aktualisiert, der Graph über
   * `graphRefreshSignal` (einmalig, kein Polling).
   */
  const refreshAfterExternalActivity = useCallback(async () => {
    const result = await loadAll();
    if (!mountedRef.current) return;
    void loadKnowledgeStatus("silent");
    setAiRefreshSignal((value) => value + 1);
    setGraphRefreshSignal((value) => value + 1);
    if (!result) return;
    const current = selectedPathRef.current;
    if (current && result.pages.some((page) => page.path === current)) {
      void openPage(current, { syncUrl: false });
      return;
    }
    if (current) {
      // Die gewählte Seite existiert nach der fremden Kompilierung nicht mehr.
      if (result.pages.some((page) => page.path === INDEX_PATH)) {
        void openPage(INDEX_PATH, { syncUrl: false });
        setPageParam(INDEX_PATH);
      } else {
        clearDetail({ syncUrl: false });
        setPageParam(null);
      }
    }
  }, [clearDetail, loadAll, loadKnowledgeStatus, openPage, setPageParam]);

  /* --------------------------- Interaktion & Seitwahl ---------------------- */

  const scrollToContent = useCallback(() => {
    if (typeof window === "undefined") return;
    if (isDesktop) return;
    window.requestAnimationFrame(() => {
      contentRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, [isDesktop]);

  const handleSelectPage = useCallback(
    (path: string) => {
      if (areaBusyRef.current) return;
      setMobileListOpen(false);
      void openPage(path);
      scrollToContent();
    },
    [openPage, scrollToContent]
  );

  // Knoten-Klick im Graph: zurück zu „Seiten“, Seite auswählen und `?page=` setzen.
  // Der deterministische Wiki-Inhalt wird auch dann geöffnet, wenn (noch) keine
  // KI-Wissensseite existiert.
  const handleOpenGraphPage = useCallback(
    (path: string) => {
      if (areaBusyRef.current) return;
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          next.delete("tab");
          next.delete("mergeEntity");
          next.delete("mergeType");
          next.set("page", path);
          return next;
        },
        { replace: true }
      );
      setMobileListOpen(false);
      void openPage(path, { syncUrl: false });
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => scrollToContent());
      });
    },
    [openPage, scrollToContent, setSearchParams]
  );

  const handleLinkIssue = useCallback(
    (message: string) => {
      notify(message, "warning");
    },
    [notify]
  );

  /* --------------------------------- Effekte ------------------------------- */

  useEffect(() => {
    mountedRef.current = true;
    void loadInitial();
    return () => {
      mountedRef.current = false;
      initialRunRef.current += 1;
      loadRequestRef.current += 1;
      detailRequestRef.current += 1;
      knowledgeRequestRef.current += 1;
    };
  }, [loadInitial]);

  // Externe Navigation (z. B. geteilter Link mit `?page=…` oder Zurück/Vor):
  // eine abweichende Seitenangabe aus der URL öffnen.
  useEffect(() => {
    if (initialLoading) return;
    if (!pageParam || !isValidWikiPath(pageParam)) return;
    if (selectedPathRef.current === pageParam) return;
    void openPage(pageParam, { syncUrl: false });
  }, [initialLoading, openPage, pageParam]);

  useEffect(() => {
    void loadKnowledgeStatus("initial");
  }, [loadKnowledgeStatus]);

  const knowledgePollActive = Boolean(
    knowledgeStatus &&
      (knowledgeStatus.pending > 0 ||
        knowledgeStatus.running > 0 ||
        (knowledgeStatus.jobs?.pending ?? 0) > 0 ||
        (knowledgeStatus.jobs?.running ?? 0) > 0)
  );
  // Während der Wiki-Bereich belegt ist (z. B. Wissensbasis-Jobs auf einem
  // anderen Gerät), den Wissensbasis-Status mitverfolgen, damit Zähler/Chips
  // aktuell bleiben.
  const shouldPollKnowledge = knowledgePollBoost || knowledgePollActive || wikiBusyRemote;

  useEffect(() => {
    if (!shouldPollKnowledge) return;
    const timer = window.setInterval(() => {
      void loadKnowledgeStatus("silent");
    }, KNOWLEDGE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPollKnowledge, loadKnowledgeStatus]);

  useEffect(() => {
    if (!knowledgePollBoost) return;
    const timer = window.setTimeout(() => setKnowledgePollBoost(false), KNOWLEDGE_POLL_BOOST_MS);
    return () => window.clearTimeout(timer);
  }, [knowledgePollBoost]);

  // Besuchte Tabs dauerhaft gemountet lassen.
  useEffect(() => {
    setVisitedTabs((previous) =>
      previous[activeTab] ? previous : { ...previous, [activeTab]: true }
    );
  }, [activeTab]);

  // Cross-Device: Wenn der Wiki-Bereich von belegt auf frei wechselt (z. B.
  // Kompilierung auf einem anderen Gerät oder Wissensbasis-Jobs fertig) und
  // keine lokale Aktion läuft, still Status/Seiten/Seite aktualisieren.
  useEffect(() => {
    const wasBusy = previousWikiBusyRef.current;
    previousWikiBusyRef.current = wikiBusyRemote;
    if (!wasBusy || wikiBusyRemote) return;
    if (localBusyRef.current) return;
    // Der lokale Kompilierlauf hat selbst bereits vollständig neu geladen.
    if (localCompileFinishedAtRef.current > 0) {
      const sinceLocalCompile = Date.now() - localCompileFinishedAtRef.current;
      localCompileFinishedAtRef.current = 0;
      if (sinceLocalCompile >= 0 && sinceLocalCompile < 2500) return;
    }
    void refreshAfterExternalActivity();
  }, [refreshAfterExternalActivity, wikiBusyRemote]);

  /* ----------------------------- Abgeleitete Daten ------------------------- */

  const selectedSummary = useMemo(
    () => (selectedPath ? pages.find((page) => page.path === selectedPath) ?? null : null),
    [pages, selectedPath]
  );
  const currentDetail = detail && selectedPath === detail.path ? detail : null;
  // Beim Laden einer neuen Seite bleibt die bisherige Seite sichtbar; bei einem
  // Fehler wird nur dann die alte Seite weitergezeigt, wenn sie zur Auswahl gehört.
  const loadingDetail = detailLoading ? detail : null;
  const shownDetail = currentDetail ?? loadingDetail;
  const displayedPath = shownDetail?.path ?? selectedPath;
  const displayedSummary = displayedPath
    ? pages.find((page) => page.path === displayedPath) ??
      (selectedSummary?.path === displayedPath ? selectedSummary : null)
    : null;
  const displayedMeta: Pick<WikiPageSummary, "kind" | "path" | "title" | "date"> | null =
    displayedPath
      ? shownDetail ??
        displayedSummary ?? {
          kind: "wiki_page",
          path: displayedPath,
          title: fallbackPageTitle(displayedPath),
          date: null,
        }
      : null;
  const displayedKindLabel = displayedMeta ? getPageKindLabel(displayedMeta) : null;
  const headingTitle = displayedPath
    ? displayedMeta?.title?.trim() || fallbackPageTitle(displayedPath)
    : "";
  const isEntityPage = isKnowledgeEntityPagePath(displayedPath);
  const mergeTarget = entityMergeTargetForPath(displayedPath);
  const aiMetaForPage =
    aiMeta && displayedPath && aiMeta.pagePath === displayedPath ? aiMeta : null;
  const aiHasPage = Boolean(aiMetaForPage?.hasPage);
  const displayedError = !detailLoading ? detailError : null;

  const graphInitialFocus = useMemo(() => {
    if (selectedPath && isKnowledgeEntityPagePath(selectedPath)) return selectedPath;
    if (pageParam && isValidWikiPath(pageParam) && isKnowledgeEntityPagePath(pageParam)) {
      return pageParam;
    }
    return null;
  }, [pageParam, selectedPath]);

  const pendingCards = status?.pendingCards ?? null;
  const pendingCardsTotal = pendingCards?.total ?? 0;
  const pendingDetail = pendingCards ? getPendingDetail(pendingCards) : null;
  const pendingMergeDetail = pendingCards ? getPendingMergeDetail(pendingCards.merges) : null;
  // Skelett nur beim echten Erstladen (noch keine Daten). Ein erneuter
  // Ladeversuch bei vorhandenem Inhalt lässt diesen sichtbar (BusyArea).
  const showInitialSkeleton = initialLoading && !status && pages.length === 0;

  const compileButtonLabel = compiling ? "Wiki wird kompiliert…" : "Wiki kompilieren";
  const compileButtonIcon = compiling ? (
    <CircularProgress size={16} color="inherit" />
  ) : status?.compiled ? (
    <RefreshIcon />
  ) : (
    <MenuBookIcon />
  );

  /* ------------------------------ Info-Bereich ----------------------------- */

  const renderInfoPanel = (onNavigate?: () => void) => (
    <WikiInfoPanel
      pagePath={displayedPath}
      detail={shownDetail}
      summary={displayedSummary}
      kindLabel={displayedKindLabel}
      aiMeta={aiMetaForPage}
      pageLoading={detailLoading || initialLoading}
      status={status}
      statusLoading={initialLoading && !status}
      knowledgeStatus={knowledgeStatus}
      knowledgeLoading={knowledgeStatusLoading}
      knowledgeError={knowledgeStatusError}
      knowledgeActionError={knowledgeActionError}
      syncingKnowledge={syncingKnowledge}
      buildingAllPages={buildingAllPages}
      knowledgeBusy={busyForActions}
      onRefreshKnowledge={() => {
        onNavigate?.();
        void loadKnowledgeStatus("initial");
      }}
      onSyncKnowledge={() => {
        onNavigate?.();
        void handleSyncKnowledge();
      }}
      onBuildAllPages={() => {
        onNavigate?.();
        void handleBuildAllPages();
      }}
      onDismissKnowledgeActionError={() => setKnowledgeActionError(null)}
      onNavigate={onNavigate}
    />
  );

  /* ------------------------------ Leerer Zustand --------------------------- */

  const emptyState = (
    <Paper
      variant="outlined"
      sx={{
        p: { xs: 2.5, sm: 4 },
        textAlign: "center",
        borderRadius: 2,
        borderStyle: "dashed",
        minHeight: 280,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <MenuBookIcon sx={{ fontSize: 46, color: "text.disabled", mb: 1 }} />
      <Typography variant="h6" component="h2">
        {!status?.compiled
          ? "Noch kein Wiki kompiliert"
          : pages.length === 0
            ? "Noch keine Wiki-Seiten"
            : "Keine Seite ausgewählt"}
      </Typography>
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{ mt: 1, maxWidth: 560, mx: "auto", lineHeight: 1.65 }}
      >
        {status?.compiled
          ? pages.length > 0
            ? "Wähle eine Seite aus, um sie zu lesen."
            : "Das Wiki enthält aktuell keine Seiten. Prüfe deine Vault-Quellen und kompiliere erneut."
          : pages.length > 0
            ? "Wähle eine Seite aus oder kompiliere das Wiki, um die Inhalte aus deinen Quellen zu erzeugen."
            : "Mit „Wiki kompilieren“ erzeugst du Seiten aus deinen Vault-Quellen – Themen, Personen, Orte, Organisationen, Muster, Ereignisse, eine Zeitachse und ein Protokoll."}
      </Typography>
      {status && status.sourceCount === 0 && (
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ mt: 1.25, maxWidth: 560, mx: "auto", lineHeight: 1.6 }}
        >
          Es liegen aktuell noch keine kompilierbaren Quellen im Vault. Sobald Notizen, Tagebuch,
          Meditationen, Transkripte oder Dokumente im Vault sind, kann das Wiki kompiliert werden.
        </Typography>
      )}
      <Button
        variant="contained"
        onClick={() => void handleCompile()}
        disabled={busyForActions}
        startIcon={compileButtonIcon}
        sx={{ mt: 2.5 }}
      >
        {compileButtonLabel}
      </Button>
    </Paper>
  );

  /* ------------------------------ Artikelansicht --------------------------- */

  const renderArticle = (): ReactNode => {
    if (!displayedPath) {
      if (detailLoading) return <ArticleSkeleton />;
      return emptyState;
    }
    const errorAlert = displayedError ? (
      <Alert
        severity="error"
        sx={{ mb: shownDetail ? 2 : 0 }}
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => void openPage(displayedPath)}
            disabled={detailLoading || areaBusy}
          >
            Erneut versuchen
          </Button>
        }
      >
        {displayedError}
      </Alert>
    ) : null;

    if (!shownDetail) {
      if (detailLoading) return <ArticleSkeleton />;
      return errorAlert ?? <ArticleSkeleton />;
    }

    const body = shownDetail.body.trim();
    const pageTitle = shownDetail.title?.trim() || headingTitle;
    const pageFacts = readWikiPageFacts(shownDetail.frontmatter);

    return (
      <>
        {errorAlert}
        <Paper
          variant="outlined"
          sx={{ p: { xs: 2, sm: 3 }, borderRadius: 2, minHeight: 280 }}
        >
          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={1}
            justifyContent="space-between"
            alignItems={{ xs: "flex-start", sm: "flex-start" }}
            useFlexGap
            sx={{ mb: 1.5 }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                <Typography
                  variant="h5"
                  component="h2"
                  sx={{ fontWeight: 700, overflowWrap: "anywhere", lineHeight: 1.3 }}
                >
                  {headingTitle}
                </Typography>
                {displayedKindLabel && (
                  <Chip size="small" variant="outlined" label={displayedKindLabel} />
                )}
                {isEntityPage && aiHasPage && (
                  <Chip
                    size="small"
                    color="info"
                    variant="outlined"
                    icon={<AutoAwesomeIcon />}
                    label="KI-Wissensseite"
                  />
                )}
                {pageFacts.aiRecognized && (
                  <Chip
                    size="small"
                    color="info"
                    variant="outlined"
                    icon={<AutoAwesomeIcon />}
                    label="KI-erkannt"
                  />
                )}
              </Stack>
            </Box>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
              sx={{ flexShrink: 0 }}
            >
              {mergeTarget && (
                <Button
                  component={Link}
                  to={entityMergeUrl(mergeTarget)}
                  size="small"
                  variant="outlined"
                  startIcon={<MergeIcon />}
                  title="Öffnet die Entitäten-Ansicht und dort den Zusammenführen-Dialog für diese Entität"
                >
                  Zusammenführen
                </Button>
              )}
              <WikiInfoButton
                key={`page-info-${activeTab}`}
                label="Über diese Seite"
                paperWidth={440}
              >
                {(close) => renderInfoPanel(close)}
              </WikiInfoButton>
            </Stack>
          </Stack>

          {isEntityPage && displayedPath && (
            <EntityAiWikiSection
              key={displayedPath}
              pagePath={displayedPath}
              knowledgeStatus={knowledgeStatus}
              knowledgeStatusLoading={knowledgeStatusLoading}
              syncing={syncingKnowledge}
              busy={busyForActions}
              onSyncKnowledge={() => void handleSyncKnowledge()}
              onRefreshStatus={refreshKnowledgeStatus}
              onMetaChange={handleAiMetaChange}
              onBusyChange={handleAiBusyChange}
              refreshSignal={aiRefreshSignal}
            />
          )}

          {isEntityPage && displayedPath ? (
            <>
              {body ? (
                aiHasPage ? (
                  <Accordion
                    disableGutters
                    variant="outlined"
                    sx={{ borderRadius: 2, "&::before": { display: "none" } }}
                  >
                    <AccordionSummary
                      expandIcon={<ExpandMoreIcon />}
                      aria-controls="wiki-deterministic-content"
                    >
                      <Box>
                        <Typography
                          variant="subtitle2"
                          component="div"
                          sx={{ fontWeight: 700 }}
                        >
                          Quellen &amp; Erwähnungen (deterministisch)
                        </Typography>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          component="div"
                          sx={{ mt: 0.25, lineHeight: 1.5 }}
                        >
                          Unveränderter Compiler-Inhalt – bleibt auch mit KI-Wissensseite erhalten.
                        </Typography>
                      </Box>
                    </AccordionSummary>
                    <AccordionDetails id="wiki-deterministic-content">
                      <WikiMarkdown
                        body={shownDetail.body}
                        currentPath={shownDetail.path}
                        onNavigate={handleSelectPage}
                        onLinkIssue={handleLinkIssue}
                        title={pageTitle}
                      />
                    </AccordionDetails>
                  </Accordion>
                ) : (
                  <WikiMarkdown
                    body={shownDetail.body}
                    currentPath={shownDetail.path}
                    onNavigate={handleSelectPage}
                    onLinkIssue={handleLinkIssue}
                    title={pageTitle}
                  />
                )
              ) : !aiHasPage ? (
                <Typography variant="body2" color="text.secondary">
                  Diese Seite enthält noch keinen Inhalt.
                </Typography>
              ) : null}
            </>
          ) : body ? (
            <WikiMarkdown
              body={shownDetail.body}
              currentPath={shownDetail.path}
              onNavigate={handleSelectPage}
              onLinkIssue={handleLinkIssue}
              title={pageTitle}
            />
          ) : (
            <Typography variant="body2" color="text.secondary">
              Diese Seite enthält noch keinen Inhalt.
            </Typography>
          )}
        </Paper>
      </>
    );
  };

  /* ------------------------------ Seitenliste ------------------------------ */

  const pageListItems = pages.map((page) => {
    const selected = page.path === selectedPath;
    const kindLabel = getPageKindLabel(page);
    return (
      <ListItemButton
        key={page.path}
        selected={selected}
        onClick={() => handleSelectPage(page.path)}
        disabled={areaBusy}
        sx={{
          mx: 0.75,
          borderRadius: 1.5,
          alignItems: "flex-start",
          py: 0.75,
          px: 1,
        }}
      >
        <ListItemIcon
          sx={{
            minWidth: 30,
            mt: 0.125,
            color: selected ? "primary.main" : "text.secondary",
          }}
        >
          {getPageKindIcon(page)}
        </ListItemIcon>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography
            variant="body2"
            component="div"
            sx={{
              fontWeight: selected ? 600 : 500,
              overflowWrap: "anywhere",
              lineHeight: 1.35,
            }}
          >
            {page.title || page.path}
          </Typography>
          <Typography
            variant="caption"
            color="text.secondary"
            component="div"
            sx={{ mt: 0.25 }}
          >
            {kindLabel}
            {page.date ? ` · ${formatDay(page.date)}` : ""}
          </Typography>
        </Box>
      </ListItemButton>
    );
  });

  const pageListCard = (
    <Paper
      variant="outlined"
      sx={{
        borderRadius: 2,
        overflow: "hidden",
        ...(isWide
          ? {
              position: "sticky",
              top: 88,
              maxHeight: "calc(100vh - 112px)",
              overflowY: "auto",
            }
          : isDesktop
            ? { maxHeight: "32vh", overflowY: "auto" }
            : {}),
      }}
    >
      <Stack
        direction="row"
        justifyContent="space-between"
        alignItems="center"
        sx={{ px: 1.75, py: 1.25 }}
      >
        <Typography variant="subtitle2" fontWeight={700}>
          Seiten
        </Typography>
        <Chip size="small" variant="outlined" label={pages.length} />
      </Stack>
      <Divider />
      {pages.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ px: 1.75, py: 1.5 }}>
          Noch keine Seiten vorhanden.
        </Typography>
      ) : (
        <List dense disablePadding sx={{ py: 0.75 }}>
          {pageListItems}
        </List>
      )}
    </Paper>
  );

  const mobilePageList = (
    <Accordion
      disableGutters
      variant="outlined"
      expanded={mobileListOpen}
      onChange={(_event, expanded) => setMobileListOpen(expanded)}
      sx={{ borderRadius: 2, "&::before": { display: "none" } }}
    >
      <AccordionSummary aria-controls="wiki-mobile-pages" id="wiki-mobile-pages-header">
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ minWidth: 0 }}
        >
          <Typography variant="subtitle2" fontWeight={700}>
            Seiten
          </Typography>
          <Chip size="small" variant="outlined" label={pages.length} />
          {selectedSummary && (
            <Typography
              variant="caption"
              color="text.secondary"
              component="span"
              noWrap
              sx={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {selectedSummary.title || selectedSummary.path}
            </Typography>
          )}
        </Stack>
      </AccordionSummary>
      <AccordionDetails id="wiki-mobile-pages" sx={{ pt: 0 }}>
        {pages.length === 0 ? (
          <Typography variant="body2" color="text.secondary">
            Noch keine Seiten vorhanden.
          </Typography>
        ) : (
          <List dense disablePadding sx={{ maxHeight: "50vh", overflowY: "auto" }}>
            {pageListItems}
          </List>
        )}
      </AccordionDetails>
    </Accordion>
  );

  /* ------------------------------ Layout-Teile ----------------------------- */

  const leftColumnSx: SxProps<Theme> = isWide
    ? { minWidth: 0 }
    : isDesktop
      ? {
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          gap: 2,
          position: "sticky",
          top: 88,
          maxHeight: "calc(100vh - 112px)",
          overflowY: "auto",
          pr: 0.5,
          "& > *": { flexShrink: 0 },
        }
      : { minWidth: 0 };

  const showTopKnowledgeBar = activeTab !== "pages" || !isDesktop || (!initialLoading && !status);

  const pagesContent = (
    <Box>
      {loadError && (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => void loadInitial()}
              disabled={busyForActions}
            >
              Erneut versuchen
            </Button>
          }
        >
          {loadError}
        </Alert>
      )}

      {compileError && (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          onClose={() => setCompileError(null)}
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => void handleCompile()}
              disabled={busyForActions}
            >
              Erneut kompilieren
            </Button>
          }
        >
          {compileError}
        </Alert>
      )}

      {lastCompile && (
        <Alert
          severity={lastCompile.changed ? "success" : "info"}
          sx={{ mb: 2 }}
          onClose={() => setLastCompile(null)}
        >
          {lastCompile.changed
            ? `Wiki kompiliert: ${lastCompile.added.length} neu, ${lastCompile.updated.length} aktualisiert, ${lastCompile.removed.length} entfernt.`
            : "Keine Änderungen – die Quellen sind unverändert, die Seiten wurden nicht angefasst."}
        </Alert>
      )}

      {!initialLoading && !status && !loadError && (
        <Alert
          severity="error"
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => void loadInitial()}
              disabled={busyForActions}
            >
              Erneut versuchen
            </Button>
          }
        >
          Wiki konnte nicht geladen werden.
        </Alert>
      )}

      {(initialLoading || status) && (
        <>
          {status?.stale && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => void handleCompile()}
                  disabled={busyForActions}
                >
                  Jetzt kompilieren
                </Button>
              }
            >
              {status.compiled
                ? "Das Wiki ist veraltet: Seit dem letzten Kompilieren haben sich deine Quellen geändert."
                : status.sourceCount > 0
                  ? `Das Wiki wurde noch nicht kompiliert – ${status.sourceCount} Quelle${status.sourceCount === 1 ? "" : "n"} ${status.sourceCount === 1 ? "ist" : "sind"} bereit.`
                  : "Das Wiki wurde noch nicht kompiliert."}
            </Alert>
          )}

          {pendingCards && pendingCardsTotal > 0 && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => handleSelectPage(PENDING_CARDS_PATH)}
                  disabled={busyForActions}
                >
                  Prüfkarten anzeigen
                </Button>
              }
            >
              <strong>Prüfkarten:</strong> {pendingCardsTotal} offene
              {pendingCardsTotal === 1 ? " Prüfkarte" : " Prüfkarten"} warten auf deine Prüfung
              {pendingDetail ? ` (${pendingDetail})` : ""}.
              {pendingMergeDetail && (
                <Typography variant="body2" component="div" sx={{ mt: 0.75 }}>
                  {pendingMergeDetail}
                </Typography>
              )}
            </Alert>
          )}

          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: isWide
                ? "236px minmax(0, 1fr) 304px"
                : isDesktop
                  ? "264px minmax(0, 1fr)"
                  : "minmax(0, 1fr)",
              gap: { xs: 2, md: 2.5 },
              alignItems: "start",
            }}
          >
            <Box sx={leftColumnSx}>
              {showInitialSkeleton ? (
                <PageListSkeleton />
              ) : isDesktop ? (
                pageListCard
              ) : (
                mobilePageList
              )}
              {isDesktop && !isWide && renderInfoPanel()}
            </Box>

            <Box ref={contentRef} sx={{ minWidth: 0, scrollMarginTop: "84px" }}>
              {showInitialSkeleton ? (
                <ArticleSkeleton />
              ) : (
                <BusyArea
                  busy={detailLoading && !areaBusy}
                  label="Seite wird geladen …"
                  block
                >
                  {renderArticle()}
                </BusyArea>
              )}
            </Box>

            {isWide && (
              <Box
                sx={{
                  minWidth: 0,
                  position: "sticky",
                  top: 88,
                  maxHeight: "calc(100vh - 112px)",
                  overflowY: "auto",
                  pr: 0.5,
                }}
              >
                {renderInfoPanel()}
              </Box>
            )}
          </Box>
        </>
      )}
    </Box>
  );

  const showPages = visitedTabs.pages || activeTab === "pages";
  const showEntities = visitedTabs.entities || activeTab === "entities";
  const showGraph = visitedTabs.graph || activeTab === "graph";

  /* --------------------------------- Render -------------------------------- */

  return (
    <Box sx={{ maxWidth: MAX_WIDTH, mx: "auto" }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        justifyContent="space-between"
        alignItems={{ xs: "flex-start", sm: "flex-start" }}
        useFlexGap
        sx={{ mb: 1 }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography variant="h4" component="h1">
              Wiki
            </Typography>
            <WikiInfoButton label="Über das Wiki" paperWidth={480}>
              <AboutWikiContent />
            </WikiInfoButton>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, lineHeight: 1.55 }}>
            Wissensbibliothek aus deinen Vault-Quellen.
          </Typography>
        </Box>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ flexShrink: 0 }}
        >
          {status?.stale && (
            <Chip
              size="small"
              color="warning"
              icon={<WarningIcon />}
              label="veraltet"
              variant="outlined"
            />
          )}
          <Button
            variant="contained"
            onClick={() => void handleCompile()}
            disabled={busyForActions}
            startIcon={compileButtonIcon}
          >
            {compileButtonLabel}
          </Button>
        </Stack>
      </Stack>

      {tabs}

      {showTopKnowledgeBar && (
        <KnowledgeStatusBar
          variant="compact"
          status={knowledgeStatus}
          loading={knowledgeStatusLoading}
          error={knowledgeStatusError}
          actionError={knowledgeActionError}
          syncing={syncingKnowledge}
          buildingAll={buildingAllPages}
          busy={busyForActions}
          onRefresh={() => void loadKnowledgeStatus("initial")}
          onSync={() => void handleSyncKnowledge()}
          onBuildAll={() => void handleBuildAllPages()}
          onDismissActionError={() => setKnowledgeActionError(null)}
        />
      )}

      <BusyArea busy={areaBusy} label={areaBusyLabel} block>
        {showPages && (
          <Box sx={{ display: activeTab === "pages" ? "block" : "none" }}>{pagesContent}</Box>
        )}
        {showEntities && (
          <Box sx={{ display: activeTab === "entities" ? "block" : "none" }}>
            <EntitiesPanel />
          </Box>
        )}
        {showGraph && (
          <Box sx={{ display: activeTab === "graph" ? "block" : "none" }}>
            <WikiGraphPanel
              initialFocusPath={graphInitialFocus}
              onOpenWikiPage={handleOpenGraphPage}
              onSyncKnowledge={() => void handleSyncKnowledge()}
              syncing={syncingKnowledge}
              active={activeTab === "graph"}
              refreshSignal={graphRefreshSignal}
            />
          </Box>
        )}
      </BusyArea>
    </Box>
  );
}
