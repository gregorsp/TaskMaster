import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import {
  AddCircleOutline as AddFactIcon,
  AutoAwesome as AutoAwesomeIcon,
  History as HistoryIcon,
  InfoOutlined as InfoIcon,
  Refresh as RefreshIcon,
  Sync as SyncIcon,
  WarningAmber as WarningIcon,
} from "@mui/icons-material";
import {
  buildKnowledgeWikiPages,
  getKnowledgeWikiPage,
  type AiBlock,
  type AiWikiPageView,
  type CorrectionAudit,
  type KnowledgeCitation,
  type KnowledgeStatus,
  type KnowledgeWikiPageResponse,
} from "../../api/knowledgeApi";
import { useNotify } from "../../context/NotifyContext";
import { formatDateTime, formatDay } from "../../utils/format";
import { AiBlockView } from "./AiBlockView";
import { CorrectionDialog } from "./CorrectionDialog";
import { CorrectionHistoryDialog } from "./CorrectionHistoryDialog";
import { SourceEvidenceDialog, type EvidenceTarget } from "./SourceEvidenceDialog";
import {
  collectPageSources,
  fallbackEntityLabelFromPath,
  findPageBlock,
  getKnowledgeApiErrorMessage,
  knowledgeProviderLabel,
  knowledgeSourceKindLabel,
  truncateText,
  upsertCorrection,
} from "./knowledgeShared";

const POLL_INTERVAL_MS = 2500;
const BOOST_TIMEOUT_MS = 20000;

interface EntityAiWikiSectionProps {
  pagePath: string;
  knowledgeStatus: KnowledgeStatus | null;
  knowledgeStatusLoading: boolean;
  syncing: boolean;
  onSyncKnowledge: () => void;
  onRefreshStatus: () => void;
  onAiPagePresenceChange: (hasPage: boolean) => void;
  /** Wird erhöht, wenn „Alle KI-Seiten aktualisieren“ angestoßen wurde. */
  refreshSignal: number;
}

interface PendingSelection {
  blockId: string;
  selectedText: string;
  top: number;
  left: number;
}

type CorrectionDialogState =
  | { kind: "replace"; block: AiBlock; selectedText: string }
  | { kind: "add" }
  | null;

type BlockSelectionResolution =
  | { kind: "none" }
  | { kind: "cross" }
  | { kind: "single"; blockId: string; selectedText: string };

function normalizeSelectedText(value: string): string {
  return value.replace(/\u00a0/g, " ").replace(/\r\n/g, "\n").trim();
}

/** Text der Auswahl, beschnitten auf den Text-Span eines Aussage-Blocks. */
function extractIntersectionText(range: Range, blockElement: HTMLElement): string {
  const blockRange = document.createRange();
  blockRange.selectNodeContents(blockElement);
  const intersection = range.cloneRange();
  if (intersection.compareBoundaryPoints(Range.START_TO_START, blockRange) < 0) {
    intersection.setStart(blockRange.startContainer, blockRange.startOffset);
  }
  if (intersection.compareBoundaryPoints(Range.END_TO_END, blockRange) > 0) {
    intersection.setEnd(blockRange.endContainer, blockRange.endOffset);
  }
  const fragment = intersection.cloneContents();
  const container = document.createElement("div");
  container.appendChild(fragment);
  // Zitat-Chips stehen außerhalb des Text-Spans; falls die Auswahl sie
  // berührt, dürfen sie nicht Teil des ausgewählten Textes werden.
  container.querySelectorAll("[data-citation-chip]").forEach((element) => element.remove());
  return normalizeSelectedText(container.textContent ?? "");
}

/**
 * Ordnet die aktuelle Browser-Auswahl genau einem Aussage-Block zu.
 * `cross` bedeutet: Die Auswahl berührt mehrere Blöcke (oder Text außerhalb) –
 * dann wird keine Korrektur angeboten, sondern ein Hinweis angezeigt.
 */
function resolveBlockSelection(root: HTMLElement, range: Range): BlockSelectionResolution {
  const blockElements = Array.from(root.querySelectorAll<HTMLElement>("[data-block-id]"));
  const candidates: Array<{ blockId: string; selectedText: string }> = [];
  for (const element of blockElements) {
    let intersects = false;
    try {
      intersects = range.intersectsNode(element);
    } catch {
      intersects = false;
    }
    if (!intersects) continue;
    const blockId = element.dataset.blockId?.trim() ?? "";
    if (!blockId) continue;
    const selectedText = extractIntersectionText(range, element);
    if (!selectedText) continue;
    candidates.push({ blockId, selectedText });
  }
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length > 1) return { kind: "cross" };
  return {
    kind: "single",
    blockId: candidates[0]!.blockId,
    selectedText: candidates[0]!.selectedText,
  };
}

