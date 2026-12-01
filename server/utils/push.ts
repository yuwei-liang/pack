// Push notifications to the app (心安): the phones an account registered, who on a trip
// hears about what, and the two things that send.
//
// WHERE: POST /api/app/push-token stores a phone's APNs device token under the account
// of the access token that sent it, one row per phone label (push_tokens). A token is
// an address, not a credential; it is still the account's data, so account deletion
// drops it and "sign out everywhere" does too (a phone an intruder registered would
// otherwise keep receiving the trips).
//
// WHO: a trip's people are its owners (accounts holding a claim) and its members
// (listMembers.ts). Every push goes to them minus the account that caused it.
//
// WHAT:
//   - a plan change (setPlan through the app's ops door, MCP set_plan and
//     remove_plan_items) pushes one message per request when a member-visible segment
//     was added, removed, moved, renamed, re-statused or re-placed (planChanges.ts);
//   - an explicit notice: the app's {t:"notify"} op and the MCP notify_trip tool, the
//     owner's "订好了 / 集合时间改了", rate-limited.
//
// A push never fails the write that caused it: the change has landed before anything
// is sent, and a send that throws is logged and dropped (deferPush).

import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { H3Event } from "h3";
import { listClaims, listMembers, lists, pushTokens } from "../db/schema";
import { memberPlan, type TripPlan } from "../../shared/plan";
import { tidyText } from "../../shared/tidyText";
import type { Db } from "./db";
import { sendApns, type ApnsEnvironment, type ApnsTarget, type PushPayload } from "./apns";
import { clip, planChangeMessage, segmentChanges, type PushText } from "./planChanges";

// ---- the phones ---------------------------------------------------------------------

export const PUSH_LABEL_MAX = 60;
export const PUSH_BUNDLE_MAX = 200;
/** phones per account; registering one more forgets the one heard from longest ago */
export const PUSH_TOKENS_MAX = 10;

export interface PushRegistration {
  token: string;
  environment: ApnsEnvironment;
  label: string;
  bundleId: string;
}

/** The body of POST /api/app/push-token, validated, or the sentence saying why not. */
export function parsePushRegistration(raw: unknown): PushRegistration | string {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!r) return "body must be an object";
  const { token, environment, label, bundleId } = r;
  if (typeof token !== "string" || !/^[0-9a-fA-F]{32,200}$/.test(token)) return "token must be 32-200 hex characters";
  if (environment !== "production" && environment !== "sandbox") return 'environment must be "production" or "sandbox"';
  const lbl = typeof label === "string" ? label.trim() : "";
  if (!lbl || [...lbl].length > PUSH_LABEL_MAX) return `label must be 1-${PUSH_LABEL_MAX} characters`;
  // it becomes the apns-topic header, so a bundle id's own alphabet and nothing else
  if (typeof bundleId !== "string" || bundleId.length > PUSH_BUNDLE_MAX || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundleId))
    return `bundleId must be a bundle identifier of at most ${PUSH_BUNDLE_MAX} characters`;
  return { token: token.toLowerCase(), environment, label: lbl, bundleId };
}

/** The phone's label out of a DELETE body, or null. */
export function parsePushLabel(raw: unknown): string | null {
  const label = raw && typeof raw === "object" ? (raw as { label?: unknown }).label : undefined;
  const lbl = typeof label === "string" ? label.trim() : "";
  return lbl && [...lbl].length <= PUSH_LABEL_MAX ? lbl : null;
}

/**
 * Store this phone's token, replacing the one the same label held. The same device
 * token under any other row (another account signed in on this phone before, or the
 * phone renamed) is dropped, so a phone hears only the account it is signed in to now.
 */
export async function upsertPushToken(db: Db, userId: number, reg: PushRegistration): Promise<void> {
  const now = new Date();
  await db
    .delete(pushTokens)
    .where(and(eq(pushTokens.token, reg.token), or(ne(pushTokens.userId, userId), ne(pushTokens.label, reg.label))));
  await db
    .insert(pushTokens)
    .values({ userId, label: reg.label, token: reg.token, environment: reg.environment, bundleId: reg.bundleId, updatedAt: now })
    .onConflictDoUpdate({
      target: [pushTokens.userId, pushTokens.label],
      set: { token: reg.token, environment: reg.environment, bundleId: reg.bundleId, updatedAt: now },
    });
  const rows = await db
    .select({ id: pushTokens.id })
    .from(pushTokens)
    .where(eq(pushTokens.userId, userId))
    .orderBy(desc(pushTokens.updatedAt), desc(pushTokens.id));
  const extra = rows.slice(PUSH_TOKENS_MAX).map((r) => r.id);
  if (extra.length) await db.delete(pushTokens).where(inArray(pushTokens.id, extra));
}

