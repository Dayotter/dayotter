import { and, eq, getDb, schema } from "@dayotter/db";

type Role = "owner" | "admin" | "member";

/** What an API key may do with an event type or booking. */
export type ApiAccess = "none" | "read" | "manage";

/**
 * The access rule for the public API, kept pure so it is testable without a DB.
 * A key reaches its own event types and bookings, plus team event types (and the
 * bookings on them) for teams its user belongs to. Any member may read and book a
 * team event - the same reach the public team booking page gives - but only a
 * team owner/admin may move, cancel or reassign a booking hosted by someone else.
 */
export function apiAccess(args: {
  callerId: string;
  ownerId: string | null;
  /** The booking's host, when deciding access to a booking. */
  hostId?: string | null;
  teamRole: Role | null;
}): ApiAccess {
  if (args.ownerId === args.callerId || args.hostId === args.callerId) return "manage";
  if (!args.teamRole) return "none";
  return args.teamRole === "member" ? "read" : "manage";
}

async function teamRole(teamId: string | null, userId: string): Promise<Role | null> {
  if (!teamId) return null;
  const m = await getDb().query.teamMembers.findFirst({
    where: and(eq(schema.teamMembers.teamId, teamId), eq(schema.teamMembers.userId, userId)),
    columns: { role: true },
  });
  return m?.role ?? null;
}

/** An event type the caller may book through the API (own, or a team they're on). */
export async function apiEventType(callerId: string, eventTypeId: string) {
  const eventType = await getDb().query.eventTypes.findFirst({
    where: eq(schema.eventTypes.id, eventTypeId),
  });
  if (!eventType) return null;
  const role = await teamRole(eventType.teamId, callerId);
  const access = apiAccess({ callerId, ownerId: eventType.ownerId, teamRole: role });
  return access === "none" ? null : eventType;
}

/** A booking the caller may see (or, with `manage`, change) through the API. */
export async function apiBooking(callerId: string, uid: string, need: "read" | "manage") {
  const booking = await getDb().query.bookings.findFirst({
    where: eq(schema.bookings.uid, uid),
    with: {
      host: { columns: { id: true, name: true, email: true } },
      attendees: { columns: { name: true, email: true } },
      eventType: { columns: { id: true, ownerId: true, teamId: true, schedulingType: true } },
    },
  });
  if (!booking) return null;
  const role = await teamRole(booking.eventType?.teamId ?? null, callerId);
  const access = apiAccess({
    callerId,
    ownerId: booking.eventType?.ownerId ?? null,
    hostId: booking.hostId,
    teamRole: role,
  });
  if (access === "none" || (need === "manage" && access !== "manage")) return null;
  return booking;
}
