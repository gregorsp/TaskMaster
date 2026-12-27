import { describe, it, expect, afterEach, vi } from "vitest";
import { callGeminiChat, callGwdgChat } from "../src/modules/ai/gateway.js";
import { AiFailure, type AiChatRequest } from "../src/modules/ai/types.js";

const request: AiChatRequest = {
  purpose: "task_ai",
  messages: [{ role: "user", content: "Synthetischer Test" }],
};

async function acquireNoop(): Promise<void> {
  /* kein Warten in reinen Gateway-Tests */
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function expectFailure(fn: () => Promise<unknown>): Promise<AiFailure> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AiFailure);
    return error as AiFailure;
  }
  throw new Error("Expected AiFailure");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Gateway – OpenAI-kompatible Provider", () => {
  it("übergibt Tool-Definitionen an GWDG und parst Tool-Calls", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "echo_test", arguments: '{"value":"smoke"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 0 } },
          model: "qwen3.6-35b-a3b",
        });
      })
    );

    const tools = [
      {
        type: "function" as const,
        function: {
          name: "echo_test",
          description: "Echo",
          parameters: { type: "object", properties: { value: { type: "string" } } },
        },
      },
    ];
    const result = await callGwdgChat({
      apiKey: "key",
      model: "qwen3.6-35b-a3b",
      request: { ...request, tools, toolChoice: "auto", reasoning: "off" },
      acquire: acquireNoop,
    });
    expect(capturedBody?.tools).toEqual(tools);
    expect(capturedBody?.tool_choice).toBe("auto");
    expect(capturedBody?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(result.toolCalls).toEqual([
      { id: "call_1", type: "function", function: { name: "echo_test", arguments: '{"value":"smoke"}' } },
    ]);
    expect(result.usage.reasoningTokens).toBe(0);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("übersetzt Tools und Tool-Calls für Gemini", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ text: "Ich rufe das Tool auf." }, { functionCall: { name: "echo_test", args: { value: "gemini" } } }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 7, totalTokenCount: 27, thoughtsTokenCount: 2 },
          modelVersion: "gemini-2.5-flash",
        });
      })
    );
    const tools = [
      {
        type: "function" as const,
        function: {
          name: "echo_test",
          description: "Echo",
          parameters: { type: "object", properties: { value: { type: "string" } } },
        },
      },
    ];
    const result = await callGeminiChat({
      apiKey: "gem-key",
      model: "gemini-2.5-flash",
      request: {
        purpose: "tool_calling",
        messages: [
          { role: "system", content: "Systemtext" },
          { role: "user", content: "Rufe echo_test auf." },
        ],
        tools,
        toolChoice: "auto",
      },
      acquire: acquireNoop,
    });
    expect(capturedBody?.tools).toEqual([{ functionDeclarations: [tools[0].function] }]);
    expect(capturedBody?.systemInstruction).toEqual({ parts: [{ text: "Systemtext" }] });
    expect(result.content).toBe("Ich rufe das Tool auf.");
    expect(result.toolCalls[0].function.name).toBe("echo_test");
    expect(result.toolCalls[0].function.arguments).toBe('{"value":"gemini"}');
    expect(result.usage.promptTokens).toBe(20);
    expect(result.usage.reasoningTokens).toBe(2);
    expect(result.provider).toBe("gemini");
  });
});

describe("Gateway – Fehler- und 429-Parsing", () => {
  it("parst OpenAI-, detail- und Gateway-Fehlerformate", async () => {
    const bodies = [
      { error: { message: "OpenAI sagt nein", type: "BadRequestError" } },
      { detail: "Engine sagt nein" },
      { message: "Gateway sagt nein", request_id: "req-123" },
    ];
    let index = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(bodies[index++], 400))
    );

    const first = await expectFailure(() =>
      callGwdgChat({ apiKey: "k", model: "qwen3.6-35b-a3b", request, acquire: acquireNoop })
    );
    expect(first.code).toBe("AI_BAD_REQUEST");
    expect(first.httpStatus).toBe(502);
    expect(first.retryable).toBe(false);
    expect(first.message).toContain("OpenAI sagt nein");

    const second = await expectFailure(() =>
      callGwdgChat({ apiKey: "k", model: "qwen3.6-35b-a3b", request, acquire: acquireNoop })
    );
    expect(second.message).toContain("Engine sagt nein");

    const third = await expectFailure(() =>
      callGwdgChat({ apiKey: "k", model: "qwen3.6-35b-a3b", request, acquire: acquireNoop })
    );
    expect(third.message).toContain("Gateway sagt nein");
    expect(third.requestId).toBe("req-123");
  });

  it("liest Retry-After, Scope und x-should-retry aus einer 429-Antwort", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { error: { message: "Rate limit" } },
          429,
          { "retry-after": "7", "x-ratelimit-scope": "user", "x-should-retry": "true" }
        )
      )
    );
    const failure = await expectFailure(() =>
      callGwdgChat({ apiKey: "k", model: "qwen3.6-35b-a3b", request, acquire: acquireNoop })
    );
    expect(failure.code).toBe("AI_RATE_LIMITED");
    expect(failure.httpStatus).toBe(429);
    expect(failure.retryable).toBe(true);
    expect(failure.retryAfterSec).toBe(7);
    expect(failure.scope).toBe("user");
  });

  it("behandelt abgelehnte Schlüssel als nicht wiederholbar und Fehlertexte ohne Stacktrace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: { message: "Incorrect API key provided: sk-..." } }, 401))
    );
    const failure = await expectFailure(() =>
      callGwdgChat({ apiKey: "invalid-key", model: "qwen3.6-35b-a3b", request, acquire: acquireNoop })
    );
    expect(failure.code).toBe("AI_AUTH_FAILED");
    expect(failure.httpStatus).toBe(400);
    expect(failure.retryable).toBe(false);
    expect(failure.message).not.toContain("sk-");
  });
});
