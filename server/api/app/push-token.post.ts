import { createError, defineEventHandler } from "h3";
import { requireAppAccess } from "../../utils/appSync";
import { readJsonBodyCapped } from "../../utils/http";
import { parsePushRegistration, upsertPushToken } from "../../utils/push";

// POST /api/app/push-token — the app (心安) registers this phone for push notifications.
// Any live access token of the account (read or write): a phone that may read a trip
// may hear about it.
//
//   body:  { token: "<hex APNs device token>", environment: "production" | "sandbox",
//            label: "心安 · iPhone · AB12", bundleId: "com.yuweiliang.home" }
//   reply: { ok: true }
//
// One row per (account, label): the same phone registering again replaces its
// previous token. See server/utils/push.ts.
export default defineEventHandler(async (event) => {
  const { db, userId } = await requireAppAccess(event, "read", "app-push-token");
  const reg = parsePushRegistration(await readJsonBodyCapped(event, 4_000));
  if (typeof reg === "string") throw createError({ statusCode: 400, statusMessage: reg });
  await upsertPushToken(db, userId, reg);
  return { ok: true as const };
});
