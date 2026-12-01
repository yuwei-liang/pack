import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { createEvent, type H3Event } from "h3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "../server/db/schema";
import pushTokenPost from "../server/api/app/push-token.post";
import pushTokenDelete from "../server/api/app/push-token.delete";
import ops from "../server/api/app/ops.post";
import mcp from "../server/routes/mcp.post";
import { createAccessToken } from "../server/utils/accessTokens";
import { deleteAccount } from "../server/utils/accountRepo";
import { ACCOUNT_DDL } from "../server/utils/accountSchema";
import { apnsDeps, resetApnsTokenCache, type ApnsRequest, type ApnsResponse } from "../server/utils/apns";
import { CATALOG_DDL } from "../server/utils/catalog";
import { claimLists } from "../server/utils/claimRepo";
import { LISTS_DDL } from "../server/utils/db";
import { addListMember } from "../server/utils/listMembers";
import { getPlanByEditHash } from "../server/utils/listRepo";
import { pushRecipients } from "../server/utils/push";
import { sha256Hex } from "../server/utils/tokens";
import { VAULT_DDL } from "../server/utils/vaultSchema";
import { createTestDb, makeList } from "./helpers/db";
import { expectResultConforms } from "./helpers/mcpSchema";

// Pushes end to end against a real (in-memory) database and a FAKE APNs transport: the
// phone's token door, who on a trip hears a plan change (never the one who made it,
// never about an ownerOnly entry), the owner's explicit notice over the app and MCP,
// and a token APNs calls gone being forgotten.

const state = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../server/utils/db", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../server/utils/db")>();
  const grab = async () => state.db;
  return { ...mod, useDb: grab, useCatalogDb: grab, useVaultDb: grab, useAccountDb: grab };
});
vi.mock("../server/utils/rateLimit", () => ({
  rateLimit: async () => {},
  rateLimitSubject: async () => {},
  useKv: () => ({ getItem: async () => null, setItem: async () => {} }),
}));

