import { describe, expect, it } from "vitest";
import { apiAccess } from "./api-scope";

const me = "user-me";

describe("apiAccess", () => {
  it("manages your own event types and bookings you host", () => {
    expect(apiAccess({ callerId: me, ownerId: me, teamRole: null })).toBe("manage");
    expect(apiAccess({ callerId: me, ownerId: null, hostId: me, teamRole: "member" })).toBe(
      "manage",
    );
  });

  it("lets team members read and book, but only owners/admins manage others' bookings", () => {
    expect(apiAccess({ callerId: me, ownerId: null, hostId: "other", teamRole: "member" })).toBe(
      "read",
    );
    expect(apiAccess({ callerId: me, ownerId: null, hostId: "other", teamRole: "admin" })).toBe(
      "manage",
    );
    expect(apiAccess({ callerId: me, ownerId: null, hostId: "other", teamRole: "owner" })).toBe(
      "manage",
    );
  });

  it("refuses anything outside your account and teams", () => {
    expect(apiAccess({ callerId: me, ownerId: "other", teamRole: null })).toBe("none");
    expect(apiAccess({ callerId: me, ownerId: null, hostId: "other", teamRole: null })).toBe(
      "none",
    );
  });
});
