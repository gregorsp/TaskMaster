/**
 * In-Memory-Schutz gegen Passwort-Brute-Force am Login.
 *
 * TaskMaster läuft als einzelner Container-Prozess; deshalb reicht ein
 * prozesslokaler Sliding-Window-Zähler. Gezählt werden nur Fehlversuche.
 * Der Schlüssel pro E-Mail wird bei erfolgreichem Login geleert, der IP-Zähler
 * bleibt stehen, damit man sich nicht durch einen Login mit einem eigenen
 * Konto aus einer laufenden IP-Sperre befreien kann.
 */
export const LOGIN_THROTTLE_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES_PER_EMAIL = 5;
export const LOGIN_MAX_FAILURES_PER_IP = 30;

const failures = new Map<string, number[]>();

function prune(times: number[], now: number): number[] {
  const cutoff = now - LOGIN_THROTTLE_WINDOW_MS;
  return times.filter((time) => time > cutoff);
}

function readBucket(key: string, limit: number, now: number): { blocked: boolean; retryAfterMs: number } {
  const times = prune(failures.get(key) ?? [], now);
  if (times.length === 0) {
    failures.delete(key);
    return { blocked: false, retryAfterMs: 0 };
  }
  failures.set(key, times);
  if (times.length < limit) return { blocked: false, retryAfterMs: 0 };
  return { blocked: true, retryAfterMs: Math.max(0, times[0] + LOGIN_THROTTLE_WINDOW_MS - now) };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function ipKey(ip: string): string {
  return `ip:${ip || "unknown"}`;
}

export function checkLoginAllowed(email: string, ip: string, now = Date.now()): {
  allowed: boolean;
  retryAfterSec: number;
} {
  const emailBucket = readBucket(`email:${normalizeEmail(email)}`, LOGIN_MAX_FAILURES_PER_EMAIL, now);
  const ipBucket = readBucket(ipKey(ip), LOGIN_MAX_FAILURES_PER_IP, now);
  const retryAfterMs = Math.max(
    emailBucket.blocked ? emailBucket.retryAfterMs : 0,
    ipBucket.blocked ? ipBucket.retryAfterMs : 0,
  );
  if (retryAfterMs <= 0) return { allowed: true, retryAfterSec: 0 };
  return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
}

export function recordLoginFailure(email: string, ip: string, now = Date.now()): void {
  for (const key of [`email:${normalizeEmail(email)}`, ipKey(ip)]) {
    const times = prune(failures.get(key) ?? [], now);
    times.push(now);
    failures.set(key, times);
  }
}

export function recordLoginSuccess(email: string): void {
  failures.delete(`email:${normalizeEmail(email)}`);
}

/** Nur für Tests: setzt alle Zähler zurück. */
export function resetLoginThrottle(): void {
  failures.clear();
}
