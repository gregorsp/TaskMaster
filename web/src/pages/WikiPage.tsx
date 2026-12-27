import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import {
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
import { WikiMarkdown } from "../components/wiki/WikiMarkdown";
import { EntitiesPanel } from "../components/entities/EntitiesPanel";
import { useNotify } from "../context/NotifyContext";
import { formatDateTime, formatDay } from "../utils/format";

const INDEX_PATH = "wiki/index.md";
const PENDING_CARDS_PATH = "reviews/pending-cards.md";
const MAX_WIDTH = 1100;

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
  const activeTab: "pages" | "entities" =
    tabParam === "entitaeten" || tabParam === "entities" ? "entities" : "pages";

  const handleTabChange = (_event: unknown, value: unknown) => {
    const next = new URLSearchParams(searchParams);
    if (value === "entities") next.set("tab", "entitaeten");
    else next.delete("tab");
    setSearchParams(next, { replace: true });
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

  const mountedRef = useRef(true);
  const compilingRef = useRef(false);
  const loadRequestRef = useRef(0);
  const initialRunRef = useRef(0);
  const detailRequestRef = useRef(0);
  const selectedPathRef = useRef<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const clearDetail = useCallback(() => {
    detailRequestRef.current += 1;
    selectedPathRef.current = null;
    setSelectedPath(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  }, []);

  const openPage = useCallback(async (path: string) => {
    const requestId = ++detailRequestRef.current;
    selectedPathRef.current = path;
    setSelectedPath(path);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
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
  }, []);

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
    setInitialLoading(true);
    setLoadError(null);
    const result = await loadAll();
    if (!mountedRef.current || runId !== initialRunRef.current) return;
    if (result) {
      const current = selectedPathRef.current;
      if (current && result.pages.some((page) => page.path === current)) {
        void openPage(current);
      } else if (result.pages.some((page) => page.path === INDEX_PATH)) {
        void openPage(INDEX_PATH);
      } else {
        clearDetail();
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
    };
  }, [loadInitial]);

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

      if (target) await openPage(target);
      else clearDetail();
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
          <EntitiesPanel />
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
            Notizen, Tagebuch, Meditation, Transkripten und Dokumenten – kompiliert wird. Dabei kommt
            keine KI zum Einsatz. Deine Rohquellen bleiben unverändert; Konflikte werden nicht still
            überschrieben, sondern als Prüfkarten sichtbar.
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
                          <WikiMarkdown
                            body={currentDetail.body}
                            currentPath={currentDetail.path}
                            onNavigate={handleSelectPage}
                            onLinkIssue={handleLinkIssue}
                          />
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
