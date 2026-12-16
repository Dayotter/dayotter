import { withApiKey } from "@/lib/server/api-key";
import { and, eq, getDb, inArray, or, schema } from "@dayotter/db";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/event-types - the account's active event types, plus the active
 * event types of every team the account is a member of (`teamId` set). */
export const GET = withApiKey(async (caller) => {
  const db = getDb();
  const memberships = await db.query.teamMembers.findMany({
    where: eq(schema.teamMembers.userId, caller.userId),
    columns: { teamId: true },
  });
  const teamIds = memberships.map((m) => m.teamId);
  const scope =
    teamIds.length > 0
      ? or(eq(schema.eventTypes.ownerId, caller.userId), inArray(schema.eventTypes.teamId, teamIds))
      : eq(schema.eventTypes.ownerId, caller.userId);

  const rows = await db.query.eventTypes.findMany({
    where: and(scope, eq(schema.eventTypes.isActive, true)),
    columns: {
      id: true,
      slug: true,
      title: true,
      description: true,
      durationMinutes: true,
      location: true,
      locations: true,
      price: true,
      currency: true,
      teamId: true,
      schedulingType: true,
    },
  });
  return NextResponse.json({ eventTypes: rows });
});
