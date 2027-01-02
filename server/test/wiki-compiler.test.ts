import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import {
  journalEntries,
  meditationComments,
  meditationSessions,
  notes,
  users,
} from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";
import { ensureVaultInitialized } from "../src/modules/vault/vault.git.js";
import { rebuildVaultIndex } from "../src/modules/vault/vault.index.js";
import {
  parseVaultMarkdown,
  serializeVaultMarkdown,
  sha256Hex,
} from "../src/modules/vault/vault.markdown.js";
import {
  deleteDerivedFile,
  deleteRawFile,
  readDerivedFile,
  writeDerivedFile,
  writeRaw,
} from "../src/modules/vault/vault.store.js";
import type { VaultKind } from "../src/modules/vault/vault.types.js";

const PASSWORD = "wikicompiler12345";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let ownerToken: string;
let otherToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token: string) {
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
      email: `${username}@wikicompiler.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

// ---------------------------------------------------------------------------
// Vault-Helfer
// ---------------------------------------------------------------------------

interface RawEntrySpec {
  id?: string;
  kind?: VaultKind;
  path?: string;
  date?: string | null;
  title: string;
  body: string;
  tags?: string[];
  people?: string[];
}

/** Schreibt eine deterministische Raw-Markdown-Datei (write-once) und baut den Index neu. */
async function writeRawEntry(userId: string, spec: RawEntrySpec): Promise<{ id: string; path: string }> {
  await ensureVaultInitialized(userId);
  const id = spec.id ?? uuid();
  const kind = spec.kind ?? "note";
  let rawPath = spec.path;
  if (!rawPath) {
    if (kind === "transcript") {
      rawPath = `raw/transcripts/2026/${spec.date ?? "2026-01-01"}_120000_${id}.md`;
    } else if (kind === "reflection") {
      rawPath = `raw/reflections/2026/${spec.date ?? "2026-01-01"}_120000_${id}.md`;
    } else if (spec.date === null) {
      rawPath = `raw/notes/ohne/notiz_${id}.md`;
    } else {
      const date = spec.date ?? "2026-01-01";
      rawPath = `raw/notes/${date.slice(0, 4)}/${date}_120000_${id}.md`;
    }
  }
  const createdAt = spec.date ? `${spec.date}T12:00:00.000Z` : undefined;
  const content = serializeVaultMarkdown(
    {
      kind,
      title: spec.title,
      source: "vault",
      source_id: id,
      date: spec.date ?? undefined,
      created_at: createdAt,
      ...(spec.tags ? { tags: spec.tags } : {}),
      ...(spec.people ? { people: spec.people } : {}),
    },
    spec.body
  );
  writeRaw(userId, {
    path: rawPath,
    content,
    kind,
    sourceId: id,
    source: "vault",
    createdAt,
  });
  await rebuildVaultIndex(userId);
  return { id, path: rawPath };
}

function snapshotDir(userId: string, subdir: "raw" | "wiki" | "reviews"): Record<string, string> {
  const root = path.join(userVaultDir(userId), subdir);
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (absolute: string, relative: string): void => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const childAbs = path.join(absolute, entry.name);
      const childRel = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else out[childRel] = readFileSync(childAbs, "utf8");
    }
  };
  walk(root, subdir);
  return out;
}

function snapshotDerived(userId: string): Record<string, string> {
  return { ...snapshotDir(userId, "wiki"), ...snapshotDir(userId, "reviews") };
}

function derivedFm(userId: string, relPath: string): Record<string, unknown> {
  const raw = readDerivedFile(userId, relPath);
  expect(raw, `${relPath} sollte existieren`).not.toBeNull();
  return parseVaultMarkdown(raw as string).frontmatter;
}

// ---------------------------------------------------------------------------
// API-Helfer
// ---------------------------------------------------------------------------

async function compile(token = ownerToken) {
  return app.inject({
    method: "POST",
    url: "/api/vault/wiki/compile",
    headers: headers(token),
    payload: {},
  });
}

async function compileOk(token = ownerToken) {
  const res = await compile(token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

async function statusOf(token = ownerToken) {
  const res = await app.inject({ method: "GET", url: "/api/vault/wiki/status", headers: headers(token) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

async function pagesOf(token = ownerToken) {
  const res = await app.inject({ method: "GET", url: "/api/vault/wiki/pages", headers: headers(token) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

async function pageOf(relPath: string, token = ownerToken) {
  return app.inject({
    method: "GET",
    url: `/api/vault/wiki/page?path=${encodeURIComponent(relPath)}`,
    headers: headers(token),
  });
}

const FIXTURE = {
  note1: {
    date: "2026-10-05",
    title: "Teamworkshop",
    tags: ["Teamarbeit", "Fokus"],
    people: ["Anna Meyer"],
    body: "Wir haben über #Teamarbeit und [[Anna Meyer]] gesprochen. Fokus war wichtig.",
  },
  note2: {
    date: "2026-11-12",
    title: "Retrospektive",
    tags: ["Teamarbeit"],
    people: ["Anna Meyer"],
    body: "Rückblick auf #Teamarbeit mit [[Anna Meyer]].",
  },
  note3: {
    date: "2026-11-20",
    title: "Fokuswoche",
    tags: ["Teamarbeit", "Fokus"],
    people: ["Anna Meyer"],
    body: "Dritte Quelle zu #Teamarbeit.",
  },
  transcript: {
    kind: "transcript" as VaultKind,
    date: "2026-11-25",
    title: "Transkript Gespräch",
    tags: ["Achtsamkeit"],
    body: "Inhalt des Transkripts zu #Achtsamkeit.",
  },
};

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-wiki-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  configureVaultRootForTests(null);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
  } catch {
    // Windows kann Dateien kurz halten.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetLoginThrottle();
  ownerId = await seedUser("wiki_owner");
  otherId = await seedUser("wiki_other");
  ownerToken = await login("wiki_owner@wikicompiler.test");
  otherToken = await login("wiki_other@wikicompiler.test");
});

// ---------------------------------------------------------------------------

describe("Wiki-Compiler", () => {
  it("liefert vor der ersten Kompilierung einen leeren Status und legt beim ersten Lauf die Gerüstseiten an", async () => {
    const before = await statusOf();
    expect(before).toMatchObject({
      compiled: false,
      stale: false,
      sourceCount: 0,
      compiledSourceCount: 0,
      compiledAt: null,
      sourceFingerprint: null,
    });
    expect(before.counts).toEqual({ sources: 0, themes: 0, people: 0, places: 0, organizations: 0, patterns: 0, events: 0, timeline: 0, pages: 0 });
    expect(before.pendingCards).toEqual({ total: 0, conflicts: [], merges: [] });
    expect((await pagesOf()).items).toEqual([]);

    const result = await compileOk();
    expect(result.changed).toBe(true);
    expect(result.sourceCount).toBe(0);
    expect(typeof result.compiledAt).toBe("string");
    expect(result.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(result.counts).toEqual({ sources: 0, themes: 0, people: 0, places: 0, organizations: 0, patterns: 0, events: 0, timeline: 0, pages: 9 });
    expect(result.pendingCards).toEqual({ total: 0, conflicts: [], merges: [] });
    expect(result.added).toEqual([
      "wiki/events/index.md",
      "wiki/organizations/index.md",
      "wiki/patterns/index.md",
      "wiki/people/index.md",
      "wiki/places/index.md",
      "wiki/themes/index.md",
      "wiki/timeline/index.md",
    ]);
    expect(result.updated).toEqual(["wiki/index.md", "wiki/purpose.md"]);
    expect(result.removed).toEqual([]);
    expect(result.pages).toEqual([
      "wiki/events/index.md",
      "wiki/index.md",
      "wiki/organizations/index.md",
      "wiki/patterns/index.md",
      "wiki/people/index.md",
      "wiki/places/index.md",
      "wiki/purpose.md",
      "wiki/themes/index.md",
      "wiki/timeline/index.md",
    ]);

    // Gerüstseiten wurden ohne Konflikt adoptioniert; Protokoll und Prüfkarten sind initialisiert.
    const indexFm = derivedFm(ownerId, "wiki/index.md");
    expect(indexFm).toMatchObject({
      kind: "wiki_index",
      title: "Wissensbibliothek",
      generated_by: "taskmaster-wiki-compiler",
      source_fingerprint: result.sourceFingerprint,
      source_count: 0,
    });
    expect(readDerivedFile(ownerId, "wiki/index.md")).toContain("Noch keine Quellen");
    const purposeFm = derivedFm(ownerId, "wiki/purpose.md");
    expect(purposeFm).toMatchObject({ kind: "wiki_purpose", generated_by: "taskmaster-wiki-compiler" });
    const peopleIndexFm = derivedFm(ownerId, "wiki/people/index.md");
    expect(peopleIndexFm).toMatchObject({
      kind: "wiki_page",
      title: "Personen",
      topic: "person_index",
      entity_type: "person",
      entity_count: 0,
      ai_entity_count: 0,
    });
    const log = readDerivedFile(ownerId, "wiki/log.md") as string;
    const logParsed = parseVaultMarkdown(log);
    expect(logParsed.frontmatter).toMatchObject({
      kind: "wiki_log",
      title: "Änderungsprotokoll",
      generated_by: "taskmaster-wiki-compiler",
    });
    expect(logParsed.body).not.toContain("# Änderungsprotokoll");
    expect(logParsed.body).not.toContain("Jeder Eintrag dokumentiert");
    expect(log).toContain("0 Quellen, 0 Themen, 0 Personen, 0 Orte, 0 Organisationen, 0 Muster, 9 Seiten");
    expect(log).toContain("7 neu, 2 aktualisiert");
    expect(log).not.toContain("Noch keine Einträge");
    const pending = derivedFm(ownerId, "reviews/pending-cards.md");
    expect(pending).toMatchObject({
      kind: "pending_cards",
      conflict_count: 0,
      merge_count: 0,
      card_count: 0,
      source_fingerprint: result.sourceFingerprint,
    });
    const pendingRaw = readDerivedFile(ownerId, "reviews/pending-cards.md") as string;
    const pendingParsed = parseVaultMarkdown(pendingRaw);
    expect(pendingParsed.body).not.toContain("# Offene Prüfkarten");
    expect(pendingParsed.body).not.toContain("Automatisch erzeugt beim Wiki-Lauf");
    expect(pendingRaw).toContain("## Keine offenen Prüfkarten");
    expect(existsSync(path.join(userVaultDir(ownerId), "wiki", ".compiler-state.json"))).toBe(true);

    const after = await statusOf();
    expect(after).toMatchObject({
      compiled: true,
      stale: false,
      sourceCount: 0,
      compiledSourceCount: 0,
      compiledAt: result.compiledAt,
      sourceFingerprint: result.sourceFingerprint,
      counts: result.counts,
      pendingCards: result.pendingCards,
    });

    // Seitenliste: Index, Zweck, Wiki-Seiten alphabetisch, Protokoll, Prüfkarten.
    const pages = await pagesOf();
    expect(pages.total).toBe(11);
    expect(pages.items.map((item: { path: string }) => item.path)).toEqual([
      "wiki/index.md",
      "wiki/purpose.md",
      "wiki/events/index.md",
      "wiki/organizations/index.md",
      "wiki/patterns/index.md",
      "wiki/people/index.md",
      "wiki/places/index.md",
      "wiki/themes/index.md",
      "wiki/timeline/index.md",
      "wiki/log.md",
      "reviews/pending-cards.md",
    ]);

    const pageRes = await pageOf("wiki/index.md");
    expect(pageRes.statusCode).toBe(200);
    const page = pageRes.json();
    expect(page).toMatchObject({ path: "wiki/index.md", title: "Wissensbibliothek", kind: "wiki_index" });
    expect(page.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(page.body).toContain("## Einstieg");
    expect(page.body).toContain("Noch keine Quellen");
    expect(page.body).not.toContain("# Wissensbibliothek");
    expect(page.frontmatter.generated_by).toBe("taskmaster-wiki-compiler");
    expect(page.bytes).toBeGreaterThan(0);

    // Allgemeine Erklärungen stehen auf der Zweck-Seite, nicht auf Index/Entitätsübersichten.
    const purposeParsed = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/purpose.md") as string);
    expect(purposeParsed.body).not.toContain("# Zweck");
    expect(purposeParsed.body).toContain("Seiten unter `wiki/` sind abgeleitete Artefakte");
    expect(purposeParsed.body).toContain("KI-Entitätserkennung ist ausgeschaltet");
    expect(purposeParsed.body).toContain("Manuell geänderte Wiki-Seiten werden **nicht überschrieben**");
  });

  it("kompiliert Themen, Personen, Ereignisse, Zeitachse und Muster deterministisch aus Raw-Quellen", async () => {
    const n1 = await writeRawEntry(ownerId, FIXTURE.note1);
    const n2 = await writeRawEntry(ownerId, FIXTURE.note2);
    const n3 = await writeRawEntry(ownerId, FIXTURE.note3);
    const tr = await writeRawEntry(ownerId, FIXTURE.transcript);
    const rawBefore = snapshotDir(ownerId, "raw");

    const before = await statusOf();
    expect(before).toMatchObject({ compiled: false, stale: true, sourceCount: 4, compiledSourceCount: 0 });
    expect(before.counts.pages).toBe(0);

    const result = await compileOk();
    expect(result.changed).toBe(true);
    expect(result.sourceCount).toBe(4);
    expect(result.counts).toEqual({
      sources: 4,
      themes: 3,
      people: 1,
      places: 0,
      organizations: 0,
      patterns: 2,
      events: 2,
      timeline: 1,
      pages: 18,
    });
    expect(result.added).toHaveLength(16);
    expect(result.updated).toEqual(["wiki/index.md", "wiki/purpose.md"]);
    expect(result.removed).toEqual([]);
    expect(result.pages).toEqual([
      "wiki/events/2026-10.md",
      "wiki/events/2026-11.md",
      "wiki/events/index.md",
      "wiki/index.md",
      "wiki/organizations/index.md",
      "wiki/patterns/index.md",
      "wiki/patterns/person-anna-meyer.md",
      "wiki/patterns/thema-teamarbeit.md",
      "wiki/people/anna-meyer.md",
      "wiki/people/index.md",
      "wiki/places/index.md",
      "wiki/purpose.md",
      "wiki/themes/achtsamkeit.md",
      "wiki/themes/fokus.md",
      "wiki/themes/index.md",
      "wiki/themes/teamarbeit.md",
      "wiki/timeline/2026.md",
      "wiki/timeline/index.md",
    ]);
    expect(result.pendingCards).toEqual({ total: 0, conflicts: [], merges: [] });

    // Themen-Seite: content-first (Quellenliste), Metadaten im Frontmatter.
    const themeRaw = readDerivedFile(ownerId, "wiki/themes/teamarbeit.md") as string;
    const theme = parseVaultMarkdown(themeRaw);
    expect(theme.frontmatter).toMatchObject({
      kind: "wiki_page",
      title: "Thema: Teamarbeit",
      topic: "theme",
      entity_type: "theme",
      slug: "teamarbeit",
      source_count: 3,
      first_seen: "2026-10-05",
      last_seen: "2026-11-20",
      months: ["2026-10", "2026-11"],
      origin: "explicit",
      generated_by: "taskmaster-wiki-compiler",
      source_fingerprint: result.sourceFingerprint,
      sources: [n1.path, n2.path, n3.path],
    });
    expect(theme.body.startsWith("## Quellen")).toBe(true);
    expect(theme.body).not.toMatch(/^# /m);
    expect(theme.body).not.toContain("Dieses Thema wurde deterministisch");
    expect(theme.body).not.toContain("Keine KI");
    expect(theme.body).not.toContain("**Quellen:**");
    expect(theme.body).not.toContain("Weitere Schreibweisen");
    expect(theme.body).not.toContain("**Erkennung:**");
    expect(theme.body).toContain("Teamworkshop");
    expect(theme.body).toContain("Retrospektive");
    expect(theme.body).toContain("Fokuswoche");
    expect(theme.body).toContain(n1.path);
    expect(theme.body).not.toContain(tr.path);
    expect(theme.body).toContain("[← Wiki-Übersicht](../index.md) · [Alle Themen](index.md)");

    // Personen-Seite aus Frontmatter und Wiki-Links.
    const person = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/people/anna-meyer.md") as string);
    expect(person.frontmatter).toMatchObject({
      topic: "person",
      entity_type: "person",
      slug: "anna-meyer",
      source_count: 3,
      months: ["2026-10", "2026-11"],
      origin: "explicit",
      sources: [n1.path, n2.path, n3.path],
    });
    expect(person.body.startsWith("## Quellen")).toBe(true);
    expect(person.body).not.toContain("# Person: Anna Meyer");
    expect(person.body).not.toContain("Diese Person wurde deterministisch");

    // Muster: Schwelle 3 Quellen + 2 Monate; Regeltext steht auf der Zweck-Seite.
    const themePattern = parseVaultMarkdown(
      readDerivedFile(ownerId, "wiki/patterns/thema-teamarbeit.md") as string
    );
    expect(themePattern.frontmatter).toMatchObject({
      title: "Muster: Thema „Teamarbeit“",
      topic: "pattern",
      pattern_type: "theme",
      target_slug: "teamarbeit",
      count: 3,
      entity_count: 3,
      pattern_source_count: 3,
      pattern_months: 2,
      months: ["2026-10", "2026-11"],
    });
    expect(themePattern.body.startsWith("## Quellen")).toBe(true);
    expect(themePattern.body).not.toMatch(/^# /m);
    expect(themePattern.body).not.toContain("regelbasiert erkannt");
    expect(themePattern.body).not.toContain("Schwelle:");
    expect(themePattern.body).not.toContain("Enthalten:");
    expect(themePattern.body).toContain("Teamworkshop");
    expect(themePattern.body).toContain(n1.path);
    expect(themePattern.body).toContain("[← Muster-Übersicht](index.md)");
    const personPattern = parseVaultMarkdown(
      readDerivedFile(ownerId, "wiki/patterns/person-anna-meyer.md") as string
    );
    expect(personPattern.frontmatter).toMatchObject({
      pattern_type: "person",
      target_slug: "anna-meyer",
      count: 3,
      entity_count: 3,
      pattern_source_count: 3,
      pattern_months: 2,
      months: ["2026-10", "2026-11"],
    });
    expect(themePattern.body).not.toContain("Achtsamkeit");

    // Ereignisse: nach Monat gruppiert, inkl. Transkript; keine Erklärtexte im Body.
    const oct = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/events/2026-10.md") as string);
    expect(oct.frontmatter).toMatchObject({
      topic: "event",
      period: "2026-10",
      source_count: 1,
      event_group_count: 1,
      sources: [n1.path],
    });
    expect(oct.body.startsWith("## 2026-10-05")).toBe(true);
    expect(oct.body).not.toMatch(/^# /m);
    expect(oct.body).not.toContain("Datumssortierte Quellen");
    expect(oct.body).toContain("## 2026-10-05");
    expect(oct.body).toContain("Teamworkshop");
    const nov = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/events/2026-11.md") as string);
    expect(nov.frontmatter).toMatchObject({
      period: "2026-11",
      source_count: 3,
      event_group_count: 3,
      sources: [n2.path, n3.path, tr.path],
    });
    expect(nov.body).toContain("## 2026-11-12");
    expect(nov.body).toContain("## 2026-11-20");
    expect(nov.body).toContain("## 2026-11-25");
    expect(nov.body).toContain("Transkript Gespräch");
    const eventsIndex = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/events/index.md") as string);
    expect(eventsIndex.frontmatter).toMatchObject({
      topic: "event_index",
      periods: 2,
      event_group_count: 2,
      source_count: 4,
    });
    expect(eventsIndex.body).not.toMatch(/^# /m);
    expect(eventsIndex.body).not.toContain("Alle datierten Quellen nach Monaten");
    expect(eventsIndex.body).toContain("Ereignisse 2026-10");
    expect(eventsIndex.body).toContain("Ereignisse 2026-11");
    expect(existsSync(path.join(userVaultDir(ownerId), "wiki", "events", "undatiert.md"))).toBe(false);

    // Zeitachse: Jahr → Monate, Themen, Personen, alle Quellen.
    const year = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/timeline/2026.md") as string);
    expect(year.frontmatter).toMatchObject({
      topic: "timeline",
      year: "2026",
      source_count: 4,
      month_count: 2,
      months: ["2026-10", "2026-11"],
      sources: [n1.path, n2.path, n3.path, tr.path],
    });
    expect(year.body.startsWith("## Monate")).toBe(true);
    expect(year.body).not.toMatch(/^# /m);
    expect(year.body).not.toContain("Quellen dieses Jahres:");
    expect(year.body).toContain("Ereignisse 2026-10");
    expect(year.body).toContain("Ereignisse 2026-11");
    expect(year.body).toContain("Teamarbeit");
    expect(year.body).toContain("Anna Meyer");
    const timelineIndex = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/timeline/index.md") as string);
    expect(timelineIndex.frontmatter).toMatchObject({
      topic: "timeline_index",
      years: ["2026"],
      year_count: 1,
      source_count: 4,
      undated_count: 0,
    });
    expect(timelineIndex.body).not.toMatch(/^# /m);
    expect(timelineIndex.body).not.toContain("Jahresübersichten mit Monaten");
    expect(timelineIndex.body).toContain("Zeitachse 2026");

    // Übersicht und Zweck: content-first, Erklärungen auf der Zweck-Seite.
    const indexRaw = readDerivedFile(ownerId, "wiki/index.md") as string;
    const index = parseVaultMarkdown(indexRaw);
    expect(index.frontmatter).toMatchObject({
      kind: "wiki_index",
      title: "Wissensbibliothek",
      source_count: 4,
      first_seen: "2026-10-05",
      last_seen: "2026-11-25",
      theme_count: 3,
      people_count: 1,
      pattern_count: 2,
      event_group_count: 2,
      timeline_count: 1,
    });
    expect(index.body.startsWith("## Einstieg")).toBe(true);
    expect(index.body).not.toMatch(/^# /m);
    expect(index.body).not.toContain("Deterministisch aus deinen Vault-Quellen");
    expect(index.body).not.toContain("## Hinweise");
    expect(index.body).not.toContain("abgeleitete Artefakte");
    expect(index.body).toContain("## Einstieg");
    expect(index.body).toContain("## Zeitraum");
    expect(index.body).toContain("**Quellen:** 4");
    expect(index.body).toContain("**Zeitraum:** 2026-10-05 bis 2026-11-25");
    expect(index.body).toContain("**Ereignisgruppen:** 2 (alle datiert)");
    expect(index.body).toContain("**Jahresübersichten:** 1");
    expect(index.body).toContain("Themen (3)");
    expect(index.body).toContain("Personen (1)");
    expect(index.body).toContain("[Muster](patterns/index.md) – 2");
    expect(index.body).toContain("Achtsamkeit");

    const purposeParsed = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/purpose.md") as string);
    const purposeBody = purposeParsed.body;
    expect(purposeParsed.frontmatter).toMatchObject({
      kind: "wiki_purpose",
      title: "Zweck",
      source_count: 4,
      first_seen: "2026-10-05",
      last_seen: "2026-11-25",
    });
    expect(purposeBody).not.toMatch(/^# /m);
    expect(purposeBody).not.toContain("# Zweck");
    expect(purposeBody).toContain("Quellen:** 4");
    expect(purposeBody).toContain("Themen:** 3");
    expect(purposeBody).toContain("Personen:** 1");
    expect(purposeBody).toContain("Wiederkehrende Muster:** 2");
    expect(purposeBody).toContain("2026-10-05 bis 2026-11-25");
    // Die früheren allgemeinen Intros/Hinweise leben jetzt auf der Zweck-Seite.
    expect(purposeBody).toContain("mindestens 3 Quellen und mindestens 2 verschiedenen Monaten");
    expect(purposeBody).toContain("Ereignisse:** Alle Quellen werden nach Monat gruppiert");
    expect(purposeBody).toContain("Zeitachsen:** Jahresübersichten mit Monaten");
    expect(purposeBody).toContain("Explizite Marker werden deterministisch extrahiert und bleiben autoritativ");
    expect(purposeBody).toContain("Manuell geänderte Wiki-Seiten werden **nicht überschrieben**");
    expect(purposeBody).toContain("KI-entstandene Entitäten werden ausgeblendet, bleiben aber im Vault gespeichert");
    expect(purposeBody).toContain("Reflexions-Chats sind eigene Raw-Quellen");
    expect(purposeBody).toContain("Seiten unter `wiki/` sind abgeleitete Artefakte");

    // Protokoll und Prüfkarten.
    const log = readDerivedFile(ownerId, "wiki/log.md") as string;
    expect(log).toContain("4 Quellen, 3 Themen, 1 Personen, 0 Orte, 0 Organisationen, 2 Muster, 18 Seiten");
    expect(log).toContain("16 neu, 2 aktualisiert, 0 entfernt; Prüfkarten: 0 Konflikte, 0 Merges");
    const pending = readDerivedFile(ownerId, "reviews/pending-cards.md") as string;
    expect(pending).toContain("## Keine offenen Prüfkarten");
    expect(pending).toContain("Quellenstand");

    // Raw-Dateien sind unverändert.
    expect(snapshotDir(ownerId, "raw")).toEqual(rawBefore);

    // Keine generierte Seite dupliziert den Frontmatter-Titel als H1.
    for (const [relPath, raw] of Object.entries(snapshotDerived(ownerId))) {
      if (!relPath.endsWith(".md")) continue;
      const parsed = parseVaultMarkdown(raw);
      expect(parsed.body, `${relPath} sollte keinen H1 im Body haben`).not.toMatch(/^# /m);
      expect(parsed.frontmatter.title, `${relPath} sollte einen Frontmatter-Titel haben`).toBeTruthy();
    }

    // Status und Detail-API.
    const after = await statusOf();
    expect(after).toMatchObject({
      compiled: true,
      stale: false,
      sourceCount: 4,
      compiledSourceCount: 4,
      compiledAt: result.compiledAt,
      sourceFingerprint: result.sourceFingerprint,
      counts: result.counts,
      pendingCards: result.pendingCards,
    });
    const themeRes = await pageOf("wiki/themes/teamarbeit.md");
    expect(themeRes.statusCode).toBe(200);
    expect(themeRes.json()).toMatchObject({
      path: "wiki/themes/teamarbeit.md",
      title: "Thema: Teamarbeit",
      kind: "wiki_page",
      frontmatter: { generated_by: "taskmaster-wiki-compiler", slug: "teamarbeit" },
    });
    expect(themeRes.json().sha256).toBe(sha256Hex(themeRaw));
    expect(themeRes.json().body).toContain("## Quellen");
    expect(themeRes.json().body).not.toContain("# Thema: Teamarbeit");

    const pages = await pagesOf();
    expect(pages.total).toBe(20);
    expect(pages.items[0]).toMatchObject({ path: "wiki/index.md", kind: "wiki_index" });
    expect(pages.items[1]).toMatchObject({ path: "wiki/purpose.md", kind: "wiki_purpose" });
    expect(pages.items[pages.items.length - 1]).toMatchObject({ path: "reviews/pending-cards.md", kind: "pending_cards" });
    expect(pages.items.map((item: { path: string }) => item.path)).toContain("wiki/patterns/thema-teamarbeit.md");
  });

  it("schließt Reflexionen aus und behandelt undatierte Quellen als eigene Ereignisgruppe", async () => {
    const note = await writeRawEntry(ownerId, {
      date: "2026-11-10",
      title: "Alltagsnotiz",
      tags: ["Alltag"],
      body: "Kurze Notiz über den Alltag.",
    });
    const undated = await writeRawEntry(ownerId, {
      date: null,
      title: "Notiz ohne Datum",
      tags: ["Alltag"],
      body: "Diese Notiz hat kein Datum und erwähnt #Alltag.",
    });
    const reflection = await writeRawEntry(ownerId, {
      kind: "reflection",
      date: "2026-11-26",
      title: "Reflexion: Geheim",
      tags: ["Geheimthema"],
      people: ["Geheime Person"],
      body: "Reflexionsinhalt über #Geheimthema und [[Geheime Person]].",
    });
    const rawBefore = snapshotDir(ownerId, "raw");

    const result = await compileOk();
    expect(result.sourceCount).toBe(2);
    expect(result.counts).toEqual({
      sources: 2,
      themes: 1,
      people: 0,
      places: 0,
      organizations: 0,
      patterns: 0,
      events: 2,
      timeline: 1,
      pages: 13,
    });
    expect(result.pages).toContain("wiki/events/undatiert.md");
    expect(result.pages).not.toContain("wiki/themes/geheimthema.md");
    expect(result.pages).not.toContain("wiki/people/geheime-person.md");

    // Keine abgeleitete Seite enthält Reflexionsinhalte oder den Reflexionspfad.
    const derived = snapshotDerived(ownerId);
    const allContent = Object.values(derived).join("\n").toLowerCase();
    expect(allContent).not.toContain("geheimthema");
    expect(allContent).not.toContain("geheime person");
    expect(allContent).not.toContain(reflection.path.toLowerCase());

    const theme = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/alltag.md") as string);
    expect(theme.frontmatter).toMatchObject({ source_count: 2, sources: [note.path, undated.path] });
    expect(theme.body).toContain("Alltagsnotiz");
    expect(theme.body).toContain("Notiz ohne Datum");

    const undatedPage = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/events/undatiert.md") as string);
    expect(undatedPage.frontmatter).toMatchObject({
      title: "Ereignisse ohne Datum",
      period: "undatiert",
      source_count: 1,
      sources: [undated.path],
    });
    expect(undatedPage.body).toContain("## ohne Datum");
    expect(undatedPage.body).toContain("Notiz ohne Datum");
    const nov = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/events/2026-11.md") as string);
    expect(nov.frontmatter).toMatchObject({ source_count: 1, sources: [note.path] });
    expect(nov.body).not.toContain("Notiz ohne Datum");
    const timelineIndex = readDerivedFile(ownerId, "wiki/timeline/index.md") as string;
    expect(timelineIndex).toContain("1 Quelle ohne Datum");
    expect(readDerivedFile(ownerId, "wiki/log.md")).toContain("2 Quellen, 1 Themen, 0 Personen, 0 Orte, 0 Organisationen, 0 Muster, 13 Seiten");

    const pages = await pagesOf();
    expect(pages.items.map((item: { path: string }) => item.path)).toContain("wiki/events/undatiert.md");
    expect(pages.total).toBe(15);

    // Raw unverändert inkl. Reflexion.
    expect(snapshotDir(ownerId, "raw")).toEqual(rawBefore);
  });

  it("ist bei unveränderten Quellen ein echter No-op und serialisiert parallele Läufe", async () => {
    await writeRawEntry(ownerId, FIXTURE.note1);
    const first = await compileOk();
    expect(first.changed).toBe(true);
    const snapshot = snapshotDerived(ownerId);

    const second = await compileOk();
    expect(second.changed).toBe(false);
    expect(second.added).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(second.compiledAt).toBe(first.compiledAt);
    expect(second.sourceFingerprint).toBe(first.sourceFingerprint);
    expect(second.counts).toEqual(first.counts);
    expect(second.pages).toEqual(first.pages);
    expect(snapshotDerived(ownerId)).toEqual(snapshot);

    const after = await statusOf();
    expect(after).toMatchObject({
      compiled: true,
      stale: false,
      sourceCount: 1,
      compiledSourceCount: 1,
      compiledAt: first.compiledAt,
    });

    // Parallele Kompilierungen auf einem frischen Vault: Der Bereich „wiki“ ist
    // exklusiv (withUserActivity). Genau ein Lauf schreibt; der zweite bekommt
    // entweder 200 als No-op (falls er nach dem ersten startet) oder
    // 409 USER_ACTIVITY_BUSY (falls er währenddessen ankommt).
    const parallelId = await seedUser("wiki_parallel");
    const parallelToken = await login("wiki_parallel@wikicompiler.test");
    await writeRawEntry(parallelId, { date: "2026-11-01", title: "Parallel", tags: ["Nebenläufig"], body: "Text." });
    const [a, b] = await Promise.all([compile(parallelToken), compile(parallelToken)]);
    const responses = [a, b];
    const okResponses = responses.filter((response) => response.statusCode === 200);
    const busyResponses = responses.filter((response) => response.statusCode === 409);
    expect(okResponses).toHaveLength(1);
    expect(busyResponses.length === 1 || okResponses.length === 2).toBe(true);
    for (const busy of busyResponses) {
      expect(busy.json().error.code).toBe("USER_ACTIVITY_BUSY");
    }
    const changedFlags = okResponses.map((response) => response.json().changed).filter(Boolean);
    expect(changedFlags).toHaveLength(1);
    const parallelStatus = await statusOf(parallelToken);
    expect(parallelStatus).toMatchObject({ compiled: true, stale: false, sourceCount: 1, compiledSourceCount: 1 });
    const parallelLog = readDerivedFile(parallelId, "wiki/log.md") as string;
    expect((parallelLog.match(/^- Quellenstand/gm) ?? []).length).toBe(1);
    const third = await compileOk(parallelToken);
    expect(third.changed).toBe(false);
  });

  it("erkennt neue Quellen als veraltet, aktualisiert betroffene Seiten und schreibt das Protokoll fort", async () => {
    const n1 = await writeRawEntry(ownerId, {
      date: "2026-11-10",
      title: "Erste Teamnotiz",
      tags: ["Teamarbeit"],
      body: "Erster Gedanke zur Zusammenarbeit.",
    });
    const first = await compileOk();
    expect(first.changed).toBe(true);
    expect(first.counts).toMatchObject({ sources: 1, themes: 1, events: 1, timeline: 1 });
    const log1 = readDerivedFile(ownerId, "wiki/log.md") as string;

    const n2 = await writeRawEntry(ownerId, {
      date: "2026-12-01",
      title: "Zweite Teamnotiz",
      tags: ["Teamarbeit"],
      body: "Neuer Gedanke im Dezember.",
    });
    const rawBefore = snapshotDir(ownerId, "raw");

    const stale = await statusOf();
    expect(stale).toMatchObject({
      compiled: true,
      stale: true,
      sourceCount: 2,
      compiledSourceCount: 1,
      compiledAt: first.compiledAt,
      sourceFingerprint: first.sourceFingerprint,
    });

    const second = await compileOk();
    expect(second.changed).toBe(true);
    expect(second.sourceCount).toBe(2);
    expect(second.added).toEqual(["wiki/events/2026-12.md"]);
    // Der globale Quellen-Fingerprint steht in jeder Seite; daher werden alle
    // bestehenden Seiten neu geschrieben, sobald sich der Quellenstand ändert.
    expect(second.updated).toHaveLength(12);
    expect(second.updated).not.toContain("wiki/events/2026-12.md");
    expect(second.updated).toEqual(
      expect.arrayContaining([
        "wiki/themes/teamarbeit.md",
        "wiki/themes/index.md",
        "wiki/events/2026-11.md",
        "wiki/events/index.md",
        "wiki/timeline/2026.md",
        "wiki/timeline/index.md",
        "wiki/purpose.md",
        "wiki/index.md",
      ])
    );
    expect(second.removed).toEqual([]);
    expect(second.counts).toEqual({
      sources: 2,
      themes: 1,
      people: 0,
      places: 0,
      organizations: 0,
      patterns: 0,
      events: 2,
      timeline: 1,
      pages: 13,
    });
    expect(second.compiledAt).not.toBe(first.compiledAt);
    expect(second.sourceFingerprint).not.toBe(first.sourceFingerprint);

    const theme = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/teamarbeit.md") as string);
    expect(theme.frontmatter).toMatchObject({ source_count: 2, sources: [n1.path, n2.path] });
    expect(theme.body).toContain("Erste Teamnotiz");
    expect(theme.body).toContain("Zweite Teamnotiz");
    const dec = readDerivedFile(ownerId, "wiki/events/2026-12.md") as string;
    expect(dec).toContain("Zweite Teamnotiz");
    expect(dec).toContain("## 2026-12-01");

    const log2 = readDerivedFile(ownerId, "wiki/log.md") as string;
    expect(log2.startsWith(log1.trimEnd())).toBe(true);
    expect(log2.length).toBeGreaterThan(log1.length);
    expect(log2).toContain("2 Quellen, 1 Themen, 0 Personen, 0 Orte, 0 Organisationen, 0 Muster, 13 Seiten");
    expect(log2).toContain("1 neu, 12 aktualisiert, 0 entfernt; Prüfkarten: 0 Konflikte, 0 Merges");

    // Kein dritter Protokolleintrag bei erneutem Lauf.
    const third = await compileOk();
    expect(third.changed).toBe(false);
    expect(readDerivedFile(ownerId, "wiki/log.md")).toBe(log2);

    const after = await statusOf();
    expect(after).toMatchObject({
      compiled: true,
      stale: false,
      sourceCount: 2,
      compiledSourceCount: 2,
      compiledAt: second.compiledAt,
    });
    expect(snapshotDir(ownerId, "raw")).toEqual(rawBefore);
  });

  it("entfernt beim nächsten Änderungslauf den alten H1-/Intro-Kopf aus bestehenden Protokollen", async () => {
    await writeRawEntry(ownerId, {
      date: "2026-11-10",
      title: "Erste Teamnotiz",
      tags: ["Teamarbeit"],
      body: "Erster Gedanke.",
    });
    await compileOk();
    const currentLog = readDerivedFile(ownerId, "wiki/log.md") as string;
    const legacyHeader = [
      "---",
      "kind: wiki_log",
      'title: "Änderungsprotokoll"',
      "generated_by: taskmaster-wiki-compiler",
      "---",
      "",
      "# Änderungsprotokoll",
      "",
      "Jeder Eintrag dokumentiert einen tatsächlichen Wiki-Lauf mit Änderungen (Quellenstand, Seiten, Prüfkarten). Läufe ohne Änderungen werden nicht protokolliert.",
    ].join("\n");
    const legacyEntries = currentLog.slice(currentLog.indexOf("\n\n## "));
    writeDerivedFile(ownerId, "wiki/log.md", `${legacyHeader}${legacyEntries}`);

    // Noch kein Quellenwechsel: Der No-op lässt das Protokoll byte-identisch.
    const legacySnapshot = readDerivedFile(ownerId, "wiki/log.md") as string;
    const noop = await compileOk();
    expect(noop.changed).toBe(false);
    expect(readDerivedFile(ownerId, "wiki/log.md")).toBe(legacySnapshot);

    // Nächste echte Änderung: alter Kopf wird ersetzt, alte und neue Einträge bleiben.
    await writeRawEntry(ownerId, {
      date: "2026-12-01",
      title: "Zweite Teamnotiz",
      tags: ["Teamarbeit"],
      body: "Neuer Gedanke.",
    });
    const changed = await compileOk();
    expect(changed.changed).toBe(true);
    const normalizedRaw = readDerivedFile(ownerId, "wiki/log.md") as string;
    const normalized = parseVaultMarkdown(normalizedRaw);
    expect(normalizedRaw).not.toContain("# Änderungsprotokoll");
    expect(normalizedRaw).not.toContain("Jeder Eintrag dokumentiert");
    expect(normalized.body).not.toMatch(/^# /m);
    expect(normalized.body.match(/^- Quellenstand/gm) ?? []).toHaveLength(2);
    expect(normalized.frontmatter).toMatchObject({
      kind: "wiki_log",
      title: "Änderungsprotokoll",
      generated_by: "taskmaster-wiki-compiler",
    });
  });

  it("überschreibt manuell geänderte Seiten nicht, meldet einen Konflikt und löst ihn nach Entfernen der Seite auf", async () => {
    await writeRawEntry(ownerId, {
      date: "2026-11-10",
      title: "Erste Teamnotiz",
      tags: ["Teamarbeit"],
      body: "Erster Gedanke.",
    });
    await compileOk();
    const edited = `${readDerivedFile(ownerId, "wiki/themes/teamarbeit.md")}\nMeine eigene Ergänzung.\n`;
    writeDerivedFile(ownerId, "wiki/themes/teamarbeit.md", edited);

    await writeRawEntry(ownerId, {
      date: "2026-12-01",
      title: "Zweite Teamnotiz",
      tags: ["Teamarbeit"],
      body: "Neuer Gedanke im Dezember.",
    });
    const result = await compileOk();
    expect(result.changed).toBe(true);
    expect(result.pendingCards.conflicts).toEqual([
      {
        path: "wiki/themes/teamarbeit.md",
        reason: "Seite wurde seit der letzten Kompilierung manuell geändert.",
      },
    ]);
    expect(result.pendingCards.total).toBe(1);
    expect(result.updated).not.toContain("wiki/themes/teamarbeit.md");
    // Andere Seiten werden trotzdem aktualisiert.
    expect(result.updated).toContain("wiki/themes/index.md");
    expect(result.updated).toContain("wiki/purpose.md");
    expect(result.added).toEqual(["wiki/events/2026-12.md"]);

    const kept = readDerivedFile(ownerId, "wiki/themes/teamarbeit.md") as string;
    expect(kept).toBe(edited);
    expect(kept).not.toContain("Zweite Teamnotiz");
    const pendingRaw = readDerivedFile(ownerId, "reviews/pending-cards.md") as string;
    expect(pendingRaw).toContain("`wiki/themes/teamarbeit.md`");
    expect(pendingRaw).toContain("## Konflikte");
    expect(pendingRaw).toContain("manuell geändert");
    expect(derivedFm(ownerId, "reviews/pending-cards.md")).toMatchObject({ conflict_count: 1, merge_count: 0, card_count: 1 });

    const status = await statusOf();
    expect(status).toMatchObject({ compiled: true, stale: false, sourceCount: 2, compiledSourceCount: 2 });
    expect(status.pendingCards.conflicts).toHaveLength(1);
    expect(status.pendingCards.total).toBe(1);
    expect(status.counts).toMatchObject({ sources: 2, themes: 1, pages: 13 });

    // Ein weiterer Lauf ohne Änderungen bleibt ein No-op (kein Protokoll-Spam).
    const logAtConflict = readDerivedFile(ownerId, "wiki/log.md") as string;
    const repeat = await compileOk();
    expect(repeat.changed).toBe(false);
    expect(repeat.pendingCards.total).toBe(1);
    expect(readDerivedFile(ownerId, "wiki/log.md")).toBe(logAtConflict);

    // Auflösen: geänderte Seite entfernen und neu kompilieren.
    expect(deleteDerivedFile(ownerId, "wiki/themes/teamarbeit.md")).toBe(true);
    const resolved = await compileOk();
    expect(resolved.changed).toBe(true);
    expect(resolved.added).toContain("wiki/themes/teamarbeit.md");
    expect(resolved.pendingCards).toEqual({ total: 0, conflicts: [], merges: [] });
    const regenerated = readDerivedFile(ownerId, "wiki/themes/teamarbeit.md") as string;
    expect(regenerated).not.toContain("Meine eigene Ergänzung");
    expect(regenerated).toContain("Zweite Teamnotiz");
    expect(readDerivedFile(ownerId, "reviews/pending-cards.md")).toContain("## Keine offenen Prüfkarten");
    expect(await statusOf()).toMatchObject({ pendingCards: { total: 0, conflicts: [], merges: [] }, stale: false });
    const logAfterResolve = readDerivedFile(ownerId, "wiki/log.md") as string;
    expect(logAfterResolve.length).toBeGreaterThan(logAtConflict.length);
  });

  it("entfernt verwaiste generierte Seiten nur, wenn sie unangetastet sind – sonst Konflikt", async () => {
    await writeRawEntry(ownerId, {
      date: "2026-11-10",
      title: "Bleibt",
      tags: ["Teamarbeit"],
      people: ["Anna Meyer"],
      body: "Bleibt im Vault.",
    });
    const removedNote = await writeRawEntry(ownerId, {
      date: "2026-12-05",
      title: "Wird entfernt",
      tags: ["Fokus"],
      body: "Diese Quelle verschwindet wieder.",
    });
    await compileOk();
    const modified = `${readDerivedFile(ownerId, "wiki/themes/fokus.md")}\nManuelle Notiz.\n`;
    writeDerivedFile(ownerId, "wiki/themes/fokus.md", modified);

    // Raw-Quelle entfernen (nur im Test; im Betrieb ist raw/ write-once).
    expect(deleteRawFile(ownerId, removedNote.path)).toBe(true);
    await rebuildVaultIndex(ownerId);

    const result = await compileOk();
    expect(result.changed).toBe(true);
    expect(result.sourceCount).toBe(1);
    expect(result.removed).toEqual(["wiki/events/2026-12.md"]);
    expect(result.pendingCards.conflicts).toHaveLength(1);
    expect(result.pendingCards.conflicts[0]).toMatchObject({ path: "wiki/themes/fokus.md" });
    expect(result.pendingCards.conflicts[0].reason).toContain("nicht gelöscht");
    expect(result.pendingCards.total).toBe(1);

    // Unangetastete Waise gelöscht, geänderte Waise erhalten + gemeldet.
    expect(existsSync(path.join(userVaultDir(ownerId), "wiki", "events", "2026-12.md"))).toBe(false);
    expect(readDerivedFile(ownerId, "wiki/themes/fokus.md")).toBe(modified);
    expect(readDerivedFile(ownerId, "wiki/themes/teamarbeit.md")).toContain("Bleibt");
    expect(readDerivedFile(ownerId, "wiki/people/anna-meyer.md")).toContain("Bleibt");
    const pending = readDerivedFile(ownerId, "reviews/pending-cards.md") as string;
    expect(pending).toContain("`wiki/themes/fokus.md`");
    expect(pending).toContain("nicht gelöscht");

    // Nach bewusstem Entfernen der verwaisten Seite ist der Konflikt weg.
    deleteDerivedFile(ownerId, "wiki/themes/fokus.md");
    const cleaned = await compileOk();
    expect(cleaned.pendingCards).toEqual({ total: 0, conflicts: [], merges: [] });
    expect(cleaned.added).toEqual([]);
    expect(cleaned.removed).toEqual([]);
    expect(cleaned.changed).toBe(true);
    expect(readDerivedFile(ownerId, "reviews/pending-cards.md")).toContain("## Keine offenen Prüfkarten");
    expect(await statusOf()).toMatchObject({ sourceCount: 1, compiledSourceCount: 1, pendingCards: { total: 0 } });
  });

  it("führt unterschiedliche Schreibweisen zusammen und weist unsichere Merges als Prüfkarten aus", async () => {
    const a = await writeRawEntry(ownerId, {
      date: "2026-11-01",
      title: "Notiz A",
      tags: ["Team Arbeit"],
      people: ["Anna Meyer"],
      body: "Erste Notiz.",
    });
    const b = await writeRawEntry(ownerId, {
      date: "2026-11-02",
      title: "Notiz B",
      tags: ["team-arbeit"],
      people: ["Anna-Meyer"],
      body: "Zweite Notiz.",
    });
    const c = await writeRawEntry(ownerId, {
      date: "2026-11-03",
      title: "Notiz C",
      tags: ["team  arbeit"],
      body: "Dritte Notiz.",
    });
    // Kontrollfall: nur Groß-/Kleinschreibung unterscheidet sich → kein Merge.
    await writeRawEntry(ownerId, {
      date: "2026-11-04",
      title: "Notiz D",
      tags: ["Fokus"],
      body: "Vierte Notiz.",
    });
    await writeRawEntry(ownerId, {
      date: "2026-11-05",
      title: "Notiz E",
      tags: ["fokus"],
      body: "Fünfte Notiz.",
    });
    await writeRawEntry(ownerId, {
      date: "2026-11-06",
      title: "Notiz F",
      tags: ["Fokus"],
      body: "Sechste Notiz.",
    });

    const result = await compileOk();
    expect(result.counts).toMatchObject({ sources: 6, themes: 2, people: 1, patterns: 0 });
    expect(result.pendingCards.conflicts).toEqual([]);
    expect(result.pendingCards.merges).toEqual([
      {
        entity: "person",
        slug: "anna-meyer",
        labels: expect.arrayContaining(["Anna Meyer", "Anna-Meyer"]),
      },
      {
        entity: "theme",
        slug: "team-arbeit",
        labels: expect.arrayContaining(["Team Arbeit", "team-arbeit", "team arbeit"]),
      },
    ]);
    expect(result.pendingCards.merges).toHaveLength(2);
    expect(result.pendingCards.total).toBe(2);
    expect(result.pendingCards.merges[0].labels).toHaveLength(2);
    expect(result.pendingCards.merges[1].labels).toHaveLength(3);

    const theme = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/team-arbeit.md") as string);
    expect(theme.frontmatter).toMatchObject({
      slug: "team-arbeit",
      source_count: 3,
      generated_by: "taskmaster-wiki-compiler",
      sources: [a.path, b.path, c.path],
    });
    expect(theme.frontmatter.aliases).toHaveLength(2);
    expect(theme.frontmatter.months).toEqual(["2026-11"]);
    expect(theme.body).not.toContain("Weitere Schreibweisen");
    expect(theme.body).toContain("## Quellen");
    const person = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/people/anna-meyer.md") as string);
    expect(person.frontmatter).toMatchObject({ slug: "anna-meyer", source_count: 2, sources: [a.path, b.path] });
    expect(person.frontmatter.aliases).toEqual(["Anna-Meyer"]);

    // Kontrollfall ohne Merge-Karte.
    expect(result.pendingCards.merges.some((merge: { slug: string }) => merge.slug === "fokus")).toBe(false);
    const fokus = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/fokus.md") as string);
    expect(fokus.frontmatter).toMatchObject({ slug: "fokus", source_count: 3 });
    expect(fokus.frontmatter.aliases).toEqual(["fokus"]);

    const pending = readDerivedFile(ownerId, "reviews/pending-cards.md") as string;
    expect(pending).toContain("## Unsichere Merges");
    expect(pending).toContain("Unsichere Merges: 2");
    expect(pending).toContain("`anna-meyer`");
    expect(pending).toContain("`team-arbeit`");
    expect(pending).toContain("„Team Arbeit“");
    expect(derivedFm(ownerId, "reviews/pending-cards.md")).toMatchObject({ conflict_count: 0, merge_count: 2, card_count: 2 });

    const status = await statusOf();
    expect(status.pendingCards.total).toBe(2);
    expect(status.pendingCards.merges).toHaveLength(2);

    // Gleicher Quellenstand → Merges bleiben gleich, kein Änderungsbedarf.
    const repeat = await compileOk();
    expect(repeat.changed).toBe(false);
    expect(repeat.pendingCards.total).toBe(2);
  });

  it("schreibt die Prüfkarten-Seite auch bei manueller Änderung neu (dokumentierte Ausnahme)", async () => {
    await writeRawEntry(ownerId, { date: "2026-11-01", title: "Notiz", tags: ["Thema"], body: "Text." });
    await compileOk();
    writeDerivedFile(ownerId, "reviews/pending-cards.md", "---\nkind: pending_cards\n---\n\nManuell überschrieben.\n");
    const result = await compileOk();
    expect(result.changed).toBe(true);
    expect(result.pendingCards.total).toBe(0);
    expect(result.added).toEqual([]);
    expect(result.removed).toEqual([]);
    const pending = readDerivedFile(ownerId, "reviews/pending-cards.md") as string;
    expect(pending).not.toContain("Manuell überschrieben");
    expect(pending).toContain("## Keine offenen Prüfkarten");
    expect(readDerivedFile(ownerId, "wiki/log.md")).toContain("1 Quellen");
  });

  it("bezieht nicht-Vault-Wissensquellen (Notiz, Tagebuch, Meditation) in Wiki und Status ein", async () => {
    const raw = await writeRawEntry(ownerId, {
      date: "2026-12-01",
      title: "Raw-Notiz",
      tags: ["Fokus"],
      people: ["Anna Meyer"],
      body: "Raw mit #Fokus und [[Anna Meyer]].",
    });
    const createdAt = new Date(2026, 11, 2, 12, 0, 0);
    const noteId = uuid();
    getDb()
      .insert(notes)
      .values({
        id: noteId,
        userId: ownerId,
        kind: "text",
        title: "DB-Notiz: Planung",
        body: "DB-Notiz mit #Teamarbeit und [[Anna Meyer]].",
        createdAt,
        updatedAt: createdAt,
      })
      .run();
    const entryId = uuid();
    getDb()
      .insert(journalEntries)
      .values({
        id: entryId,
        userId: ownerId,
        entryDate: "2026-12-03",
        text: "Tagebuch über #Fokus und [[Anna Meyer]].",
        createdAt: new Date(2026, 11, 3, 12, 0, 0),
        updatedAt: new Date(2026, 11, 3, 12, 0, 0),
      })
      .run();
    const sessionId = uuid();
    getDb()
      .insert(meditationSessions)
      .values({
        id: sessionId,
        userId: ownerId,
        startedAt: new Date(2026, 11, 4, 12, 0, 0),
        endedAt: new Date(2026, 11, 4, 12, 10, 0),
        actualDurationSec: 600,
        note: "Meditation über #Achtsamkeit.",
        createdAt: new Date(2026, 11, 4, 12, 0, 0),
      })
      .run();
    getDb()
      .insert(meditationComments)
      .values({
        id: uuid(),
        userId: ownerId,
        sessionId,
        text: "Kommentar zu #Fokus.",
        createdAt: new Date(2026, 11, 4, 12, 15, 0),
      })
      .run();
    const noteKey = `note:${noteId}`;
    const journalKey = `journal_entry:${entryId}`;
    const meditationKey = `meditation:${sessionId}`;

    const before = await statusOf();
    expect(before).toMatchObject({ compiled: false, stale: true, sourceCount: 4, compiledSourceCount: 0 });

    const result = await compileOk();
    expect(result.sourceCount).toBe(4);
    expect(result.counts).toMatchObject({
      sources: 4,
      themes: 3,
      people: 1,
      events: 1,
      timeline: 1,
      patterns: 0,
    });

    // Deterministische Seiten nutzen dieselben Quellpfade wie die Wissens-KI.
    const fokus = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/fokus.md") as string);
    expect(fokus.frontmatter).toMatchObject({
      slug: "fokus",
      source_count: 3,
      sources: [raw.path, journalKey, meditationKey],
    });
    expect(fokus.body).toContain(`\`${journalKey}\``);
    expect(fokus.body).toContain("Tagebucheintrag");
    expect(fokus.body).toContain("Meditation");
    const teamarbeit = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/teamarbeit.md") as string);
    expect(teamarbeit.frontmatter).toMatchObject({ source_count: 1, sources: [noteKey] });
    expect(teamarbeit.body).toContain("DB-Notiz: Planung");
    const anna = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/people/anna-meyer.md") as string);
    expect(anna.frontmatter).toMatchObject({ sources: [raw.path, noteKey, journalKey] });

    const after = await statusOf();
    expect(after).toMatchObject({
      compiled: true,
      stale: false,
      sourceCount: 4,
      compiledSourceCount: 4,
      sourceFingerprint: result.sourceFingerprint,
    });

    // Eine Änderung an der DB-Notiz macht den Wiki-Stand stale und wird beim
    // nächsten Lauf berücksichtigt.
    getDb()
      .update(notes)
      .set({
        body: "DB-Notiz mit #Teamarbeit, #Neues-Thema und [[Anna Meyer]].",
        updatedAt: new Date(2026, 11, 5, 12, 0, 0),
      })
      .where(eq(notes.id, noteId))
      .run();
    expect(await statusOf()).toMatchObject({ stale: true, sourceCount: 4, compiledSourceCount: 4 });
    const second = await compileOk();
    expect(second.counts).toMatchObject({ sources: 4, themes: 4, people: 1 });
    expect(readDerivedFile(ownerId, "wiki/themes/neues-thema.md")).toContain(`\`${noteKey}\``);
    expect(await statusOf()).toMatchObject({ stale: false, sourceCount: 4, compiledSourceCount: 4 });
  });

  it("trennt Nutzer-Vaults strikt, verlangt Login und weist ungültige oder fremde Pfade ab", async () => {
    const secret = await writeRawEntry(ownerId, {
      date: "2026-11-11",
      title: "Geheime Notiz",
      tags: ["Geheimprojekt"],
      body: "Nur für den Eigentümer bestimmt.",
    });
    const compiled = await compileOk();
    expect(compiled.counts.sources).toBe(1);
    const ownerSnapshot = snapshotDerived(ownerId);

    // Anderer Nutzer sieht nichts, auch nicht über direkte Seiten- oder Pfadzugriffe.
    const otherBefore = await statusOf(otherToken);
    expect(otherBefore).toMatchObject({
      compiled: false,
      stale: false,
      sourceCount: 0,
      compiledSourceCount: 0,
      compiledAt: null,
      pendingCards: { total: 0 },
    });
    expect(otherBefore.counts.pages).toBe(0);
    expect((await pagesOf(otherToken)).items).toEqual([]);
    const foreignPage = await pageOf("wiki/themes/geheimprojekt.md", otherToken);
    expect(foreignPage.statusCode).toBe(404);
    expect(foreignPage.json().error.code).toBe("WIKI_PAGE_NOT_FOUND");

    await writeRawEntry(otherId, { date: "2026-11-12", title: "Eigene Notiz", tags: ["Eigenes"], body: "Text." });
    const otherCompiled = await compileOk(otherToken);
    expect(otherCompiled.sourceCount).toBe(1);
    expect(otherCompiled.counts).toMatchObject({ themes: 1, pages: 12 });
    expect(otherCompiled.pages).not.toContain("wiki/themes/geheimprojekt.md");
    const otherIndex = readDerivedFile(otherId, "wiki/index.md") as string;
    expect(otherIndex).not.toContain("Geheime Notiz");
    expect(otherIndex).not.toContain("Geheimprojekt");
    expect(existsSync(path.join(userVaultDir(otherId), "wiki", "themes", "geheimprojekt.md"))).toBe(false);
    // Der Vault des Eigentümers bleibt unberührt.
    expect(snapshotDerived(ownerId)).toEqual(ownerSnapshot);
    expect(existsSync(path.join(userVaultDir(ownerId), secret.path))).toBe(true);
    expect((await pagesOf()).items.map((item: { path: string }) => item.path)).toContain("wiki/themes/geheimprojekt.md");

    // Unangemeldet → 401.
    for (const [method, url] of [
      ["GET", "/api/vault/wiki/status"],
      ["POST", "/api/vault/wiki/compile"],
      ["GET", "/api/vault/wiki/pages"],
      ["GET", "/api/vault/wiki/page?path=wiki%2Findex.md"],
      ["POST", "/api/vault/reflections/chat"],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === "POST" ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }

    // Pfad- und Parameterprüfung.
    for (const badPath of [
      "../secret",
      "raw/notes/x.md",
      "wiki/../../etc/passwd",
      "wiki/foo.txt",
      "wiki/.compiler-state.json",
      ".gitignore",
    ]) {
      const res = await pageOf(badPath);
      expect(res.statusCode, badPath).toBe(400);
      expect(res.json().error.code).toBe("VAULT_PATH_INVALID");
    }
    const missingParam = await app.inject({
      method: "GET",
      url: "/api/vault/wiki/page",
      headers: headers(ownerToken),
    });
    expect(missingParam.statusCode).toBe(400);
    const missingPage = await pageOf("wiki/gibt-es-nicht.md");
    expect(missingPage.statusCode).toBe(404);
    expect(missingPage.json().error.code).toBe("WIKI_PAGE_NOT_FOUND");
  });
});
