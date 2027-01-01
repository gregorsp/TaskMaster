import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import {
  journalEntries,
  knowledgeJobs,
  noteTranscriptVersions,
  notes,
  recordings,
  transcriptSegments,
  users,
} from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import { serializeVaultMarkdown } from "../src/modules/vault/vault.markdown.js";
import { rawPathExists, readManifest, readDerivedFile, writeRaw } from "../src/modules/vault/vault.store.js";
import { configureAiQueueForTests, resetAiQueueForTests } from "../src/modules/ai/queue.js";
import { getEntityAiSettings } from "../src/modules/entities/entity.settings.js";
import {
  ENTITY_REGISTRY_PATH,
  readEntityRegistry,
  writeEntityRegistry,
} from "../src/modules/entities/entity.registry.js";
import { emptyRegistry } from "../src/modules/entities/entity.types.js";
import {
  drainKnowledgeJobs,
  maybeAutoEvaluateNote,
  stopKnowledgeScheduler,
} from "../src/modules/knowledge/knowledge.jobs.js";
import { createCanonicalTranscriptVersion } from "../src/modules/knowledge/knowledge.transcripts.js";
import { cleanupKnowledgeForDeletedNote } from "../src/modules/knowledge/knowledge.cleanup.js";
import { DISTILLATES_PATH } from "../src/modules/knowledge/knowledge.store.js";
import {
  applyAcceptedCorrections,
  batchWikiUnits,
  blockContainsSelection,
  buildKnowledgeChunks,
  computeWikiInputFingerprint,
  deriveAnchorForQuote,
  mergeDistillationResults,
  mergeWikiBatches,
  parseCorrectionResponse,
  parseDistillationResponse,
  parseJsonLoose,
  parseWikiResponse,
  validateQuoteInChunk,
  type WikiUnitRef,
} from "../src/modules/knowledge/knowledge.ai.js";
import type {
  KnowledgeSourceSegment,
  StoredKnowledgeCorrection,
} from "../src/modules/knowledge/knowledge.types.js";

const PASSWORD = "knowledge123456";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let ownerToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token = ownerToken) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@knowledge.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().accessToken as string;
}

async function api(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
  token = ownerToken
): Promise<{ statusCode: number; body: any }> {
  const res = await app.inject({
    method,
    url,
    headers: headers(token),
    ...(payload !== undefined ? { payload } : {}),
  });
  let body: any = null;
  try {
    body = res.body ? res.json() : null;
  } catch {
    body = res.body;
  }
  return { statusCode: res.statusCode, body };
}

/* ------------------------------- AI-Fetch-Stub ------------------------------ */

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(content: string, model: string): Response {
  return jsonResponse({
    id: "chatcmpl-knowledge-test",
    object: "chat.completion",
    created: 1_800_000_000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

const GWDG_CATALOG = [
  { id: "qwen3.6-35b-a3b", name: "Qwen 3.6 35B A3B", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3.8-27b", name: "Qwen 3.8 27B", status: "ready", input: ["text"], output: ["text"] },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3.5-397b-a17b", name: "Qwen 3.5 397B", status: "ready", input: ["text"], output: ["text"] },
];

const net = {
  chatCalls: [] as Array<{ system: string; user: string }>,
};

function distillationFor(userText: string): string {
  const chunk = userText.split("<<<BEGINN ABSCHNITT>>>")[1]?.split("<<<ENDE ABSCHNITT>>>")[0] ?? "";
  const title = /^Titel: (.*)$/m.exec(userText)?.[1] ?? "";
  if (title.includes("Mitschnitt") || chunk.includes("Wir treffen uns am Freitag")) {
    return JSON.stringify({
      summary: "Gespräch über das Projekt Alpha und die Dokumentation.",
      occasion: "Projektmeeting",
      participants: [
        { name: "Anna", role: "Leitung" },
        { name: "Ben", role: null },
      ],
      topics: ["Projekt Alpha", "Dokumentation"],
      units: [
        {
          type: "fact",
          text: "Anna nimmt am Freitag am Treffen teil.",
          quote: "Wir treffen uns am Freitag mit Anna.",
          entities: [
            { name: "Anna", type: "person" },
            { name: "Projekt Alpha", type: "theme" },
          ],
          owner: null,
          dueDate: null,
        },
        {
          type: "action_item",
          text: "Die Dokumentation wird bis nächste Woche übernommen.",
          quote: "Ich übernehme die Dokumentation bis nächste Woche.",
          entities: [
            { name: "Ben", type: "person" },
            { name: "Dokumentation", type: "theme" },
          ],
          owner: "Ben",
          dueDate: "2027-01-15",
        },
        {
          type: "fact",
          text: "Erfundene Aussage ohne Beleg.",
          quote: "Dieses Zitat kommt im Transkript nicht vor.",
          entities: [],
          owner: null,
          dueDate: null,
        },
      ],
    });
  }
  return JSON.stringify({
    summary: "Das Projekt Alpha startet am Freitag; Anna leitet es, Ben dokumentiert.",
    occasion: null,
    participants: [],
    topics: ["Projekt Alpha", "Dokumentation"],
    units: [
      {
        type: "fact",
        text: "Das Projekt Alpha startet am Freitag.",
        quote: "Das Projekt Alpha startet am Freitag.",
        entities: [
          { name: "Projekt Alpha", type: "theme" },
          { name: "Anna", type: "person" },
        ],
        owner: null,
        dueDate: null,
      },
      {
        type: "decision",
        text: "Das Treffen findet am Montag statt.",
        quote: "Wir haben entschieden, dass das Treffen am Montag stattfindet.",
        entities: [{ name: "Projekt Alpha", type: "theme" }],
        owner: null,
        dueDate: null,
      },
      {
        type: "open_question",
        text: "Wer übernimmt die Dokumentation?",
        quote: "Offene Frage: Wer übernimmt die Dokumentation?",
        entities: [{ name: "Dokumentation", type: "theme" }],
        owner: null,
        dueDate: null,
      },
      {
        type: "action_item",
        text: "Ben soll die Dokumentation bis 2027-01-15 erstellen.",
        quote: "Ben soll die Dokumentation bis 2027-01-15 erstellen.",
        entities: [
          { name: "Ben", type: "person" },
          { name: "Dokumentation", type: "theme" },
        ],
        owner: "Ben",
        dueDate: "2027-01-15",
      },
      {
        type: "fact",
        text: "Unbelegte Behauptung.",
        quote: "Diese Passage steht so nicht in der Notiz.",
        entities: [],
        owner: null,
        dueDate: null,
      },
    ],
  });
}

function wikiResponseFor(userText: string): string {
  const entityLine = /^Entität: (\{.*\})$/m.exec(userText)?.[1] ?? "{}";
  let entityName = "Unbekannt";
  try {
    const parsed = JSON.parse(entityLine) as { name?: string };
    entityName = parsed.name ?? entityName;
  } catch {
    // Standardname
  }
  const ids = [...userText.matchAll(/"unitId":"([^"]+)"/g)].map((match) => match[1]);
  const first = ids[0] ?? "none";
  const second = ids[1] ?? first;
  return JSON.stringify({
    summary: [
      { text: `Kurzfassung zu ${entityName}.`, unitIds: ids.length > 0 ? ids : [first] },
      { text: "Block ohne gültigen Beleg.", unitIds: ["unit-gibt-es-nicht"] },
    ],
    prose: [{ heading: "Überblick", blocks: [{ text: `Ausführlicher Text zu ${entityName}.`, unitIds: [first, second] }] }],
    steckbrief: [{ label: "Rolle", text: `Belegter Steckbrief-Fakt zu ${entityName}.`, unitIds: [first] }],
    conflicts: [],
  });
}

function correctionResponseFor(userText: string): string {
  if (/^Modus: add$/m.test(userText)) {
    return JSON.stringify({
      correctedText: "Anna ist seit 2024 im Vorstand.",
      explanation: "Als neuer Fakt aus dem Nutzerfeedback formuliert.",
    });
  }
  return JSON.stringify({
    correctedText: "Anna leitet das Projekt Alpha – korrigierte Kurzfassung.",
    explanation: "Feedback in den Blocktext übernommen.",
  });
}

function installFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : String((input as { url?: string }).url ?? "");
      let body: unknown = init?.body;
      if (typeof body === "string") {
        try {
          body = JSON.parse(body);
        } catch {
          // Text
        }
      }
      if (url.includes("chat-ai.academiccloud.de/v1/models")) {
        return jsonResponse({ object: "list", data: GWDG_CATALOG });
      }
      if (url.includes("chat-ai.academiccloud.de/v1/chat/completions")) {
        const parsed = body as {
          model?: string;
          messages?: Array<{ role: string; content?: string | null }>;
        };
        const system =
          parsed.messages
            ?.filter((message) => message.role === "system")
            .map((message) => message.content ?? "")
            .join("\n") ?? "";
        const user =
          parsed.messages
            ?.filter((message) => message.role === "user")
            .map((message) => message.content ?? "")
            .join("\n") ?? "";
        net.chatCalls.push({ system, user });
        if (system.includes("Wissens-Destillations-Assistent")) {
          return textResponse(distillationFor(user), parsed.model ?? "glm-5.3-flash");
        }
        if (system.includes("Du bist ein Redakteur für ein persönliches KI-Wiki")) {
          return textResponse(wikiResponseFor(user), parsed.model ?? "glm-5.3-flash");
        }
        if (system.includes("Redaktionsassistent")) {
          return textResponse(correctionResponseFor(user), parsed.model ?? "glm-5.3-flash");
        }
        return textResponse("OK", parsed.model ?? "glm-5.3-flash");
      }
      return jsonResponse({ error: { message: `unexpected request ${url}` } }, 404);
    })
  );
}

/* --------------------------------- Fixtures -------------------------------- */

interface RawNoteSpec {
  id?: string;
  title: string;
  body: string;
  date?: string;
  tags?: string[];
  people?: string[];
}

