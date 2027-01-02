import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControl,
  InputLabel,
  LinearProgress,
  MenuItem,
  Paper,
  Select,
  Stack,
  Typography,
} from "@mui/material";
import {
  Add as AddIcon,
  ContentCopy as ContentCopyIcon,
  DeleteOutline as DeleteOutlineIcon,
  Edit as EditIcon,
  Refresh as RefreshIcon,
  Restore as RestoreIcon,
  Visibility as VisibilityIcon,
} from "@mui/icons-material";
import {
  createReflectionPreset,
  deleteReflectionPreset,
  getReflectionPresetPrompt,
  getReflectionPresets,
  resetReflectionPreset,
  setDefaultReflectionPreset,
  updateReflectionPreset,
  type ReflectionPresetList,
  type ReflectionPresetView,
} from "../../api/wikiApi";
import { getApiErrorMessage, parseApiError } from "../../api/apiError";
import { useNotify } from "../../context/NotifyContext";
import { ReflectionPresetBadges } from "../reflection/ReflectionPresetBadges";
import { ReflectionPromptDialog } from "../reflection/ReflectionPromptDialog";
import {
  ReflectionPresetEditorDialog,
  type ReflectionPresetEditorValues,
} from "../reflection/ReflectionPresetEditorDialog";

const LOAD_ERROR_FALLBACK = "Gesprächsstile konnten nicht geladen werden.";
const DEFAULT_ERROR_FALLBACK = "Standardstil konnte nicht gespeichert werden.";
const SAVE_ERROR_FALLBACK = "Gesprächsstil konnte nicht gespeichert werden.";
const DELETE_ERROR_FALLBACK = "Der eigene Stil konnte nicht gelöscht werden.";
const RESET_ERROR_FALLBACK = "Der Stil konnte nicht auf den Standard zurückgesetzt werden.";
const PROMPT_ERROR_FALLBACK = "Der Prompt konnte nicht geladen werden.";

interface EditorState {
  mode: "create" | "edit";
  preset: ReflectionPresetView | null;
  title: string;
  submitLabel: string;
  notice: string | null;
  initial: ReflectionPresetEditorValues;
  basePresetId: string | null;
}

interface PromptState {
  preset: ReflectionPresetView;
  prompt: string | null;
  loading: boolean;
  error: string | null;
}

interface ConfirmState {
  kind: "delete" | "reset";
  preset: ReflectionPresetView;
}

type PendingAction = { kind: "default" | "delete" | "reset"; id?: string };

function valuesFromPreset(preset: ReflectionPresetView): ReflectionPresetEditorValues {
  return {
    name: preset.name,
    shortDescription: preset.shortDescription,
    methodPrompt: preset.methodPrompt,
    exampleQuestions: Array.isArray(preset.exampleQuestions)
      ? preset.exampleQuestions.slice(0, 3)
      : [],
  };
}

function buildCopyName(name: string): string {
  const suffix = " (Kopie)";
  const trimmed = name.trim() || "Neuer Stil";
  if (trimmed.length + suffix.length <= 60) return `${trimmed}${suffix}`;
  return `${trimmed.slice(0, 60 - suffix.length).trimEnd()}${suffix}`;
}

/**
 * Einstellungen „Reflexion & Gesprächsstile“: Standardstil für neue Gespräche,
 * Liste der mitgelieferten und eigenen Stile, Prompt-Vorschau, Bearbeiten
 * (bei mitgelieferten Stilen als persönliche Überschreibung), Duplizieren,
 * Zurücksetzen und Löschen eigener Stile. Alle Mutationen liefern die
 * vollständige Liste zurück und aktualisieren die Anzeige direkt.
 */
