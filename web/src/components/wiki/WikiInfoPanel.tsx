import { useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Box,
  Button,
  Chip,
  Collapse,
  Paper,
  Skeleton,
  Stack,
  Typography,
} from "@mui/material";
import {
  ArticleOutlined as OverviewIcon,
  AutoAwesome as AutoAwesomeIcon,
  CallMerge as MergeIcon,
  ExpandLess as CollapseIcon,
  ExpandMore as ExpandIcon,
  InfoOutlined as InfoIcon,
} from "@mui/icons-material";
import type { KnowledgeStatus } from "../../api/knowledgeApi";
import type { WikiPageDetail, WikiPageSummary, WikiStatus } from "../../api/wikiApi";
import { formatDateTime } from "../../utils/format";
import { KnowledgeStatusBar } from "./KnowledgeStatusBar";
import {
  aiWikiGenerationLabel,
  entityMergeTargetForPath,
  entityMergeUrl,
  fallbackEntityLabelFromPath,
  formatMonthLabel,
  isKnowledgeEntityPagePath,
  knowledgeProviderLabel,
  readWikiPageFacts,
  type AiWikiPageMeta,
} from "./knowledgeShared";

/* -------------------------------------------------------------------------- */
/* Bausteine                                                                   */
/* -------------------------------------------------------------------------- */

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Box
      sx={{
        display: "grid",
        gridTemplateColumns: { xs: "1fr", sm: "88px minmax(0, 1fr)" },
        columnGap: 1,
        rowGap: 0.15,
        alignItems: "baseline",
      }}
    >
      <Typography
        variant="caption"
        color="text.secondary"
        component="div"
        sx={{ fontWeight: 600, lineHeight: 1.5 }}
      >
        {label}
      </Typography>
      <Typography
        variant="body2"
        component="div"
        sx={{ minWidth: 0, lineHeight: 1.55, overflowWrap: "anywhere", color: "text.primary" }}
      >
        {children}
      </Typography>
    </Box>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return (
    <Box
      component="code"
      sx={{
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: "0.76rem",
        lineHeight: 1.55,
        overflowWrap: "anywhere",
        wordBreak: "break-word",
      }}
    >
      {children}
    </Box>
  );
}

