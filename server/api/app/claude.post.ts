import { createError, defineEventHandler } from "h3";
import { requireAppAccess } from "../../utils/appSync";
import { accountEmail, claudeConfig, claudeDeps, parseClaudeRequest, upstreamStatus } from "../../utils/claudeProxy";
import { readJsonBodyCapped } from "../../utils/http";

// POST /api/app/claude — the app (心安) asks Claude through Pack, on the owner's key,
// so a family phone needs no key of its own (问 Claude, receipt reading, Thai translation).
//
//   body:  { system?, messages: [{ role, content }], max_tokens, output_config? }
//          (the Messages API shape; anything else is dropped, the model is fixed)
//   reply: the Messages API response, unchanged
//
// Only accounts in CLAUDE_PROXY_EMAILS (403 for anyone else); 503 while ANTHROPIC_API_KEY
// is unset. See server/utils/claudeProxy.ts.
export default defineEventHandler(async (event) => {
  const { db, userId } = await requireAppAccess(event, "read", "app-claude");
  const cfg = claudeConfig();
  if (!cfg.apiKey) throw createError({ statusCode: 503, statusMessage: "Claude through Pack is off" });
  const email = await accountEmail(db, userId);
  if (!email || !cfg.emails.has(email))
    throw createError({ statusCode: 403, statusMessage: "This account can't use Claude through Pack" });
  const req = parseClaudeRequest(await readJsonBodyCapped(event, 4_000_000));
  if (typeof req === "string") throw createError({ statusCode: 400, statusMessage: req });
  try {
    return await claudeDeps.create(cfg.apiKey, req);
  } catch (err) {
    const { status, message } = upstreamStatus(err);
    console.warn(`[claude] user ${userId}: ${message}`);
    throw createError({ statusCode: status, statusMessage: message });
  }
});
