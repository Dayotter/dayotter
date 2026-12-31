import { describe, expect, it } from "vitest";
import { clientIp } from "./rate-limit";

const req = (headers: Record<string, string>) => new Request("https://x.test", { headers });

describe("clientIp", () => {
  it("uses the last X-Forwarded-For hop, not the spoofable leftmost one", () => {
    // A visitor can forge the leftmost entries; the real peer is the last hop our
    // proxy appended. Trusting [0] let them rotate it to dodge every per-IP limit.
    expect(clientIp(req({ "x-forwarded-for": "9.9.9.1, 9.9.9.2, 203.0.113.7" }))).toBe(
      "203.0.113.7",
    );
  });

  it("handles a single entry", () => {
    expect(clientIp(req({ "x-forwarded-for": "8.8.8.8" }))).toBe("8.8.8.8");
  });

  it("skips trailing blank entries", () => {
    expect(clientIp(req({ "x-forwarded-for": "8.8.8.8, " }))).toBe("8.8.8.8");
  });

  it("falls back to x-real-ip when XFF is absent or all blank", () => {
    expect(clientIp(req({ "x-real-ip": "198.51.100.5" }))).toBe("198.51.100.5");
    expect(clientIp(req({ "x-forwarded-for": " , ", "x-real-ip": "198.51.100.5" }))).toBe(
      "198.51.100.5",
    );
  });

  it("returns 'unknown' when nothing identifies the caller", () => {
    expect(clientIp(req({}))).toBe("unknown");
  });
});
