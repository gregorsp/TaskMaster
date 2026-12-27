import client from "./client";

export type VaultMigrationMode = "manual" | "auto";
export type VaultMigrationDomainKey = "note" | "journal_entry" | "journal_answer" | "meditation";

export interface VaultMigrationDomainStats {
  domain: VaultMigrationDomainKey;
  label: string;
  total: number;
  inVault: number;
  remaining: number;
  errors: number;
  cleaned: number;
  deferred: number;
}

export interface VaultMigrationRunInfo {
  id: string;
  status: "running" | "done" | "aborted" | "failed";
  total: number;
  processed: number;
  migrated: number;
  skipped: number;
  failed: number;
  audioMigrated?: number;
  audioFailed?: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface VaultMigrationStatus {
  mode: VaultMigrationMode;
  running: boolean;
  run: VaultMigrationRunInfo | null;
  domains: VaultMigrationDomainStats[];
  totals: {
    total: number;
    inVault: number;
    remaining: number;
    errors: number;
    cleaned: number;
    deferred: number;
  };
  recordings: { total: number; migrated: number; remaining: number; deferred: boolean };
  vault: { entries: number; bytes: number };
  index: {
    exists: boolean;
    documents: number;
    ftsEnabled: boolean;
    vectorEnabled: boolean;
    lastRebuiltAt: string | null;
  };
}

export interface VaultStatus {
  initialized: boolean;
  entries: number;
  rawBytes: number;
  index: {
    exists: boolean;
    documents: number;
    ftsEnabled: boolean;
    vectorEnabled: boolean;
    lastRebuiltAt: string | null;
  };
  git: { initialized: boolean; commits: number; lastCommitAt: string | null };
}

export interface VaultVerifyResult {
  checked: number;
  ok: boolean;
  mismatches: { path: string }[];
  missing: { path: string }[];
}

export interface VaultCleanupResult {
  deleted: {
    notes: number;
    journalEntries: number;
    journalAnswers: number;
    meditationSessions: number;
    meditationComments: number;
  };
  skippedWithRecordings: number;
  skippedUnverified?: number;
  cleaned: number;
}

export interface VaultIndexRebuildResult {
  documents: number;
  indexedAt: string;
  vectorEnabled: boolean;
}

export async function getVaultMigrationStatus(): Promise<VaultMigrationStatus> {
  const { data } = await client.get<VaultMigrationStatus>("/vault/migration/status");
  return data;
}

export async function updateVaultMigrationMode(
  mode: VaultMigrationMode
): Promise<{ mode: VaultMigrationMode }> {
  const { data } = await client.put<{ mode: VaultMigrationMode }>("/vault/migration/settings", { mode });
  return data;
}

export async function startVaultMigration(): Promise<{ run: VaultMigrationRunInfo }> {
  const { data } = await client.post<{ run: VaultMigrationRunInfo }>("/vault/migration/run", {});
  return data;
}

export async function abortVaultMigration(): Promise<{ aborted: boolean }> {
  const { data } = await client.post<{ aborted: boolean }>("/vault/migration/abort", {});
  return data;
}

export async function cleanupVaultLegacy(): Promise<VaultCleanupResult> {
  const { data } = await client.post<VaultCleanupResult>("/vault/migration/cleanup", {});
  return data;
}

export async function getVaultStatus(): Promise<VaultStatus> {
  const { data } = await client.get<VaultStatus>("/vault/status");
  return data;
}

export async function verifyVault(): Promise<VaultVerifyResult> {
  const { data } = await client.post<VaultVerifyResult>("/vault/verify", {});
  return data;
}

export async function rebuildVaultIndex(): Promise<VaultIndexRebuildResult> {
  const { data } = await client.post<VaultIndexRebuildResult>("/vault/index/rebuild", {});
  return data;
}
