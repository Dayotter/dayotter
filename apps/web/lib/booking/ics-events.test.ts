import { parseIcsEvents } from "@dayotter/calendar";
import { describe, expect, it } from "vitest";

const FROM = new Date("2026-07-10T00:00:00Z");
const TO = new Date("2026-07-20T00:00:00Z");

const ICS = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//dayotter test//EN
BEGIN:VEVENT
UID:single@test
DTSTART:20260710T130000Z
DTEND:20260710T140000Z
SUMMARY:Single meeting
LOCATION:Room 1
END:VEVENT
BEGIN:VEVENT
UID:free@test
DTSTART:20260710T150000Z
DTEND:20260710T160000Z
TRANSP:TRANSPARENT
SUMMARY:Free block
END:VEVENT
BEGIN:VEVENT
UID:cancelled@test
DTSTART:20260711T120000Z
DTEND:20260711T130000Z
STATUS:CANCELLED
SUMMARY:Cancelled
END:VEVENT
BEGIN:VEVENT
UID:daily@test
DTSTART:20260711T090000Z
DTEND:20260711T093000Z
RRULE:FREQ=DAILY;COUNT=3
SUMMARY:Standup
END:VEVENT
END:VCALENDAR`;

// A daily series where one occurrence is MOVED and a later one is CANCELLED via
// RECURRENCE-ID overrides. The old times must free up; only the real busy
// instants remain.
const OVERRIDE_ICS = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//dayotter test//EN
BEGIN:VEVENT
UID:override@test
DTSTART:20260711T100000Z
DTEND:20260711T103000Z
RRULE:FREQ=DAILY;COUNT=3
SUMMARY:Series
END:VEVENT
BEGIN:VEVENT
UID:override@test
RECURRENCE-ID:20260712T100000Z
DTSTART:20260712T140000Z
DTEND:20260712T143000Z
SUMMARY:Series (moved to 2pm)
END:VEVENT
BEGIN:VEVENT
UID:override@test
RECURRENCE-ID:20260713T100000Z
DTSTART:20260713T100000Z
DTEND:20260713T103000Z
STATUS:CANCELLED
SUMMARY:Series (cancelled)
END:VEVENT
END:VCALENDAR`;

describe("parseIcsEvents (@dayotter/calendar)", () => {
  it("maps a plain VEVENT with a stable UID id and metadata", () => {
    const single = parseIcsEvents(ICS, FROM, TO).find((e) => e.externalEventId === "single@test");
    expect(single).toBeDefined();
    expect(single?.title).toBe("Single meeting");
    expect(single?.location).toBe("Room 1");
    expect(single?.transparency).toBe("opaque");
    expect(single?.start.toISOString()).toBe("2026-07-10T13:00:00.000Z");
  });

  it("keeps TRANSPARENT events but flags them free (so the busy projection can drop them)", () => {
    const free = parseIcsEvents(ICS, FROM, TO).find((e) => e.externalEventId === "free@test");
    expect(free?.transparency).toBe("transparent");
  });

  it("drops CANCELLED events entirely", () => {
    expect(
      parseIcsEvents(ICS, FROM, TO).some((e) => e.externalEventId.startsWith("cancelled@")),
    ).toBe(false);
  });

  it("expands recurrence into distinct, stable per-occurrence ids", () => {
    const standups = parseIcsEvents(ICS, FROM, TO).filter(
      (e) => e.recurringEventId === "daily@test",
    );
    expect(standups).toHaveLength(3);
    expect(standups.every((e) => e.isRecurring)).toBe(true);
    expect(new Set(standups.map((e) => e.externalEventId)).size).toBe(3);
    expect(standups.map((e) => e.externalEventId)).toContain("daily@test#2026-07-11T09:00:00.000Z");
  });

  it("frees the old time of a moved occurrence and a cancelled one (RECURRENCE-ID)", () => {
    const starts = parseIcsEvents(OVERRIDE_ICS, FROM, TO)
      .filter((e) => e.recurringEventId === "override@test")
      .map((e) => e.start.toISOString())
      .sort();
    // Jul 12 moved 10:00 -> 14:00 (old time freed); Jul 13 10:00 cancelled (freed).
    // Only Jul 11 10:00 and the moved Jul 12 14:00 stay busy - nothing double-counted.
    expect(starts).toEqual(["2026-07-11T10:00:00.000Z", "2026-07-12T14:00:00.000Z"]);
  });

  it("returns [] for junk input", () => {
    expect(parseIcsEvents("not a calendar", FROM, TO)).toEqual([]);
  });

  // DoS guard: a rule that would iterate forever (per-second, or an ancient
  // DTSTART with sub-minute expansion) is skipped before expansion. Without the
  // guard the MINUTELY-from-2020 case alone would hang this test. Each pathological
  // event is dropped; a normal daily series alongside it still expands.
  const dangerous = (uid: string, dtstart: string, rrule: string) =>
    `BEGIN:VEVENT\nUID:${uid}\nDTSTART:${dtstart}\nDTEND:${dtstart}\nRRULE:${rrule}\nSUMMARY:x\nEND:VEVENT\n`;
  const DOS_ICS = `BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//t//EN\n${dangerous(
    "secondly@test",
    "20260711T090000Z",
    "FREQ=SECONDLY",
  )}${dangerous("minutely@test", "20200101T090000Z", "FREQ=MINUTELY")}${dangerous(
    "bysecond@test",
    "20260711T090000Z",
    "FREQ=DAILY;BYHOUR=0,1,2;BYSECOND=0,15,30,45",
  )}${
    // A legitimate daily standup in the window - must still expand.
    dangerous("ok-daily@test", "20260711T090000Z", "FREQ=DAILY;COUNT=3")
  }END:VCALENDAR`;

  it("skips ruinous recurrence rules but keeps a normal series", () => {
    const started = Date.now();
    const events = parseIcsEvents(DOS_ICS, FROM, TO);
    expect(Date.now() - started).toBeLessThan(2000); // bounded, not a hung walk

    const byRule = new Set(events.map((e) => e.recurringEventId));
    expect(byRule.has("secondly@test")).toBe(false);
    expect(byRule.has("minutely@test")).toBe(false);
    expect(byRule.has("bysecond@test")).toBe(false);
    expect(events.filter((e) => e.recurringEventId === "ok-daily@test")).toHaveLength(3);
  });
});
