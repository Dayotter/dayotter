import { describe, expect, it } from "vitest";
import { seriesShiftPlan } from "./reschedule-booking";

const at = (iso: string) => ({ uid: iso, startsAt: new Date(iso) });

describe("seriesShiftPlan", () => {
  it("shifts each occurrence by the delta and orders a forward shift latest-first", () => {
    const siblings = [
      at("2026-01-01T10:00:00.000Z"),
      at("2026-01-08T10:00:00.000Z"),
      at("2026-01-15T10:00:00.000Z"),
    ];
    const oneHour = 60 * 60 * 1000;
    const plan = seriesShiftPlan(siblings, oneHour);

    // Latest-first so an occurrence never targets a slot a still-unmoved sibling holds.
    expect(plan.map((p) => p.uid)).toEqual([
      "2026-01-15T10:00:00.000Z",
      "2026-01-08T10:00:00.000Z",
      "2026-01-01T10:00:00.000Z",
    ]);
    expect(plan[0]!.newStart.toISOString()).toBe("2026-01-15T11:00:00.000Z");
    expect(plan[2]!.newStart.toISOString()).toBe("2026-01-01T11:00:00.000Z");
  });

  it("orders a backward shift earliest-first", () => {
    const siblings = [
      at("2026-01-15T10:00:00.000Z"),
      at("2026-01-01T10:00:00.000Z"),
      at("2026-01-08T10:00:00.000Z"),
    ];
    const plan = seriesShiftPlan(siblings, -60 * 60 * 1000);

    expect(plan.map((p) => p.uid)).toEqual([
      "2026-01-01T10:00:00.000Z",
      "2026-01-08T10:00:00.000Z",
      "2026-01-15T10:00:00.000Z",
    ]);
    expect(plan[0]!.newStart.toISOString()).toBe("2026-01-01T09:00:00.000Z");
  });

  it("returns [] for empty input", () => {
    expect(seriesShiftPlan([], 60 * 60 * 1000)).toEqual([]);
  });
});
