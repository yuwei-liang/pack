// Apple Push Notification service: the sender. Token-based auth (a .p8 signing key,
// not a certificate) over HTTP/2, as Apple's "Sending notification requests to APNs"
// describes it:
//
//   - a provider token is an ES256 JWT, header { alg: "ES256", kid: <key id> }, claims
//     { iss: <team id>, iat: <seconds> }. Apple refuses one older than an hour and
//     refuses one refreshed more often than every 20 minutes, so it is minted once and
//     reused for 50 minutes (TOKEN_TTL_MS);
//   - POST https://<host>/3/device/<device token>, host api.push.apple.com for an app
//     built for production (TestFlight, the App Store) and api.sandbox.push.apple.com
//     for one run from Xcode; the phone tells us which (push_tokens.environment);
//   - headers apns-topic (the app's bundle id), apns-push-type: alert, apns-priority: 10.
//
// Config comes from three env vars: APNS_KEY_ID, APNS_TEAM_ID and APNS_KEY_P8 (the .p8
// file's PEM text, newlines as they are or as literal "\n"). Without all three, sending
// is a no-op that logs once, so a deployment without push keeps working.
//
// The network is behind `apnsDeps.transport`, swapped out by the tests; nothing here
// is a secret by itself, and nothing here logs a key or a device token.

import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";

export type ApnsEnvironment = "production" | "sandbox";

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  /** the .p8's PEM text */
  keyPem: string;
}

export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  production: "api.push.apple.com",
  sandbox: "api.sandbox.push.apple.com",
};

/** one request to APNs, as the transport sends it */
export interface ApnsRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/** what APNs answered: the HTTP status, and on a refusal the `reason` from its body */
export interface ApnsResponse {
  status: number;
  reason?: string;
}

/** sends a batch, answering one response per request in the same order */
export type ApnsTransport = (requests: ApnsRequest[]) => Promise<ApnsResponse[]>;

export interface ApnsTarget {
  token: string;
  environment: ApnsEnvironment;
  bundleId: string;
}

export interface ApnsResult extends ApnsResponse {
  token: string;
  /** APNs says this token will never be delivered to again: forget it */
  gone: boolean;
}

/** what the app reads: aps.alert, plus the trip to open on a tap */
export interface PushPayload {
  aps: { alert: { title: string; body: string }; sound: "default" };
  shareCode: string;
  segmentId?: string;
}

const TOKEN_TTL_MS = 50 * 60_000;
const REQUEST_TIMEOUT_MS = 5_000;

export function apnsConfigFromEnv(env: Record<string, string | undefined> = process.env): ApnsConfig | null {
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  const keyPem = env.APNS_KEY_P8?.replace(/\\n/g, "\n").trim();
  return keyId && teamId && keyPem ? { keyId, teamId, keyPem } : null;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** An ES256 provider token. `key` may be given parsed, which the cache does. */
export function apnsJwt(cfg: ApnsConfig, nowMs: number, key: KeyObject = createPrivateKey(cfg.keyPem)): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: cfg.keyId }));
  const claims = b64url(JSON.stringify({ iss: cfg.teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${header}.${claims}`;
  // JOSE wants the raw r||s signature, not DER
  const sig = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

let cached: { id: string; jwt: string; at: number } | null = null;

/** The provider token, minted at most every 50 minutes per key. */
export function providerToken(cfg: ApnsConfig, nowMs = Date.now()): string {
  const id = `${cfg.teamId}:${cfg.keyId}`;
  if (cached && cached.id === id && nowMs - cached.at < TOKEN_TTL_MS) return cached.jwt;
  cached = { id, jwt: apnsJwt(cfg, nowMs), at: nowMs };
  return cached.jwt;
}

/** for tests: forget the cached provider token */
export function resetApnsTokenCache(): void {
  cached = null;
}

/** 410, or a 400 saying the token is no good: never send to it again */
export function isGoneToken(r: ApnsResponse): boolean {
  return r.status === 410 || r.reason === "Unregistered" || r.reason === "BadDeviceToken";
}

/** The default transport: one HTTP/2 session per host per batch, closed after it. */
export const http2Transport: ApnsTransport = async (requests) => {
  const sessions = new Map<string, ClientHttp2Session>();
  const session = (host: string) => {
    let s = sessions.get(host);
    if (!s) {
      s = connect(`https://${host}`);
      s.on("error", () => {}); // each stream reports its own failure below
      sessions.set(host, s);
    }
    return s;
  };
  try {
    return await Promise.all(
      requests.map(
        (r) =>
          new Promise<ApnsResponse>((resolve) => {
            let status = 0;
            let data = "";
            const stream = session(r.host).request({ ":method": "POST", ":path": r.path, ...r.headers });
            stream.setTimeout(REQUEST_TIMEOUT_MS, () => stream.close());
            stream.setEncoding("utf8");
            stream.on("response", (h) => (status = Number(h[":status"]) || 0));
            stream.on("data", (c: string) => (data += c));
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              let reason: string | undefined;
              try {
                reason = data ? ((JSON.parse(data) as { reason?: string }).reason ?? undefined) : undefined;
              } catch {
                reason = undefined;
              }
              if (!status) reason ??= "TransportError"; // closed or timed out before an answer
              resolve(reason ? { status, reason } : { status });
            };
            stream.on("end", done);
            stream.on("close", done);
            stream.on("error", done);
            stream.end(r.body);
          }),
      ),
    );
  } finally {
    for (const s of sessions.values()) s.close();
  }
};

/** What sending reaches for, as a seam: the tests put a fake transport and a config
 *  with a throwaway key here, so nothing reaches the network. */
export const apnsDeps: { transport: ApnsTransport; config: () => ApnsConfig | null } = {
  transport: http2Transport,
  config: () => apnsConfigFromEnv(),
};

let warnedUnconfigured = false;

/** The requests a payload makes for a set of targets. */
export function apnsRequests(cfg: ApnsConfig, targets: ApnsTarget[], payload: PushPayload, nowMs = Date.now()): ApnsRequest[] {
  const auth = `bearer ${providerToken(cfg, nowMs)}`;
  const body = JSON.stringify(payload);
  return targets.map((t) => ({
    host: APNS_HOSTS[t.environment],
    path: `/3/device/${t.token}`,
    headers: {
      authorization: auth,
      "apns-topic": t.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    },
    body,
  }));
}

/**
 * Send one payload to every target. Answers one result per target (empty when APNs
 * isn't configured, after a single log line). Never throws: a transport failure is a
 * result with status 0.
 */
export async function sendApns(targets: ApnsTarget[], payload: PushPayload): Promise<ApnsResult[]> {
  if (!targets.length) return [];
  const cfg = apnsDeps.config();
  if (!cfg) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.info("[push] APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_P8 not set; push notifications are off");
    }
    return [];
  }
  let responses: ApnsResponse[];
  try {
    responses = await apnsDeps.transport(apnsRequests(cfg, targets, payload));
  } catch {
    responses = targets.map(() => ({ status: 0, reason: "TransportError" }));
  }
  return targets.map((t, i) => {
    const r = responses[i] ?? { status: 0, reason: "TransportError" };
    return { ...r, token: t.token, gone: isGoneToken(r) };
  });
}
