import { describe, expect, it } from "vitest";
import { DEFAULT_MCP_TOOLS } from "@ccp/shared-types";
import {
  MockClaudeRunner,
  buildClaudeChildEnv,
  buildClaudeCliArgs,
  extractStreamUsage,
  normalizeClaudeStreamLine,
} from "../src/sessions/runner.js";

describe("normalizeClaudeStreamLine", () => {
  it("normalises system/init lines", () => {
    const ev = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "abc",
        model: "claude-sonnet",
      }),
    );
    expect(ev).toEqual({
      type: "system",
      subtype: "init",
      sessionId: "abc",
      model: "claude-sonnet",
    });
  });

  it("normalises assistant messages with text and tool_use blocks", () => {
    const ev = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Let me look. " },
            { type: "text", text: "Reading the file." },
            {
              type: "tool_use",
              id: "tu_1",
              name: "mcp__local-workspace__file_read",
              input: { path: "a.txt" },
            },
          ],
        },
      }),
    );
    expect(ev).toEqual({
      type: "assistant",
      text: "Let me look. Reading the file.",
      toolCalls: [
        { id: "tu_1", name: "mcp__local-workspace__file_read", input: { path: "a.txt" } },
      ],
    });
  });

  it("truncates oversized tool inputs", () => {
    const ev = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "t", name: "n", input: { blob: "x".repeat(9000) } }],
        },
      }),
    ) as { toolCalls: Array<{ input: { truncated?: boolean; preview?: string } }> };
    expect(ev.toolCalls[0]!.input.truncated).toBe(true);
    expect(ev.toolCalls[0]!.input.preview!.length).toBeLessThanOrEqual(4200);
  });

  it("normalises tool results (string and block content) and drops empty user messages", () => {
    const stringResult = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file body" }],
        },
      }),
    );
    expect(stringResult).toEqual({
      type: "tool_result",
      results: [{ toolUseId: "tu_1", isError: false, content: "file body" }],
    });

    const blockResult = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_2",
              is_error: true,
              content: [
                { type: "text", text: "boom" },
                { type: "image", source: {} },
              ],
            },
          ],
        },
      }),
    );
    expect(blockResult).toEqual({
      type: "tool_result",
      results: [{ toolUseId: "tu_2", isError: true, content: "boom\n" }],
    });

    expect(
      normalizeClaudeStreamLine(
        JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "hi" }] } }),
      ),
    ).toBeNull();
  });

  it("normalises result lines and truncates long output", () => {
    const ev = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "y".repeat(20_000),
        duration_ms: 123,
        num_turns: 2,
        total_cost_usd: 0.01,
      }),
    ) as Record<string, unknown>;
    expect(ev.type).toBe("result");
    expect(ev.isError).toBe(false);
    expect((ev.result as string).length).toBeLessThanOrEqual(8100);
    expect(ev.durationMs).toBe(123);
    expect(ev.numTurns).toBe(2);
    expect(ev.totalCostUsd).toBe(0.01);
  });

  it("handles partial stream events and returns null for unknown/malformed lines", () => {
    expect(
      normalizeClaudeStreamLine(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } },
        }),
      ),
    ).toEqual({ type: "assistant_delta", text: "Hel" });
    expect(normalizeClaudeStreamLine("not json")).toBeNull();
    expect(normalizeClaudeStreamLine("null")).toBeNull();
    expect(normalizeClaudeStreamLine(JSON.stringify({ type: "mystery" }))).toBeNull();
  });
});

describe("stream usage extraction", () => {
  it("extracts snake_case and camelCase counters, defaulting missing ones to zero", () => {
    expect(
      extractStreamUsage({
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 4,
      }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      cacheCreationInputTokens: 3,
      cacheReadInputTokens: 4,
    });
    expect(extractStreamUsage({ inputTokens: 5, outputTokens: 6 })).toEqual({
      inputTokens: 5,
      outputTokens: 6,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
  });

  it("returns null for missing, malformed or counter-free usage objects", () => {
    expect(extractStreamUsage(undefined)).toBeNull();
    expect(extractStreamUsage(null)).toBeNull();
    expect(extractStreamUsage([])).toBeNull();
    expect(extractStreamUsage({})).toBeNull();
    expect(extractStreamUsage({ input_tokens: -1, output_tokens: "ten" })).toBeNull();
    expect(extractStreamUsage({ input_tokens: Number.NaN })).toBeNull();
  });

  it("keeps usage and model on assistant and result events, and omits absent usage", () => {
    const assistant = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Hi" }],
          usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 7 },
        },
      }),
    );
    expect(assistant).toMatchObject({
      type: "assistant",
      text: "Hi",
      model: "claude-sonnet-4-5",
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 7,
      },
    });

    const result = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        model: "claude-sonnet-4-5",
        total_cost_usd: 0.0123,
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 20,
        },
      }),
    );
    expect(result).toMatchObject({
      type: "result",
      model: "claude-sonnet-4-5",
      totalCostUsd: 0.0123,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationInputTokens: 10,
        cacheReadInputTokens: 20,
      },
    });

    const withoutUsage = normalizeClaudeStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "done",
        usage: { bogus: true },
      }),
    ) as Record<string, unknown>;
    expect(withoutUsage).not.toHaveProperty("usage");
    expect(withoutUsage).not.toHaveProperty("model");
  });
});

