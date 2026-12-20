import { z } from "zod";
import { unknownTitlePlaceholders } from "./booking-title";
import { CURRENCIES } from "./money";

/** Location / meeting types a host can pick for an event type. */
export const LOCATION_TYPES = [
  "google_meet",
  "ms_teams",
  "zoom",
  "jitsi",
  "phone",
  "in_person",
  "custom",
] as const;

export type LocationTypeValue = (typeof LOCATION_TYPES)[number];

/** Location types that auto-generate a conference link (no detail needed). */
export const AUTO_CONFERENCE: LocationTypeValue[] = ["google_meet", "ms_teams"];

/** Video-meeting location types: the ones a team's host-preference mode may swap
 * for the host's own platform. Phone, in-person and custom places are never swapped. */
export const VIDEO_LOCATIONS: string[] = ["google_meet", "zoom", "ms_teams", "jitsi"];

export function isVideoLocation(type: string | null | undefined): boolean {
  return !!type && VIDEO_LOCATIONS.includes(type);
}

/** Location types where the host must supply a detail (link / number / address). */
export const NEEDS_DETAIL: LocationTypeValue[] = ["phone", "in_person", "custom"];

export const LOCATION_LABELS: Record<LocationTypeValue, string> = {
  google_meet: "Google Meet",
  ms_teams: "Microsoft Teams",
  zoom: "Zoom",
  jitsi: "Jitsi Meet",
  phone: "Phone call",
  in_person: "In person",
  custom: "Custom",
};

/** One location option offered by an event type. */
export interface LocationOption {
  type: LocationTypeValue;
  detail?: string | null;
}

export const locationOptionSchema = z.object({
  type: z.enum(LOCATION_TYPES),
  detail: z.string().max(500).nullish(),
});

/**
 * The list of locations a booker may choose from for an event type. When the event
 * type has an explicit `locations` list, that is the menu; otherwise it's the single
 * `location`/`locationDetail`. Deduped by type so a stale mirror row can't double up.
 */
export function offeredLocations(et: {
  location: string;
  locationDetail?: string | null;
  locations?: { type: string; detail?: string | null }[] | null;
}): LocationOption[] {
  const raw =
    et.locations && et.locations.length > 0
      ? et.locations
      : [{ type: et.location, detail: et.locationDetail ?? null }];
  const seen = new Set<string>();
  const out: LocationOption[] = [];
  for (const l of raw) {
    if (!LOCATION_TYPES.includes(l.type as LocationTypeValue) || seen.has(l.type)) continue;
    seen.add(l.type);
    out.push({ type: l.type as LocationTypeValue, detail: l.detail ?? null });
  }
  return out.length > 0 ? out : [{ type: "google_meet", detail: null }];
}

/**
 * Resolve the booker's chosen location against what the event type actually offers.
 * Returns the matching option, defaults to the first when none was chosen, or `null`
 * when the booker picked a type that isn't on the menu (the caller should reject it).
 */
export function resolveChosenLocation(
  et: {
    location: string;
    locationDetail?: string | null;
    locations?: { type: string; detail?: string | null }[] | null;
  },
  chosen?: string | null,
): LocationOption | null {
  const offered = offeredLocations(et);
  if (!chosen) return offered[0] ?? null;
  return offered.find((o) => o.type === chosen) ?? null;
}

/**
 * Map a chosen location to the fields a calendar write understands. Auto-conference
 * types (Meet / Teams) request a provider-generated link; everything else carries its
 * detail (or a human label) as the event's location text. Best-effort - the richer
 * Zoom/Jitsi link minting only runs on the public booking path (see finalize-booking).
 */
export function calendarLocationFields(
  type?: LocationTypeValue | null,
  detail?: string | null,
): { location?: string; createConference?: boolean } {
  if (!type) return {};
  if (AUTO_CONFERENCE.includes(type)) return { createConference: true };
  const text = detail?.trim();
  return { location: text && text.length > 0 ? text : LOCATION_LABELS[type] };
}

export const LOCATION_DETAIL_PLACEHOLDER: Record<LocationTypeValue, string> = {
  google_meet: "",
  ms_teams: "",
  zoom: "Optional fallback link (auto-created when Zoom is connected)",
  jitsi: "",
  phone: "+1 555 123 4567 (or 'I'll call you')",
  in_person: "123 Main St, or a place to meet",
  custom: "How and where to meet",
};