function InfoDisclosure({
  title,
  children,
  defaultOpen = false,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  return (
    <Box>
      <Button
        size="small"
        variant="text"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={contentId}
        endIcon={open ? <CollapseIcon fontSize="small" /> : <ExpandIcon fontSize="small" />}
        sx={{
          px: 0.5,
          py: 0.25,
          minWidth: 0,
          textTransform: "none",
          color: "text.secondary",
          fontSize: "0.76rem",
          fontWeight: 600,
          lineHeight: 1.4,
          "& .MuiButton-endIcon": { ml: 0.25, mr: 0 },
          "&:hover": { bgcolor: "action.hover" },
        }}
      >
        {title}
      </Button>
      <Collapse in={open} timeout="auto" unmountOnExit>
        <Box id={contentId} sx={{ pt: 0.75 }}>
          {children}
        </Box>
      </Collapse>
    </Box>
  );
}

function smallChipSx() {
  return { height: 20, fontSize: "0.68rem" } as const;
}

/* -------------------------------------------------------------------------- */
/* „Über diese Seite“                                                          */
/* -------------------------------------------------------------------------- */

interface WikiPageInfoCardProps {
  pagePath: string;
  detail: WikiPageDetail | null;
  summary: WikiPageSummary | null;
  kindLabel: string | null;
  aiMeta: AiWikiPageMeta | null;
  /** Detail wird gerade geladen – dann Platzhalter statt leerer Detailzeilen. */
  loading?: boolean;
  /** Schließt ein umgebendes Info-Popover bei Navigation. */
  onNavigate?: () => void;
}

function WikiPageInfoCard({
  pagePath,
  detail,
  summary,
  kindLabel,
  aiMeta,
  loading = false,
  onNavigate,
}: WikiPageInfoCardProps) {
  const titleId = useId();
  const facts = useMemo(() => readWikiPageFacts(detail?.frontmatter), [detail?.frontmatter]);
  const isEntity = isKnowledgeEntityPagePath(pagePath);
  const mergeTarget = entityMergeTargetForPath(pagePath);
  const title =
    detail?.title?.trim() || summary?.title?.trim() || fallbackEntityLabelFromPath(pagePath);
  const originText =
    facts.originLabel ??
    (facts.generatedBy || !isEntity
      ? kindLabel === "Muster"
        ? "Regelbasiert (deterministisch)"
        : "Deterministisch kompiliert"
      : null);

  const sourceLabel = facts.sourceCount != null ? `${facts.sourceCount}` : null;

  return (
    <Paper
      variant="outlined"
      component="section"
      aria-labelledby={titleId}
      sx={{ p: { xs: 1.75, sm: 2 }, borderRadius: 2, minWidth: 0 }}
    >
      <Typography
        id={titleId}
        variant="subtitle2"
        component="h3"
        sx={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 0.75, mb: 1 }}
      >
        <InfoIcon sx={{ fontSize: 18, color: "primary.main" }} />
        Über diese Seite
      </Typography>

      <Stack spacing={0.9}>
        <InfoRow label="Seite">
          <Box component="span" sx={{ fontWeight: 600 }}>
            {title}
          </Box>
          {kindLabel ? ` · ${kindLabel}` : ""}
        </InfoRow>

        {!detail && loading ? (
          <Stack spacing={0.75} sx={{ pt: 0.25 }}>
            <Skeleton variant="text" width="82%" />
            <Skeleton variant="text" width="64%" />
            <Skeleton variant="text" width="72%" />
          </Stack>
        ) : !detail ? null : (
          <>
            {originText && (
              <InfoRow label="Herkunft">
                <Stack
                  direction="row"
                  spacing={0.5}
                  alignItems="center"
                  flexWrap="wrap"
                  useFlexGap
                >
                  <span>{originText}</span>
                  {facts.aiRecognized && !originText.includes("KI-erkannt") && (
                    <Chip
                      size="small"
                      color="info"
                      variant="outlined"
                      icon={<AutoAwesomeIcon />}
                      label="KI-erkannt"
                      sx={smallChipSx()}
                    />
                  )}
                </Stack>
              </InfoRow>
            )}

            {isEntity && aiMeta && (
              <>
                <InfoRow label="KI-Seite">
                  <Stack
                    direction="row"
                    spacing={0.5}
                    alignItems="center"
                    flexWrap="wrap"
                    useFlexGap
                  >
                    <span>{aiWikiGenerationLabel(aiMeta)}</span>
                    {aiMeta.stale && (
                      <Chip
                        size="small"
                        color="warning"
                        variant="outlined"
                        label="veraltet"
                        sx={smallChipSx()}
                      />
                    )}
                  </Stack>
                </InfoRow>
                {aiMeta.generatedAt && (
                  <InfoRow label="Erzeugt am">{formatDateTime(aiMeta.generatedAt)}</InfoRow>
                )}
                {aiMeta.provider && (
                  <InfoRow label="Anbieter">{knowledgeProviderLabel(aiMeta.provider)}</InfoRow>
                )}
                {aiMeta.model && <InfoRow label="Modell">{aiMeta.model}</InfoRow>}
                {aiMeta.coverage && (
                  <InfoRow label="Abdeckung">
                    {aiMeta.coverage.sourcesUsed} von {aiMeta.coverage.sources} Quellen ·{" "}
                    {aiMeta.coverage.units}{" "}
                    {aiMeta.coverage.units === 1 ? "Wissensbaustein" : "Wissensbausteine"}
                  </InfoRow>
                )}
                {aiMeta.correctionsAccepted > 0 && (
                  <InfoRow label="Korrekturen">
                    {aiMeta.correctionsAccepted} übernommene Nutzerkorrektur
                    {aiMeta.correctionsAccepted === 1 ? "" : "en"}
                  </InfoRow>
                )}
              </>
            )}
            {sourceLabel && (
              <InfoRow label="Quellen">
                {sourceLabel} {facts.sourceCount === 1 ? "Quelle" : "Quellen"}
                {facts.explicitSourceCount != null || facts.aiSourceCount != null
                  ? ` · ${facts.explicitSourceCount ?? 0} explizit, ${facts.aiSourceCount ?? 0} KI`
                  : ""}
              </InfoRow>
            )}
            {facts.aiMentionCount != null && facts.aiMentionCount > 0 && (
              <InfoRow label="KI-Erwähnungen">{facts.aiMentionCount}</InfoRow>
            )}
            {facts.periodLabel && <InfoRow label="Zeitraum">{facts.periodLabel}</InfoRow>}
            {facts.aliases.length > 0 && (
              <InfoRow label="Aliase">{facts.aliases.join(" · ")}</InfoRow>
            )}

            {facts.months.length > 0 && (
              <InfoDisclosure title={`Monate (${facts.months.length})`}>
                <Box
                  sx={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 0.5,
                    maxHeight: 168,
                    overflowY: "auto",
                  }}
                >
                  {facts.months.map((month) => (
                    <Chip
                      key={month}
                      size="small"
                      variant="outlined"
                      label={formatMonthLabel(month)}
                      sx={smallChipSx()}
                    />
                  ))}
                </Box>
              </InfoDisclosure>
            )}

            {facts.sources.length > 0 && (
              <InfoDisclosure title={`Quellpfade (${facts.sources.length})`}>
                <Box sx={{ maxHeight: 196, overflowY: "auto", pr: 0.5 }}>
                  <Stack spacing={0.35}>
                    {facts.sources.map((source) => (
                      <Mono key={source}>{source}</Mono>
                    ))}
                  </Stack>
                </Box>
              </InfoDisclosure>
            )}

            <InfoDisclosure title="Technische Details">
              <Stack spacing={0.75}>
                <InfoRow label="Pfad">
                  <Mono>{pagePath}</Mono>
                </InfoRow>
                {facts.generatedBy && (
                  <InfoRow label="Erzeugt von">
                    <Mono>{facts.generatedBy}</Mono>
                  </InfoRow>
                )}
                {facts.fingerprint && (
                  <InfoRow label="Fingerprint">
                    <Mono>{facts.fingerprint}</Mono>
                  </InfoRow>
                )}
              </Stack>
            </InfoDisclosure>

            {isEntity && (
              <InfoDisclosure title="Hinweise zur KI-Seite">
                <Typography
                  variant="caption"
                  color="text.secondary"
                  component="p"
                  sx={{ m: 0, lineHeight: 1.65 }}
                >
                  Der deterministische Inhalt (Quellen &amp; Erwähnungen) bleibt auch mit
                  KI-Wissensseite erhalten. Text auf der KI-Wissensseite markieren, um eine Aussage
                  als falsch zu melden oder zu korrigieren – jede Aussage trägt Inline-Belege.
                  Übernommene Nutzerkorrekturen werden bei künftigen Aktualisierungen
                  berücksichtigt.
                </Typography>
              </InfoDisclosure>
            )}
          </>
        )}

        {mergeTarget && (
          <Box sx={{ pt: 0.5 }}>
            <Button
              component={Link}
              to={entityMergeUrl(mergeTarget)}
              size="small"
              variant="outlined"
              startIcon={<MergeIcon />}
              onClick={onNavigate}
              title="Öffnet die Entitäten-Ansicht und dort den Zusammenführen-Dialog"
            >
              Zusammenführen
            </Button>
          </Box>
        )}
      </Stack>
    </Paper>
  );
}

