import { useState } from "react";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  FormControl,
  FormControlLabel,
  FormLabel,
  MenuItem,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  type EffectiveEntityView,
  type EntityType,
  type ManualEntityInput,
  type MergeEntityInput,
  type SplitEntityInput,
} from "../../api/entitiesApi";
import { formatConfidence, normalizeEntityLabel } from "./entitiesShared";

/* -------------------------------------------------------------------------- */
/* Umbenennen                                                                  */
/* -------------------------------------------------------------------------- */

interface RenameEntityDialogProps {
  entity: EffectiveEntityView;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (name: string) => void;
}

export function RenameEntityDialog({
  entity,
  busy,
  error,
  onClose,
  onSubmit,
}: RenameEntityDialogProps) {
  const [name, setName] = useState(entity.name);
  const trimmed = name.trim();
  const invalid = trimmed.length < 2 || trimmed.length > 60;
  const dirty = trimmed !== entity.name;

  const submit = () => {
    if (busy || invalid || !dirty) return;
    onSubmit(trimmed);
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={onClose}
      aria-labelledby="entity-rename-dialog-title"
    >
      <DialogTitle id="entity-rename-dialog-title">Entität umbenennen</DialogTitle>
      <DialogContent>
        <DialogContentText>
          Der neue Name gilt für Entitätenliste, Wiki und künftige Zuordnungen. Der bisherige Name
          bleibt als Alias erhalten.
        </DialogContentText>
        <TextField
          autoFocus
          fullWidth
          margin="dense"
          label="Neuer Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
          error={trimmed.length > 0 && invalid}
          helperText={
            trimmed.length === 0
              ? "Name darf nicht leer sein."
              : invalid
                ? "Name muss 2–60 Zeichen lang sein."
                : "Der bisherige Name bleibt als Alias erhalten."
          }
          inputProps={{ maxLength: 60 }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            }
          }}
          sx={{ mt: 1.5 }}
        />
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={submit}
          loading={busy}
          disabled={busy || invalid || !dirty}
        >
          Umbenennen
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Typ ändern                                                                  */
/* -------------------------------------------------------------------------- */

interface ChangeEntityTypeDialogProps {
  entity: EffectiveEntityView;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (type: EntityType) => void;
}

