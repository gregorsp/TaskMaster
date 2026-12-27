import fs from "node:fs";
import path from "node:path";
import git from "isomorphic-git";
import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { users } from "../../db/schema.js";
import { ensureVaultDirs, writeDerivedFile } from "./vault.store.js";
import { userVaultDir } from "./vault.paths.js";

/**
 * Lokales Git-Repository pro Nutzer-Vault (isomorphic-git, kein System-Git,
 * kein Remote). Versioniert werden ausschließlich `wiki/` und `reviews/`;
 * `raw/`, `index/` und `.manifest.jsonl` sind per `.gitignore` ausgeschlossen.
 *
 * Commits werden pro Nutzer serialisiert. Schlägt ein Commit fehl, bleibt der
 * Datei-/Raw-Schritt bestehen; der nächste Commit holt die Änderungen idempotent
 * nach (Statusmatrix-basiert).
 */

export interface VaultGitAuthor {
  name: string;
  email: string;
}

const GITIGNORE = [
  "# Rohdaten, Suchindex und Manifest sind nie Teil der Git-Historie.",
  "raw/",
  "index/",
  ".manifest.jsonl",
  "*.sqlite",
  "*.sqlite-*",
  ".tmp-*",
  "",
].join("\n");

interface ScaffoldFile {
  path: string;
  content: string;
}

const SCAFFOLD_FILES: ScaffoldFile[] = [
  { path: ".gitignore", content: GITIGNORE },
  {
    path: "wiki/index.md",
    content: [
      "---",
      "kind: wiki_index",
      'title: "Wissensbibliothek"',
      "---",
      "",
      "# Wissensbibliothek",
      "",
      "Noch keine kompilierten Seiten. Der Index wird aus deinen Vault-Quellen erzeugt.",
      "",
    ].join("\n"),
  },
  {
    path: "wiki/purpose.md",
    content: [
      "---",
      "kind: wiki_purpose",
      'title: "Zweck"',
      "---",
      "",
      "# Zweck",
      "",
      "Dieser Bereich beschreibt, wofür dein Vault und deine Wissensbibliothek da sind.",
      "Die Wiki-Kompilierung ergänzt ihn aus deinen Quellen.",
      "",
    ].join("\n"),
  },
  {
    path: "wiki/log.md",
    content: [
      "---",
      "kind: wiki_log",
      'title: "Änderungsprotokoll"',
      "---",
      "",
      "# Änderungsprotokoll",
      "",
      "Noch keine Einträge.",
      "",
    ].join("\n"),
  },
  {
    path: "reviews/pending-cards.md",
    content: [
      "---",
      "kind: pending_cards",
      'title: "Offene Prüfkarten"',
      "---",
      "",
      "# Offene Prüfkarten",
      "",
      "Keine offenen Prüfkarten.",
      "",
    ].join("\n"),
  },
  { path: "wiki/people/.gitkeep", content: "" },
  { path: "wiki/events/.gitkeep", content: "" },
  { path: "wiki/themes/.gitkeep", content: "" },
  { path: "wiki/patterns/.gitkeep", content: "" },
  { path: "wiki/timeline/.gitkeep", content: "" },
];

/**
 * Inhalt einer bekannten Gerüst-Datei (oder null). Der Wiki-Compiler nutzt das,
 * um unveränderte Scaffold-Dateien als "vom System" zu erkennen und beim ersten
 * Lauf ohne Konflikt zu übernehmen.
 */
export function getVaultScaffoldContent(relPath: string): string | null {
  return SCAFFOLD_FILES.find((file) => file.path === relPath)?.content ?? null;
}

const gitLocks = new Map<string, Promise<unknown>>();

/** Serialisiert alle Git-Operationen pro Nutzer. */
export async function withVaultGitLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = gitLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  gitLocks.set(userId, tail);
  try {
    return await run;
  } finally {
    if (gitLocks.get(userId) === tail) {
      // Kette aufräumen, sobald nichts mehr anhängt.
      void tail.then(() => {
        if (gitLocks.get(userId) === tail) gitLocks.delete(userId);
      });
    }
  }
}

