import { z } from "zod";
import path from "node:path";
import os from "node:os";
import { assertRuntimeSecrets, derivePlaybackTokenSecret } from "./lib/startupGuards.js";

/**
 * TaskMaster – Server-Konfiguration.
 *
 * Alle Einstellungen werden über Umgebungsvariablen gesetzt (siehe `.env.example`
 * im Projektstamm und den Abschnitt "Konfiguration" der README). Das Schema wird
 * beim Start geparst: Fehlende Werte fallen auf die hier definierten Defaults
 * zurück, ungültige Werte beenden den Prozess mit einer klaren Fehlermeldung.
 */
const envSchema = z.object({
  /**
   * Port, auf dem der HTTP-Server lauscht.
   * Im Docker-Container ist dies standardmäßig 8080 (siehe EXPOSE im Dockerfile).
   */
  PORT: z.coerce.number().default(8080),

  /**
   * Bind-Adresse. 0.0.0.0 ist wichtig im Container, damit der Server auch von
   * außen (bzw. vom Reverse-Proxy) erreichbar ist – nicht nur innerhalb des Containers.
   */
  HOST: z.string().default("0.0.0.0"),

  /**
   * Pfad zur SQLite-Datei (sql.js). Im Container zeigt dieser auf das Volume
   * `/app/data/taskmaster.db`, damit die Daten Neustarts überleben.
   * In der Test-Umgebung wird automatisch eine In-Memory-Datenbank verwendet.
   */
  DB_PATH: z.string().default("./data/taskmaster.db"),

  /**
   * Geheimnis zum Signieren der JWT-Tokens (Access + Refresh).
   * MUSS in Produktion gesetzt werden (mindestens 16 Zeichen) – z. B. erzeugt mit
   * `openssl rand -hex 32`. Ein bekanntes/geknacktes Secret erlaubt Token-Fälschung.
   */
  JWT_SECRET: z.string().min(16).default("change-me-in-production-123456"),

  /**
   * Lebensdauer des Access-Tokens (fastify-jwt akzeptiert ms-Strings wie "15m", "1h").
   * Kurz halten: Das Token liegt im Browser-Speicher und gilt nur für die API-Aufrufe.
   */
  JWT_ACCESS_TTL: z.string().default("15m"),

  /**
   * Lebensdauer des Refresh-Tokens. Liegt als HttpOnly-Cookie und erneuert das
   * Access-Token. 7 Tage ist ein guter Kompromiss zwischen Komfort und Sicherheit.
   */
  JWT_REFRESH_TTL: z.string().default("7d"),

  /**
   * Optionaler, eigener Schlüssel für Abspiel-URLs. Fehlt er, wird ein
   * domänengetrennter Schlüssel aus JWT_SECRET abgeleitet. In Produktion muss
   * ein gesetzter Wert mindestens 32 Zeichen lang und zufällig sein.
   */
  PLAYBACK_TOKEN_SECRET: z.string().optional(),

  /**
   * Laufzeit-Umgebung. Beeinflusst unter anderem:
   * - development: ausführlicher Fastify-Logger, CORS erlaubt localhost:5173,
   *   Refresh-Cookie ohne "Secure"-Flag (läuft über HTTP lokal)
   * - production:  schlanker Logger, Refresh-Cookie mit "Secure"-Flag
   * - test:        In-Memory-Datenbank statt Datei
   */
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),

  /**
   * Automatische Datenbank-Migration beim Start (ohne Bootstrap/Gate).
   * "true"  → Migrationen werden beim Start automatisch angewendet (Entwicklung).
   * "false" → Bei Migrationsbedarf startet der Server im Maintenance-Modus;
   *           ein Admin muss die Migration über die Bootstrap-UI auslösen (Produktion).
   * Ist die Variable nicht gesetzt, gilt in "development" true, sonst false.
   */
  AUTO_MIGRATE: z.enum(["true", "false"]).optional(),

  /**
   * Verzeichnis für automatisierte Backups vor der Migration.
   * Default: <DB_PATH-Verzeichnis>/backups
   */
  BACKUP_DIR: z.string().optional(),

  /**
   * Maximale Anzahl aufzubewahrender Backups (älteste werden gelöscht).
   */
  BACKUP_KEEP: z.coerce.number().int().min(1).default(5),

  /**
   * Verzeichnis für Audioaufnahmen. Default: <DB_PATH-Verzeichnis>/audio
   */
  AUDIO_DIR: z.string().optional(),

  /**
   * Verzeichnis für den pro Nutzer isolierten Private Vault. Wird ab Phase 3
   * verwendet; liegt standardmäßig im Daten-Volume neben der DB.
   */
  VAULT_DIR: z.string().optional(),

  /**
   * Nächtliche Server-Transkription einschalten ("true"/"false").
   * Default: false – das Image lädt sonst bei jedem Neuinstallierten ungefragt
   * ~670 MB Modell und legt sich nachts auf die CPU.
   */
  TRANSCRIBE_SERVER: z.enum(["true", "false"]).optional(),

  /**
   * Uhrzeit des nächtlichen Laufs im Format "HH:MM" (Ortszeit der Zeitzone unten).
   */
  TRANSCRIBE_AT: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "TRANSCRIBE_AT muss HH:MM sein")
    .default("03:00"),

  /**
   * Zeitzone für TRANSCRIBE_AT. Fest statt Container-Zeitzone, weil Docker
   * standardmäßig UTC läuft und "nachts um 3" dann 3 Uhr UTC wäre.
   */
  TRANSCRIPTION_TZ: z.string().default("Europe/Berlin"),

  /**
   * Harte Obergrenze eines Laufs in Minuten, unabhängig von der Warteschlange.
   */
  TRANSCRIBE_BUDGET_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(240),

  /**
   * Obergrenze pro Aufnahme in Minuten. Wird sie überschritten, gilt der Job als
   * fehlgeschlagen und der Worker wird abgebrochen.
   */
  TRANSCRIBE_JOB_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(120),

  /**
   * Verzeichnis für heruntergeladene Modelle. Default: <DB_PATH-Verzeichnis>/models
   */
  MODEL_DIR: z.string().optional(),
  /** Globales Token-Bucket für KI-Anfragen (Anfragen pro Sekunde). */
  AI_MAX_REQUESTS_PER_SECOND: z.coerce.number().min(0.1).max(100).default(1),
  /** Maximale Versuche pro KI-Job inklusive erstem Versuch. */
  AI_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  /** Lokales Tagesbudget pro KI-Anbieter (ergänzt die echten Anbieter-Limits). */
  AI_DAILY_REQUEST_LIMIT: z.coerce.number().int().min(1).max(100_000).default(800),
  /** Längste Wartezeit, die ein Job bei 429/Retry-After automatisch abwartet. */
  AI_MAX_RETRY_AFTER_SEC: z.coerce.number().int().min(1).max(3600).default(60),
  /** Timeout eines einzelnen Provider-HTTP-Aufrufs. */
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(120_000),
  /** Maximale Versuche pro Audio-Transkriptionsjob (SAIA/Sidecar) inklusive erstem Versuch. */
  AUDIO_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  /** Pfad/Name des ffmpeg-Systemwerkzeugs für die ASR-Vorverarbeitung. */
  FFMPEG_PATH: z.string().min(1).max(500).default("ffmpeg"),
  /** Gültigkeitsdauer eines Task-Agent-Änderungsvorschlags in Minuten. */
  AGENT_PROPOSAL_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
});

