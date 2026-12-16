import { and, eq, getDb, gt, inArray, schema } from "@dayotter/db";
import { finishCancellation } from "@dayotter/jobs";

const REASON = "Cancelled in Google Calendar";

/**
 * A host deleted the event of an upcoming booking straight in Google Calendar
 * (outside DayOtter). Google already told the guest, so cancel the booking here
 * with the normal post-cancel side effects (webhooks, CRM, plugins, reminders,
 * freed time) but no guest email and no calendar delete. Past and
 * already-cancelled bookings are left alone. Returns the cancelled booking ids.
 */
export async function cancelBookingsForDeletedEvents(
  calendarId: string,
  externalEventIds: string[],
): Promise<string[]> {
  if (externalEventIds.length === 0) return [];
  const db = getDb();
  // The status flip and the block release commit together, so a crash between
  // them cannot leave a cancelled booking still blocking the host's time.
  const ids = await db.transaction(async (tx) => {
    const cancelled = await tx
      .update(schema.bookings)
      .set({ status: "cancelled", cancelledAt: new Date(), cancelReason: REASON })
      .where(
        and(
          inArray(schema.bookings.status, ["pending", "confirmed"]),
          gt(schema.bookings.startsAt, new Date()),
          inArray(
            schema.bookings.id,
            tx
              .select({ id: schema.bookingReferences.bookingId })
              .from(schema.bookingReferences)
              .where(
                and(
                  eq(schema.bookingReferences.calendarId, calendarId),
                  eq(schema.bookingReferences.provider, "google"),
                  inArray(schema.bookingReferences.externalEventId, externalEventIds),
                ),
              ),
          ),
        ),
      )
      .returning({ id: schema.bookings.id });
    const claimed = cancelled.map((b) => b.id);
    if (claimed.length > 0) {
      await tx.delete(schema.timeBlocks).where(inArray(schema.timeBlocks.bookingId, claimed));
    }
    return claimed;
  });
  if (ids.length === 0) return [];
  const bookings = await db.query.bookings.findMany({
    where: inArray(schema.bookings.id, ids),
    with: { attendees: true },
  });
  for (const b of bookings) await finishCancellation(b, REASON);
  return ids;
}
