import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  Paper,
  Skeleton,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { GraphicEq, Mic, NoteAdd, Search, UploadFile } from "@mui/icons-material";
import { useTranscriptionRefresh } from "../asr/useTranscriptionRefresh";
import { createNote, deleteNote, listNotes, type NoteListItem } from "../api/notesApi";
import { getApiErrorMessage } from "../api/apiError";
import { AudioRecorder } from "../audio/recorder";
import { uploadAudioFileAsRecording } from "../audio/recordingStore";
import { NoteDialog } from "../components/notes/NoteDialog";
import { ActivityStatusBanner } from "../components/common/ActivityStatusBanner";
import { BusyArea } from "../components/common/BusyArea";
import { useActivity } from "../context/ActivityContext";
import { useNotify } from "../context/NotifyContext";

const STATE_COLOR: Record<string, "default" | "success" | "warning" | "error" | "info"> = {
  none: "default",
  pending: "warning",
  running: "info",
  done: "success",
  failed: "error",
};

const STATE_LABEL: Record<string, string> = {
  none: "offen",
  pending: "wartet",
  running: "läuft",
  done: "transkribiert",
  failed: "Fehler",
};

function formatDuration(ms: number): string {
  if (!ms) return "";
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return `${minutes}:${String(seconds).padStart(2, "0")} min`;
}

/** Lokaler Lade-Platzhalter für die erste Notizliste (statt zentriertem Spinner). */
function NotesListSkeleton() {
  return (
    <Stack spacing={1} aria-hidden="true">
      {[0, 1, 2, 3].map((index) => (
        <Paper
          key={index}
          variant="outlined"
          sx={{ p: 1.5, display: "flex", alignItems: "center", gap: 1.5 }}
        >
          <Skeleton variant="circular" width={24} height={24} />
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Skeleton variant="text" width="45%" />
            <Skeleton variant="text" width="30%" />
          </Box>
          <Skeleton variant="rounded" width={72} height={24} />
        </Paper>
      ))}
    </Stack>
  );
}

