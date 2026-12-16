import { cancelBooking } from "@/lib/booking/cancel-booking";
import { withApiKey } from "@/lib/server/api-key";
import { apiBooking } from "@/lib/server/api-scope";
import { NextResponse } from "next/server";
import { z } from "zod";

export const dynamic = "force-dynamic";

const body = z.object({ reason: z.string().max(500).optional() });

/** POST /api/v1/bookings/:uid/cancel { reason? } - cancel a booking. Idempotent:
 * cancelling an already-cancelled booking returns 200 with `alreadyCancelled`. */
export const POST = withApiKey(
  async (caller, request, ctx: { params: Promise<{ uid: string }> }) => {
    const { uid } = await ctx.params;
    const booking = await apiBooking(caller.userId, uid, "manage");
    if (!booking) return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    if (booking.status === "cancelled") {
      return NextResponse.json({ uid, status: "cancelled", alreadyCancelled: true });
    }
    const parsed = body.safeParse(await request.json().catch(() => ({})));
    const reason = parsed.success ? parsed.data.reason?.trim() || undefined : undefined;
    const ok = await cancelBooking(uid, reason);
    return NextResponse.json({ uid, status: "cancelled", alreadyCancelled: !ok });
  },
);
