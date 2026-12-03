// LIVE MCP stdio smoke for the v4 hook scanner: spawns the BUILT server (`node dist/index.js`) and talks to it with the SDK client.
//   npm run build && LIVE_ELYSIUM=1 npx vitest run test/v4-hook-mcp-smoke.test.ts
// Read-only. The server runs with a throwaway HOME and an environment that has NO spend flags and no wallet passphrase or keys:
// only the public Elysium / Base RPCs are contacted (one throttled client per scan, so well under the public RPC's rate limit).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HookScanReportSchema, type HookScanReport } from "../src/v4-hook-schema.js";

const LIVE = process.env.LIVE_ELYSIUM === "1";
const ROOT = path.join(__dirname, "..");
const DIST_ENTRY = path.join(ROOT, "dist", "index.js");
const DIST_TOOL = path.join(ROOT, "dist", "tools", "elysium-hook-scan.js");
const SRC_TOOL = path.join(ROOT, "src", "tools", "elysium-hook-scan.ts");

const TOKENS: ReadonlyArray<{ family: string; token: string }> = [
  { family: "montra", token: "0x8aF841040E08c5614a8C042EF121498E0dd61181" },
  { family: "boxa-v4", token: "0xa3C1d6a8648dF3978A38ce1478fbC284c75D95D7" },
  { family: "elyspump", token: "0x949a66AC7d58eC0a64B1414A9471F1083143FdAB" },
  { family: "kleos-v4", token: "0xdfa5397CB2D0c2d21Ed654D49E7a5f6E0C18e9ed" },
];
const BASE_HOOK = "0xbdf938149ac6a781f94faa0ed45e6a0e984c6544";

let client: Client;
let home: string;

function textOf(r: { content?: unknown }): string {
  if (!Array.isArray(r.content)) return "";
  return r.content.map((c: unknown) => (typeof c === "object" && c !== null && "text" in c ? String(c.text) : "")).join("\n");
}

describe.skipIf(!LIVE)("MCP stdio smoke (LIVE_ELYSIUM=1)", () => {
  beforeAll(async () => {
    if (!fs.existsSync(DIST_ENTRY) || !fs.existsSync(DIST_TOOL) || fs.statSync(DIST_TOOL).mtimeMs < fs.statSync(SRC_TOOL).mtimeMs) {
      throw new Error("dist is missing or stale: run `npm run build` first.");
    }
    home = fs.mkdtempSync(path.join(os.tmpdir(), "finch-hook-smoke-"));
    const env: Record<string, string> = { HOME: home, FINCH_TOOLS: "elysium" };
    if (process.env.FINCH_ELYSIUM_RPC_URL) env.FINCH_ELYSIUM_RPC_URL = process.env.FINCH_ELYSIUM_RPC_URL;
    client = new Client({ name: "hook-smoke", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST_ENTRY], env, stderr: "ignore" }));
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it("tools/list has both tools with an outputSchema and read-only annotations", async () => {
    const { tools } = await client.listTools();
    for (const name of ["elysium_hook_scan", "scan_v4_hook"]) {
      const t = tools.find((x) => x.name === name);
      expect(t, `${name} listed`).toBeDefined();
      expect(t?.outputSchema?.type).toBe("object");
      expect(t?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    }
  });

  for (const { family, token } of TOKENS) {
    it(`elysium_hook_scan ${family}`, async () => {
      const r = await client.callTool({ name: "elysium_hook_scan", arguments: { token } });
      expect(r.isError, textOf(r)).toBeFalsy();
      const rep: HookScanReport = HookScanReportSchema.parse(r.structuredContent);
      expect(rep.chain).toBe("elysium");
      expect(rep.pool?.family).toBe(family);
      expect(rep.hook.hasHook).toBe(true);
      expect(rep.fees.read).toBe(true);
      expect(rep.roundTrips.length).toBe(4);
      const text = textOf(r);
      expect(text.startsWith("<untrusted_content")).toBe(true);
      expect(text).toContain("Quoted round trips");
      expect(rep.token?.address.toLowerCase()).toBe(token.toLowerCase());
    }, 120_000);
  }

  it("scan_v4_hook on a Base hook", async () => {
    const r = await client.callTool({ name: "scan_v4_hook", arguments: { chain: "base", hook: BASE_HOOK } });
    expect(r.isError, textOf(r)).toBeFalsy();
    const rep = HookScanReportSchema.parse(r.structuredContent);
    expect(rep.chain).toBe("base");
    expect(rep.hook.address?.toLowerCase()).toBe(BASE_HOOK);
    expect(rep.roundTrips).toEqual([]);
    expect(rep.fees.read).toBe(false);
  }, 120_000);

  it("a bad input is an error result over the wire, not a protocol error", async () => {
    const r = await client.callTool({ name: "elysium_hook_scan", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("exactly one");
  });
});
