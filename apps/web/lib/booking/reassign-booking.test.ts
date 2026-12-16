import { describe, expect, it } from "vitest";
import { type ReassignCandidate, pickReassignHost } from "./reassign-booking";

const c = (userId: string, free: boolean, currentLoad = 0, priority = 1): ReassignCandidate => ({
  userId,
  free,
  currentLoad,
  priority,
});

describe("pickReassignHost", () => {
  it("picks the least-loaded free host other than the current one", () => {
    const r = pickReassignHost([c("cur", false), c("a", true, 3), c("b", true, 1)], "cur");
    expect(r).toEqual({ userId: "b" });
  });

  it("skips hosts who aren't free", () => {
    const r = pickReassignHost([c("cur", false), c("a", false), c("b", true, 9)], "cur");
    expect(r).toEqual({ userId: "b" });
  });

  it("reports when nobody else is free", () => {
    const r = pickReassignHost([c("cur", false), c("a", false)], "cur");
    expect(r).toEqual({ error: "No other host is free", status: 409 });
  });

  it("honours a named host only when they're free", () => {
    const list = [c("cur", false), c("a", true, 5), c("b", false)];
    expect(pickReassignHost(list, "cur", "a")).toEqual({ userId: "a" });
    expect(pickReassignHost(list, "cur", "b")).toMatchObject({ status: 409 });
    expect(pickReassignHost(list, "cur", "zzz")).toMatchObject({ status: 400 });
    expect(pickReassignHost(list, "cur", "cur")).toMatchObject({ status: 409 });
  });
});
