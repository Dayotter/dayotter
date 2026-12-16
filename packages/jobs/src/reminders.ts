import { eq, getDb, schema } from "@dayotter/db";
import { cancelReminder } from "./index";

/** Cancel pending reminder jobs and delete the rows for a booking. */
export async function clearBookingReminders(bookingId: string): Promise<void> {
  const db = getDb();
  const existing = await db.query.scheduledReminders.findMany({
    where: eq(schema.scheduledReminders.bookingId, bookingId),
  });
  await Promise.all(
    existing.filter((r) => !r.sentAt).map((r) => cancelReminder(r.id).catch(() => {})),
  );
  await db
    .delete(schema.scheduledReminders)
    .where(eq(schema.scheduledReminders.bookingId, bookingId));
}
