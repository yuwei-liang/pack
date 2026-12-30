import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createEvent, type H3Event } from "h3";
import { APIError } from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../server/db/schema";
import claude from "../server/api/app/claude.post";
import { createAccessToken } from "../server/utils/accessTokens";
import { ACCOUNT_DDL } from "../server/utils/accountSchema";
import { CLAUDE_MODEL, claudeConfig, claudeDeps, parseClaudeRequest, type ClaudeRequest } from "../server/utils/claudeProxy";
import { LISTS_DDL } from "../server/utils/db";
import { createTestDb } from "./helpers/db";

// The app's Claude door: only the named accounts, off without a key, the body rebuilt
// from known fields (model fixed, no tools), upstream failures mapped for the app.

const state = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../server/utils/db", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../server/utils/db")>();
  const grab = async () => state.db;
  return { ...mod, useDb: grab, useAccountDb: grab };
});
vi.mock("../server/utils/rateLimit", () => ({
  rateLimit: async () => {},
  rateLimitSubject: async () => {},
  useKv: () => ({ getItem: async () => null, setItem: async () => {} }),
}));

function event(token: string, body: unknown): H3Event {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.url = "/api/app/claude";
  const buf = Buffer.from(JSON.stringify(body));
  req.headers = { host: "mahonia.test", "content-type": "application/json", "content-length": String(buf.length), authorization: `Bearer ${token}` };
  req.push(buf);
  req.push(null);
  return createEvent(req, new ServerResponse(req));
}

async function call(token: string, body: unknown): Promise<{ status: number; body: unknown }> {
  try {
    return { status: 200, body: await claude(event(token, body)) };
  } catch (err) {
    return { status: (err as { statusCode?: number }).statusCode ?? 500, body: undefined };
  }
}

const ASK = { system: "你是助手", max_tokens: 100, messages: [{ role: "user", content: "你好" }], output_config: { effort: "low" } };
const calls: { key: string; req: ClaudeRequest }[] = [];
let answer: () => Promise<unknown> = async () => ({ type: "message", content: [{ type: "text", text: "ok" }] });
const saved = { ...claudeDeps };
const env = { key: process.env.ANTHROPIC_API_KEY, emails: process.env.CLAUDE_PROXY_EMAILS };
let yuwei = "", stranger = "";

beforeAll(async () => {
  const db = await createTestDb(LISTS_DDL, ACCOUNT_DDL);
  state.db = db;
  const users = await db.insert(schema.users).values([{ email: "Yuwei@Example.com" }, { email: "stranger@example.com" }]).returning();
  yuwei = (await createAccessToken(db, users[0]!.id, { scope: "read" }))!.token;
  stranger = (await createAccessToken(db, users[1]!.id, { scope: "write" }))!.token;
  claudeDeps.create = async (key, req) => {
    calls.push({ key, req });
    return answer();
  };
});
afterAll(() => {
  Object.assign(claudeDeps, saved);
  process.env.ANTHROPIC_API_KEY = env.key;
  process.env.CLAUDE_PROXY_EMAILS = env.emails;
});
beforeEach(() => {
  calls.length = 0;
  process.env.ANTHROPIC_API_KEY = "sk-test";
  process.env.CLAUDE_PROXY_EMAILS = " yuwei@example.com , molly@example.com";
  answer = async () => ({ type: "message", content: [{ type: "text", text: "ok" }] });
});

describe("POST /api/app/claude", () => {
  it("answers a named account with the Messages response, unchanged", async () => {
    const r = await call(yuwei, ASK);
    expect(r).toEqual({ status: 200, body: { type: "message", content: [{ type: "text", text: "ok" }] } });
    expect(calls).toEqual([{ key: "sk-test", req: { system: "你是助手", max_tokens: 100, messages: [{ role: "user", content: "你好" }], output_config: { effort: "low" } } }]);
  });

  it("passes on the longest answer the app asks for, and one that broke off before its schema", async () => {
    // Opus 5.6 can stop with a cut-off JSON answer; the app looks at stop_reason and asks again.
    const cut = { type: "message", stop_reason: "schema_enforcement_failed", content: [{ type: "text", text: '{"a":' }] };
    answer = async () => cut;
    expect(await call(yuwei, { ...ASK, max_tokens: 16_000 })).toEqual({ status: 200, body: cut });
    expect(calls[0]!.req.max_tokens).toBe(16_000);
  });

  it("refuses an account not on the list (403), and stays off without a key (503)", async () => {
    expect((await call(stranger, ASK)).status).toBe(403);
    process.env.CLAUDE_PROXY_EMAILS = "";
    expect((await call(yuwei, ASK)).status).toBe(403);
    process.env.ANTHROPIC_API_KEY = "";
    expect((await call(yuwei, ASK)).status).toBe(503);
    expect(calls).toEqual([]);
  });

  it("refuses no token and a made-up one (401)", async () => {
    expect((await call("", ASK)).status).toBe(401);
    expect((await call("pack_never-issued", ASK)).status).toBe(401);
  });

  it("maps Claude's failures to what the app understands", async () => {
    answer = async () => { throw new APIError(429, undefined, "slow down", undefined); };
    expect((await call(yuwei, ASK)).status).toBe(429);
    answer = async () => { throw new APIError(529, undefined, "overloaded", undefined); };
    expect((await call(yuwei, ASK)).status).toBe(503);
    answer = async () => { throw new APIError(400, undefined, "bad", undefined); };
    expect((await call(yuwei, ASK)).status).toBe(502);
    answer = async () => { throw new Error("socket hang up"); };
    expect((await call(yuwei, ASK)).status).toBe(502);
  });
});

describe("parseClaudeRequest", () => {
  it("drops model, tools and anything unknown; keeps images", () => {
    const img = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } };
    const r = parseClaudeRequest({
      ...ASK, model: "claude-something-else", tools: [{ name: "x" }], fallbacks: "default", stream: true,
      messages: [{ role: "user", content: [img, { type: "text", text: "读小票" }] }],
      output_config: { format: { type: "json_schema", schema: { type: "object" } }, extra: 1 },
    });
    expect(r).toEqual({
      system: "你是助手", max_tokens: 100,
      messages: [{ role: "user", content: [img, { type: "text", text: "读小票" }] }],
      output_config: { format: { type: "json_schema", schema: { type: "object" } } },
    });
    expect(CLAUDE_MODEL).toBe("claude-opus-5-6");
  });

  it("refuses what it can't pass on", () => {
    for (const bad of [
      null, [], { ...ASK, max_tokens: 0 }, { ...ASK, max_tokens: 16_001 }, { ...ASK, max_tokens: 1.5 },
      { ...ASK, messages: [] }, { ...ASK, messages: [{ role: "system", content: "x" }] },
      { ...ASK, messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] },
      { ...ASK, messages: [{ role: "user", content: [{ type: "tool_use", id: "x" }] }] },
      { ...ASK, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x" } }] }] },
      { ...ASK, output_config: { effort: "max" } }, { ...ASK, output_config: { format: { type: "text" } } },
      { ...ASK, system: 5 },
    ])
      expect(typeof parseClaudeRequest(bad), JSON.stringify(bad)).toBe("string");
  });

  it("reads the allow-list case-blind", () => {
    expect([...claudeConfig({ CLAUDE_PROXY_EMAILS: "A@b.com, ,c@D.com", ANTHROPIC_API_KEY: " " }).emails]).toEqual(["a@b.com", "c@d.com"]);
    expect(claudeConfig({}).apiKey).toBeUndefined();
  });
});