/**
 * Preset event colours - stored as token names (not hex) so they resolve through
 * the design system's `--color-*` vars and adapt to light/dark automatically.
 */
export const EVENT_COLORS = ["violet", "mint", "amber", "coral", "sky"] as const;
export type EventColor = (typeof EVENT_COLORS)[number];

/** Token name → CSS variable for rendering an event colour anywhere in the app. */
export const EVENT_COLOR_VAR: Record<EventColor, string> = {
  violet: "var(--color-accent)",
  mint: "var(--color-mint)",
  amber: "var(--color-amber)",
  coral: "var(--color-coral)",
  sky: "var(--color-sky)",
};

/** Resolve a stored colour (possibly null/legacy) to a CSS variable, default violet. */
export function eventColorVar(color: string | null | undefined): string {
  return color && color in EVENT_COLOR_VAR
    ? EVENT_COLOR_VAR[color as EventColor]
    : EVENT_COLOR_VAR.violet;
}

/**
 * The full editable field set for an event type - shared by the create (`POST`)
 * and update (`PUT`) API routes and the client form so validation stays in one
 * place. Every field maps directly to a column the availability engine already
 * honours (buffers, minimum notice, booking window).
 */
/** Field types a host can add to an event type's intake form. */
export const QUESTION_TYPES = ["text", "textarea", "email", "phone", "select", "checkbox"] as const;

export const QUESTION_TYPE_LABELS: Record<(typeof QUESTION_TYPES)[number], string> = {
  text: "Short text",
  textarea: "Long text",
  email: "Email",
  phone: "Phone",
  select: "Dropdown",
  checkbox: "Checkbox",
};

export const bookingQuestionSchema = z
  .object({
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(200),
    type: z.enum(QUESTION_TYPES),
    required: z.boolean().default(false),
    options: z.array(z.string().min(1).max(120)).max(20).optional(),
    /** Add an Other choice that reveals a free-text input on the booking page. */
    allowOther: z.boolean().optional(),
  })
  .superRefine((question, ctx) => {
    if (question.allowOther && question.type !== "select") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["allowOther"],
        message: "allowOther is only valid for dropdown questions",
      });
    }
  });

export type BookingQuestionInput = z.infer<typeof bookingQuestionSchema>;