function event(url: string, { method = "GET", token, body }: { method?: string; token?: string; body?: unknown } = {}): H3Event {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = url;
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  req.headers = {
    host: "mahonia.test",
    ...(buf ? { "content-type": "application/json", "content-length": String(buf.length) } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  if (buf) req.push(buf);
  req.push(null);
  return createEvent(req, new ServerResponse(req));
}

async function run<T>(handler: (e: H3Event) => unknown, e: H3Event): Promise<{ status: number; body: T }> {
  try {
    return { status: e.node.res.statusCode, body: (await handler(e)) as T };
  } catch (err) {
    return { status: (err as { statusCode?: number }).statusCode ?? 500, body: undefined as T };
  }
}

async function tool(name: string, args: unknown, token?: string) {
  const buf = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const out = (await mcp(event("/mcp", { method: "POST", token, body: buf }))) as {
    result: { structuredContent?: Record<string, unknown>; content: { text: string }[]; isError?: boolean };
  };
  expectResultConforms(name, out.result);
  return { data: out.result.structuredContent ?? {}, text: out.result.content[0]!.text, isError: out.result.isError ?? false };
}

// ---- a fake APNs ----------------------------------------------------------------------

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const sent: ApnsRequest[] = [];
const answers = new Map<string, ApnsResponse>();
const saved = { ...apnsDeps };
const tokenOf = (r: ApnsRequest) => r.path.replace("/3/device/", "");
const payloadOf = (r: ApnsRequest) => JSON.parse(r.body) as { aps: { alert: { title: string; body: string }; sound: string }; shareCode: string; segmentId?: string };

beforeAll(() => {
  apnsDeps.config = () => ({ keyId: "KEY1234567", teamId: "TEAM123456", keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() });
  apnsDeps.transport = async (reqs) => {
    sent.push(...reqs);
    return reqs.map((r) => answers.get(tokenOf(r)) ?? { status: 200 });
  };
  resetApnsTokenCache();
});
afterAll(() => Object.assign(apnsDeps, saved));
beforeEach(() => {
  sent.length = 0;
  answers.clear();
});

// ---- the trip -------------------------------------------------------------------------

type Db = Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
let owner = 0;
let member = 0;
let ownerWrite = "";
let ownerRead = "";
let memberWrite = "";
let strangerWrite = "";
let trip = { shareCode: "", editToken: "", id: 0 };

const OWNER_PHONE = "0".repeat(64);
const MEMBER_PHONE = "1".repeat(64);
const MEMBER_IPAD = "2".repeat(64);
const BUNDLE = "com.yuweiliang.home";
const seg = (id: string, title: string, start: string, extra: Record<string, unknown> = {}) => ({ id, kind: "event", title, start, end: null, from: null, to: null, status: "booked", sortOrder: 0, ...extra });
const PLAN = {
  segments: [
    seg("cook", "做菜课", "2026-12-03T10:00:00+07:00"),
    seg("secret", "惊喜晚餐", "2026-12-04T19:00:00+07:00", { ownerOnly: true, sortOrder: 1 }),
  ],
  docs: [],
  places: [],
};

const register = (token: string, body: Record<string, unknown>) =>
  run<{ ok: boolean }>(pushTokenPost, event("/api/app/push-token", { method: "POST", token, body }));
const phone = (token: string, label: string, env = "production") => ({ token, environment: env, label, bundleId: BUNDLE });
const postOps = (token: string, body: unknown) => run<{ version: number }>(ops, event("/api/app/ops", { method: "POST", token, body }));
const tokensOf = (userId: number) => db.select().from(schema.pushTokens).where(eq(schema.pushTokens.userId, userId));
const planNow = async () => (await getPlanByEditHash(sha256Hex(trip.editToken), db))!;

beforeAll(async () => {
  db = await createTestDb(LISTS_DDL, ACCOUNT_DDL, VAULT_DDL, CATALOG_DDL);
  state.db = db;
  const users = await db.insert(schema.users).values([{ email: "yuwei@example.com" }, { email: "molly@example.com" }, { email: "stranger@example.com" }]).returning();
  [owner, member] = [users[0]!.id, users[1]!.id];
  ownerWrite = (await createAccessToken(db, owner, { scope: "write" }))!.token;
  ownerRead = (await createAccessToken(db, owner, { scope: "read" }))!.token;
  memberWrite = (await createAccessToken(db, member, { scope: "write" }))!.token;
  strangerWrite = (await createAccessToken(db, users[2]!.id, { scope: "write" }))!.token;
  trip = await makeList(db, "曼谷探亲 + 海岛", { data: { folders: [], items: [], plan: PLAN } as never, version: 1 });
  expect(await claimLists(db as never, owner, [trip.editToken])).toBe(1);
  expect(await addListMember(db, owner, trip.shareCode, "molly@example.com")).toBe("added");
});

describe("POST/DELETE /api/app/push-token", () => {
  it("refuses no token, or an unknown one, with 401", async () => {
    expect((await register("", phone(OWNER_PHONE, "心安 · iPhone · AB12"))).status).toBe(401);
    expect((await register("pack_never-issued", phone(OWNER_PHONE, "心安 · iPhone · AB12"))).status).toBe(401);
  });

  it("refuses a malformed body with 400", async () => {
    for (const bad of [
      phone("xyz", "a"),
      phone("ab".repeat(10), "a"),
      phone("a".repeat(201), "a"),
      { ...phone(OWNER_PHONE, "a"), environment: "development" },
      phone(OWNER_PHONE, ""),
      phone(OWNER_PHONE, "x".repeat(61)),
      { ...phone(OWNER_PHONE, "a"), bundleId: "com.example\r\nx-evil: 1" },
      { ...phone(OWNER_PHONE, "a"), bundleId: "a".repeat(201) },
    ])
      expect((await register(ownerRead, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(await tokensOf(owner)).toEqual([]);
  });

  it("stores one row per phone label, the same label replacing its token", async () => {
    expect(await register(ownerRead, phone("F".repeat(64), "心安 · iPhone · AB12", "sandbox"))).toEqual({ status: 200, body: { ok: true } });
    expect((await register(ownerRead, phone(OWNER_PHONE, "心安 · iPhone · AB12"))).status).toBe(200);
    const rows = await tokensOf(owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ token: OWNER_PHONE, environment: "production", bundleId: BUNDLE, label: "心安 · iPhone · AB12" });
    expect((await register(memberWrite, phone(MEMBER_PHONE, "心安 · iPhone · CD34"))).status).toBe(200);
    expect((await register(memberWrite, phone(MEMBER_IPAD, "心安 · iPad · EF56", "sandbox"))).status).toBe(200);
    expect(await tokensOf(member)).toHaveLength(2);
  });

  it("moves a device token to the account now signed in on that phone", async () => {
    const shared = "9".repeat(64);
    await register(strangerWrite, phone(shared, "borrowed"));
    await register(ownerRead, phone(shared, "borrowed"));
    const rows = await db.select().from(schema.pushTokens).where(eq(schema.pushTokens.token, shared));
    expect(rows.map((r) => r.userId)).toEqual([owner]);
    // and DELETE takes it off again; an unknown label is the same ok, no label a 400
    const del = (body: unknown) => run(pushTokenDelete, event("/api/app/push-token", { method: "DELETE", token: ownerRead, body }));
    expect((await del({ label: "borrowed" })).status).toBe(200);
    expect((await db.select().from(schema.pushTokens).where(eq(schema.pushTokens.token, shared)))).toEqual([]);
    expect((await del({ label: "never-registered" })).status).toBe(200);
    expect((await del({})).status).toBe(400);
    expect((await run(pushTokenDelete, event("/api/app/push-token", { method: "DELETE", body: { label: "x" } }))).status).toBe(401);
    expect(await tokensOf(owner)).toHaveLength(1);
  });
});

describe("who hears", () => {
  it("is the trip's people minus the actor; members only when asked", async () => {
    expect(await pushRecipients(db, trip.id, owner)).toEqual([member]);
    expect(await pushRecipients(db, trip.id, member)).toEqual([owner]);
    expect((await pushRecipients(db, trip.id, null)).sort()).toEqual([owner, member].sort());
    expect(await pushRecipients(db, trip.id, null, "members")).toEqual([member]);
  });
});

describe("a plan change through POST /api/app/ops", () => {
  it("pushes the member's phones, not the owner's own, with the trip and the segment", async () => {
    const plan = await planNow();
    plan.segments[0]!.start = "2026-12-03T13:45:00+07:00";
    plan.segments.push(seg("palace", "大皇宫", "2026-12-04T09:00:00+07:00", { sortOrder: 2 }) as never);
    expect((await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "setPlan", plan }] })).status).toBe(200);
    expect(sent.map(tokenOf).sort()).toEqual([MEMBER_PHONE, MEMBER_IPAD].sort());
    expect(sent.find((r) => tokenOf(r) === MEMBER_IPAD)!.host).toBe("api.sandbox.push.apple.com");
    expect(payloadOf(sent[0]!)).toEqual({
      aps: { alert: { title: "曼谷探亲 + 海岛 · 行程有变化", body: "「做菜课」改到 13:45；新加「大皇宫」" }, sound: "default" },
      shareCode: trip.shareCode,
      segmentId: "cook",
    });
  });

  it("sends nothing for an ownerOnly entry, a doc or a note", async () => {
    const plan = await planNow();
    plan.segments.find((s) => s.id === "secret")!.start = "2026-12-05T19:00:00+07:00";
    plan.segments[0]!.note = "带围裙";
    plan.docs.push({ id: "wifi", kind: "other", title: "Wifi", fields: [], sortOrder: 0 });
    expect((await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "setPlan", plan }] })).status).toBe(200);
    expect(sent).toEqual([]);
  });

  it("from a member, pushes the owner and not the member", async () => {
    const plan = await planNow(); // a member sends its own view; the server folds the hidden entries back
    plan.segments = plan.segments.filter((s) => !s.ownerOnly);
    plan.segments.find((s) => s.id === "palace")!.title = "大皇宫 + 玉佛寺";
    expect((await postOps(memberWrite, { shareCode: trip.shareCode, ops: [{ t: "setPlan", plan }] })).status).toBe(200);
    expect(sent.map(tokenOf)).toEqual([OWNER_PHONE]);
    expect(payloadOf(sent[0]!).aps.alert.body).toBe("「大皇宫」改名「大皇宫 + 玉佛寺」");
    expect((await planNow()).segments.some((s) => s.id === "secret")).toBe(true);
  });

  it("forgets a phone APNs calls gone, and keeps the change", async () => {
    answers.set(MEMBER_IPAD, { status: 410, reason: "Unregistered" });
    const plan = await planNow();
    plan.segments[0]!.status = "todo";
    expect((await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "setPlan", plan }] })).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect((await tokensOf(member)).map((r) => r.token)).toEqual([MEMBER_PHONE]);
    expect((await planNow()).segments[0]!.status).toBe("todo");
  });

  it("doesn't fail the write when APNs throws", async () => {
    const transport = apnsDeps.transport;
    apnsDeps.transport = async () => {
      throw new Error("offline");
    };
    const plan = await planNow();
    plan.segments[0]!.status = "booked";
    const r = await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "setPlan", plan }] });
    apnsDeps.transport = transport;
    expect(r.status).toBe(200);
    expect((await planNow()).segments[0]!.status).toBe("booked");
  });
});

