import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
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
  LinearProgress,
  List,
  ListItemButton,
  ListItemIcon,
  Paper,
  Stack,
  Tab,
  Tabs,
  Typography,
} from "@mui/material";
import {
  ArticleOutlined as ArticleIcon,
  AutoAwesome as PatternIcon,
  BusinessOutlined as OrganizationIcon,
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
  type WikiCounts,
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
import { isKnowledgeEntityPagePath } from "../components/wiki/knowledgeShared";
import { EntitiesPanel } from "../components/entities/EntitiesPanel";
import { useNotify } from "../context/NotifyContext";
import { formatDateTime, formatDay } from "../utils/format";

const INDEX_PATH = "wiki/index.md";
const PENDING_CARDS_PATH = "reviews/pending-cards.md";
const MAX_WIDTH = 1100;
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
      if (page.path.startsWith("wiki/patterns/")) return <PatternIcon {...iconProps} />;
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

function formatCountsLine(counts: WikiCounts): string {
  return [
    `Quellen: ${counts.sources}`,
    `Seiten: ${counts.pages}`,
    `Themen: ${counts.themes}`,
    `Personen: ${counts.people}`,
    `Orte: ${counts.places}`,
    `Organisationen: ${counts.organizations}`,
    `Muster: ${counts.patterns}`,
    `Ereignisse: ${counts.events}`,
    `Zeitachse: ${counts.timeline}`,
  ].join(" · ");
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

/**
 * Phase-6-Wiki: deterministische Wissensbibliothek aus den eigenen Vault-Quellen.
 * Die Seiten sind abgeleitete Artefakte und werden hier nur gelesen; bearbeitet
 * wird ausschließlich über Quellen bzw. Prüfkarten.
 */
export function WikiPage() {
  const notify = useNotify();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const pageParam = searchParams.get("page");
  const activeTab: "pages" | "entities" | "graph" =
    tabParam === "graph"
      ? "graph"
      : tabParam === "entitaeten" || tabParam === "entities"
        ? "entities"
        : "pages";

  const handleTabChange = (_event: unknown, value: unknown) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value === "entities") next.set("tab", "entitaeten");
        else if (value === "graph") next.set("tab", "graph");
        else next.delete("tab");
        return next;
      },
      { replace: true }
    );
  };

  const tabs = (
    <Tabs
      value={activeTab}
      onChange={handleTabChange}
      aria-label="Wiki-Bereiche"
      sx={{ mb: 2.5, borderBottom: 1, borderColor: "divider" }}
    >
      <Tab value="pages" label="Seiten" />
      <Tab value="entities" label="Entitäten" />
      <Tab value="graph" label="Graph" />
    </Tabs>
  );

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

  // Ob die aktuell gewählte Entitätsseite eine KI-Wissensseite hat – steuert,
  // ob der deterministische Inhalt eingeklappt unter der KI-Seite erscheint.
  const [aiPagePresence, setAiPagePresence] = useState<{
    path: string;
    hasPage: boolean;
  } | null>(null);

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

  const openPage = useCallback(
    async (path: string, options?: { syncUrl?: boolean }) => {
      const requestId = ++detailRequestRef.current;
      selectedPathRef.current = path;
      setSelectedPath(path);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(true);
      if (options?.syncUrl !== false) setPageParam(path);
      try {
        const page = await getWikiPage(path);
        if (!mountedRef.current || requestId !== detailRequestRef.current) return;
        setDetail(page);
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
  const shouldPollKnowledge = knowledgePollBoost || knowledgePollActive;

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

  const triggerKnowledgePoll = useCallback(() => {
    setKnowledgePollBoost(true);
  }, []);

  const handleSyncKnowledge = useCallback(async () => {
    if (syncingKnowledgeRef.current) return;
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
      if (result.skippedLocalOnly > 0) {
        parts.push(
          `${result.skippedLocalOnly} lokal-only Quelle${result.skippedLocalOnly === 1 ? "" : "n"} übersprungen`
        );
      }
      notify(
        parts.length > 0
          ? `Wissensbasis: ${parts.join(" · ")}.`
          : "Wissensbasis ist aktuell – nichts zu tun.",
        result.queued > 0 ? "info" : "success"
      );
      if (result.queued > 0) triggerKnowledgePoll();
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
    }
  }, [loadKnowledgeStatus, notify, triggerKnowledgePoll]);

  const handleBuildAllPages = useCallback(async () => {
    if (buildingAllRef.current) return;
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
    }
  }, [loadKnowledgeStatus, notify, triggerKnowledgePoll]);

  const refreshKnowledgeStatus = useCallback(() => {
    void loadKnowledgeStatus("silent");
  }, [loadKnowledgeStatus]);

  const handleAiPagePresenceChange = useCallback((hasPage: boolean) => {
    const path = selectedPathRef.current;
    if (!path) return;
    setAiPagePresence({ path, hasPage });
  }, []);

  const scrollToContent = useCallback(() => {
    if (typeof window === "undefined") return;
    if (!window.matchMedia("(max-width: 899.95px)").matches) return;
    window.requestAnimationFrame(() => {
      contentRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  const handleSelectPage = useCallback(
    (path: string) => {
      if (compilingRef.current) return;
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
      if (compilingRef.current) return;
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          next.delete("tab");
          next.set("page", path);
          return next;
        },
        { replace: true }
      );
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

  const handleCompile = async () => {
    if (compilingRef.current) return;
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
    } catch (err) {
      if (!mountedRef.current) return;
      setCompileError(getWikiApiErrorMessage(err, "Das Wiki konnte nicht kompiliert werden."));
    } finally {
      compilingRef.current = false;
      if (mountedRef.current) setCompiling(false);
    }
  };

  const selectedSummary = useMemo(
    () => (selectedPath ? pages.find((page) => page.path === selectedPath) ?? null : null),
    [pages, selectedPath]
  );
  const currentDetail = detail && selectedPath === detail.path ? detail : null;
  const selectedMeta: Pick<WikiPageSummary, "kind" | "path" | "title" | "date"> | null = selectedPath
    ? currentDetail
      ? currentDetail
      : selectedSummary ?? {
          kind: "wiki_page",
          path: selectedPath,
          title: fallbackPageTitle(selectedPath),
          date: null,
        }
    : null;
  const selectedKindLabel = selectedMeta ? getPageKindLabel(selectedMeta) : "Seite";
  const headingTitle = selectedPath
    ? currentDetail?.title?.trim() || selectedSummary?.title?.trim() || fallbackPageTitle(selectedPath)
    : "";
  const isEntitySelected = Boolean(selectedPath && isKnowledgeEntityPagePath(selectedPath));
  const aiHasPage = Boolean(
    selectedPath && aiPagePresence?.path === selectedPath && aiPagePresence.hasPage
  );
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

  const summaryCards = status
    ? [
        {
          label: "Quellen",
          value: String(status.counts.sources),
          hint: status.sourceCount !== status.counts.sources ? `aktuell: ${status.sourceCount}` : null,
        },
        { label: "Seiten", value: String(status.counts.pages), hint: null },
        { label: "Themen", value: String(status.counts.themes), hint: null },
        { label: "Personen", value: String(status.counts.people), hint: null },
        { label: "Orte", value: String(status.counts.places), hint: null },
        { label: "Organisationen", value: String(status.counts.organizations), hint: null },
        { label: "Muster", value: String(status.counts.patterns), hint: null },
        {
          label: "Zuletzt kompiliert",
          value: status.compiledAt ? formatDateTime(status.compiledAt) : "noch nie",
          hint: status.stale ? "veraltet" : null,
        },
      ]
    : [];

  const compileButtonLabel = compiling
    ? "Wiki wird kompiliert…"
    : status?.compiled
      ? "Neu kompilieren"
      : "Wiki kompilieren";
  const compileButtonIcon = compiling ? (
    <CircularProgress size={16} color="inherit" />
  ) : status?.compiled ? (
    <RefreshIcon />
  ) : (
    <MenuBookIcon />
  );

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
            ? "Wähle links eine Seite aus, um sie zu lesen."
            : "Das Wiki enthält aktuell keine Seiten. Prüfe deine Vault-Quellen und kompiliere erneut."
          : pages.length > 0
            ? "Wähle links eine Seite aus oder kompiliere das Wiki, um die Inhalte aus deinen Vault-Quellen zu erzeugen."
            : "Mit „Wiki kompilieren“ erzeugt TaskMaster aus deinen Vault-Quellen Seiten zu Themen, Personen, Orten, Organisationen, Mustern, Ereignissen, einer Zeitachse und ein Protokoll – deterministisch und ohne KI. Deine Rohquellen bleiben dabei unverändert."}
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
        disabled={compiling || initialLoading}
        startIcon={compileButtonIcon}
        sx={{ mt: 2.5 }}
      >
        {compileButtonLabel}
      </Button>
    </Paper>
  );

  return (
    <Box sx={{ maxWidth: MAX_WIDTH, mx: "auto" }}>
      {activeTab === "entities" ? (
        <>
          <Typography variant="h4" component="h1" sx={{ mb: 1.5 }}>
            Wiki
          </Typography>
          {tabs}
          <KnowledgeStatusBar
            status={knowledgeStatus}
            loading={knowledgeStatusLoading}
            error={knowledgeStatusError}
            actionError={knowledgeActionError}
            syncing={syncingKnowledge}
            buildingAll={buildingAllPages}
            onRefresh={() => void loadKnowledgeStatus("initial")}
            onSync={() => void handleSyncKnowledge()}
            onBuildAll={() => void handleBuildAllPages()}
            onDismissActionError={() => setKnowledgeActionError(null)}
          />
          <EntitiesPanel />
        </>
      ) : activeTab === "graph" ? (
        <>
          <Typography variant="h4" component="h1" sx={{ mb: 1.5 }}>
            Wiki
          </Typography>
          {tabs}
          <KnowledgeStatusBar
            status={knowledgeStatus}
            loading={knowledgeStatusLoading}
            error={knowledgeStatusError}
            actionError={knowledgeActionError}
            syncing={syncingKnowledge}
            buildingAll={buildingAllPages}
            onRefresh={() => void loadKnowledgeStatus("initial")}
            onSync={() => void handleSyncKnowledge()}
            onBuildAll={() => void handleBuildAllPages()}
            onDismissActionError={() => setKnowledgeActionError(null)}
          />
          <WikiGraphPanel
            initialFocusPath={graphInitialFocus}
            onOpenWikiPage={handleOpenGraphPage}
            onSyncKnowledge={() => void handleSyncKnowledge()}
            syncing={syncingKnowledge}
          />
        </>
      ) : (
        <>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        justifyContent="space-between"
        alignItems={{ xs: "flex-start", sm: "flex-start" }}
        useFlexGap
        sx={{ mb: 1 }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="h4" component="h1">
            Wiki
          </Typography>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 1, maxWidth: 840, lineHeight: 1.6 }}
          >
            Das Wiki ist eine deterministische Wissensbibliothek, die aus deinen eigenen Vault-Quellen –
            Notizen, Tagebuch, Meditation, Transkripten und Dokumenten – kompiliert wird. Der Compiler
            selbst nutzt keine KI; deine Rohquellen bleiben unverändert, und Konflikte werden nicht
            still überschrieben, sondern als Prüfkarten sichtbar. Für Entitätsseiten kannst du
            zusätzlich eine KI-Wissensseite aus Destillaten erzeugen – der deterministische Inhalt
            bleibt als Quellen- und Erwähnungsansicht erhalten.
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
            disabled={compiling || initialLoading}
            startIcon={compileButtonIcon}
          >
            {compileButtonLabel}
          </Button>
        </Stack>
      </Stack>

      <Typography
        variant="caption"
        color="text.secondary"
        component="p"
        sx={{ mb: 2, maxWidth: 940, lineHeight: 1.55 }}
      >
        <InfoIcon sx={{ fontSize: 14, mr: 0.5, verticalAlign: "text-bottom" }} />
        Manuelle Änderungen an Wiki-Seiten werden beim Kompilieren bewahrt und als Konflikt in den
        Prüfkarten gemeldet, statt überschrieben zu werden. Zum Auflösen eine Seite wiederherstellen bzw.
        löschen oder die Rohquelle bearbeiten und erneut kompilieren.
      </Typography>

      {tabs}

      <KnowledgeStatusBar
        status={knowledgeStatus}
        loading={knowledgeStatusLoading}
        error={knowledgeStatusError}
        actionError={knowledgeActionError}
        syncing={syncingKnowledge}
        buildingAll={buildingAllPages}
        onRefresh={() => void loadKnowledgeStatus("initial")}
        onSync={() => void handleSyncKnowledge()}
        onBuildAll={() => void handleBuildAllPages()}
        onDismissActionError={() => setKnowledgeActionError(null)}
      />

      {compiling && (
        <Box sx={{ mb: 2 }} role="status" aria-live="polite">
          <LinearProgress aria-label="Wiki wird kompiliert" sx={{ borderRadius: 1 }} />
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
            Wiki wird kompiliert – Quellen werden ausgewertet, Seiten geschrieben und Prüfkarten geprüft.
          </Typography>
        </Box>
      )}

      {initialLoading ? (
        <Paper variant="outlined" sx={{ p: 5, textAlign: "center", borderRadius: 2 }}>
          <CircularProgress size={28} />
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
            Wiki wird geladen…
          </Typography>
        </Paper>
      ) : (
        <>
          {loadError && (
            <Alert
              severity="error"
              sx={{ mb: 2 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => void loadInitial()}
                  disabled={initialLoading}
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
                  disabled={compiling}
                >
                  Erneut kompilieren
                </Button>
              }
            >
              {compileError}
            </Alert>
          )}

          {status ? (
            <>
              {status.stale && (
                <Alert
                  severity="warning"
                  sx={{ mb: 2 }}
                  action={
                    <Button
                      color="inherit"
                      size="small"
                      onClick={() => void handleCompile()}
                      disabled={compiling}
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
                      disabled={compiling}
                    >
                      Prüfkarten anzeigen
                    </Button>
                  }
                >
                  <strong>Prüfkarten:</strong> {pendingCardsTotal} offene
                  {pendingCardsTotal === 1 ? " Prüfkarte" : " Prüfkarten"} warten auf deine Prüfung
                  {pendingDetail ? ` (${pendingDetail})` : ""}. Manuelle Änderungen an Wiki-Seiten werden
                  nicht überschrieben, sondern hier zur Prüfung gemeldet.
                  {pendingMergeDetail && (
                    <Typography variant="body2" sx={{ mt: 0.75 }}>
                      {pendingMergeDetail}
                    </Typography>
                  )}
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
                    : "Keine Änderungen – die Quellen sind unverändert, die Seiten wurden nicht angefasst."}{" "}
                  Stand: {formatCountsLine(lastCompile.counts)}.
                </Alert>
              )}

              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: {
                    xs: "repeat(2, minmax(0, 1fr))",
                    sm: "repeat(3, minmax(0, 1fr))",
                    md: "repeat(4, minmax(0, 1fr))",
                  },
                  gap: 1.25,
                  mb: 2.5,
                }}
              >
                {summaryCards.map((card) => (
                  <Paper
                    key={card.label}
                    variant="outlined"
                    sx={{ px: 1.75, py: 1.25, borderRadius: 2, minWidth: 0 }}
                  >
                    <Typography variant="caption" color="text.secondary" component="div">
                      {card.label}
                    </Typography>
                    <Typography
                      variant="h6"
                      component="div"
                      sx={{
                        fontWeight: 700,
                        lineHeight: 1.35,
                        overflowWrap: "anywhere",
                        fontSize: card.label === "Zuletzt kompiliert" ? "0.95rem" : undefined,
                      }}
                    >
                      {card.value}
                    </Typography>
                    {card.hint && (
                      <Typography
                        variant="caption"
                        color={card.hint === "veraltet" ? "warning.main" : "text.secondary"}
                        component="div"
                        sx={{ mt: 0.25 }}
                      >
                        {card.hint}
                      </Typography>
                    )}
                  </Paper>
                ))}
              </Box>

              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: { xs: "1fr", md: "292px minmax(0, 1fr)" },
                  gap: 2.5,
                  alignItems: "start",
                }}
              >
                <Paper
                  variant="outlined"
                  sx={{
                    borderRadius: 2,
                    overflow: "hidden",
                    position: { md: "sticky" },
                    top: { md: 88 },
                    maxHeight: { md: "calc(100vh - 112px)" },
                    overflowY: { md: "auto" },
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
                      {pages.map((page) => {
                        const selected = page.path === selectedPath;
                        const kindLabel = getPageKindLabel(page);
                        return (
                          <ListItemButton
                            key={page.path}
                            selected={selected}
                            onClick={() => handleSelectPage(page.path)}
                            disabled={compiling}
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
                      })}
                    </List>
                  )}
                </Paper>

                <Box ref={contentRef} sx={{ minWidth: 0, scrollMarginTop: "84px" }}>
                  {selectedPath && selectedMeta ? (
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
                          <Typography
                            variant="h5"
                            component="h2"
                            sx={{ fontWeight: 700, overflowWrap: "anywhere", lineHeight: 1.3 }}
                          >
                            {headingTitle}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            component="div"
                            sx={{
                              mt: 0.5,
                              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                              overflowWrap: "anywhere",
                            }}
                          >
                            {selectedPath}
                          </Typography>
                        </Box>
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                          <Chip size="small" variant="outlined" label={selectedKindLabel} />
                          {selectedMeta.date && (
                            <Chip size="small" variant="outlined" label={formatDay(selectedMeta.date)} />
                          )}
                        </Stack>
                      </Stack>
                      {isEntitySelected && selectedPath && (
                        <EntityAiWikiSection
                          key={selectedPath}
                          pagePath={selectedPath}
                          knowledgeStatus={knowledgeStatus}
                          knowledgeStatusLoading={knowledgeStatusLoading}
                          syncing={syncingKnowledge}
                          onSyncKnowledge={() => void handleSyncKnowledge()}
                          onRefreshStatus={refreshKnowledgeStatus}
                          onAiPagePresenceChange={handleAiPagePresenceChange}
                          refreshSignal={aiRefreshSignal}
                        />
                      )}

                      <Divider sx={{ mb: 2 }} />

                      {detailLoading ? (
                        <Box
                          role="status"
                          aria-live="polite"
                          sx={{
                            display: "flex",
                            alignItems: "center",
                            gap: 1.25,
                            py: 3,
                            color: "text.secondary",
                          }}
                        >
                          <CircularProgress size={20} />
                          <Typography variant="body2">Seite wird geladen…</Typography>
                        </Box>
                      ) : detailError ? (
                        <Alert
                          severity="error"
                          action={
                            <Button
                              color="inherit"
                              size="small"
                              onClick={() => void openPage(selectedPath)}
                            >
                              Erneut versuchen
                            </Button>
                          }
                        >
                          {detailError}
                        </Alert>
                      ) : currentDetail ? (
                        currentDetail.body.trim() ? (
                          isEntitySelected ? (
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
                                      Unveränderter Compiler-Inhalt – bleibt auch mit
                                      KI-Wissensseite erhalten.
                                    </Typography>
                                  </Box>
                                </AccordionSummary>
                                <AccordionDetails>
                                  <WikiMarkdown
                                    body={currentDetail.body}
                                    currentPath={currentDetail.path}
                                    onNavigate={handleSelectPage}
                                    onLinkIssue={handleLinkIssue}
                                  />
                                </AccordionDetails>
                              </Accordion>
                            ) : (
                              <Box>
                                <Typography
                                  variant="subtitle1"
                                  component="h3"
                                  sx={{ fontWeight: 700, mb: 0.5 }}
                                >
                                  Quellen &amp; Erwähnungen (deterministisch)
                                </Typography>
                                <Typography
                                  variant="caption"
                                  color="text.secondary"
                                  component="p"
                                  sx={{ mb: 1.5, lineHeight: 1.55 }}
                                >
                                  Deterministisch aus deinen Quellen kompiliert – ohne KI. Ergänze
                                  bei Bedarf oben eine KI-Wissensseite; diese Quellen- und
                                  Erwähnungsansicht bleibt in jedem Fall erhalten.
                                </Typography>
                                <WikiMarkdown
                                  body={currentDetail.body}
                                  currentPath={currentDetail.path}
                                  onNavigate={handleSelectPage}
                                  onLinkIssue={handleLinkIssue}
                                />
                              </Box>
                            )
                          ) : (
                            <WikiMarkdown
                              body={currentDetail.body}
                              currentPath={currentDetail.path}
                              onNavigate={handleSelectPage}
                              onLinkIssue={handleLinkIssue}
                            />
                          )
                        ) : (
                          <Typography variant="body2" color="text.secondary">
                            Diese Seite enthält noch keinen Inhalt.
                          </Typography>
                        )
                      ) : null}
                    </Paper>
                  ) : (
                    emptyState
                  )}
                </Box>
              </Box>
            </>
          ) : (
            !loadError && (
              <Alert
                severity="error"
                action={
                  <Button color="inherit" size="small" onClick={() => void loadInitial()}>
                    Erneut versuchen
                  </Button>
                }
              >
                Wiki konnte nicht geladen werden.
              </Alert>
            )
          )}
        </>
      )}
        </>
      )}
    </Box>
  );
}
