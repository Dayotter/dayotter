import { logger, roundRobinPick } from "@dayotter/core";
import { and, eq, getDb, gte, inArray, ne, schema, sql } from "@dayotter/db";
import {
  deleteBookingFromCalendar,
  withManageLink,
  writeBookingToCalendar,
} from "../calendar/host-calendar";
import { createZoomMeeting } from "../integrations/zoom";
import { SLOT_REVALIDATION_WINDOW_MS, eventConstraints, hostSlots } from "./availability";
import { AUTO_CONFERENCE } from "./event-type-input";
import {
  clearBookingReminders,
  reminderOffsetsForHost,
  scheduleBookingReminders,
} from "./reminders";

export class ReassignError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface ReassignCandidate {
  userId: string;
  priority: number;
  currentLoad: number;
  /** Free at the booking's time (already excludes the booking being moved). */
  free: boolean;
}

/**
 * Choose the new host for a round-robin booking. Pure, so it's unit tested.
 * A named host must be one of the free candidates; otherwise the usual
 * round-robin fairness picks among them. The current host is never picked -
 * reassigning to yourself is a no-op the caller should not ask for.
 */
export function pickReassignHost(
  candidates: ReassignCandidate[],
  currentHostId: string,
  requestedUserId?: string,
): { userId: string } | { error: string; status: number } {
  const free = candidates.filter((c) => c.free && c.userId !== currentHostId);
  if (requestedUserId) {
    if (requestedUserId === currentHostId) {
      return { error: "That member already hosts this booking", status: 409 };
    }
    const named = candidates.find((c) => c.userId === requestedUserId);
    if (!named) return { error: "That member isn't a host of this event type", status: 400 };
    if (!named.free) return { error: "That member isn't free at this time", status: 409 };
    return { userId: named.userId };
  }
  const picked = roundRobinPick(free);
  return picked ? { userId: picked.userId } : { error: "No other host is free", status: 409 };
}

/**
 * Hand a confirmed round-robin booking to another team host at the same time:
 * move the calendar invite (and a fresh Zoom link, if Zoom) to the new host and
 * re-plan reminders at their lead times. The attendee keeps the same uid, time and
 * manage link. Minimum notice is waived - this is a team decision, often made
 * close to the meeting because the original host dropped out.
 */
