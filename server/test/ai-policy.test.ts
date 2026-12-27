import { describe, expect, it } from "vitest";
import {
  buildGwdgReasoningPayload,
  isGwdgRowBlocked,
  parseGwdgCatalog,
  selectGwdgModel,
  type GwdgModelRow,
} from "../src/modules/ai/policy.js";
import { TokenBucket } from "../src/modules/ai/tokenBucket.js";

function row(id: string, overrides: Partial<GwdgModelRow> = {}): GwdgModelRow {
  return { id, name: id, status: "ready", ...overrides };
}

describe("GWDG-Modell-Allowlist", () => {
  it("erlaubt nur bekannte, interne und verfügbare Modelle", () => {
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b"))).toBe(false);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { status: "unavailable" }))).toBe(true);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { status: "offline" }))).toBe(true);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { name: "Qwen (External)" }))).toBe(true);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { external: true, name: "Qwen" }))).toBe(true);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { external: "true" }))).toBe(true);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { external: false, name: "Qwen (External)" }))).toBe(true);
    expect(isGwdgRowBlocked(row("bridge/qwen3.6-35b-a3b"))).toBe(true);
    expect(isGwdgRowBlocked(row("saia-fs"))).toBe(true);
    expect(isGwdgRowBlocked(row("some-new-model"))).toBe(true);
    expect(isGwdgRowBlocked(row("qwen3.6-35b-a3b", { status: undefined }))).toBe(true);
  });

  it("sperrt EuroLLM und DeepSeek V4 Flash für Reflexion und Synthese", () => {
    expect(isGwdgRowBlocked(row("eurollm-22b-instruct-2512"), "reflection")).toBe(true);
    expect(isGwdgRowBlocked(row("deepseek-v4-flash-0731"), "synthesis")).toBe(true);
    expect(isGwdgRowBlocked(row("eurollm-22b-instruct-2512"), "task_ai")).toBe(false);
    expect(isGwdgRowBlocked(row("deepseek-v4-flash-0731"), "task_ai")).toBe(false);
  });

  it("wählt das erste freigegebene, verfügbare Modell und fällt nur innerhalb der Allowlist zurück", () => {
    const rows = [
      row("qwen3.6-35b-a3b", { status: "unavailable" }),
      row("qwen3.8-27b"),
      row("glm-5.3-flash"),
      row("some-new-model"),
    ];
    expect(selectGwdgModel(rows, "tool_calling", true)).toBe("qwen3.8-27b");
    expect(selectGwdgModel(rows, "task_ai", false)).toBe("qwen3.8-27b");
    expect(selectGwdgModel(rows, "synthesis", false)).toBe("glm-5.3-flash");
    expect(selectGwdgModel(rows, "reflection", false)).toBe("glm-5.3-flash");
  });

  it("überspringt Duplikate, blockierte Zeilen und nicht tool-fähige Modelle", () => {
    const rows = [
      row("qwen3.6-35b-a3b"),
      row("qwen3.6-35b-a3b"),
      row("qwen3.8-27b"),
    ];
    expect(selectGwdgModel(rows, "tool_calling", true)).toBe("qwen3.8-27b");

    const nonTool = [row("glm-5.3-flash"), row("qwen3.5-397b-a17b")];
    expect(() => selectGwdgModel(nonTool, "tool_calling", true)).toThrow(/Kein freigegebenes GWDG-Modell/);
  });

  it("fragt niemals ein nicht freigegebenes Modell an, auch wenn es ready ist", () => {
    const rows = [
      row("some-new-model"),
      row("qwen3.6-35b-a3b", { status: "unavailable" }),
      row("qwen3.8-27b", { name: "Qwen 3.8 (External)" }),
    ];
    expect(() => selectGwdgModel(rows, "tool_calling", true)).toThrow(/Kein freigegebenes GWDG-Modell/);
  });

  it("weist einen kaputten Modellkatalog fail-closed ab", () => {
    expect(() => parseGwdgCatalog(null)).toThrow(/Modellkatalog/);
    expect(() => parseGwdgCatalog({ object: "model", data: [] })).toThrow(/Modellkatalog/);
    expect(parseGwdgCatalog({ object: "list", data: [row("qwen3.6-35b-a3b")] })).toHaveLength(1);
  });
});

describe("GWDG-Reasoning-Steuerung", () => {
  it("deaktiviert Reasoning für schnelle Qwen-Routen und aktiviert es nur gezielt", () => {
    expect(buildGwdgReasoningPayload("qwen3.6-35b-a3b", "off", "task_ai")).toEqual({ enable_thinking: false });
    expect(buildGwdgReasoningPayload("qwen3.6-35b-a3b", "medium", "synthesis")).toEqual({ enable_thinking: true });
    expect(buildGwdgReasoningPayload("qwen3.8-27b", "off", "task_ai")).toEqual({ enable_thinking: false });
    expect(buildGwdgReasoningPayload("qwen3.8-27b", "medium", "synthesis")).toEqual({
      enable_thinking: true,
      reasoning_effort: "medium",
    });
    expect(buildGwdgReasoningPayload("qwen3.8-27b", "high", "synthesis")).toEqual({
      enable_thinking: true,
      reasoning_effort: "xhigh",
    });
  });

  it("behandelt GLM, DeepSeek und Modelle ohne dokumentierte Optionen", () => {
    expect(buildGwdgReasoningPayload("glm-5.3-flash", "low", "synthesis")).toEqual({
      enable_thinking: true,
      reasoning_effort: "low",
    });
    expect(buildGwdgReasoningPayload("glm-5.3-flash", "off", "synthesis")).toEqual({
      enable_thinking: true,
      reasoning_effort: "low",
    });
    expect(buildGwdgReasoningPayload("deepseek-v4-flash-0731", "high", "task_ai")).toEqual({
      enable_thinking: true,
      reasoning_effort: "high",
    });
    expect(buildGwdgReasoningPayload("qwen3-omni-30b-a3b-instruct", "low", "audio_test")).toBeUndefined();
    expect(buildGwdgReasoningPayload("eurollm-22b-instruct-2512", "low", "task_ai")).toBeUndefined();
  });
});

describe("Token-Bucket", () => {
  it("lässt genau eine Anfrage pro Intervall durch und verteilt sie gleichmäßig", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const bucket = new TokenBucket(1, 1, {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await bucket.acquire();
    expect(sleeps).toEqual([]);
    await bucket.acquire();
    expect(sleeps).toEqual([1000]);
    await bucket.acquire();
    expect(sleeps).toEqual([1000, 1000]);
    expect(now).toBe(2000);
  });

  it("unterstützt höhere Raten ohne unnötige Wartezeit", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const bucket = new TokenBucket(2, 1, {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await bucket.acquire();
    await bucket.acquire();
    await bucket.acquire();
    expect(sleeps).toEqual([500, 500]);
  });
});
