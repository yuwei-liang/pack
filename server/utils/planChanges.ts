// What changed in a trip's plan that the trip's other people should hear about, and
// the one short push that says it (server/utils/push.ts sends it).
//
// MEANINGFUL is narrow on purpose — a push is an interruption on someone's phone:
//
//   - only SEGMENTS (flights, ground, stays, events: the timeline). Docs, places, ticks
//     and the trip's zone never push;
//   - only segments a member can see: both plans are cut with memberPlan first, so an
//     ownerOnly entry never reaches anyone's lock screen, and an entry turned
//     ownerOnly reads, to the members, as gone (turned shared: as new);
//   - a segment added or removed, or its start, end, title, status or coordinates
//     changed. A start or end counts as changed when it names a different INSTANT, so
//     the same time rewritten with another offset is no change. A note, a seat, a
//     confirmation code, a sort order: no push.

import { memberPlan, type PlanSegment, type TripPlan } from "../../shared/plan";

export type SegmentField = "start" | "end" | "title" | "status" | "place";

export type SegmentChange =
  | { kind: "added"; after: PlanSegment }
  | { kind: "removed"; before: PlanSegment }
  | { kind: "changed"; before: PlanSegment; after: PlanSegment; fields: SegmentField[] };

const sameInstant = (a: string | null, b: string | null) =>
  a === b || (a != null && b != null && Date.parse(a) === Date.parse(b));

function changedFields(a: PlanSegment, b: PlanSegment): SegmentField[] {
  const out: SegmentField[] = [];
  if (a.title !== b.title) out.push("title");
  if (!sameInstant(a.start, b.start)) out.push("start");
  if (!sameInstant(a.end, b.end)) out.push("end");
  if (a.status !== b.status) out.push("status");
  if (a.lat !== b.lat || a.lng !== b.lng) out.push("place");
  return out;
}

/** The member-visible segment changes from `before` to `after`, in the new plan's
 *  order, removals last. Plans are the stored (normalized) form. */
export function segmentChanges(before: TripPlan | undefined | null, after: TripPlan | undefined | null): SegmentChange[] {
  const was = memberPlan(before ?? undefined)?.segments ?? [];
  const now = memberPlan(after ?? undefined)?.segments ?? [];
  const old = new Map(was.map((s) => [s.id, s]));
  const kept = new Set(now.map((s) => s.id));
  const out: SegmentChange[] = [];
  for (const s of now) {
    const prev = old.get(s.id);
    if (!prev) {
      out.push({ kind: "added", after: s });
      continue;
    }
    const fields = changedFields(prev, s);
    if (fields.length) out.push({ kind: "changed", before: prev, after: s, fields });
  }
  for (const s of was) if (!kept.has(s.id)) out.push({ kind: "removed", before: s });
  return out;
}

// ---- the message --------------------------------------------------------------------

export const PUSH_TITLE_MAX = 60;
export const PUSH_BODY_MAX = 120;

const KIND_WORD: Record<PlanSegment["kind"], string> = { flight: "航班", ground: "交通", stay: "住宿", event: "活动" };
const name = (s: PlanSegment) => `「${clip(s.title || KIND_WORD[s.kind], 24)}」`;

/** cut to `max` characters (code points, so a CJK or emoji is never split) */
export function clip(s: string, max: number): string {
  const cs = [...s];
  return cs.length <= max ? s : `${cs.slice(0, max - 1).join("")}…`;
}
const len = (s: string) => [...s].length;

/** the wall-clock time an ISO string names, read from the string itself (its own
 *  offset is the segment's local time), with the date when the day moved too */
function when(iso: string, prevIso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return "新时间";
  const time = `${m[4]}:${m[5]}`;
  const prevDay = prevIso?.slice(0, 10);
  return prevDay && prevDay !== iso.slice(0, 10) ? `${Number(m[2])}月${Number(m[3])}日 ${time}` : time;
}

/** one change in a few words: 「做菜课」改到 13:45 / 新加「大皇宫」 / 去掉「夜市」 */
export function describeChange(c: SegmentChange): string {
  if (c.kind === "added") return `新加${name(c.after)}`;
  if (c.kind === "removed") return `去掉${name(c.before)}`;
  const { before, after, fields } = c;
  const parts: string[] = [];
  if (fields.includes("start")) parts.push(`改到 ${when(after.start, before.start)}`);
  if (fields.includes("end")) parts.push(after.end ? `结束改到 ${when(after.end, before.end)}` : "不再有结束时间");
  if (fields.includes("status")) parts.push(after.status === "booked" ? "已订好" : "改为待定");
  if (fields.includes("place")) parts.push("地点有变");
  if (fields.includes("title")) return [`${name(before)}改名${name(after)}`, ...parts].join("，");
  return `${name(after)}${parts.join("，")}`;
}

export interface PushText {
  title: string;
  body: string;
  /** the first changed segment that still exists: what a tap opens */
  segmentId?: string;
}

/** The push for a batch of changes, or null when there is nothing to say. */
export function planChangeMessage(tripTitle: string, changes: SegmentChange[]): PushText | null {
  if (!changes.length) return null;
  const title = `${clip(tripTitle.trim() || "行程", PUSH_TITLE_MAX - 8)} · 行程有变化`;
  const phrases = changes.map(describeChange);
  let body = "";
  let used = 0;
  for (const [i, p] of phrases.entries()) {
    const next = body ? `${body}；${p}` : p;
    const rest = phrases.length - i - 1;
    // keep room to say how many are left out
    if (len(next) > PUSH_BODY_MAX - (rest ? 8 : 0)) break;
    body = next;
    used++;
  }
  if (!used) {
    // one change too long to fit whole: cut it rather than say nothing
    body = clip(phrases[0]!, PUSH_BODY_MAX - (phrases.length > 1 ? 8 : 0));
    used = 1;
  }
  if (used < phrases.length) body += `；还有 ${phrases.length - used} 处`;
  const first = changes.find((c) => c.kind !== "removed");
  const segmentId = first?.kind === "added" || first?.kind === "changed" ? first.after.id : undefined;
  return segmentId ? { title, body, segmentId } : { title, body };
}
