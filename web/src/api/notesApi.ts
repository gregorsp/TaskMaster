import client from "./client";
import type { AudioBackend } from "./audioSettingsApi";

export type NoteKind = "text" | "audio";
export type TranscriptState = "none" | "pending" | "running" | "done" | "failed";
export type AudioPrivacy = "cloud" | "local_only";
export type RecordingOwnerType = "note" | "journal_entry" | "journal_answer" | "meditation_session";

export interface NoteListItem {
  id: string;
  kind: NoteKind;
  title: string;
  body: string | null;
  /** Audio-Notiz, die als Mitschnitt markiert ist (nur für kind === "audio"). */
  isMitschnitt: boolean;
  /** Optionaler Anlass eines Mitschnitts. */
  occasion: string | null;
  /** Optionale Teilnehmende eines Mitschnitts. */
  participants: string[];
  createdAt: string;
  updatedAt: string;
  recordingCount: number;
  durationMs: number;
  transcriptState: TranscriptState;
  progressMs: number;
  /** Aus dem Vault gelesene, schreibgeschützte Notiz (z. B. nach der Migration). */
  archived: boolean;
  rawPath?: string;
}

export interface TranscriptSegment {
  id: string;
  recordingId: string;
  idx: number;
  startMs: number;
  endMs: number;
  text: string;
  /** Optionale Sprecherkennzeichnung (z. B. aus der Diarisierung). */
  speaker?: string | null;
}

export interface TranscriptionJob {
  id: string;
  recordingId: string;
  status: "pending" | "claimed" | "running" | "done" | "failed";
  progressMs: number;
  attempts: number;
  error: string | null;
  /** Revision aus dem Claim – der Server entzieht alte Revisionen nachts. */
  epoch: number;
}

export interface NoteRecording {
  id: string;
  ordinal: number;
  mimeType: string;
  byteSize: number;
  durationMs: number;
  language: string;
  status: "uploading" | "ready" | "failed";
  startedAt: string;
  createdAt: string;
  job: TranscriptionJob | null;
  segments: TranscriptSegment[];
  backend?: AudioBackend;
  privacy?: AudioPrivacy;
  transcriptRawPath?: string | null;
  backendModel?: string | null;
}

export interface NoteDetail {
  id: string;
  kind: NoteKind;
  title: string;
  body: string | null;
  /** Audio-Notiz, die als Mitschnitt markiert ist (nur für kind === "audio"). */
  isMitschnitt: boolean;
  /** Optionaler Anlass eines Mitschnitts. */
  occasion: string | null;
  /** Optionale Teilnehmende eines Mitschnitts. */
  participants: string[];
  createdAt: string;
  updatedAt: string;
  /** Aus dem Vault gelesene, schreibgeschützte Notiz (z. B. nach der Migration). */
  archived: boolean;
  rawPath?: string;
  recordings: NoteRecording[];
}

export async function listNotes(params: {
  limit?: number;
  cursor?: number;
  q?: string;
  filter?: "all" | "open";
  mitschnitt?: boolean;
}): Promise<{ items: NoteListItem[]; nextCursor: number | null }> {
  const { data } = await client.get("/notes", { params });
  return data;
}

export async function createNote(input: {
  kind: NoteKind;
  title?: string;
  body?: string;
  /** Nur für kind === "audio": Notiz direkt als Mitschnitt anlegen. */
  isMitschnitt?: boolean;
  /** Nur für kind === "audio": optionaler Anlass. */
  occasion?: string | null;
  /** Nur für kind === "audio": optionale Teilnehmende. */
  participants?: string[];
}): Promise<{ id: string; title: string; kind: NoteKind }> {
  const { data } = await client.post("/notes", input);
  return data;
}

export async function getNote(id: string): Promise<NoteDetail> {
  const { data } = await client.get(`/notes/${id}`);
  return data;
}

export async function updateNote(
  id: string,
  patch: {
    title?: string;
    body?: string | null;
    /** Nur für Audio-Notizen: Mitschnitt-Markierung setzen/entfernen. */
    isMitschnitt?: boolean;
    /** Nur für Audio-Notizen: optionaler Anlass. */
    occasion?: string | null;
    /** Nur für Audio-Notizen: optionale Teilnehmende. */
    participants?: string[];
  }
): Promise<NoteDetail> {
  const { data } = await client.patch(`/notes/${id}`, patch);
  return data;
}

export async function deleteNote(id: string): Promise<void> {
  await client.delete(`/notes/${id}`);
}