/** Forget one phone. false when the account had no phone by that label. */
export async function removePushToken(db: Db, userId: number, label: string): Promise<boolean> {
  const gone = await db
    .delete(pushTokens)
    .where(and(eq(pushTokens.userId, userId), eq(pushTokens.label, label)))
    .returning();
  return gone.length > 0;
}

/** Forget every phone of the account: sign out everywhere, account deletion. */
export async function removeAllPushTokens(db: Db, userId: number): Promise<number> {
  const gone = await db.delete(pushTokens).where(eq(pushTokens.userId, userId)).returning();
  return gone.length;
}

/** The account's phones for its takeout: labels and dates, not the device tokens. */
export async function listPushDevices(db: Db, userId: number) {
  const rows = await db.select().from(pushTokens).where(eq(pushTokens.userId, userId)).orderBy(pushTokens.createdAt);
  return rows.map((r) => ({
    label: r.label,
    environment: r.environment,
    bundleId: r.bundleId,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
  }));
}

// ---- who hears ----------------------------------------------------------------------

export type PushAudience = "members" | "all";

/** The trip's people: owners (claims) and members, each once (an owner wins). */
export async function tripPeople(db: Db, listId: number): Promise<{ owners: number[]; members: number[] }> {
  const [claims, members] = await Promise.all([
    db.select({ userId: listClaims.userId }).from(listClaims).where(eq(listClaims.listId, listId)),
    db.select({ userId: listMembers.userId }).from(listMembers).where(eq(listMembers.listId, listId)),
  ]);
  const owners = [...new Set(claims.map((c) => c.userId))];
  const own = new Set(owners);
  return { owners, members: [...new Set(members.map((m) => m.userId))].filter((u) => !own.has(u)) };
}

/** Who a push goes to: `all` the trip's people, `members` its members only; never the actor. */
export async function pushRecipients(db: Db, listId: number, actorUserId: number | null, to: PushAudience = "all"): Promise<number[]> {
  const { owners, members } = await tripPeople(db, listId);
  return (to === "members" ? members : [...owners, ...members]).filter((u) => u !== actorUserId);
}

async function targetsFor(db: Db, userIds: number[]): Promise<ApnsTarget[]> {
  if (!userIds.length) return [];
  const rows = await db.select().from(pushTokens).where(inArray(pushTokens.userId, userIds));
  return rows.flatMap((r) =>
    r.environment === "production" || r.environment === "sandbox" ? [{ token: r.token, environment: r.environment, bundleId: r.bundleId }] : [],
  );
}

export interface PushOutcome {
  /** accounts it was for */
  recipients: number;
  /** phones APNs accepted it for */
  delivered: number;
}

/** Send a push to these accounts' phones, and forget each token APNs says is gone. */
export async function pushToUsers(db: Db, userIds: number[], shareCode: string, text: PushText): Promise<PushOutcome> {
  const targets = await targetsFor(db, userIds);
  const payload: PushPayload = {
    aps: { alert: { title: text.title, body: text.body }, sound: "default" },
    shareCode,
    ...(text.segmentId ? { segmentId: text.segmentId } : {}),
  };
  const results = await sendApns(targets, payload);
  const gone = results.filter((r) => r.gone).map((r) => r.token);
  if (gone.length) await db.delete(pushTokens).where(inArray(pushTokens.token, gone));
  return { recipients: userIds.length, delivered: results.filter((r) => r.status === 200).length };
}

interface TripRow {
  id: number;
  shareCode: string;
  title: string;
}