export const eventTypeInputSchema = z
  .object({
    title: z.string().min(1).max(120),
    slug: z
      .string()
      .min(1)
      .max(60)
      .regex(/^[a-z0-9-]+$/, "lowercase letters, numbers and dashes only"),
    durationMinutes: z.number().int().min(5).max(480),
    description: z.string().max(2000).optional(),
    location: z.enum(LOCATION_TYPES).default("google_meet"),
    locationDetail: z.string().max(500).optional(),
    /**
     * Multiple locations the booker can choose from (e.g. Zoom OR phone OR in
     * person). null/empty = just the single `location` above. When set, the API
     * mirrors the first entry into `location`/`locationDetail`.
     */
    locations: z.array(locationOptionSchema).max(6).nullable().default(null),
    /**
     * How the meeting platform is resolved at booking time.
     * "fixed" (default) - the event type's `location` is always used.
     * "host_preference" - for team events, use the resolved host's preferred
     * platform, falling back to `location` when the host has no connection.
     */
    locationMode: z.enum(["fixed", "host_preference"]).default("fixed"),
    bufferBeforeMinutes: z.number().int().min(0).max(240).default(0),
    bufferAfterMinutes: z.number().int().min(0).max(240).default(0),
    // 0 = no minimum; capped at 30 days.
    minimumNoticeMinutes: z.number().int().min(0).max(43_200).default(60),
    /** Slot cadence (null = every `durationMinutes`). */
    slotIntervalMinutes: z.number().int().min(5).max(240).nullable().default(null),
    offsetStartMinutes: z.number().int().min(0).max(120).default(0),
    /** Minimum free time enforced around the host's own bookings. */
    minimumGapMinutes: z.number().int().min(0).max(240).default(0),
    /** Alternate durations the booker can choose (null/empty = fixed duration). */
    durationOptions: z.array(z.number().int().min(5).max(480)).max(6).nullable().default(null),
    bookingWindowDays: z.number().int().min(1).max(730).default(60),
    /** Cap confirmed bookings per day (null = unlimited). */
    dailyBookingLimit: z.number().int().min(1).max(100).nullable().default(null),
    /** Cap confirmed bookings per host-local week (null = unlimited). */
    weeklyBookingLimit: z.number().int().min(1).max(500).nullable().default(null),
    /** Cap bookings per host-local calendar month (null = unlimited). */
    monthlyBookingLimit: z.number().int().min(1).max(2000).nullable().default(null),
    /** Cap bookings per host-local calendar year (null = unlimited). */
    yearlyBookingLimit: z.number().int().min(1).max(20000).nullable().default(null),
    /** Group event capacity: seats per slot (1 = a normal 1:1 event). */
    maxAttendees: z.number().int().min(1).max(1000).default(1),
    /** Recurring meetings: occurrences per booking (1 = single) + cadence. */
    recurringCount: z.number().int().min(1).max(52).default(1),
    recurringFrequency: z.enum(["weekly", "biweekly", "monthly"]).default("weekly"),
    /**
     * Access code the booker must enter before booking.
     * `undefined` = leave unchanged (edit), `null` = remove, string = set.
     */
    accessCode: z.string().trim().min(1).max(64).nullable().optional(),
    /** Hidden from the public profile listing (still bookable by direct link). */
    isPrivate: z.boolean().default(false),
    requiresConfirmation: z.boolean().default(false),
    /** Send the booker here after booking instead of the DayOtter confirmation. */
    redirectUrl: z.string().url().max(500).nullable().default(null),
    /** Colour token used to visually tag this event type across the app. */
    color: z.enum(EVENT_COLORS).nullable().default(null),
    /** Price to book, in the currency's minor units (cents). null/0 = free. */
    price: z.number().int().min(0).max(100_000_000).nullable().default(null),
    currency: z.enum(CURRENCIES).default("usd"),
    /** Charge only this deposit (< price) to book. null = charge full price. */
    depositAmount: z.number().int().min(0).max(100_000_000).nullable().default(null),
    questions: z.array(bookingQuestionSchema).max(20).default([]),
    /** Calendar title template; null/empty = the plain title. */
    titleTemplate: z.string().trim().max(300).nullable().optional(),
    /** Which availability schedule this event type uses. null = the default. */
    scheduleId: z.string().uuid().nullable().default(null),
  })
  .refine(
    (d) =>
      !NEEDS_DETAIL.includes(d.location) ||
      Boolean(d.locationDetail && d.locationDetail.trim().length > 0),
    { message: "Add the details for this location type", path: ["locationDetail"] },
  )
  .refine((d) => unknownTitlePlaceholders(d.titleTemplate, d.questions).length === 0, {
    message: "The calendar title uses a field that isn't a booking question",
    path: ["titleTemplate"],
  })
  .refine(
    (d) =>
      !d.locations ||
      d.locations.every(
        (l) => !NEEDS_DETAIL.includes(l.type) || Boolean(l.detail && l.detail.trim().length > 0),
      ),
    { message: "Add the details for each location that needs them", path: ["locations"] },
  )
  .refine(
    (d) => !d.locations || new Set(d.locations.map((l) => l.type)).size === d.locations.length,
    { message: "Each location can only be added once", path: ["locations"] },
  );

export type EventTypeInput = z.infer<typeof eventTypeInputSchema>;

/**
 * Check that every Zoom location in the event type has a manual link when the
 * host does NOT have an active Zoom OAuth connection. Without OAuth, meetings
 * are never auto-created, so an empty detail would leave the booking linkless.
 * Returns an error message, or null when the data is valid.
 */
export function validateZoomDetail(
  d: {
    location: string;
    locationDetail?: string | null;
    locations?: { type: string; detail?: string | null }[] | null;
  },
  zoomConnected: boolean,
): string | null {
  if (zoomConnected) return null;
  const hasDetail = (v?: string | null) => Boolean(v?.trim());
  // Single-location zoom without a manual link.
  if (d.location === "zoom" && !hasDetail(d.locationDetail)) {
    return "Add a Zoom link for this event type, or connect Zoom in Settings to auto-create meetings.";
  }
  // Menu-based zoom entry without a manual link.
  if (d.locations?.some((l) => l.type === "zoom" && !hasDetail(l.detail))) {
    return "Add a Zoom link for each Zoom location, or connect Zoom in Settings to auto-create meetings.";
  }
  return null;
}