describe("the notify op", () => {
  it("lets the owner push the trip's other people, alone or beside a plan change (one push, not two)", async () => {
    const before = (await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "订好了", body: "做菜课订好了，13:45 酒店门口集合", segmentId: "cook" }] }));
    expect(before.status).toBe(200);
    expect(typeof before.body.version).toBe("number");
    expect(sent.map(tokenOf)).toEqual([MEMBER_PHONE]);
    expect(payloadOf(sent[0]!)).toMatchObject({ aps: { alert: { title: "订好了", body: "做菜课订好了，13:45 酒店门口集合" } }, shareCode: trip.shareCode, segmentId: "cook" });

    sent.length = 0;
    const plan = await planNow();
    plan.segments[0]!.start = "2026-12-03T14:00:00+07:00";
    const both = await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "setPlan", plan }, { t: "notify", title: "集合时间改了", body: "14:00" }] });
    expect(both.body.version).toBe(before.body.version + 1);
    expect(sent.map((r) => payloadOf(r).aps.alert.title)).toEqual(["集合时间改了"]);
  });

  it("never names an ownerOnly segment", async () => {
    await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "惊喜", body: "…", segmentId: "secret" }] });
    expect(payloadOf(sent[0]!)).not.toHaveProperty("segmentId");
  });

  it("is the owner's: a member's is a 403, a bad one a 400, and neither sends", async () => {
    expect((await postOps(memberWrite, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "hi", body: "hi" }] })).status).toBe(403);
    expect((await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "", body: "hi" }] })).status).toBe(400);
    expect((await postOps(ownerWrite, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "x".repeat(61), body: "hi" }] })).status).toBe(400);
    expect((await postOps(ownerRead, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "hi", body: "hi" }] })).status).toBe(403);
    expect((await postOps(strangerWrite, { shareCode: trip.shareCode, ops: [{ t: "notify", title: "hi", body: "hi" }] })).status).toBe(404);
    expect(sent).toEqual([]);
  });
});

