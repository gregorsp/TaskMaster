import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  List,
  ListItemButton,
  ListItemText,
  LinearProgress,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  ENTITY_TYPE_SAME_AS,
  type EffectiveEntityView,
  type EntityQuestionAnswer,
  type EntityQuestionDto,
  type EntityType,
} from "../../api/entitiesApi";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import { formatDateTime, formatDay } from "../../utils/format";
import { EntityEvidenceQuote } from "./EntityEvidence";
import {
  QUESTION_KIND_LABELS,
  formatConfidence,
  formatSourceKind,
  normalizeEntityLabel,
  sortEntitiesByConfidence,
} from "./entitiesShared";

interface QuestionSourcesProps {
  question: EntityQuestionDto;
}

/** Quellen der Frage mit Raw-Pfad, Oberfläche, Konfidenz und Modell/Anbieter. */
function QuestionSources({ question }: QuestionSourcesProps) {
  const [showAll, setShowAll] = useState(false);
  const occurrences = question.occurrences ?? [];
  if (occurrences.length === 0) return null;
  const visible = showAll ? occurrences : occurrences.slice(0, 2);

  return (
    <Box sx={{ mt: 1.5 }}>
      <Typography variant="caption" color="text.secondary" fontWeight={600} display="block">
        Quellen ({occurrences.length})
      </Typography>
      <Stack spacing={0.75} sx={{ mt: 0.5 }}>
        {visible.map((occurrence, index) => (
          <Box
            key={`${occurrence.rawPath}-${index}`}
            sx={{ p: 1, borderRadius: 1.5, bgcolor: "action.hover" }}
          >
            <Stack
              direction="row"
              spacing={0.75}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
            >
              <Typography
                variant="body2"
                component="span"
                fontWeight={600}
                sx={{ overflowWrap: "anywhere" }}
              >
                {occurrence.sourceTitle || "Quelle ohne Titel"}
              </Typography>
              {occurrence.sourceDate && (
                <Typography variant="caption" color="text.secondary" component="span">
                  {formatDay(occurrence.sourceDate)}
                </Typography>
              )}
              {occurrence.sourceKind && (
                <Chip
                  size="small"
                  variant="outlined"
                  label={formatSourceKind(occurrence.sourceKind)}
                />
              )}
            </Stack>
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              sx={{
                mt: 0.25,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                overflowWrap: "anywhere",
              }}
            >
              {occurrence.rawPath}
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              sx={{ mt: 0.35, overflowWrap: "anywhere" }}
            >
              Oberfläche „{occurrence.surface}“ · {formatConfidence(occurrence.confidence)} ·{" "}
              {AI_PROVIDER_LABELS[occurrence.provider] ?? occurrence.provider} ·{" "}
              {occurrence.model}
            </Typography>
            <EntityEvidenceQuote
              quote={occurrence.quote}
              quoteStale={occurrence.quoteStale}
              surface={occurrence.surface}
              rawPath={occurrence.rawPath}
            />
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              sx={{ mt: 0.15 }}
            >
              Analysiert: {formatDateTime(occurrence.analyzedAt)}
            </Typography>
          </Box>
        ))}
      </Stack>
      {occurrences.length > 2 && (
        <Button
          size="small"
          onClick={() => setShowAll((value) => !value)}
          sx={{ mt: 0.75 }}
        >
          {showAll ? "Weniger Quellen anzeigen" : `Alle ${occurrences.length} Quellen anzeigen`}
        </Button>
      )}
    </Box>
  );
}

interface QuestionCardProps {
  question: EntityQuestionDto;
  entities: EffectiveEntityView[];
  explicitLabels: Set<string>;
  actionsDisabled: boolean;
  /** Läuft gerade eine Aktion für diese Karte? Schlüssel z. B. "merge", "type:person". */
  busyAction: string | null;
  onAnswer: (question: EntityQuestionDto, answer: EntityQuestionAnswer) => void;
  /** Freitext-Hinweis „Was ist das?“ an die KI senden. */
  onSaveNote: (question: EntityQuestionDto, note: string) => void;
}

/**
 * Eine offene Rückfrage bzw. ein vager Kandidat. Prozentwerte sind bewusst als
 * Selbsteinschätzung des Modells gekennzeichnet – nicht als kalibrierte Wahrscheinlichkeit.
 */