export async function reassignBooking(
  uid: string,
  opts: { toUserId?: string; reason?: string } = {},
): Promise<{ hostId: string; hostName: string | null; meetingUrl: string | null }> {
  const db = getDb();
  const booking = await db.query.bookings.findFirst({
    where: eq(schema.bookings.uid, uid),
    with: { attendees: true },
  });
  if (!booking || booking.status !== "confirmed") {
    throw new ReassignError("Booking not found or not confirmed", 404);
  }
  if (booking.startsAt.getTime() <= Date.now()) {
    throw new ReassignError("This booking has already started", 409);
  }
  const eventType = booking.eventTypeId
    ? await db.query.eventTypes.findFirst({ where: eq(schema.eventTypes.id, booking.eventTypeId) })
    : undefined;
  if (!eventType || eventType.ownerId || eventType.schedulingType !== "round_robin") {
    throw new ReassignError("Only round-robin team bookings can be reassigned", 400);
  }
  if (booking.locationType) {
    eventType.location = booking.locationType;
    eventType.locationDetail = booking.location;
  }

  const hosts = await db.query.eventTypeHosts.findMany({
    where: eq(schema.eventTypeHosts.eventTypeId, eventType.id),
    columns: { userId: true, priority: true },
  });
  const durationMs = booking.endsAt.getTime() - booking.startsAt.getTime();
  const constraints = {
    ...eventConstraints(eventType),
    durationMinutes: Math.round(durationMs / 60_000),
    minimumNoticeMinutes: 0,
  };
  const others = hosts.filter((h) => h.userId !== booking.hostId);
  const [slotsPerHost, loads] = await Promise.all([
    Promise.all(
      others.map((h) =>
        hostSlots(
          h.userId,
          null,
          constraints,
          new Date(booking.startsAt.getTime() - SLOT_REVALIDATION_WINDOW_MS),
          new Date(booking.startsAt.getTime() + SLOT_REVALIDATION_WINDOW_MS),
          eventType.minimumGapMinutes ?? 0,
        ),
      ),
    ),
    others.length
      ? db
          .select({ hostId: schema.bookings.hostId, count: sql<number>`count(*)::int` })
          .from(schema.bookings)
          .where(
            and(
              inArray(
                schema.bookings.hostId,
                others.map((h) => h.userId),
              ),
              eq(schema.bookings.status, "confirmed"),
              gte(schema.bookings.startsAt, new Date(Date.now() - 30 * 86_400_000)),
            ),
          )
          .groupBy(schema.bookings.hostId)
      : Promise.resolve([]),
  ]);
  const loadByHost = new Map(loads.map((l) => [l.hostId, l.count]));
  const candidates: ReassignCandidate[] = others.map((h, i) => ({
    userId: h.userId,
    priority: h.priority,
    currentLoad: loadByHost.get(h.userId) ?? 0,
    free: (slotsPerHost[i] ?? []).some((s) => s.start.getTime() === booking.startsAt.getTime()),
  }));
  // The current host is a candidate only so a request naming them gets a clear 409.
  candidates.push({ userId: booking.hostId, priority: 1, currentLoad: 0, free: false });

  const choice = pickReassignHost(candidates, booking.hostId, opts.toUserId);
  if ("error" in choice) throw new ReassignError(choice.error, choice.status);
  const newHost = await db.query.users.findFirst({ where: eq(schema.users.id, choice.userId) });
  if (!newHost) throw new ReassignError("Host not found", 404);

  // Claim the move atomically: only if the booking still has the host we read, so
  // two concurrent reassigns can't both win. A clash with the new host's own
  // booking at this time (the active-slot unique index) maps to a 409.
  try {
    const moved = await db
      .update(schema.bookings)
      .set({ hostId: newHost.id, meetingUrl: null, updatedAt: new Date() })
      .where(
        and(
          eq(schema.bookings.id, booking.id),
          eq(schema.bookings.hostId, booking.hostId),
          ne(schema.bookings.status, "cancelled"),
        ),
      )
      .returning({ id: schema.bookings.id });
    if (moved.length === 0) throw new ReassignError("Booking changed; try again", 409);
  } catch (err) {
    if (err instanceof ReassignError) throw err;
    const code = (err as { code?: string }).code;
    if (code === "23505" || code === "23P01") {
      throw new ReassignError("That member isn't free at this time", 409);
    }
    throw err;
  }

  // Calendar: write the new host's invite first, then drop the old host's event,
  // so a failure part-way never leaves the attendee with no invite at all.
  const appUrl = process.env.APP_URL ?? "";
  let meetingUrl: string | null =
    eventType.location === "zoom"
      ? await createZoomMeeting(newHost.id, {
          topic: booking.title,
          startISO: booking.startsAt.toISOString(),
          durationMinutes: Math.round(durationMs / 60_000),
          timezone: booking.timezone,
        })
      : null;
  // A Zoom booking moving to a host without Zoom would lose its link: fall back to
  // a Meet link minted on the new host's calendar, and record the new platform.
  let locationType = eventType.location;
  if (locationType === "zoom" && !meetingUrl) {
    locationType = "google_meet";
    await db
      .update(schema.bookings)
      .set({ locationType: "google_meet", location: null })
      .where(eq(schema.bookings.id, booking.id));
  }
  const oldRefs = await db.query.bookingReferences.findMany({
    where: eq(schema.bookingReferences.bookingId, booking.id),
    columns: { id: true },
  });
  await deleteBookingFromCalendar(booking.id);
  if (oldRefs.length) {
    await db.delete(schema.bookingReferences).where(
      inArray(
        schema.bookingReferences.id,
        oldRefs.map((r) => r.id),
      ),
    );
  }
  try {
    const written = await writeBookingToCalendar(newHost.id, {
      title: booking.title,
      description: withManageLink(booking.description, `${appUrl}/booking/${booking.uid}`),
      start: booking.startsAt,
      end: booking.endsAt,
      timezone: booking.timezone,
      attendees: booking.attendees.map((a) => ({ email: a.email, name: a.name ?? undefined })),
      location:
        meetingUrl ??
        (locationType === eventType.location ? eventType.locationDetail : null) ??
        undefined,
      createConference: AUTO_CONFERENCE.includes(locationType),
    });
    if (written) {
      meetingUrl = written.meetingUrl ?? meetingUrl;
      await db.insert(schema.bookingReferences).values({
        bookingId: booking.id,
        calendarId: written.calendarId,
        provider: written.provider,
        externalEventId: written.externalEventId,
      });
    }
  } catch (err) {
    logger.error("reassign calendar write failed", {
      event: "reassign_calendar_write_failed",
      bookingId: booking.id,
      hostId: newHost.id,
      err,
    });
  }
  if (meetingUrl) {
    await db.update(schema.bookings).set({ meetingUrl }).where(eq(schema.bookings.id, booking.id));
  }

  await clearBookingReminders(booking.id);
  await scheduleBookingReminders(
    booking.id,
    booking.startsAt,
    await reminderOffsetsForHost(newHost.id),
  );

  logger.info("booking reassigned", {
    event: "booking_reassigned",
    bookingId: booking.id,
    from: booking.hostId,
    to: newHost.id,
    reason: opts.reason,
  });
  return { hostId: newHost.id, hostName: newHost.name ?? null, meetingUrl };
}
