import https from "node:https";
import { assertPublicHttpUrl, resolvePublicIp } from "@dayotter/core";
import ical from "node-ical";
import type { BusyInterval, SyncedEvent } from "./types";

/**
 * The platform's single ICS (iCalendar) fetch + parse implementation. Used both
 * by the SavvyCal booker overlay (apps/web) and the ICS-feed calendar provider
 * (the sync worker). Recurrence-aware and SSRF-hardened - no other module should
 * fetch or parse `.ics` by hand.
 */

const MAX_BYTES = 3_000_000; // 3 MB - plenty for a personal calendar feed
const TIMEOUT_MS = 8_000; // per-socket INACTIVITY timeout
const DEADLINE_MS = 20_000; // total wall-clock budget for the whole download (+ redirects)
const MAX_REDIRECTS = 3;

/**
 * Fetch a calendar feed with SSRF protection: HTTPS-only, hostname + DNS both
 * validated against internal ranges, the connection PINNED to the validated
 * public IP (defeats DNS-rebinding), a size + time cap, and manual redirect
 * handling that re-validates every hop. `webcal://` is rewritten to `https://`.
 */
export async function fetchIcsFeed(
  rawUrl: string,
  redirectsLeft = MAX_REDIRECTS,
  deadline = Date.now() + DEADLINE_MS,
): Promise<string> {
  const normalized = rawUrl.trim().replace(/^webcal:\/\//i, "https://");
  const url = assertPublicHttpUrl(normalized, { requireHttps: true });
  const pinned = await resolvePublicIp(url.hostname);
  const budget = deadline - Date.now();
  if (budget <= 0) throw new Error("feed timed out");

  return await new Promise<string>((resolve, reject) => {
    const req = https.request(
      {
        host: pinned.address, // connect to the validated IP, not a re-resolved host
        servername: url.hostname, // SNI + certificate hostname validation
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { host: url.host, accept: "text/calendar, text/plain" },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Follow a redirect, but re-validate the new URL through the SSRF guard.
        // The deadline carries over so a redirect chain can't reset the budget.
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error("too many redirects"));
          const next = new URL(res.headers.location, url).toString();
          fetchIcsFeed(next, redirectsLeft - 1, deadline).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          return reject(new Error(`feed returned ${status}`));
        }
        // Copy into ONE preallocated buffer, not an array of per-chunk Buffers: a
        // feed streamed in millions of 1-byte chunks would otherwise create a
        // Buffer each and exhaust the heap long before MAX_BYTES was reached.
        const buf = Buffer.allocUnsafe(MAX_BYTES);
        let bytes = 0;
        res.on("data", (c: Buffer) => {
          if (bytes + c.length > MAX_BYTES) return req.destroy(new Error("feed too large"));
          c.copy(buf, bytes);
          bytes += c.length;
        });
        res.on("end", () => resolve(buf.toString("utf8", 0, bytes)));
      },
    );
    // Total wall-clock deadline. The socket `timeout` only fires on INACTIVITY, so
    // a server dripping one byte every few seconds would never be cut off.
    const deadlineTimer = setTimeout(() => req.destroy(new Error("feed timed out")), budget);
    req.on("close", () => clearTimeout(deadlineTimer));
    req.on("timeout", () => req.destroy(new Error("feed timed out")));
    req.on("error", reject);
    req.end();
  });
}

/** `d` as a valid Date, or null. */
function asDate(d: unknown): Date | null {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
}

// Recurrence-expansion safety. parseIcsEvents is reachable by unauthenticated
// callers (the SavvyCal overlay, POST /api/overlay), and node-ical's rrule walks
// period by period from DTSTART synchronously - so a per-second rule, or one with
// an ancient DTSTART, can peg the event loop for every user from one request.
const MAX_VEVENTS = 10_000; // stop reading a feed with absurdly many events
const MAX_RRULE_EXPANSION = 50_000; // skip a rule whose estimated DTSTART..to walk exceeds this
// rrule FREQ enum: YEARLY=0 MONTHLY=1 WEEKLY=2 DAILY=3 HOURLY=4 MINUTELY=5 SECONDLY=6.
const RRULE_FREQ_MINUTELY = 5;
const RRULE_PERIOD_MS = [31_536_000_000, 2_592_000_000, 604_800_000, 86_400_000, 3_600_000];

