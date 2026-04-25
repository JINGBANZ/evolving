/**
 * In-process MCP integration test. Drives the real `@modelcontextprotocol/sdk`
 * `Client` against the real `McpServer` instance built by
 * `buildEvolvingMcpServer`, connected through a linked-pair in-memory
 * transport (no subprocess, no socket — just two `Transport` halves
 * passing JSON-RPC messages through memory).
 *
 * What this catches that the unit tests in `mcp-server.test.ts` don't:
 *
 *   - The SDK actually advertises our tools via `tools/list` (name +
 *     description + JSON Schema). The unit test only inspects the
 *     `SdkMcpToolDefinition` we hand the SDK; this proves the SDK
 *     accepts that shape and converts the Zod raw shape into a usable
 *     JSON Schema.
 *   - `tools/call` round-trip: the client sends a tool call, the SDK
 *     validates args against the advertised schema, our `execute`
 *     wrapper runs, and the result comes back as a real `CallToolResult`.
 *   - `isError: true` round-trips correctly through the wire format.
 *   - The `extractShape` cast in `mcp-server.ts` actually produces a
 *     shape the SDK can serialize. A future Zod refactor that makes
 *     `inputSchema.shape` something the SDK can't handle would fail
 *     this test, not just our unit test.
 *
 * What this does NOT catch (still requires real-Claude smoke):
 *   - Whether a real model decides to call our tools.
 *   - Claude Code's specific MCP client behavior (we use the generic
 *     SDK client; Claude Code wraps it).
 *   - SDK version drift in `@anthropic-ai/claude-agent-sdk`'s `query()`.
 */

import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { buildEvolvingMcpServer, MCP_SERVER_NAME } from "../../../src/agent-runtime/mcp-server.js";
import type { Tool, ToolContext } from "../../../src/tool/types.js";

const ctx: ToolContext = { cwd: "/tmp" };

function makeTool<TInput extends Record<string, unknown>>(
  name: string,
  inputSchema: z.ZodObject<z.ZodRawShape>,
  execute: Tool<TInput>["execute"],
  maxResultSizeChars?: number,
): Tool<TInput> {
  return {
    name,
    description: `desc-${name}`,
    inputSchema: inputSchema as unknown as z.ZodType<TInput>,
    execute,
    ...(maxResultSizeChars !== undefined ? { maxResultSizeChars } : {}),
  };
}

