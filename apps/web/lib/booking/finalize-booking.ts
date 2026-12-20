import { randomUUID } from "node:crypto";
import { logger } from "@dayotter/core";
import { eq, getDb, schema } from "@dayotter/db";
import { bookingConfirmation, resolveEmailLocale, sendEmail } from "@dayotter/emails";
import { DateTime } from "luxon";
import { applyBookingRules } from "../automation/apply-rules";
import {
  providerEmailsGuests,
  withManageLink,
  writeBookingToCalendar,
} from "../calendar/host-calendar";
import { jitsiRoomUrl } from "../integrations/jitsi";
import { createZoomMeeting } from "../integrations/zoom";
import { SLOT_REVALIDATION_WINDOW_MS, eventConstraints, hostSlots } from "./availability";
import { bookingCapExceeded } from "./caps";
import { AUTO_CONFERENCE } from "./event-type-input";
import { fanOutBookingLifecycle } from "./lifecycle";
import {
  hostBookingPrefs,
  scheduleBookingReminders,
  scheduleOverflowCheck,
  scheduleScribe,
  scheduleWorkflowMessages,
} from "./reminders";
import { reserveTravelBlocks } from "./travel";

export interface FinalizeContext {
  /** The (now-confirmed) primary booking row. */
  booking: typeof schema.bookings.$inferSelect;
  eventType: typeof schema.eventTypes.$inferSelect;
  host: typeof schema.users.$inferSelect;
  /** The primary attendee (guests are their own list). */
  attendee: { name: string; email: string; timezone: string };
  guests: string[];
  notes?: string | null;
  appUrl: string;
}

/**
 * Run every side-effect that a *confirmed* booking triggers: the Zoom/meeting
 * link, the host-calendar write, reminders, overflow/scribe nudges, workflow
 * messages, automation rules, travel blocks, confirmation emails, and the
 * recurring-series expansion.
 *
 * This is deliberately separate from {@link createBooking} so both code paths
 * that end in a confirmed booking share it verbatim:
 *  - a normal booking (no approval needed), confirmed immediately, and
 *  - a `requiresConfirmation` booking the host later approves (see
 *    `approveBooking`), which was held as `pending` with none of this run yet.
 *
 * Everything here is best-effort - the booking already exists and stands even if
 * an individual step (calendar, email, ...) fails.
 */