/** The subset of rrule's normalized options we read to estimate expansion cost. */
interface RRuleOptions {
  freq?: number;
  interval?: number;
  dtstart?: Date;
  bysecond?: number[] | null;
  byminute?: number[] | null;
  byhour?: number[] | null;
  byweekday?: unknown[] | null;
  bymonthday?: number[] | null;
  byyearday?: number[] | null;
  byweekno?: number[] | null;
  bymonth?: number[] | null;
  bysetpos?: number[] | null;
}

/**
 * Whether expanding this RRULE inline is unsafe. The walk from DTSTART is
 * synchronous and uninterruptible (an occurrence cap can't stop it - it only
 * fires for in-window dates, after the pre-window walk is already done), so bound
 * the work BEFORE calling between(): reject minute/second frequencies and
 * sub-minute enumeration outright (no legitimate busy-calendar use, ruinous to
 * expand), and estimate the DTSTART..to expansion for coarser rules. Deliberately
 * conservative - an over-estimate only skips a pathological event, never a normal
 * recurring meeting.
 */
function rruleExpansionTooLarge(options: RRuleOptions | undefined, from: Date, to: Date): boolean {
  if (!options || typeof options.freq !== "number") return false;
  if (options.freq >= RRULE_FREQ_MINUTELY) return true;
  // node-ical auto-fills bysecond/byminute/byhour with the DTSTART's own time
  // (a single value), which is normal; only MULTIPLE seconds mean sub-minute
  // enumeration (e.g. BYSECOND=0,15,30,45), which is the ruinous case.
  if ((options.bysecond?.length ?? 0) > 1) return true;
  const start = options.dtstart instanceof Date ? options.dtstart.getTime() : from.getTime();
  const spanMs = to.getTime() - Math.min(start, from.getTime());
  if (spanMs <= 0) return false;
  const periodMs =
    (RRULE_PERIOD_MS[options.freq] ?? 86_400_000) * Math.max(1, options.interval || 1);
  // Over-count candidates per period by multiplying every BY-expansion present.
  const perPeriod =
    (options.bymonth?.length || 1) *
    (options.byweekno?.length || 1) *
    (options.byyearday?.length || 1) *
    (options.bymonthday?.length || 1) *
    (options.byweekday?.length || 1) *
    (options.byhour?.length || 1) *
    (options.byminute?.length || 1) *
    (options.bysetpos?.length || 1);
  return (spanMs / periodMs) * perPeriod > MAX_RRULE_EXPANSION;
}

interface RawVEvent {
  type?: string;
  uid?: string;
  summary?: string;
  location?: string;
  datetype?: string;
  start?: unknown;
  end?: unknown;
  transparency?: string;
  status?: string;
  rrule?: {
    between: (a: Date, b: Date, inc?: boolean) => Date[];
    options?: RRuleOptions;
  };
  exdate?: Record<string, unknown>;
  recurrences?: Record<
    string,
    { start?: unknown; end?: unknown; recurrenceid?: unknown; status?: unknown }
  >;
}

/**
 * Parse an ICS document into full {@link SyncedEvent}s overlapping [from, to].
 * Recurrence-aware (expands RRULE occurrences, honours EXDATE and moved
 * instances). CANCELLED events are dropped; TRANSPARENT (free) events are kept
 * but flagged `transparency: "transparent"` so callers can include or exclude
 * them. Each occurrence gets a stable `externalEventId` (UID, plus the instant
 * for recurrence instances) so it upserts idempotently. Best-effort - exotic
 * timezone/recurrence edge cases may be approximate.
 */