function writeRawNote(userId: string, spec: RawNoteSpec): { id: string; path: string } {
  const id = spec.id ?? uuid();
  const date = spec.date ?? "2026-12-01";
  const rawPath = `raw/notes/${date.slice(0, 4)}/${date}_120000_${id}.md`;
  const content = serializeVaultMarkdown(
    {
      kind: "note",
      title: spec.title,
      source: "vault",
      source_id: id,
      date,
      created_at: `${date}T12:00:00.000Z`,
      ...(spec.tags ? { tags: spec.tags } : {}),
      ...(spec.people ? { people: spec.people } : {}),
    },
    spec.body
  );
  writeRaw(userId, { path: rawPath, content, kind: "note", sourceId: id, source: "vault", createdAt: `${date}T12:00:00.000Z` });
  return { id, path: rawPath };
}

function insertNote(
  userId: string,
  input: {
    id?: string;
    kind: "text" | "audio";
    title: string;
    body?: string | null;
    isMitschnitt?: boolean;
    occasion?: string | null;
    participants?: string[];
    createdAt?: Date;
  }
): string {
  const id = input.id ?? uuid();
  const createdAt = input.createdAt ?? new Date(2026, 11, 15, 12, 0, 0);
  getDb()
    .insert(notes)
    .values({
      id,
      userId,
      kind: input.kind,
      title: input.title,
      body: input.kind === "text" ? input.body ?? null : null,
      isMitschnitt: Boolean(input.isMitschnitt),
      occasion: input.occasion ?? null,
      participantsJson: JSON.stringify(input.participants ?? []),
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  return id;
}

interface RecordingSpec {
  id?: string;
  ownerType?: string;
  ownerId: string;
  privacy?: "cloud" | "local_only";
  ordinal?: number;
  transcriptRawPath?: string | null;
}

function insertRecording(userId: string, input: RecordingSpec): string {
  const id = input.id ?? uuid();
  const startedAt = new Date(2026, 11, 15, 12, 0, 0);
  getDb()
    .insert(recordings)
    .values({
      id,
      userId,
      ownerType: input.ownerType ?? "note",
      ownerId: input.ownerId,
      ordinal: input.ordinal ?? 0,
      filename: `${id}.webm`,
      mimeType: "audio/webm",
      byteSize: 1000,
      chunkCount: 1,
      durationMs: 9000,
      language: "de",
      status: "done",
      rawPath: null,
      sha256: null,
      backend: "parakeet",
      privacy: input.privacy ?? "cloud",
      backendModel: "test-model",
      providerRequestId: null,
      transcriptRawPath: input.transcriptRawPath ?? null,
      startedAt,
      createdAt: startedAt,
    })
    .run();
  return id;
}

interface SegmentSpec {
  text: string;
  startMs: number;
  endMs: number;
  speaker?: string | null;
}

function insertSegments(recordingId: string, segments: SegmentSpec[]): void {
  segments.forEach((segment, index) => {
    getDb()
      .insert(transcriptSegments)
      .values({
        id: uuid(),
        recordingId,
        idx: index,
        startMs: segment.startMs,
        endMs: segment.endMs,
        text: segment.text,
        speaker: segment.speaker ?? null,
      })
      .run();
  });
}

const AUDIO_SEGMENTS: SegmentSpec[] = [
  { text: "Wir treffen uns am Freitag mit Anna.", startMs: 0, endMs: 4000, speaker: "SPEAKER_00" },
  { text: "Ich übernehme die Dokumentation bis nächste Woche.", startMs: 4000, endMs: 9000, speaker: "SPEAKER_01" },
];

interface AudioNoteFixture {
  noteId: string;
  recordingId: string;
  rawTranscriptPath: string;
}

function createMitschnittNote(
  userId: string,
  options: {
    title?: string;
    privacy?: "cloud" | "local_only";
    segments?: SegmentSpec[];
    isMitschnitt?: boolean;
    occasion?: string | null;
    participants?: string[];
    withRawTranscript?: boolean;
  } = {}
): AudioNoteFixture {
  const noteId = insertNote(userId, {
    kind: "audio",
    title: options.title ?? "Mitschnitt Projekt Alpha",
    isMitschnitt: options.isMitschnitt ?? true,
    occasion: options.occasion,
    participants: options.participants,
    createdAt: new Date(2026, 11, 15, 12, 0, 0),
  });
  const recordingId = uuid();
  const rawTranscriptPath = options.withRawTranscript
    ? `raw/transcripts/2026/2026-12-15_120000_${recordingId}_r1.md`
    : null;
  insertRecording(userId, {
    id: recordingId,
    ownerId: noteId,
    privacy: options.privacy ?? "cloud",
    transcriptRawPath: rawTranscriptPath,
  });
  if (rawTranscriptPath) {
    const content = serializeVaultMarkdown(
      {
        kind: "transcript",
        title: "Transkript 2026-12-15",
        source: "vault",
        source_id: recordingId,
        recording_id: recordingId,
        date: "2026-12-15",
        created_at: "2026-12-15T12:00:00.000Z",
      },
      "[00:00–00:04] SPEAKER_00: Wir treffen uns am Freitag mit Anna.\n[00:04–00:09] SPEAKER_01: Ich übernehme die Dokumentation bis nächste Woche."
    );
    writeRaw(userId, {
      path: rawTranscriptPath,
      content,
      kind: "transcript",
      sourceId: recordingId,
      source: "vault",
      createdAt: "2026-12-15T12:00:00.000Z",
    });
  }
  insertSegments(recordingId, options.segments ?? AUDIO_SEGMENTS);
  return { noteId, recordingId, rawTranscriptPath: rawTranscriptPath ?? "" };
}

function rawNoteSeed(userId: string): { id: string; path: string } {
  return writeRawNote(userId, {
    title: "Projektnotiz",
    date: "2026-12-01",
    tags: ["Projekt Alpha", "Dokumentation"],
    people: ["Anna", "Ben"],
    body:
      "Das Projekt Alpha startet am Freitag. Anna leitet das Projekt. " +
      "Wir haben entschieden, dass das Treffen am Montag stattfindet. " +
      "Offene Frage: Wer übernimmt die Dokumentation? " +
      "Ben soll die Dokumentation bis 2027-01-15 erstellen.",
  });
}

async function seedKey(): Promise<void> {
  const res = await app.inject({
    method: "PUT",
    url: "/api/auth/me/ai-key",
    headers: headers(),
    payload: { provider: "gwdg", key: "gwdg-knowledge-test-key-123456" },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function evaluateAndDrain(noteId: string): Promise<void> {
  const res = await api("POST", `/api/knowledge/notes/${noteId}/evaluate`, {});
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  await drainKnowledgeJobs(ownerId);
}

async function buildWikiAndDrain(pagePath: string): Promise<void> {
  const res = await api("POST", "/api/knowledge/wiki/build", { pagePath });
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  await drainKnowledgeJobs(ownerId);
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-knowledge-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  stopKnowledgeScheduler();
  await app.close();
  configureVaultRootForTests(null);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
  } catch {
    // Windows hält Dateien evtl. kurz.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetLoginThrottle();
  configureAiQueueForTests({ requestsPerSecond: 1000, maxAttempts: 2, dailyLimit: 1000, maxRetryAfterSec: 60, retryBaseMs: 5 });
  net.chatCalls = [];
  installFetch();
  ownerId = await seedUser("knowledge_owner");
  ownerToken = await login("knowledge_owner@knowledge.test");
  await seedKey();
});

afterEach(async () => {
  stopKnowledgeScheduler();
  resetAiQueueForTests();
  vi.unstubAllGlobals();
});

/* ---------------------------------- Tests ---------------------------------- */

describe("Wissens-KI – Einstellungen, Quellen und Lokal-only", () => {
  it("liefert Einstellungen, teilt includeLocalOnly mit der Entitäts-KI und validiert streng", async () => {
    let res = await api("GET", "/api/knowledge/settings");
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      autoEvaluateMitschnitte: false,
      autoMaintainWiki: false,
      includeLocalOnly: false,
      aiProvider: "gwdg",
      hasAiKey: true,
    });

    res = await api("PUT", "/api/knowledge/settings", { autoEvaluateMitschnitte: true, includeLocalOnly: true });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ autoEvaluateMitschnitte: true, includeLocalOnly: true });
    expect(getEntityAiSettings(ownerId).includeLocalOnly).toBe(true);

    res = await api("PUT", "/api/knowledge/settings", { unknown: true });
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");

    res = await api("PUT", "/api/knowledge/settings", { includeLocalOnly: false });
    expect(res.statusCode).toBe(200);
    expect(getEntityAiSettings(ownerId).includeLocalOnly).toBe(false);
    expect(res.body.autoEvaluateMitschnitte).toBe(true);
  });

  it("enumeriert Raw-, DB- und Audio-Notiz-Quellen und respektiert local_only", async () => {
    const raw = rawNoteSeed(ownerId);
    const cloud = createMitschnittNote(ownerId, { withRawTranscript: true });
    const local = createMitschnittNote(ownerId, {
      title: "Mitschnitt lokal",
      privacy: "local_only",
      segments: [{ text: "Lokales Gespräch mit Clara.", startMs: 0, endMs: 3000, speaker: "SPEAKER_00" }],
    });
    const textNoteId = insertNote(ownerId, {
      kind: "text",
      title: "Textnotiz",
      body: "Eine Textnotiz über ein Thema.",
      createdAt: new Date(2026, 11, 10, 12, 0, 0),
    });
    const journalId = uuid();
    getDb()
      .insert(journalEntries)
      .values({
        id: journalId,
        userId: ownerId,
        entryDate: "2026-12-11",
        text: "Tagebucheintrag über ein Gespräch.",
        createdAt: new Date(2026, 11, 11, 12, 0, 0),
        updatedAt: new Date(2026, 11, 11, 12, 0, 0),
      })
      .run();
    const journalRecordingId = uuid();
    insertRecording(ownerId, {
      id: journalRecordingId,
      ownerType: "journal_entry",
      ownerId: journalId,
      privacy: "cloud",
    });
    const journalTranscriptPath = `raw/transcripts/2026/2026-12-11_120000_${journalRecordingId}.md`;
    writeRaw(ownerId, {
      path: journalTranscriptPath,
      content: serializeVaultMarkdown(
        {
          kind: "transcript",
          title: "Transkript 2026-12-11",
          source: "vault",
          source_id: journalRecordingId,
          recording_id: journalRecordingId,
          date: "2026-12-11",
        },
        "[00:00–00:03] SPEAKER_00: Tagebuchgespräch."
      ),
      kind: "transcript",
      sourceId: journalRecordingId,
      source: "vault",
    });

    let res = await api("GET", "/api/knowledge/status");
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    // 5 auswertbare Quellen: Raw-Notiz, Audio-Cloud, Audio-Lokal, Textnotiz, Tagebuch;
    // das Rohtranskript der Notiz ist ausgeschlossen (kanonisches Transkript),
    // das Rohtranskript der Tagebuch-Aufnahme ist eine eigene Vault-Quelle.
    expect(res.body.sourcesTotal).toBe(6);
    expect(res.body.sourcesEligible).toBe(5);
    expect(res.body.localOnlyExcluded).toBe(1);
    expect(res.body.pending).toBe(5);
    expect(res.body.distilled).toBe(0);
    expect(res.body.entityPages).toBeGreaterThan(0);

    // Quellenansicht: Audio-Notiz über kanonisches Transkript, inkl. Sprecher.
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`note:${cloud.noteId}`)}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      sourceKey: `note:${cloud.noteId}`,
      sourceType: "note",
      kind: "audio",
      noteId: cloud.noteId,
      isTranscript: true,
    });
    expect(res.body.text).toContain("Wir treffen uns am Freitag mit Anna.");
    expect(res.body.segments).toHaveLength(2);
    expect(res.body.segments[0]).toMatchObject({
      recordingId: cloud.recordingId,
      idx: 0,
      startMs: 0,
      endMs: 4000,
      speaker: "SPEAKER_00",
    });

    // Rohtranskript der Notiz darf nicht als Vault-Quelle auftauchen.
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`vault:${cloud.rawTranscriptPath}`)}`);
    expect(res.statusCode).toBe(404);

    // Rohtranskript der Tagebuch-Aufnahme ist eine Vault-Quelle.
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`vault:${journalTranscriptPath}`)}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ sourceType: "vault", kind: "transcript", isTranscript: true });
    expect(res.body.segments[0].text).toBe("Tagebuchgespräch.");

    // Raw-Notiz + Textnotiz + Tagebuch als weitere Quellen.
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`vault:${raw.path}`)}`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ sourceType: "vault", kind: "note", isTranscript: false });
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`note:${textNoteId}`)}`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ sourceType: "note", kind: "note", isTranscript: false });
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`journal_entry:${journalId}`)}`);
    expect(res.statusCode).toBe(200);
    expect(res.body.title).toBe("Tagebuch 2026-12-11");

    // Ungültige/fehlende Quellen.
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent("foo:bar")}`);
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe("KNOWLEDGE_SOURCE_KEY_INVALID");
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent("note:does-not-exist")}`);
    expect(res.statusCode).toBe(404);
    expect(res.body.error.code).toBe("KNOWLEDGE_SOURCE_NOT_FOUND");

    // Lokal-only: Bewertung blockiert, Sync überspringt.
    res = await api("POST", `/api/knowledge/notes/${local.noteId}/evaluate`, {});
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe("LOCAL_ONLY_EXCLUDED");

    res = await api("POST", "/api/knowledge/sync", {});
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ queued: 5, alreadyDone: 0, skippedLocalOnly: 1 });
    await drainKnowledgeJobs(ownerId);
    res = await api("GET", "/api/knowledge/status");
    expect(res.body.distilled).toBe(5);
    expect(res.body.pending).toBe(0);

    // Mit Opt-in wird die lokale Quelle freigegeben und sync lädt nur sie nach.
    res = await api("PUT", "/api/knowledge/settings", { includeLocalOnly: true });
    expect(res.statusCode).toBe(200);
    res = await api("GET", "/api/knowledge/status");
    expect(res.body.sourcesTotal).toBe(6);
    expect(res.body.sourcesEligible).toBe(6);
    expect(res.body.localOnlyExcluded).toBe(0);
    expect(res.body.distilled).toBe(5);
    res = await api("POST", "/api/knowledge/sync", {});
    expect(res.body).toEqual({ queued: 1, alreadyDone: 5, skippedLocalOnly: 0 });
    await drainKnowledgeJobs(ownerId);
    res = await api("GET", `/api/knowledge/notes/${local.noteId}`);
    expect(res.statusCode).toBe(200);
    expect(res.body.evaluation.status).toBe("done");
    expect(res.body.evaluation.provider).toBe("gwdg");
    expect(res.body.evaluation.model).toBeTruthy();
  });
});