export function ReflectionPresetsSection() {
  const notify = useNotify();

  const [data, setData] = useState<ReflectionPresetList | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);

  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  const [promptState, setPromptState] = useState<PromptState | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const promptSeqRef = useRef(0);
  const pendingRef = useRef<PendingAction | null>(null);
  const editorSavingRef = useRef(false);

  const setPendingSafe = (next: PendingAction | null) => {
    pendingRef.current = next;
    if (mountedRef.current) setPending(next);
  };
  const setEditorSavingSafe = (next: boolean) => {
    editorSavingRef.current = next;
    if (mountedRef.current) setEditorSaving(next);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      promptSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(async (quiet = false) => {
    const seq = ++loadSeqRef.current;
    if (!quiet) setLoading(true);
    setLoadError(null);
    try {
      const next = await getReflectionPresets();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setData(next);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(getApiErrorMessage(err, LOAD_ERROR_FALLBACK));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mutating = pending !== null || editorSaving || loading;

  const handleDefaultChange = async (presetId: string) => {
    if (!data || pendingRef.current || editorSavingRef.current) return;
    if (presetId === data.defaultPresetId) return;
    setPendingSafe({ kind: "default" });
    setActionError(null);
    try {
      const next = await setDefaultReflectionPreset(presetId);
      if (!mountedRef.current) return;
      setData(next);
      const name = next.presets.find((preset) => preset.id === presetId)?.name ?? presetId;
      notify(`Standard-Gesprächsstil: ${name}`);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(err, DEFAULT_ERROR_FALLBACK);
      setActionError(message);
      if (parseApiError(err, "").status === 404) void load(true);
    } finally {
      setPendingSafe(null);
    }
  };

  const openCreate = () => {
    setEditorError(null);
    setEditor({
      mode: "create",
      preset: null,
      title: "Neuer Stil",
      submitLabel: "Stil erstellen",
      notice:
        "Eigene Stile gelten nur für dich und stehen in der Reflexion als auswählbare Gesprächsstile bereit.",
      initial: { name: "", shortDescription: "", methodPrompt: "", exampleQuestions: [] },
      basePresetId: null,
    });
  };

  const openEdit = (preset: ReflectionPresetView) => {
    setEditorError(null);
    const notice =
      preset.kind === "builtin"
        ? preset.overridden
          ? `Du bearbeitest deine persönliche Überschreibung von „${preset.name}“. Andere Nutzer sehen weiterhin den mitgelieferten Stil.`
          : `„${preset.name}“ ist ein mitgelieferter Stil. Deine Änderungen werden nur für dich als persönliche Überschreibung gespeichert und lassen sich mit „Auf Standard zurücksetzen“ wieder verwerfen.`
        : "Eigener Stil – Änderungen gelten nur für dich.";
    setEditor({
      mode: "edit",
      preset,
      title: "Stil bearbeiten",
      submitLabel: "Speichern",
      notice,
      initial: valuesFromPreset(preset),
      basePresetId: null,
    });
  };

  const openDuplicate = (preset: ReflectionPresetView) => {
    setEditorError(null);
    setEditor({
      mode: "create",
      preset: null,
      title: "Stil duplizieren",
      submitLabel: "Stil erstellen",
      notice: `Neuer eigener Stil auf Basis von „${preset.name}“. Du kannst alle Felder vor dem Speichern anpassen.`,
      initial: {
        name: buildCopyName(preset.name),
        shortDescription: preset.shortDescription,
        methodPrompt: preset.methodPrompt,
        exampleQuestions: Array.isArray(preset.exampleQuestions)
          ? preset.exampleQuestions.slice(0, 3)
          : [],
      },
      basePresetId: preset.id,
    });
  };

  const closeEditor = () => {
    if (editorSavingRef.current) return;
    setEditor(null);
    setEditorError(null);
  };

  const handleEditorSubmit = async (values: ReflectionPresetEditorValues) => {
    if (!editor || editorSavingRef.current) return;
    setEditorSavingSafe(true);
    setEditorError(null);
    try {
      let next: ReflectionPresetList;
      if (editor.mode === "edit" && editor.preset) {
        next = await updateReflectionPreset(editor.preset.id, values);
      } else {
        next = await createReflectionPreset({
          ...values,
          ...(editor.basePresetId ? { basePresetId: editor.basePresetId } : {}),
        });
      }
      if (!mountedRef.current) return;
      setData(next);
      setEditor(null);
      setActionError(null);
      notify(editor.mode === "edit" ? "Gesprächsstil gespeichert" : "Gesprächsstil erstellt");
    } catch (err) {
      if (!mountedRef.current) return;
      setEditorError(getApiErrorMessage(err, SAVE_ERROR_FALLBACK));
      if (parseApiError(err, "").status === 404) void load(true);
    } finally {
      setEditorSavingSafe(false);
    }
  };

  const fetchPrompt = async (preset: ReflectionPresetView) => {
    const seq = ++promptSeqRef.current;
    setPromptState({ preset, prompt: null, loading: true, error: null });
    try {
      const result = await getReflectionPresetPrompt(preset.id);
      if (!mountedRef.current || seq !== promptSeqRef.current) return;
      setPromptState((current) =>
        current && current.preset.id === preset.id
          ? { ...current, prompt: result.prompt, loading: false, error: null }
          : current
      );
    } catch (err) {
      if (!mountedRef.current || seq !== promptSeqRef.current) return;
      setPromptState((current) =>
        current && current.preset.id === preset.id
          ? {
              ...current,
              loading: false,
              error: getApiErrorMessage(err, PROMPT_ERROR_FALLBACK),
            }
          : current
      );
    }
  };

  const openPrompt = (preset: ReflectionPresetView) => {
    setPromptOpen(true);
    void fetchPrompt(preset);
  };

  const closePrompt = () => {
    promptSeqRef.current += 1;
    // Der Zustand bleibt für die Schließ-Animation erhalten; erst der nächste
    // Aufruf von `openPrompt` ersetzt ihn.
    setPromptOpen(false);
  };

  const retryPrompt = () => {
    if (promptState) void fetchPrompt(promptState.preset);
  };

  const handleConfirmAction = async () => {
    if (!confirmState || pendingRef.current || editorSavingRef.current) return;
    const { kind, preset } = confirmState;
    setPendingSafe({ kind, id: preset.id });
    setActionError(null);
    try {
      const next =
        kind === "delete"
          ? await deleteReflectionPreset(preset.id)
          : await resetReflectionPreset(preset.id);
      if (!mountedRef.current) return;
      setData(next);
      setConfirmOpen(false);
      notify(
        kind === "delete"
          ? `Eigener Stil „${preset.name}“ gelöscht`
          : `„${preset.name}“ auf den mitgelieferten Standard zurückgesetzt`
      );
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(
        err,
        kind === "delete" ? DELETE_ERROR_FALLBACK : RESET_ERROR_FALLBACK
      );
      setConfirmOpen(false);
      setActionError(message);
      notify(message, "error");
      if (parseApiError(err, "").status === 404) void load(true);
    } finally {
      setPendingSafe(null);
    }
  };

  const builtins = data?.presets.filter((preset) => preset.kind === "builtin") ?? [];
  const customs = data?.presets.filter((preset) => preset.kind === "custom") ?? [];
  const defaultSelectValue =
    data && data.presets.some((preset) => preset.id === data.defaultPresetId)
      ? data.defaultPresetId
      : "";

  const renderPreset = (preset: ReflectionPresetView) => (
    <Paper key={preset.id} variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}>
      <Stack spacing={1.25}>
        <Box sx={{ minWidth: 0 }}>
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            flexWrap="wrap"
            alignItems="center"
            sx={{ rowGap: 0.75 }}
          >
            <Typography
              variant="subtitle1"
              component="h4"
              sx={{ fontWeight: 600, overflowWrap: "anywhere" }}
            >
              {preset.name}
            </Typography>
            <ReflectionPresetBadges preset={preset} />
          </Stack>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.5, overflowWrap: "anywhere" }}
          >
            {preset.shortDescription}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" alignItems="center">
          <Button
            size="small"
            variant="outlined"
            startIcon={<VisibilityIcon />}
            onClick={() => openPrompt(preset)}
            disabled={mutating}
          >
            Prompt ansehen
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<EditIcon />}
            onClick={() => openEdit(preset)}
            disabled={mutating}
          >
            Bearbeiten
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<ContentCopyIcon />}
            onClick={() => openDuplicate(preset)}
            disabled={mutating}
          >
            Duplizieren
          </Button>
          {preset.kind === "builtin" && preset.overridden && (
            <Button
              size="small"
              variant="outlined"
              color="warning"
              startIcon={<RestoreIcon />}
              onClick={() => {
                setConfirmState({ kind: "reset", preset });
                setConfirmOpen(true);
              }}
              disabled={mutating}
            >
              Auf Standard zurücksetzen
            </Button>
          )}
          {preset.kind === "custom" && (
            <Button
              size="small"
              variant="outlined"
              color="error"
              startIcon={<DeleteOutlineIcon />}
              onClick={() => {
                setConfirmState({ kind: "delete", preset });
                setConfirmOpen(true);
              }}
              disabled={mutating}
            >
              Löschen
            </Button>
          )}
        </Stack>
      </Stack>
    </Paper>
  );

  return (
    <>
      <Paper
        id="reflection-presets"
        component="section"
        aria-labelledby="reflection-presets-heading"
        sx={{ p: 3, mb: 3, scrollMarginTop: "84px" }}
        variant="outlined"
      >
        <Stack
          direction={{ xs: "column", sm: "row" }}
          justifyContent="space-between"
          alignItems={{ xs: "flex-start", sm: "center" }}
          spacing={1}
          sx={{ mb: 1 }}
        >
          <Typography id="reflection-presets-heading" variant="h6" component="h2">
            Reflexion &amp; Gesprächsstile
          </Typography>
          <Button
            size="small"
            variant="contained"
            startIcon={<AddIcon />}
            onClick={openCreate}
            disabled={mutating}
          >
            Neuer Stil
          </Button>
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Gesprächsstile bestimmen die Perspektive und die Arbeitsweise der Reflexion. Der
          Standardstil gilt für jedes neue Gespräch; innerhalb eines Gesprächs bleibt der gewählte
          Stil fixiert. Mitgelieferte Stile kannst du persönlich überschreiben und zurücksetzen,
          eigene Stile anlegen, bearbeiten, duplizieren oder löschen.
        </Typography>

        {loading && data && <LinearProgress aria-label="Gesprächsstile werden aktualisiert" sx={{ mb: 2, borderRadius: 1 }} />}

        {loadError && !data ? (
          <Alert
            severity="error"
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => void load()}
                disabled={loading}
                startIcon={loading ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        ) : loading && !data ? (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            role="status"
            aria-live="polite"
            sx={{ py: 2, color: "text.secondary" }}
          >
            <CircularProgress size={18} />
            <Typography variant="body2">Gesprächsstile werden geladen…</Typography>
          </Stack>
        ) : (
          <>
            {loadError && (
              <Alert
                severity="warning"
                sx={{ mb: 2 }}
                action={
                  <Button
                    color="inherit"
                    size="small"
                    onClick={() => void load()}
                    disabled={loading}
                  >
                    Erneut versuchen
                  </Button>
                }
              >
                {loadError}
              </Alert>
            )}
            {actionError && (
              <Alert severity="error" sx={{ mb: 2 }} onClose={() => setActionError(null)}>
                {actionError}
              </Alert>
            )}

            <Box sx={{ mb: 2.5 }}>
              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={1}
                alignItems={{ xs: "stretch", sm: "center" }}
                useFlexGap
              >
                <FormControl
                  size="small"
                  sx={{ flex: "1 1 280px", maxWidth: { sm: 420 } }}
                  disabled={!data || mutating}
                >
                  <InputLabel id="reflection-default-preset-label">
                    Standard-Gesprächsstil
                  </InputLabel>
                  <Select
                    labelId="reflection-default-preset-label"
                    id="reflection-default-preset-select"
                    label="Standard-Gesprächsstil"
                    value={defaultSelectValue}
                    displayEmpty
                    onChange={(event) => void handleDefaultChange(String(event.target.value))}
                    renderValue={(value) => {
                      const selected = data?.presets.find((preset) => preset.id === value);
                      return selected ? selected.name : "Kein Standardstil gewählt";
                    }}
                  >
                    {(data?.presets ?? []).map((preset) => (
                      <MenuItem key={preset.id} value={preset.id}>
                        {preset.name}
                        {preset.kind === "custom" ? " (eigener Stil)" : ""}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
                {pending?.kind === "default" && (
                  <Stack direction="row" spacing={0.75} alignItems="center" role="status" aria-live="polite">
                    <CircularProgress size={14} />
                    <Typography variant="caption" color="text.secondary">
                      Standard wird gespeichert…
                    </Typography>
                  </Stack>
                )}
              </Stack>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
                Gilt für jedes neue Gespräch in der Reflexion. Ein laufendes Gespräch behält seinen
                Stil; für einen anderen Stil startest du dort ein neues Gespräch.
              </Typography>
            </Box>

            {data && data.presets.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                Es sind keine Gesprächsstile verfügbar.
              </Typography>
            ) : (
              <Stack spacing={2.5}>
                <Box component="section" aria-labelledby="reflection-builtin-presets-heading">
                  <Typography
                    id="reflection-builtin-presets-heading"
                    variant="subtitle2"
                    color="text.secondary"
                    sx={{ mb: 1, letterSpacing: 0.2 }}
                  >
                    Mitgelieferte Stile
                  </Typography>
                  <Stack spacing={1.25}>{builtins.map(renderPreset)}</Stack>
                </Box>
                <Box component="section" aria-labelledby="reflection-custom-presets-heading">
                  <Typography
                    id="reflection-custom-presets-heading"
                    variant="subtitle2"
                    color="text.secondary"
                    sx={{ mb: 1, letterSpacing: 0.2 }}
                  >
                    Eigene Stile
                  </Typography>
                  {customs.length === 0 ? (
                    <Typography variant="body2" color="text.secondary">
                      Noch keine eigenen Stile. Mit „Neuer Stil“ legst du einen an, oder du
                      duplizierst einen mitgelieferten Stil als Ausgangspunkt.
                    </Typography>
                  ) : (
                    <Stack spacing={1.25}>{customs.map(renderPreset)}</Stack>
                  )}
                </Box>
              </Stack>
            )}
          </>
        )}
      </Paper>

      {editor && (
        <ReflectionPresetEditorDialog
          open
          title={editor.title}
          submitLabel={editor.submitLabel}
          notice={editor.notice}
          initial={editor.initial}
          saving={editorSaving}
          error={editorError}
          onClose={closeEditor}
          onSubmit={(values) => void handleEditorSubmit(values)}
        />
      )}

      <ReflectionPromptDialog
        open={promptOpen}
        presetName={promptState?.preset.name ?? ""}
        prompt={promptState?.prompt ?? null}
        loading={promptState?.loading ?? false}
        error={promptState?.error ?? null}
        onClose={closePrompt}
        onRetry={retryPrompt}
      />

      <Dialog
        open={confirmOpen}
        onClose={pending ? undefined : () => setConfirmOpen(false)}
        maxWidth="xs"
        fullWidth
        aria-labelledby="reflection-preset-confirm-title"
      >
        <DialogTitle id="reflection-preset-confirm-title">
          {confirmState?.kind === "delete" ? "Eigenen Stil löschen?" : "Auf Standard zurücksetzen?"}
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            {confirmState?.kind === "delete"
              ? `Der eigene Stil „${confirmState?.preset.name ?? ""}“ wird dauerhaft gelöscht.${
                  confirmState?.preset.isDefault
                    ? " Er ist aktuell als Standard gesetzt; danach gilt wieder der Standard der Reflexion."
                    : ""
                }`
              : `Die persönliche Überschreibung von „${confirmState?.preset.name ?? ""}“ wird verworfen. Es gilt wieder der mitgelieferte Stil.`}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmOpen(false)} disabled={pending !== null}>
            Abbrechen
          </Button>
          <Button
            variant="contained"
            color={confirmState?.kind === "delete" ? "error" : "warning"}
            onClick={() => void handleConfirmAction()}
            disabled={pending !== null}
            startIcon={pending ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {pending
              ? "Bitte warten…"
              : confirmState?.kind === "delete"
                ? "Löschen"
                : "Zurücksetzen"}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