async function tripByEditHash(db: Db, hash: string): Promise<TripRow | null> {
  const rows = await db
    .select({ id: lists.id, shareCode: lists.shareCode, title: lists.title })
    .from(lists)
    .where(and(eq(lists.editTokenHash, hash), eq(lists.status, "active"), isNull(lists.deletedAt)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * The push for a plan change, sent: null when nothing meaningful changed (or the list
 * is gone); otherwise what went out. Callers wrap it in deferPush.
 */
export async function pushPlanChange(
  db: Db,
  hash: string,
  before: TripPlan | undefined | null,
  after: TripPlan | undefined | null,
  actorUserId: number | null,
): Promise<(PushOutcome & PushText) | null> {
  const changes = segmentChanges(before, after);
  if (!changes.length) return null;
  const trip = await tripByEditHash(db, hash);
  if (!trip) return null;
  const text = planChangeMessage(trip.title, changes);
  if (!text) return null;
  const to = await pushRecipients(db, trip.id, actorUserId, "all");
  if (!to.length) return { recipients: 0, delivered: 0, ...text };
  return { ...(await pushToUsers(db, to, trip.shareCode, text)), ...text };
}

// ---- the explicit notice --------------------------------------------------------------

export const NOTIFY_TITLE_MAX = 60;
export const NOTIFY_BODY_MAX = 300;

/** The app's notify op: not a list change, so it is not in shared/ops.ts's Op union
 *  and never reaches the reducer; POST /api/app/ops takes it out of the batch first. */
export interface NotifyOp {
  t: "notify";
  title: string;
  body: string;
  segmentId?: string;
}

/** A notice's text, validated and tidied, or the sentence saying why not. */
export function parseNotice(raw: { title?: unknown; body?: unknown; segmentId?: unknown }): Omit<NotifyOp, "t"> | string {
  const title = typeof raw.title === "string" ? tidyText(raw.title) : "";
  const body = typeof raw.body === "string" ? raw.body.replace(/\r\n?/g, "\n").trim() : "";
  if (!title || [...title].length > NOTIFY_TITLE_MAX) return `title must be 1-${NOTIFY_TITLE_MAX} characters`;
  if (!body || [...body].length > NOTIFY_BODY_MAX) return `body must be 1-${NOTIFY_BODY_MAX} characters`;
  if (raw.segmentId != null && (typeof raw.segmentId !== "string" || !raw.segmentId || raw.segmentId.length > 128))
    return "segmentId must be a plan segment id";
  return typeof raw.segmentId === "string" ? { title, body, segmentId: raw.segmentId } : { title, body };
}

/**
 * A notice to the trip's people (minus the sender). A segmentId that names no segment
 * a member can see is dropped rather than sent: a tap must never open, or name, an
 * ownerOnly entry on a member's phone.
 */
export async function pushNotice(
  db: Db,
  hash: string,
  notice: Omit<NotifyOp, "t">,
  actorUserId: number | null,
  to: PushAudience = "all",
  plan?: TripPlan | null,
): Promise<PushOutcome | null> {
  const trip = await tripByEditHash(db, hash);
  if (!trip) return null;
  const visible = notice.segmentId != null && (memberPlan(plan ?? undefined)?.segments ?? []).some((s) => s.id === notice.segmentId);
  const text: PushText = {
    title: clip(notice.title, NOTIFY_TITLE_MAX),
    body: clip(notice.body, NOTIFY_BODY_MAX),
    ...(visible ? { segmentId: notice.segmentId } : {}),
  };
  const recipients = await pushRecipients(db, trip.id, actorUserId, to);
  if (!recipients.length) return { recipients: 0, delivered: 0 };
  return pushToUsers(db, recipients, trip.shareCode, text);
}

// ---- after the response is decided ------------------------------------------------------

/** how long a request waits on a push when the platform can't keep it running after */
export const PUSH_WAIT_MS = 2_500;

type WaitUntil = (p: Promise<unknown>) => void;

/** The platform's waitUntil, when there is one: a runtime that hands Nitro its own
 *  (event.context.waitUntil), or Vercel's request context, which is what
 *  `@vercel/functions`' waitUntil reads. Nitro's bare event.waitUntil on the Node
 *  preset only collects promises, so it does not count. */
function platformWaitUntil(event: H3Event): WaitUntil | null {
  const fromContext = (event.context as { waitUntil?: unknown }).waitUntil;
  if (typeof fromContext === "function") return fromContext as WaitUntil;
  const vercel = (globalThis as Record<symbol, { get?: () => { waitUntil?: unknown } | undefined } | undefined>)[
    Symbol.for("@vercel/request-context")
  ];
  const wu = vercel?.get?.()?.waitUntil;
  return typeof wu === "function" ? (wu as WaitUntil) : null;
}

/**
 * Run a push without letting it fail, or hold up for long, the request that caused it.
 * Handed to the platform's waitUntil where there is one; otherwise awaited for at most
 * PUSH_WAIT_MS, and whatever is still in flight after that finishes if it can.
 */
export async function deferPush(event: H3Event, work: () => Promise<unknown>): Promise<void> {
  const safe = Promise.resolve()
    .then(work)
    .catch((err: unknown) => console.warn("[push] send failed:", err instanceof Error ? err.message : err));
  const wu = platformWaitUntil(event);
  if (wu) {
    wu(safe);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([safe, new Promise<void>((r) => (timer = setTimeout(r, PUSH_WAIT_MS)))]);
  clearTimeout(timer);
}