describe("Wissens-KI – Destillat, Anker, Dossier und Auto-Fill", () => {
  it("evaluiert einen Mitschnitt, validiert Zitate, leitet Anker ab und befüllt leere Metadaten", async () => {
    const raw = rawNoteSeed(ownerId);
    const mitschnitt = createMitschnittNote(ownerId);

    // Versionierung: identische Fassung ist idempotent, Änderung erzeugt Version 2.
    let version = await createCanonicalTranscriptVersion(ownerId, mitschnitt.noteId, "transcription");
    expect(version?.version).toBe(1);
    const sameAgain = await createCanonicalTranscriptVersion(ownerId, mitschnitt.noteId, "edit");
    expect(sameAgain?.id).toBe(version?.id);
    expect(sameAgain?.version).toBe(1);
    const nonAudio = insertNote(ownerId, { kind: "text", title: "Text", body: "Inhalt" });
    expect(await createCanonicalTranscriptVersion(ownerId, nonAudio, "edit")).toBeNull();
    expect(await createCanonicalTranscriptVersion(ownerId, uuid(), "edit")).toBeNull();

    // Fehlerfälle vor der Auswertung.
    let res = await api("POST", `/api/knowledge/notes/${nonAudio}/evaluate`, {});
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe("NOT_A_MITSCHNITT");
    const plainAudio = createMitschnittNote(ownerId, {
      title: "Audio ohne Mitschnitt",
      isMitschnitt: false,
      segments: [{ text: "Kein Mitschnitt.", startMs: 0, endMs: 1000 }],
    });
    res = await api("POST", `/api/knowledge/notes/${plainAudio.noteId}/evaluate`, {});
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe("NOT_A_MITSCHNITT");
    const emptyAudio = insertNote(ownerId, { kind: "audio", title: "Leer", isMitschnitt: true });
    res = await api("POST", `/api/knowledge/notes/${emptyAudio}/evaluate`, {});
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe("TRANSCRIPT_NOT_READY");
    res = await api("GET", `/api/knowledge/notes/${uuid()}`);
    expect(res.statusCode).toBe(404);

    // Auswertung einreihen; doppelter Klick erzeugt keinen zweiten Job.
    res = await api("POST", `/api/knowledge/notes/${mitschnitt.noteId}/evaluate`, {});
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ queued: true, alreadyQueued: false });
    res = await api("POST", `/api/knowledge/notes/${mitschnitt.noteId}/evaluate`, {});
    expect(res.body).toEqual({ queued: true, alreadyQueued: true });
    res = await api("GET", `/api/knowledge/notes/${mitschnitt.noteId}`);
    expect(res.body.evaluation.status).toBe("queued");
    expect(res.body.evaluation.canEvaluate).toBe(true);
    expect(res.body.evaluation.blockReason).toBeNull();
    expect(res.body.transcript.hasTranscript).toBe(true);
    expect(res.body.transcript.version).toBe(1);
    expect(res.body.transcript.speakerLabels).toEqual(["SPEAKER_00", "SPEAKER_01"]);
    expect(res.body.transcript.privacy).toBe("cloud");

    await drainKnowledgeJobs(ownerId);

    res = await api("GET", `/api/knowledge/notes/${mitschnitt.noteId}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const view = res.body;
    expect(view.isMitschnitt).toBe(true);
    expect(view.evaluation.status).toBe("done");
    expect(view.evaluation.summary).toBe("Gespräch über das Projekt Alpha und die Dokumentation.");
    expect(view.evaluation.participants).toEqual([
      { name: "Anna", role: "Leitung" },
      { name: "Ben", role: null },
    ]);
    expect(view.evaluation.occasion).toBe("Projektmeeting");
    // Ungültige Zitate wurden verworfen (5 abgegeben, 1 unbelegt -> 2 gültige).
    expect(view.evaluation.units).toHaveLength(2);
    expect(view.evaluation.units.map((unit: any) => unit.id)).toEqual(["u1", "u2"]);
    const [fact, action] = view.evaluation.units;
    expect(fact).toMatchObject({
      type: "fact",
      text: "Anna nimmt am Freitag am Treffen teil.",
      quote: "Wir treffen uns am Freitag mit Anna.",
      anchor: {
        recordingId: mitschnitt.recordingId,
        startMs: 0,
        endMs: 4000,
        segmentIdxs: [0],
        speaker: "SPEAKER_00",
      },
    });
    expect(fact.entities).toEqual([
      { name: "Anna", type: "person" },
      { name: "Projekt Alpha", type: "theme" },
    ]);
    expect(action).toMatchObject({
      type: "action_item",
      owner: "Ben",
      dueDate: "2027-01-15",
      anchor: {
        recordingId: mitschnitt.recordingId,
        startMs: 4000,
        endMs: 9000,
        segmentIdxs: [1],
        speaker: "SPEAKER_01",
      },
    });
    expect(view.evaluation.dossier.facts).toHaveLength(1);
    expect(view.evaluation.dossier.actionItems).toHaveLength(1);
    expect(view.evaluation.dossier.decisions).toHaveLength(0);
    expect(view.evaluation.dossier.openQuestions).toHaveLength(0);

    // Auto-Fill: leere Notiz-Metadaten wurden gesetzt.
    expect(view.occasion).toBe("Projektmeeting");
    expect(view.participants).toEqual(["Anna", "Ben"]);

    // Destillat liegt als versteckte JSON-Datei im Vault (nicht als .md).
    const rawFile = readDerivedFile(ownerId, DISTILLATES_PATH);
    expect(rawFile).toBeTruthy();
    expect(JSON.parse(rawFile!).items[`note:${mitschnitt.noteId}`].units).toHaveLength(2);

    // Manuelle Metadaten werden beim Auto-Fill nicht überschrieben.
    const manual = createMitschnittNote(ownerId, { occasion: "Manuell", participants: ["Carla"] });
    await evaluateAndDrain(manual.noteId);
    res = await api("GET", `/api/knowledge/notes/${manual.noteId}`);
    expect(res.body.evaluation.status).toBe("done");
    expect(res.body.occasion).toBe("Manuell");
    expect(res.body.participants).toEqual(["Carla"]);

    // PATCH einer Aussage: userEdited, neue Werte, 404 bei fehlendem Unit.
    res = await api("PATCH", `/api/knowledge/notes/${mitschnitt.noteId}/distillate/units/u2`, {
      text: "Ben übernimmt die Dokumentation.",
      owner: "Ben",
      dueDate: "2027-02-01",
    });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const patched = res.body.evaluation.units.find((unit: any) => unit.id === "u2");
    expect(patched).toMatchObject({
      text: "Ben übernimmt die Dokumentation.",
      owner: "Ben",
      dueDate: "2027-02-01",
      userEdited: true,
    });
    res = await api("PATCH", `/api/knowledge/notes/${mitschnitt.noteId}/distillate/units/nope`, { text: "x" });
    expect(res.statusCode).toBe(404);
    expect(res.body.error.code).toBe("UNIT_NOT_FOUND");
    res = await api("PATCH", `/api/knowledge/notes/${mitschnitt.noteId}/distillate/units/u1`, {
      dueDate: "not-a-date",
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");

    // Raw-Notiz wurde über sync ausgewertet und hat Anker null (Fließtext).
    res = await api("POST", "/api/knowledge/sync", {});
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    await drainKnowledgeJobs(ownerId);
    res = await api("GET", `/api/knowledge/source?key=${encodeURIComponent(`vault:${raw.path}`)}`);
    expect(res.statusCode).toBe(200);
    const rawNoteDistillate = JSON.parse(readDerivedFile(ownerId, DISTILLATES_PATH)!).items[`vault:${raw.path}`];
    expect(rawNoteDistillate.units).toHaveLength(4);
    expect(rawNoteDistillate.units.every((unit: any) => unit.anchor === null)).toBe(true);
    expect(rawNoteDistillate.units.find((unit: any) => unit.type === "open_question").text).toBe(
      "Wer übernimmt die Dokumentation?"
    );
    expect(rawNoteDistillate.units.find((unit: any) => unit.type === "action_item")).toMatchObject({
      owner: "Ben",
      dueDate: "2027-01-15",
    });
  });

  it("automatische Auswertung: nur bei aktivierter Automatik, frischem Transkript und Schlüssel", async () => {
    const mitschnitt = createMitschnittNote(ownerId, {
      title: "Auto-Mitschnitt",
      segments: [{ text: "Auto Test mit Anna.", startMs: 0, endMs: 2000, speaker: "SPEAKER_00" }],
    });
    // Automatik aus (Default): kein Job.
    let result = await maybeAutoEvaluateNote(ownerId, mitschnitt.noteId);
    expect(result.queued).toBe(false);
    let jobs = getDb().select().from(knowledgeJobs).where(eq(knowledgeJobs.userId, ownerId)).all();
    expect(jobs).toHaveLength(0);

    let res = await api("PUT", "/api/knowledge/settings", { autoEvaluateMitschnitte: true });
    expect(res.statusCode).toBe(200);
    await createCanonicalTranscriptVersion(ownerId, mitschnitt.noteId, "transcription");
    result = await maybeAutoEvaluateNote(ownerId, mitschnitt.noteId);
    // Der Settings-PATCH stößt den Bestandsabgleich sofort an; je nach
    // Zeitpunkt kann der Job daher bereits eingereiht sein.
    expect(result.queued).toBe(true);
    result = await maybeAutoEvaluateNote(ownerId, mitschnitt.noteId);
    expect(result).toMatchObject({ queued: true, alreadyQueued: true });
    await drainKnowledgeJobs(ownerId);
    res = await api("GET", `/api/knowledge/notes/${mitschnitt.noteId}`);
    expect(res.body.evaluation.status).toBe("done");

    // Frisches Destillat wird nicht erneut eingereiht.
    result = await maybeAutoEvaluateNote(ownerId, mitschnitt.noteId);
    expect(result.queued).toBe(false);

    // Segment geändert -> neue kanonische Version; Destillat wird veraltet und neu eingereiht.
    getDb().delete(transcriptSegments).where(eq(transcriptSegments.recordingId, mitschnitt.recordingId)).run();
    insertSegments(mitschnitt.recordingId, [
      { text: "Geändertes Transkript mit Anna.", startMs: 0, endMs: 2500, speaker: "SPEAKER_00" },
    ]);
    const editVersion = await createCanonicalTranscriptVersion(ownerId, mitschnitt.noteId, "edit");
    expect(editVersion?.version).toBe(2);
    res = await api("GET", `/api/knowledge/notes/${mitschnitt.noteId}`);
    expect(res.body.evaluation.status).toBe("stale");
    expect(res.body.transcript.version).toBe(2);
    result = await maybeAutoEvaluateNote(ownerId, mitschnitt.noteId);
    expect(result).toMatchObject({ queued: true, alreadyQueued: false });
    await drainKnowledgeJobs(ownerId);
    res = await api("GET", `/api/knowledge/notes/${mitschnitt.noteId}`);
    expect(res.body.evaluation.status).toBe("done");

    // Ohne Schlüssel wird nichts automatisch eingereiht.
    res = await api("DELETE", "/api/auth/me/ai-key?provider=gwdg");
    expect(res.statusCode).toBe(200);
    const other = createMitschnittNote(ownerId, {
      title: "Auto ohne Schlüssel",
      segments: [{ text: "Noch ein Test.", startMs: 0, endMs: 1000 }],
    });
    await createCanonicalTranscriptVersion(ownerId, other.noteId, "transcription");
    result = await maybeAutoEvaluateNote(ownerId, other.noteId);
    expect(result.queued).toBe(false);
  });

  it("nutzt bei fehlenden Segmenten das Rohtranskript als kanonischen Fallback", async () => {
    const noteId = insertNote(ownerId, {
      kind: "audio",
      title: "Mitschnitt Raw-Fallback",
      isMitschnitt: true,
      createdAt: new Date(2026, 11, 16, 12, 0, 0),
    });
    const recordingId = uuid();
    const rawPath = `raw/transcripts/2026/2026-12-16_120000_${recordingId}_r1.md`;
    insertRecording(ownerId, {
      id: recordingId,
      ownerId: noteId,
      privacy: "cloud",
      transcriptRawPath: rawPath,
    });
    writeRaw(ownerId, {
      path: rawPath,
      content: serializeVaultMarkdown(
        {
          kind: "transcript",
          title: "Transkript 2026-12-16",
          source: "vault",
          source_id: recordingId,
          recording_id: recordingId,
          date: "2026-12-16",
        },
        "[00:00–00:04] SPEAKER_00: Wir treffen uns am Freitag mit Anna.\n[00:04–00:09] SPEAKER_01: Ich übernehme die Dokumentation bis nächste Woche."
      ),
      kind: "transcript",
      sourceId: recordingId,
      source: "vault",
    });

    let res = await api("GET", `/api/knowledge/notes/${noteId}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.transcript.hasTranscript).toBe(true);
    expect(res.body.transcript.version).toBeNull();
    expect(res.body.transcript.text).toContain("Wir treffen uns am Freitag mit Anna.");
    expect(res.body.transcript.speakerLabels).toEqual(["SPEAKER_00", "SPEAKER_01"]);

    const version = await createCanonicalTranscriptVersion(ownerId, noteId, "transcription");
    expect(version?.version).toBe(1);
    expect(version?.text).toContain("Ich übernehme die Dokumentation bis nächste Woche.");
    res = await api("GET", `/api/knowledge/notes/${noteId}`);
    expect(res.body.transcript.version).toBe(1);

    await evaluateAndDrain(noteId);
    res = await api("GET", `/api/knowledge/notes/${noteId}`);
    expect(res.body.evaluation.status).toBe("done");
    expect(res.body.evaluation.units[0].anchor).toMatchObject({
      recordingId,
      startMs: 0,
      endMs: 4000,
      segmentIdxs: [0],
      speaker: "SPEAKER_00",
    });
  });
});

