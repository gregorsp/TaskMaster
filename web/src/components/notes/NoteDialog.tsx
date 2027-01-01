import { useEffect, useRef, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { deleteNote, getNote, updateNote, type NoteDetail } from "../../api/notesApi";
import { getTaskSuggestionCount } from "../../api/knowledgeApi";
import { getApiErrorMessage } from "../../api/apiError";
import { RecordingView } from "../audio/RecordingView";
import { TranscribeControl } from "./TranscribeControl";
import { MitschnittPanel } from "./MitschnittPanel";
import { useNotify } from "../../context/NotifyContext";
import { useTranscriptionRefresh } from "../../asr/useTranscriptionRefresh";

interface Props {
  noteId: string | null;
  onClose: () => void;
  onChanged: () => void;
}

const STATE_LABEL: Record<string, string> = {
  none: "kein Transkript",
  pending: "wartet auf Gerät",
  running: "läuft",
  done: "transkribiert",
  failed: "fehlgeschlagen",
};

/** Komma-/Semikolon-/Zeilengetrennte Teilnehmende in eine bereinigte, eindeutige Liste. */
function parseParticipants(value: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of value.split(/[,;\n]/)) {
    const name = part.trim().replace(/\s+/g, " ");
    if (!name) continue;
    const key = name.toLocaleLowerCase("de-DE");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

export function NoteDialog({ noteId, onClose, onChanged }: Props) {
  const notify = useNotify();
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [isMitschnitt, setIsMitschnitt] = useState(false);
  const [occasion, setOccasion] = useState("");
  const [participantsDraft, setParticipantsDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestionCount, setSuggestionCount] = useState<number | null>(null);
  // Erhöht sich nach Segment-/Transkriptionsänderungen, damit die KI-Auswertung
  // ihren Status (z. B. „veraltet“) neu lädt.
  const [knowledgeRefreshSignal, setKnowledgeRefreshSignal] = useState(0);
  const lastServerMetaRef = useRef<{
    noteId: string;
    title: string;
    body: string;
    occasion: string;
    participants: string;
    isMitschnitt: boolean;
  } | null>(null);
  const activeNoteIdRef = useRef<string | null>(noteId);
  activeNoteIdRef.current = noteId;

  /**
   * Übernimmt einen Serverstand. Beim Öffnen/Speichern wird alles gesetzt;
   * bei Hintergrund-Aktualisierungen (Transkription, KI-Auto-Fill) bleiben
   * Felder mit ungespeicherten Eingaben erhalten. So aktualisiert ein
   * KI-Auto-Fill leere Felder, ohne laufende Eingaben zu verlieren.
   */
  const applyDetail = (detail: NoteDetail, forceDrafts: boolean) => {
    const serverMeta = {
      noteId: detail.id,
      title: detail.title,
      body: detail.body ?? "",
      occasion: detail.occasion ?? "",
      participants: Array.isArray(detail.participants) ? detail.participants.join(", ") : "",
      isMitschnitt: Boolean(detail.isMitschnitt),
    };
    const previous = lastServerMetaRef.current;
    const sameNote = previous?.noteId === detail.id;
    const syncAll = forceDrafts || !sameNote;
    setNote(detail);
    setTitle((current) =>
      syncAll || !previous || current === previous.title ? serverMeta.title : current
    );
    setBody((current) =>
      syncAll || !previous || current === previous.body ? serverMeta.body : current
    );
    setOccasion((current) =>
      syncAll || !previous || current === previous.occasion ? serverMeta.occasion : current
    );
    setParticipantsDraft((current) =>
      syncAll || !previous || current === previous.participants
        ? serverMeta.participants
        : current
    );
    setIsMitschnitt((current) =>
      syncAll || !previous || current === previous.isMitschnitt
        ? serverMeta.isMitschnitt
        : current
    );
    lastServerMetaRef.current = serverMeta;
  };

  const load = async (forceDrafts = false) => {
    if (!noteId) return;
    const requestedId = noteId;
    try {
      const detail = await getNote(requestedId);
      // Antwort für eine inzwischen geschlossene/gewechselte Notiz verwerfen.
      if (activeNoteIdRef.current !== requestedId) return;
      applyDetail(detail, forceDrafts);
      setError(null);
    } catch (err) {
      if (activeNoteIdRef.current !== requestedId) return;
      setError(getApiErrorMessage(err, "Notiz konnte nicht geladen werden"));
    }
  };

  useEffect(() => {
    if (!noteId) return;
    lastServerMetaRef.current = null;
    setNote(null);
    setTitle("");
    setBody("");
    setIsMitschnitt(false);
    setOccasion("");
    setParticipantsDraft("");
    setError(null);
    setKnowledgeRefreshSignal(0);
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId]);

  // Link auf offene Aufgaben-Vorschläge zu dieser Notiz (Text und Audio) –
  // nur beim Öffnen geladen; Fehler werden bewusst nicht als Toast gemeldet.
  useEffect(() => {
    if (!noteId) {
      setSuggestionCount(null);
      return;
    }
    let cancelled = false;
    setSuggestionCount(null);
    getTaskSuggestionCount(`note:${noteId}`)
      .then((result) => {
        if (!cancelled) setSuggestionCount(result.pending);
      })
      .catch(() => {
        if (!cancelled) setSuggestionCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [noteId]);

  useTranscriptionRefresh(() => {
    void load();
  });

  const participantPreview = parseParticipants(participantsDraft);
  const participantsInvalid =
    participantPreview.length > 50 || participantPreview.some((name) => name.length > 120);

  const save = async () => {
    if (!note || note.archived) return;
    if (note.kind === "audio" && participantsInvalid) {
      notify("Teilnehmende: maximal 50 Namen mit je höchstens 120 Zeichen.", "error");
      return;
    }
    setSaving(true);
    try {
      if (note.kind === "text") {
        await updateNote(note.id, { title, body });
      } else {
        await updateNote(note.id, {
          title,
          isMitschnitt,
          occasion: occasion.trim() || null,
          participants: parseParticipants(participantsDraft),
        });
      }
      notify("Notiz gespeichert");
      onChanged();
      await load(true);
      if (note.kind === "audio") {
        // Markierung/Felder können den Auswertungsstatus beeinflussen.
        setKnowledgeRefreshSignal((value) => value + 1);
      }
    } catch (err) {
      notify(getApiErrorMessage(err, "Speichern fehlgeschlagen"), "error");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!note || note.archived) return;
    if (
      !window.confirm(
        "Notiz mit Aufnahme, Transkript und KI-Auswertungen löschen? Dabei werden auch die daraus abgeleiteten Wissensinhalte entfernt."
      )
    ) {
      return;
    }
    try {
      await deleteNote(note.id);
      notify("Notiz gelöscht");
      onChanged();
      onClose();
    } catch (err) {
      notify(getApiErrorMessage(err, "Löschen fehlgeschlagen"), "error");
    }
  };

  const transcriptState =
    !note || note.recordings.length === 0
      ? "none"
      : note.recordings.some(
          (recording) =>
            recording.job?.status === "running" || recording.job?.status === "claimed"
        )
        ? "running"
        : note.recordings.every((recording) => recording.segments.length > 0)
          ? "done"
          : note.recordings.some((recording) => recording.job?.status === "failed")
            ? "failed"
            : "pending";

  const transcriptionActive = Boolean(
    note?.recordings.some((recording) => {
      const jobStatus = recording.job?.status;
      return jobStatus === "pending" || jobStatus === "claimed" || jobStatus === "running";
    })
  );

  const metaDirty = Boolean(
    note &&
      note.kind === "audio" &&
      (isMitschnitt !== Boolean(note.isMitschnitt) ||
        occasion.trim() !== (note.occasion ?? "") ||
        parseParticipants(participantsDraft).join("\u0000") !==
          (note.participants ?? []).join("\u0000"))
  );

  return (
    <Dialog open={Boolean(noteId)} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ pb: 1 }}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="space-between"
          flexWrap="wrap"
          useFlexGap
        >
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography variant="h6">Notiz</Typography>
            {note?.kind === "audio" && note.isMitschnitt && (
              <Chip size="small" color="primary" label="Mitschnitt" />
            )}
            {note?.archived && (
              <Chip size="small" color="info" variant="outlined" label="Vault-Archiv" />
            )}
          </Stack>
          {note?.kind === "audio" && (
            <Chip
              size="small"
              label={STATE_LABEL[transcriptState ?? "none"]}
              color={
                transcriptState === "done"
                  ? "success"
                  : transcriptState === "failed"
                    ? "error"
                    : "default"
              }
            />
          )}
        </Stack>
      </DialogTitle>
      <DialogContent>
        {error && <Typography color="error">{error}</Typography>}
        {!note && !error && <Typography variant="body2">Lädt…</Typography>}

        {suggestionCount !== null && suggestionCount > 0 && (
          <Alert
            severity="info"
            sx={{ mb: 2 }}
            action={
              <Button
                color="inherit"
                size="small"
                component={RouterLink}
                to="/task-suggestions"
              >
                Vorschläge ansehen
              </Button>
            }
          >
            {suggestionCount === 1
              ? "1 Aufgaben-Vorschlag zu dieser Notiz"
              : `${suggestionCount} Aufgaben-Vorschläge zu dieser Notiz`}
          </Alert>
        )}

        {note?.archived && (
          <Stack spacing={2}>
            <Alert severity="info">
              Diese Notiz wurde in den Vault übernommen und ist hier schreibgeschützt. Die
              unveränderliche Rohdatei bleibt im Archiv erhalten.
            </Alert>
            <Box>
              <Typography variant="h6" fontWeight={600}>
                {note.title}
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Erstellt am {new Date(note.createdAt).toLocaleString("de-DE")}
              </Typography>
            </Box>
            {note.kind === "text" ? (
              <Typography
                component="pre"
                variant="body1"
                sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "inherit", m: 0 }}
              >
                {note.body || "Kein Text."}
              </Typography>
            ) : note.recordings.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                Keine Aufnahme vorhanden.
              </Typography>
            ) : (
              note.recordings.map((recording, index) => (
                <Box key={recording.id}>
                  {index > 0 && <Divider sx={{ mb: 2 }} />}
                  <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
                    <Typography variant="subtitle2">Aufnahme {index + 1}</Typography>
                    <Chip size="small" variant="outlined" label={recording.status} />
                  </Stack>
                  <RecordingView recording={recording} readOnly />
                </Box>
              ))
            )}
          </Stack>
        )}

        {note && !note.archived && (
          <Stack spacing={2}>
            <TextField
              label="Titel"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              fullWidth
              disabled={saving}
            />

            {note.kind === "text" ? (
              <TextField
                label="Text"
                value={body}
                onChange={(event) => setBody(event.target.value)}
                multiline
                minRows={8}
                fullWidth
                disabled={saving}
              />
            ) : (
              <>
                {note.recordings.length === 0 && (
                  <Typography variant="body2" color="text.secondary">
                    Noch keine Aufnahme vorhanden.
                  </Typography>
                )}
                {note.recordings.map((recording, index) => (
                  <Box key={recording.id}>
                    {index > 0 && <Divider sx={{ mb: 2 }} />}
                    <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
                      <Typography variant="subtitle2">Aufnahme {index + 1}</Typography>
                      <Chip size="small" variant="outlined" label={recording.status} />
                      {recording.job?.error && (
                        <Typography variant="caption" color="error">
                          {recording.job.error}
                        </Typography>
                      )}
                    </Stack>
                    <RecordingView
                      recording={recording}
                      onSaved={async () => {
                        await load();
                        onChanged();
                        setKnowledgeRefreshSignal((value) => value + 1);
                      }}
                    />
                  </Box>
                ))}

                <Divider />
                <TranscribeControl
                  onDone={async () => {
                    await load();
                    onChanged();
                    setKnowledgeRefreshSignal((value) => value + 1);
                  }}
                />

                <Divider />

                <Box
                  sx={{
                    p: { xs: 1.5, sm: 2 },
                    border: 1,
                    borderColor: "divider",
                    borderRadius: 2,
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    flexWrap="wrap"
                    useFlexGap
                    sx={{ mb: 0.5 }}
                  >
                    <Typography variant="subtitle1" fontWeight={600}>
                      Mitschnitt
                    </Typography>
                    {isMitschnitt && (
                      <Chip size="small" color="primary" variant="outlined" label="Mitschnitt" />
                    )}
                    {metaDirty && (
                      <Chip size="small" color="warning" variant="outlined" label="ungespeichert" />
                    )}
                  </Stack>
                  <FormControlLabel
                    control={
                      <Switch
                        checked={isMitschnitt}
                        onChange={(event) => setIsMitschnitt(event.target.checked)}
                        disabled={saving}
                        inputProps={{ "aria-label": "Als Mitschnitt markieren" }}
                      />
                    }
                    label="Als Mitschnitt markieren"
                  />
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    display="block"
                    sx={{ mb: 1.5 }}
                  >
                    Notizen werden von der KI ausgewertet: Aus Text-Notizen und Mitschnitten
                    entstehen To-do-Vorschläge; Mitschnitte erhalten zusätzlich ein Dossier mit
                    Kurzfassung, Entscheidungen und offenen Punkten. Markierung und Felder werden
                    mit „Speichern“ übernommen; Aufgaben entstehen erst nach deiner Bestätigung
                    auf der Vorschlagsseite.
                  </Typography>

                  {isMitschnitt ? (
                    <Stack spacing={1.5}>
                      <TextField
                        size="small"
                        fullWidth
                        label="Anlass (optional)"
                        value={occasion}
                        onChange={(event) => setOccasion(event.target.value)}
                        disabled={saving}
                        inputProps={{ maxLength: 200 }}
                        helperText="Leere Felder darf die KI aus dem Transkript vorschlagen."
                      />
                      <Box>
                        <TextField
                          size="small"
                          fullWidth
                          label="Teilnehmende (optional)"
                          value={participantsDraft}
                          onChange={(event) => setParticipantsDraft(event.target.value)}
                          disabled={saving}
                          error={participantsInvalid}
                          helperText={
                            participantsInvalid
                              ? "Maximal 50 Namen mit je höchstens 120 Zeichen."
                              : "Mehrere Namen mit Komma trennen. Leere Felder darf die KI aus dem Transkript vorschlagen."
                          }
                        />
                        {participantPreview.length > 0 && (
                          <Stack
                            direction="row"
                            spacing={0.5}
                            flexWrap="wrap"
                            useFlexGap
                            sx={{ mt: 1 }}
                          >
                            {participantPreview.map((name) => (
                              <Chip key={name} size="small" variant="outlined" label={name} />
                            ))}
                          </Stack>
                        )}
                      </Box>
                    </Stack>
                  ) : (
                    <Typography variant="body2" color="text.secondary">
                      Als Mitschnitt markieren, um Anlass und Teilnehmende zu erfassen und das
                      KI-Dossier mit Kurzfassung, Entscheidungen und offenen Punkten zu nutzen.
                    </Typography>
                  )}

                  {isMitschnitt && !note.isMitschnitt && (
                    <Alert severity="info" sx={{ mt: 1.5 }}>
                      Noch nicht gespeichert: Klicke unten auf „Speichern“, um die Notiz als
                      Mitschnitt zu markieren. Danach erscheint das Mitschnitt-Dossier.
                    </Alert>
                  )}
                  {!isMitschnitt && note.isMitschnitt && (
                    <Alert severity="warning" sx={{ mt: 1.5 }}>
                      Die Mitschnitt-Markierung wird mit „Speichern“ entfernt. Bisherige
                      Auswertungen bleiben gespeichert.
                    </Alert>
                  )}
                </Box>

                {note.isMitschnitt ? (
                  <MitschnittPanel
                    noteId={note.id}
                    transcriptionActive={transcriptionActive}
                    refreshSignal={knowledgeRefreshSignal}
                    onNoteChanged={async () => {
                      await load();
                      onChanged();
                    }}
                  />
                ) : (
                  <Typography variant="caption" color="text.secondary" display="block">
                    Tipp: Mit „Als Mitschnitt markieren“ und „Speichern“ wird das KI-Dossier für
                    diese Audio-Notiz freigeschaltet.
                  </Typography>
                )}
              </>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        {note?.archived ? (
          <>
            <Box sx={{ flex: 1 }} />
            <Button onClick={onClose}>Schließen</Button>
          </>
        ) : (
          <>
            <Button color="error" onClick={() => void remove()} disabled={!note}>
              Löschen
            </Button>
            <Box sx={{ flex: 1 }} />
            <Button onClick={onClose}>Schließen</Button>
            <Button variant="contained" onClick={() => void save()} disabled={!note || saving}>
              Speichern
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}
