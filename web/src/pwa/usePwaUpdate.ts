import { useCallback, useEffect, useRef, useState } from "react";
import { useRegisterSW } from "virtual:pwa-register/react";

/** Abstand zwischen zwei automatischen Update-Prüfungen, solange die App offen ist. */
const UPDATE_CHECK_INTERVAL_MS = 60_000;

/**
 * Fokus- und Sichtbarkeitsereignisse feuern oft direkt nacheinander (und beim
 * Zurückwechseln in den Tab gleichzeitig). Ein kurzes Throttling verhindert
 * doppelte `registration.update()`-Aufrufe.
 */
const UPDATE_CHECK_MIN_INTERVAL_MS = 5_000;

/** Fallback, falls der neue Service Worker nicht innerhalb dieser Zeit übernimmt. */
const RELOAD_FALLBACK_MS = 5_000;

/** Nachricht, auf die der Workbox-Service-Worker im Prompt-Modus hört. */
const SKIP_WAITING_MESSAGE = { type: "SKIP_WAITING" } as const;

export interface PwaUpdateController {
  /** Ein neuer Service Worker wartet auf Aktivierung. */
  needRefresh: boolean;
  /** Der Reload wurde angestoßen und die Seite wird neu geladen. */
  reloading: boolean;
  /** Dialog für jetzt schließen; der wartende Service Worker bleibt erhalten. */
  dismiss: () => void;
  /** Neuen Service Worker aktivieren lassen und die Seite neu laden. */
  reload: () => void;
}

/**
 * Kapselt Registrierung, periodische Update-Prüfung und den Reload-Ablauf für
 * den Prompt-Modus von vite-plugin-pwa (`registerType: "prompt"`).
 *
 * - `useRegisterSW` meldet über `needRefresh`, sobald ein neuer Service Worker
 *   installiert ist und wartet. Es wird nichts automatisch aktiviert.
 * - Nach der Registrierung wird `registration.update()` im Minutentakt sowie
 *   beim Zurückkehren in den Tab, bei Fokus und beim Online-Gehen aufgerufen.
 * - `reload()` stößt `updateServiceWorker(true)` an (sendet `SKIP_WAITING`),
 *   lauscht auf `controllerchange` und lädt notfalls per Fallback-Timer neu.
 */
export function usePwaUpdate(): PwaUpdateController {
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);
  const [reloading, setReloading] = useState(false);
  const reloadingRef = useRef(false);
  const cleanupReloadRef = useRef<(() => void) | null>(null);

  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW: (_swScriptUrl, swRegistration) => {
      setRegistration(swRegistration ?? null);
    },
    onRegisterError: () => {
      // Registrierung kann z. B. offline fehlschlagen; die App läuft normal weiter.
      // Fehler bewusst nicht an den Nutzer melden und nicht loggen.
    },
  });

  useEffect(() => {
    if (!registration) return;

    let disposed = false;
    let inFlight = false;
    let lastCheck = 0;

    const checkForUpdate = () => {
      if (disposed || inFlight) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;

      const now = Date.now();
      if (lastCheck !== 0 && now - lastCheck < UPDATE_CHECK_MIN_INTERVAL_MS) return;
      lastCheck = now;
      inFlight = true;

      void registration
        .update()
        .catch(() => {
          // Vorübergehende Netzwerk-/Registrierungsfehler ignorieren; der nächste
          // Check (Intervall oder Ereignis) versucht es erneut.
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const intervalId = window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") checkForUpdate();
    };
    const handleFocus = () => checkForUpdate();
    const handleOnline = () => checkForUpdate();

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", handleOnline);

    return () => {
      disposed = true;
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", handleOnline);
    };
  }, [registration]);

  // Laufende Reload-Listener/Timer beim Unmount aufräumen.
  useEffect(() => {
    return () => {
      cleanupReloadRef.current?.();
      cleanupReloadRef.current = null;
    };
  }, []);

  const dismiss = useCallback(() => {
    if (reloadingRef.current) return;
    setNeedRefresh(false);
  }, [setNeedRefresh]);

  const reload = useCallback(() => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);

    let finished = false;
    let fallbackTimer: number | undefined;
    let settleTimer: number | undefined;
    const serviceWorkerContainer =
      typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      serviceWorkerContainer?.removeEventListener("controllerchange", handleControllerChange);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      if (settleTimer !== undefined) window.clearTimeout(settleTimer);
      cleanupReloadRef.current = null;
    };

    const reloadPage = () => {
      cleanup();
      window.location.reload();
    };

    function handleControllerChange() {
      // Der neue Service Worker kontrolliert die Seite: neues Build laden.
      reloadPage();
    }

    const nudgeWaitingWorker = () => {
      const waiting = registration?.waiting;
      if (!waiting) return;
      try {
        waiting.postMessage(SKIP_WAITING_MESSAGE);
      } catch {
        // Worker nicht erreichbar oder schon aktiviert; der Reload-Fallback greift.
      }
    };

    cleanupReloadRef.current = cleanup;
    serviceWorkerContainer?.addEventListener("controllerchange", handleControllerChange);

    fallbackTimer = window.setTimeout(() => {
      // Aktivierung dauert zu lange: wartenden Worker direkt anstoßen und neu laden.
      nudgeWaitingWorker();
      reloadPage();
    }, RELOAD_FALLBACK_MS);

    // Prompt-Modus: `updateServiceWorker(true)` sendet SKIP_WAITING an den wartenden
    // Worker. Workbox lädt bei `controlling` neu; zusätzlich lauschen wir auf
    // `controllerchange` (oben). Ohne wartenden Worker oder bei Fehlern laden wir
    // nach einer kurzen Gnadenfrist klassisch neu.
    void updateServiceWorker(true)
      .then(() => {
        if (finished) return;
        if (!registration?.waiting) {
          settleTimer = window.setTimeout(reloadPage, 250);
        }
      })
      .catch(() => {
        if (finished) return;
        nudgeWaitingWorker();
        settleTimer = window.setTimeout(reloadPage, 250);
      });
  }, [registration, updateServiceWorker]);

  return { needRefresh, reloading, dismiss, reload };
}
