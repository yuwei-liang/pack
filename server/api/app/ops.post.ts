import { createError, defineEventHandler } from "h3";
import { parseAppOps, requireAppAccess } from "../../utils/appSync";
import { appListAccess, opsForRole } from "../../utils/listMembers";
import { notFound, readJsonBodyCapped } from "../../utils/http";
import { applyOpsByEditHash, getPlanByEditHash, versionByEditHash } from "../../utils/listRepo";
import { deferPush, parseNotice, pushNotice, pushPlanChange, type NotifyOp } from "../../utils/push";
import { rateLimitSubject } from "../../utils/rateLimit";

// POST /api/app/ops — the general write door: an access token acting as its owner on
// a list the account has CLAIMED, with any op the editor itself sends (shared/ops.ts).
// Write-scope token only (a read token is a 403). See appSync.ts for the model.
//
//   body:  { shareCode, ops: Op[] }   1..500 ops, each { t: <known op type>, ... }
//   reply: { version }   the list's version after the batch landed
//
// The ops go through applyOpsByEditHash with the list row's edit hash, exactly as a
// web edit's do (mutate.post.ts): versions, merge-on-conflict, recovery snapshots,
// change summaries and setPlan normalisation all behave the same. An op naming a row
// the list doesn't hold is skipped by the reducer, as it is for the editor. An unknown
// op type, a non-object op or a batch outside 1..500 fails the whole batch with a 400
// (never sliced). A list this account hasn't claimed, or one deleted, is the same 404
// as a code that never existed.
//
// Lifecycle actions — delete, publish, rotate the edit link, restore a snapshot,
// claim — are not ops and are not reachable here.
//
// PUSHES (server/utils/push.ts). A batch with a setPlan that adds, removes, moves,
// renames, re-statuses or re-places a segment members can see sends the trip's other
// people one push summing it up, after the batch has landed. One more op rides this
// door without being a list change: { t: "notify", title, body, segmentId? }, the
// OWNER's explicit push to the trip's other people (a member's is a 403), on its own
// tight budget. It is taken out of the batch before the reducer sees it, and a batch
// that carries one sends no automatic plan push (the owner already said it). A batch
// of notify ops alone changes nothing and answers the list's current version.
export default defineEventHandler(async (event) => {
  const { db, userId } = await requireAppAccess(event, "write", "app-ops");
  // the editor's own body cap (mutate.post.ts); 500 ops sit well inside it
  const body = await readJsonBodyCapped<{ shareCode?: unknown; ops?: unknown }>(event, 512_000);
  const shareCode = typeof body?.shareCode === "string" ? body.shareCode : "";
  if (!shareCode) throw createError({ statusCode: 400, statusMessage: "shareCode required" });
  const split = splitNotices(body?.ops);
  if (typeof split === "string") throw createError({ statusCode: 400, statusMessage: split });
  const ops = split.rest.length ? parseAppOps(split.rest) : [];
  if (typeof ops === "string") throw createError({ statusCode: 400, statusMessage: ops });
  // the owner's claim or a membership the owner gave (listMembers.ts)
  const access = await appListAccess(db, userId, shareCode);
  if (!access) throw notFound();
  const { hash } = access;
  if (split.notices.length) {
    if (access.role !== "owner") throw createError({ statusCode: 403, statusMessage: "Only the trip's owner can notify its people" });
    for (let i = 0; i < split.notices.length; i++) await rateLimitSubject("push-notify", `app:${userId}`);
  }
  const touchesPlan = ops.some((o) => o.t === "setPlan");
  const before = touchesPlan ? await getPlanByEditHash(hash, db) : undefined;
  let version: number | null;
  if (ops.length) {
    const snapshot = await applyOpsByEditHash(hash, await opsForRole(access.role, hash, ops), db);
    if (!snapshot) throw notFound();
    version = snapshot.version;
  } else {
    version = await versionByEditHash(hash);
    if (version == null) throw notFound();
  }
  if (split.notices.length || touchesPlan) {
    await deferPush(event, async () => {
      const after = await getPlanByEditHash(hash, db);
      if (split.notices.length) for (const n of split.notices) await pushNotice(db, hash, n, userId, "all", after);
      else await pushPlanChange(db, hash, before, after, userId);
    });
  }
  return { version };
});

/** The batch's notify ops, validated, and the rest of it as sent; or why not. */
function splitNotices(raw: unknown): { notices: Omit<NotifyOp, "t">[]; rest: unknown[] } | string {
  if (!Array.isArray(raw) || raw.length < 1) return "ops must be a non-empty array";
  const notices: Omit<NotifyOp, "t">[] = [];
  const rest: unknown[] = [];
  for (const [i, op] of raw.entries()) {
    if (op && typeof op === "object" && (op as { t?: unknown }).t === "notify") {
      const n = parseNotice(op as Record<string, unknown>);
      if (typeof n === "string") return `ops[${i}]: ${n}`;
      notices.push(n);
    } else rest.push(op);
  }
  if (notices.length > 3) return "At most 3 notify ops per request";
  return { notices, rest };
}
