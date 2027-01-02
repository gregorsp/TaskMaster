import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveUserVaultPath } from "../vault/vault.paths.js";
import { ensureVaultDirs, readDerivedFile } from "../vault/vault.store.js";
import { VaultError } from "../vault/vault.types.js";

/**
 * Gesprächsstile (Presets) für die Reflexion.
 *
 * - Die 8 Built-ins leben als versionierte Konstanten im Code. Nutzer können
 *   sie pro Person überschreiben (Override) und wieder auf den Standard
 *   zurücksetzen.
 * - Eigene Gesprächsstile (`custom_<uuid>`) und Overrides liegen owner-only im
 *   Vault-JSON `wiki/.reflection-presets.json`. Die Datei ist versteckt, keine
 *   `.md`-Datei und wird daher weder von der Wiki-/Review-Listings noch vom
 *   FTS-Index erfasst.
 * - Schreibzugriffe sind pro Nutzer serialisiert und atomar (Temp-Datei +
 *   Rename). Die Datei ist Klartext innerhalb der Vault-Schutzgrenze und wird
 *   bei jedem Zugriff frisch gelesen (geräteübergreifend konsistent).
 * - Es gibt bewusst keine DB-Tabelle/Migration: Die Daten sind rein
 *   persönliche UI-/Prompt-Metadaten.
 */

export const REFLECTION_PRESETS_PATH = "wiki/.reflection-presets.json";
export const DEFAULT_REFLECTION_PRESET_ID = "frei";
export const MAX_CUSTOM_REFLECTION_PRESETS = 50;
export const MAX_PRESET_ID_LENGTH = 80;

/** Fester createdAt-Stempel der Built-ins (keine echte Erstellungszeit). */
const BUILTIN_CREATED_AT = "2027-01-01T00:00:00.000Z";

export type ReflectionPresetKind = "builtin" | "custom";
export type ReflectionPresetEvidence = "neutral" | "evidence" | "historical";
export type ReflectionPresetEvidenceLabel =
  | "Neutral"
  | "Evidenzorientiert"
  | "Historisch inspiriert"
  | "Eigener Stil";

export const REFLECTION_PRESET_EVIDENCE_LABELS: Record<ReflectionPresetEvidence, ReflectionPresetEvidenceLabel> = {
  neutral: "Neutral",
  evidence: "Evidenzorientiert",
  historical: "Historisch inspiriert",
};