interface LinkedPair {
  client: Client;
  cleanup: () => Promise<void>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous test palette
async function connect(tools: Tool<any>[]): Promise<LinkedPair> {
  const sdkConfig = buildEvolvingMcpServer(tools, ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();

  await sdkConfig.instance.connect(serverT);

  const client = new Client({ name: "evolving-test-client", version: "0.0.1" });
  await client.connect(clientT);

  return {
    client,
    cleanup: async () => {
      await client.close();
      await sdkConfig.instance.close();
    },
  };
}

describe("MCP server integration — tools/list", () => {
  test("advertises every supplied tool with name, description, and a JSON Schema", async () => {
    const t1 = makeTool(
      "readFile",
      z.object({ path: z.string(), offset: z.number().optional() }),
      async () => ({ data: "ok", isError: false }),
    );
    const t2 = makeTool(
      "writeFile",
      z.object({ path: z.string(), content: z.string() }),
      async () => ({ data: "wrote", isError: false }),
    );
    const { client, cleanup } = await connect([t1, t2]);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual(["readFile", "writeFile"]);

      const readFile = list.tools.find((t) => t.name === "readFile");
      if (!readFile) throw new Error("expected readFile tool");
      expect(readFile.description).toBe("desc-readFile");
      // JSON Schema produced by the SDK from our Zod raw shape.
      expect(readFile.inputSchema.type).toBe("object");
      const props = readFile.inputSchema.properties as Record<string, unknown>;
      expect(props.path).toBeDefined();
      expect(props.offset).toBeDefined();
      // `path` is required, `offset` is not.
      expect(readFile.inputSchema.required).toEqual(["path"]);
    } finally {
      await cleanup();
    }
  });
});

describe("MCP server integration — tools/call", () => {
  test("forwards args + ctx to the underlying tool and round-trips text content", async () => {
    type Captured = { args: unknown; cwd: string };
    const captured: Captured[] = [];
    const echo = makeTool<{ value: number }>(
      "echo",
      z.object({ value: z.number() }),
      async (args, c) => {
        captured.push({ args, cwd: c.cwd });
        return { data: `got ${args.value}`, isError: false };
      },
    );
    const { client, cleanup } = await connect([echo]);
    try {
      const result = await client.callTool({
        name: "echo",
        arguments: { value: 42 },
      });
      expect(captured).toEqual([{ args: { value: 42 }, cwd: "/tmp" }]);
      expect(result.isError).toBe(false);
      const content = result.content as Array<{ type: string; text?: string }>;
      expect(content[0]?.type).toBe("text");
      expect(content[0]?.text).toBe("got 42");
    } finally {
      await cleanup();
    }
  });

  test("isError: true round-trips through the wire format", async () => {
    const broken = makeTool("broken", z.object({}), async () => ({ data: "boom", isError: true }));
    const { client, cleanup } = await connect([broken]);
    try {
      const result = await client.callTool({ name: "broken", arguments: {} });
      expect(result.isError).toBe(true);
      const content = result.content as Array<{ type: string; text?: string }>;
      expect(content[0]?.text).toBe("boom");
    } finally {
      await cleanup();
    }
  });

  test("hard backstop applies to oversized results before they cross the wire", async () => {
    const big = "x".repeat(500);
    const tool = makeTool(
      "big",
      z.object({}),
      async () => ({ data: big, isError: false }),
      100, // maxResultSizeChars
    );
    const { client, cleanup } = await connect([tool]);
    try {
      const result = await client.callTool({ name: "big", arguments: {} });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content[0]?.text ?? "";
      expect(text.length).toBeLessThan(big.length);
      expect(text).toContain("hard backstop");
    } finally {
      await cleanup();
    }
  });

  test("SDK rejects schema-mismatched args before our handler runs", async () => {
    let handlerRan = false;
    const strict = makeTool<{ value: number }>(
      "strict",
      z.object({ value: z.number() }),
      async () => {
        handlerRan = true;
        return { data: "should not reach here", isError: false };
      },
    );
    const { client, cleanup } = await connect([strict]);
    try {
      // `value` should be a number; pass a string to force schema rejection.
      const result = await client.callTool({
        name: "strict",
        arguments: { value: "not a number" },
      });
      // The SDK surfaces validation failures as `isError: true` results
      // rather than thrown exceptions; either way, our handler must
      // not have run.
      expect(handlerRan).toBe(false);
      expect(result.isError).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("server identity advertises the evolving MCP namespace", async () => {
    const { client, cleanup } = await connect([
      makeTool("noop", z.object({}), async () => ({ data: "", isError: false })),
    ]);
    try {
      const info = client.getServerVersion();
      expect(info?.name).toBe(MCP_SERVER_NAME);
    } finally {
      await cleanup();
    }
  });

  test("a tool that throws is reported to the client without crashing the server", async () => {
    // Our wrapper runs the tool's `execute`. If a tool implementation forgets
    // to catch and instead throws, the SDK should turn that into a tool-call
    // error response — not a crashed transport. Tools in the project return
    // structured ToolResult, but a buggy handler is a real failure mode worth
    // a regression test.
    const buggy: Tool<Record<string, unknown>> = {
      name: "buggy",
      description: "throws on call",
      inputSchema: z.object({}) as unknown as z.ZodType<Record<string, unknown>>,
      execute: async () => {
        throw new Error("intentional handler failure");
      },
    };
    const { client, cleanup } = await connect([buggy]);
    try {
      // Either the SDK surfaces this as `isError: true`, or it rejects the
      // promise. Both are acceptable client-visible outcomes; what we MUST
      // not see is a hung client (transport corruption).
      let outcome: "isError" | "rejected" | "ok" = "ok";
      try {
        const r = await client.callTool({ name: "buggy", arguments: {} });
        if (r.isError) outcome = "isError";
      } catch {
        outcome = "rejected";
      }
      expect(outcome === "isError" || outcome === "rejected").toBe(true);

      // Server is still usable after the failed call — proves the throw
      // didn't poison the transport.
      const list = await client.listTools();
      expect(list.tools[0]?.name).toBe("buggy");
    } finally {
      await cleanup();
    }
  });

  test("Zod feature breadth: optional, enum, array, nested object survive schema conversion", async () => {
    // The tools we actually ship use these Zod features. If a future SDK
    // upgrade narrows the supported subset, this test fails with a concrete
    // schema-conversion symptom instead of mysteriously breaking real tools.
    const inputSchema = z.object({
      path: z.string().min(1),
      mode: z.enum(["read", "write"]),
      offset: z.number().int().nonnegative().optional(),
      tags: z.array(z.string()),
      meta: z.object({
        priority: z.number(),
        labels: z.array(z.string()).optional(),
      }),
    });
    const tool = makeTool(
      "rich",
      inputSchema as unknown as z.ZodObject<z.ZodRawShape>,
      async (args) => ({
        data: JSON.stringify(args),
        isError: false,
      }),
    );
    const { client, cleanup } = await connect([tool]);
    try {
      const list = await client.listTools();
      const rich = list.tools.find((t) => t.name === "rich");
      if (!rich) throw new Error("expected 'rich' tool");
      const props = rich.inputSchema.properties as Record<string, unknown>;
      expect(props.path).toBeDefined();
      expect(props.mode).toBeDefined();
      expect(props.tags).toBeDefined();
      expect(props.meta).toBeDefined();
      // `offset` is optional but still listed in properties.
      expect(props.offset).toBeDefined();

      const result = await client.callTool({
        name: "rich",
        arguments: {
          path: "/tmp/x",
          mode: "read",
          tags: ["a", "b"],
          meta: { priority: 1, labels: ["urgent"] },
        },
      });
      expect(result.isError).toBe(false);
      const content = result.content as Array<{ type: string; text?: string }>;
      const echoed = JSON.parse(content[0]?.text ?? "{}");
      expect(echoed.mode).toBe("read");
      expect(echoed.tags).toEqual(["a", "b"]);
      expect(echoed.meta.priority).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("concurrent tools/call: two in-flight requests don't interleave or cross-talk", async () => {
    // Multiple tool calls can be pending simultaneously when a model batches.
    // The server must return each response to its requesting client without
    // mixing payloads.
    const slow = makeTool<{ value: number; delayMs: number }>(
      "slow",
      z.object({ value: z.number(), delayMs: z.number() }),
      async (args) => {
        await new Promise((r) => setTimeout(r, args.delayMs));
        return { data: `done ${args.value}`, isError: false };
      },
    );
    const { client, cleanup } = await connect([slow]);
    try {
      // Fire request A first but with a longer delay so it returns last.
      const a = client.callTool({ name: "slow", arguments: { value: 1, delayMs: 80 } });
      const b = client.callTool({ name: "slow", arguments: { value: 2, delayMs: 10 } });
      const [ra, rb] = await Promise.all([a, b]);
      const textA = (ra.content as Array<{ text?: string }>)[0]?.text;
      const textB = (rb.content as Array<{ text?: string }>)[0]?.text;
      expect(textA).toBe("done 1");
      expect(textB).toBe("done 2");
    } finally {
      await cleanup();
    }
  });
});
