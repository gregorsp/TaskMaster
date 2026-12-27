import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  FormControl,
  FormHelperText,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Typography,
} from "@mui/material";
import {
  Refresh as RefreshIcon,
  WarningAmber as WarningIcon,
} from "@mui/icons-material";
import type { AiProvider } from "../../api/authApi";
import {
  getAiModelsErrorMessage,
  getProviderModels,
  updateProviderModels,
  type ModelOption,
  type ProviderModelList,
} from "../../api/aiModelsApi";
import { useNotify } from "../../context/NotifyContext";
import { formatDateTime } from "../../utils/format";

/** Sentinel der Auswahl „Automatisch/Empfehlung“ – wird als `null` gespeichert. */
const AUTO_VALUE = "__standard__";
type ModelField = "model" | "toolModel";
type SelectionDrafts = Record<ModelField, string>;

/** Leitet die Dropdown-Auswahl aus der Serverantwort ab. */
function selectionValue(list: ProviderModelList, field: ModelField): string {
  const selected = field === "model" ? list.selected.model : list.selected.toolModel;
  const explicit = field === "model" ? list.selected.modelExplicit : list.selected.toolModelExplicit;
  const available = field === "model" ? list.selected.modelAvailable : list.selected.toolModelAvailable;
  const recommended = field === "model" ? list.recommendedModel : list.recommendedToolModel;
  if (explicit) {
    // Ein nicht mehr verfügbares gespeichertes Modell wird nie still ersetzt.
    return available && selected ? selected : "";
  }
  return recommended ? AUTO_VALUE : "";
}

function buildDrafts(list: ProviderModelList): SelectionDrafts {
  return {
    model: selectionValue(list, "model"),
    toolModel: selectionValue(list, "toolModel"),
  };
}

function recommendedOption(
  list: ProviderModelList,
  field: ModelField
): ModelOption | undefined {
  const id = field === "model" ? list.recommendedModel : list.recommendedToolModel;
  return id ? list.models.find((option) => option.id === id) : undefined;
}

interface AiModelSelectorProps {
  provider: AiProvider;
  providerName: string;
  hasKey: boolean;
  /** Wird nach erfolgreichem Speichern aufgerufen (z. B. um den Entitäts-Status zu aktualisieren). */
  onPreferencesChanged?: () => void;
}

/**
 * Globale Modellwahl je Anbieter: ein Textmodell für Task-KI, Reflexion und
 * KI-Entitätserkennung sowie ein Tool-Modell für den Task-Agent. Die Listen
 * kommen dynamisch vom Server; gespeicherte, nicht mehr verfügbare Modelle
 * werden sichtbar gemeldet und nie still ersetzt.
 */
