import { randomUUID } from "node:crypto";
import type { CalendarAdapter } from "@dayotter/calendar";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Needs a throwaway Postgres + Redis (CI has none): set TEST_DATABASE_URL (and
// REDIS_URL) to run it. The schema must already be migrated; the test inserts its own rows and deletes them after.
type Db = ReturnType<typeof import("@dayotter/db").getDb>;
type Schema = typeof import("@dayotter/db").schema;
type Eq = typeof import("@dayotter/db").eq;
type CancelFn = typeof import("./calendar-cancel").cancelBookingsForDeletedEvents;

const first = <T>(rows: T[]): T => {
  const row = rows[0];
  if (!row) throw new Error("expected a row");
  return row;
};

const url = process.env.TEST_DATABASE_URL;
const HOUR = 3_600_000;
let seq = 0;

describe.skipIf(!url)("cancelBookingsForDeletedEvents (needs Postgres + Redis)", () => {
  let db: Db;
  let schema: Schema;
  let eq: Eq;
  let cancelBookingsForDeletedEvents: CancelFn;
  let calendarId: string;
  let orgId: string;
  let userId: string;
  let eventTypeId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const dbPkg = await import("@dayotter/db");
    ({ schema, eq } = dbPkg);
    db = dbPkg.getDb();
    ({ cancelBookingsForDeletedEvents } = await import("./calendar-cancel"));

    const tag = randomUUID();
    orgId = first(
      await db
        .insert(schema.organizations)
        .values({ name: "t", slug: tag })
        .returning({ id: schema.organizations.id }),
    ).id;
    userId = first(
      await db
        .insert(schema.users)
        .values({ email: `${tag}@example.test` })
        .returning({ id: schema.users.id }),
    ).id;
    eventTypeId = first(
      await db
        .insert(schema.eventTypes)
        .values({ organizationId: orgId, slug: tag, title: "t" })
        .returning({ id: schema.eventTypes.id }),
    ).id;
    const conn = first(
      await db
        .insert(schema.calendarConnections)
        .values({ userId, provider: "google", credentials: "x", externalAccountId: tag })
        .returning({ id: schema.calendarConnections.id }),
    );
    calendarId = first(
      await db
        .insert(schema.calendars)
        .values({ connectionId: conn.id, externalId: tag, name: "t" })
        .returning({ id: schema.calendars.id }),
    ).id;
  });

  afterAll(async () => {
    if (url) await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  });

  /** A booking + its Google event ref + one pending reminder and one time block. */
  async function seed(opts: {
    startsInMs: number;
    status?: "confirmed" | "pending" | "cancelled";
    calendar?: string;
    eventId?: string;
  }) {
    const eventId = opts.eventId ?? randomUUID();
    // Distinct slot per booking: the DB forbids overlapping bookings for one host.
    const startsAt = new Date(Date.now() + opts.startsInMs + seq++ * HOUR);
    const b = first(
      await db
        .insert(schema.bookings)
        .values({
          organizationId: orgId,
          eventTypeId,
          hostId: userId,
          title: "t",
          uid: randomUUID(),
          timezone: "UTC",
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR / 2),
          status: opts.status ?? "confirmed",
        })
        .returning({ id: schema.bookings.id }),
    );
    await db.insert(schema.bookingReferences).values({
      bookingId: b.id,
      calendarId: opts.calendar ?? calendarId,
      provider: "google",
      externalEventId: eventId,
    });
    await db.insert(schema.scheduledReminders).values({
      bookingId: b.id,
      scheduledFor: new Date(startsAt.getTime() - HOUR),
    });
    await db.insert(schema.timeBlocks).values({
      bookingId: b.id,
      userId,
      title: "buffer",
      startsAt,
      endsAt: startsAt,
    });
    return { id: b.id, eventId };
  }

  const fakeAdapter = (...results: object[]) =>
    ({ syncEvents: async () => results.shift() }) as unknown as CalendarAdapter;
  const calRow = async () =>
    (await db.query.calendars.findFirst({ where: eq(schema.calendars.id, calendarId) })) as never;

  const win = [new Date(), new Date(Date.now() + 90 * 24 * HOUR)] as const;

  it("syncCalendar: an event deleted incrementally cancels its booking", async () => {
    const { syncCalendar } = await import("./sync");
    const gone = await seed({ startsInMs: 48 * HOUR });
    const kept = await seed({ startsInMs: 48 * HOUR });
    await syncCalendar(
      fakeAdapter({ events: [], deletedExternalIds: [gone.eventId] }),
      await calRow(),
      ...win,
    );
    expect((await state(gone.id)).booking?.status).toBe("cancelled");
    expect((await state(kept.id)).booking?.status).toBe("confirmed");
  });

  it("syncCalendar: an expired cursor (410) then the full pass still cancels deleted events", async () => {
    const { syncCalendar } = await import("./sync");
    const gone = await seed({ startsInMs: 48 * HOUR });
    await db
      .update(schema.calendars)
      .set({ syncToken: "stale" })
      .where(eq(schema.calendars.id, calendarId));
    // Google's 410: empty lists + fullResync; the second pass (no cursor) lists the
    // cancelled events and carries no fullResync flag.
    const calls: (string | null)[] = [];
    const results: object[] = [
      { events: [], deletedExternalIds: [], fullResync: true },
      { events: [], deletedExternalIds: [gone.eventId], nextCursor: "fresh" },
    ];
    const adapter = {
      syncEvents: async (_: string, cursor: string | null) => {
        calls.push(cursor);
        return results.shift();
      },
    } as unknown as CalendarAdapter;
    await syncCalendar(adapter, await calRow(), ...win);
    expect(calls).toEqual(["stale", null]);
    expect((await state(gone.id)).booking?.status).toBe("cancelled");
  });

  const state = async (id: string) => ({
    booking: await db.query.bookings.findFirst({ where: eq(schema.bookings.id, id) }),
    reminders: await db.query.scheduledReminders.findMany({
      where: eq(schema.scheduledReminders.bookingId, id),
    }),
    blocks: await db.query.timeBlocks.findMany({ where: eq(schema.timeBlocks.bookingId, id) }),
  });

  it("cancels an upcoming booking whose event was deleted, clearing reminders and blocks", async () => {
    const { id, eventId } = await seed({ startsInMs: 48 * HOUR });
    expect(await cancelBookingsForDeletedEvents(calendarId, [eventId])).toEqual([id]);
    const s = await state(id);
    expect(s.booking?.status).toBe("cancelled");
    expect(s.booking?.cancelledAt).toBeInstanceOf(Date);
    expect(s.booking?.cancelReason).toBe("Cancelled in Google Calendar");
    expect(s.reminders).toHaveLength(0);
    expect(s.blocks).toHaveLength(0);
  });

  it("leaves past and already-cancelled bookings alone", async () => {
    const past = await seed({ startsInMs: -48 * HOUR });
    const done = await seed({ startsInMs: 48 * HOUR, status: "cancelled" });
    expect(await cancelBookingsForDeletedEvents(calendarId, [past.eventId, done.eventId])).toEqual(
      [],
    );
    expect((await state(past.id)).booking?.status).toBe("confirmed");
    expect((await state(done.id)).reminders).toHaveLength(1);
  });

  it("ignores events that are not deleted and other calendars", async () => {
    const { id } = await seed({ startsInMs: 48 * HOUR });
    expect(await cancelBookingsForDeletedEvents(calendarId, [randomUUID()])).toEqual([]);
    expect(await cancelBookingsForDeletedEvents(randomUUID(), [])).toEqual([]);
    expect((await state(id)).booking?.status).toBe("confirmed");
  });

  it("ignores a deleted event id whose booking reference lives in another calendar", async () => {
    const tag = randomUUID();
    const conn = first(
      await db
        .insert(schema.calendarConnections)
        .values({ userId, provider: "google", credentials: "x", externalAccountId: tag })
        .returning({ id: schema.calendarConnections.id }),
    );
    const other = first(
      await db
        .insert(schema.calendars)
        .values({ connectionId: conn.id, externalId: tag, name: "other" })
        .returning({ id: schema.calendars.id }),
    );
    // A shared agenda: the same Google event shows up in this calendar's sync, but
    // the booking's reference lives on the other connection's calendar.
    const there = await seed({ startsInMs: 72 * HOUR, calendar: other.id });
    expect(await cancelBookingsForDeletedEvents(calendarId, [there.eventId])).toEqual([]);
    expect((await state(there.id)).booking?.status).toBe("confirmed");
    expect((await state(there.id)).reminders).toHaveLength(1);
    expect(await cancelBookingsForDeletedEvents(other.id, [there.eventId])).toEqual([there.id]);
  });

  it("fans the cancellation out like a normal cancel: webhook delivery and freed focus time", async () => {
    const endpoint = first(
      await db
        .insert(schema.webhookEndpoints)
        .values({ userId, url: "https://hook.example.test/x", secretEncrypted: "x", events: ["*"] })
        .returning({ id: schema.webhookEndpoints.id }),
    );
    await db.insert(schema.userPreferences).values({ userId, reclaimCancelledTime: true });
    const { id, eventId } = await seed({ startsInMs: 48 * HOUR });
    await cancelBookingsForDeletedEvents(calendarId, [eventId]);
    const deliveries = await db.query.webhookDeliveries.findMany({
      where: eq(schema.webhookDeliveries.endpointId, endpoint.id),
    });
    expect(deliveries.map((d) => d.event)).toEqual(["booking.cancelled"]);
    expect(deliveries[0]?.payload).toMatchObject({ data: { uid: (await state(id)).booking?.uid } });
    const focus = await db.query.timeBlocks.findMany({
      where: eq(schema.timeBlocks.source, "reclaimed"),
    });
    expect(focus.map((f) => f.userId)).toContain(userId);
    await db.delete(schema.userPreferences).where(eq(schema.userPreferences.userId, userId));
  });

  it("removes the queued reminder job on cancel but leaves the job of an already-sent reminder", async () => {
    const { Queue } = await import("bullmq");
    const { connection, scheduleReminder, QUEUE_NAMES } = await import("@dayotter/jobs");
    const queue = new Queue(QUEUE_NAMES.reminders, { connection });
    const { id, eventId } = await seed({ startsInMs: 48 * HOUR });
    const pending = first(
      await db.query.scheduledReminders.findMany({
        where: eq(schema.scheduledReminders.bookingId, id),
      }),
    );
    const sent = first(
      await db
        .insert(schema.scheduledReminders)
        .values({ bookingId: id, scheduledFor: new Date(), sentAt: new Date() })
        .returning({ id: schema.scheduledReminders.id }),
    );
    const fireAt = new Date(Date.now() + 24 * HOUR);
    await scheduleReminder({ reminderId: pending.id, bookingId: id }, fireAt);
    await scheduleReminder({ reminderId: sent.id, bookingId: id }, fireAt);

    await cancelBookingsForDeletedEvents(calendarId, [eventId]);

    expect(await queue.getJob(`reminder-${pending.id}`)).toBeUndefined();
    expect(await queue.getJob(`reminder-${sent.id}`)).toBeDefined();
    await queue.remove(`reminder-${sent.id}`);
    await queue.close();
  });

  it("reclaims no focus time for a past booking or a group event", async () => {
    const { finishCancellation } = await import("@dayotter/jobs");
    await db.delete(schema.timeBlocks).where(eq(schema.timeBlocks.source, "reclaimed"));
    await db.insert(schema.userPreferences).values({ userId, reclaimCancelledTime: true });
    for (const [startsInMs, isGroup] of [
      [-48 * HOUR, false],
      [48 * HOUR, true],
    ] as const) {
      const { id } = await seed({ startsInMs });
      const b = first(
        await db.query.bookings.findMany({
          where: eq(schema.bookings.id, id),
          with: { attendees: true },
        }),
      );
      await finishCancellation({ ...b, isGroup });
    }
    const blocks = await db.query.timeBlocks.findMany({
      where: eq(schema.timeBlocks.source, "reclaimed"),
    });
    expect(blocks).toHaveLength(0);
    await db.delete(schema.userPreferences).where(eq(schema.userPreferences.userId, userId));
  });
});
