import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAuth } from "./AuthContext";
import { getUserActivities, type ActivityArea, type UserActivity } from "../api/activityApi";

// Bequemer Zugriff für Feature-Seiten, die nur aus dem Context importieren.
export type { ActivityArea, UserActivity } from "../api/activityApi";

/**
 * User-weiter Aktivitätsstatus (Cross-Device-Busy).
 *
 * Die App zeigt keinen globalen Vollbild-Ladeoverlay mehr. Stattdessen fragen
 * einzelne Bereiche (`BusyArea`) über `useActivity().isAreaBusy(area)` ab, ob
 * ihr Bereich gerade verarbeitet wird – auf allen Geräten desselben Kontos.
 *
 * - Pollt `GET /api/activity` alle ~2,5 s, solange der Nutzer angemeldet ist.
 * - Lädt zusätzlich sofort bei Fensterfokus, Sichtbarkeit und `online`.
 * - Überlappende Abfragen werden verhindert; ein manuelles `refresh()` während
 *   einer laufenden Abfrage wird als Folgeabruf nachgeholt.
 * - Fehlgeschlagene Abfragen leeren die Daten nicht (kein Flackern); der Fehler
 *   wird still in `error` gehalten, es gibt keine Snackbar/Fehler-UI.
 * - `activityVersion` erhöht sich, sobald sich die belegten Bereiche ändern;
 *   `lastCompletedAt` ist der Zeitpunkt, an dem zuletzt ein Bereich fertig
 *   wurde. Feature-Seiten können darauf reagieren (z. B. Daten neu laden,
 *   sobald ihr Bereich nicht mehr belegt ist).
 */

export const ACTIVITY_AREAS: readonly ActivityArea[] = [
  "wiki",
  "entities",
  "suggestions",
  "reflection",
  "transcription",
] as const;

export const ACTIVITY_POLL_INTERVAL_MS = 2500;

export interface ActivityContextValue {
  /** Aktuell laufende Aktivitäten (In-Memory + abgeleitet, ohne Bereichs-Dubletten). */
  activities: UserActivity[];
  /** Menge der belegten Bereiche – praktisch für `disabled={busyAreas.has("wiki")}`. */
  busyAreas: Set<ActivityArea>;
  /** `true`, solange der Bereich verarbeitet wird und seine UI inert sein soll. */
  isAreaBusy: (area: ActivityArea) => boolean;
  /** Sofort neu abfragen (z. B. direkt nach dem Ende einer eigenen Aktion). */
  refresh: () => Promise<void>;
  /** `true` nur bis zur ersten abgeschlossenen Abfrage (Initialzustand). */
  loading: boolean;
  /** Letzter Abfragefehler; die zuletzt bekannten Aktivitäten bleiben erhalten. */
  error: string | null;
  /** Zählt hoch, sobald sich die belegten Bereiche ändern (Start oder Ende). */
  activityVersion: number;
  /** ISO-Zeitpunkt, an dem zuletzt ein Bereich von belegt auf frei wechselte. */
  lastCompletedAt: string | null;
}

const ActivityContext = createContext<ActivityContextValue | null>(null);

const POLL_INTERVAL_MS = ACTIVITY_POLL_INTERVAL_MS;

function activitiesEqual(a: UserActivity[], b: UserActivity[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.key !== right.key ||
      left.area !== right.area ||
      left.label !== right.label ||
      left.startedAt !== right.startedAt
    ) {
      return false;
    }
  }
  return true;
}

function signatureOf(activities: UserActivity[]): string {
  return [...new Set(activities.map((activity) => activity.area))].sort().join("|");
}