describe("MCP", () => {
  it("set_plan and remove_plan_items push the trip's other people", async () => {
    const r = await tool("set_plan", { share_code: trip.shareCode, segments: [{ kind: "event", title: "夜市", start: "2026-12-03T19:00:00+07:00" }] }, ownerWrite);
    expect(r.isError, r.text).toBe(false);
    expect(sent.map(tokenOf)).toEqual([MEMBER_PHONE]);
    expect(payloadOf(sent[0]!).aps.alert.body).toBe("新加「夜市」");
    const id = (r.data.created as { id: string }[])[0]!.id;
    sent.length = 0;
    expect((await tool("remove_plan_items", { share_code: trip.shareCode, ids: [id] }, ownerWrite)).isError).toBe(false);
    expect(payloadOf(sent[0]!).aps.alert.body).toBe("去掉「夜市」");
    expect(payloadOf(sent[0]!)).not.toHaveProperty("segmentId");
  });

  it("set_plan with only a doc pushes nobody", async () => {
    expect((await tool("set_plan", { share_code: trip.shareCode, docs: [{ kind: "other", title: "Hotel wifi" }] }, ownerWrite)).isError).toBe(false);
    expect(sent).toEqual([]);
  });

  it("notify_trip sends for the owner's write token only", async () => {
    const ok = await tool("notify_trip", { share_code: trip.shareCode, title: "订好了", body: "船票订好了", to: "members" }, ownerWrite);
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.data).toEqual({ recipients: 1, delivered: 1 });
    expect(sent.map(tokenOf)).toEqual([MEMBER_PHONE]);
    sent.length = 0;
    expect((await tool("notify_trip", { share_code: trip.shareCode, title: "x", body: "y" }, ownerRead)).isError).toBe(true);
    expect((await tool("notify_trip", { share_code: trip.shareCode, title: "x", body: "y" }, memberWrite)).isError).toBe(true);
    expect((await tool("notify_trip", { share_code: trip.shareCode, title: "x", body: "y" })).isError).toBe(true);
    expect((await tool("notify_trip", { share_code: trip.shareCode, title: "x", body: "y", to: "everyone" }, ownerWrite)).isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("account deletion", () => {
  it("drops the account's phones", async () => {
    expect(await tokensOf(member)).not.toEqual([]);
    await deleteAccount(db as never, member);
    expect(await tokensOf(member)).toEqual([]);
  });
});
