import { createError, defineEventHandler } from "h3";
import { requireAppAccess } from "../../utils/appSync";
import { readJsonBodyCapped } from "../../utils/http";
import { parsePushLabel, removePushToken } from "../../utils/push";

// DELETE /api/app/push-token — the app turns pushes off for this phone.
//
//   body:  { label: "心安 · iPhone · AB12" }
//   reply: { ok: true }   also when the phone had no token here: the outcome is the same
export default defineEventHandler(async (event) => {
  const { db, userId } = await requireAppAccess(event, "read", "app-push-token");
  const label = parsePushLabel(await readJsonBodyCapped(event, 4_000));
  if (!label) throw createError({ statusCode: 400, statusMessage: "label required" });
  await removePushToken(db, userId, label);
  return { ok: true as const };
});