export function parseIcsEvents(icsText: string, from: Date, to: Date): SyncedEvent[] {
  let data: Record<string, unknown>;
  try {
    data = ical.parseICS(icsText) as Record<string, unknown>;
  } catch {
    return [];
  }

  const out: SyncedEvent[] = [];
  const overlaps = (s: Date, e: Date) => s < to && e > from;
  let vevents = 0;

  for (const key of Object.keys(data)) {
    const ev = data[key] as RawVEvent;
    if (!ev || ev.type !== "VEVENT") continue;
    if (++vevents > MAX_VEVENTS) break; // a feed with absurdly many events
    if (ev.status === "CANCELLED") continue;

    const start = asDate(ev.start);
    if (!start) continue;
    const end = asDate(ev.end) ?? new Date(start.getTime() + 30 * 60_000);
    const durationMs = Math.max(end.getTime() - start.getTime(), 0);

    const uid = ev.uid || key;
    const transparency = ev.transparency === "TRANSPARENT" ? "transparent" : "opaque";
    const allDay = ev.datetype === "date";
    const base = {
      title: ev.summary,
      location: ev.location,
      transparency,
      allDay,
    } satisfies Partial<SyncedEvent>;

    if (ev.rrule) {
      // Skip a rule that would be ruinous to expand inline rather than block the
      // event loop for every user. A pathological recurring event just won't show
      // as busy; the rest of the feed is unaffected.
      if (rruleExpansionTooLarge(ev.rrule.options, from, to)) continue;
      const exdates = new Set(
        Object.values(ev.exdate ?? {})
          .map((d) => asDate(d)?.getTime())
          .filter((t): t is number => t != null),
      );
      // Occurrences replaced by a moved or cancelled instance (RECURRENCE-ID) must
      // be dropped from the rule expansion. node-ical still returns the original
      // from rrule.between AND exposes the override in `recurrences`, so without
      // this both the old and new time would show busy, and a cancelled one would
      // never free up. Skip the overridden originals, the same way EXDATEs are.
      const overridden = new Set(
        Object.values(ev.recurrences ?? {})
          .map((r) => asDate(r.recurrenceid)?.getTime())
          .filter((t): t is number => t != null),
      );
      for (const raw of ev.rrule.between(from, to, true)) {
        const occ = asDate(raw);
        if (!occ) continue;
        // node-ical's rrule returns each occurrence shifted by the SERVER's local
        // tz offset (it treats the UTC dtstart as wall-clock). Undo that so the
        // instant is correct regardless of where this runs. (UTC server → no-op.)
        const oStart = new Date(occ.getTime() + occ.getTimezoneOffset() * 60_000);
        if (
          exdates.has(oStart.getTime()) ||
          exdates.has(occ.getTime()) ||
          overridden.has(oStart.getTime()) ||
          overridden.has(occ.getTime())
        )
          continue;
        const oEnd = new Date(oStart.getTime() + durationMs);
        out.push({
          ...base,
          externalEventId: `${uid}#${oStart.toISOString()}`,
          start: oStart,
          end: oEnd,
          isRecurring: true,
          recurringEventId: uid,
        });
      }
      // Moved/overridden instances (RECURRENCE-ID) node-ical exposes separately.
      // A cancelled override frees its slot, so don't add it back as busy.
      for (const r of Object.values(ev.recurrences ?? {})) {
        if (r.status === "CANCELLED") continue;
        const rs = asDate(r.start);
        const re = asDate(r.end) ?? (rs ? new Date(rs.getTime() + durationMs) : null);
        if (rs && re && overlaps(rs, re)) {
          out.push({
            ...base,
            externalEventId: `${uid}#${rs.toISOString()}`,
            start: rs,
            end: re,
            isRecurring: true,
            recurringEventId: uid,
          });
        }
      }
    } else if (overlaps(start, end)) {
      out.push({ ...base, externalEventId: uid, start, end });
    }
  }

  return out;
}

/** Derive opaque busy intervals from parsed events (drops free/transparent). */
export function eventsToBusy(events: SyncedEvent[]): BusyInterval[] {
  return events
    .filter((e) => e.transparency !== "transparent")
    .map((e) => ({ start: e.start, end: e.end }))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}
