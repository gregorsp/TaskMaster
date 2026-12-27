import { createHmac } from "node:crypto";

/**
 * Startschutz für sicherheitskritische Secrets.
 *
 * In Produktion darf der Server nicht mit den bekannten Entwicklungs-Platzhaltern
 * oder mit kurzen Secrets starten. Die Prüfung ist absichtlich als reine Funktion
 * exportiert, damit sie ohne Modul-Reload getestet werden kann.
 */
const PLACEHOLDER_RE = /(change[-_ ]?me|changeme|placeholder|insecure|example|development|replace[-_ ]?me)/i;
const MIN_SECRET_LENGTH = 32;
const MIN_ADMIN_PASSWORD_LENGTH = 12;

export function isStrongSecret(secret: string | undefined): boolean {
  return (
    typeof secret === "string" &&
    secret.length >= MIN_SECRET_LENGTH &&
    new Set(secret).size >= 8 &&
    !PLACEHOLDER_RE.test(secret)
  );
}

/** Eigener, domänengetrennter Schlüssel für Abspiel-URLs (nicht der JWT-Signaturschlüssel). */
export function derivePlaybackTokenSecret(jwtSecret: string): string {
  return createHmac("sha256", jwtSecret).update("taskmaster:playback-token:v1").digest("hex");
}

export function assertRuntimeSecrets(input: {
  nodeEnv: string;
  jwtSecret: string;
  playbackTokenSecret?: string;
}): void {
  if (input.playbackTokenSecret !== undefined && !isStrongSecret(input.playbackTokenSecret)) {
    throw new Error(
      "PLAYBACK_TOKEN_SECRET muss mindestens 32 Zeichen lang und ein zufälliger, kein Platzhalter-Wert sein.",
    );
  }

  if (input.nodeEnv === "production" && !isStrongSecret(input.jwtSecret)) {
    throw new Error(
      "JWT_SECRET muss in Produktion gesetzt sein, mindestens 32 Zeichen lang und ein zufälliger Wert sein " +
        "(kein Platzhalter wie 'change-me-in-production'). Erzeugen mit: openssl rand -hex 32",
    );
  }
}

/**
 * Wird nur beim allerersten Anlegen des Admin-Kontos aufgerufen. In Produktion
 * darf dafür nicht das bekannte Default-Passwort verwendet werden.
 */
export function assertInitialAdminPassword(nodeEnv: string, password: string): void {
  if (
    nodeEnv === "production" &&
    (password.length < MIN_ADMIN_PASSWORD_LENGTH || password === "admin123" || PLACEHOLDER_RE.test(password))
  ) {
    throw new Error(
      "ADMIN_PASSWORD muss beim ersten Start in Produktion gesetzt sein und mindestens 12 Zeichen lang sein " +
        "(kein 'admin123' oder Platzhalter).",
    );
  }
}
