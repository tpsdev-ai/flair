import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  STDIO_TOOL_DESCRIPTORS,
  descriptorNames,
  toStdioMcpToolDef,
} from "../src/tool-descriptors/index.js";
import {
  ADAPTER_TOOL_NAMES,
  STDIO_ADAPTER_EXEMPTIONS,
  adapterRegistryParity,
  derivedDescriptorParity,
  parseAdapterToolNames,
  parseStdioHandlerNames,
} from "../src/adapter-surface.ts";
import { stdioHandlerNames } from "../src/adapter-tools.ts";

const INDEX = join(import.meta.dir, "..", "src", "index.ts");
const ADAPTER_TOOLS = join(import.meta.dir, "..", "src", "adapter-tools.ts");

describe("adapter-surface derivation (flair#1580)", () => {
  test("flair_workspace_set names here, and only here, the refs that can be set only once (flair#3555)", () => {
    const tool = STDIO_TOOL_DESCRIPTORS.find((d) => d.name === "flair_workspace_set")!;
    const exception = " Exception: a ref with one dot followed by json, csv, cbor, msgpack or a column name of the table (config.json, x.summary) can be set only once; a second call is refused with 409.";
    expect(toStdioMcpToolDef(tool).description).toContain(exception);
    expect(toStdioMcpToolDef(tool).description.replace(exception, "")).toBe(tool.description);
  });

  test("ADAPTER_TOOL_NAMES is derived from STDIO_TOOL_DESCRIPTORS", () => {
    expect([...ADAPTER_TOOL_NAMES].sort()).toEqual(descriptorNames(STDIO_TOOL_DESCRIPTORS).sort());
  });

  test("bound handlers equal the stdio descriptor set (structural, not hand-sync)", () => {
    const parity = derivedDescriptorParity(stdioHandlerNames(), ADAPTER_TOOL_NAMES);
    expect(parity.missingHandlers).toEqual([]);
    expect(parity.extraHandlers).toEqual([]);
  });

  test("parseStdioHandlerNames reads the same keys as the live handler map", () => {
    const parsed = parseStdioHandlerNames(readFileSync(ADAPTER_TOOLS, "utf-8"));
    expect(parsed).toEqual(stdioHandlerNames());
  });

  test("index.ts has no leftover server.tool(\"name\" hand-wires", () => {
    const names = parseAdapterToolNames(readFileSync(INDEX, "utf-8"));
    expect(names).toEqual([]);
  });

  test("adapter-tools.ts registers via d.name, not string literals", () => {
    const src = readFileSync(ADAPTER_TOOLS, "utf-8");
    expect(parseAdapterToolNames(src)).toEqual([]);
    expect(src).toContain("for (const d of STDIO_TOOL_DESCRIPTORS)");
    expect(src).toContain("server.tool(d.name");
  });

  test("skill_* are on the derived stdio set — the names the 0.52.0 probe found missing", () => {
    expect(ADAPTER_TOOL_NAMES).toContain("skill_store");
    expect(ADAPTER_TOOL_NAMES).toContain("skill_search");
    expect(ADAPTER_TOOL_NAMES).toContain("skill_get");
  });

  test("parity fails on silent registry drift (the class, not just the three tools)", () => {
    const drifted = adapterRegistryParity(
      ["memory_search", "skill_store", "brand_new_tool"],
      ADAPTER_TOOL_NAMES,
    );
    expect(drifted.missingFromAdapter).toContain("brand_new_tool");
  });

  test("memory_store's stdio schema omits hostSource, hostSourceScope and sessionId (flair#2448)", () => {
    // The adapter advertises memory_store by registering `toStdioMcpToolDef(d)`
    // for the stdio descriptor (adapter-tools.ts registerStdioTools) — build the
    // schema the same way rather than asserting a hand-copied expectation. The
    // omission rides on the descriptor's `stdioOmitProperties`; no other test
    // asserts these three fields are dropped at the stdio surface.
    const descriptor = STDIO_TOOL_DESCRIPTORS.find((d) => d.name === "memory_store");
    expect(descriptor).toBeDefined();
    const advertised = toStdioMcpToolDef(descriptor!);
    for (const field of ["hostSource", "hostSourceScope", "sessionId"] as const) {
      expect(
        advertised.inputSchema.properties,
        `the stdio memory_store schema must not advertise ${field}`,
      ).not.toHaveProperty(field);
      expect(
        advertised.inputSchema.required ?? [],
        `the stdio memory_store schema must not require ${field}`,
      ).not.toContain(field);
    }
    // The schema is otherwise unchanged: `content` remains, and remains required.
    expect(advertised.inputSchema.properties).toHaveProperty("content");
    expect(advertised.inputSchema.required).toEqual(["content"]);
  });

  test("a stale exemption fails rather than hiding future drift", () => {
    const adapterHasAttention = adapterRegistryParity(
      ["attention", "memory_search"],
      ["attention", "memory_search"],
    );
    expect(adapterHasAttention.staleExemptions).toContain("attention");
    expect(STDIO_ADAPTER_EXEMPTIONS.registryOnly).toContain("attention");
  });
});
