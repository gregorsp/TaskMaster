import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHash, randomBytes, scrypt } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import { notes, users, vaultMigrationItems } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";
import {
  listRawMarkdown,
  readManifest,
  readRawBuffer,
  verifyVaultIntegrity,
  writeRaw,
} from "../src/modules/vault/vault.store.js";
import {
  parseVaultMarkdown,
  serializeVaultMarkdown,
} from "../src/modules/vault/vault.markdown.js";
import {
  getVaultIndexStatus,
  isVectorSupported,
  searchVaultVectors,
  storeVaultEmbeddings,
} from "../src/modules/vault/vault.index.js";
import {
  commitVaultChanges,
  ensureVaultInitialized,
  getVaultGitLog,
  listVaultGitFiles,
} from "../src/modules/vault/vault.git.js";
import { writeDerivedFile } from "../src/modules/vault/vault.store.js";
import { configureVaultMigrationForTests } from "../src/modules/vault/vault.migration.js";

const PASSWORD = "vaultpass12345";
const KEYLEN = 64;

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let adminId: string;
let ownerToken: string;
let otherToken: string;
let adminToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string, isAdmin = false): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@vault.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      isAdmin,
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

async function createNote(token: string, body: string, title?: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/vault/entries",
    headers: headers(token),
    payload: { kind: "note", title, body },
  });
  return res;
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-vault-test-"));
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
    // Windows kann Dateien kurz halten; Temp-Verzeichnis ist unkritisch.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetLoginThrottle();
  configureVaultMigrationForTests(null);
  ownerId = await seedUser("vault_owner");
  otherId = await seedUser("vault_other");
  adminId = await seedUser("vault_admin", true);
  ownerToken = await login("vault_owner@vault.test");
  otherToken = await login("vault_other@vault.test");
  adminToken = await login("vault_admin@vault.test");
});