/**
 * KI-Wissensseite einer Entitätsseite: lädt die generierte Seite, pollt
 * laufende Erzeugungen, rendert Kurzfassung/Fließtext/Steckbrief/Widersprüche/
 * Quellen mit Inline-Belegen und ermöglicht Mausauswahl-Korrekturen sowie das
 * Ergänzen von Fakten. Der deterministische Compiler-Inhalt bleibt darüber
 * hinaus in der Wiki-Seite erhalten.
 */
export function EntityAiWikiSection({
  pagePath,
  knowledgeStatus,
  knowledgeStatusLoading,
  syncing,
  onSyncKnowledge,
  onRefreshStatus,
  onAiPagePresenceChange,
  refreshSignal,
}: EntityAiWikiSectionProps) {
  const notify = useNotify();
  const theme = useTheme();

  const [data, setData] = useState<KnowledgeWikiPageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [building, setBuilding] = useState(false);
  const [boost, setBoost] = useState(false);
  const [evidence, setEvidence] = useState<EvidenceTarget | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [correctionDialog, setCorrectionDialog] = useState<CorrectionDialogState>(null);
  const [selection, setSelection] = useState<PendingSelection | null>(null);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const buildingRef = useRef(false);
  const dataRef = useRef<KnowledgeWikiPageResponse | null>(null);
  const boostRef = useRef(false);
  const awaitingGeneratedAtRef = useRef<string | null>(null);
  const lastSignalRef = useRef(refreshSignal);
  const lastGenerationStatusRef = useRef<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const selectionBarRef = useRef<HTMLDivElement | null>(null);

  /* ------------------------------- Laden/Poll ------------------------------ */

  const load = useCallback(
    async (kind: "initial" | "poll" | "refresh") => {
      if (kind === "poll" && pollInFlightRef.current) return;
      if (kind === "poll") pollInFlightRef.current = true;
      const requestId = ++requestSeqRef.current;
      if (kind === "initial") {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const next = await getKnowledgeWikiPage(pagePath);
        if (!mountedRef.current || requestId !== requestSeqRef.current) return;
        dataRef.current = next;
        setData(next);
        setLoadError(null);
        setPollError(null);
        if (boostRef.current) {
          const status = next.generation.status;
          const generatedAt = next.page?.generatedAt ?? null;
          // Sobald der Job sichtbar ist, übernimmt das Status-Polling. Ein neues
          // generatedAt oder ein Fehler beendet die Übergangsphase ebenfalls.
          if (
            status === "queued" ||
            status === "running" ||
            status === "failed" ||
            generatedAt !== awaitingGeneratedAtRef.current
          ) {
            boostRef.current = false;
            setBoost(false);
          }
        }
      } catch (err) {
        if (!mountedRef.current || requestId !== requestSeqRef.current) return;
        const message = getKnowledgeApiErrorMessage(
          err,
          "Die KI-Wissensseite konnte nicht geladen werden."
        );
        if (kind === "poll") setPollError(message);
        else if (kind === "refresh" && dataRef.current) setPollError(message);
        else setLoadError(message);
      } finally {
        if (kind === "poll") pollInFlightRef.current = false;
        if (mountedRef.current && requestId === requestSeqRef.current && kind === "initial") {
          setLoading(false);
        }
      }
    },
    [pagePath]
  );

  useEffect(() => {
    mountedRef.current = true;
    void load("initial");
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      pollInFlightRef.current = false;
    };
  }, [load]);

  const hasAiPage = Boolean(data?.page);
  useEffect(() => {
    onAiPagePresenceChange(hasAiPage);
  }, [hasAiPage, onAiPagePresenceChange]);

  const generationStatus = data?.generation.status ?? null;

  useEffect(() => {
    if (!generationStatus || generationStatus === lastGenerationStatusRef.current) return;
    lastGenerationStatusRef.current = generationStatus;
    if (
      generationStatus === "ready" ||
      generationStatus === "stale" ||
      generationStatus === "failed" ||
      generationStatus === "none"
    ) {
      onRefreshStatus();
    }
  }, [generationStatus, onRefreshStatus]);

  const shouldPoll =
    boost || generationStatus === "queued" || generationStatus === "running";

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void load("poll");
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, load]);

  useEffect(() => {
    if (!boost) return;
    const timer = window.setTimeout(() => {
      boostRef.current = false;
      setBoost(false);
    }, BOOST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [boost]);

  // „Alle KI-Seiten aktualisieren“ wurde ausgelöst: aktuelle Seite beobachten.
  useEffect(() => {
    if (refreshSignal === lastSignalRef.current) return;
    lastSignalRef.current = refreshSignal;
    awaitingGeneratedAtRef.current = dataRef.current?.page?.generatedAt ?? null;
    boostRef.current = true;
    setBoost(true);
    void load("refresh");
  }, [refreshSignal, load]);

  const requestBuild = useCallback(async () => {
    if (buildingRef.current) return;
    buildingRef.current = true;
    setBuilding(true);
    setActionError(null);
    awaitingGeneratedAtRef.current = dataRef.current?.page?.generatedAt ?? null;
    try {
      const result = await buildKnowledgeWikiPages({ pagePath });
      if (!mountedRef.current) return;
      const queuedHere = result.queued > 0 || result.pagePaths.includes(pagePath);
      if (queuedHere) {
        boostRef.current = true;
        setBoost(true);
        notify(
          "KI-Wissensseite wird erzeugt bzw. aktualisiert – das kann einen Moment dauern.",
          "info"
        );
      } else {
        notify(
          "Keine neue KI-Wissensseite eingereiht – die Seite ist aktuell oder wird bereits erzeugt.",
          "info"
        );
      }
      onRefreshStatus();
      await load("refresh");
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getKnowledgeApiErrorMessage(
        err,
        "Die KI-Wissensseite konnte nicht angefordert werden."
      );
      setActionError(message);
      notify(message, "error");
    } finally {
      buildingRef.current = false;
      if (mountedRef.current) setBuilding(false);
    }
  }, [load, notify, onRefreshStatus, pagePath]);

  /* ------------------------- Korrekturen & Belege -------------------------- */

  const openCitation = useCallback((citation: KnowledgeCitation) => {
    setEvidence({
      sourceKey: citation.sourceKey,
      sourceTitle: citation.sourceTitle,
      sourceDate: citation.sourceDate,
      sourceKind: citation.sourceKind,
      quote: citation.quote,
      anchor: citation.anchor,
      noteId: citation.noteId ?? null,
    });
  }, []);

  const applyAcceptedCorrection = useCallback(
    (correction: CorrectionAudit, updatedPage: AiWikiPageView) => {
      const previous = dataRef.current;
      if (!previous) return;
      const next: KnowledgeWikiPageResponse = {
        ...previous,
        page: updatedPage,
        generation: {
          ...previous.generation,
          status: updatedPage.stale ? "stale" : "ready",
          error: null,
          provider: updatedPage.provider,
          model: updatedPage.model,
          generatedAt: updatedPage.generatedAt,
        },
        corrections: upsertCorrection(previous.corrections, correction),
      };
      dataRef.current = next;
      setData(next);
      notify("Korrektur übernommen – die KI-Wissensseite wurde aktualisiert.", "success");
      onRefreshStatus();
      void load("refresh");
    },
    [load, notify, onRefreshStatus]
  );

  const applyRejectedCorrection = useCallback(
    (correction: CorrectionAudit) => {
      const previous = dataRef.current;
      if (!previous) return;
      const next: KnowledgeWikiPageResponse = {
        ...previous,
        corrections: upsertCorrection(previous.corrections, correction),
      };
      dataRef.current = next;
      setData(next);
      notify("Korrekturvorschlag abgelehnt.", "info");
      void load("refresh");
    },
    [load, notify]
  );

  const handleDialogAccepted = useCallback(
    (correction: CorrectionAudit, updatedPage: AiWikiPageView) => {
      applyAcceptedCorrection(correction, updatedPage);
      setCorrectionDialog(null);
      setSelection(null);
    },
    [applyAcceptedCorrection]
  );

  const handleDialogRejected = useCallback(
    (correction: CorrectionAudit) => {
      applyRejectedCorrection(correction);
      setCorrectionDialog(null);
      setSelection(null);
    },
    [applyRejectedCorrection]
  );

  /* ------------------------------ Textauswahl ------------------------------ */

  const clearPendingSelection = useCallback(() => {
    setSelection(null);
    if (typeof window !== "undefined") {
      window.getSelection()?.removeAllRanges();
    }
  }, []);

  const openReplaceDialog = useCallback((pending: PendingSelection) => {
    const page = dataRef.current?.page ?? null;
    const block = page ? findPageBlock(page, pending.blockId) : null;
    setSelection(null);
    if (typeof window !== "undefined") window.getSelection()?.removeAllRanges();
    if (!block) {
      setSelectionNotice(
        "Die markierte Aussage ist nicht mehr aktuell. Bitte lade die Seite neu und markiere erneut."
      );
      return;
    }
    setSelectionNotice(null);
    setCorrectionDialog({ kind: "replace", block, selectedText: pending.selectedText });
  }, []);

  const openAddDialog = useCallback(() => {
    setSelection(null);
    setSelectionNotice(null);
    if (typeof window !== "undefined") window.getSelection()?.removeAllRanges();
    setCorrectionDialog({ kind: "add" });
  }, []);

  const handleContentMouseUp = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const root = contentRef.current;
      if (!root) return;
      const domSelection = window.getSelection();
      if (!domSelection || domSelection.isCollapsed || domSelection.rangeCount === 0) {
        setSelection(null);
        return;
      }
      const range = domSelection.getRangeAt(0);
      const resolution = resolveBlockSelection(root, range);
      if (resolution.kind === "none") {
        setSelection(null);
        return;
      }
      if (resolution.kind === "cross") {
        setSelection(null);
        setSelectionNotice(
          "Bitte markiere Text innerhalb eines einzelnen Absatzes – eine Korrektur gilt immer nur für einen Aussage-Block."
        );
        return;
      }
      const rect = range.getBoundingClientRect();
      const estimatedBarWidth = 480;
      const left = Math.max(
        8,
        Math.min(rect.left, Math.max(8, window.innerWidth - estimatedBarWidth - 8))
      );
      const placeAbove = rect.bottom + 86 > window.innerHeight;
      const rawTop = placeAbove ? rect.top - 64 : rect.bottom + 10;
      // Auch bei Auswahl außerhalb des sichtbaren Bereichs (z. B. per Tastatur
      // oder Scroll während der Auswahl) bleibt die Leiste im Viewport.
      const top = Math.max(8, Math.min(rawTop, window.innerHeight - 72));
      setSelectionNotice(null);
      setSelection({
        blockId: resolution.blockId,
        selectedText: resolution.selectedText,
        top,
        left,
      });
    },
    []
  );

  // Klick außerhalb der Aktionsleiste, Escape oder Scrollen schließt sie.
  useEffect(() => {
    if (!selection) return;
    const handlePointerDown = (event: PointerEvent) => {
      const bar = selectionBarRef.current;
      if (bar && event.target instanceof Node && bar.contains(event.target)) return;
      setSelection(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelection(null);
    };
    const handleViewportChange = () => setSelection(null);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange);
    };
  }, [selection]);

  useEffect(() => {
    if (!selectionNotice) return;
    const timer = window.setTimeout(() => setSelectionNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [selectionNotice]);

  const pageGeneratedAt = data?.page?.generatedAt ?? null;
  useEffect(() => {
    setSelection(null);
  }, [pageGeneratedAt]);

  /* --------------------------------- Render -------------------------------- */

  const page = data?.page ?? null;
  const genStatus = data?.generation.status ?? null;
  const isGenerating = genStatus === "queued" || genStatus === "running";
  const stale = Boolean(page?.stale) || genStatus === "stale";
  const pageSources = page ? collectPageSources(page) : [];
  const entityName =
    data?.entity?.name ?? page?.entity.name ?? fallbackEntityLabelFromPath(pagePath);
  const generationMeta =
    data?.generation.provider || data?.generation.model
      ? [knowledgeProviderLabel(data?.generation.provider), data?.generation.model]
          .filter(Boolean)
          .join(" · ")
      : null;

  const needsSync = Boolean(
    knowledgeStatus &&
      knowledgeStatus.sourcesEligible > 0 &&
      (knowledgeStatus.distilled === 0 ||
        knowledgeStatus.stale > 0 ||
        knowledgeStatus.failed > 0)
  );
  const statusIsBusy = Boolean(
    knowledgeStatus &&
      (knowledgeStatus.pending > 0 ||
        knowledgeStatus.running > 0 ||
        knowledgeStatus.jobs.pending > 0 ||
        knowledgeStatus.jobs.running > 0)
  );

  return (
    <Box sx={{ mb: 3 }}>
      {data === null && loading && (
        <Paper variant="outlined" sx={{ p: 2.25, borderRadius: 2, mb: 2 }}>
          <Stack direction="row" spacing={1.25} alignItems="center">
            <CircularProgress size={20} />
            <Typography variant="body2" color="text.secondary">
              KI-Wissensseite wird geladen…
            </Typography>
          </Stack>
        </Paper>
      )}

      {data === null && !loading && loadError && (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          action={
            <Button color="inherit" size="small" onClick={() => void load("initial")}>
              Erneut versuchen
            </Button>
          }
        >
          {loadError}
        </Alert>
      )}

      {data && !data.supported && loadError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {loadError}
        </Alert>
      )}

      {data && data.supported && page && (
        <Box ref={contentRef} onMouseUp={handleContentMouseUp}>
          <Stack
            direction={{ xs: "column", md: "row" }}
            spacing={1.5}
            justifyContent="space-between"
            alignItems={{ xs: "flex-start", md: "flex-start" }}
            useFlexGap
            sx={{ mb: 1.5 }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                <Typography
                  variant="h6"
                  component="h3"
                  sx={{
                    fontWeight: 700,
                    display: "flex",
                    alignItems: "center",
                    gap: 0.75,
                    lineHeight: 1.3,
                  }}
                >
                  <AutoAwesomeIcon sx={{ fontSize: 20, color: "primary.main" }} />
                  KI-Wissensseite
                </Typography>
                {stale && (
                  <Chip
                    size="small"
                    color="warning"
                    variant="outlined"
                    icon={<WarningIcon />}
                    label="veraltet"
                  />
                )}
                {isGenerating && (
                  <Chip
                    size="small"
                    color="info"
                    variant="outlined"
                    label={genStatus === "queued" ? "in Warteschlange" : "wird aktualisiert"}
                  />
                )}
                {page.corrections.accepted > 0 && (
                  <Chip
                    size="small"
                    color="success"
                    variant="outlined"
                    label={`${page.corrections.accepted} Nutzerkorrektur${page.corrections.accepted === 1 ? "" : "en"}`}
                  />
                )}
              </Stack>
              <Typography
                variant="caption"
                color="text.secondary"
                component="div"
                sx={{ mt: 0.75, lineHeight: 1.6 }}
              >
                Erzeugt am {formatDateTime(page.generatedAt)} · {knowledgeProviderLabel(page.provider)}{" "}
                · Modell {page.model || "unbekannt"}
              </Typography>
              <Typography
                variant="caption"
                color="text.secondary"
                component="div"
                sx={{ mt: 0.25, lineHeight: 1.6 }}
              >
                Quellen: {page.coverage.sourcesUsed} von {page.coverage.sources} genutzt ·{" "}
                {page.coverage.units} Wissensbausteine
                {page.coverage.localOnlyExcluded > 0
                  ? ` · ${page.coverage.localOnlyExcluded} lokal-only ausgeschlossen`
                  : ""}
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
              <Button
                size="small"
                variant="outlined"
                startIcon={<RefreshIcon />}
                onClick={() => void requestBuild()}
                loading={building}
                disabled={building || isGenerating}
              >
                KI-Seite aktualisieren
              </Button>
              <Button
                size="small"
                variant="outlined"
                startIcon={<AddFactIcon />}
                onClick={openAddDialog}
                disabled={building}
              >
                Fakt ergänzen
              </Button>
              <Button
                size="small"
                variant="outlined"
                startIcon={<HistoryIcon />}
                onClick={() => setHistoryOpen(true)}
                disabled={building}
              >
                Korrekturhistorie
              </Button>
            </Stack>
          </Stack>

          {isGenerating ? (
            <Box sx={{ mb: 2 }} role="status" aria-live="polite">
              <LinearProgress aria-label="KI-Wissensseite wird aktualisiert" sx={{ borderRadius: 1 }} />
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
                {genStatus === "queued"
                  ? "KI-Wissensseite ist in der Warteschlange – diese Ansicht aktualisiert sich automatisch."
                  : "KI-Wissensseite wird erzeugt bzw. aktualisiert – diese Ansicht aktualisiert sich automatisch."}{" "}
                Die bisherige Fassung bleibt sichtbar.
              </Typography>
            </Box>
          ) : stale ? (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => void requestBuild()}
                  disabled={building}
                >
                  Jetzt aktualisieren
                </Button>
              }
            >
              Diese KI-Wissensseite ist veraltet: Quellen oder Wissensbausteine haben sich seit
              der Erzeugung geändert. Die angezeigte Fassung bleibt sichtbar, bis du sie
              aktualisierst.
            </Alert>
          ) : null}

          {genStatus === "failed" && (
            <Alert
              severity="error"
              sx={{ mb: 2 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => void requestBuild()}
                  disabled={building}
                >
                  Erneut versuchen
                </Button>
              }
            >
              Die letzte Aktualisierung ist fehlgeschlagen
              {data.generation.error ? `: ${data.generation.error}` : "."} Die zuletzt
              erfolgreiche Fassung bleibt sichtbar.
            </Alert>
          )}

          {loadError && (
            <Alert severity="error" sx={{ mb: 2 }} onClose={() => setLoadError(null)}>
              {loadError}
            </Alert>
          )}
          {pollError && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              onClose={() => setPollError(null)}
              action={
                <Button color="inherit" size="small" onClick={() => void load("refresh")}>
                  Erneut versuchen
                </Button>
              }
            >
              Aktualisierung fehlgeschlagen: {pollError}
            </Alert>
          )}
          {actionError && (
            <Alert severity="error" sx={{ mb: 2 }} onClose={() => setActionError(null)}>
              {actionError}
            </Alert>
          )}
          {selectionNotice && (
            <Alert severity="warning" sx={{ mb: 2 }} onClose={() => setSelectionNotice(null)}>
              {selectionNotice}
            </Alert>
          )}

          {page.summary.length > 0 && (
            <Box component="section" aria-labelledby="ai-wiki-summary" sx={{ mb: 2.75 }}>
              <Typography
                id="ai-wiki-summary"
                variant="subtitle1"
                component="h4"
                sx={{ fontWeight: 700, mb: 1 }}
              >
                Kurzfassung
              </Typography>
              <Stack spacing={1.25}>
                {page.summary.map((block, index) => (
                  <AiBlockView
                    key={`summary-${index}-${block.id}`}
                    block={block}
                    onOpenCitation={openCitation}
                  />
                ))}
              </Stack>
            </Box>
          )}

          {page.prose.length > 0 && (
            <Box component="section" aria-labelledby="ai-wiki-prose" sx={{ mb: 2.75 }}>
              <Typography
                id="ai-wiki-prose"
                variant="subtitle1"
                component="h4"
                sx={{ fontWeight: 700, mb: 1 }}
              >
                Ausführlicher Fließtext
              </Typography>
              <Stack spacing={2}>
                {page.prose.map((section, sectionIndex) => (
                  <Box key={`prose-section-${sectionIndex}-${section.heading}`}>
                    {section.heading?.trim() && (
                      <Typography
                        variant="subtitle2"
                        component="h5"
                        sx={{ fontWeight: 700, mb: 0.75, overflowWrap: "anywhere" }}
                      >
                        {section.heading.trim()}
                      </Typography>
                    )}
                    <Stack spacing={1.25}>
                      {section.blocks.map((block, blockIndex) => (
                        <AiBlockView
                          key={`prose-${sectionIndex}-${blockIndex}-${block.id}`}
                          block={block}
                          onOpenCitation={openCitation}
                        />
                      ))}
                    </Stack>
                  </Box>
                ))}
              </Stack>
            </Box>
          )}

          {page.steckbrief.length > 0 && (
            <Box component="section" aria-labelledby="ai-wiki-steckbrief" sx={{ mb: 2.75 }}>
              <Typography
                id="ai-wiki-steckbrief"
                variant="subtitle1"
                component="h4"
                sx={{ fontWeight: 700, mb: 1 }}
              >
                Steckbrief
              </Typography>
              <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}>
                <Stack spacing={1.25}>
                  {page.steckbrief.map((block, index) => (
                    <AiBlockView
                      key={`steckbrief-${index}-${block.id}`}
                      block={block}
                      onOpenCitation={openCitation}
                      bullet
                    />
                  ))}
                </Stack>
              </Paper>
            </Box>
          )}

          {page.conflicts.length > 0 && (
            <Box component="section" aria-labelledby="ai-wiki-conflicts" sx={{ mb: 2.75 }}>
              <Typography
                id="ai-wiki-conflicts"
                variant="subtitle1"
                component="h4"
                sx={{
                  fontWeight: 700,
                  mb: 1,
                  display: "flex",
                  alignItems: "center",
                  gap: 0.75,
                }}
              >
                <WarningIcon sx={{ fontSize: 20, color: "warning.main" }} />
                Widersprüche
              </Typography>
              <Paper
                variant="outlined"
                sx={{
                  p: { xs: 1.5, sm: 2 },
                  borderRadius: 2,
                  borderColor: "warning.main",
                  bgcolor: alpha(
                    theme.palette.warning.main,
                    theme.palette.mode === "dark" ? 0.1 : 0.06
                  ),
                }}
              >
                <Typography
                  variant="caption"
                  color="text.secondary"
                  component="p"
                  sx={{ mb: 1.25, lineHeight: 1.55 }}
                >
                  Die KI hat widersprüchliche Aussagen in deinen Quellen erkannt. Prüfe die Belege
                  und korrigiere bei Bedarf einzelne Aussagen.
                </Typography>
                <Stack spacing={1.25}>
                  {page.conflicts.map((block, index) => (
                    <AiBlockView
                      key={`conflict-${index}-${block.id}`}
                      block={block}
                      onOpenCitation={openCitation}
                    />
                  ))}
                </Stack>
              </Paper>
            </Box>
          )}

          <Box component="section" aria-labelledby="ai-wiki-sources" sx={{ mb: 2 }}>
            <Typography
              id="ai-wiki-sources"
              variant="subtitle1"
              component="h4"
              sx={{ fontWeight: 700, mb: 1 }}
            >
              Berücksichtigte Quellen ({pageSources.length})
            </Typography>
            {pageSources.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                Keine Quellenhinweise auf dieser Seite.
              </Typography>
            ) : (
              <Stack spacing={1}>
                {pageSources.map((source) => (
                  <Paper
                    key={source.sourceKey}
                    variant="outlined"
                    sx={{ p: 1.25, borderRadius: 1.5, minWidth: 0 }}
                  >
                    <Stack
                      direction={{ xs: "column", sm: "row" }}
                      spacing={1}
                      alignItems={{ xs: "flex-start", sm: "center" }}
                      justifyContent="space-between"
                      useFlexGap
                    >
                      <Box sx={{ minWidth: 0 }}>
                        <Typography
                          variant="body2"
                          component="div"
                          sx={{ fontWeight: 600, overflowWrap: "anywhere", lineHeight: 1.4 }}
                        >
                          {source.sourceTitle || "Quelle"}
                        </Typography>
                        <Stack
                          direction="row"
                          spacing={0.75}
                          alignItems="center"
                          flexWrap="wrap"
                          useFlexGap
                          sx={{ mt: 0.35 }}
                        >
                          <Chip
                            size="small"
                            variant="outlined"
                            label={knowledgeSourceKindLabel(source.sourceKind)}
                            sx={{ height: 20, fontSize: "0.68rem" }}
                          />
                          {source.sourceDate && (
                            <Chip
                              size="small"
                              variant="outlined"
                              label={formatDay(source.sourceDate)}
                              sx={{ height: 20, fontSize: "0.68rem" }}
                            />
                          )}
                          <Typography variant="caption" color="text.secondary">
                            {source.citations.length}{" "}
                            {source.citations.length === 1 ? "Beleg" : "Belege"}
                          </Typography>
                        </Stack>
                      </Box>
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => openCitation(source.citations[0]!)}
                        disabled={source.citations.length === 0}
                        sx={{ flexShrink: 0 }}
                      >
                        Beleg ansehen
                      </Button>
                    </Stack>
                  </Paper>
                ))}
              </Stack>
            )}
          </Box>

          <Typography
            variant="caption"
            color="text.secondary"
            component="p"
            sx={{ mt: 2, lineHeight: 1.55, display: "flex", gap: 0.5, alignItems: "flex-start" }}
          >
            <InfoIcon sx={{ fontSize: 14, mt: 0.25, flexShrink: 0 }} />
            <span>
              Text mit der Maus markieren, um eine Aussage als falsch zu melden oder zu korrigieren.
              Jede Aussage trägt Inline-Belege; die KI-Seite ergänzt den deterministischen Inhalt,
              ersetzt ihn aber nicht. Übernommene Nutzerkorrekturen werden bei künftigen
              Aktualisierungen berücksichtigt.
            </span>
          </Typography>
        </Box>
      )}

      {data && data.supported && !page && (
        <Box>
          {pollError && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              onClose={() => setPollError(null)}
              action={
                <Button color="inherit" size="small" onClick={() => void load("refresh")}>
                  Erneut versuchen
                </Button>
              }
            >
              Aktualisierung fehlgeschlagen: {pollError}
            </Alert>
          )}

          {isGenerating ? (
            <Paper
              variant="outlined"
              sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 2, mb: 2.5 }}
              role="status"
              aria-live="polite"
            >
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                flexWrap="wrap"
                useFlexGap
                sx={{ mb: 1 }}
              >
                <AutoAwesomeIcon sx={{ color: "primary.main", fontSize: 20 }} />
                <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 700 }}>
                  KI-Wissensseite wird erzeugt
                </Typography>
                <Chip
                  size="small"
                  color="info"
                  variant="outlined"
                  label={genStatus === "queued" ? "in Warteschlange" : "läuft"}
                />
              </Stack>
              <LinearProgress aria-label="KI-Wissensseite wird erzeugt" sx={{ borderRadius: 1 }} />
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1, lineHeight: 1.65 }}>
                Die KI-Wissensseite für „{entityName}“ wird aus deinen Destillaten erstellt. Diese
                Ansicht aktualisiert sich automatisch, sobald sie fertig ist.
              </Typography>
              {generationMeta && (
                <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.75 }}>
                  {generationMeta}
                </Typography>
              )}
            </Paper>
          ) : (
            <>
              {genStatus === "failed" && (
                <Alert
                  severity="error"
                  sx={{ mb: 2 }}
                  action={
                    <Button
                      color="inherit"
                      size="small"
                      onClick={() => void requestBuild()}
                      disabled={building}
                    >
                      Erneut versuchen
                    </Button>
                  }
                >
                  Die KI-Wissensseite konnte nicht erzeugt werden
                  {data.generation.error ? `: ${data.generation.error}` : "."}
                </Alert>
              )}

              <Paper
                variant="outlined"
                sx={{
                  p: { xs: 2, sm: 2.5 },
                  borderRadius: 2,
                  mb: 2.5,
                  borderStyle: "dashed",
                  bgcolor: "action.hover",
                }}
              >
                <Stack
                  direction={{ xs: "column", sm: "row" }}
                  spacing={2}
                  alignItems={{ xs: "flex-start", sm: "center" }}
                  justifyContent="space-between"
                >
                  <Box sx={{ minWidth: 0 }}>
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      flexWrap="wrap"
                      useFlexGap
                    >
                      <AutoAwesomeIcon sx={{ color: "primary.main", fontSize: 20 }} />
                      <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 700 }}>
                        KI-Wissensseite
                      </Typography>
                      <Chip size="small" variant="outlined" label="noch nicht erzeugt" />
                    </Stack>
                    <Typography
                      variant="body2"
                      color="text.secondary"
                      sx={{ mt: 0.75, lineHeight: 1.65 }}
                    >
                      Für „{entityName}“ gibt es noch keine KI-Wissensseite. Sie fasst Kurzfassung,
                      Fließtext, Steckbrief und Widersprüche aus deinen Destillaten zusammen – jeder
                      Punkt mit Beleg. Die deterministische Wiki-Seite unten bleibt unverändert
                      erhalten.
                    </Typography>
                    {knowledgeStatusLoading && !knowledgeStatus && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        component="div"
                        sx={{ mt: 0.75 }}
                      >
                        Status der Wissensbasis wird geladen…
                      </Typography>
                    )}
                    {knowledgeStatus && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        component="div"
                        sx={{ mt: 0.75, lineHeight: 1.55 }}
                      >
                        {knowledgeStatus.distilled === 0
                          ? "Es liegen noch keine Destillate vor. Aktualisiere zuerst die Wissensbasis, damit die KI die Quellen auswerten kann."
                          : statusIsBusy
                            ? `Die Wissensbasis wird gerade ausgewertet (${knowledgeStatus.distilled} Destillate fertig, ${knowledgeStatus.pending} ausstehend, ${knowledgeStatus.running} laufend).`
                            : `${knowledgeStatus.distilled} Destillate aus ${knowledgeStatus.sourcesEligible} auswertbaren Quellen stehen bereit.`}
                      </Typography>
                    )}
                    {needsSync && (
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={syncing ? <CircularProgress size={14} /> : <SyncIcon />}
                        onClick={onSyncKnowledge}
                        loading={syncing}
                        disabled={syncing || building}
                        sx={{ mt: 1.25 }}
                      >
                        Wissensbasis aktualisieren
                      </Button>
                    )}
                  </Box>
                  <Button
                    variant="contained"
                    startIcon={building ? <CircularProgress size={16} color="inherit" /> : <AutoAwesomeIcon />}
                    onClick={() => void requestBuild()}
                    loading={building}
                    disabled={building}
                    sx={{ flexShrink: 0 }}
                  >
                    KI-Seite erzeugen
                  </Button>
                </Stack>
                {actionError && (
                  <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setActionError(null)}>
                    {actionError}
                  </Alert>
                )}
              </Paper>
            </>
          )}
        </Box>
      )}

      {selection &&
        typeof document !== "undefined" &&
        createPortal(
          <Paper
            ref={selectionBarRef}
            elevation={8}
            role="toolbar"
            aria-label="Markierten Text bearbeiten"
            onMouseDown={(event) => event.preventDefault()}
            onMouseUp={(event) => event.stopPropagation()}
            sx={{
              position: "fixed",
              top: selection.top,
              left: selection.left,
              zIndex: (muiTheme) => muiTheme.zIndex.modal - 1,
              px: 1.25,
              py: 1,
              borderRadius: 2,
              border: 1,
              borderColor: "divider",
              maxWidth: "calc(100vw - 16px)",
              display: "flex",
              alignItems: "center",
              gap: 1,
              flexWrap: "wrap",
            }}
          >
            <Typography
              variant="body2"
              component="span"
              title={selection.selectedText}
              sx={{
                fontWeight: 600,
                maxWidth: 240,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              „{truncateText(selection.selectedText, 90)}“ markieren
            </Typography>
            <Button
              size="small"
              variant="contained"
              color="warning"
              onClick={() => openReplaceDialog(selection)}
            >
              Als falsch melden
            </Button>
            <Button size="small" variant="text" onClick={clearPendingSelection}>
              Auswahl aufheben
            </Button>
          </Paper>,
          document.body
        )}

      {evidence && (
        <SourceEvidenceDialog target={evidence} onClose={() => setEvidence(null)} />
      )}

      {correctionDialog && page && (
        <CorrectionDialog
          key={
            correctionDialog.kind === "replace"
              ? `replace-${correctionDialog.block.id}`
              : "add"
          }
          pagePath={pagePath}
          mode={correctionDialog.kind}
          block={correctionDialog.kind === "replace" ? correctionDialog.block : null}
          selectedText={
            correctionDialog.kind === "replace" ? correctionDialog.selectedText : null
          }
          onClose={() => {
            setCorrectionDialog(null);
            setSelection(null);
          }}
          onAccepted={handleDialogAccepted}
          onRejected={handleDialogRejected}
        />
      )}

      {historyOpen && page && (
        <CorrectionHistoryDialog
          pagePath={pagePath}
          onClose={() => setHistoryOpen(false)}
          onAccepted={applyAcceptedCorrection}
          onRejected={applyRejectedCorrection}
        />
      )}
    </Box>
  );
}
