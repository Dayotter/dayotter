import { describe, expect, it } from "vitest";
import { pickTargetCalendar } from "./host-calendar";

const cal = (id: string, isTargetForBookings = false, isReadOnly = false) => ({
  id,
  isTargetForBookings,
  isReadOnly,
});

describe("pickTargetCalendar", () => {
  it("uses the booking target on a later connection over an earlier writable one", () => {
    const picked = pickTargetCalendar([
      { id: "outlook", calendars: [cal("holidays"), cal("calendar")] },
      { id: "google", calendars: [cal("primary", true)] },
    ]);
    expect(picked?.connection.id).toBe("google");
    expect(picked?.calendar.id).toBe("primary");
  });

  it("falls back to the first writable calendar when no target is set", () => {
    const picked = pickTargetCalendar([
      { id: "ics", calendars: [cal("feed", false, true)] },
      { id: "google", calendars: [cal("a"), cal("b")] },
    ]);
    expect(picked?.connection.id).toBe("google");
    expect(picked?.calendar.id).toBe("a");
  });

  it("never writes to a read-only calendar, even when it is marked as the target", () => {
    const picked = pickTargetCalendar([
      { id: "ics", calendars: [cal("feed", true, true)] },
      { id: "google", calendars: [cal("a")] },
    ]);
    expect(picked?.calendar.id).toBe("a");
  });

  it("returns null when nothing is writable", () => {
    expect(pickTargetCalendar([{ id: "ics", calendars: [cal("feed", false, true)] }])).toBeNull();
    expect(pickTargetCalendar([])).toBeNull();
  });
});