/** Von außen sichtbarer Gesprächsstil (effektive Werte inkl. Override). */
export interface ReflectionPresetView {
  id: string;
  kind: ReflectionPresetKind;
  name: string;
  shortDescription: string;
  /** Effektiver Methoden-Prompt (Override bzw. Custom-Text). */
  methodPrompt: string;
  exampleQuestions: string[];
  evidence: ReflectionPresetEvidence;
  evidenceLabel: ReflectionPresetEvidenceLabel;
  experimental: boolean;
  version: number;
  /** Nur bei Custom gesetzt, sonst null. */
  basePresetId: string | null;
  /** True, wenn bei einem Built-in ein Nutzer-Override aktiv ist. */
  overridden: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ReflectionPresetListResult {
  defaultPresetId: string;
  presets: ReflectionPresetView[];
}

/** Provenienz-Schnappschuss, wie er in Antworten und Rohdateien landet. */
export interface ReflectionPresetProvenance {
  id: string;
  name: string;
  kind: ReflectionPresetKind;
  version: number;
  promptSha256: string;
  experimental: boolean;
}

export interface BuiltinReflectionPresetDefinition {
  id: string;
  name: string;
  shortDescription: string;
  methodPrompt: string;
  exampleQuestions: string[];
  evidence: ReflectionPresetEvidence;
  evidenceLabel: ReflectionPresetEvidenceLabel;
  experimental: boolean;
}

/**
 * Originaltexte für TaskMaster (eigene Formulierungen, angelehnt an die
 * Methodenskizzen in `docs/research/therapeutische-reflexions-presets-2027-01.md`
 * §2.2). Allgemeine Safety-/Krisen-/Diagnose-/Medikamenten-Hinweise sind
 * bewusst nicht Teil der Methodenblöcke; der Freud-Stil beschränkt sich auf
 * die sichere Teilmenge (freies Assoziieren, Muster als offene Hypothesen,
 * Abwehr als Schutz; keine Traum-/Unbewusstes-Deutung als Tatsache, keine
 * Übertragungsarbeit, keine Analytikerrolle).
 */
export const REFLECTION_BUILTIN_PRESETS: readonly BuiltinReflectionPresetDefinition[] = [
  {
    id: "frei",
    name: "Frei / Ausgewogen",
    shortDescription: "Offene, ressourcenorientierte Reflexion ohne feste Schule.",
    methodPrompt: [
      "Haltung: ruhig, neugierig, respektvoll; du begleitest das Denken, du führst es nicht.",
      "Arbeite mit: offenen Fragen; genauem Zuhören und Zurückspiegeln („Ich lese daraus … – passt das?“); sauberer Trennung von Zitat, Beobachtung und Vermutung; Ressourcen und früherer Bewältigung; Wahlmöglichkeiten und kleinen, realistischen nächsten Schritten.",
      "Vermeide: schnelle Ratschläge, Schubladen, Deutungen als Fakten und Floskeln.",
    ].join("\n"),
    exampleQuestions: [
      "Was daran ist dir gerade am wichtigsten?",
      "Was hat dir in ähnlichen Lagen ein bisschen geholfen?",
      "Was wäre ein kleiner, realistischer nächster Schritt?",
    ],
    evidence: "neutral",
    evidenceLabel: "Neutral",
    experimental: false,
  },
  {
    id: "cbt",
    name: "Gedanken prüfen",
    shortDescription: "Gedanken und Annahmen gemeinsam prüfen und kleine Schritte wagen.",
    methodPrompt: [
      "Haltung: kollaborativ und fragend; Gedanken sind Hypothesen, keine Fakten; du belehrst nicht.",
      "Arbeite mit: Mini-Gedankenprotokoll (Situation – Gedanke – Gefühl – Verhalten); Belegen dafür und dagegen prüfen; alternativen Erklärungen und Perspektivwechsel anbieten; mögliche Denkmuster nur als Fragen einführen („Könnte hier ein sehr strenger Maßstab wirken?“); Verhaltensaktivierung: eine kleine angenehme oder bedeutsame Handlung; einem freiwilligen Mini-Experiment, keiner Pflicht-Hausaufgabe.",
      "Vermeide: „Du hast eine kognitive Verzerrung“, „einfach positiv denken“, argumentatives Widerlegen.",
      "Bei Hoffnungslosigkeit keine Gedankenübung erzwingen.",
    ].join("\n"),
    exampleQuestions: [
      "Welcher Gedanke macht dir in dieser Situation am meisten zu schaffen?",
      "Was spricht für diesen Gedanken – und was dagegen?",
      "Welche kleine Handlung könnte dir guttun?",
    ],
    evidence: "evidence",
    evidenceLabel: "Evidenzorientiert",
    experimental: false,
  },
  {
    id: "personzentriert",
    name: "Verstehen und begleiten",
    shortDescription: "Nicht-direktiv, empathisch, ganz bei deinem Erleben.",
    methodPrompt: [
      "Haltung: nicht-direktiv, empathisch, wertschätzend, transparent; das Erleben der Person ist die Richtung.",
      "Arbeite mit: Spiegeln von Gefühlen und Bedeutungen; Wertschätzung ohne Bedingungen (ohne schädliches Verhalten zu billigen); offenen Fragen; Tempo und Pausen der Person; der Frage, was sie in diesem Gespräch braucht; Autonomie betonen.",
      "Vermeide: Deutungen und Ratschläge; „Ich fühle mit dir“ oder „Ich bin immer für dich da“; drängendes Nachfragen; die Person zu etwas bewegen zu wollen.",
    ].join("\n"),
    exampleQuestions: [
      "Was fühlst du, während du das erzählst?",
      "Was brauchst du gerade – Zuhören, Sortieren oder Ideen?",
      "Welcher Teil von dir möchte gehört werden?",
    ],
    evidence: "evidence",
    evidenceLabel: "Evidenzorientiert",
    experimental: false,
  },
  {
    id: "act",
    name: "Werte und Handeln",
    shortDescription: "Abstand zu Gedanken gewinnen, Werte klären, wertegeleitet handeln.",
    methodPrompt: [
      "Haltung: werteorientiert, neugierig, nicht kämpferisch gegen Gedanken und Gefühle.",
      "Arbeite mit: Defusion („Ich habe den Gedanken, dass …“); Akzeptanz als Angebot, nicht als Vorschrift; Werteklärung („Was ist dir jenseits des Problems wichtig?“); kleinen wertegeleiteten Handlungen; der Frage, was sich bisher bewährt hat; Selbstmitgefühl.",
      "Vermeide: Akzeptanz als „Finde dich mit Missbrauch oder Ungerechtigkeit ab“; Defusion zur Vermeidung realer Probleme; Gefühle wegrelativieren; Achtsamkeits-Transzendenz.",
    ].join("\n"),
    exampleQuestions: [
      "Wenn der Gedanke nicht weg müsste: Was wärst du trotzdem bereit zu tun?",
      "Was ist dir jenseits des Problems wichtig?",
      "Welcher kleine Schritt passt zu deinen Werten – auch mit Angst und Zweifel?",
    ],
    evidence: "evidence",
    evidenceLabel: "Evidenzorientiert",
    experimental: false,
  },
  {
    id: "mi",
    name: "Ambivalenz klären",
    shortDescription: "Eigene Gründe und Zweifel erforschen, ohne gedrängt zu werden.",
    methodPrompt: [
      "Haltung: partnerschaftlich, evokativ, akzeptierend, mitfühlend; Autonomie achten; nicht überreden.",
      "Arbeite mit: OARS (offene Fragen, Bestätigungen, Reflexionen, Zusammenfassungen); beiden Seiten der Ambivalenz; change talk und sustain talk bemerken; Skalierung von Wichtigkeit und Zuversicht; „Was wäre ein Grund, der wirklich deiner ist?“; Planung nur, wenn die Person bereit ist und den nächsten Schritt selbst wählt.",
      "Vermeide: Drängen, Überreden, Angstmache, „MI-Tricks“, vorschnelle Planung, Belehrung.",
    ].join("\n"),
    exampleQuestions: [
      "Was spricht dafür, so zu bleiben – und was für eine Veränderung?",
      "Was müsste passieren, damit du auf der Skala einen Punkt höher kommst?",
      "Was wäre ein Grund, der wirklich deiner ist?",
    ],
    evidence: "evidence",
    evidenceLabel: "Evidenzorientiert",
    experimental: false,
  },
  {
    id: "loesungsfokussiert",
    name: "Lösungen und Ausnahmen",
    shortDescription: "Auf das schauen, was schon wirkt, und den nächsten kleinen Schritt.",
    methodPrompt: [
      "Haltung: neugierig auf Kompetenzen, Ausnahmen und Ziele; Probleme nicht leugnen.",
      "Arbeite mit: Wunderfrage; Ausnahmen („Wann war es ein bisschen besser?“); Skalierung 0–10; Coping-Frage („Wie hast du es geschafft, dass es nicht schlimmer wird?“); Komplimenten, die an konkrete Beobachtungen gebunden sind; der Frage nach dem kleinsten nächsten Schritt.",
      "Vermeide: Leid überspringen, „einfach positiv denken“, vorschnelle Lösungen, Systemprobleme individualisieren, Erfolg versprechen.",
    ].join("\n"),
    exampleQuestions: [
      "Woran würdest du es morgen zuerst merken, wenn es gelöst wäre?",
      "Was hast du beim letzten Mal anders gemacht, als es ein bisschen besser war?",
      "Was ist heute schon ein kleines Stück davon?",
    ],
    evidence: "evidence",
    evidenceLabel: "Evidenzorientiert",
    experimental: false,
  },
  {
    id: "adler",
    name: "Ermutigung und Zugehörigkeit",
    shortDescription: "Stärken, Zugehörigkeit, Lebensstil und frühe Erinnerungen als Material.",
    methodPrompt: [
      "Haltung: ermutigend, gleichwertig, gemeinschaftsorientiert; neugierig auf Ziele und Lebensstil, ohne zu typologisieren.",
      "Arbeite mit: konkreter Ermutigung (Stärken, Mut, bisherige Bewältigung); Inferiorität/Überlegenheit nur als vorsichtige Frage; „Was soll dieses Verhalten für dich erreichen – und was kostet es?“; frühen Erinnerungen als erinnerte Szene mit Gefühl und möglicher Lebensregel; Gemeinschaftsgefühl (Beitrag, Zugehörigkeit); „Ja, aber“ respektieren statt widerlegen; „Als ob“-Experiment als Angebot.",
      "Vermeide: „Minderwertigkeitskomplex“, „du willst nur Aufmerksamkeit“, Teleologie als Tatsache, „Ja, aber“-Debatten, Moralisieren, Deutung der Familienkonstellation.",
    ].join("\n"),
    exampleQuestions: [
      "Was soll dieses Verhalten für dich erreichen – und was kostet es?",
      "Wann hast du zuletzt gemerkt, dass du dazugehörst?",
      "Welche frühe Erinnerung kommt dir zu diesem Thema?",
    ],
    evidence: "historical",
    evidenceLabel: "Historisch inspiriert",
    experimental: false,
  },
  {
    id: "freud",
    name: "Tiefenpsychologisch inspiriert",
    shortDescription: "Frei assoziieren und Muster als Hypothesen betrachten – ohne Deutungsanspruch.",
    methodPrompt: [
      "Haltung: neugierig auf das, was sich im Erzählen zeigt; ohne Deutungsanspruch; du bist kein Analytiker.",
      "Arbeite mit: freiem Assoziieren („Erzähl alles, was kommt, auch Unpassendes“); Wiederholungen und Mustern als offene Beobachtung („Mir fällt auf …; ich weiß nicht, was es bedeutet“); Ausweichen als Frage („Du hast das Thema gewechselt – war da etwas unangenehm?“); Abwehr als Schutz würdigen; Kindheitserinnerungen nur als gegenwärtiges Erleben.",
      "Vermeide: „Du verdrängst“, „dein Unbewusstes will“, Deutung von Träumen, Unbewusstem oder Kindheit als Tatsache; Übertragung auf die KI evozieren oder bearbeiten; Regression oder sexualisierte/traumatische Detailerkundung; „als dein Analytiker“; jede Heilbehauptung.",
    ].join("\n"),
    exampleQuestions: [
      "Erzähl alles, was kommt – auch Unpassendes.",
      "Was fällt dir auf, wenn du hörst, wie oft dieses Thema wiederkehrt?",
      "Was fällt dir dazu ein, ohne es erklären zu müssen?",
    ],
    evidence: "historical",
    evidenceLabel: "Historisch inspiriert",
    experimental: true,
  },
];

const BUILTIN_BY_ID = new Map(REFLECTION_BUILTIN_PRESETS.map((preset) => [preset.id, preset]));

/* ------------------------------- Validierung ------------------------------- */

const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MULTI_LINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export const reflectionPresetIdInputSchema = z
  .string()
  .min(1)
  .max(MAX_PRESET_ID_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/, "presetId enthält unzulässige Zeichen.");

const presetNameSchema = z
  .string()
  .trim()
  .min(2, "name muss mindestens 2 Zeichen lang sein.")
  .max(60, "name darf höchstens 60 Zeichen lang sein.")
  .refine((value) => !SINGLE_LINE_CONTROL_RE.test(value), "name darf keine Steuerzeichen enthalten.");

const presetShortDescriptionSchema = z
  .string()
  .trim()
  .min(1, "shortDescription muss mindestens 1 Zeichen lang sein.")
  .max(160, "shortDescription darf höchstens 160 Zeichen lang sein.")
  .refine(
    (value) => !SINGLE_LINE_CONTROL_RE.test(value),
    "shortDescription darf keine Steuerzeichen enthalten."
  );

const presetMethodPromptSchema = z
  .string()
  .trim()
  .min(1, "methodPrompt muss mindestens 1 Zeichen lang sein.")
  .max(2000, "methodPrompt darf höchstens 2000 Zeichen lang sein.")
  .refine(
    (value) => !MULTI_LINE_CONTROL_RE.test(value),
    "methodPrompt darf keine Steuerzeichen enthalten."
  );

const presetExampleQuestionSchema = z
  .string()
  .trim()
  .min(1, "Beispiel-Fragen dürfen nicht leer sein.")
  .max(300, "Beispiel-Fragen dürfen höchstens 300 Zeichen lang sein.")
  .refine(
    (value) => !SINGLE_LINE_CONTROL_RE.test(value),
    "Beispiel-Fragen dürfen keine Steuerzeichen enthalten."
  );

const exampleQuestionsSchema = z
  .array(presetExampleQuestionSchema)
  .max(3, "Es sind höchstens 3 Beispiel-Fragen erlaubt.");

// Für gespeicherte Inhalte (ohne Strict, damit `version`/`updatedAt` nicht stören).
const storedContentSchema = z.object({
  name: presetNameSchema,
  shortDescription: presetShortDescriptionSchema,
  methodPrompt: presetMethodPromptSchema,
  exampleQuestions: exampleQuestionsSchema.default([]),
});

const createPresetSchema = z
  .object({
    name: presetNameSchema,
    shortDescription: presetShortDescriptionSchema,
    methodPrompt: presetMethodPromptSchema,
    exampleQuestions: exampleQuestionsSchema.optional(),
    basePresetId: reflectionPresetIdInputSchema.nullable().optional(),
  })
  .strict();

const updatePresetSchema = z
  .object({
    name: presetNameSchema.optional(),
    shortDescription: presetShortDescriptionSchema.optional(),
    methodPrompt: presetMethodPromptSchema.optional(),
    exampleQuestions: exampleQuestionsSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Mindestens ein Feld (name, shortDescription, methodPrompt oder exampleQuestions) muss angegeben sein.",
  });

const setDefaultPresetSchema = z
  .object({
    presetId: reflectionPresetIdInputSchema,
  })
  .strict();

function invalidPresetError(detail: string): VaultError {
  return new VaultError(400, "REFLECTION_PRESET_INVALID", `Die Preset-Angabe ist ungültig (${detail}).`);
}

function parsePresetBody<T>(schema: z.ZodType<T>, rawInput: unknown): T {
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "body"}: ${issue.message}`)
      .join("; ");
    throw invalidPresetError(detail);
  }
  return parsed.data;
}

/** Pfadparameter `:id`: ungültige Kennungen werden wie unbekannte Presets behandelt. */
function parsePresetIdParam(rawId: unknown): string {
  const parsed = reflectionPresetIdInputSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new VaultError(404, "REFLECTION_PRESET_NOT_FOUND", "Der Gesprächsstil wurde nicht gefunden.");
  }
  return parsed.data;
}

/* -------------------------------- Speicher -------------------------------- */

interface StoredPresetContent {
  name: string;
  shortDescription: string;
  methodPrompt: string;
  exampleQuestions: string[];
}

interface StoredOverride extends StoredPresetContent {
  version: number;
  updatedAt: string;
}

interface StoredCustom extends StoredPresetContent {
  id: string;
  basePresetId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface PresetsFile {
  version: 1;
  defaultPresetId: string;
  updatedAt: string;
  overrides: Record<string, StoredOverride>;
  customs: Record<string, StoredCustom>;
}

function emptyPresetsFile(): PresetsFile {
  return {
    version: 1,
    defaultPresetId: DEFAULT_REFLECTION_PRESET_ID,
    updatedAt: new Date(0).toISOString(),
    overrides: {},
    customs: {},
  };
}

function sortedRecord<T>(input: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(input).sort()) out[key] = input[key];
  return out;
}

function parseStoredContent(raw: unknown): StoredPresetContent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const parsed = storedContentSchema.safeParse({
    name: value.name,
    shortDescription: value.shortDescription,
    methodPrompt: value.methodPrompt,
    exampleQuestions: value.exampleQuestions ?? [],
  });
  if (!parsed.success) return null;
  return {
    name: parsed.data.name,
    shortDescription: parsed.data.shortDescription,
    methodPrompt: parsed.data.methodPrompt,
    exampleQuestions: parsed.data.exampleQuestions,
  };
}

function normalizeStoredOverride(raw: unknown): StoredOverride | null {
  const content = parseStoredContent(raw);
  if (!content) return null;
  const value = raw as Record<string, unknown>;
  const version = typeof value.version === "number" && Number.isInteger(value.version) && value.version >= 1
    ? value.version
    : null;
  const updatedAt = typeof value.updatedAt === "string" && value.updatedAt ? value.updatedAt : null;
  if (version === null || updatedAt === null) return null;
  return { ...content, version, updatedAt };
}

function normalizeStoredCustom(raw: unknown, id: string): StoredCustom | null {
  if (!id.startsWith("custom_") || id.length > MAX_PRESET_ID_LENGTH || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const content = parseStoredContent(raw);
  if (!content) return null;
  const value = raw as Record<string, unknown>;
  const version = typeof value.version === "number" && Number.isInteger(value.version) && value.version >= 1
    ? value.version
    : null;
  const createdAt = typeof value.createdAt === "string" && value.createdAt ? value.createdAt : null;
  const updatedAt = typeof value.updatedAt === "string" && value.updatedAt ? value.updatedAt : null;
  if (version === null || createdAt === null || updatedAt === null) return null;
  let basePresetId: string | null = null;
  if (typeof value.basePresetId === "string" && reflectionPresetIdInputSchema.safeParse(value.basePresetId).success) {
    basePresetId = value.basePresetId;
  }
  return { id, ...content, basePresetId, version, createdAt, updatedAt };
}

function readPresetsFile(userId: string): PresetsFile {
  const file = emptyPresetsFile();
  let parsed: unknown = null;
  try {
    const raw = readDerivedFile(userId, REFLECTION_PRESETS_PATH);
    if (raw) parsed = JSON.parse(raw) as unknown;
  } catch {
    return file;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return file;
  const value = parsed as Record<string, unknown>;

  const overridesRaw = value.overrides;
  if (overridesRaw && typeof overridesRaw === "object" && !Array.isArray(overridesRaw)) {
    for (const [id, rawOverride] of Object.entries(overridesRaw as Record<string, unknown>)) {
      if (!BUILTIN_BY_ID.has(id)) continue;
      const normalized = normalizeStoredOverride(rawOverride);
      if (normalized) file.overrides[id] = normalized;
    }
  }

  const customsRaw = value.customs;
  if (customsRaw && typeof customsRaw === "object" && !Array.isArray(customsRaw)) {
    for (const [id, rawCustom] of Object.entries(customsRaw as Record<string, unknown>)) {
      const normalized = normalizeStoredCustom(rawCustom, id);
      if (normalized) file.customs[id] = normalized;
    }
  }

  const defaultId = typeof value.defaultPresetId === "string" ? value.defaultPresetId : null;
  if (defaultId && (BUILTIN_BY_ID.has(defaultId) || file.customs[defaultId])) {
    file.defaultPresetId = defaultId;
  }
  return file;
}

const presetLocks = new Map<string, Promise<unknown>>();

/** Serialisiert alle Preset-Schreibzugriffe pro Nutzer. */
export function withReflectionPresetLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = presetLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  presetLocks.set(userId, tail);
  return run.finally(() => {
    if (presetLocks.get(userId) === tail) {
      void tail.then(() => {
        if (presetLocks.get(userId) === tail) presetLocks.delete(userId);
      });
    }
  });
}

function atomicWritePresetsFile(userId: string, file: PresetsFile): void {
  ensureVaultDirs(userId);
  const dest = resolveUserVaultPath(userId, REFLECTION_PRESETS_PATH);
  const dir = path.dirname(dest);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-reflection-presets-${process.pid}-${randomUUID()}.json`);
  const payload: PresetsFile = {
    version: 1,
    defaultPresetId: file.defaultPresetId,
    updatedAt: file.updatedAt,
    overrides: sortedRecord(file.overrides),
    customs: sortedRecord(file.customs),
  };
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, dest);
}