export function ChangeEntityTypeDialog({
  entity,
  busy,
  error,
  onClose,
  onSubmit,
}: ChangeEntityTypeDialogProps) {
  const [type, setType] = useState<EntityType>(entity.type);
  const locked = entity.explicit;
  const submit = () => {
    if (busy || locked || type === entity.type) return;
    onSubmit(type);
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={onClose}
      aria-labelledby="entity-type-dialog-title"
    >
      <DialogTitle id="entity-type-dialog-title">Typ ändern</DialogTitle>
      <DialogContent>
        <DialogContentText>
          Der neue Typ gilt für die Entität und ihre Quellen. Nur Entitäten desselben Typs können
          zusammengeführt werden.
        </DialogContentText>
        {locked && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            Explizit markierte Entitäten haben einen festen Typ. Er ergibt sich aus dem Raw-Marker
            und kann hier nicht geändert werden.
          </Alert>
        )}
        <FormControl component="fieldset" sx={{ mt: 1.5 }} disabled={busy || locked}>
          <FormLabel component="legend">Neuer Typ</FormLabel>
          <RadioGroup
            value={type}
            onChange={(event) => setType(event.target.value as EntityType)}
            sx={{ mt: 0.5 }}
          >
            {ENTITY_TYPES.map((candidate) => (
              <FormControlLabel
                key={candidate}
                value={candidate}
                control={<Radio size="small" />}
                label={ENTITY_TYPE_LABELS[candidate]}
              />
            ))}
          </RadioGroup>
        </FormControl>
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={submit}
          loading={busy}
          disabled={busy || locked || type === entity.type}
        >
          Typ ändern
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Zusammenführen                                                              */
/* -------------------------------------------------------------------------- */

interface MergeEntityDialogProps {
  entity: EffectiveEntityView;
  candidates: EffectiveEntityView[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: MergeEntityInput) => void;
}

export function MergeEntityDialog({
  entity,
  candidates,
  busy,
  error,
  onClose,
  onSubmit,
}: MergeEntityDialogProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [name, setName] = useState(entity.name);
  const trimmedName = name.trim();
  const nameInvalid =
    trimmedName.length > 0 && (trimmedName.length < 2 || trimmedName.length > 60);

  const toggle = (id: string) => {
    if (busy) return;
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = () => {
    if (busy || selectedIds.size === 0 || nameInvalid) return;
    const payload: MergeEntityInput = { sourceIds: [...selectedIds] };
    if (trimmedName.length > 0 && trimmedName !== entity.name) payload.name = trimmedName;
    onSubmit(payload);
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={onClose}
      aria-labelledby="entity-merge-dialog-title"
    >
      <DialogTitle id="entity-merge-dialog-title">
        „{entity.name}“ zusammenführen
      </DialogTitle>
      <DialogContent>
        <DialogContentText>
          Wähle die Entitäten desselben Typs, die in „{entity.name}“ aufgehen sollen. Die aktuelle
          Entität bleibt kanonisch.
        </DialogContentText>
        <Alert severity="info" variant="outlined" sx={{ mt: 1.5 }}>
          Die ausgewählten Einträge verschwinden aus der Liste; ihre Namen und Aliase werden zu
          Aliasen von „{entity.name}“. Raw-Quellen werden nicht verändert. Explizite Marker werden
          nur auf deine ausdrückliche Entscheidung hin zusammengeführt.
        </Alert>

        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="space-between"
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 2, mb: 0.5 }}
        >
          <Typography variant="subtitle2" fontWeight={600}>
            Weitere Entitäten desselben Typs ({candidates.length})
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {selectedIds.size} ausgewählt
          </Typography>
        </Stack>
        {candidates.length === 0 ? (
          <Alert severity="info" sx={{ mt: 0.5 }}>
            Keine weiteren Entitäten desselben Typs vorhanden.
          </Alert>
        ) : (
          <Box
            sx={{
              mt: 0.5,
              maxHeight: 260,
              overflowY: "auto",
              border: 1,
              borderColor: "divider",
              borderRadius: 1.5,
            }}
          >
            <Stack divider={<Divider flexItem />}>
              {candidates.map((candidate) => {
                const checked = selectedIds.has(candidate.id);
                return (
                  <FormControlLabel
                    key={candidate.id}
                    control={
                      <Checkbox
                        size="small"
                        checked={checked}
                        onChange={() => toggle(candidate.id)}
                        disabled={busy}
                      />
                    }
                    label={
                      <Box sx={{ py: 0.75 }}>
                        <Stack
                          direction="row"
                          spacing={0.75}
                          alignItems="center"
                          flexWrap="wrap"
                          useFlexGap
                        >
                          <Typography variant="body2" fontWeight={600}>
                            {candidate.name}
                          </Typography>
                          <Chip
                            size="small"
                            variant="outlined"
                            label={ENTITY_TYPE_LABELS[candidate.type]}
                          />
                          {candidate.explicit && (
                            <Chip
                              size="small"
                              color="info"
                              variant="outlined"
                              label="Explizit"
                            />
                          )}
                          {candidate.ai && (
                            <Chip
                              size="small"
                              color="primary"
                              variant="outlined"
                              label="KI-erkannt"
                            />
                          )}
                          <Typography variant="caption" color="text.secondary">
                            {candidate.confidence != null
                              ? formatConfidence(candidate.confidence)
                              : "ohne KI-Wert"}{" "}
                            · {candidate.count}{" "}
                            {candidate.count === 1 ? "Quelle" : "Quellen"}
                          </Typography>
                        </Stack>
                        {candidate.aliases.length > 0 && (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            display="block"
                            sx={{ mt: 0.25, overflowWrap: "anywhere" }}
                          >
                            Aliase: {candidate.aliases.join(", ")}
                          </Typography>
                        )}
                      </Box>
                    }
                    sx={{
                      alignItems: "flex-start",
                      m: 0,
                      px: 1.25,
                      py: 0.25,
                      width: "100%",
                    }}
                  />
                );
              })}
            </Stack>
          </Box>
        )}

        <TextField
          id="entity-merge-name"
          label="Kanonischer Name (optional)"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
          fullWidth
          size="small"
          error={nameInvalid}
          helperText={
            nameInvalid
              ? "Der Name muss 2–60 Zeichen lang sein oder leer bleiben."
              : trimmedName.length === 0
                ? `Leer lassen, um „${entity.name}“ zu behalten.`
                : "Der bisherige Name bleibt als Alias erhalten."
          }
          inputProps={{ maxLength: 60 }}
          sx={{ mt: 2 }}
        />
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={submit}
          loading={busy}
          disabled={busy || selectedIds.size === 0 || nameInvalid}
        >
          Zusammenführen
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Trennen                                                                     */
/* -------------------------------------------------------------------------- */

interface SplitEntityDialogProps {
  entity: EffectiveEntityView;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: SplitEntityInput) => void;
}

export function SplitEntityDialog({
  entity,
  busy,
  error,
  onClose,
  onSubmit,
}: SplitEntityDialogProps) {
  const canonicalNormalized = normalizeEntityLabel(entity.name);
  const aliases = entity.aliases.filter(
    (alias) => normalizeEntityLabel(alias) !== canonicalNormalized
  );
  const sourcesWithMentions = entity.sources.filter((source) => source.mentions.length > 0);
  const [choice, setChoice] = useState<string | null>(null);
  const hasOptions = aliases.length > 0 || sourcesWithMentions.length > 0;

  const submit = () => {
    if (busy || !choice) return;
    if (choice.startsWith("path:")) {
      onSubmit({ rawPath: choice.slice("path:".length) });
    } else if (choice.startsWith("label:")) {
      onSubmit({ label: choice.slice("label:".length) });
    }
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={onClose}
      aria-labelledby="entity-split-dialog-title"
    >
      <DialogTitle id="entity-split-dialog-title">„{entity.name}“ trennen</DialogTitle>
      <DialogContent>
        <DialogContentText>
          Wähle einen Alias oder eine Quelle mit KI-Erwähnungen, der bzw. die als eigene Entität
          abgetrennt werden soll. Der aktuelle Eintrag behält Name und Typ; Raw-Quellen werden nicht
          verändert.
        </DialogContentText>

        {!hasOptions ? (
          <Alert severity="info" sx={{ mt: 1.5 }}>
            Keine trennbaren Aliase oder KI-Quellen vorhanden. Aliase entstehen z. B. durch
            Zusammenführen, KI-Quellen durch die Entitätserkennung.
          </Alert>
        ) : (
          <RadioGroup
            value={choice ?? ""}
            onChange={(event) => setChoice(event.target.value)}
            sx={{ mt: 0.5 }}
          >
            {aliases.length > 0 && (
              <>
                <Typography variant="subtitle2" fontWeight={600} sx={{ mt: 1.5, mb: 0.25 }}>
                  Alias trennen ({aliases.length})
                </Typography>
                {aliases.map((alias) => (
                  <FormControlLabel
                    key={`label:${alias}`}
                    value={`label:${alias}`}
                    control={<Radio size="small" />}
                    label={`„${alias}“`}
                    disabled={busy}
                  />
                ))}
              </>
            )}
            {sourcesWithMentions.length > 0 && (
              <>
                <Typography variant="subtitle2" fontWeight={600} sx={{ mt: 1.5, mb: 0.25 }}>
                  Quelle trennen ({sourcesWithMentions.length})
                </Typography>
                {sourcesWithMentions.map((source) => (
                  <FormControlLabel
                    key={`path:${source.path}`}
                    value={`path:${source.path}`}
                    control={<Radio size="small" />}
                    disabled={busy}
                    label={
                      <Box sx={{ py: 0.25 }}>
                        <Typography variant="body2">
                          {source.title || "Quelle ohne Titel"}
                        </Typography>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          component="div"
                          sx={{
                            fontFamily:
                              "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                            overflowWrap: "anywhere",
                          }}
                        >
                          {source.path}
                        </Typography>
                        <Typography variant="caption" color="text.secondary" component="div">
                          {source.mentions.length} KI-Erwähnung
                          {source.mentions.length === 1 ? "" : "en"} ·{" "}
                          {formatConfidence(
                            Math.max(...source.mentions.map((mention) => mention.confidence))
                          )}
                          {source.explicit ? " · Quelle auch explizit" : ""}
                        </Typography>
                      </Box>
                    }
                    sx={{ alignItems: "flex-start", py: 0.5 }}
                  />
                ))}
              </>
            )}
          </RadioGroup>
        )}

        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={submit}
          loading={busy}
          disabled={busy || !choice}
        >
          Trennen
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Entfernen                                                                   */
/* -------------------------------------------------------------------------- */

interface RemoveEntityDialogProps {
  entity: EffectiveEntityView;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export function RemoveEntityDialog({
  entity,
  busy,
  error,
  onClose,
  onConfirm,
}: RemoveEntityDialogProps) {
  const locked = entity.explicit;

  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={onClose}
      aria-labelledby="entity-remove-dialog-title"
    >
      <DialogTitle id="entity-remove-dialog-title">
        Entität „{entity.name}“ entfernen?
      </DialogTitle>
      <DialogContent>
        <DialogContentText>
          Die Entität wird aus der Registry entfernt und aus der Entitätenliste ausgeblendet.
          Raw-Quellen und explizite Marker werden nicht verändert.
        </DialogContentText>
        {locked ? (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            Explizit markierte Entitäten können nicht entfernt werden. Nutze stattdessen
            „Ignorieren“.
          </Alert>
        ) : (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            KI-erkannte Entitäten können bei einer späteren Analyse erneut erscheinen, wenn die
            Quellen weiterhin Treffer liefern. Wenn du sie dauerhaft ausblenden möchtest, nutze
            stattdessen „Ignorieren“.
          </Alert>
        )}
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          color="error"
          onClick={onConfirm}
          loading={busy}
          disabled={busy || locked}
        >
          Entfernen
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Manuell hinzufügen                                                          */
/* -------------------------------------------------------------------------- */

interface ManualEntityDialogProps {
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: ManualEntityInput) => void;
}

export function ManualEntityDialog({
  busy,
  error,
  onClose,
  onSubmit,
}: ManualEntityDialogProps) {
  const [name, setName] = useState("");
  const [type, setType] = useState<EntityType>("person");
  const [aliasesText, setAliasesText] = useState("");

  const trimmedName = name.trim();
  const nameInvalid = trimmedName.length < 2 || trimmedName.length > 60;
  const rawAliases = aliasesText
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const invalidAlias =
    rawAliases.find((alias) => alias.length < 2 || alias.length > 60) ?? null;
  const tooManyAliases = rawAliases.length > 30;
  const aliasesError = invalidAlias
    ? `Alias „${invalidAlias}“ ist ungültig – Aliase müssen 2–60 Zeichen lang sein.`
    : tooManyAliases
      ? "Höchstens 30 Aliase pro Entität."
      : null;
  const canSubmit = !busy && !nameInvalid && !aliasesError;

  const submit = () => {
    if (!canSubmit) return;
    const seen = new Set<string>([normalizeEntityLabel(trimmedName)]);
    const aliases: string[] = [];
    for (const alias of rawAliases) {
      const key = normalizeEntityLabel(alias);
      if (seen.has(key)) continue;
      seen.add(key);
      aliases.push(alias);
    }
    onSubmit({
      name: trimmedName,
      type,
      ...(aliases.length > 0 ? { aliases } : {}),
    });
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={onClose}
      aria-labelledby="entity-manual-dialog-title"
    >
      <DialogTitle id="entity-manual-dialog-title">Manuelle Entität hinzufügen</DialogTitle>
      <DialogContent>
        <Alert severity="info" variant="outlined" sx={{ mb: 0.5 }}>
          <strong>Manuell angelegt – keine KI-Erkennung.</strong> Diese Entität stammt nicht aus
          der KI-Entitätserkennung. Sie erscheint mit dem Badge „Manuell“ und bleibt auch sichtbar,
          wenn die KI-Entitätserkennung ausgeschaltet ist.
        </Alert>
        <TextField
          autoFocus
          fullWidth
          margin="dense"
          label="Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
          error={name.trim().length > 0 && nameInvalid}
          helperText={
            trimmedName.length === 0
              ? "Name darf nicht leer sein."
              : nameInvalid
                ? "Name muss 2–60 Zeichen lang sein."
                : "Wird als kanonischer Name verwendet."
          }
          inputProps={{ maxLength: 60 }}
          sx={{ mt: 1.5 }}
        />
        <TextField
          select
          fullWidth
          margin="dense"
          label="Typ"
          value={type}
          onChange={(event) => setType(event.target.value as EntityType)}
          disabled={busy}
          helperText="Der Typ kann später geändert werden (außer bei expliziten Markern)."
        >
          {ENTITY_TYPES.map((candidate) => (
            <MenuItem key={candidate} value={candidate}>
              {ENTITY_TYPE_LABELS[candidate]}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          fullWidth
          margin="dense"
          multiline
          minRows={2}
          maxRows={4}
          label="Aliase (optional)"
          placeholder="z. B. Conny, Cornelia M."
          value={aliasesText}
          onChange={(event) => setAliasesText(event.target.value)}
          disabled={busy}
          error={Boolean(aliasesError)}
          helperText={
            aliasesError ??
            "Kommagetrennt oder je Zeile; jeder Alias 2–60 Zeichen, höchstens 30. Doppelte und der Name selbst werden ignoriert."
          }
        />
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={submit}
          loading={busy}
          disabled={!canSubmit}
        >
          Manuell anlegen
        </Button>
      </DialogActions>
    </Dialog>
  );
}
