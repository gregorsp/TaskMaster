/** Fehler mit HTTP-Semantik für das Vault-Modul (vom globalen Error-Handler verstanden). */
export class VaultError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "VaultError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const VAULT_KINDS = [
  "note",
  "journal_entry",
  "journal_answer",
  "meditation",
  "reflection",
  "document",
  "audio",
  "transcript",
  "wiki_index",
  "wiki_page",
  "wiki_log",
  "wiki_purpose",
  "pending_cards",
] as const;

export type VaultKind = (typeof VAULT_KINDS)[number];

/** Domänen, die aus den Alt-Tabellen in den Vault überführt werden. */
export const LEGACY_VAULT_DOMAINS = ["note", "journal_entry", "journal_answer", "meditation"] as const;
export type LegacyVaultDomain = (typeof LEGACY_VAULT_DOMAINS)[number];

export const LEGACY_DOMAIN_LABELS: Record<LegacyVaultDomain, string> = {
  note: "Notizen",
  journal_entry: "Tagebuch-Einträge",
  journal_answer: "Tagebuch-Antworten",
  meditation: "Meditationen",
};

export function isLegacyVaultDomain(value: unknown): value is LegacyVaultDomain {
  return typeof value === "string" && (LEGACY_VAULT_DOMAINS as readonly string[]).includes(value);
}

export interface VaultEntrySummary {
  id: string;
  kind: VaultKind;
  title: string;
  date: string | null;
  source: "legacy" | "vault" | "system";
  sourceId: string | null;
  rawPath: string;
  sha256: string;
  bytes: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface VaultEntryDetail extends VaultEntrySummary {
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface RawManifestEntry {
  path: string;
  sha256: string;
  bytes: number;
  kind: VaultKind;
  sourceId: string | null;
  source: "legacy" | "vault" | "system";
  createdAt: string;
  recordedAt: string;
}

export interface VaultVerifyResult {
  checked: number;
  ok: boolean;
  mismatches: Array<{ path: string; expected: string; actual: string }>;
  missing: Array<{ path: string; expected: string }>;
}
