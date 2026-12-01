import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apnsConfigFromEnv,
  apnsDeps,
  apnsJwt,
  apnsRequests,
  isGoneToken,
  providerToken,
  resetApnsTokenCache,
  sendApns,
  type ApnsConfig,
  type ApnsRequest,
  type PushPayload,
} from "../server/utils/apns";

// The APNs sender, with a throwaway P-256 key and a fake transport: nothing here
// reaches Apple. Pinned: the provider token's shape and signature, its reuse, the
// request Apple wants (host per environment, topic, push type, priority), and that a
// token APNs calls gone is reported as gone.

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const CFG: ApnsConfig = { keyId: "KEY1234567", teamId: "TEAM123456", keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
const PAYLOAD: PushPayload = { aps: { alert: { title: "曼谷 · 行程有变化", body: "「做菜课」改到 13:45" }, sound: "default" }, shareCode: "abc123", segmentId: "cook" };
const HEX = "a".repeat(64);

const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

const saved = { ...apnsDeps };
beforeEach(() => resetApnsTokenCache());
afterEach(() => Object.assign(apnsDeps, saved));

describe("provider token", () => {
  it("is an ES256 JWT with kid and iss, signed raw r||s", () => {
    const now = Date.UTC(2026, 11, 1, 12);
    const jwt = apnsJwt(CFG, now);
    const [h, c, s] = jwt.split(".");
    expect(json(h!)).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(json(c!)).toEqual({ iss: "TEAM123456", iat: now / 1000 });
    const sig = Buffer.from(s!, "base64url");
    expect(sig.length).toBe(64);
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig)).toBe(true);
  });

  it("is reused for 50 minutes, then minted again", () => {
    const t0 = Date.UTC(2026, 11, 1, 12);
    const a = providerToken(CFG, t0);
    expect(providerToken(CFG, t0 + 49 * 60_000)).toBe(a);
    expect(providerToken(CFG, t0 + 51 * 60_000)).not.toBe(a);
  });
});

describe("config", () => {
  it("needs all three env vars, and reads a PEM with literal \\n", () => {
    expect(apnsConfigFromEnv({ APNS_KEY_ID: "K", APNS_TEAM_ID: "T" })).toBeNull();
    const oneLine = CFG.keyPem.trim().replace(/\n/g, "\\n");
    const cfg = apnsConfigFromEnv({ APNS_KEY_ID: "K", APNS_TEAM_ID: "T", APNS_KEY_P8: oneLine })!;
    expect(cfg.keyPem).toBe(CFG.keyPem.trim());
    expect(() => apnsJwt(cfg, Date.now())).not.toThrow();
  });
});

describe("requests", () => {
  it("go to the environment's host with the headers APNs wants", () => {
    const reqs = apnsRequests(CFG, [
      { token: HEX, environment: "production", bundleId: "com.yuweiliang.home" },
      { token: "b".repeat(64), environment: "sandbox", bundleId: "com.yuweiliang.home" },
    ], PAYLOAD);
    expect(reqs.map((r) => r.host)).toEqual(["api.push.apple.com", "api.sandbox.push.apple.com"]);
    expect(reqs[0]!.path).toBe(`/3/device/${HEX}`);
    expect(reqs[0]!.headers).toMatchObject({ "apns-topic": "com.yuweiliang.home", "apns-push-type": "alert", "apns-priority": "10" });
    expect(reqs[0]!.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.parse(reqs[0]!.body)).toEqual(PAYLOAD);
  });
});

describe("sendApns", () => {
  it("reports 410, BadDeviceToken and Unregistered as gone, and nothing else", async () => {
    const seen: ApnsRequest[] = [];
    apnsDeps.config = () => CFG;
    apnsDeps.transport = async (reqs) => {
      seen.push(...reqs);
      return [{ status: 200 }, { status: 410, reason: "Unregistered" }, { status: 400, reason: "BadDeviceToken" }, { status: 429, reason: "TooManyRequests" }];
    };
    const targets = ["1", "2", "3", "4"].map((d) => ({ token: d.repeat(64), environment: "production" as const, bundleId: "com.yuweiliang.home" }));
    const out = await sendApns(targets, PAYLOAD);
    expect(seen).toHaveLength(4);
    expect(out.map((r) => [r.status, r.gone])).toEqual([[200, false], [410, true], [400, true], [429, false]]);
    expect(isGoneToken({ status: 400, reason: "Unregistered" })).toBe(true);
  });

  it("is a no-op that logs once when APNs isn't configured", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const transport = vi.fn();
    apnsDeps.config = () => null;
    apnsDeps.transport = transport;
    const t = [{ token: HEX, environment: "production" as const, bundleId: "x.y" }];
    expect(await sendApns(t, PAYLOAD)).toEqual([]);
    expect(await sendApns(t, PAYLOAD)).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    info.mockRestore();
  });

  it("never throws: a transport that does is a status-0 result per target", async () => {
    apnsDeps.config = () => CFG;
    apnsDeps.transport = async () => {
      throw new Error("offline");
    };
    const out = await sendApns([{ token: HEX, environment: "sandbox", bundleId: "x.y" }], PAYLOAD);
    expect(out).toEqual([{ token: HEX, status: 0, reason: "TransportError", gone: false }]);
  });
});