export function AiModelSelector({
  provider,
  providerName,
  hasKey,
  onPreferencesChanged,
}: AiModelSelectorProps) {
  const notify = useNotify();

  const [list, setList] = useState<ProviderModelList | null>(null);
  const [drafts, setDrafts] = useState<SelectionDrafts>({ model: "", toolModel: "" });
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [savingField, setSavingField] = useState<ModelField | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const inFlightIdRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyList = useCallback((next: ProviderModelList) => {
    setList(next);
    setDrafts(buildDrafts(next));
  }, []);

  const loadModels = useCallback(
    async (refresh: boolean) => {
      if (inFlightIdRef.current !== null) return;
      const requestId = ++requestIdRef.current;
      inFlightIdRef.current = requestId;
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      try {
        const next = await getProviderModels(provider, { refresh });
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        applyList(next);
        setSaveError(null);
      } catch (err) {
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        setLoadError(
          getAiModelsErrorMessage(err, "Modellliste konnte nicht geladen werden.")
        );
      } finally {
        if (inFlightIdRef.current === requestId) inFlightIdRef.current = null;
        if (mountedRef.current && requestId === requestIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [applyList, provider]
  );

  // Pro Anbieter nur einmal laden, sobald ein Schlüssel vorhanden ist. Ohne
  // Schlüssel gibt es keinen Request; Aktualisieren fragt nur auf Klick neu ab.
  useEffect(() => {
    if (!hasKey) {
      requestIdRef.current += 1;
      inFlightIdRef.current = null;
      setList(null);
      setDrafts({ model: "", toolModel: "" });
      setLoading(false);
      setRefreshing(false);
      setLoadError(null);
      setSaveError(null);
      return;
    }
    if (!list && inFlightIdRef.current === null) {
      void loadModels(false);
    }
  }, [hasKey, list, loadModels]);

  const saveSelection = async (field: ModelField, value: string) => {
    if (!list || !hasKey || savingField !== null || loading || refreshing) return;
    if (!value || value === drafts[field]) return;
    const previousDrafts = drafts;
    const payload = value === AUTO_VALUE ? null : value;
    setDrafts((prev) => ({ ...prev, [field]: value }));
    setSavingField(field);
    setSaveError(null);
    try {
      const next = await updateProviderModels(
        provider,
        field === "model" ? { model: payload } : { toolModel: payload }
      );
      if (!mountedRef.current) return;
      applyList(next);
      setLoadError(null);
      notify(
        field === "model" ? "Globales Modell gespeichert" : "Tool-Modell gespeichert",
        "success"
      );
      onPreferencesChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setDrafts(previousDrafts);
      const message = getAiModelsErrorMessage(
        err,
        "Modellwahl konnte nicht gespeichert werden."
      );
      setSaveError(message);
      notify(message, "error");
    } finally {
      if (mountedRef.current) setSavingField(null);
    }
  };

  const handleSelection = (field: ModelField, value: string) => {
    void saveSelection(field, value);
  };

  const controlsDisabled =
    loading || refreshing || savingField !== null || !hasKey || !list;

  const renderOption = (option: ModelOption, field: ModelField) => {
    const isTool = field === "toolModel" && Boolean(list?.toolModelRestricted);
    const toolBlocked = isTool && !option.toolCapable;
    const selectable = option.selectable && !toolBlocked;
    const reasons: string[] = [];
    if (!option.selectable) {
      reasons.push(option.reason ?? `Nicht wählbar (Status: ${option.status})`);
    }
    if (toolBlocked) reasons.push("nicht tool-fähig");
    return (
      <MenuItem key={option.id} value={option.id} disabled={!selectable}>
        <Stack
          direction="row"
          spacing={0.75}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ width: "100%" }}
        >
          <Typography variant="body2" component="span" sx={{ overflowWrap: "anywhere" }}>
            {option.label}
          </Typography>
          {option.label !== option.id && (
            <Typography variant="caption" color="text.secondary" component="span">
              {option.id}
            </Typography>
          )}
          {option.recommendation === "recommended" && (
            <Chip size="small" color="primary" variant="outlined" label="Empfohlen" />
          )}
          {option.recommendation === "alternative" && (
            <Chip size="small" color="info" variant="outlined" label="Alternative" />
          )}
          {isTool && option.toolCapable && (
            <Chip size="small" color="success" variant="outlined" label="Tool-fähig" />
          )}
          {!option.selectable && option.status && option.status !== "ready" && (
            <Chip size="small" variant="outlined" label={`Status: ${option.status}`} />
          )}
          {reasons.length > 0 && (
            <Typography variant="caption" color="error.main" component="span">
              {reasons.join(" · ")}
            </Typography>
          )}
        </Stack>
      </MenuItem>
    );
  };

  const renderSelection = (field: ModelField) => (value: string) => {
    if (!list) return "";
    if (value === AUTO_VALUE) {
      const rec = recommendedOption(list, field);
      return rec ? `Automatisch – Empfehlung: ${rec.label}` : "Automatisch (Empfehlung)";
    }
    if (!value) return "Bitte Modell wählen…";
    const option = list.models.find((candidate) => candidate.id === value);
    if (!option) return value;
    if (option.recommendation === "recommended") return `${option.label} · Empfohlen`;
    if (option.recommendation === "alternative") return `${option.label} · Alternative`;
    return option.label;
  };

  const renderAutoItem = (field: ModelField) => {
    if (!list) return null;
    const rec = recommendedOption(list, field);
    if (!rec) return null;
    return (
      <MenuItem value={AUTO_VALUE}>
        <Stack
          direction="row"
          spacing={0.75}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ width: "100%" }}
        >
          <Typography variant="body2" component="span">
            Automatisch (Empfehlung)
          </Typography>
          <Typography variant="caption" color="text.secondary" component="span">
            {rec.label}
          </Typography>
          <Chip size="small" color="primary" variant="outlined" label="Empfohlen" />
        </Stack>
      </MenuItem>
    );
  };

  let content: ReactNode;
  if (!hasKey) {
    content = (
      <Typography variant="body2" color="text.secondary">
        Key hinterlegen, um Modelle zu laden.
      </Typography>
    );
  } else if (list && !list.hasKey) {
    // Schlüssel wurde z. B. in einer anderen Sitzung entfernt.
    content = (
      <Typography variant="body2" color="text.secondary">
        Key hinterlegen, um Modelle zu laden.
      </Typography>
    );
  } else if (!list) {
    content = loading ? (
      <Stack direction="row" spacing={1.25} alignItems="center">
        <CircularProgress size={16} aria-label={`Modellliste für ${providerName} wird geladen`} />
        <Typography variant="body2" color="text.secondary">
          Modellliste wird geladen…
        </Typography>
      </Stack>
    ) : loadError ? (
      <Alert
        severity="error"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              void loadModels(false);
            }}
            disabled={loading}
          >
            Erneut versuchen
          </Button>
        }
      >
        {loadError}
      </Alert>
    ) : (
      <Typography variant="body2" color="text.secondary">
        Modellliste wird geladen…
      </Typography>
    );
  } else {
    const modelUnavailable = list.selected.modelExplicit && !list.selected.modelAvailable;
    const toolUnavailable =
      list.selected.toolModelExplicit && !list.selected.toolModelAvailable;
    const noModelRecommendation = !list.selected.modelExplicit && !list.recommendedModel;
    const noToolRecommendation =
      !list.selected.toolModelExplicit && !list.recommendedToolModel;
    const modelStorageName = list.preferences.model ?? list.selected.model ?? "–";
    const toolStorageName = list.preferences.toolModel ?? list.selected.toolModel ?? "–";

    const selectedOption = (field: ModelField): ModelOption | undefined => {
      const value = drafts[field];
      if (value === AUTO_VALUE) return recommendedOption(list, field);
      if (!value) return undefined;
      return list.models.find((option) => option.id === value);
    };
    const modelWarning = selectedOption("model")?.warning;
    const toolWarning = selectedOption("toolModel")?.warning;

    content = (
      <>
        {loadError && (
          <Alert
            severity="error"
            sx={{ mb: 1.5 }}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  void loadModels(true);
                }}
                disabled={loading || refreshing}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        )}

        {list.models.length === 0 ? (
          <Alert severity="warning" sx={{ mb: 1.5 }}>
            Der Anbieter hat aktuell keine nutzbaren Textmodelle gemeldet. Prüfe den
            Schlüssel oder aktualisiere die Modellliste.
          </Alert>
        ) : (
          <>
            {modelUnavailable && (
              <Alert severity="warning" sx={{ mb: 1.5 }}>
                Das gespeicherte globale Modell „{modelStorageName}“ ist beim Anbieter
                nicht mehr verfügbar. Bitte wähle ein Modell – es gibt keinen stillen
                Fallback.
              </Alert>
            )}
            {!modelUnavailable && noModelRecommendation && (
              <Alert severity="warning" sx={{ mb: 1.5 }}>
                Kein empfohlenes Modell verfügbar. Bitte wähle ein Modell, bevor du
                Textfunktionen oder die Entitätserkennung nutzt.
              </Alert>
            )}
            {toolUnavailable && (
              <Alert severity="warning" sx={{ mb: 1.5 }}>
                Das gespeicherte Tool-Modell „{toolStorageName}“ ist nicht mehr verfügbar
                oder unterstützt keine Werkzeugaufrufe. Bitte wähle ein Tool-Modell – es
                gibt keinen stillen Fallback.
              </Alert>
            )}
            {!toolUnavailable && noToolRecommendation && (
              <Alert severity="warning" sx={{ mb: 1.5 }}>
                Kein empfohlenes Tool-Modell verfügbar. Bitte wähle ein Tool-Modell für
                den Task-Agent, bevor du ihn nutzt.
              </Alert>
            )}

            <Box
              sx={{
                display: "grid",
                gap: 2,
                gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" },
              }}
            >
              <FormControl size="small" fullWidth disabled={controlsDisabled}>
                <InputLabel id={`ai-model-${provider}-global-label`}>
                  Globales Modell
                </InputLabel>
                <Select
                  labelId={`ai-model-${provider}-global-label`}
                  id={`ai-model-${provider}-global`}
                  label="Globales Modell"
                  value={drafts.model}
                  displayEmpty
                  onChange={(event) => handleSelection("model", event.target.value)}
                  renderValue={renderSelection("model")}
                >
                  {renderAutoItem("model")}
                  {list.models.map((option) => renderOption(option, "model"))}
                </Select>
                <FormHelperText>
                  Gilt für Task-KI, Reflexion und KI-Entitätserkennung. Ohne explizite Wahl
                  gilt für Task-KI/Reflexion die bisherige Aufgaben-Zuordnung; die
                  Entitätserkennung nutzt die Empfehlung.
                </FormHelperText>
              </FormControl>

              <FormControl size="small" fullWidth disabled={controlsDisabled}>
                <InputLabel id={`ai-model-${provider}-tool-label`}>
                  Tool-Modell (Task-Agent)
                </InputLabel>
                <Select
                  labelId={`ai-model-${provider}-tool-label`}
                  id={`ai-model-${provider}-tool`}
                  label="Tool-Modell (Task-Agent)"
                  value={drafts.toolModel}
                  displayEmpty
                  onChange={(event) => handleSelection("toolModel", event.target.value)}
                  renderValue={renderSelection("toolModel")}
                >
                  {renderAutoItem("toolModel")}
                  {list.models.map((option) => renderOption(option, "toolModel"))}
                </Select>
                <FormHelperText>
                  {list.toolModelRestricted
                    ? "Nur tool-fähige GWDG-Modelle sind für den Task-Agent wählbar."
                    : "Nur für den Task-Agent. Alle Modelle sind wählbar; die Tool-Fähigkeit prüft der Anbieter beim Aufruf."}{" "}
                  Ohne explizite Wahl nutzt der Agent die Empfehlung.
                </FormHelperText>
              </FormControl>
            </Box>

            {savingField !== null && (
              <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }}>
                <CircularProgress size={14} aria-label="Modellwahl wird gespeichert" />
                <Typography variant="caption" color="text.secondary">
                  Modellwahl wird gespeichert…
                </Typography>
              </Stack>
            )}
            {modelWarning && (
              <Alert severity="warning" variant="outlined" sx={{ mt: 1.5 }}>
                Hinweis zum globalen Modell: {modelWarning}
              </Alert>
            )}
            {toolWarning && toolWarning !== modelWarning && (
              <Alert severity="warning" variant="outlined" sx={{ mt: 1.5 }}>
                Hinweis zum Tool-Modell: {toolWarning}
              </Alert>
            )}
          </>
        )}

        {saveError && (
          <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setSaveError(null)}>
            {saveError}
          </Alert>
        )}
      </>
    );
  }

  return (
    <Box>
      <Divider sx={{ my: 1.75 }} />
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        justifyContent="space-between"
        flexWrap="wrap"
        useFlexGap
        sx={{ mb: 0.75 }}
      >
        <Typography variant="subtitle2" fontWeight={600}>
          Modelle
        </Typography>
        {hasKey && (
          <Button
            size="small"
            variant="outlined"
            startIcon={
              refreshing ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />
            }
            onClick={() => {
              void loadModels(true);
            }}
            disabled={loading || refreshing || savingField !== null}
            aria-label={`Modellliste für ${providerName} beim Anbieter aktualisieren`}
          >
            Aktualisieren
          </Button>
        )}
      </Stack>

      {list && hasKey && list.hasKey && (
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mb: 1 }}
        >
          <Typography variant="caption" color="text.secondary">
            Stand: {formatDateTime(list.fetchedAt)} · {list.models.length}{" "}
            {list.models.length === 1 ? "Modell" : "Modelle"}
          </Typography>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: "inline-flex", alignItems: "center", gap: 0.5 }}
          >
            <WarningIcon sx={{ fontSize: 14 }} />
            Es gibt keinen stillen Fallback. Eine Modelländerung startet keine automatische
            Neuanalyse.
          </Typography>
        </Stack>
      )}

      {content}
    </Box>
  );
}
