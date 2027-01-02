import client from "./client";

/**
 * User-weiter, geräteübergreifender Aktivitätsstatus.
 *
 * Der Server führt pro Nutzer eine In-Memory-Registry laufender Operationen
 * und leitet zusätzlich Hintergrundarbeit aus `knowledge_jobs`,
 * `transcription_jobs` und der Entitäts-Registry ab. Alle Geräte desselben
 * Kontos sehen damit denselben Status. Die Antwort ist bewusst klein, weil sie
 * vom `ActivityProvider` etwa alle 2,5 s abgefragt wird.
 */

export type ActivityArea = "wiki" | "entities" | "suggestions" | "reflection" | "transcription";

export interface UserActivity {
  /** Eindeutige Kennung der Operation bzw. `derived:…` für abgeleitete Aktivitäten. */
  key: string;
  area: ActivityArea;
  /** Deutsche, für Menschen lesbare Beschreibung des laufenden Vorgangs. */
  label: string;
  /** ISO-Zeitpunkt, seit dem der Vorgang läuft. */
  startedAt: string;
}

export interface UserActivitiesResponse {
  activities: UserActivity[];
}

/**
 * Holt den Aktivitätsstatus des angemeldeten Nutzers (`GET /api/activity`).
 * Es werden ausschließlich eigene Aktivitäten geliefert; die Nutzer-ID kommt
 * serverseitig aus dem Session-Token. `skipLoadingIndicator` ist ein
 * wirkungsloser Marker (der globale Ladeoverlay ist entfernt) und hält den
 * Poll aus etwaigen künftigen Lade-Hooks heraus.
 */
export async function getUserActivities(): Promise<UserActivity[]> {
  const { data } = await client.get<UserActivitiesResponse>("/activity", { skipLoadingIndicator: true });
  return Array.isArray(data?.activities) ? data.activities : [];
}