export interface CreateRecordingResponse {
  id: string;
  expectedSeq: number;
  language: string;
  backend: AudioBackend;
  privacy: AudioPrivacy;
}

export async function createRecordingForOwner(
  input: {
    ownerType: RecordingOwnerType;
    ownerId: string;
    mimeType: string;
    startedAt?: string;
  },
  options?: { skipLoadingIndicator?: boolean }
): Promise<CreateRecordingResponse> {
  const { data } = await client.post("/recordings", input, {
    skipLoadingIndicator: options?.skipLoadingIndicator,
  });
  return data;
}

export async function uploadChunk(recordingId: string, seq: number, chunk: Blob): Promise<void> {
  await client.put(`/recordings/${recordingId}/chunks`, chunk, {
    params: { seq },
    headers: { "Content-Type": "application/octet-stream" },
    skipLoadingIndicator: true,
  });
}

export async function completeRecording(
  recordingId: string,
  durationMs: number,
  byteSize?: number,
  options?: { skipLoadingIndicator?: boolean }
): Promise<void> {
  await client.post(
    `/recordings/${recordingId}/complete`,
    { durationMs, byteSize },
    { skipLoadingIndicator: options?.skipLoadingIndicator }
  );
}

export interface RawTranscriptResponse {
  rawPath: string;
  backend: AudioBackend;
  model: string | null;
  text: string;
  frontmatter: Record<string, unknown>;
}

export interface RecordingTranscriptionSettingsResponse {
  id: string;
  backend: AudioBackend;
  privacy: AudioPrivacy;
  jobReset: boolean;
}

/** Backend/Privacy einer bestehenden Aufnahme ändern; der Server plant den Job neu ein. */
export async function updateRecordingTranscriptionSettings(
  recordingId: string,
  patch: { backend?: AudioBackend; privacy?: AudioPrivacy }
): Promise<RecordingTranscriptionSettingsResponse> {
  const { data } = await client.put(`/recordings/${recordingId}/transcription-settings`, patch);
  return data;
}

/** Unveränderliche Rohrevision aus dem Vault (nur lesen). */
export async function getRawTranscript(recordingId: string): Promise<RawTranscriptResponse> {
  const { data } = await client.get(`/recordings/${recordingId}/raw-transcript`);
  return data;
}

export async function putSegments(
  recordingId: string,
  segments: Array<{ startMs: number; endMs: number; text: string; speaker?: string | null }>,
  epoch?: number
): Promise<{ segments: TranscriptSegment[] }> {
  const { data } = await client.put(`/recordings/${recordingId}/segments`, { segments, epoch });
  return data;
}

export async function getPlaybackUrl(recordingId: string): Promise<{ url: string; expiresAt: number }> {
  const { data } = await client.post(`/recordings/${recordingId}/playback-token`);
  return data;
}

export async function fetchRecordingBlob(recordingId: string): Promise<Blob> {
  const { url } = await getPlaybackUrl(recordingId);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Audio konnte nicht geladen werden (${response.status})`);
  return response.blob();
}

export interface ClaimedJob {
  job: TranscriptionJob & { claimedBy: string | null; leaseUntil: string | null };
  recording: {
    id: string;
    ownerType: string;
    ownerId: string;
    mimeType: string;
    durationMs: number;
    language: string;
    status: string;
  };
}

export async function claimJob(deviceId: string): Promise<ClaimedJob | null> {
  const res = await client.post("/transcription/jobs/claim", { deviceId }, { validateStatus: (s) => s === 201 || s === 204 });
  return res.status === 204 ? null : res.data;
}

export async function updateJob(
  jobId: string,
  patch: { status: "running" | "failed"; progressMs?: number; error?: string },
  epoch?: number
): Promise<void> {
  await client.patch(`/transcription/jobs/${jobId}`, { ...patch, epoch }, { skipLoadingIndicator: true });
}

/**
 * Der Server hat den Job übernommen (nächtlicher Lauf). Kein Fehler – der
 * eigene Fortschritt ist nur wertlos und darf nicht mehr geschrieben werden.
 */
export function isJobRevoked(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { error?: { code?: string } } } })?.response;
  return response?.status === 409 && response.data?.error?.code === "JOB_REVOKED";
}

export async function retryJob(jobId: string): Promise<void> {
  await client.post(`/transcription/jobs/${jobId}/retry`);
}

export async function listJobs(): Promise<{
  jobs: Array<{ id: string; recordingId: string; status: string; progressMs: number; error: string | null }>;
  open: number;
}> {
  const { data } = await client.get("/transcription/jobs");
  return data;
}