export function NotesPage() {
  const notify = useNotify();
  const {
    activities,
    isAreaBusy,
    lastCompletedAt,
    refresh: refreshActivity,
  } = useActivity();
  const transcriptionBusy = isAreaBusy("transcription");
  const transcriptionActivity =
    activities.find((activity) => activity.area === "transcription") ?? null;
  const transcriptionStatusLabel =
    transcriptionActivity?.label ?? "Transkription läuft auf deinem Konto …";
  const [searchParams, setSearchParams] = useSearchParams();
  const [notes, setNotes] = useState<NoteListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [onlyMitschnitte, setOnlyMitschnitte] = useState(false);
  // Gilt für die nächste Audio-Erstellung (Live-Aufnahme oder Datei-Upload).
  const [mitschnittForNext, setMitschnittForNext] = useState(false);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);
  const [textDialogOpen, setTextDialogOpen] = useState(false);
  const [textDraft, setTextDraft] = useState("");
  const [recording, setRecording] = useState<{ noteId: string; startedAt: number } | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const recorderRef = useRef<AudioRecorder | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const loadRef = useRef<(options?: { silent?: boolean }) => Promise<void>>(async () => {});
  const wasTranscriptionBusyRef = useRef(transcriptionBusy);
  const previousCompletedAtRef = useRef<string | null>(lastCompletedAt);

  const load = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    if (!silent) setLoading(true);
    try {
      const result = await listNotes({
        limit: 50,
        q: query || undefined,
        filter: onlyOpen ? "open" : "all",
        mitschnitt: onlyMitschnitte ? true : undefined,
      });
      setNotes(result.items);
    } catch (err) {
      if (!silent) notify(getApiErrorMessage(err, "Notizen konnten nicht geladen werden"), "error");
    } finally {
      if (!silent) setLoading(false);
    }
  }, [query, onlyOpen, onlyMitschnitte, notify]);
  loadRef.current = load;

  useTranscriptionRefresh(() => {
    void load();
  });

  useEffect(() => {
    const timeout = window.setTimeout(() => void load(), 200);
    return () => window.clearTimeout(timeout);
  }, [load]);

  // Notizen können auf einem anderen Gerät (z. B. Handy) entstehen. Die Liste
  // deshalb beim Zurückkehren in den Tab und in ruhigem Abstand still
  // nachladen, ohne Spinner oder Fehler-Toasts bei Offline-Zuständen.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") void load({ silent: true });
    };
    const interval = window.setInterval(refresh, 15_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [load]);

  // Cross-Device: Endet die Transkription (oder wurde sie zwischen zwei
  // Abfragen fertig), die Liste still nachladen, damit neue Transkripte und
  // Status erscheinen – ohne die Liste zu leeren oder den Ladezustand zu
  // setzen. Ein gemeinsamer Durchlauf verhindert doppelte Abfragen, wenn
  // Busy-Ende und `lastCompletedAt` zusammenfallen.
  useEffect(() => {
    const wasBusy = wasTranscriptionBusyRef.current;
    const previousCompletedAt = previousCompletedAtRef.current;
    wasTranscriptionBusyRef.current = transcriptionBusy;
    previousCompletedAtRef.current = lastCompletedAt;
    if (wasBusy && !transcriptionBusy) {
      void loadRef.current({ silent: true });
      return;
    }
    if (lastCompletedAt && lastCompletedAt !== previousCompletedAt && !transcriptionBusy) {
      void loadRef.current({ silent: true });
    }
  }, [transcriptionBusy, lastCompletedAt]);

  useEffect(() => {
    if (!recording) return;
    const interval = window.setInterval(() => setElapsed(Date.now() - recording.startedAt), 250);
    return () => window.clearInterval(interval);
  }, [recording]);

  // Deep-Link aus der Audio-Übersicht: /notes?note=<id> öffnet die Notiz direkt.
  useEffect(() => {
    const noteId = searchParams.get("note");
    if (!noteId) return;
    setOpenNoteId(noteId);
    const next = new URLSearchParams(searchParams);
    next.delete("note");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const startRecording = async () => {
    if (uploadingFile) return;
    setRecordError(null);
    // Vor dem ersten await festhalten; bei Fehlern bleibt die Auswahl erhalten,
    // damit ein erneuter Versuch ebenfalls als Mitschnitt markiert wird.
    const markAsMitschnitt = mitschnittForNext;
    let noteId: string | null = null;
    try {
      const note = await createNote({
        kind: "audio",
        title: `Aufnahme ${new Date().toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })}`,
        isMitschnitt: markAsMitschnitt,
      });
      noteId = note.id;

      const recorder = new AudioRecorder();
      await recorder.start({ ownerType: "note", ownerId: note.id });
      recorderRef.current = recorder;
      setRecording({ noteId: note.id, startedAt: Date.now() });
      setElapsed(0);
      // Erst nach erfolgreichem Start zurücksetzen – bei einem Fehler bleibt
      // die Markierung für den nächsten Versuch erhalten.
      setMitschnittForNext(false);
    } catch (error) {
      setRecordError(error instanceof Error ? error.message : String(error));
      if (noteId) await deleteNote(noteId).catch(() => {});
      notify("Aufnahme konnte nicht gestartet werden", "error");
    }
  };

  const stopRecording = async () => {
    const recorder = recorderRef.current;
    const noteId = recording?.noteId ?? null;
    if (!recorder) return;
    try {
      const result = await recorder.stop();
      if (result.pending || !result.recordingId) {
        // Aufnahme liegt lokal (IndexedDB) und wird bei der nächsten Verbindung
        // automatisch hochgeladen; die Notiz existiert bereits.
        notify(
          "Aufnahme wurde lokal gespeichert und wird bei der nächsten Verbindung hochgeladen.",
          "warning"
        );
      } else if (result.truncated) {
        notify("Die Aufnahme wurde unterbrochen und ist unvollständig", "warning");
      }
      setRecording(null);
      recorderRef.current = null;
      // Transkriptionsjob wird beim Hochladen angelegt; den Activity-Status
      // sofort nachfragen, damit der Fortschrittsbanner zügig erscheint.
      void refreshActivity();
      await load();
      setOpenNoteId(noteId);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
      setRecording(null);
      recorderRef.current = null;
      await load();
      setOpenNoteId(noteId);
    }
  };

  const uploadAudioFile = async (file: File) => {
    if (uploadingFile || recording) return;
    setUploadingFile(true);
    // Wie bei der Live-Aufnahme: Markierung vor dem Upload festhalten und nur
    // nach Erfolg zurücksetzen, nicht bei einem Fehler verlieren.
    const markAsMitschnitt = mitschnittForNext;
    let noteId: string | null = null;
    try {
      const title = file.name.replace(/\.[^.]+$/, "").trim().slice(0, 200) || "Audiodatei";
      const note = await createNote({
        kind: "audio",
        title,
        isMitschnitt: markAsMitschnitt,
      });
      noteId = note.id;
      await uploadAudioFileAsRecording({ ownerType: "note", ownerId: note.id, file });
      notify("Audiodatei hochgeladen");
      setMitschnittForNext(false);
      void refreshActivity();
      await load();
      setOpenNoteId(note.id);
    } catch (error) {
      // Leere Notiz möglichst nicht zurücklassen; der Server räumt eine
      // eventuell angefangene Aufnahme beim Löschen der Notiz mit auf.
      if (noteId) await deleteNote(noteId).catch(() => {});
      await load();
      notify(
        error instanceof Error && error.message
          ? error.message
          : "Audiodatei konnte nicht hochgeladen werden",
        "error"
      );
    } finally {
      setUploadingFile(false);
    }
  };

  const saveTextNote = async () => {
    if (!textDraft.trim()) return;
    try {
      await createNote({ kind: "text", body: textDraft });
      setTextDraft("");
      setTextDialogOpen(false);
      await load();
    } catch {
      notify("Notiz konnte nicht gespeichert werden", "error");
    }
  };

  return (
    <Box>
      <Stack direction="row" alignItems="center" justifyContent="space-between" mb={2} flexWrap="wrap" gap={1}>
        <Typography variant="h5" fontWeight={600}>
          Notizen
        </Typography>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          <FormControlLabel
            control={<Switch checked={onlyOpen} onChange={(event) => setOnlyOpen(event.target.checked)} />}
            label="Nur offene"
          />
          <FormControlLabel
            control={
              <Switch
                checked={onlyMitschnitte}
                onChange={(event) => setOnlyMitschnitte(event.target.checked)}
              />
            }
            label="Mitschnitte"
          />
          <Button startIcon={<NoteAdd />} onClick={() => setTextDialogOpen(true)}>
            Text
          </Button>
          <Button
            variant="outlined"
            startIcon={<UploadFile />}
            onClick={() => fileInputRef.current?.click()}
            disabled={Boolean(recording) || uploadingFile}
          >
            Audiodatei hochladen
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".m4a,.mp3,.wav,.ogg,.webm,.flac,audio/*"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              // Auswahl zurücksetzen, damit dieselbe Datei erneut gewählt werden kann.
              event.target.value = "";
              if (file) void uploadAudioFile(file);
            }}
          />
          <Button
            variant="contained"
            startIcon={<Mic />}
            onClick={startRecording}
            disabled={Boolean(recording) || uploadingFile}
          >
            Aufnehmen
          </Button>
        </Stack>
      </Stack>

      <Paper
        variant="outlined"
        sx={{
          px: 1.5,
          py: 0.75,
          mb: 2,
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 1,
          borderColor: mitschnittForNext ? "primary.main" : "divider",
          bgcolor: mitschnittForNext ? "action.hover" : undefined,
        }}
      >
        <FormControlLabel
          control={
            <Switch
              checked={mitschnittForNext}
              onChange={(event) => setMitschnittForNext(event.target.checked)}
              disabled={Boolean(recording) || uploadingFile}
              inputProps={{ "aria-label": "Als Mitschnitt markieren" }}
            />
          }
          label="Als Mitschnitt markieren"
          sx={{ m: 0 }}
        />
        <Typography variant="caption" color="text.secondary" sx={{ flex: "1 1 280px", minWidth: 0 }}>
          {mitschnittForNext
            ? "Die nächste Aufnahme oder hochgeladene Audiodatei wird als Mitschnitt angelegt und kann danach KI-ausgewertet werden."
            : "Optional: Die nächste Aufnahme oder Audiodatei als Mitschnitt anlegen, um Transkript, Dossier und To-dos KI-auswerten zu lassen."}
        </Typography>
        {mitschnittForNext && (
          <Chip size="small" color="primary" label="Nächste Audiodatei als Mitschnitt" />
        )}
      </Paper>

      <TextField
        fullWidth
        size="small"
        placeholder="In Titeln und Transkripten suchen"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        InputProps={{ startAdornment: <Search sx={{ mr: 1, color: "text.secondary" }} /> }}
        sx={{ mb: 2 }}
      />

      {transcriptionBusy && <ActivityStatusBanner label={transcriptionStatusLabel} />}

      <BusyArea busy={loading} label="Notizen werden geladen …" block>
        {loading && notes.length === 0 ? (
          <NotesListSkeleton />
        ) : notes.length === 0 ? (
          <Paper variant="outlined" sx={{ p: 4, textAlign: "center" }}>
            <GraphicEq sx={{ fontSize: 40, color: "text.secondary" }} />
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
              {onlyMitschnitte
                ? "Keine Mitschnitte gefunden. Markiere eine Audio-Notiz beim Erstellen oder nachträglich in der Notiz als Mitschnitt."
                : "Noch keine Notizen. Nimm etwas auf oder schreibe einen Gedanken."}
            </Typography>
          </Paper>
        ) : (
          <Stack spacing={1}>
            {notes.map((note) => (
              <Paper
                key={note.id}
                variant="outlined"
                sx={{ p: 1.5, cursor: "pointer", display: "flex", alignItems: "center", gap: 1.5 }}
                onClick={() => setOpenNoteId(note.id)}
              >
                <Box sx={{ color: "text.secondary", display: "flex" }}>
                  {note.kind === "audio" ? <Mic /> : <NoteAdd />}
                </Box>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography variant="subtitle2" noWrap>
                    {note.title}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {new Date(note.createdAt).toLocaleString("de-DE")}
                    {note.durationMs ? ` · ${formatDuration(note.durationMs)}` : ""}
                  </Typography>
                </Box>
                {note.kind === "audio" && note.isMitschnitt && (
                  <Chip size="small" color="primary" variant="outlined" label="Mitschnitt" />
                )}
                {note.kind === "audio" && (
                  <Chip
                    size="small"
                    variant="outlined"
                    color={STATE_COLOR[note.transcriptState] ?? "default"}
                    label={STATE_LABEL[note.transcriptState] ?? note.transcriptState}
                  />
                )}
                {note.archived && (
                  <Chip size="small" variant="outlined" color="info" label="Vault-Archiv" />
                )}
              </Paper>
            ))}
          </Stack>
        )}
      </BusyArea>

      <NoteDialog
        noteId={openNoteId}
        onClose={() => setOpenNoteId(null)}
        onChanged={() => void load()}
      />

      <Dialog open={textDialogOpen} onClose={() => setTextDialogOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Neue Text-Notiz</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            multiline
            minRows={6}
            placeholder="Was möchtest du festhalten?"
            value={textDraft}
            onChange={(event) => setTextDraft(event.target.value)}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setTextDialogOpen(false)}>Abbrechen</Button>
          <Button variant="contained" onClick={saveTextNote} disabled={!textDraft.trim()}>
            Speichern
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={Boolean(recording)} maxWidth="xs" fullWidth onClose={() => void stopRecording()}>
        <DialogTitle>Aufnahme läuft</DialogTitle>
        <DialogContent>
          <Stack spacing={2} alignItems="center" sx={{ py: 2 }}>
            <Typography variant="h3" sx={{ fontFamily: "JetBrains Mono, monospace" }}>
              {Math.floor(elapsed / 60000)}:{String(Math.floor((elapsed % 60000) / 1000)).padStart(2, "0")}
            </Typography>
            <Alert severity="warning" sx={{ width: "100%" }}>
              Dieser Tab muss sichtbar bleiben und der Bildschirm an — sonst beendet der Browser die Aufnahme.
              Die Aufnahme wird beim Stoppen lokal gespeichert und danach hochgeladen.
            </Alert>
            {recordError && <Alert severity="error">{recordError}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <IconButton onClick={() => void stopRecording()} color="primary" aria-label="Aufnahme stoppen">
            <Mic />
          </IconButton>
          <Button variant="contained" onClick={() => void stopRecording()}>
            Stoppen
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