/* -------------------------------------------------------------------------- */
/* Wiki-Überblick                                                              */
/* -------------------------------------------------------------------------- */

function WikiOverviewCard({
  status,
  loading,
}: {
  status: WikiStatus | null;
  loading: boolean;
}) {
  const titleId = useId();
  return (
    <Paper
      variant="outlined"
      component="section"
      aria-labelledby={titleId}
      sx={{ p: { xs: 1.75, sm: 2 }, borderRadius: 2, minWidth: 0 }}
    >
      <Typography
        id={titleId}
        variant="subtitle2"
        component="h3"
        sx={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 0.75, mb: 1 }}
      >
        <OverviewIcon sx={{ fontSize: 18, color: "primary.main" }} />
        Wiki-Überblick
      </Typography>

      {status ? (
        <Stack spacing={0.9}>
          <InfoRow label="Quellen">
            {status.counts.sources}
            {status.sourceCount !== status.counts.sources
              ? ` · aktuell ${status.sourceCount}`
              : ""}
          </InfoRow>
          <InfoRow label="Seiten">{status.counts.pages}</InfoRow>
          <InfoRow label="Kompiliert">
            {status.compiledAt ? formatDateTime(status.compiledAt) : "noch nie"}
            {status.stale ? " · veraltet" : ""}
          </InfoRow>
          {status.pendingCards.total > 0 && (
            <InfoRow label="Prüfkarten">{status.pendingCards.total} offen</InfoRow>
          )}
        </Stack>
      ) : loading ? (
        <Stack spacing={0.75}>
          <Skeleton variant="text" width="72%" />
          <Skeleton variant="text" width="54%" />
          <Skeleton variant="text" width="64%" />
        </Stack>
      ) : (
        <Typography variant="body2" color="text.secondary">
          Noch kein Wiki-Status verfügbar.
        </Typography>
      )}
    </Paper>
  );
}

/* -------------------------------------------------------------------------- */
/* Kombinierte Info-Seitenleiste / Popover-Inhalt                              */
/* -------------------------------------------------------------------------- */