export function getUserGitAuthor(userId: string): VaultGitAuthor {
  const row = getDb().select({ displayName: users.displayName, username: users.username, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return {
    name: row?.displayName?.trim() || row?.username || "TaskMaster",
    email: row?.email || "taskmaster@localhost",
  };
}

function repoDir(userId: string): string {
  return userVaultDir(userId);
}

async function ensureGitRepoUnlocked(userId: string): Promise<boolean> {
  const dir = repoDir(userId);
  ensureVaultDirs(userId);
  const gitDir = path.join(dir, ".git");
  if (fs.existsSync(gitDir)) return false;
  await git.init({ fs, dir, defaultBranch: "main" });
  return true;
}

async function commitUnlocked(
  userId: string,
  message: string,
  author?: VaultGitAuthor
): Promise<{ committed: boolean; oid: string | null }> {
  const dir = repoDir(userId);
  await ensureGitRepoUnlocked(userId);
  const matrix = await git.statusMatrix({ fs, dir });
  let hasChanges = false;
  for (const [filepath, headStatus, workdirStatus, stageStatus] of matrix) {
    if (headStatus === 1 && workdirStatus === 1 && stageStatus === 1) continue;
    if (workdirStatus === 0) {
      if (headStatus !== 0) {
        await git.remove({ fs, dir, filepath });
        hasChanges = true;
      }
    } else {
      await git.add({ fs, dir, filepath });
      hasChanges = true;
    }
  }
  if (!hasChanges) return { committed: false, oid: null };

  const identity = author ?? getUserGitAuthor(userId);
  const now = new Date();
  const oid = await git.commit({
    fs,
    dir,
    message,
    author: {
      name: identity.name,
      email: identity.email,
      timestamp: Math.floor(now.getTime() / 1000),
      timezoneOffset: now.getTimezoneOffset(),
    },
  });
  return { committed: true, oid };
}

/** Legt fehlende Scaffold-Dateien an (vorhandene werden nie überschrieben). */
function ensureScaffoldFiles(userId: string): boolean {
  let created = false;
  for (const file of SCAFFOLD_FILES) {
    const dest = path.join(repoDir(userId), ...file.path.split("/"));
    if (!fs.existsSync(dest)) {
      writeDerivedFile(userId, file.path, file.content);
      created = true;
    }
  }
  return created;
}

/**
 * Initialisiert Namespace, Git-Repository und Wiki-/Review-Gerüst und committet
 * die Erstbefüllung. Idempotent; vorhandene Inhalte bleiben unangetastet.
 */
export async function ensureVaultInitialized(userId: string): Promise<{ initialized: boolean; created: boolean }> {
  return withVaultGitLock(userId, async () => {
    ensureVaultDirs(userId);
    await ensureGitRepoUnlocked(userId);
    const scaffoldCreated = ensureScaffoldFiles(userId);
    const commit = await commitUnlocked(userId, "Vault initialisiert");
    return { initialized: true, created: scaffoldCreated || commit.committed };
  });
}

export async function commitVaultChanges(
  userId: string,
  message: string,
  author?: VaultGitAuthor
): Promise<{ committed: boolean; oid: string | null }> {
  return withVaultGitLock(userId, () => commitUnlocked(userId, message, author));
}

export interface VaultGitLogEntry {
  oid: string;
  message: string;
  authorName: string;
  timestamp: string;
}

export async function getVaultGitLog(userId: string, limit = 20): Promise<VaultGitLogEntry[]> {
  const dir = repoDir(userId);
  if (!fs.existsSync(path.join(dir, ".git"))) return [];
  try {
    const commits = await git.log({ fs, dir, depth: Math.max(1, Math.min(limit, 100)) });
    return commits.map((entry) => ({
      oid: entry.oid,
      message: entry.commit.message.trim(),
      authorName: entry.commit.author.name,
      timestamp: new Date(entry.commit.author.timestamp * 1000).toISOString(),
    }));
  } catch {
    // Noch keine Commits oder beschädigtes Repo → leere Historie.
    return [];
  }
}

export async function getVaultGitSummary(userId: string): Promise<{
  initialized: boolean;
  commits: number;
  lastCommitAt: string | null;
}> {
  const dir = repoDir(userId);
  const initialized = fs.existsSync(path.join(dir, ".git"));
  if (!initialized) return { initialized: false, commits: 0, lastCommitAt: null };
  try {
    const commits = await git.log({ fs, dir });
    return {
      initialized: true,
      commits: commits.length,
      lastCommitAt:
        commits.length > 0
          ? new Date(commits[0].commit.author.timestamp * 1000).toISOString()
          : null,
    };
  } catch {
    return { initialized: true, commits: 0, lastCommitAt: null };
  }
}

/** Nur für Tests/Verifikation: alle im HEAD versionierten Dateien. */
export async function listVaultGitFiles(userId: string): Promise<string[]> {
  const dir = repoDir(userId);
  if (!fs.existsSync(path.join(dir, ".git"))) return [];
  try {
    return await git.listFiles({ fs, dir });
  } catch {
    return [];
  }
}
