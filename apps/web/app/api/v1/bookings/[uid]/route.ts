import { withApiKey } from "@/lib/server/api-key";
import { apiBooking } from "@/lib/server/api-scope";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/bookings/:uid - one booking with its assigned host, location and
 * meeting link. Reachable for your own bookings and your teams' bookings. */
export const GET = withApiKey(
  async (caller, _request, ctx: { params: Promise<{ uid: string }> }) => {
    const { uid } = await ctx.params;
    const b = await apiBooking(caller.userId, uid, "read");
    if (!b) return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    return NextResponse.json({
      booking: {
        uid: b.uid,
        eventTypeId: b.eventTypeId,
        title: b.title,
        status: b.status,
        startsAt: b.startsAt.toISOString(),
        endsAt: b.endsAt.toISOString(),
        timezone: b.timezone,
        host: b.host ? { id: b.host.id, name: b.host.name, email: b.host.email } : null,
        locationType: b.locationType,
        location: b.location,
        meetingUrl: b.meetingUrl,
        notes: b.description,
        cancelReason: b.cancelReason,
        rescheduleReason: b.rescheduleReason,
        attendees: b.attendees,
      },
    });
  },
);
