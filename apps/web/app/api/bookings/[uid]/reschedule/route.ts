import {
  RescheduleError,
  rescheduleBooking,
  rescheduleBookingSeries,
} from "@/lib/booking/reschedule-booking";
import { rescheduleInput } from "@/lib/booking/reschedule-input";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ uid: string }> }) {
  const { uid } = await params;
  // Capability-uid only (unauthenticated) + does real work (availability recompute,
  // calendar write, emails) - throttle per uid so a leaked link can't be abused.
  const limited = await enforceRateLimit(request, {
    name: "reschedule",
    limit: 8,
    windowSec: 600,
    key: uid,
  });
  if (limited) return limited;

  const parsed = rescheduleInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid start time" }, { status: 400 });
  }

  const reason = parsed.data.reason?.trim() || undefined;
  try {
    if (parsed.data.scope === "series") {
      const { moved, skipped } = await rescheduleBookingSeries(uid, parsed.data.start, reason);
      return NextResponse.json({ ok: true, moved, skipped, url: `/booking/${uid}` });
    }
    await rescheduleBooking(uid, parsed.data.start, reason);
    return NextResponse.json({ ok: true, url: `/booking/${uid}` });
  } catch (err) {
    if (err instanceof RescheduleError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("[api/reschedule] error:", err);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
