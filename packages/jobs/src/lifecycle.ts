import { logger } from "@dayotter/core";
import { and, eq, getDb, isNull, schema } from "@dayotter/db";
import { runPluginBookingHooks } from "@dayotter/plugin-host";
import { enqueueCrmSync, enqueueWebhook } from "./index";
import { clearBookingReminders } from "./reminders";

type LifecycleAction = "created" | "rescheduled" | "cancelled";

const WEBHOOK_EVENT = {
  created: "booking.created",
  rescheduled: "booking.rescheduled",
  cancelled: "booking.cancelled",
} as const;

/** Events the platform emits. Consumers subscribe to `["*"]` or a subset. */
export type WebhookEvent = (typeof WEBHOOK_EVENT)[LifecycleAction];

/**
 * Fan out an event to a user's enabled webhook endpoints: persist a delivery
 * row per endpoint and enqueue it for signed delivery. Best-effort - a webhook
 * problem must never break the booking flow, so all errors are swallowed.
 */
export async function emitWebhook(
  userId: string,
  event: WebhookEvent,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const db = getDb();
    const endpoints = await db.query.webhookEndpoints.findMany({
      where: and(
        eq(schema.webhookEndpoints.userId, userId),
        isNull(schema.webhookEndpoints.disabledAt),
      ),
    });
    const targets = endpoints.filter((e) => e.events.includes("*") || e.events.includes(event));
    if (targets.length === 0) return;

    const payload = { event, createdAt: new Date().toISOString(), data };

    for (const endpoint of targets) {
      const [delivery] = await db
        .insert(schema.webhookDeliveries)
        .values({ endpointId: endpoint.id, event, payload })
        .returning({ id: schema.webhookDeliveries.id });
      if (delivery) await enqueueWebhook(delivery.id);
    }

    logger.info("webhook emitted", {
      event: "webhook_emitted",
      hookEvent: event,
      userId,
      endpoints: targets.length,
    });
  } catch (err) {
    logger.error("webhook emit failed", { event: "webhook_emit_failed", userId, err });
  }
}

/** The common shape the CRM sync + plugin hooks receive for a booking change. */
export interface BookingDescriptor {
  bookingId: string;
  uid: string;
  hostId: string;
  eventTypeId: string | null;
  title: string;
  /** ISO-8601 UTC. */
  startsAt: string;
  endsAt: string;
  attendees: { name: string | null; email: string }[];
  reason?: string | null;
}

/**
 * The single place a booking lifecycle change fans out to its side effects:
 * the host's webhook endpoints, CRM sync, and enabled plugin hooks. Each event's
 * webhook payload is passed in (they legitimately differ); the CRM + plugin
 * payloads are derived once from the descriptor. All best-effort - a side-effect
 * failure never blocks or throws into the booking flow.
 */
export async function fanOutBookingLifecycle(
  action: LifecycleAction,
  booking: BookingDescriptor,
  webhookData: Record<string, unknown>,
): Promise<void> {
  await emitWebhook(booking.hostId, WEBHOOK_EVENT[action], webhookData);
  await enqueueCrmSync({ bookingId: booking.bookingId, action }).catch(() => {});
  await runPluginBookingHooks(action, {
    bookingId: booking.bookingId,
    uid: booking.uid,
    hostId: booking.hostId,
    eventTypeId: booking.eventTypeId,
    title: booking.title,
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    attendees: booking.attendees,
    reason: booking.reason ?? null,
  });
}

/** A booking that was just flipped to `cancelled`. */
export interface CancelledBooking {
  id: string;
  uid: string;
  hostId: string | null;
  eventTypeId: string | null;
  title: string;
  startsAt: Date;
  endsAt: Date;
  isGroup: boolean;
  attendees: { name: string | null; email: string }[];
}

/**
 * Everything that follows a booking being marked cancelled, shared by the
 * in-app cancel and the Google-side cancel: drop its reminders and reserved
 * blocks, reclaim the freed time as a focus block when the host opted in, and
 * fan the `cancelled` event out (webhooks, CRM, plugins). Guest email and the
 * calendar delete stay with the caller.
 */
export async function finishCancellation(
  booking: CancelledBooking,
  reason?: string | null,
): Promise<void> {
  const db = getDb();
  await clearBookingReminders(booking.id);

  // Release travel / prep / buffer blocks this booking reserved (else the time
  // stays blocked forever).
  await db
    .delete(schema.timeBlocks)
    .where(eq(schema.timeBlocks.bookingId, booking.id))
    .catch(() => {});

  // Smart rescheduling: if the host opted in, reclaim a cancelled FUTURE 1:1's
  // freed time as a focus block rather than re-opening it for booking. Group
  // events are skipped (other attendees may still hold the slot). Standalone
  // block (no bookingId) so the host can drop it from the block manager.
  if (booking.hostId && !booking.isGroup && booking.startsAt.getTime() > Date.now()) {
    const prefs = await db.query.userPreferences.findFirst({
      where: eq(schema.userPreferences.userId, booking.hostId),
      columns: { reclaimCancelledTime: true },
    });
    if (prefs?.reclaimCancelledTime) {
      await db
        .insert(schema.timeBlocks)
        .values({
          userId: booking.hostId,
          title: "Focus (freed up)",
          kind: "focus",
          source: "reclaimed",
          startsAt: booking.startsAt,
          endsAt: booking.endsAt,
        })
        .catch((err) =>
          logger.warn("reclaim focus block failed", { event: "reclaim_failed", err }),
        );
    }
  }

  if (booking.hostId) {
    const startsAt = booking.startsAt.toISOString();
    const endsAt = booking.endsAt.toISOString();
    await fanOutBookingLifecycle(
      "cancelled",
      {
        bookingId: booking.id,
        uid: booking.uid,
        hostId: booking.hostId,
        eventTypeId: booking.eventTypeId,
        title: booking.title,
        startsAt,
        endsAt,
        attendees: booking.attendees.map((a) => ({ name: a.name, email: a.email })),
        reason: reason ?? null,
      },
      {
        uid: booking.uid,
        eventTypeId: booking.eventTypeId,
        title: booking.title,
        startsAt,
        endsAt,
        reason: reason ?? null,
      },
    );
  }
}