describe("Vault-Rohdaten (write-once)", () => {
  it("erzwingt Write-once, idempotente Wiederholung und ein SHA-256-Manifest", () => {
    const rawPath = "raw/notes/2026/2026-01-01_note-abc12345.md";
    const content = "Hallo Welt\n\nErste Zeile bleibt unverändert.\n";
    const expectedSha = createHash("sha256").update(content, "utf8").digest("hex");

    const first = writeRaw(ownerId, {
      path: rawPath,
      content,
      kind: "note",
      sourceId: "note-abc12345",
      source: "legacy",
      createdAt: "2026-01-01T09:00:00.000Z",
    });
    expect(first.created).toBe(true);
    expect(first.sha256).toBe(expectedSha);
    expect(first.bytes).toBe(Buffer.byteLength(content, "utf8"));

    const file = path.join(userVaultDir(ownerId), "raw", "notes", "2026", "2026-01-01_note-abc12345.md");
    expect(readFileSync(file, "utf8")).toBe(content);
    expect(readRawBuffer(ownerId, rawPath)?.toString("utf8")).toBe(content);

    const manifest = readManifest(ownerId);
    expect(manifest).toHaveLength(1);
    expect(manifest[0]).toMatchObject({
      path: rawPath,
      sha256: expectedSha,
      kind: "note",
      sourceId: "note-abc12345",
      source: "legacy",
    });

    // Identischer Inhalt: idempotent, kein neuer Manifest-Eintrag.
    const second = writeRaw(ownerId, { path: rawPath, content, kind: "note", sourceId: "note-abc12345", source: "legacy" });
    expect(second.created).toBe(false);
    expect(second.sha256).toBe(expectedSha);
    expect(readManifest(ownerId)).toHaveLength(1);

    // Abweichender Inhalt: niemals überschreiben.
    let conflict: { code?: string; statusCode?: number } | null = null;
    try {
      writeRaw(ownerId, { path: rawPath, content: "Andere Inhalte", kind: "note", sourceId: "note-abc12345", source: "legacy" });
    } catch (error) {
      conflict = error as { code?: string; statusCode?: number };
    }
    expect(conflict?.code).toBe("VAULT_RAW_CONFLICT");
    expect(conflict?.statusCode).toBe(409);
    expect(readFileSync(file, "utf8")).toBe(content);

    const verified = verifyVaultIntegrity(ownerId);
    expect(verified).toMatchObject({ checked: 1, ok: true, mismatches: [], missing: [] });

    // Manipulation wird erkannt.
    writeFileSync(file, "Manipuliert\n", "utf8");
    const tampered = verifyVaultIntegrity(ownerId);
    expect(tampered.ok).toBe(false);
    expect(tampered.mismatches).toHaveLength(1);
    expect(tampered.mismatches[0].path).toBe(rawPath);
    expect(tampered.mismatches[0].expected).toBe(expectedSha);
  });

  it("weist Pfad-Traversal, absolute Pfade und ungültige Nutzerkennungen ab", () => {
    expect(() => userVaultDir("../fremd")).toThrow();
    expect(() => userVaultDir("a/b")).toThrow();
    expect(() => userVaultDir("")).toThrow();
    expect(() => writeRaw(ownerId, { path: "../escape.md", content: "x", kind: "note" })).toThrow();
    expect(() => writeRaw(ownerId, { path: "raw/notes/../../escape.md", content: "x", kind: "note" })).toThrow();
    expect(() => writeRaw(ownerId, { path: "/etc/passwd", content: "x", kind: "note" })).toThrow();
    expect(() => writeRaw(ownerId, { path: "wiki/../raw/x.md", content: "x", kind: "note" })).toThrow();
    expect(() => writeRaw(ownerId, { path: "wiki/index.md", content: "x", kind: "note" })).toThrow();
    expect(() => writeRaw(ownerId, { path: "raw\\notes\\x.md", content: "x", kind: "note" })).toThrow();
    // Nichts davon darf außerhalb des Nutzer-Namespaces gelandet sein.
    expect(existsSync(path.join(vaultRoot, "escape.md"))).toBe(false);
    expect(existsSync(path.join(userVaultDir(ownerId), "raw", "notes", "..", "..", "escape.md"))).toBe(false);
  });

  it("serialisiert und parst Markdown mit YAML-Frontmatter verlustfrei", () => {
    const content = serializeVaultMarkdown(
      { kind: "note", title: 'Titel mit "Anführungszeichen" und Ümläuten', tags: ["eins", "zwei"], date: "2026-01-01" },
      "Zeile 1\n\nZeile 2 mit **Markdown**"
    );
    expect(content.startsWith("---\n")).toBe(true);
    const parsed = parseVaultMarkdown(content);
    expect(parsed.frontmatter.kind).toBe("note");
    expect(parsed.frontmatter.title).toBe('Titel mit "Anführungszeichen" und Ümläuten');
    expect(parsed.frontmatter.tags).toEqual(["eins", "zwei"]);
    expect(parsed.body).toBe("Zeile 1\n\nZeile 2 mit **Markdown**");
  });
});

