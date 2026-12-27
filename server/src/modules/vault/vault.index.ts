import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { ensureVaultInitialized } from "./vault.git.js";
import { parseEntryFromMarkdown } from "./vault.markdown.js";
import { listDerivedMarkdown, listRawMarkdown } from "./vault.store.js";
import { userVaultDir } from "./vault.paths.js";
import { VaultError } from "./vault.types.js";

/**
 * Rebuildbarer Suchindex pro Nutzer (`<vault>/index/vault-index.sqlite`).
 *
 * - FTS5 über Titel + Body aller Markdown-Dateien unter `raw/`, `wiki/` und `reviews/`.
 * - Optional `sqlite-vec` (`vec0`) für lokale Embeddings; ohne ladbare Extension
 *   bleibt FTS5 voll funktionsfähig.
 * - Der Index ist jederzeit vollständig aus den Dateien rekonstruierbar und wird
 *   nie in die Haupt-DB, Backups oder Admin-Auswertungen geschrieben.
 * - `node:sqlite` (Node 24, experimentell) statt sql.js, weil sql.js kein FTS5
 *   und keine Extension-Ladung kennt.
 */

const INDEX_FILE = "vault-index.sqlite";

let vectorCapability: boolean | null = null;

/** Ist die native `sqlite-vec`-Erweiterung in dieser Laufzeit ladbar? */
export function isVectorSupported(): boolean {
  if (vectorCapability !== null) return vectorCapability;
  let probe: DatabaseSync | null = null;
  try {
    probe = new DatabaseSync(":memory:", { allowExtension: true });
    probe.enableLoadExtension(true);
    sqliteVec.load(probe);
    probe.prepare("select vec_version() as v").get();
    vectorCapability = true;
  } catch {
    vectorCapability = false;
  } finally {
    try {
      probe?.close();
    } catch {
      // ignore
    }
  }
  return vectorCapability;
}

function indexDir(userId: string): string {
  return path.join(userVaultDir(userId), "index");
}

function indexFilePath(userId: string): string {
  return path.join(indexDir(userId), INDEX_FILE);
}

interface OpenedIndex {
  db: DatabaseSync;
  vectorEnabled: boolean;
}

function openIndex(userId: string): OpenedIndex {
  mkdirSync(indexDir(userId), { recursive: true });
  const db = new DatabaseSync(indexFilePath(userId), { allowExtension: true });
  let vectorEnabled = false;
  if (isVectorSupported()) {
    try {
      db.enableLoadExtension(true);
      sqliteVec.load(db);
      vectorEnabled = true;
    } catch {
      vectorEnabled = false;
    }
  }
  ensureSchema(db);
  return { db, vectorEnabled };
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS docs (
      path TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      source_id TEXT,
      title TEXT NOT NULL,
      date TEXT,
      sha256 TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      path UNINDEXED,
      title,
      body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO index_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value
  );
}

function getMeta(db: DatabaseSync, key: string): string | null {
  try {
    const row = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  } catch {
    return null;
  }
}

export interface VaultIndexStatus {
  exists: boolean;
  documents: number;
  ftsEnabled: boolean;
  vectorEnabled: boolean;
  lastRebuiltAt: string | null;
}