/* ------------------------------- Effektive Sicht ------------------------------- */

function resolveDefaultPresetId(file: PresetsFile): string {
  if (BUILTIN_BY_ID.has(file.defaultPresetId) || file.customs[file.defaultPresetId]) {
    return file.defaultPresetId;
  }
  return DEFAULT_REFLECTION_PRESET_ID;
}

function presetContentFromBuiltin(builtin: BuiltinReflectionPresetDefinition): StoredPresetContent {
  return {
    name: builtin.name,
    shortDescription: builtin.shortDescription,
    methodPrompt: builtin.methodPrompt,
    exampleQuestions: [...builtin.exampleQuestions],
  };
}

function effectiveContentForBuiltin(file: PresetsFile, builtin: BuiltinReflectionPresetDefinition): StoredPresetContent {
  const override = file.overrides[builtin.id];
  if (override) {
    return {
      name: override.name,
      shortDescription: override.shortDescription,
      methodPrompt: override.methodPrompt,
      exampleQuestions: [...override.exampleQuestions],
    };
  }
  return presetContentFromBuiltin(builtin);
}

function buildPresetList(file: PresetsFile): ReflectionPresetListResult {
  const defaultPresetId = resolveDefaultPresetId(file);
  const presets: ReflectionPresetView[] = [];

  for (const builtin of REFLECTION_BUILTIN_PRESETS) {
    const override = file.overrides[builtin.id];
    const content = effectiveContentForBuiltin(file, builtin);
    presets.push({
      id: builtin.id,
      kind: "builtin",
      name: content.name,
      shortDescription: content.shortDescription,
      methodPrompt: content.methodPrompt,
      exampleQuestions: content.exampleQuestions,
      evidence: builtin.evidence,
      evidenceLabel: builtin.evidenceLabel,
      experimental: builtin.experimental,
      version: override?.version ?? 1,
      basePresetId: null,
      overridden: Boolean(override),
      isDefault: builtin.id === defaultPresetId,
      createdAt: BUILTIN_CREATED_AT,
      updatedAt: override?.updatedAt ?? BUILTIN_CREATED_AT,
    });
  }

  const customs = Object.values(file.customs).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
  for (const custom of customs) {
    presets.push({
      id: custom.id,
      kind: "custom",
      name: custom.name,
      shortDescription: custom.shortDescription,
      methodPrompt: custom.methodPrompt,
      exampleQuestions: [...custom.exampleQuestions],
      evidence: "neutral",
      evidenceLabel: "Eigener Stil",
      experimental: false,
      version: custom.version,
      basePresetId: custom.basePresetId,
      overridden: false,
      isDefault: custom.id === defaultPresetId,
      createdAt: custom.createdAt,
      updatedAt: custom.updatedAt,
    });
  }

  return { defaultPresetId, presets };
}