describe("Wissens-KI – KI-Wiki, Korrekturen und Staleness", () => {
  it("generiert Entitätsseiten mit Belegen, erkennt Staleness und verwaltet Korrekturen", async () => {
    const raw = rawNoteSeed(ownerId);
    const mitschnitt = createMitschnittNote(ownerId);
    await api("POST", "/api/knowledge/sync", {});
    await drainKnowledgeJobs(ownerId);

    // Nicht unterstützte Pfade.
    let res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent("wiki/index.md")}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ supported: false, entity: null, page: null, generation: { status: "none" }, corrections: [] });
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent("../../etc/passwd")}`);
    expect(res.statusCode).toBe(400);

    const annaPath = "wiki/people/anna.md";
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.supported).toBe(true);
    expect(res.body.entity).toMatchObject({ name: "Anna", type: "person", slug: "anna", pagePath: annaPath });
    expect(res.body.page).toBeNull();
    expect(res.body.generation.status).toBe("none");

    // Build vor Generierung: Korrektur ist nicht möglich.
    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "add",
      feedback: "Anna ist im Vorstand.",
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe("KNOWLEDGE_WIKI_PAGE_MISSING");

    res = await api("POST", "/api/knowledge/wiki/build", { pagePath: "wiki/index.md" });
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe("KNOWLEDGE_WIKI_PATH_INVALID");
    res = await api("POST", "/api/knowledge/wiki/build", { pagePath: "wiki/people/gibt-es-nicht.md" });
    expect(res.statusCode).toBe(404);
    res = await api("POST", "/api/knowledge/wiki/build", {});
    expect(res.statusCode).toBe(400);

    await buildWikiAndDrain(annaPath);
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.generation).toMatchObject({ status: "ready", error: null, provider: "gwdg" });
    expect(res.body.generation.model).toBeTruthy();
    const page = res.body.page;
    expect(page).toBeTruthy();
    expect(page.entity).toEqual({ id: expect.any(String), name: "Anna", type: "person", slug: "anna" });
    expect(page.stale).toBe(false);
    expect(page.summary).toHaveLength(1);
    expect(page.summary[0].id).toBe("summary-1");
    expect(page.summary[0].origin).toBe("ai");
    expect(page.summary[0].text).toBe("Kurzfassung zu Anna.");
    expect(page.summary[0].citations.length).toBeGreaterThanOrEqual(2);
    const audioCitation = page.summary[0].citations.find((citation: any) => citation.sourceKey === `note:${mitschnitt.noteId}`);
    expect(audioCitation).toMatchObject({
      sourceKey: `note:${mitschnitt.noteId}`,
      sourceKind: "audio",
      noteId: mitschnitt.noteId,
      quote: "Wir treffen uns am Freitag mit Anna.",
      anchor: {
        recordingId: mitschnitt.recordingId,
        startMs: 0,
        endMs: 4000,
        segmentIdxs: [0],
        speaker: "SPEAKER_00",
      },
    });
    expect(page.prose[0]).toMatchObject({ heading: "Überblick" });
    expect(page.prose[0].blocks[0].id).toBe("prose-1");
    expect(page.steckbrief[0]).toMatchObject({ id: "steckbrief-1", label: "Rolle" });
    expect(page.steckbrief).toHaveLength(1); // ungültiger Block ohne Beleg wurde verworfen
    expect(page.conflicts).toEqual([]);
    expect(page.coverage).toMatchObject({ sources: 2, sourcesUsed: 2 });
    expect(page.coverage.units).toBe(6);
    expect(page.corrections).toEqual({ accepted: 0 });
    expect(res.body.corrections).toEqual([]);

    // Stale durch Änderung eines relevanten Bausteins (PATCH).
    res = await api("PATCH", `/api/knowledge/notes/${mitschnitt.noteId}/distillate/units/u1`, {
      text: "Anna nimmt am Freitag am Treffen teil (aktualisiert).",
    });
    expect(res.statusCode).toBe(200);
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.body.page.stale).toBe(true);
    expect(res.body.generation.status).toBe("stale");
    expect(res.body.page.summary[0].text).toBe("Kurzfassung zu Anna.");

    // Korrekturvorschlag (replace) validiert Block + Auswahl.
    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "replace",
      blockId: "summary-1",
      selectedText: "Kurzfassung",
      feedback: "Bitte präziser formulieren.",
    });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const replaceCorrection = res.body.correction;
    expect(replaceCorrection).toMatchObject({
      pagePath: annaPath,
      mode: "replace",
      blockId: "summary-1",
      selectedText: "Kurzfassung",
      feedback: "Bitte präziser formulieren.",
      originalText: "Kurzfassung zu Anna.",
      proposedText: "Anna leitet das Projekt Alpha – korrigierte Kurzfassung.",
      explanation: "Feedback in den Blocktext übernommen.",
      userEvidence: null,
      status: "proposed",
      resolvedAt: null,
    });
    expect(replaceCorrection.sourceGeneratedAt).toBe(page.generatedAt);
    expect(replaceCorrection.id).toBeTruthy();

    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "replace",
      blockId: "summary-1",
      selectedText: "kommt nicht vor",
      feedback: "x",
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe("KNOWLEDGE_SELECTION_INVALID");
    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "replace",
      blockId: "summary-99",
      selectedText: "Kurzfassung",
      feedback: "x",
    });
    expect(res.statusCode).toBe(404);
    expect(res.body.error.code).toBe("KNOWLEDGE_BLOCK_NOT_FOUND");
    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "replace",
      feedback: "x",
    });
    expect(res.statusCode).toBe(400);

    res = await api("GET", `/api/knowledge/corrections?pagePath=${encodeURIComponent(annaPath)}`);
    expect(res.statusCode).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].id).toBe(replaceCorrection.id);

    // Übernehmen: Overlay ersetzt den Block, Belege bleiben erhalten.
    res = await api("POST", `/api/knowledge/corrections/${replaceCorrection.id}/accept`, {});
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.correction).toMatchObject({ status: "accepted", id: replaceCorrection.id });
    expect(res.body.correction.resolvedAt).toBeTruthy();
    expect(res.body.page.summary[0]).toMatchObject({
      id: "summary-1",
      text: "Anna leitet das Projekt Alpha – korrigierte Kurzfassung.",
      origin: "user_correction",
      correctionId: replaceCorrection.id,
      feedback: "Bitte präziser formulieren.",
    });
    expect(res.body.page.summary[0].citations.length).toBeGreaterThanOrEqual(2);
    expect(res.body.page.corrections).toEqual({ accepted: 1 });

    // GET wendet das Overlay idempotent erneut an.
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.body.page.summary[0].text).toBe("Anna leitet das Projekt Alpha – korrigierte Kurzfassung.");
    expect(res.body.page.corrections).toEqual({ accepted: 1 });

    // Fakt ergänzen (add) -> Bestätigen -> neuer Steckbrief-Block.
    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "add",
      feedback: "Anna ist seit 2024 im Vorstand.",
      userEvidence: "Mitgliederversammlung 2024",
    });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const addCorrection = res.body.correction;
    expect(addCorrection).toMatchObject({
      mode: "add",
      blockId: null,
      selectedText: null,
      feedback: "Anna ist seit 2024 im Vorstand.",
      userEvidence: "Mitgliederversammlung 2024",
      proposedText: "Anna ist seit 2024 im Vorstand.",
      status: "proposed",
    });
    res = await api("POST", `/api/knowledge/corrections/${addCorrection.id}/accept`, {});
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const addedBlock = res.body.page.steckbrief.find((block: any) => block.correctionId === addCorrection.id);
    expect(addedBlock).toMatchObject({
      id: `correction-${addCorrection.id}`,
      label: "Nutzerergänzung",
      text: "Anna ist seit 2024 im Vorstand.",
      origin: "user_correction",
      citations: [],
    });
    expect(res.body.page.corrections).toEqual({ accepted: 2 });

    // Ablehnen + Konflikt bei bereits entschiedenen Korrekturen.
    res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "replace",
      blockId: "prose-1",
      selectedText: "Ausführlicher Text",
      feedback: "Kürzer.",
    });
    expect(res.statusCode).toBe(200);
    const rejectId = res.body.correction.id;
    res = await api("POST", `/api/knowledge/corrections/${rejectId}/reject`, {});
    expect(res.statusCode).toBe(200);
    expect(res.body.correction.status).toBe("rejected");
    res = await api("POST", `/api/knowledge/corrections/${rejectId}/accept`, {});
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe("KNOWLEDGE_CORRECTION_RESOLVED");
    res = await api("POST", `/api/knowledge/corrections/${replaceCorrection.id}/reject`, {});
    expect(res.statusCode).toBe(409);
    res = await api("POST", `/api/knowledge/corrections/${uuid()}/accept`, {});
    expect(res.statusCode).toBe(404);

    // Neugenerierung: Korrekturen gehen als verbindlicher Kontext mit und
    // werden danach als Overlay erneut angewendet.
    net.chatCalls = [];
    await buildWikiAndDrain(annaPath);
    const wikiCalls = net.chatCalls.filter((call) => call.system.includes("KI-Wiki"));
    expect(wikiCalls.length).toBeGreaterThanOrEqual(1);
    expect(wikiCalls[0].user).toContain("Verbindliche Nutzerkorrekturen");
    expect(wikiCalls[0].user).toContain("Anna ist seit 2024 im Vorstand.");
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.body.generation.status).toBe("ready");
    expect(res.body.page.stale).toBe(false);
    expect(res.body.page.summary[0].text).toBe("Anna leitet das Projekt Alpha – korrigierte Kurzfassung.");
    expect(res.body.page.summary[0].origin).toBe("user_correction");
    const readdedBlock = res.body.page.steckbrief.find((block: any) => block.correctionId === addCorrection.id);
    expect(readdedBlock).toBeTruthy();
    expect(res.body.page.corrections).toEqual({ accepted: 2 });
    expect(res.body.corrections.filter((c: any) => c.status === "accepted")).toHaveLength(2);

    // Quelle ändert sich -> Wiki wird bereits vor der Neudestillation stale.
    getDb().delete(transcriptSegments).where(eq(transcriptSegments.recordingId, mitschnitt.recordingId)).run();
    insertSegments(mitschnitt.recordingId, [
      { text: "Wir treffen uns am Freitag mit Anna und Ben.", startMs: 0, endMs: 4000, speaker: "SPEAKER_00" },
      { text: "Ich übernehme die Dokumentation bis nächste Woche.", startMs: 4000, endMs: 9000, speaker: "SPEAKER_01" },
    ]);
    await createCanonicalTranscriptVersion(ownerId, mitschnitt.noteId, "edit");
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.body.page.stale).toBe(true);
    expect(res.body.generation.status).toBe("stale");

    // Erst neues Destillat, dann build all + Status (sonst bliebe die Seite
    // wegen des veralteten Destillats zu Recht stale).
    await evaluateAndDrain(mitschnitt.noteId);
    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.body.page.stale).toBe(true);

    res = await api("POST", "/api/knowledge/wiki/build", { all: true });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.pagePaths).toEqual(
      expect.arrayContaining(["wiki/people/anna.md", "wiki/people/ben.md", "wiki/themes/projekt-alpha.md", "wiki/themes/dokumentation.md"])
    );
    expect(res.body.queued).toBe(res.body.pagePaths.length);
    await drainKnowledgeJobs(ownerId);
    for (const pagePath of res.body.pagePaths) {
      const pageRes = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(pagePath)}`);
      expect(pageRes.statusCode, JSON.stringify(pageRes.body)).toBe(200);
      expect(pageRes.body.supported).toBe(true);
      expect(pageRes.body.generation.status).toBe("ready");
      expect(pageRes.body.page).toBeTruthy();
    }
    res = await api("GET", "/api/knowledge/status");
    expect(res.body.wikiGenerated).toBeGreaterThanOrEqual(4);
    expect(res.body.wikiStale).toBe(0);
  });

  it("aktualisiert im Automatikmodus vorhandene KI-Seiten nach einer neuen Auswertung", async () => {
    await api("PUT", "/api/knowledge/settings", { autoEvaluateMitschnitte: true });
    rawNoteSeed(ownerId);
    const mitschnitt = createMitschnittNote(ownerId);
    await api("POST", "/api/knowledge/sync", {});
    await drainKnowledgeJobs(ownerId);
    const annaPath = "wiki/people/anna.md";
    await buildWikiAndDrain(annaPath);

    let res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.body.generation.status).toBe("ready");
    expect(res.body.page.stale).toBe(false);

    // Neues Transkript → Seite wird stale; die Auswertung im Automatikmodus
    // aktualisiert die vorhandene Seite ohne zusätzlichen manuellen Build.
    getDb().delete(transcriptSegments).where(eq(transcriptSegments.recordingId, mitschnitt.recordingId)).run();
    insertSegments(mitschnitt.recordingId, [
      { text: "Wir treffen uns am Freitag mit Anna.", startMs: 0, endMs: 4000, speaker: "SPEAKER_00" },
      { text: "Ich übernehme die Dokumentation bis nächste Woche.", startMs: 4000, endMs: 9000, speaker: "SPEAKER_01" },
    ]);
    await createCanonicalTranscriptVersion(ownerId, mitschnitt.noteId, "edit");
    await evaluateAndDrain(mitschnitt.noteId);

    res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.generation.status).toBe("ready");
    expect(res.body.page.stale).toBe(false);
  });

  it("Wiki-Automatik erzeugt fehlende KI-Seiten betroffener Entitäten automatisch", async () => {
    await api("PUT", "/api/knowledge/settings", { autoMaintainWiki: true });
    rawNoteSeed(ownerId);
    createMitschnittNote(ownerId);
    await api("POST", "/api/knowledge/sync", {});
    await drainKnowledgeJobs(ownerId);

    const res = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent("wiki/people/anna.md")}`);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.generation.status).toBe("ready");
    expect(res.body.page).not.toBeNull();
  });
});

describe("Wissens-KI – Graph und Aufräumen bei Notizlöschung", () => {
  it("baut ungerichtete, belegte Kanten mit Filtern, Fokus und Wiki-Pfaden", async () => {
    const raw = rawNoteSeed(ownerId);
    const mitschnitt = createMitschnittNote(ownerId);
    await api("POST", "/api/knowledge/sync", {});
    await drainKnowledgeJobs(ownerId);
    await buildWikiAndDrain("wiki/people/anna.md");

    let res = await api("GET", "/api/knowledge/graph");
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const graph = res.body;
    expect(graph.focusNodeId).toBeNull();
    expect(graph.totalNodes).toBe(4);
    expect(graph.totalEdges).toBe(2);
    const nodeByLabel = new Map(graph.nodes.map((node: any) => [node.label, node]));
    expect(nodeByLabel.get("Anna")).toMatchObject({
      type: "person",
      wikiPath: "wiki/people/anna.md",
      hasWikiPage: true,
      evidenceCount: 2,
    });
    expect(nodeByLabel.get("Ben")).toMatchObject({
      type: "person",
      wikiPath: "wiki/people/ben.md",
      hasWikiPage: false,
      evidenceCount: 2,
    });
    expect(nodeByLabel.get("Projekt Alpha")).toMatchObject({ type: "theme", wikiPath: "wiki/themes/projekt-alpha.md", evidenceCount: 3 });
    expect(nodeByLabel.get("Dokumentation")).toMatchObject({ type: "theme", wikiPath: "wiki/themes/dokumentation.md", evidenceCount: 3 });

    const anna = nodeByLabel.get("Anna") as any;
    const alpha = nodeByLabel.get("Projekt Alpha") as any;
    const annaAlpha = graph.edges.find((edge: any) => edge.source === anna.id && edge.target === alpha.id);
    expect(annaAlpha).toBeTruthy();
    expect(annaAlpha.weight).toBe(2);
    expect(annaAlpha.evidence).toHaveLength(2);
    const evidenceSources = annaAlpha.evidence.map((item: any) => item.sourceKey).sort();
    expect(evidenceSources).toEqual([`note:${mitschnitt.noteId}`, `vault:${raw.path}`].sort());
    const audioEvidence = annaAlpha.evidence.find((item: any) => item.sourceKey === `note:${mitschnitt.noteId}`);
    expect(audioEvidence).toMatchObject({
      sourceKey: `note:${mitschnitt.noteId}`,
      sourceTitle: "Mitschnitt Projekt Alpha",
      sourceDate: "2026-12-15",
      noteId: mitschnitt.noteId,
      unitId: "u1",
      text: "Anna nimmt am Freitag am Treffen teil.",
      quote: "Wir treffen uns am Freitag mit Anna.",
      anchor: {
        recordingId: mitschnitt.recordingId,
        startMs: 0,
        endMs: 4000,
        segmentIdxs: [0],
        speaker: "SPEAKER_00",
      },
    });
    expect(audioEvidence.sourceTitle).toBe("Mitschnitt Projekt Alpha");
    expect(graph.edges.every((edge: any) => edge.source < edge.target)).toBe(true);

    // Typfilter.
    res = await api("GET", "/api/knowledge/graph?types=person");
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.nodes.map((node: any) => node.type)).toEqual(["person", "person"]);
    expect(res.body.edges).toHaveLength(0);
    expect(res.body.totalNodes).toBe(2);
    res = await api("GET", "/api/knowledge/graph?types=person,theme");
    expect(res.body.totalNodes).toBe(4);
    expect(res.body.totalEdges).toBe(2);
    res = await api("GET", "/api/knowledge/graph?types=quatsch");
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe("KNOWLEDGE_GRAPH_FILTER_INVALID");

    // Quellfilter + Zeitraumfilter.
    res = await api("GET", `/api/knowledge/graph?source=${encodeURIComponent(`note:${mitschnitt.noteId}`)}`);
    expect(res.body.totalEdges).toBe(2);
    expect(res.body.edges.every((edge: any) => edge.evidence.every((item: any) => item.sourceKey === `note:${mitschnitt.noteId}`))).toBe(true);
    res = await api("GET", "/api/knowledge/graph?from=2026-12-10&to=2026-12-31");
    expect(res.body.totalEdges).toBe(2);
    expect(res.body.edges.every((edge: any) => edge.evidence.every((item: any) => item.sourceKey === `note:${mitschnitt.noteId}`))).toBe(true);
    res = await api("GET", "/api/knowledge/graph?to=2026-12-05");
    expect(res.body.totalEdges).toBe(2);
    expect(res.body.edges.every((edge: any) => edge.evidence.every((item: any) => item.sourceKey === `vault:${raw.path}`))).toBe(true);
    res = await api("GET", "/api/knowledge/graph?from=2027-01-01");
    expect(res.body.nodes).toEqual([]);
    expect(res.body.edges).toEqual([]);
    res = await api("GET", "/api/knowledge/graph?from=2026-13-99");
    expect(res.statusCode).toBe(400);

    // Fokus: BFS 1–2 Schritte, Gesamtzahlen bleiben erhalten.
    res = await api(
      "GET",
      `/api/knowledge/graph?focusPath=${encodeURIComponent("wiki/people/anna.md")}&depth=1`
    );
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.focusNodeId).toBe(anna.id);
    expect(res.body.nodes.map((node: any) => node.id).sort()).toEqual([anna.id, alpha.id].sort());
    expect(res.body.edges).toHaveLength(1);
    expect(res.body.totalNodes).toBe(4);
    expect(res.body.totalEdges).toBe(2);
    res = await api("GET", `/api/knowledge/graph?focus=Anna&depth=2`);
    expect(res.body.focusNodeId).toBe(anna.id);
    expect(res.body.nodes).toHaveLength(2);
    res = await api("GET", `/api/knowledge/graph?focus=wiki/people/ben.md&depth=1`);
    expect(res.body.nodes.map((node: any) => node.label).sort()).toEqual(["Ben", "Dokumentation"]);
    res = await api("GET", `/api/knowledge/graph?focus=Anna&depth=3`);
    expect(res.statusCode).toBe(400);
    res = await api("GET", `/api/knowledge/graph?focus=gibt-es-nicht`);
    expect(res.body.focusNodeId).toBeNull();
    expect(res.body.nodes).toEqual([]);
    expect(res.body.totalNodes).toBe(4);
    res = await api("GET", `/api/knowledge/graph?focusPath=${encodeURIComponent("wiki/people/anna.md")}&types=theme`);
    expect(res.body.nodes).toEqual([]);
    expect(res.body.edges).toEqual([]);
    expect(res.body.focusNodeId).toBe(anna.id);
  });

  it("räumt die komplette Ableitungskette einer gelöschten Notiz inklusive Registry auf", async () => {
    rawNoteSeed(ownerId);
    const mitschnitt = createMitschnittNote(ownerId, { withRawTranscript: true });
    await api("POST", "/api/knowledge/sync", {});
    await drainKnowledgeJobs(ownerId);
    const annaPath = "wiki/people/anna.md";
    await buildWikiAndDrain(annaPath);

    // Eine Korrektur zur betroffenen Seite anlegen und übernehmen.
    let res = await api("POST", "/api/knowledge/corrections", {
      pagePath: annaPath,
      mode: "add",
      feedback: "Anna ist im Vorstand.",
    });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const correctionId = res.body.correction.id;
    res = await api("POST", `/api/knowledge/corrections/${correctionId}/accept`, {});
    expect(res.statusCode).toBe(200);

    // Entitäts-Registry mit KI-Entität (nur aus dem Rohtranskript), manueller
    // Entität und offener Frage befüllen.
    const rawPath = mitschnitt.rawTranscriptPath;
    const now = new Date().toISOString();
    const registry = emptyRegistry(new Date());
    registry.sources[rawPath] = {
      sha256: "abc",
      status: "done",
      provider: "gwdg",
      model: "test-model",
      analyzedAt: now,
      attempts: 1,
    };
    registry.entities.push(
      {
        id: "ai-only",
        type: "person",
        name: "Nur KI",
        aliases: [],
        explicitLabels: [],
        origin: "ai",
        ai: true,
        manual: false,
        ignored: false,
        mentions: [
          {
            id: "mention-ai",
            rawPath,
            surface: "Nur KI",
            confidence: 80,
            provider: "gwdg",
            model: "test-model",
            analyzedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "manual-entity",
        type: "theme",
        name: "Manuelles Thema",
        aliases: [],
        explicitLabels: [],
        origin: "manual",
        ai: false,
        manual: true,
        ignored: false,
        mentions: [
          {
            id: "mention-manual",
            rawPath,
            surface: "Manuelles Thema",
            confidence: 80,
            provider: "gwdg",
            model: "test-model",
            analyzedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      }
    );
    registry.questions.push({
      id: "question-1",
      kind: "vague",
      surface: "Nur KI",
      normalized: "nur ki",
      type: "person",
      typeConfidence: 50,
      typeScores: { person: 50 },
      occurrences: [
        {
          rawPath,
          surface: "Nur KI",
          confidence: 50,
          provider: "gwdg",
          model: "test-model",
          analyzedAt: now,
        },
      ],
      status: "open",
      createdAt: now,
      updatedAt: now,
    });
    writeEntityRegistry(ownerId, registry);
    expect(JSON.parse(readDerivedFile(ownerId, ENTITY_REGISTRY_PATH) ?? "{}").entities).toHaveLength(2);

    // Pending Job + ein laufender Job für die Notiz.
    res = await api("POST", `/api/knowledge/notes/${mitschnitt.noteId}/evaluate`, {});
    expect(res.statusCode).toBe(200);
    const pendingJob = getDb()
      .select()
      .from(knowledgeJobs)
      .where(and(eq(knowledgeJobs.userId, ownerId), eq(knowledgeJobs.kind, "distillate")))
      .all()
      .find((job) => job.status === "pending" && job.targetKey === `note:${mitschnitt.noteId}`);
    expect(pendingJob).toBeTruthy();

    // Aufräumen.
    await cleanupKnowledgeForDeletedNote(ownerId, mitschnitt.noteId, [rawPath]);
    // Idempotent / tolerant gegenüber nicht vorhandenen Dateien.
    await cleanupKnowledgeForDeletedNote(ownerId, mitschnitt.noteId, [rawPath]);

    expect(rawPathExists(ownerId, rawPath)).toBe(false);
    expect(readManifest(ownerId).some((entry) => entry.path === rawPath)).toBe(false);
    expect(
      getDb().select().from(noteTranscriptVersions).where(eq(noteTranscriptVersions.noteId, mitschnitt.noteId)).all()
    ).toHaveLength(0);
    const distillatesAfter = JSON.parse(readDerivedFile(ownerId, DISTILLATES_PATH) ?? '{"items":{}}').items;
    expect(distillatesAfter[`note:${mitschnitt.noteId}`]).toBeUndefined();
    const pageAfter = await api("GET", `/api/knowledge/wiki/page?path=${encodeURIComponent(annaPath)}`);
    expect(pageAfter.body.page).toBeNull();
    const correctionsAfter = await api("GET", `/api/knowledge/corrections?pagePath=${encodeURIComponent(annaPath)}`);
    expect(correctionsAfter.body.items).toEqual([]);
    const jobsAfter = getDb()
      .select()
      .from(knowledgeJobs)
      .where(and(eq(knowledgeJobs.userId, ownerId), inArray(knowledgeJobs.status, ["pending", "running"])))
      .all();
    expect(jobsAfter.filter((job) => job.targetKey === `note:${mitschnitt.noteId}`)).toHaveLength(0);

    const registryAfter = readEntityRegistry(ownerId);
    expect(registryAfter.sources[rawPath]).toBeUndefined();
    expect(registryAfter.entities.find((entity) => entity.id === "ai-only")).toBeUndefined();
    const manualAfter = registryAfter.entities.find((entity) => entity.id === "manual-entity");
    expect(manualAfter).toBeTruthy();
    expect(manualAfter?.mentions).toEqual([]);
    expect(registryAfter.questions.find((question) => question.id === "question-1")).toBeUndefined();

    // Simulation der eigentlichen Notizlöschung (Aufrufer löscht DB-Zeilen).
    getDb().delete(transcriptSegments).where(eq(transcriptSegments.recordingId, mitschnitt.recordingId)).run();
    getDb().delete(recordings).where(eq(recordings.id, mitschnitt.recordingId)).run();
    getDb().delete(notes).where(eq(notes.id, mitschnitt.noteId)).run();

    // Keine Geister-Belege/Graph-Kanten der gelöschten Notiz mehr.
    res = await api("GET", "/api/knowledge/graph");
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(
      res.body.edges.every((edge: any) =>
        edge.evidence.every((item: any) => item.sourceKey !== `note:${mitschnitt.noteId}`)
      )
    ).toBe(true);
    // Die Raw-Notiz bleibt als eigenständige Quelle erhalten.
    expect(res.body.nodes.map((node: any) => node.label).sort()).toEqual(
      expect.arrayContaining(["Anna", "Ben", "Projekt Alpha", "Dokumentation"])
    );
  });
});

describe("Wissens-KI – Kernlogik: Chunking, Validierung, Wiki-Merge, Overlay", () => {
  it("chunked Transkripte mit Überlappung und leitet Zitat-Anker serverseitig ab", () => {
    const segments: KnowledgeSourceSegment[] = [];
    for (let index = 0; index < 70; index += 1) {
      segments.push({
        recordingId: "rec-1",
        idx: index,
        startMs: index * 1000,
        endMs: index * 1000 + 900,
        speaker: index % 2 === 0 ? "SPEAKER_00" : "SPEAKER_01",
        text: `Abschnitt ${index} ` + "inhalt ".repeat(45),
      });
    }
    const chunks = buildKnowledgeChunks({ text: "", segments, isTranscript: true });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.lines.length).toBeGreaterThan(0);
      for (const line of chunk.lines) {
        expect(chunk.text.slice(line.charStart, line.charEnd)).toContain(segments[line.idx].text.trim());
      }
    }
    const firstChunkLast = chunks[0].lines[chunks[0].lines.length - 1].idx;
    const secondChunkFirst = chunks[1].lines[0].idx;
    expect(secondChunkFirst).toBeLessThanOrEqual(firstChunkLast);
    expect(chunks[1].lines.some((line) => line.idx === firstChunkLast)).toBe(true);

    // Normalisiert (Groß/Klein, Leerraum) bleibt das Zitat gültig.
    const overlapText = segments[firstChunkLast].text;
    const quote = `  ${overlapText.toUpperCase().replace(/\s+/g, "   ")}  `;
    const match = validateQuoteInChunk(quote, chunks[1]);
    expect(match).toBeTruthy();
    const anchor = deriveAnchorForQuote(chunks[1], match!);
    expect(anchor).toMatchObject({
      recordingId: "rec-1",
      startMs: firstChunkLast * 1000,
      endMs: firstChunkLast * 1000 + 900,
      segmentIdxs: [firstChunkLast],
      speaker: firstChunkLast % 2 === 0 ? "SPEAKER_00" : "SPEAKER_01",
    });

    // Zitat aus spätem Chunk ist im ersten nicht belegbar; Unsinn ebenso nicht.
    expect(validateQuoteInChunk(segments[segments.length - 1].text, chunks[0])).toBeNull();
    expect(validateQuoteInChunk("Das steht nirgendwo so.", chunks[0])).toBeNull();
  });

  it("chunked Fließtext mit Überlappung; Fließtext-Zitate tragen keinen Anker", () => {
    const paragraph = "Absatz: " + "Wissen über das Projekt Alpha. ".repeat(20);
    const text = Array.from({ length: 40 }, (_, index) => `${index}. ${paragraph}`).join("\n\n");
    const chunks = buildKnowledgeChunks({ text, segments: [], isTranscript: false });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.lines).toEqual([]);
      expect(chunk.text.length).toBeLessThanOrEqual(14500);
    }
    const probe = chunks[0].text.slice(-120).trim();
    expect(probe.length).toBeGreaterThan(20);
    expect(chunks[1].text).toContain(probe);
    const last = chunks[chunks.length - 1];
    const match = validateQuoteInChunk("Wissen über das Projekt Alpha.", last);
    expect(match).toBeTruthy();
    expect(deriveAnchorForQuote(last, match!)).toBeNull();
    expect(validateQuoteInChunk("Nicht enthalten.", last)).toBeNull();
  });

  it("parst Destillationen tolerant, verwirft unbelegte Aussagen und vergibt stabile IDs", () => {
    const segments: KnowledgeSourceSegment[] = [
      { recordingId: "r1", idx: 0, startMs: 0, endMs: 1000, speaker: "SPEAKER_00", text: "Wir treffen uns am Freitag." },
    ];
    const chunk = buildKnowledgeChunks({ text: "", segments, isTranscript: true })[0];
    const payload = {
      summary: "Kurzfassung",
      occasion: null,
      participants: [{ name: "Anna", role: null }, "Ben"],
      topics: ["Thema", "Thema", "Zweites"],
      units: [
        {
          type: "fact",
          text: "Aussage",
          quote: "wir treffen uns   am FREITAG",
          entities: [
            { name: "Anna", type: "person" },
            { name: "X", type: "nope" },
          ],
          owner: null,
          dueDate: null,
        },
        { type: "fact", text: "Fake", quote: "nicht im Chunk", entities: [] },
        { type: "bogus", text: "x", quote: "Wir treffen uns am Freitag." },
      ],
    };
    const content = `Hier ist das JSON:\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\nDanke.`;
    expect(parseJsonLoose('Vorwort ```json\n{"a":1}\n``` Nachwort')).toEqual({ a: 1 });
    const parsed = parseDistillationResponse(content, chunk);
    expect(parsed.summary).toBe("Kurzfassung");
    expect(parsed.participants).toEqual([
      { name: "Anna", role: null },
      { name: "Ben", role: null },
    ]);
    expect(parsed.topics).toEqual(["Thema", "Zweites"]);
    expect(parsed.units).toHaveLength(1);
    expect(parsed.units[0]).toMatchObject({
      id: "u1",
      type: "fact",
      text: "Aussage",
      quote: "wir treffen uns am FREITAG",
      entities: [{ name: "Anna", type: "person" }],
      anchor: {
        recordingId: "r1",
        startMs: 0,
        endMs: 1000,
        segmentIdxs: [0],
        speaker: "SPEAKER_00",
      },
    });
    expect(() => parseDistillationResponse("kein JSON", chunk)).toThrow();
    expect(() => parseDistillationResponse('{"summary":"ohne units"}', chunk)).toThrow();

    const other = {
      ...parsed,
      summary: "Zweiter Abschnitt",
      units: [{ ...parsed.units[0], id: "u1", text: "Andere Aussage", quote: parsed.units[0].quote }],
    };
    const merged = mergeDistillationResults([parsed, other]);
    expect(merged.units.map((unit) => unit.id)).toEqual(["u1", "u2"]);
    expect(merged.units[1].text).toBe("Andere Aussage");
    expect(merged.summary).toBe("Kurzfassung Zweiter Abschnitt");
    // identische Aussage aus überlappenden Chunks wird dedupliziert
    expect(mergeDistillationResults([parsed, parsed]).units).toHaveLength(1);
  });

  it("validiert Wiki-Blöcke gegen Unit-IDs, merged Batches und wendet Korrekturen als Overlay an", () => {
    const makeRef = (unitId: string, sourceKey: string, text: string): WikiUnitRef => ({
      unitId,
      sourceKey,
      sourceTitle: `Titel ${sourceKey}`,
      sourceDate: "2026-12-01",
      sourceKind: "note",
      noteId: null,
      distillateInputSha256: "hash",
      unit: {
        id: unitId.split("#")[1] ?? "u1",
        type: "fact",
        text,
        quote: text,
        anchor: null,
        entities: [],
      },
    });
    const refs = [makeRef("s1#u1", "s1", "Anna leitet das Projekt."), makeRef("s2#u2", "s2", "Anna ist im Vorstand.")];
    const unitIndex = new Map(refs.map((ref) => [ref.unitId, ref]));
    const allowed = new Set(refs.map((ref) => ref.unitId));
    const parsed = parseWikiResponse(
      JSON.stringify({
        summary: [
          { text: "Kurz", unitIds: ["s1#u1", "unbekannt"] },
          { text: "Ohne Beleg", unitIds: ["unbekannt"] },
        ],
        prose: [{ heading: "Überblick", blocks: [{ text: "Lang", unitIds: ["s1#u1", "s2#u2"] }] }],
        steckbrief: [{ label: "Rolle", text: "Leitung", unitIds: ["s1#u1"] }],
        conflicts: [{ label: "Widerspruch", text: "Termin unklar", unitIds: ["s2#u2"] }],
      }),
      allowed
    );
    expect(parsed.summary).toHaveLength(1);
    expect(() => parseWikiResponse('{"foo":1}', allowed)).toThrow();
    const blocks = mergeWikiBatches([parsed], unitIndex);
    expect(blocks.summary[0]).toMatchObject({ id: "summary-1", origin: "ai" });
    expect(blocks.summary[0].citations).toEqual([
      {
        sourceKey: "s1",
        sourceTitle: "Titel s1",
        sourceDate: "2026-12-01",
        sourceKind: "note",
        quote: "Anna leitet das Projekt.",
        anchor: null,
        noteId: null,
      },
    ]);
    expect(blocks.prose[0].blocks[0]).toMatchObject({ id: "prose-1" });
    expect(blocks.prose[0].blocks[0].citations).toHaveLength(2);
    expect(blocks.steckbrief[0]).toMatchObject({ id: "steckbrief-1", label: "Rolle" });
    expect(blocks.conflicts[0]).toMatchObject({ id: "conflict-1", label: "Widerspruch" });

    const base = "2026-12-02T00:00:00.000Z";
    const correction = (
      id: string,
      overrides: Partial<StoredKnowledgeCorrection>
    ): StoredKnowledgeCorrection => ({
      id,
      pagePath: "wiki/people/anna.md",
      mode: "replace",
      blockId: null,
      selectedText: null,
      feedback: "Feedback",
      originalText: "",
      proposedText: "Neu",
      explanation: "",
      userEvidence: null,
      status: "accepted",
      createdAt: base,
      resolvedAt: base,
      sourceGeneratedAt: null,
      ...overrides,
    });
    const corrections: StoredKnowledgeCorrection[] = [
      correction("c1", { blockId: "summary-1", selectedText: "Kurz", feedback: "f1", originalText: "Kurz", proposedText: "Korrigiert" }),
      correction("c2", {
        blockId: "gibt-es-nicht",
        selectedText: "x",
        feedback: "f2",
        originalText: "x",
        proposedText: "Ersatz für fehlenden Block",
        createdAt: "2026-12-03T00:00:00.000Z",
      }),
      correction("c3", {
        mode: "add",
        feedback: "neuer Fakt",
        proposedText: "Neuer Fakt",
        userEvidence: "Beleg",
        createdAt: "2026-12-04T00:00:00.000Z",
      }),
      correction("c4", { blockId: "summary-1", selectedText: "x", feedback: "f", proposedText: "Abgelehnt", status: "rejected" }),
    ];
    const overlaid = applyAcceptedCorrections(blocks, corrections);
    expect(overlaid.summary[0]).toMatchObject({
      id: "summary-1",
      text: "Korrigiert",
      origin: "user_correction",
      correctionId: "c1",
      feedback: "f1",
    });
    expect(overlaid.summary[0].citations).toHaveLength(1);
    expect(overlaid.summary[0].text).not.toBe("Abgelehnt");
    const missing = overlaid.steckbrief.find((block) => block.correctionId === "c2");
    expect(missing).toMatchObject({
      id: "correction-c2",
      label: "Nutzerkorrektur",
      text: "Ersatz für fehlenden Block",
      citations: [],
    });
    const added = overlaid.steckbrief.find((block) => block.correctionId === "c3");
    expect(added).toMatchObject({ id: "correction-c3", label: "Nutzerergänzung", text: "Neuer Fakt", citations: [] });
    // idempotent
    const again = applyAcceptedCorrections(overlaid, corrections);
    expect(again.steckbrief.filter((block) => block.correctionId === "c2")).toHaveLength(1);
    expect(again.steckbrief.filter((block) => block.correctionId === "c3")).toHaveLength(1);
    expect(again.summary[0].text).toBe("Korrigiert");
    expect(again.summary[0].correctionId).toBe("c1");

    // Kette: eine ergänzte Korrektur wird ihrerseits per replace korrigiert.
    const c5 = correction("c5", {
      blockId: "correction-c3",
      selectedText: "Neuer Fakt",
      feedback: "f5",
      originalText: "Neuer Fakt",
      proposedText: "Neuer Fakt (korrigiert)",
      createdAt: "2026-12-05T00:00:00.000Z",
    });
    const chain = applyAcceptedCorrections(overlaid, [...corrections, c5]);
    expect(chain.steckbrief.filter((block) => block.id === "correction-c3")).toHaveLength(1);
    expect(chain.steckbrief.find((block) => block.id === "correction-c3")).toMatchObject({
      text: "Neuer Fakt (korrigiert)",
      correctionId: "c5",
    });
    const chainAgain = applyAcceptedCorrections(chain, [...corrections, c5]);
    expect(chainAgain.steckbrief.filter((block) => block.id === "correction-c3")).toHaveLength(1);
    expect(chainAgain.steckbrief.find((block) => block.id === "correction-c3")?.text).toBe("Neuer Fakt (korrigiert)");
    expect(chainAgain.steckbrief.some((block) => block.correctionId === "c3")).toBe(false);

    // korrigierter Text bleibt beim erneuten Anwenden erhalten
    const correctedAgain = applyAcceptedCorrections(again, corrections);
    expect(correctedAgain.summary[0].text).toBe("Korrigiert");
  });

  it("batching, Fingerabdruck, Auswahlprüfung und Korrektur-Parsing", () => {
    const makeRef = (index: number): WikiUnitRef => ({
      unitId: `s1#u${index}`,
      sourceKey: "s1",
      sourceTitle: "Titel",
      sourceDate: "2026-12-01",
      sourceKind: "note",
      noteId: null,
      distillateInputSha256: "hash",
      unit: {
        id: `u${index}`,
        type: "fact",
        text: `Aussage ${index} ` + "Wort ".repeat(600),
        quote: `Zitat ${index}`,
        anchor: null,
        entities: [],
      },
    });
    const refs = Array.from({ length: 8 }, (_, index) => makeRef(index + 1));
    const batches = batchWikiUnits(refs, 14_000);
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(batches.flat().map((ref) => ref.unitId)).toEqual(refs.map((ref) => ref.unitId));
    for (const batch of batches) {
      if (batch.length === 1) continue;
      const size = batch.reduce((sum, ref) => sum + JSON.stringify(ref).length, 0);
      expect(size).toBeLessThan(30_000);
    }

    const entity = { id: "e1", name: "Anna", type: "person" as const, slug: "anna", aliases: ["A."] };
    const hashes = new Map([
      ["s1", "hash-1"],
      ["s2", "hash-2"],
    ]);
    const fp1 = computeWikiInputFingerprint(entity, refs.slice(0, 2), hashes);
    expect(computeWikiInputFingerprint(entity, refs.slice(0, 2), hashes)).toBe(fp1);
    const changedRefs = [refs[0], { ...refs[1], unit: { ...refs[1].unit, text: "Geändert" } }];
    expect(computeWikiInputFingerprint(entity, changedRefs, hashes)).not.toBe(fp1);
    expect(computeWikiInputFingerprint(entity, refs.slice(0, 2), new Map([["s1", "neu"], ["s2", "hash-2"]]))).not.toBe(fp1);
    expect(computeWikiInputFingerprint({ ...entity, name: "Anna B." }, refs.slice(0, 2), hashes)).not.toBe(fp1);

    expect(blockContainsSelection("Anna leitet das Projekt Alpha.", "leitet das Projekt")).toBe(true);
    expect(blockContainsSelection("Anna   leitet das Projekt.", "anna leitet")).toBe(true);
    expect(blockContainsSelection("Anna leitet das Projekt.", "Ben")).toBe(false);
    expect(blockContainsSelection("Anna leitet das Projekt.", "   ")).toBe(false);

    expect(parseCorrectionResponse('```json\n{"correctedText":"Neuer Text","explanation":"Grund"}\n```')).toEqual({
      correctedText: "Neuer Text",
      explanation: "Grund",
    });
    expect(parseCorrectionResponse('{"correctedText":"  Neuer   Text  "}')).toEqual({
      correctedText: "Neuer Text",
      explanation: "",
    });
    expect(() => parseCorrectionResponse('{"correctedText":""}')).toThrow();
    expect(() => parseCorrectionResponse("kein json")).toThrow();
  });
});
