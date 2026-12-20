import { describe, expect, it } from "vitest";
import { startsAsBookingTarget } from "./calendar-connect";

describe("startsAsBookingTarget", () => {
  it("makes the primary calendar the target when the user has none", () => {
    expect(startsAsBookingTarget({ primary: true }, { userHasTarget: false })).toBe(true);
    expect(startsAsBookingTarget({ primary: false }, { userHasTarget: false })).toBe(false);
  });

  it("leaves an existing target alone when another account is connected", () => {
    expect(startsAsBookingTarget({ primary: true }, { userHasTarget: true })).toBe(false);
  });

  it("never targets a read-only calendar", () => {
    expect(startsAsBookingTarget({ primary: true }, { readOnly: true, userHasTarget: false })).toBe(
      false,
    );
  });
});
