import { describe, expect, it } from "vitest";
import { normalizePlan, type TripPlan } from "../shared/plan";
import { describeChange, planChangeMessage, PUSH_BODY_MAX, segmentChanges } from "../server/utils/planChanges";

// Which plan changes are worth a push, and the one short Chinese line that says so.

const seg = (id: string, title: string, start: string, extra: Record<string, unknown> = {}) => ({ id, kind: "event", title, start, end: null, from: null, to: null, status: "booked", ...extra });
const plan = (segments: unknown[], more: Record<string, unknown> = {}): TripPlan => normalizePlan({ segments, ...more })!;

const BASE = plan([
  seg("cook", "做菜课", "2026-12-03T10:00:00+07:00"),
  seg("night", "夜市", "2026-12-03T19:00:00+07:00"),
  seg("secret", "惊喜晚餐", "2026-12-04T19:00:00+07:00", { ownerOnly: true }),
]);

describe("segmentChanges", () => {
  it("finds moved, added and removed segments, removals last", () => {
    const next = plan([
      seg("cook", "做菜课", "2026-12-03T13:45:00+07:00"),
      seg("palace", "大皇宫", "2026-12-04T09:00:00+07:00"),
      seg("secret", "惊喜晚餐", "2026-12-04T19:00:00+07:00", { ownerOnly: true }),
    ]);
    const changes = segmentChanges(BASE, next);
    expect(changes.map((c) => c.kind)).toEqual(["changed", "added", "removed"]);
    expect(changes[0]).toMatchObject({ kind: "changed", fields: ["start"] });
  });

  it("ignores docs, places, notes, seats, sort order and the same instant in another offset", () => {
    const next = plan(
      [
        seg("cook", "做菜课", "2026-12-03T03:00:00Z", { note: "带围裙", seats: [{ person: "Molly", seat: "1A" }], sortOrder: 9 }),
        seg("night", "夜市", "2026-12-03T19:00:00+07:00"),
        seg("secret", "惊喜晚餐", "2026-12-04T19:00:00+07:00", { ownerOnly: true }),
      ],
      { docs: [{ id: "d", kind: "other", title: "Wifi" }], places: [{ id: "p", name: "寺庙" }] },
    );
    expect(segmentChanges(BASE, next)).toEqual([]);
  });

  it("never sees an ownerOnly segment change; turning one ownerOnly reads as gone", () => {
    const moved = structuredClone(BASE);
    moved.segments.find((s) => s.id === "secret")!.start = "2026-12-05T19:00:00+07:00";
    expect(segmentChanges(BASE, moved)).toEqual([]);
    const hidden = structuredClone(BASE);
    hidden.segments.find((s) => s.id === "night")!.ownerOnly = true;
    expect(segmentChanges(BASE, hidden)).toMatchObject([{ kind: "removed", before: { id: "night" } }]);
  });

  it("counts end, title, status and coordinates", () => {
    const next = structuredClone(BASE);
    const cook = next.segments[0]!;
    Object.assign(cook, { end: "2026-12-03T12:00:00+07:00", title: "泰菜课", status: "todo", lat: 13.75, lng: 100.5 });
    expect(segmentChanges(BASE, next)[0]).toMatchObject({ fields: ["title", "end", "status", "place"] });
  });

  it("treats a missing plan as empty", () => {
    expect(segmentChanges(undefined, BASE).map((c) => c.kind)).toEqual(["added", "added"]);
    expect(segmentChanges(BASE, null).map((c) => c.kind)).toEqual(["removed", "removed"]);
  });
});

describe("planChangeMessage", () => {
  it("sums a batch up in one short line, opening the first segment still there", () => {
    const next = plan([seg("cook", "做菜课", "2026-12-03T13:45:00+07:00"), seg("palace", "大皇宫", "2026-12-04T09:00:00+07:00")]);
    const msg = planChangeMessage("曼谷探亲 + 海岛", segmentChanges(BASE, next))!;
    expect(msg).toEqual({
      title: "曼谷探亲 + 海岛 · 行程有变化",
      body: "「做菜课」改到 13:45；新加「大皇宫」；去掉「夜市」",
      segmentId: "cook",
    });
  });

  it("says the date when the day moved, and the other field changes in words", () => {
    const next = structuredClone(BASE);
    Object.assign(next.segments[0]!, { start: "2026-12-04T10:00:00+07:00", status: "todo" });
    expect(describeChange(segmentChanges(BASE, next)[0]!)).toBe("「做菜课」改到 12月4日 10:00，改为待定");
    const renamed = structuredClone(BASE);
    renamed.segments[1]!.title = "火车夜市";
    expect(describeChange(segmentChanges(BASE, renamed)[0]!)).toBe("「夜市」改名「火车夜市」");
  });

  it("has no segmentId when everything changed was removed, and nothing to say for no change", () => {
    expect(planChangeMessage("Trip", segmentChanges(BASE, plan([seg("cook", "做菜课", "2026-12-03T10:00:00+07:00")])))).toEqual({
      title: "Trip · 行程有变化",
      body: "去掉「夜市」",
    });
    expect(planChangeMessage("Trip", [])).toBeNull();
  });

  it("keeps the body short and counts what it left out", () => {
    const many = plan(Array.from({ length: 20 }, (_, i) => seg(`n${i}`, `第${i + 1}个很长很长的活动名字`, "2026-12-05T09:00:00+07:00")));
    const msg = planChangeMessage("Trip", segmentChanges(undefined, many))!;
    expect([...msg.body].length).toBeLessThanOrEqual(PUSH_BODY_MAX);
    expect(msg.body).toMatch(/；还有 \d+ 处$/);
    expect(msg.segmentId).toBe("n0");
  });
});