export function QuestionCard({
  question,
  entities,
  explicitLabels,
  actionsDisabled,
  busyAction,
  onAnswer,
  onSaveNote,
}: QuestionCardProps) {
  const [showTypeChoices, setShowTypeChoices] = useState(false);
  const [noteDraft, setNoteDraft] = useState(question.userNote ?? "");
  const [targetPickerOpen, setTargetPickerOpen] = useState(false);

  useEffect(() => {
    setNoteDraft(question.userNote ?? "");
  }, [question.id, question.userNote]);

  useEffect(() => {
    setTargetPickerOpen(false);
  }, [question.id]);

  const target = question.targetEntityId
    ? entities.find((entity) => entity.id === question.targetEntityId)
    : undefined;
  const targetName = question.targetName ?? target?.name ?? "unbekannte Entität";
  const alternativeTargets = useMemo(
    () =>
      sortEntitiesByConfidence(
        entities.filter(
          (entity) =>
            entity.type === question.type &&
            entity.id !== question.targetEntityId &&
            (!target || entity.id !== target.id)
        )
      ),
    [entities, question.type, question.targetEntityId, target]
  );

  const explicitInvolved =
    question.kind === "merge" &&
    (Boolean(target?.explicit) ||
      explicitLabels.has(normalizeEntityLabel(question.surface)) ||
      Boolean(
        target?.explicitLabels?.some(
          (label) => normalizeEntityLabel(label) === normalizeEntityLabel(question.surface)
        )
      ));

  let title: string;
  if (question.kind === "merge") {
    title = `Ist „${question.surface}“ ${ENTITY_TYPE_SAME_AS[question.type]} wie „${targetName}“? (${formatConfidence(question.confidence)})`;
  } else if (question.kind === "type") {
    title = `Welcher Typ ist „${question.surface}“? (${formatConfidence(question.confidence)})`;
  } else {
    title = `Neuer Kandidat: „${question.surface}“ – ${ENTITY_TYPE_LABELS[question.type]}? ${formatConfidence(question.confidence)}`;
  }

  const kindColor: "info" | "warning" | "default" =
    question.kind === "merge" ? "info" : question.kind === "type" ? "warning" : "default";

  // Typverteilung: absteigend sortiert; fehlende Werte werden nicht erfunden.
  const distribution: Array<{ type: EntityType; score: number }> = [];
  for (const type of ENTITY_TYPES) {
    const value = question.typeScores[type];
    if (typeof value === "number" && Number.isFinite(value)) {
      distribution.push({ type, score: value });
    }
  }
  if (distribution.length === 0 && Number.isFinite(question.typeConfidence)) {
    distribution.push({ type: question.type, score: question.typeConfidence });
  }
  distribution.sort(
    (a, b) =>
      b.score - a.score || ENTITY_TYPES.indexOf(a.type) - ENTITY_TYPES.indexOf(b.type)
  );
  const topType: EntityType = distribution[0]?.type ?? question.type;
  const savedNote = (question.userNote ?? "").trim();
  const trimmedNoteDraft = noteDraft.trim();
  const noteDirty = trimmedNoteDraft !== savedNote;
  const noteBusy = busyAction === "note";
  const noteActionLabel = !noteDirty
    ? savedNote
      ? "Hinweis gespeichert"
      : "Speichern & KI fragen"
    : trimmedNoteDraft
      ? "Speichern & KI fragen"
      : "Hinweis entfernen";

  const answer = (value: EntityQuestionAnswer) => {
    if (actionsDisabled) return;
    onAnswer(question, value);
  };

  const saveNote = () => {
    if (actionsDisabled || !noteDirty) return;
    onSaveNote(question, noteDraft);
  };

  return (
    <Paper
      component="article"
      variant="outlined"
      aria-label={`${QUESTION_KIND_LABELS[question.kind]}: ${question.surface}`}
      sx={{
        p: { xs: 1.75, sm: 2 },
        borderRadius: 2,
        borderColor: explicitInvolved ? "warning.main" : "divider",
      }}
    >
      <Stack
        direction="row"
        spacing={0.75}
        alignItems="center"
        flexWrap="wrap"
        useFlexGap
      >
        <Chip
          size="small"
          variant="outlined"
          color={kindColor}
          label={QUESTION_KIND_LABELS[question.kind]}
        />
        {explicitInvolved && (
          <Chip
            size="small"
            color="warning"
            variant="outlined"
            label="Expliziter Marker beteiligt"
          />
        )}
        <Typography variant="caption" color="text.secondary">
          Selbsteinschätzung des Modells, nicht kalibriert
        </Typography>
      </Stack>

      <Typography
        variant="subtitle1"
        component="h3"
        fontWeight={600}
        sx={{ mt: 0.75, overflowWrap: "anywhere", lineHeight: 1.45 }}
      >
        {title}
      </Typography>

      {explicitInvolved && (
        <Alert severity="info" variant="outlined" sx={{ mt: 1.25 }}>
          Explizite Marker werden nie automatisch zusammengeführt. Bitte entscheide unten bewusst.
        </Alert>
      )}

      {question.kind === "type" && distribution.length > 0 && (
        <Box sx={{ mt: 1.5 }} aria-label="Typverteilung">
          <Typography variant="caption" color="text.secondary" fontWeight={600} display="block">
            Typverteilung (Selbsteinschätzung des Modells)
          </Typography>
          <Stack spacing={0.85} sx={{ mt: 0.75 }}>
            {distribution.map((entry) => (
              <Box key={entry.type}>
                <Stack
                  direction="row"
                  spacing={1}
                  justifyContent="space-between"
                  alignItems="baseline"
                >
                  <Typography variant="body2">{ENTITY_TYPE_LABELS[entry.type]}</Typography>
                  <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{ fontVariantNumeric: "tabular-nums" }}
                  >
                    {formatConfidence(entry.score)}
                  </Typography>
                </Stack>
                <LinearProgress
                  variant="determinate"
                  value={Math.max(0, Math.min(100, entry.score))}
                  aria-label={`${ENTITY_TYPE_LABELS[entry.type]}: ${formatConfidence(entry.score)}`}
                  sx={{ mt: 0.35, height: 6, borderRadius: 3 }}
                />
              </Box>
            ))}
          </Stack>
        </Box>
      )}

      <QuestionSources question={question} />

      <Box
        sx={{
          mt: 1.75,
          p: 1.5,
          borderRadius: 1.5,
          bgcolor: "action.hover",
        }}
      >
        <Typography variant="subtitle2" component="h4" fontWeight={600}>
          Was ist das? – Hinweis für die KI
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          sx={{ mt: 0.25, mb: 0.75 }}
        >
          Beschreibe in eigenen Worten, was „{question.surface}“ ist – z. B. „Conny ist meine
          Nachbarin, nicht Cornelia“ oder „Apple ist ein Technikkonzern“. Beim Speichern wird der
          Hinweis an die KI gegeben und die betroffenen Quellen werden erneut geprüft; er bleibt
          auch für künftige Analysen gespeichert.
        </Typography>
        <TextField
          multiline
          minRows={2}
          maxRows={5}
          fullWidth
          size="small"
          value={noteDraft}
          onChange={(event) => setNoteDraft(event.target.value)}
          placeholder="Was ist das? – z. B. „Conny ist meine Nachbarin.“"
          disabled={actionsDisabled}
          inputProps={{
            maxLength: 1000,
            "aria-label": `Was ist ${question.surface}? Hinweis für die KI`,
          }}
          helperText={`${noteDraft.trim().length}/1000 Zeichen · Hinweis für die KI, ersetzt keine expliziten Marker.`}
        />
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 1 }}
        >
          <Button
            size="small"
            variant="outlined"
            onClick={saveNote}
            loading={noteBusy}
            disabled={actionsDisabled || !noteDirty}
          >
            {noteActionLabel}
          </Button>
          {savedNote && !noteDirty && question.userNoteUpdatedAt && (
            <Typography variant="caption" color="text.secondary">
              Gespeichert: {formatDateTime(question.userNoteUpdatedAt)}
            </Typography>
          )}
        </Stack>
      </Box>

      {question.kind === "merge" && (
        <Stack
          direction="row"
          spacing={1}
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 1.75 }}
        >
          <Button
            size="small"
            variant="contained"
            onClick={() => answer({ action: "merge" })}
            loading={busyAction === "merge"}
            disabled={actionsDisabled}
          >
            Ja, zusammenführen
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={() => setTargetPickerOpen(true)}
            disabled={actionsDisabled}
            aria-haspopup="dialog"
            aria-expanded={targetPickerOpen}
          >
            Andere Entität wählen
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={() => answer({ action: "separate" })}
            loading={busyAction === "separate"}
            disabled={actionsDisabled}
          >
            Nein, getrennt
          </Button>
          <Button
            size="small"
            onClick={() => answer({ action: "later" })}
            loading={busyAction === "later"}
            disabled={actionsDisabled}
          >
            Später
          </Button>
          <Button
            size="small"
            onClick={() => answer({ action: "ignore" })}
            loading={busyAction === "ignore"}
            disabled={actionsDisabled}
          >
            Ignorieren
          </Button>
        </Stack>
      )}

      {question.kind === "merge" && (
        <Dialog
          open={targetPickerOpen}
          onClose={() => {
            if (busyAction === "merge") return;
            setTargetPickerOpen(false);
          }}
          fullWidth
          maxWidth="xs"
          aria-labelledby={`merge-target-dialog-title-${question.id}`}
        >
          <DialogTitle id={`merge-target-dialog-title-${question.id}`}>
            Andere Entität wählen
          </DialogTitle>
          <DialogContent>
            <DialogContentText>
              Wähle eine bestehende {ENTITY_TYPE_LABELS[question.type]}-Entität, mit der „
              {question.surface}“ zusammengeführt werden soll. Die gewählte Entität wird zum Ziel;
              der Vorschlag „{targetName}“ bleibt unverändert.
            </DialogContentText>
            {alternativeTargets.length === 0 ? (
              <Alert severity="info" sx={{ mt: 1.5 }}>
                Keine weitere Entität desselben Typs vorhanden.
              </Alert>
            ) : (
              <List dense sx={{ mt: 1 }} aria-label="Mögliche Ziel-Entitäten">
                {alternativeTargets.map((entity) => (
                  <ListItemButton
                    key={entity.id}
                    disabled={actionsDisabled || busyAction === "merge"}
                    onClick={() => {
                      setTargetPickerOpen(false);
                      answer({ action: "merge", targetEntityId: entity.id });
                    }}
                    aria-label={`Mit ${entity.name} zusammenführen`}
                  >
                    <ListItemText
                      primary={entity.name}
                      secondary={[
                        entity.explicit ? "Explizit" : entity.manual ? "Manuell" : "KI-erkannt",
                        `${entity.count} ${entity.count === 1 ? "Quelle" : "Quellen"}`,
                        entity.aliases.length > 0
                          ? `Aliase: ${entity.aliases.slice(0, 4).join(", ")}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    />
                  </ListItemButton>
                ))}
              </List>
            )}
          </DialogContent>
          <DialogActions>
            <Button
              onClick={() => setTargetPickerOpen(false)}
              disabled={busyAction === "merge"}
            >
              Abbrechen
            </Button>
          </DialogActions>
        </Dialog>
      )}

      {question.kind === "type" && (
        <>
          <Stack
            direction="row"
            spacing={1}
            flexWrap="wrap"
            useFlexGap
            sx={{ mt: 1.75 }}
          >
            {ENTITY_TYPES.map((type) => (
              <Button
                key={type}
                size="small"
                variant={type === topType ? "contained" : "outlined"}
                onClick={() => answer({ action: "type", type })}
                loading={busyAction === `type:${type}`}
                disabled={actionsDisabled}
                aria-label={`Als ${ENTITY_TYPE_LABELS[type]} übernehmen`}
              >
                Als {ENTITY_TYPE_LABELS[type]}
              </Button>
            ))}
          </Stack>
          <Stack
            direction="row"
            spacing={1}
            flexWrap="wrap"
            useFlexGap
            sx={{ mt: 1 }}
          >
            <Button
              size="small"
              variant="outlined"
              onClick={() => answer({ action: "ignore" })}
              loading={busyAction === "ignore"}
              disabled={actionsDisabled}
            >
              Kein Eintrag
            </Button>
            <Button
              size="small"
              onClick={() => answer({ action: "later" })}
              loading={busyAction === "later"}
              disabled={actionsDisabled}
            >
              Später
            </Button>
          </Stack>
        </>
      )}

      {question.kind === "vague" && (
        <>
          <Stack
            direction="row"
            spacing={1}
            flexWrap="wrap"
            useFlexGap
            sx={{ mt: 1.75 }}
          >
            <Button
              size="small"
              variant="contained"
              onClick={() => answer({ action: "accept" })}
              loading={busyAction === "accept"}
              disabled={actionsDisabled}
            >
              Als {ENTITY_TYPE_LABELS[question.type]} übernehmen
            </Button>
            <Button
              size="small"
              variant="outlined"
              onClick={() => setShowTypeChoices((value) => !value)}
              disabled={actionsDisabled}
              aria-expanded={showTypeChoices}
            >
              Anderer Typ…
            </Button>
            <Button
              size="small"
              onClick={() => answer({ action: "ignore" })}
              loading={busyAction === "ignore"}
              disabled={actionsDisabled}
            >
              Ignorieren
            </Button>
            <Button
              size="small"
              onClick={() => answer({ action: "later" })}
              loading={busyAction === "later"}
              disabled={actionsDisabled}
            >
              Später
            </Button>
          </Stack>
          {showTypeChoices && (
            <Box
              sx={{
                mt: 1.25,
                p: 1.25,
                borderRadius: 1.5,
                bgcolor: "action.hover",
              }}
            >
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>
                Anderen Typ wählen:
              </Typography>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                {ENTITY_TYPES.map((type) => (
                  <Button
                    key={type}
                    size="small"
                    variant="outlined"
                    onClick={() => {
                      setShowTypeChoices(false);
                      answer({ action: "type", type });
                    }}
                    loading={busyAction === `type:${type}`}
                    disabled={actionsDisabled}
                  >
                    Als {ENTITY_TYPE_LABELS[type]}
                  </Button>
                ))}
              </Stack>
            </Box>
          )}
        </>
      )}
    </Paper>
  );
}
