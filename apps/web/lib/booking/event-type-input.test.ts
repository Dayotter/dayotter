import { describe, expect, it } from "vitest";
import {
  calendarLocationFields,
  eventTypeInputSchema,
  isVideoLocation,
  validateZoomDetail,
} from "./event-type-input";

const valid = {
  title: "Intro Call",
  slug: "intro-call",
  durationMinutes: 30,
  location: "google_meet" as const,
};

describe("eventTypeInputSchema", () => {
  it("accepts a minimal valid event type and applies defaults", () => {
    const r = eventTypeInputSchema.safeParse(valid);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.minimumNoticeMinutes).toBe(60);
      expect(r.data.bookingWindowDays).toBe(60);
      expect(r.data.bufferBeforeMinutes).toBe(0);
      expect(r.data.questions).toEqual([]);
    }
  });

  it("rejects an invalid slug (uppercase / spaces / underscores)", () => {
    expect(eventTypeInputSchema.safeParse({ ...valid, slug: "Intro Call" }).success).toBe(false);
    expect(eventTypeInputSchema.safeParse({ ...valid, slug: "intro_call" }).success).toBe(false);
    expect(eventTypeInputSchema.safeParse({ ...valid, slug: "intro-call-2" }).success).toBe(true);
  });

  it("does not require locationDetail for zoom (auto-created via OAuth)", () => {
    // Zoom without detail should now be valid (meeting auto-created when connected)
    expect(eventTypeInputSchema.safeParse({ ...valid, location: "zoom" }).success).toBe(true);
    expect(
      eventTypeInputSchema.safeParse({ ...valid, location: "zoom", locationDetail: "   " }).success,
    ).toBe(true);
    expect(
      eventTypeInputSchema.safeParse({ ...valid, location: "zoom", locationDetail: "https://z" })
        .success,
    ).toBe(true);
  });

  it("still requires locationDetail for phone/in_person/custom", () => {
    expect(eventTypeInputSchema.safeParse({ ...valid, location: "phone" }).success).toBe(false);
    expect(eventTypeInputSchema.safeParse({ ...valid, location: "in_person" }).success).toBe(false);
    expect(eventTypeInputSchema.safeParse({ ...valid, location: "custom" }).success).toBe(false);
  });

  it("does not require detail for auto-conference locations", () => {
    expect(eventTypeInputSchema.safeParse({ ...valid, location: "ms_teams" }).success).toBe(true);
  });

  it("enforces numeric bounds", () => {
    expect(eventTypeInputSchema.safeParse({ ...valid, durationMinutes: 4 }).success).toBe(false);
    expect(eventTypeInputSchema.safeParse({ ...valid, durationMinutes: 481 }).success).toBe(false);
    expect(eventTypeInputSchema.safeParse({ ...valid, bookingWindowDays: 0 }).success).toBe(false);
  });

  it("validates nested booking questions", () => {
    const withQ = {
      ...valid,
      questions: [{ id: "q1", label: "Topic?", type: "text", required: true }],
    };
    expect(eventTypeInputSchema.safeParse(withQ).success).toBe(true);
    const badType = {
      ...valid,
      questions: [{ id: "q1", label: "x", type: "nope", required: true }],
    };
    expect(eventTypeInputSchema.safeParse(badType).success).toBe(false);
  });

  it("allows an Other free-text response only on dropdown questions", () => {
    const dropdown = {
      ...valid,
      questions: [
        {
          id: "heard_from",
          label: "How did you hear about us?",
          type: "select",
          required: false,
          options: ["Google search", "Referral from someone"],
          allowOther: true,
        },
      ],
    };
    expect(eventTypeInputSchema.safeParse(dropdown).success).toBe(true);
    expect(
      eventTypeInputSchema.safeParse({
        ...dropdown,
        questions: [{ ...dropdown.questions[0], type: "text" }],
      }).success,
    ).toBe(false);
  });
});

describe("calendarLocationFields", () => {
  it("requests a provider conference for auto-conference types", () => {
    expect(calendarLocationFields("google_meet")).toEqual({ createConference: true });
    expect(calendarLocationFields("ms_teams", "ignored")).toEqual({ createConference: true });
  });

  it("carries the detail as location text for the rest", () => {
    expect(calendarLocationFields("zoom", "https://zoom.us/j/1")).toEqual({
      location: "https://zoom.us/j/1",
    });
    expect(calendarLocationFields("in_person", "123 Main St")).toEqual({ location: "123 Main St" });
  });

  it("falls back to a human label when no detail is given", () => {
    expect(calendarLocationFields("phone")).toEqual({ location: "Phone call" });
    expect(calendarLocationFields("zoom", "  ")).toEqual({ location: "Zoom" });
  });

  it("returns nothing when there's no location", () => {
    expect(calendarLocationFields(null)).toEqual({});
    expect(calendarLocationFields(undefined, "x")).toEqual({});
  });
});

describe("validateZoomDetail", () => {
  it("passes when zoom is connected (no detail needed)", () => {
    expect(validateZoomDetail({ location: "zoom" }, true)).toBeNull();
    expect(validateZoomDetail({ location: "zoom", locationDetail: "" }, true)).toBeNull();
  });

  it("fails when zoom is not connected and no detail is provided", () => {
    expect(validateZoomDetail({ location: "zoom" }, false)).toBeTruthy();
    expect(validateZoomDetail({ location: "zoom", locationDetail: "" }, false)).toBeTruthy();
    expect(validateZoomDetail({ location: "zoom", locationDetail: "  " }, false)).toBeTruthy();
  });

  it("passes when zoom is not connected but a detail is provided", () => {
    expect(validateZoomDetail({ location: "zoom", locationDetail: "https://z" }, false)).toBeNull();
  });

  it("ignores non-zoom locations", () => {
    expect(validateZoomDetail({ location: "google_meet" }, false)).toBeNull();
    expect(validateZoomDetail({ location: "phone", locationDetail: "+1" }, false)).toBeNull();
  });

  it("checks zoom entries in the locations menu", () => {
    // Zoom in the menu without detail + not connected → fails
    expect(
      validateZoomDetail(
        { location: "google_meet", locations: [{ type: "zoom", detail: null }] },
        false,
      ),
    ).toBeTruthy();
    // Zoom in the menu with detail + not connected → passes
    expect(
      validateZoomDetail(
        {
          location: "google_meet",
          locations: [{ type: "zoom", detail: "https://z" }],
        },
        false,
      ),
    ).toBeNull();
    // Zoom in the menu without detail + connected → passes
    expect(
      validateZoomDetail(
        { location: "google_meet", locations: [{ type: "zoom", detail: null }] },
        true,
      ),
    ).toBeNull();
  });
});

describe("isVideoLocation", () => {
  it("treats only video platforms as swappable for the host's preference", () => {
    expect(isVideoLocation("google_meet")).toBe(true);
    expect(isVideoLocation("zoom")).toBe(true);
    expect(isVideoLocation("phone")).toBe(false);
    expect(isVideoLocation("in_person")).toBe(false);
    expect(isVideoLocation(null)).toBe(false);
  });
});