const parsed = envSchema.parse(process.env);
const playbackTokenSecret = parsed.PLAYBACK_TOKEN_SECRET?.trim() || undefined;
assertRuntimeSecrets({
  nodeEnv: parsed.NODE_ENV,
  jwtSecret: parsed.JWT_SECRET,
  playbackTokenSecret,
});

const dbPath = parsed.NODE_ENV === "test" ? ":memory:" : parsed.DB_PATH;

export const config = {
  /** HTTP-Port */
  port: parsed.PORT,
  /** Bind-Adresse des HTTP-Servers */
  host: parsed.HOST,
  /** Pfad zur SQLite-Datei (":memory:" im Test-Modus) */
  dbPath,
  /** JWT-Signatur-Secret */
  jwtSecret: parsed.JWT_SECRET,
  /** Eigener Schlüssel für signierte Abspiel-URLs (abgeleitet, falls nicht gesetzt). */
  playbackTokenSecret: playbackTokenSecret || derivePlaybackTokenSecret(parsed.JWT_SECRET),
  /** Lebensdauer des Access-Tokens (z. B. "15m") */
  accessTtl: parsed.JWT_ACCESS_TTL,
  /** Lebensdauer des Refresh-Tokens (z. B. "7d") */
  refreshTtl: parsed.JWT_REFRESH_TTL,
  /** true im Development-Modus */
  isDev: parsed.NODE_ENV === "development",
  /** true im Production-Modus */
  isProd: parsed.NODE_ENV === "production",
  /** Automatische Migration (ohne Admin-Bootstrap). Dev-Default true, sonst false */
  autoMigrate: parsed.AUTO_MIGRATE ? parsed.AUTO_MIGRATE === "true" : parsed.NODE_ENV === "development",
  /** Verzeichnis für Backups vor Migration */
  backupDir: parsed.BACKUP_DIR || (parsed.NODE_ENV === "test" ? "" : path.join(path.dirname(dbPath), "backups")),
  /** Maximale Anzahl aufzubewahrender Backups */
  backupKeep: parsed.BACKUP_KEEP,
  /** Verzeichnis für Profilbilder */
  avatarsDir: parsed.NODE_ENV === "test" ? "" : path.join(path.dirname(dbPath), "avatars"),
  /** Verzeichnis für Audioaufnahmen (im Test ein temp-Verzeichnis pro Prozess) */
  audioDir:
    parsed.AUDIO_DIR ||
    (parsed.NODE_ENV === "test"
      ? path.join(os.tmpdir(), `taskmaster-audio-${process.pid}`)
      : path.join(path.dirname(dbPath), "audio")),
  /** Verzeichnis für den Private Vault (ab Phase 3 genutzt). */
  vaultDir:
    parsed.VAULT_DIR ||
    (parsed.NODE_ENV === "test"
      ? path.join(os.tmpdir(), `taskmaster-vault-${process.pid}`)
      : path.join(path.dirname(dbPath), "vault")),
  /** Nächtliche Server-Transkription aktiv? Default aus, siehe .env.example */
  transcribeServer: parsed.TRANSCRIBE_SERVER === "true",
  /** Uhrzeit des nächtlichen Laufs, "HH:MM" in `transcriptionTz` */
  transcribeAt: parsed.TRANSCRIBE_AT,
  /** Zeitzone, in der `transcribeAt` gilt */
  transcriptionTz: parsed.TRANSCRIPTION_TZ,
  /** Budget eines Laufs in ms */
  transcribeBudgetMs: parsed.TRANSCRIBE_BUDGET_MINUTES * 60_000,
  /** Obergrenze pro Job in ms */
  transcribeJobLimitMs: parsed.TRANSCRIBE_JOB_MINUTES * 60_000,
  aiMaxRequestsPerSecond: parsed.AI_MAX_REQUESTS_PER_SECOND,
  aiMaxAttempts: parsed.AI_MAX_ATTEMPTS,
  aiDailyRequestLimit: parsed.AI_DAILY_REQUEST_LIMIT,
  aiMaxRetryAfterSec: parsed.AI_MAX_RETRY_AFTER_SEC,
  aiRequestTimeoutMs: parsed.AI_REQUEST_TIMEOUT_MS,
  audioMaxAttempts: parsed.AUDIO_MAX_ATTEMPTS,
  ffmpegPath: parsed.FFMPEG_PATH,
  agentProposalTtlMinutes: parsed.AGENT_PROPOSAL_TTL_MINUTES,
  modelsDir:
    parsed.MODEL_DIR ||
    (parsed.NODE_ENV === "test"
      ? path.join(os.tmpdir(), `taskmaster-models-${process.pid}`)
      : path.join(path.dirname(dbPath), "models")),
};
