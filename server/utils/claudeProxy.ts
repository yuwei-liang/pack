import Anthropic, { APIError } from "@anthropic-ai/sdk";
import { sql } from "drizzle-orm";
import type { Db } from "./db";

// The app's (心安) Claude calls, made here with the owner's key so a family phone needs
// no key of its own. Deliberately narrow: only the accounts named in CLAUDE_PROXY_EMAILS,
// a fixed model, a capped output, no tools — a text/JSON answer and nothing that acts.
// Off (503) until ANTHROPIC_API_KEY is set; off for everyone else (403).

export const CLAUDE_MODEL = "claude-opus-5-6";
// The most any of the app's questions asks for (a receipt, a recipe page); thinking counts too.
export const CLAUDE_MAX_TOKENS = 16_000;
const MESSAGES_MAX = 40;
const TEXT_MAX = 200_000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export interface ClaudeConfig {
  apiKey: string | undefined;
  emails: Set<string>;
}

export function claudeConfig(env: Record<string, string | undefined> = process.env): ClaudeConfig {
  const emails = new Set(
    (env.CLAUDE_PROXY_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  return { apiKey: env.ANTHROPIC_API_KEY?.trim() || undefined, emails };
}

type Block =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export interface ClaudeRequest {
  system?: string;
  messages: { role: "user" | "assistant"; content: string | Block[] }[];
  max_tokens: number;
  output_config?: { effort?: "low" | "medium" | "high"; format?: { type: "json_schema"; schema: Record<string, unknown> } };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function block(raw: unknown): Block | null {
  if (!isObj(raw)) return null;
  if (raw.type === "text" && typeof raw.text === "string" && raw.text.length <= TEXT_MAX) return { type: "text", text: raw.text };
  const s = raw.source;
  if (raw.type === "image" && isObj(s) && s.type === "base64" && typeof s.media_type === "string" &&
      IMAGE_TYPES.has(s.media_type) && typeof s.data === "string" && s.data.length > 0)
    return { type: "image", source: { type: "base64", media_type: s.media_type, data: s.data } };
  return null;
}

/** The request the app may make, rebuilt from known fields only, or a reason it can't. */
export function parseClaudeRequest(raw: unknown): ClaudeRequest | string {
  if (!isObj(raw)) return "body must be an object";
  const out: ClaudeRequest = { messages: [], max_tokens: 0 };
  if (raw.system !== undefined) {
    if (typeof raw.system !== "string" || raw.system.length > TEXT_MAX) return "bad system";
    out.system = raw.system;
  }
  const mt = raw.max_tokens;
  if (typeof mt !== "number" || !Number.isInteger(mt) || mt < 1 || mt > CLAUDE_MAX_TOKENS) return `max_tokens must be 1..${CLAUDE_MAX_TOKENS}`;
  out.max_tokens = mt;
  if (!Array.isArray(raw.messages) || raw.messages.length < 1 || raw.messages.length > MESSAGES_MAX) return "bad messages";
  for (const m of raw.messages) {
    if (!isObj(m) || (m.role !== "user" && m.role !== "assistant")) return "bad message";
    if (typeof m.content === "string") {
      if (m.content.length > TEXT_MAX) return "message too long";
      out.messages.push({ role: m.role, content: m.content });
    } else if (Array.isArray(m.content) && m.content.length > 0 && m.content.length <= 20) {
      const blocks = m.content.map(block);
      if (blocks.some((b) => b === null)) return "bad content block";
      out.messages.push({ role: m.role, content: blocks as Block[] });
    } else return "bad message content";
  }
  if (out.messages[out.messages.length - 1]!.role !== "user") return "the last message must be the user's";
  const oc = raw.output_config;
  if (oc !== undefined) {
    if (!isObj(oc)) return "bad output_config";
    const cfg: NonNullable<ClaudeRequest["output_config"]> = {};
    if (oc.effort !== undefined) {
      if (oc.effort !== "low" && oc.effort !== "medium" && oc.effort !== "high") return "bad effort";
      cfg.effort = oc.effort;
    }
    if (oc.format !== undefined) {
      const f = oc.format;
      if (!isObj(f) || f.type !== "json_schema" || !isObj(f.schema)) return "bad format";
      cfg.format = { type: "json_schema", schema: f.schema };
    }
    out.output_config = cfg;
  }
  return out;
}

/** Overridable in tests: the one call that spends money. */
export const claudeDeps = {
  create: async (apiKey: string, req: ClaudeRequest): Promise<unknown> => {
    const client = new Anthropic({ apiKey, timeout: 110_000, maxRetries: 1 });
    return client.messages.create({ model: CLAUDE_MODEL, ...req } as Parameters<typeof client.messages.create>[0]);
  },
};

export async function accountEmail(db: Db, userId: number): Promise<string | null> {
  const r = await db.execute(sql`SELECT email FROM users WHERE id=${userId}`);
  const e = r.rows[0]?.email;
  return typeof e === "string" ? e.toLowerCase() : null;
}

/** An upstream failure as the status the app understands: 429 busy, 503 overloaded, else 502. */
export function upstreamStatus(err: unknown): { status: number; message: string } {
  if (err instanceof APIError) {
    if (err.status === 429) return { status: 429, message: "Claude rate limit" };
    if (err.status === 529 || err.status === 503) return { status: 503, message: "Claude overloaded" };
    return { status: 502, message: `Claude error ${err.status ?? ""}`.trim() };
  }
  return { status: 502, message: "Claude unreachable" };
}