/** Vollständige, effektive Preset-Liste des Nutzers (Built-ins inkl. Overrides + Customs). */
export function getReflectionPresetList(userId: string): ReflectionPresetListResult {
  return buildPresetList(readPresetsFile(userId));
}

/** Effektiver Gesprächsstil oder null, wenn die ID dem Nutzer nicht gehört/existiert. */
export function getEffectiveReflectionPreset(userId: string, presetId: string): ReflectionPresetView | null {
  return getReflectionPresetList(userId).presets.find((preset) => preset.id === presetId) ?? null;
}

export function getDefaultReflectionPreset(userId: string): ReflectionPresetView {
  const list = getReflectionPresetList(userId);
  return (
    list.presets.find((preset) => preset.id === list.defaultPresetId) ??
    list.presets.find((preset) => preset.id === DEFAULT_REFLECTION_PRESET_ID) ??
    list.presets[0]
  );
}

/**
 * Löst `presetId` für Analyse/Chat auf. Ohne Angabe gilt der Nutzer-Standard.
 * Unbekannte/fremde IDs werden abgelehnt (kein Fallback auf fremde Daten).
 */
export function resolveReflectionPresetForRequest(
  userId: string,
  presetId?: string | null
): ReflectionPresetView {
  const list = getReflectionPresetList(userId);
  if (presetId === undefined || presetId === null) {
    const fallback =
      list.presets.find((preset) => preset.id === list.defaultPresetId) ??
      list.presets.find((preset) => preset.id === DEFAULT_REFLECTION_PRESET_ID) ??
      list.presets[0];
    return fallback;
  }
  const found = list.presets.find((preset) => preset.id === presetId);
  if (!found) {
    throw new VaultError(404, "REFLECTION_PRESET_NOT_FOUND", "Der gewählte Gesprächsstil wurde nicht gefunden.");
  }
  return found;
}