describe("buildClaudeChildEnv", () => {
  it("passes through only an allowlist plus CLAUDE_/ANTHROPIC_ variables", () => {
    const env = buildClaudeChildEnv({
      PATH: "/usr/bin",
      HOME: "/Users/tester",
      CLAUDE_CONFIG_DIR: "/Users/tester/.claude",
      ANTHROPIC_API_KEY: "sk-test",
      CCP_OWNER_TOKEN: "owner-secret",
      CCP_MASTER_KEY: "master-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      RANDOM_VAR: "nope",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/Users/tester");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/Users/tester/.claude");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-test");
    expect(env.CCP_OWNER_TOKEN).toBeUndefined();
    expect(env.CCP_MASTER_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.RANDOM_VAR).toBeUndefined();
  });
});

describe("buildClaudeCliArgs", () => {
  it("builds streaming JSON args with only the MCP tools allowed", () => {
    const args = buildClaudeCliArgs({
      mcpConfigPath: "/tmp/session-mcp.json",
      allowedTools: DEFAULT_MCP_TOOLS,
      disableBuiltinTools: true,
    });
    expect(args).toContain("--print");
    expect(args).toContain("--verbose");
    expect(args).toEqual(
      expect.arrayContaining([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--strict-mcp-config",
        "--mcp-config",
        "/tmp/session-mcp.json",
        "--tools",
        "",
      ]),
    );
    const allowedIndex = args.indexOf("--allowedTools");
    expect(allowedIndex).toBeGreaterThan(-1);
    expect(args[allowedIndex + 1]).toBe(
      DEFAULT_MCP_TOOLS.map((t) => `mcp__local-workspace__${t}`).join(","),
    );
    expect(args[args.length - 1]).toBe("");
  });

  it("omits --tools when builtin tools are not disabled and appends extra args last", () => {
    const args = buildClaudeCliArgs({
      mcpConfigPath: "/tmp/cfg.json",
      allowedTools: ["file_read"],
      disableBuiltinTools: false,
      extraArgs: ["--model", "claude-sonnet-4-5"],
    });
    expect(args).not.toContain("--tools");
    expect(args.slice(-4)).toEqual([
      "--allowedTools",
      "mcp__local-workspace__file_read",
      "--model",
      "claude-sonnet-4-5",
    ]);
  });
});

describe("MockClaudeRunner", () => {
  it("emits system, then assistant and result events for each prompt", async () => {
    const runner = new MockClaudeRunner();
    const events: Array<Record<string, unknown>> = [];
    runner.onEvent((e) => events.push(e));
    const { pid } = await runner.start({
      sessionId: "11111111-1111-4111-8111-111111111111",
      cwd: "/tmp",
      mcpConfigPath: "/tmp/x.json",
      bridgeToken: "t",
      ipcSocketPath: "/tmp/x.sock",
      allowedTools: [],
      mcpBridgeEntry: "/tmp/bridge.js",
    });
    expect(pid).toBe(process.pid);
    expect(runner.running).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(events[0]).toMatchObject({ type: "system", subtype: "init" });

    runner.sendPrompt("hello world");
    await new Promise((r) => setTimeout(r, 40));
    expect(events.map((e) => e.type)).toEqual(["system", "assistant", "result"]);
    expect(String(events[1]!.text)).toContain("hello world".length.toString());

    const exits: Array<{ code: number | null; expected: boolean }> = [];
    runner.onExit((i) => exits.push({ code: i.code, expected: i.expected }));
    await runner.stop();
    expect(runner.running).toBe(false);
    expect(exits).toEqual([{ code: 0, expected: true }]);
  });
});
