import { describe, expect, it } from "vitest";
import {
  assertInitialAdminPassword,
  assertRuntimeSecrets,
  derivePlaybackTokenSecret,
  isStrongSecret,
} from "../src/lib/startupGuards.js";

const STRONG_SECRET = "9f4c1d7a2b8e6f30a1c5d9e7b3f2026c4a8e0d1f7b6c3a9e5d2f8b1c0a7e4d63";

describe("Startup-Guards für Secrets", () => {
  it("erkennt starke und schwache Secrets", () => {
    expect(isStrongSecret(STRONG_SECRET)).toBe(true);
    expect(isStrongSecret("change-me-in-production-123456")).toBe(false);
    expect(isStrongSecret("zu-kurz")).toBe(false);
    expect(isStrongSecret("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect(isStrongSecret("example-secret-that-is-long-enough-1234567890")).toBe(false);
  });

  it("verweigert in Produktion Default-, kurze und Platzhalter-JWT-Secrets", () => {
    for (const jwtSecret of [
      "change-me-in-production-123456",
      "change-me-in-production",
      "short",
      "example-secret-that-is-long-enough-1234567890",
    ]) {
      expect(() => assertRuntimeSecrets({ nodeEnv: "production", jwtSecret })).toThrow(/JWT_SECRET/);
    }
    expect(() => assertRuntimeSecrets({ nodeEnv: "production", jwtSecret: STRONG_SECRET })).not.toThrow();
  });

  it("erlaubt den Entwicklungs-Default nur außerhalb von Produktion", () => {
    expect(() =>
      assertRuntimeSecrets({ nodeEnv: "development", jwtSecret: "change-me-in-production-123456" }),
    ).not.toThrow();
    expect(() => assertRuntimeSecrets({ nodeEnv: "test", jwtSecret: "change-me-in-production-123456" })).not.toThrow();
  });

  it("prüft ein explizit gesetztes Playback-Secret in jeder Umgebung", () => {
    expect(() =>
      assertRuntimeSecrets({
        nodeEnv: "development",
        jwtSecret: "change-me-in-production-123456",
        playbackTokenSecret: "change-me-playback-secret",
      }),
    ).toThrow(/PLAYBACK_TOKEN_SECRET/);
    expect(() =>
      assertRuntimeSecrets({
        nodeEnv: "production",
        jwtSecret: STRONG_SECRET,
        playbackTokenSecret: STRONG_SECRET,
      }),
    ).not.toThrow();
  });

  it("leitet den Playback-Schlüssel domänengetrennt vom JWT-Secret ab", () => {
    const derived = derivePlaybackTokenSecret(STRONG_SECRET);
    expect(derived).not.toBe(STRONG_SECRET);
    expect(derived).toHaveLength(64);
    expect(derivePlaybackTokenSecret(STRONG_SECRET)).toBe(derived);
    expect(derivePlaybackTokenSecret(STRONG_SECRET + "x")).not.toBe(derived);
  });

  it("verlangt beim ersten Admin-Seed in Produktion ein starkes Passwort", () => {
    expect(() => assertInitialAdminPassword("production", "admin123")).toThrow(/ADMIN_PASSWORD/);
    expect(() => assertInitialAdminPassword("development", "admin123")).not.toThrow();
    expect(() => assertInitialAdminPassword("production", "kurz")).toThrow(/ADMIN_PASSWORD/);
    expect(() => assertInitialAdminPassword("production", "change-me-admin-pass")).toThrow(/ADMIN_PASSWORD/);
    expect(() => assertInitialAdminPassword("production", "SicheresInitialPasswort2026!")).not.toThrow();
  });
});
