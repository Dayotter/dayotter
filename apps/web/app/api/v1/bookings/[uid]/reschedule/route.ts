import { RescheduleError, rescheduleBooking } from "@/lib/booking/reschedule-booking";
import { rescheduleInput } from "@/lib/booking/reschedule-input";
import { withApiKey } from "@/lib/server/api-key";
import { apiBooking } from "@/lib/server/api-scope";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** POST /api/v1/bookings/:uid/reschedule { start, reason? } - move a booking to a
 * new time with the same host. Emails, calendar and reminders follow, and a
 * `booking.rescheduled` webhook fires. */
export const POST = withApiKey(
  async (caller, request, ctx: { params: Promise<{ uid: string }> }) => {
    const { uid } = await ctx.params;
    if (!(await apiBooking(caller.userId, uid, "manage"))) {
      return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    }
    const parsed = rescheduleInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Invalid start time" }, { status: 400 });
    try {
      await rescheduleBooking(uid, parsed.data.start, parsed.data.reason?.trim() || undefined);
      return NextResponse.json({ uid, status: "rescheduled" });
    } catch (err) {
      if (err instanceof RescheduleError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      return NextResponse.json({ error: "Could not reschedule booking" }, { status: 500 });
    }
  },
);