export function ActivityProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useAuth();
  const [activities, setActivities] = useState<UserActivity[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activityVersion, setActivityVersion] = useState(0);
  const [lastCompletedAt, setLastCompletedAt] = useState<string | null>(null);

  // Refs statt State, damit die Poll-Schleife stabil bleibt und Antworten
  // veralteter Abfragen (Logout/Login, StrictMode-Remount) ignoriert werden.
  const isAuthenticatedRef = useRef(isAuthenticated);
  isAuthenticatedRef.current = isAuthenticated;
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const generationRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const previousSignatureRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyActivities = useCallback((next: UserActivity[]) => {
    const normalized = next.map((activity) => ({ ...activity }));
    setActivities((previous) => (activitiesEqual(previous, normalized) ? previous : normalized));

    const signature = signatureOf(normalized);
    const previousSignature = previousSignatureRef.current;
    if (signature !== previousSignature) {
      const nextAreas = new Set(signature ? signature.split("|") : []);
      const finished = previousSignature
        .split("|")
        .some((area) => area !== "" && !nextAreas.has(area));
      previousSignatureRef.current = signature;
      setActivityVersion((version) => version + 1);
      if (finished) setLastCompletedAt(new Date().toISOString());
    }
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!isAuthenticatedRef.current) return;
    if (inFlightRef.current) {
      // Nach dem laufenden Abruf noch einmal fragen, damit z. B. ein direkt
      // nach einer eigenen Operation aufgerufenes refresh() nicht ins Leere
      // läuft, weil gerade ein älterer Poll unterwegs ist.
      pendingRefreshRef.current = true;
      return;
    }
    inFlightRef.current = true;
    const generation = generationRef.current;
    const initial = !hasLoadedRef.current;
    if (initial) setLoading(true);

    try {
      const next = await getUserActivities();
      if (!mountedRef.current || generation !== generationRef.current || !isAuthenticatedRef.current) return;
      hasLoadedRef.current = true;
      applyActivities(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || generation !== generationRef.current) return;
      // Fehler still halten: Die zuletzt bekannten Aktivitäten bleiben stehen.
      setError(err instanceof Error ? err.message : "Aktivitätsstatus konnte nicht geladen werden");
    } finally {
      if (mountedRef.current && generation === generationRef.current) {
        inFlightRef.current = false;
        hasLoadedRef.current = true;
        setLoading(false);
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false;
          void refresh();
        }
      }
    }
  }, [applyActivities]);

  useEffect(() => {
    if (!isAuthenticated) {
      generationRef.current += 1;
      inFlightRef.current = false;
      pendingRefreshRef.current = false;
      hasLoadedRef.current = false;
      previousSignatureRef.current = "";
      setActivities([]);
      setError(null);
      setLoading(false);
      setActivityVersion(0);
      setLastCompletedAt(null);
      return;
    }

    void refresh();

    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_INTERVAL_MS);

    const refreshOnFocus = () => {
      void refresh();
    };
    const refreshOnVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const refreshOnOnline = () => {
      void refresh();
    };

    window.addEventListener("focus", refreshOnFocus);
    window.addEventListener("online", refreshOnOnline);
    document.addEventListener("visibilitychange", refreshOnVisibility);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
      window.removeEventListener("online", refreshOnOnline);
      document.removeEventListener("visibilitychange", refreshOnVisibility);
      // Laufende Antworten dieses Effekts dürfen nach einem Wechsel nicht
      // mehr in den Zustand geschrieben werden.
      generationRef.current += 1;
      inFlightRef.current = false;
      pendingRefreshRef.current = false;
    };
  }, [isAuthenticated, refresh]);

  const busyAreas = useMemo(
    () => new Set<ActivityArea>(activities.map((activity) => activity.area)),
    [activities]
  );
  const isAreaBusy = useCallback((area: ActivityArea) => busyAreas.has(area), [busyAreas]);

  const value = useMemo<ActivityContextValue>(
    () => ({
      activities,
      busyAreas,
      isAreaBusy,
      refresh,
      loading,
      error,
      activityVersion,
      lastCompletedAt,
    }),
    [activities, busyAreas, isAreaBusy, refresh, loading, error, activityVersion, lastCompletedAt]
  );

  return <ActivityContext.Provider value={value}>{children}</ActivityContext.Provider>;
}

export function useActivity(): ActivityContextValue {
  const ctx = useContext(ActivityContext);
  if (!ctx) throw new Error("useActivity must be used within ActivityProvider");
  return ctx;
}