describe("Vault-APIs und Eigentümergrenze", () => {
  it("legt Einträge write-once an, listet, liest, indiziert und durchsucht sie", async () => {
    const noteRes = await createNote(ownerToken, "Einzigartiges Wort Zitronenfalter überrascht.\nZweite Zeile.", "Meine Notiz");
    expect(noteRes.statusCode).toBe(201);
    const note = noteRes.json();
    expect(note.kind).toBe("note");
    expect(note.title).toBe("Meine Notiz");
    expect(note.source).toBe("vault");
    expect(note.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(note.rawPath).toMatch(/^raw\/notes\/\d{4}\/\d{4}-\d{2}-\d{2}_[0-9a-f-]+\.md$/);
    const noteFile = path.join(userVaultDir(ownerId), ...note.rawPath.split("/"));
    expect(existsSync(noteFile)).toBe(true);
    expect(readFileSync(noteFile, "utf8")).toContain("Zitronenfalter");

    const journalRes = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(ownerToken),
      payload: { kind: "journal_entry", date: "2026-02-03", text: "Tagebuchtext mit Blaubeerigem Ausblick." },
    });
    expect(journalRes.statusCode).toBe(201);
    expect(journalRes.json().rawPath).toBe(
      `raw/journal/2026/2026-02-03_${journalRes.json().id}.md`
    );

    const meditationRes = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(ownerToken),
      payload: {
        kind: "meditation",
        startedAt: "2026-02-04T07:30:00.000Z",
        durationSec: 600,
        note: "Stille Übung mit Kerzenduft.",
        concentration: 4,
      },
    });
    expect(meditationRes.statusCode).toBe(201);
    expect(meditationRes.json().frontmatter.actual_duration_sec).toBe(600);

    const list = await app.inject({ method: "GET", url: "/api/vault/entries?kind=note", headers: headers(ownerToken) });
    expect(list.statusCode).toBe(200);
    expect(list.json().total).toBe(1);
    expect(list.json().items[0].id).toBe(note.id);
    expect(list.json().items[0].body).toBeUndefined();
    expect(list.headers["cache-control"]).toBe("no-store");

    const all = await app.inject({ method: "GET", url: "/api/vault/entries", headers: headers(ownerToken) });
    expect(all.json().total).toBe(3);

    const detail = await app.inject({
      method: "GET",
      url: `/api/vault/entries/note/${note.id}`,
      headers: headers(ownerToken),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().body).toContain("Zitronenfalter");
    expect(detail.json().frontmatter.kind).toBe("note");

    const search1 = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Zitronenfalter",
      headers: headers(ownerToken),
    });
    expect(search1.statusCode).toBe(200);
    expect(search1.json().results[0].path).toBe(note.rawPath);
    expect(search1.json().results[0].snippet).toContain("Zitronenfalter");

    // Prefix-Suche + Umlaut (unicode61 remove_diacritics)
    const searchPrefix = await app.inject({
      method: "GET",
      url: `/api/vault/search?q=${encodeURIComponent("Übun")}`,
      headers: headers(ownerToken),
    });
    expect(searchPrefix.json().results.some((r: { path: string }) => r.path === meditationRes.json().rawPath)).toBe(true);

    const searchJournal = await app.inject({
      method: "GET",
      url: `/api/vault/search?q=${encodeURIComponent("Blaubeerigem")}`,
      headers: headers(ownerToken),
    });
    expect(searchJournal.json().results[0].path).toBe(journalRes.json().rawPath);

    // FTS-Operatoren aus Nutzereingaben werden neutralisiert (kein 500).
    for (const query of ['"Zitronenfalter" OR "Blaubeere"', "***", 'foo" OR 1=1 --', "Zitronenfalter ("]) {
      const res = await app.inject({
        method: "GET",
        url: `/api/vault/search?q=${encodeURIComponent(query)}`,
        headers: headers(ownerToken),
      });
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.json().results)).toBe(true);
    }

    const status = await app.inject({ method: "GET", url: "/api/vault/status", headers: headers(ownerToken) });
    expect(status.statusCode).toBe(200);
    expect(status.json().entries).toBe(3);
    expect(status.json().initialized).toBe(true);
    expect(status.json().index.exists).toBe(true);
    expect(status.json().index.documents).toBeGreaterThanOrEqual(7); // 3 Einträge + 4 Gerüstdateien
    expect(status.json().git.commits).toBeGreaterThanOrEqual(1);

    const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verify.json()).toMatchObject({ checked: 3, ok: true, mismatches: [], missing: [] });

    // Ungültige Eingaben
    const badKind = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(ownerToken),
      payload: { kind: "wiki_index" },
    });
    expect(badKind.statusCode).toBe(400);
    const badDate = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(ownerToken),
      payload: { kind: "journal_entry", date: "03.02.2026", text: "x" },
    });
    expect(badDate.statusCode).toBe(400);
    const unknownKind = await app.inject({
      method: "GET",
      url: "/api/vault/entries/unbekannt/abc",
      headers: headers(ownerToken),
    });
    expect(unknownKind.statusCode).toBe(400);
    const missing = await app.inject({
      method: "GET",
      url: "/api/vault/entries/note/does-not-exist",
      headers: headers(ownerToken),
    });
    expect(missing.statusCode).toBe(404);
  });

  it("erzwingt Eigentümer- und Admin-Ausschluss über alle Vault-Endpunkte", async () => {
    const created = await createNote(ownerToken, "Geheimnis-Blaubeere nur für den Eigentümer.", "Privat");
    expect(created.statusCode).toBe(201);
    const entry = created.json();

    for (const [label, token] of [
      ["anderer Nutzer", otherToken],
      ["Admin", adminToken],
    ] as const) {
      const list = await app.inject({
        method: "GET",
        url: `/api/vault/entries?userId=${ownerId}`,
        headers: headers(token),
      });
      expect(list.statusCode, label).toBe(200);
      expect(list.json().total, label).toBe(0);

      const detail = await app.inject({
        method: "GET",
        url: `/api/vault/entries/note/${entry.id}?userId=${ownerId}`,
        headers: headers(token),
      });
      expect(detail.statusCode, label).toBe(404);

      const search = await app.inject({
        method: "GET",
        url: `/api/vault/search?q=Blaubeere&userId=${ownerId}`,
        headers: headers(token),
      });
      expect(search.json().results, label).toEqual([]);

      const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(token) });
      expect(verify.json().checked, label).toBe(0);

      const status = await app.inject({ method: "GET", url: "/api/vault/status", headers: headers(token) });
      expect(status.json().entries, label).toBe(0);

      const migration = await app.inject({ method: "GET", url: "/api/vault/migration/status", headers: headers(token) });
      expect(migration.json().vault.entries, label).toBe(0);
      expect(migration.json().totals.total, label).toBe(0);

      const history = await app.inject({ method: "GET", url: "/api/vault/git/log", headers: headers(token) });
      // Suche initialisiert ggf. ein leeres eigenes Gerüst; fremde Historie
      // (z. B. Wiki-Commits des Eigentümers) darf dort nie auftauchen.
      expect(
        history.json().commits.every((commit: { message: string }) => commit.message === "Vault initialisiert"),
        label
      ).toBe(true);
    }

    // Admin hat einen eigenen, getrennten Vault und sieht dort nur eigene Inhalte.
    const adminNote = await createNote(adminToken, "Admin-eigenes-Wort Wacholderbeere.", "Admin-Notiz");
    expect(adminNote.statusCode).toBe(201);
    const adminSearch = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Blaubeere",
      headers: headers(adminToken),
    });
    expect(adminSearch.json().results).toEqual([]);
    const adminOwnSearch = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Wacholderbeere",
      headers: headers(adminToken),
    });
    expect(adminOwnSearch.json().results).toHaveLength(1);
    const ownerSearchAdminWord = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Wacholderbeere",
      headers: headers(ownerToken),
    });
    expect(ownerSearchAdminWord.json().results).toEqual([]);
    expect(existsSync(userVaultDir(adminId))).toBe(true);
    // Der andere Nutzer hat durch die Suche höchstens ein leeres Gerüst; keine fremden Rohdaten.
    expect(listRawMarkdown(otherId)).toEqual([]);
  });

  it("verlangt eine gültige Sitzung und weist widerrufene Tokens ab", async () => {
    const anonymous = await app.inject({ method: "GET", url: "/api/vault/status" });
    expect(anonymous.statusCode).toBe(401);
    const anonymousEntries = await app.inject({ method: "GET", url: "/api/vault/entries" });
    expect(anonymousEntries.statusCode).toBe(401);

    const ok = await app.inject({ method: "GET", url: "/api/vault/status", headers: headers(ownerToken) });
    expect(ok.statusCode).toBe(200);

    const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers: headers(ownerToken) });
    expect(logout.statusCode).toBe(200);

    const revoked = await app.inject({ method: "GET", url: "/api/vault/entries", headers: headers(ownerToken) });
    expect(revoked.statusCode).toBe(401);
    const revokedSearch = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=test",
      headers: headers(ownerToken),
    });
    expect(revokedSearch.statusCode).toBe(401);
  });

  it("entfernt den Vault beim Löschen des Kontos, aber keinen fremden Vault", async () => {
    const ownerNote = await createNote(ownerToken, "Bleibt erhalten.", "Eigentümer-Notiz");
    expect(ownerNote.statusCode).toBe(201);
    const otherNote = await createNote(otherToken, "Wird mit dem Konto gelöscht.", "Konto-Notiz");
    expect(otherNote.statusCode).toBe(201);
    expect(existsSync(userVaultDir(otherId))).toBe(true);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/users/${otherId}`,
      headers: headers(adminToken),
    });
    expect(deleted.statusCode).toBe(200);
    expect(existsSync(userVaultDir(otherId))).toBe(false);
    expect(existsSync(userVaultDir(ownerId))).toBe(true);
    expect(listRawMarkdown(ownerId)).toHaveLength(1);

    const loginAgain = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "vault_other@vault.test", password: PASSWORD },
    });
    expect(loginAgain.statusCode).toBe(401);
  });
});

describe("Index, Git und Integrität", () => {
  it("baut den Index deterministisch aus Dateien neu auf und bleibt suchfähig", async () => {
    const entry = (await createNote(ownerToken, "Deterministischer Suchtext Mirabelle.", "Index-Notiz")).json();
    const firstSearch = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Mirabelle",
      headers: headers(ownerToken),
    });
    expect(firstSearch.json().results).toHaveLength(1);

    const rawFile = path.join(userVaultDir(ownerId), ...entry.rawPath.split("/"));
    const hashBefore = createHash("sha256").update(readFileSync(rawFile)).digest("hex");

    // Index-Datei physisch löschen: Suche baut ihn aus den Markdown-Dateien neu auf.
    rmSync(path.join(userVaultDir(ownerId), "index"), { recursive: true, force: true });
    expect(getVaultIndexStatus(ownerId).exists).toBe(false);
    const afterDelete = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Mirabelle",
      headers: headers(ownerToken),
    });
    expect(afterDelete.json().results).toHaveLength(1);
    expect(afterDelete.json().results[0].path).toBe(entry.rawPath);
    expect(getVaultIndexStatus(ownerId).exists).toBe(true);

    const rebuildA = await app.inject({ method: "POST", url: "/api/vault/index/rebuild", headers: headers(ownerToken) });
    const rebuildB = await app.inject({ method: "POST", url: "/api/vault/index/rebuild", headers: headers(ownerToken) });
    expect(rebuildA.statusCode).toBe(200);
    expect(rebuildA.json().documents).toBe(rebuildB.json().documents);
    expect(rebuildA.json().documents).toBe(5); // 1 Roh-Eintrag + 4 Gerüstdateien

    const secondSearch = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Mirabelle",
      headers: headers(ownerToken),
    });
    expect(secondSearch.json().results).toEqual(firstSearch.json().results);

    // Raw-Datei ist durch Index-Rebuilds unverändert.
    expect(createHash("sha256").update(readFileSync(rawFile)).digest("hex")).toBe(hashBefore);
  });

  it("versioniert nur wiki/reviews in Git, committet idempotent und trennt Nutzer-Repos", async () => {
    const init = await ensureVaultInitialized(ownerId);
    expect(init.initialized).toBe(true);
    const tracked = await listVaultGitFiles(ownerId);
    expect(tracked).toContain("wiki/index.md");
    expect(tracked).toContain("wiki/log.md");
    expect(tracked).toContain("wiki/purpose.md");
    expect(tracked).toContain("reviews/pending-cards.md");
    expect(tracked).toContain(".gitignore");
    expect(tracked.some((file) => file.startsWith("raw/"))).toBe(false);

    const initialLog = await getVaultGitLog(ownerId);
    expect(initialLog.length).toBeGreaterThanOrEqual(1);
    expect(initialLog.some((commit) => commit.message === "Vault initialisiert")).toBe(true);

    // Neuer Roh-Eintrag: Write-once im Dateisystem, aber nicht in Git.
    const entry = (await createNote(ownerToken, "Nicht in Git, nur im Raw-Store.", "Raw-Notiz")).json();
    const trackedAfterRaw = await listVaultGitFiles(ownerId);
    expect(trackedAfterRaw.some((file) => file.startsWith("raw/"))).toBe(false);
    expect(trackedAfterRaw).not.toContain(entry.rawPath);
    expect(await getVaultGitLog(ownerId)).toHaveLength(initialLog.length);

    // Abgeleitete Wiki-Datei ändern → Commit; sofortiger zweiter Commit ist ein No-op.
    writeDerivedFile(ownerId, "wiki/themes/beispiel.md", serializeVaultMarkdown({ kind: "wiki_page", title: "Beispiel" }, "Themenseite"));
    writeDerivedFile(ownerId, "wiki/log.md", serializeVaultMarkdown({ kind: "wiki_log", title: "Änderungsprotokoll" }, "# Änderungsprotokoll\n\n- Testeintrag"));
    const commit = await commitVaultChanges(ownerId, "Wiki: Testeintrag");
    expect(commit.committed).toBe(true);
    const noChange = await commitVaultChanges(ownerId, "Wiki: erneut");
    expect(noChange.committed).toBe(false);
    const log = await getVaultGitLog(ownerId);
    expect(log[0].message).toBe("Wiki: Testeintrag");
    expect(log).toHaveLength(initialLog.length + 1);
    expect(await listVaultGitFiles(ownerId)).toContain("wiki/themes/beispiel.md");

    // Fehlgeschlagener/ausstehender Commit wird beim nächsten Aufruf nachgeholt.
    writeDerivedFile(ownerId, "reviews/pending-cards.md", serializeVaultMarkdown({ kind: "pending_cards", title: "Offene Prüfkarten" }, "# Offene Prüfkarten\n\n- Prüfkarte"));
    const catchUp = await commitVaultChanges(ownerId, "Reviews: Prüfkarte");
    expect(catchUp.committed).toBe(true);

    // Zweiter Nutzer: eigenes Repository, eigene Historie, kein fremdes Wiki.
    await ensureVaultInitialized(otherId);
    const otherFiles = await listVaultGitFiles(otherId);
    expect(otherFiles).toContain("wiki/index.md");
    expect(otherFiles).not.toContain("wiki/themes/beispiel.md");
    const otherLog = await getVaultGitLog(otherId);
    expect(otherLog.every((c) => c.message === "Vault initialisiert")).toBe(true);
  });

  it("speichert optionale lokale Embeddings und sucht per sqlite-vec", async () => {
    const entry = (await createNote(ownerToken, "Vektor-Beispiel mit Alpha und Beta.", "Vektor-Notiz")).json();
    if (!isVectorSupported()) {
      // Ohne ladbare sqlite-vec-Extension bleibt FTS5 die Rückfallebene; API bleibt nutzbar.
      const status = getVaultIndexStatus(ownerId);
      expect(status.ftsEnabled).toBe(true);
      return;
    }

    // Index neu aufbauen, damit die Dokumentzeile sicher existiert.
    await app.inject({ method: "POST", url: "/api/vault/index/rebuild", headers: headers(ownerToken) });
    const stored = storeVaultEmbeddings(ownerId, [
      { path: entry.rawPath, chunkIndex: 0, text: "Alpha", embedding: [1, 0, 0] },
      { path: entry.rawPath, chunkIndex: 1, text: "Beta", embedding: [0, 1, 0] },
    ]);
    expect(stored).toMatchObject({ stored: 2, vectorEnabled: true, dimensions: 3 });

    const hits = searchVaultVectors(ownerId, [0.99, 0.01, 0], 2);
    expect(hits).toHaveLength(2);
    expect(hits[0].text).toBe("Alpha");
    expect(hits[0].path).toBe(entry.rawPath);
    expect(hits[0].distance).toBeLessThan(hits[1].distance);

    // Dimensionswechsel wird abgelehnt (Rebuild nötig).
    expect(() =>
      storeVaultEmbeddings(ownerId, [{ path: entry.rawPath, chunkIndex: 0, text: "x", embedding: [1, 0] }])
    ).toThrow(/Dimension/);

    // Rebuild verwirft Vektoren (sie sind aus Markdown nicht ableitbar) – FTS5 bleibt.
    await app.inject({ method: "POST", url: "/api/vault/index/rebuild", headers: headers(ownerToken) });
    expect(searchVaultVectors(ownerId, [1, 0, 0], 2)).toEqual([]);
    const fts = await app.inject({ method: "GET", url: "/api/vault/search?q=Alpha", headers: headers(ownerToken) });
    expect(fts.json().results.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Alt-Daten-Ausblendung (Notizen)", () => {
  it("zeigt migrierte Notizen schreibgeschützt aus dem Vault, lässt den Vault aber unberührt", async () => {
    // Handgefertigter Migrationsnachweis für eine Alt-Notiz, die im Vault liegt.
    const noteId = uuid();
    getDb()
      .insert(notes)
      .values({
        id: noteId,
        userId: ownerId,
        kind: "text",
        title: "Alt-Notiz",
        body: "Alter Inhalt",
        createdAt: new Date("2026-01-05T10:00:00.000Z"),
        updatedAt: new Date("2026-01-05T10:00:00.000Z"),
      })
      .run();

    // Ohne Migration ist die Alt-Notiz sichtbar.
    const before = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(before.json().items.map((item: { id: string }) => item.id)).toEqual([noteId]);

    // Rohdatei + Migrationsnachweis anlegen (wie der Migrationslauf).
    const { rawNotePath } = await import("../src/modules/vault/vault.paths.js");
    const rawPath = rawNotePath(noteId, new Date("2026-01-05T10:00:00.000Z"));
    const content = serializeVaultMarkdown({ kind: "note", title: "Alt-Notiz", source: "legacy", source_id: noteId }, "Alter Inhalt");
    const written = writeRaw(ownerId, { path: rawPath, content, kind: "note", sourceId: noteId, source: "legacy" });
    getDb()
      .insert(vaultMigrationItems)
      .values({
        userId: ownerId,
        domain: "note",
        sourceId: noteId,
        rawPath,
        sha256: written.sha256,
        status: "done",
        migratedAt: new Date(),
      })
      .run();

    const after = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(after.json().items).toHaveLength(1);
    expect(after.json().items[0]).toMatchObject({
      id: noteId,
      archived: true,
      title: "Alt-Notiz",
      body: "Alter Inhalt",
      rawPath,
    });
    const detail = await app.inject({ method: "GET", url: `/api/notes/${noteId}`, headers: headers(ownerToken) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: noteId, archived: true, title: "Alt-Notiz", body: "Alter Inhalt" });
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/notes/${noteId}`,
      headers: headers(ownerToken),
      payload: { title: "Versuch" },
    });
    expect(patch.statusCode).toBe(404);
    const del = await app.inject({ method: "DELETE", url: `/api/notes/${noteId}`, headers: headers(ownerToken) });
    expect(del.statusCode).toBe(404);

    // Andere Nutzer sahen die Notiz ohnehin nie.
    const other = await app.inject({ method: "GET", url: "/api/notes", headers: headers(otherToken) });
    expect(other.json().items).toEqual([]);
  });
});
