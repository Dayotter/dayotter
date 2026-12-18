import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One Zoom user ("team@zoom") linked by two DayOtter users. Each row holds its
// credentials as plain JSON (encryption is stubbed to identity).
type Row = {
  id: string;
  userId: string;
  provider: string;
  externalAccountId: string;
  status: string;
  credentials: string;
  lastError: string | null;
};
const rows: Row[] = [];
/** Credentials to hand out on the next read of a row, instead of the stored ones. */
const staleRead = new Map<string, string>();
const creds = (refreshToken: string, expiresAt: number) =>
  JSON.stringify({ accessToken: `at-${refreshToken}`, refreshToken, expiresAt });

vi.mock("../server/env", () => ({
  env: { ZOOM_CLIENT_ID: "id", ZOOM_CLIENT_SECRET: "secret", APP_URL: "https://app.test" },
}));
vi.mock("@dayotter/core", () => ({
  logger: { error: vi.fn() },
  encryptJson: (v: unknown) => JSON.stringify(v),
  decryptJson: (s: string) => JSON.parse(s),
}));
// Conditions are passed through as plain predicates.
vi.mock("@dayotter/db", () => {
  const col = (name: string) => name;
  return {
    schema: {
      conferencingConnections: {
        id: col("id"),
        userId: col("userId"),
        provider: col("provider"),
        status: col("status"),
        externalAccountId: col("externalAccountId"),
      },
    },
    eq: (field: keyof Row, value: string) => (r: Row) => r[field] === value,
    and:
      (...preds: ((r: Row) => boolean)[]) =>
      (r: Row) =>
        preds.every((p) => p(r)),
    getDb: () => ({
      query: {
        conferencingConnections: {
          findFirst: async ({ where }: { where: (r: Row) => boolean }) => {
            const row = rows.find(where);
            const stale = row && staleRead.get(row.id);
            if (!row || !stale) return row;
            staleRead.delete(row.id);
            return { ...row, credentials: stale };
          },
        },
      },
      update: () => ({
        set: (patch: Partial<Row>) => ({
          where: async (where: (r: Row) => boolean) => {
            for (const r of rows) if (where(r)) Object.assign(r, patch);
          },
          catch: () => undefined,
        }),
      }),
    }),
  };
});

const { createZoomMeeting } = await import("./zoom");

function zoomApi(validRefreshTokens: Set<string>) {
  let n = 0;
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/oauth/token")) {
      const rt = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
      if (!validRefreshTokens.has(rt)) return new Response("{}", { status: 400 });
      validRefreshTokens.delete(rt); // Zoom: a refresh token works once
      const next = `rt${++n}`;
      validRefreshTokens.add(next);
      return Response.json({ access_token: `at-${next}`, refresh_token: next, expires_in: 3600 });
    }
    return Response.json({ join_url: "https://zoom.test/j/1" }, { status: 201 });
  });
}

const meeting = {
  topic: "Demo",
  startISO: "2026-12-19T10:00:00Z",
  durationMinutes: 30,
  timezone: "UTC",
};

beforeEach(() => {
  rows.length = 0;
  staleRead.clear();
  for (const userId of ["alice", "bob"]) {
    rows.push({
      id: `c-${userId}`,
      userId,
      provider: "zoom",
      externalAccountId: "team@zoom",
      status: "active",
      credentials: creds("rt0", 0),
      lastError: null,
    });
  }
});
afterEach(() => vi.unstubAllGlobals());

describe("Zoom connections that share one Zoom user", () => {
  it("stores a refreshed token on every connection to that Zoom user", async () => {
    vi.stubGlobal("fetch", zoomApi(new Set(["rt0"])));

    expect(await createZoomMeeting("alice", meeting)).toBe("https://zoom.test/j/1");
    // Bob's connection got Alice's rotated token, so his next refresh works.
    expect(JSON.parse(rows[1]!.credentials).refreshToken).toBe("rt1");
    expect(await createZoomMeeting("bob", meeting)).toBe("https://zoom.test/j/1");
  });

  it("retries with the newer stored token when Zoom refuses a stale one", async () => {
    // Another request already rotated the token to rt5 and stored it, but this
    // request read Alice's row just before that and still holds the spent rt0.
    vi.stubGlobal("fetch", zoomApi(new Set(["rt5"])));
    rows[0]!.credentials = creds("rt5", 0);
    rows[1]!.credentials = creds("rt5", 0);
    staleRead.set("c-alice", creds("rt0", 0));

    expect(await createZoomMeeting("alice", meeting)).toBe("https://zoom.test/j/1");
    expect(rows[0]!.lastError).toBeNull();
    expect(JSON.parse(rows[1]!.credentials).refreshToken).toBe(
      JSON.parse(rows[0]!.credentials).refreshToken,
    );
  });
});