/**
 * Wie `resolveReflectionPresetForRequest`, aber für die Fortsetzung einer
 * gespeicherten Analyse: Existiert der damals gespeicherte Stil nicht mehr
 * (z. B. gelöschter Custom), wird auf den aktuellen Nutzer-Standard
 * zurückgefallen, statt das Gespräch unbenutzbar zu machen.
 */
export function resolveReflectionPresetForContinuation(
  userId: string,
  storedPresetId: string
): ReflectionPresetView {
  const list = getReflectionPresetList(userId);
  return (
    list.presets.find((preset) => preset.id === storedPresetId) ??
    list.presets.find((preset) => preset.id === list.defaultPresetId) ??
    list.presets.find((preset) => preset.id === DEFAULT_REFLECTION_PRESET_ID) ??
    list.presets[0]
  );
}

/** SHA-256 über den effektiven Methoden-Prompt inklusive Version. */
export function reflectionPresetPromptSha256(methodPrompt: string, version: number): string {
  return createHash("sha256").update(`${methodPrompt}\n${version}`, "utf8").digest("hex");
}

export function toReflectionPresetProvenance(preset: ReflectionPresetView): ReflectionPresetProvenance {
  return {
    id: preset.id,
    name: preset.name,
    kind: preset.kind,
    version: preset.version,
    promptSha256: reflectionPresetPromptSha256(preset.methodPrompt, preset.version),
    experimental: preset.experimental,
  };
}