export function getVaultIndexStatus(userId: string): VaultIndexStatus {
  const file = indexFilePath(userId);
  if (!existsSync(file)) {
    return {
      exists: false,
      documents: 0,
      ftsEnabled: true,
      vectorEnabled: isVectorSupported(),
      lastRebuiltAt: null,
    };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file);
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM docs").get() as { count?: unknown } | undefined;
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'docs_fts'")
      .get() as { name?: unknown } | undefined;
    return {
      exists: true,
      documents: Number(countRow?.count ?? 0),
      ftsEnabled: Boolean(tableRow?.name),
      vectorEnabled: getMeta(db, "vector_enabled") === "1",
      lastRebuiltAt: getMeta(db, "last_rebuilt_at"),
    };
  } catch {
    return {
      exists: true,
      documents: 0,
      ftsEnabled: false,
      vectorEnabled: false,
      lastRebuiltAt: null,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Baut den Index vollständig und deterministisch aus den Dateien neu auf.
 * Ein zuvor existierender Index (inklusive Vektoren) wird verworfen.
 */
export async function rebuildVaultIndex(userId: string): Promise<{
  documents: number;
  indexedAt: string;
  vectorEnabled: boolean;
}> {
  await ensureVaultInitialized(userId);
  const dir = indexDir(userId);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = path.join(dir, `${INDEX_FILE}${suffix}`);
    if (existsSync(file)) rmSync(file, { force: true });
  }

  const documents = [...listRawMarkdown(userId), ...listDerivedMarkdown(userId)].sort((a, b) =>
    a.summary.rawPath.localeCompare(b.summary.rawPath)
  );

  const { db, vectorEnabled } = openIndex(userId);
  try {
    const insertDoc = db.prepare(
      "INSERT INTO docs(path, kind, source_id, title, date, sha256, body) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const insertFts = db.prepare("INSERT INTO docs_fts(path, title, body) VALUES (?, ?, ?)");
    db.exec("BEGIN");
    try {
      for (const doc of documents) {
        const { summary, body, frontmatter } = doc;
        insertDoc.run(
          summary.rawPath,
          summary.kind,
          summary.sourceId,
          summary.title,
          summary.date,
          summary.sha256,
          body
        );
        const keywords = Array.isArray(frontmatter.tags) ? frontmatter.tags.filter((v) => typeof v === "string").join(" ") : "";
        insertFts.run(summary.rawPath, summary.title, keywords ? `${body}\n${keywords}` : body);
      }
      const indexedAt = new Date().toISOString();
      setMeta(db, "last_rebuilt_at", indexedAt);
      setMeta(db, "fts_enabled", "1");
      setMeta(db, "vector_enabled", vectorEnabled ? "1" : "0");
      db.exec("COMMIT");
      return { documents: documents.length, indexedAt, vectorEnabled };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

export interface VaultSearchResult {
  path: string;
  kind: string;
  title: string;
  date: string | null;
  snippet: string;
  score: number;
}

/**
 * FTS5-Suche im eigenen Index. Die Anfrage wird in gequotete Prefix-Terme
 * zerlegt (AND-Verknüpfung); FTS-Operatoren aus Nutzereingaben bleiben wirkungslos.
 */
export async function searchVaultIndex(userId: string, query: string, limit = 20): Promise<VaultSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const tokens = trimmed
    .split(/\s+/)
    .map((token) => token.replace(/["'*^(){}\[\]:+\-\\]/g, "").trim())
    .filter((token) => token.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return [];
  const match = tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" AND ");
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 50));

  if (!existsSync(indexFilePath(userId))) {
    // Nie initialisierte Vaults werden durch eine Suche nicht angelegt; sie
    // liefern schlicht keine Treffer. Erst eigene Inhalte initialisieren den Vault.
    const vaultDir = userVaultDir(userId);
    if (!existsSync(path.join(vaultDir, "raw")) && !existsSync(path.join(vaultDir, "wiki"))) {
      return [];
    }
    await rebuildVaultIndex(userId);
  }
  const { db } = openIndex(userId);
  try {
    const rows = db
      .prepare(
        `SELECT docs_fts.path AS path, d.kind AS kind, d.title AS title, d.date AS date,
                snippet(docs_fts, 2, '[', ']', '…', 12) AS snippet,
                bm25(docs_fts) AS score
         FROM docs_fts
         JOIN docs d ON d.path = docs_fts.path
         WHERE docs_fts MATCH ?
         ORDER BY score
         LIMIT ?`
      )
      .all(match, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      path: String(row.path),
      kind: String(row.kind),
      title: String(row.title),
      date: typeof row.date === "string" ? row.date : null,
      snippet: String(row.snippet ?? ""),
      score: Number(row.score ?? 0),
    }));
  } finally {
    db.close();
  }
}

export interface VaultEmbeddingInput {
  path: string;
  chunkIndex?: number;
  text: string;
  embedding: number[];
}

export interface VaultVectorSearchResult {
  path: string;
  title: string | null;
  chunkIndex: number;
  text: string;
  distance: number;
}

function ensureVectorTables(db: DatabaseSync, dimensions: number): void {
  const existing = getMeta(db, "vec_dim");
  if (existing === null) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chunk_meta (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chunk_meta_path ON chunk_meta(path);
    `);
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vec USING vec0(embedding float[${dimensions}] distance_metric=cosine)`
    );
    setMeta(db, "vec_dim", String(dimensions));
    return;
  }
  if (Number(existing) !== dimensions) {
    throw new VaultError(
      400,
      "VAULT_EMBEDDING_DIM_MISMATCH",
      `Embedding-Dimension ${dimensions} passt nicht zum vorhandenen Index (${existing}). Bitte den Index neu aufbauen.`
    );
  }
}

/**
 * Speichert lokale Embeddings (keine Generierung hier – Phase 6 liefert die
 * Vektoren). Ohne ladbare `sqlite-vec`-Erweiterung ist das ein No-op.
 */
export function storeVaultEmbeddings(
  userId: string,
  items: VaultEmbeddingInput[]
): { stored: number; vectorEnabled: boolean; dimensions: number | null } {
  if (items.length === 0) {
    return { stored: 0, vectorEnabled: isVectorSupported(), dimensions: null };
  }
  const dimensions = items[0].embedding.length;
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 4096) {
    throw new VaultError(400, "VAULT_EMBEDDING_INVALID", "Ungültige Embedding-Dimension.");
  }
  for (const item of items) {
    if (item.embedding.length !== dimensions || item.embedding.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
      throw new VaultError(400, "VAULT_EMBEDDING_INVALID", "Embeddings müssen die gleiche Dimension und endliche Zahlen haben.");
    }
  }
  if (!existsSync(indexFilePath(userId))) {
    // Indexstruktur anlegen, ohne Dokumente zu scannen; Dokumente kommen beim Rebuild.
    mkdirSync(indexDir(userId), { recursive: true });
    const created = openIndex(userId);
    created.db.close();
  }
  const { db, vectorEnabled } = openIndex(userId);
  try {
    if (!vectorEnabled) return { stored: 0, vectorEnabled: false, dimensions };
    ensureVectorTables(db, dimensions);
    const insertChunk = db.prepare("INSERT INTO chunk_meta(path, chunk_index, text) VALUES (?, ?, ?)");
    const insertVec = db.prepare("INSERT INTO chunk_vec(rowid, embedding) VALUES (?, ?)");
    db.exec("BEGIN");
    try {
      for (const item of items) {
        const result = insertChunk.run(item.path, item.chunkIndex ?? 0, item.text);
        // vec0 erwartet für den rowid-Primärschlüssel einen Integer (BigInt).
        insertVec.run(BigInt(result.lastInsertRowid as number | bigint), new Float32Array(item.embedding));
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    }
    return { stored: items.length, vectorEnabled: true, dimensions };
  } finally {
    db.close();
  }
}

/** Kosinus-KNN über gespeicherte lokale Embeddings (leer, wenn keine vorliegen). */
export function searchVaultVectors(
  userId: string,
  embedding: number[],
  limit = 10
): VaultVectorSearchResult[] {
  if (!existsSync(indexFilePath(userId)) || !isVectorSupported()) return [];
  const k = Math.max(1, Math.min(Math.trunc(limit), 50));
  const { db, vectorEnabled } = openIndex(userId);
  try {
    if (!vectorEnabled) return [];
    const meta = getMeta(db, "vec_dim");
    if (!meta || Number(meta) !== embedding.length) return [];
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chunk_vec'")
      .get() as { name?: unknown } | undefined;
    if (!table?.name) return [];
    const hits = db
      .prepare(`SELECT rowid AS id, distance FROM chunk_vec WHERE embedding MATCH ? AND k = ${k} ORDER BY distance`)
      .all(new Float32Array(embedding)) as Array<Record<string, unknown>>;
    const results: VaultVectorSearchResult[] = [];
    for (const hit of hits) {
      const chunk = db
        .prepare(
          `SELECT c.path AS path, c.chunk_index AS chunkIndex, c.text AS text, d.title AS title
           FROM chunk_meta c LEFT JOIN docs d ON d.path = c.path WHERE c.id = ?`
        )
        .get(Number(hit.id)) as Record<string, unknown> | undefined;
      if (!chunk) continue;
      results.push({
        path: String(chunk.path),
        title: typeof chunk.title === "string" ? chunk.title : null,
        chunkIndex: Number(chunk.chunkIndex ?? 0),
        text: String(chunk.text ?? ""),
        distance: Number(hit.distance ?? 0),
      });
    }
    return results;
  } finally {
    db.close();
  }
}

/** Nur für den Index-Rebuild relevant: parst eine Datei wie der Index sie sieht. */
export function indexableMarkdown(rawPath: string, content: string): ReturnType<typeof parseEntryFromMarkdown> {
  return parseEntryFromMarkdown(rawPath, content);
}