export async function finalizeConfirmedBooking(
  ctx: FinalizeContext,
): Promise<{ skippedOccurrences: Date[] }> {
  const { booking, eventType, host, attendee, guests, notes, appUrl } = ctx;
  const db = getDb();
  // Recurring occurrences we didn't create because the host wasn't actually free
  // then (external calendar, OOO, a meeting-free rule, lunch, or the adaptive
  // daily cap). Surfaced to the booker so the gaps aren't silent.
  const skippedOccurrences: Date[] = [];

  // Multi-location: honour the location the booker chose (persisted on the booking)
  // over the event type's primary, so the right meeting link is generated and the
  // invite carries the chosen place. Single-location / older rows have no
  // locationType and keep the event type's own values. Every downstream reference
  // reads eventType.location(Detail), so overriding here covers them all - including
  // the recurring-occurrence expansion below.
  if (booking.locationType) {
    eventType.location = booking.locationType;
    eventType.locationDetail = booking.location;
  }

  const start = booking.startsAt;
  const end = booking.endsAt;
  const uid = booking.uid;
  const isGroup = booking.isGroup;
  const recurrenceUid = booking.recurrenceUid;
  const duration = Math.round((end.getTime() - start.getTime()) / 60_000);
  const recurringCount = !isGroup ? Math.min(52, Math.max(1, eventType.recurringCount ?? 1)) : 1;
  const isRecurring = recurringCount > 1 && Boolean(recurrenceUid);

  // Fan out to webhooks / CRM sync / plugin hooks (best-effort). This fires HERE,
  // when the booking is actually confirmed - so an opt-in request that's still
  // `pending` (or later declined) never emits a phantom "created", and a request
  // the host approves emits it exactly once, on approval.
  await fanOutBookingLifecycle(
    "created",
    {
      bookingId: booking.id,
      uid,
      hostId: host.id,
      eventTypeId: eventType.id,
      title: booking.title,
      startsAt: start.toISOString(),
      endsAt: end.toISOString(),
      attendees: [{ name: attendee.name, email: attendee.email }],
    },
    {
      uid,
      eventTypeId: eventType.id,
      title: booking.title,
      startsAt: start.toISOString(),
      endsAt: end.toISOString(),
      status: "confirmed",
      attendee: { name: attendee.name, email: attendee.email },
    },
  );

  // Zoom event types: auto-create a real Zoom meeting when the host has Zoom
  // connected (falls back to any manual link otherwise). Best-effort.
  // Group events share one link (the host's configured location) and are NOT
  // written to the host calendar - a per-booking event would sync back as busy
  // and wrongly close the shared slot, and per-booking Zoom links would differ.
  let zoomUrl: string | null = null;
  if (!isGroup && eventType.location === "zoom") {
    zoomUrl = await createZoomMeeting(host.id, {
      topic: booking.title,
      startISO: start.toISOString(),
      durationMinutes: duration,
      timezone: attendee.timezone,
    });
  }
  // Jitsi: we mint the room URL ourselves (no account/OAuth). Works for group
  // events too - everyone shares the one room.
  const jitsiUrl = eventType.location === "jitsi" ? jitsiRoomUrl(uid) : null;

  // Write to the host's calendar (best-effort; booking stands without it).
  // Skipped for group events (see above).
  let meetingUrl: string | undefined = zoomUrl ?? jitsiUrl ?? undefined;
  // True once Google has emailed the invite to the guests itself.
  let guestsInvitedByCalendar = false;
  try {
    const written = isGroup
      ? null
      : await writeBookingToCalendar(host.id, {
          title: booking.title,
          description: withManageLink(notes, `${appUrl}/booking/${uid}`),
          start,
          end,
          timezone: attendee.timezone,
          attendees: [
            { email: attendee.email, name: attendee.name },
            ...guests.map((email) => ({ email })),
          ],
          // Prefer the generated Zoom/Jitsi link so the calendar invite carries it.
          location: meetingUrl ?? eventType.locationDetail ?? undefined,
          createConference: AUTO_CONFERENCE.includes(eventType.location),
        });
    if (written) {
      // A provider conference (Google Meet / Teams) wins if one was created;
      // otherwise keep the Zoom link.
      meetingUrl = written.meetingUrl ?? meetingUrl;
      guestsInvitedByCalendar = providerEmailsGuests(written.provider);
      await db.insert(schema.bookingReferences).values({
        bookingId: booking.id,
        calendarId: written.calendarId,
        provider: written.provider,
        externalEventId: written.externalEventId,
      });
    }
  } catch (err) {
    logger.error("calendar write failed", {
      event: "calendar_write_failed",
      bookingId: booking.id,
      hostId: host.id,
      err,
    });
  }

  // Persist the resolved meeting URL (Zoom and/or a calendar conference).
  if (meetingUrl) {
    await db.update(schema.bookings).set({ meetingUrl }).where(eq(schema.bookings.id, booking.id));
  }

  // Host opt-ins + reminder offsets in ONE read (reused for the recurring
  // occurrences below), instead of three separate userPreferences lookups.
  const { wantsOverflow, wantsScribe, reminderOffsets } = await hostBookingPrefs(host.id);

  // Schedule reminders at the host's preferred lead times.
  await scheduleBookingReminders(booking.id, start, reminderOffsets);

  // Proactive overflow: if the host opted in, schedule an end-of-meeting check
  // that auto-notifies a back-to-back next meeting when this one runs over.
  if (wantsOverflow) {
    await scheduleOverflowCheck(booking.id, end);
  }

  // Post-meeting recap ("Scribe"): if the host opted in, nudge them just after
  // the meeting ends to capture notes and line up the next step.
  if (wantsScribe) {
    await scheduleScribe(booking.id, end);
  }

  // Schedule the host's workflow messages (custom reminders / follow-ups).
  await scheduleWorkflowMessages(booking.id, eventType.organizationId, eventType.id, start, end);

  // Automation rules (prep blocks / buffers / follow-ups). Best-effort.
  await applyBookingRules({
    bookingId: booking.id,
    hostId: host.id,
    title: booking.title,
    startsAt: start,
    endsAt: end,
  });

  // Travel-Aware Scheduling: reserve travel time around in-person meetings.
  await reserveTravelBlocks({
    hostId: host.id,
    bookingId: booking.id,
    location: eventType.location,
    startsAt: start,
    endsAt: end,
    place: eventType.locationDetail,
  });

  // Confirmation emails to attendee + host. Send them INDEPENDENTLY: a failure to
  // the host (e.g. a provider that only allows verified recipients in test mode)
  // must not stop the attendee's mail, and each failure is logged with its
  // recipient so the cause is visible instead of a single opaque error.
  const manageUrl = `${appUrl}/booking/${uid}`;
  // The attendee's email follows the booker's chosen booking-page language
  // (stored on the booking); the host's follows their own configured locale.
  const attendeeLocale = resolveEmailLocale(booking.locale);
  const hostPrefsRow = await db.query.userPreferences.findFirst({
    where: eq(schema.userPreferences.userId, host.id),
    columns: { locale: true },
  });
  const hostLocale = resolveEmailLocale(hostPrefsRow?.locale);
  const sendConfirmation = async (
    to: string,
    timezone: string,
    hostName: string,
    recipient: "attendee" | "host",
  ) => {
    try {
      await sendEmail({
        ...bookingConfirmation({
          eventTitle: booking.title,
          start,
          end,
          timezone,
          hostName,
          attendeeName: attendee.name,
          location: eventType.locationDetail ?? undefined,
          meetingUrl,
          manageUrl,
          locale: recipient === "host" ? hostLocale : attendeeLocale,
          booker: { name: attendee.name, email: attendee.email },
          addedAttendees: guests.map((email) => ({ email })),
          // The booker's notes go to the host only.
          bookerNotes: recipient === "host" ? notes : undefined,
        }),
        to,
      });
    } catch (err) {
      logger.error("confirmation email failed", {
        event: "confirmation_email_failed",
        bookingId: booking.id,
        recipient,
        to,
        err,
      });
    }
  };
  // The attendee already has Google's invite (in their language, with RSVP and
  // the Meet link) - a second DayOtter email would be a duplicate.
  if (!guestsInvitedByCalendar) {
    await sendConfirmation(attendee.email, attendee.timezone, host.name ?? "your host", "attendee");
  }
  if (host.email) {
    await sendConfirmation(host.email, host.timezone, host.name ?? "you", "host");
  }

  // Recurring series: create the remaining occurrences (best-effort each; an
  // occurrence that collides with an existing booking is skipped). Attendees get
  // one confirmation for the first meeting above - the rest land on the calendar.
  if (isRecurring) {
    // Copy the collective booking's hosts onto every occurrence so the whole
    // series records the same co-hosts as the first meeting.
    const collectiveHosts =
      eventType.schedulingType === "collective"
        ? await db.query.bookingHosts.findMany({
            where: eq(schema.bookingHosts.bookingId, booking.id),
            columns: { userId: true },
          })
        : [];
    const zone = attendee.timezone || host.timezone || "UTC";
    const base = DateTime.fromJSDate(start).setZone(zone);
    const attendeeList = [
      { email: attendee.email, name: attendee.name },
      ...guests.map((email) => ({ email })),
    ];
    // Reuse the availability engine (the single source of truth) to check each
    // occurrence, exactly as reschedule revalidates a moved slot. Only the host's
    // own schedule is checked here; see the PR note on collective co-hosts.
    const occScheduleId = eventType.ownerId === host.id ? eventType.scheduleId : null;
    const occConstraints = eventConstraints(eventType);
    const finalizeOccurrence = async (i: number): Promise<void> => {
      const occStart =
        eventType.recurringFrequency === "monthly"
          ? base.plus({ months: i }).toJSDate()
          : eventType.recurringFrequency === "biweekly"
            ? base.plus({ weeks: 2 * i }).toJSDate()
            : base.plus({ weeks: i }).toJSDate();
      const occEnd = new Date(occStart.getTime() + duration * 60_000);
      // Skip an occurrence the host isn't actually free for, instead of writing
      // a booking on top of a conflict. If the check itself fails, fall back to
      // the old behavior (attempt the insert) rather than dropping the occurrence.
      const slots = await hostSlots(
        host.id,
        occScheduleId,
        occConstraints,
        new Date(occStart.getTime() - SLOT_REVALIDATION_WINDOW_MS),
        new Date(occStart.getTime() + SLOT_REVALIDATION_WINDOW_MS),
        0,
      ).catch(() => null);
      if (slots && !slots.some((s) => s.start.getTime() === occStart.getTime())) {
        skippedOccurrences.push(occStart);
        logger.info("recurring occurrence skipped (host unavailable)", {
          event: "recurrence_unavailable",
          index: i,
          occStart: occStart.toISOString(),
        });
        return;
      }
      // Phase 2 (#64): the event type's own daily/weekly/monthly/yearly caps -
      // hostSlots covers availability + the adaptive daily cap, but not these.
      const capReason = await bookingCapExceeded(db, {
        eventType,
        slotStart: occStart,
        timezone: host.timezone || "UTC",
      }).catch(() => null);
      if (capReason) {
        skippedOccurrences.push(occStart);
        logger.info("recurring occurrence skipped (cap reached)", {
          event: "recurrence_cap",
          index: i,
          occStart: occStart.toISOString(),
        });
        return;
      }
      try {
        const [occ] = await db
          .insert(schema.bookings)
          .values({
            organizationId: eventType.organizationId,
            eventTypeId: eventType.id,
            hostId: host.id,
            title: booking.title,
            description: notes,
            startsAt: occStart,
            endsAt: occEnd,
            timezone: attendee.timezone,
            locale: booking.locale,
            status: "confirmed",
            isGroup: false,
            location: eventType.locationDetail,
            locationType: booking.locationType ?? eventType.location,
            responses: booking.responses,
            uid: randomUUID(),
            recurrenceUid,
          })
          .returning();
        if (!occ) return;
        const occJitsi = eventType.location === "jitsi" ? jitsiRoomUrl(occ.uid) : null;
        await db.insert(schema.bookingAttendees).values([
          {
            bookingId: occ.id,
            name: attendee.name,
            email: attendee.email,
            timezone: attendee.timezone,
          },
          ...guests.map((email) => ({ bookingId: occ.id, email })),
        ]);
        if (collectiveHosts.length > 0) {
          await db
            .insert(schema.bookingHosts)
            .values(collectiveHosts.map(({ userId }) => ({ bookingId: occ.id, userId })));
        }
        await scheduleBookingReminders(occ.id, occStart, reminderOffsets);
        const written = await writeBookingToCalendar(host.id, {
          title: booking.title,
          description: withManageLink(notes, `${appUrl}/booking/${occ.uid}`),
          start: occStart,
          end: occEnd,
          timezone: attendee.timezone,
          attendees: attendeeList,
          location: zoomUrl ?? occJitsi ?? eventType.locationDetail ?? undefined,
          createConference: AUTO_CONFERENCE.includes(eventType.location),
        }).catch(() => null);
        // Jitsi occurrences get their own room; persist it (no provider
        // conference is created, so `written.meetingUrl` would be null).
        const occMeetingUrl = written?.meetingUrl ?? zoomUrl ?? occJitsi ?? undefined;
        if (occMeetingUrl) {
          await db
            .update(schema.bookings)
            .set({ meetingUrl: occMeetingUrl })
            .where(eq(schema.bookings.id, occ.id));
        }
        if (written) {
          await db.insert(schema.bookingReferences).values({
            bookingId: occ.id,
            calendarId: written.calendarId,
            provider: written.provider,
            externalEventId: written.externalEventId,
          });
        }

        // Parity with the primary booking: each occurrence must also fan out to
        // webhooks/CRM/plugins and get workflows, overflow, scribe, and travel/
        // rule blocks - otherwise downstream systems only ever see meeting #1.
        const occStartISO = occStart.toISOString();
        const occEndISO = occEnd.toISOString();
        await fanOutBookingLifecycle(
          "created",
          {
            bookingId: occ.id,
            uid: occ.uid,
            hostId: host.id,
            eventTypeId: eventType.id,
            title: booking.title,
            startsAt: occStartISO,
            endsAt: occEndISO,
            attendees: [{ name: attendee.name, email: attendee.email }],
          },
          {
            uid: occ.uid,
            eventTypeId: eventType.id,
            title: booking.title,
            startsAt: occStartISO,
            endsAt: occEndISO,
            status: occ.status,
            attendee: { name: attendee.name, email: attendee.email },
          },
        ).catch(() => {});
        await scheduleWorkflowMessages(
          occ.id,
          eventType.organizationId,
          eventType.id,
          occStart,
          occEnd,
        ).catch(() => {});
        if (wantsOverflow) await scheduleOverflowCheck(occ.id, occEnd).catch(() => {});
        if (wantsScribe) await scheduleScribe(occ.id, occEnd).catch(() => {});
        await applyBookingRules({
          bookingId: occ.id,
          hostId: host.id,
          title: booking.title,
          startsAt: occStart,
          endsAt: occEnd,
        }).catch(() => {});
        await reserveTravelBlocks({
          hostId: host.id,
          bookingId: occ.id,
          location: eventType.location,
          startsAt: occStart,
          endsAt: occEnd,
          place: eventType.locationDetail,
        }).catch(() => {});
      } catch (err) {
        logger.error("recurring occurrence skipped", {
          event: "recurrence_skipped",
          index: i,
          err,
        });
      }
    };

    // Occurrences are independent; run them in bounded-concurrency chunks so a
    // long series doesn't serialize ~50 × (calendar write + fan-out) on the
    // request path - while not firing all 51 calendar writes at once.
    const CONCURRENCY = 4;
    const indices = Array.from({ length: recurringCount - 1 }, (_, k) => k + 1);
    for (let c = 0; c < indices.length; c += CONCURRENCY) {
      await Promise.all(indices.slice(c, c + CONCURRENCY).map(finalizeOccurrence));
    }
  }

  // Keep skipped occurrences in chronological order for a stable, readable notice.
  skippedOccurrences.sort((a, b) => a.getTime() - b.getTime());
  return { skippedOccurrences };
}
