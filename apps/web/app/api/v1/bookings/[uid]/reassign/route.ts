import { ReassignError, reassignBooking } from "@/lib/booking/reassign-booking";
import { withApiKey } from "@/lib/server/api-key";
import { apiBooking } from "@/lib/server/api-scope";
import { NextResponse } from "next/server";
import { z } from "zod";

export const dynamic = "force-dynamic";

const body = z.object({
  /** A specific team host to move the booking to; omit to let round-robin pick. */
  userId: z.string().uuid().optional(),
  reason: z.string().max(500).optional(),
});

/** POST /api/v1/bookings/:uid/reassign { userId?, reason? } - hand a round-robin
 * team booking to another host who is free at the same time. Needs team
 * owner/admin unless you host the booking yourself. */
export const POST = withApiKey(
  async (caller, request, ctx: { params: Promise<{ uid: string }> }) => {
    const { uid } = await ctx.params;
    if (!(await apiBooking(caller.userId, uid, "manage"))) {
      return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    }
    const parsed = body.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid" },
        { status: 400 },
      );
    }
    try {
      const r = await reassignBooking(uid, {
        toUserId: parsed.data.userId,
        reason: parsed.data.reason?.trim() || undefined,
      });
      return NextResponse.json({
        uid,
        host: { id: r.hostId, name: r.hostName },
        meetingUrl: r.meetingUrl,
      });
    } catch (err) {
      if (err instanceof ReassignError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      return NextResponse.json({ error: "Could not reassign booking" }, { status: 500 });
    }
  },
);