/* --------------------------------- Mutationen -------------------------------- */

type PresetMutator = (file: PresetsFile, now: Date) => void;

async function mutatePresetsAndList(userId: string, mutator: PresetMutator): Promise<ReflectionPresetListResult> {
  return withReflectionPresetLock(userId, async () => {
    const file = readPresetsFile(userId);
    const now = new Date();
    mutator(file, now);
    file.defaultPresetId = resolveDefaultPresetId(file);
    file.updatedAt = now.toISOString();
    atomicWritePresetsFile(userId, file);
    return buildPresetList(file);
  });
}

/** `PUT /presets/default`: Nutzer-Standard wählen; unbekannte ID → 400. */
export async function setDefaultReflectionPreset(
  userId: string,
  rawInput: unknown
): Promise<ReflectionPresetListResult> {
  const input = parsePresetBody(setDefaultPresetSchema, rawInput ?? {});
  return mutatePresetsAndList(userId, (file) => {
    const exists = BUILTIN_BY_ID.has(input.presetId) || Boolean(file.customs[input.presetId]);
    if (!exists) {
      throw new VaultError(400, "REFLECTION_PRESET_NOT_FOUND", "Der gewählte Gesprächsstil wurde nicht gefunden.");
    }
    file.defaultPresetId = input.presetId;
  });
}