export interface WikiInfoPanelProps {
  pagePath: string | null;
  detail: WikiPageDetail | null;
  summary: WikiPageSummary | null;
  kindLabel: string | null;
  aiMeta: AiWikiPageMeta | null;
  pageLoading?: boolean;
  status: WikiStatus | null;
  statusLoading: boolean;
  knowledgeStatus: KnowledgeStatus | null;
  knowledgeLoading: boolean;
  knowledgeError: string | null;
  knowledgeActionError: string | null;
  syncingKnowledge: boolean;
  buildingAllPages: boolean;
  knowledgeBusy: boolean;
  onRefreshKnowledge: () => void;
  onSyncKnowledge: () => void;
  onBuildAllPages: () => void;
  onDismissKnowledgeActionError: () => void;
  /** Schließt ein umgebendes Info-Popover (z. B. beim „Zusammenführen“-Link). */
  onNavigate?: () => void;
}

/**
 * Info-Bereich der Wiki-Seiten: „Über diese Seite“ (Herkunft, KI-Status,
 * Quellen, Zeitraum, Aliase, Quellpfade, Technik), die Wissensbasis mit
 * Status/Details/Aktionen und der Wiki-Überblick. Wird auf Desktop in der
 * Seitenleiste bzw. unter der Seitenliste und auf Mobil im `(i)`-Popover
 * gerendert – dieselben Informationen an jedem Gerät.
 */
export function WikiInfoPanel({
  pagePath,
  detail,
  summary,
  kindLabel,
  aiMeta,
  pageLoading = false,
  status,
  statusLoading,
  knowledgeStatus,
  knowledgeLoading,
  knowledgeError,
  knowledgeActionError,
  syncingKnowledge,
  buildingAllPages,
  knowledgeBusy,
  onRefreshKnowledge,
  onSyncKnowledge,
  onBuildAllPages,
  onDismissKnowledgeActionError,
  onNavigate,
}: WikiInfoPanelProps) {
  return (
    <Stack spacing={2} component="aside" aria-label="Informationen zum Wiki" sx={{ minWidth: 0 }}>
      {pagePath && (
        <WikiPageInfoCard
          pagePath={pagePath}
          detail={detail}
          summary={summary}
          kindLabel={kindLabel}
          aiMeta={aiMeta}
          loading={pageLoading}
          onNavigate={onNavigate}
        />
      )}
      <KnowledgeStatusBar
        variant="detailed"
        status={knowledgeStatus}
        loading={knowledgeLoading}
        error={knowledgeError}
        actionError={knowledgeActionError}
        syncing={syncingKnowledge}
        buildingAll={buildingAllPages}
        busy={knowledgeBusy}
        onRefresh={onRefreshKnowledge}
        onSync={onSyncKnowledge}
        onBuildAll={onBuildAllPages}
        onDismissActionError={onDismissKnowledgeActionError}
      />
      <WikiOverviewCard status={status} loading={statusLoading} />
    </Stack>
  );
}

/* -------------------------------------------------------------------------- */
/* „Über das Wiki“ (Header-(i))                                                */
/* -------------------------------------------------------------------------- */

/**
 * Allgemeine Erklärung zu deterministischem Compiler, KI-Wissensseiten und
 * Konflikt-/Prüfkarten-Verhalten. Ersetzt den früheren langen Intro-Absatz und
 * die Info-Zeile über den Tabs; erreichbar über das `(i)` neben dem Titel.
 */
export function AboutWikiContent() {
  return (
    <Stack spacing={1.25}>
      <Typography variant="subtitle2" component="h3" fontWeight={700}>
        Über das Wiki
      </Typography>
      <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
        Das Wiki ist eine deterministische Wissensbibliothek, die aus deinen eigenen Vault-Quellen
        – Notizen, Tagebuch, Meditation, Transkripten und Dokumenten – kompiliert wird. Der
        Compiler selbst nutzt keine KI; deine Rohquellen bleiben unverändert, und Konflikte werden
        nicht still überschrieben, sondern als Prüfkarten sichtbar.
      </Typography>
      <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
        Für Entitätsseiten kannst du zusätzlich eine KI-Wissensseite aus Destillaten erzeugen – der
        deterministische Inhalt bleibt als Quellen- und Erwähnungsansicht erhalten.
      </Typography>
      <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
        Manuelle Änderungen an Wiki-Seiten werden beim Kompilieren bewahrt und als Konflikt in den
        Prüfkarten gemeldet, statt überschrieben zu werden. Zum Auflösen eine Seite wiederherstellen
        bzw. löschen oder die Rohquelle bearbeiten und erneut kompilieren.
      </Typography>
      <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
        Die Wissensbasis (Destillate) ist die belegte Grundlage für KI-Wissensseiten und den
        Wissensgraphen. „Wissensbasis aktualisieren“ und „Alle KI-Seiten aktualisieren“ betreffen
        nur diese KI-Ebene; der deterministische Wiki-Compiler bleibt davon unabhängig.
      </Typography>
    </Stack>
  );
}
