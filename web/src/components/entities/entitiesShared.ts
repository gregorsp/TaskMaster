import type {
  EffectiveEntityView,
  EntityQuestionDto,
  EntityQuestionKind,
} from "../../api/entitiesApi";

/** Kurze Bezeichnung der Fragearten für Karten und Filter. */
export const QUESTION_KIND_LABELS: Record<EntityQuestionKind, string> = {
  merge: "Zusammenführung",
  type: "Typ klären",
  vague: "Vager Kandidat",
};

const SOURCE_KIND_LABELS: Record<string, string> = {
  note: "Notiz",
  journal_entry: "Tagebucheintrag",
  journal_answer: "Tagebuch-Antwort",
  meditation: "Meditation",
  reflection: "Reflexion",
  document: "Dokument",
  audio: "Audio",
  transcript: "Transkript",
  wiki_index: "Wiki-Index",
  wiki_page: "Wiki-Seite",
  wiki_log: "Wiki-Protokoll",
  wiki_purpose: "Wiki-Zweck",
};

export function formatSourceKind(kind: string | null | undefined): string {
  if (!kind) return "Quelle";
  return SOURCE_KIND_LABELS[kind] ?? kind;
}

/** Gleiche Normalisierung wie serverseitig (Unicode-NFC, Kleinbuchstaben, einfache Leerzeichen). */
export function normalizeEntityLabel(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Konfidenz ist eine 0–100-Selbsteinschätzung des Modells (nicht kalibriert). */
export function formatConfidence(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "–";
  return `${Math.round(value)} %`;
}

export function compareEntitiesByConfidence(
  a: EffectiveEntityView,
  b: EffectiveEntityView
): number {
  return (
    (b.confidence ?? -1) - (a.confidence ?? -1) ||
    b.count - a.count ||
    a.name.localeCompare(b.name, "de") ||
    a.id.localeCompare(b.id)
  );
}

export function sortEntitiesByConfidence(
  entities: EffectiveEntityView[]
): EffectiveEntityView[] {
  return [...entities].sort(compareEntitiesByConfidence);
}

export function compareQuestionsByConfidence(
  a: EntityQuestionDto,
  b: EntityQuestionDto
): number {
  return (
    b.confidence - a.confidence ||
    a.surface.localeCompare(b.surface, "de") ||
    a.id.localeCompare(b.id)
  );
}

export function sortQuestionsByConfidence(
  questions: EntityQuestionDto[]
): EntityQuestionDto[] {
  return [...questions].sort(compareQuestionsByConfidence);
}

/** Alle Labels, die aus expliziten Markern stammen – für Hinweise bei Zusammenführungs-Fragen. */
export function buildExplicitLabelSet(entities: EffectiveEntityView[]): Set<string> {
  const labels = new Set<string>();
  for (const entity of entities) {
    if (entity.explicit) labels.add(normalizeEntityLabel(entity.name));
    for (const label of entity.explicitLabels) labels.add(normalizeEntityLabel(label));
  }
  return labels;
}