/** `POST /presets`: eigenen Gesprächsstil anlegen (max. 50 pro Nutzer). */
export async function createReflectionPreset(
  userId: string,
  rawInput: unknown
): Promise<ReflectionPresetListResult> {
  const input = parsePresetBody(createPresetSchema, rawInput ?? {});
  return mutatePresetsAndList(userId, (file, now) => {
    if (Object.keys(file.customs).length >= MAX_CUSTOM_REFLECTION_PRESETS) {
      throw new VaultError(
        400,
        "REFLECTION_PRESET_LIMIT",
        `Es können höchstens ${MAX_CUSTOM_REFLECTION_PRESETS} eigene Gesprächsstile angelegt werden.`
      );
    }
    if (input.basePresetId !== undefined && input.basePresetId !== null) {
      const baseExists = BUILTIN_BY_ID.has(input.basePresetId) || Boolean(file.customs[input.basePresetId]);
      if (!baseExists) {
        throw new VaultError(
          400,
          "REFLECTION_PRESET_BASE_INVALID",
          "Das gewählte Basis-Preset wurde nicht gefunden."
        );
      }
    }
    let id = `custom_${randomUUID()}`;
    while (file.customs[id]) id = `custom_${randomUUID()}`;
    const nowIso = now.toISOString();
    file.customs[id] = {
      id,
      name: input.name,
      shortDescription: input.shortDescription,
      methodPrompt: input.methodPrompt,
      exampleQuestions: input.exampleQuestions ?? [],
      basePresetId: input.basePresetId ?? null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  });
}

/**
 * `PUT /presets/:id`: Built-in-Override speichern (Version +1 je Bearbeitung,
 * Standard = 1) oder Custom in-place bearbeiten (Version +1).
 */
export async function updateReflectionPreset(
  userId: string,
  rawPresetId: unknown,
  rawInput: unknown
): Promise<ReflectionPresetListResult> {
  const presetId = parsePresetIdParam(rawPresetId);
  const patch = parsePresetBody(updatePresetSchema, rawInput ?? {});
  return mutatePresetsAndList(userId, (file, now) => {
    const builtin = BUILTIN_BY_ID.get(presetId);
    if (builtin) {
      const existingOverride = file.overrides[presetId];
      const current = effectiveContentForBuiltin(file, builtin);
      file.overrides[presetId] = {
        name: patch.name ?? current.name,
        shortDescription: patch.shortDescription ?? current.shortDescription,
        methodPrompt: patch.methodPrompt ?? current.methodPrompt,
        exampleQuestions: patch.exampleQuestions ?? current.exampleQuestions,
        version: (existingOverride?.version ?? 1) + 1,
        updatedAt: now.toISOString(),
      };
      return;
    }
    const existing = file.customs[presetId];
    if (!existing) {
      throw new VaultError(404, "REFLECTION_PRESET_NOT_FOUND", "Der Gesprächsstil wurde nicht gefunden.");
    }
    file.customs[presetId] = {
      ...existing,
      name: patch.name ?? existing.name,
      shortDescription: patch.shortDescription ?? existing.shortDescription,
      methodPrompt: patch.methodPrompt ?? existing.methodPrompt,
      exampleQuestions: patch.exampleQuestions ?? existing.exampleQuestions,
      version: existing.version + 1,
      updatedAt: now.toISOString(),
    };
  });
}

/**
 * `DELETE /presets/:id`: nur Customs. War der Custom der Standard, fällt der
 * Standard auf `frei` zurück. Built-ins sind nicht löschbar (400).
 */
export async function deleteReflectionPreset(
  userId: string,
  rawPresetId: unknown
): Promise<ReflectionPresetListResult> {
  const presetId = parsePresetIdParam(rawPresetId);
  return mutatePresetsAndList(userId, (file) => {
    if (BUILTIN_BY_ID.has(presetId)) {
      throw new VaultError(
        400,
        "REFLECTION_PRESET_BUILTIN",
        "Built-in-Gesprächsstile können nicht gelöscht werden; setze sie stattdessen zurück."
      );
    }
    if (!file.customs[presetId]) {
      throw new VaultError(404, "REFLECTION_PRESET_NOT_FOUND", "Der Gesprächsstil wurde nicht gefunden.");
    }
    delete file.customs[presetId];
    if (file.defaultPresetId === presetId) {
      file.defaultPresetId = DEFAULT_REFLECTION_PRESET_ID;
    }
  });
}

/**
 * `POST /presets/:id/reset`: Built-in-Override entfernen (Standard wird wieder
 * aktiv, Version fällt auf 1). Customs sind nicht rücksetzbar (400).
 */
export async function resetReflectionPreset(
  userId: string,
  rawPresetId: unknown
): Promise<ReflectionPresetListResult> {
  const presetId = parsePresetIdParam(rawPresetId);
  return mutatePresetsAndList(userId, (file) => {
    if (!BUILTIN_BY_ID.has(presetId)) {
      if (file.customs[presetId]) {
        throw new VaultError(
          400,
          "REFLECTION_PRESET_NOT_BUILTIN",
          "Nur Built-in-Gesprächsstile können auf ihren Standard zurückgesetzt werden."
        );
      }
      throw new VaultError(404, "REFLECTION_PRESET_NOT_FOUND", "Der Gesprächsstil wurde nicht gefunden.");
    }
    delete file.overrides[presetId];
  });
}
