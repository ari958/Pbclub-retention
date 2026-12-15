/**
 * Read-only programming history from PodPlay (2026-12-14): every session in a
 * date range with its price, capacity, signups and fill rate, for planning
 * future programming. Powers GET /api/reports/programming-history.
 *
 * Counting rules (CLAUDE.md domain rules):
 *   - A signup counts unless its status is CANCELED or DRAFT. INVALID marks
 *     completed series-pass enrollments and counts.
 *   - Guests on a signup are reported separately (`guests`); fill uses
 *     signups only, against capacity `totalTeams`.
 *   - Canceled sessions are returned with `canceled: true` and no fill rate.
 * Price: admissionRate.regular / .member as PodPlay returns them (no unit
 * conversion is assumed; `price_raw` carries the original object).
 */
import { loadLiveClub } from "./retentionContext";
import { RetentionPodplayBatchClient } from "./retentionPodplayBatch";

export interface ProgrammingSession {
  event_id: string;
  name: string;
  date_et: string;
  weekday: string;
  start_et: string;
  end_et: string | null;
  minutes: number | null;
  type: string | null;
  status: string | null;
  canceled: boolean;
  price_regular: number | null;
  price_member: number | null;
  price_raw: unknown;
  rating_min: number | null;
  rating_max: number | null;
  capacity: number | null;
  team_size: number | null;
  signups: number;
  guests: number;
  fill_rate: number | null;
}

const ET = "America/New_York";

function etParts(iso: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, weekday: get("weekday"), time: `${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}` };
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "object" && value !== null && "amount" in (value as any) ? Number((value as any).amount) : Number(value);
  return Number.isFinite(n) ? n : null;
}

const countsAsSignup = (status: unknown) => !["CANCELED", "CANCELLED", "DRAFT"].includes(String(status ?? "").toUpperCase());

export function toProgrammingSession(event: any, signups: any[]): ProgrammingSession {
  const start = etParts(event.startTime);
  const end = typeof event.endTime === "string" ? etParts(event.endTime) : null;
  const minutes = typeof event.endTime === "string"
    ? Math.round((Date.parse(event.endTime) - Date.parse(event.startTime)) / 60_000) : null;
  const active = signups.filter((s) => countsAsSignup(s?.status));
  const guests = active.reduce((sum, s) => sum + (Number.isFinite(Number(s?.guests)) ? Number(s.guests)
    : Array.isArray(s?.guests) ? s.guests.length : 0), 0);
  const capacity = Number.isFinite(Number(event.totalTeams)) && Number(event.totalTeams) > 0 ? Number(event.totalTeams) : null;
  const canceled = event.isCanceled === true;
  const rate = event.admissionRate ?? null;
  return {
    event_id: String(event.id),
    name: String(event.name ?? "").trim(),
    date_et: start.date,
    weekday: start.weekday,
    start_et: start.time,
    end_et: end?.time ?? null,
    minutes,
    type: event.type ?? event.customType ?? null,
    status: event.status ?? null,
    canceled,
    price_regular: num(rate?.regular),
    price_member: num(rate?.member),
    price_raw: rate,
    rating_min: num(event.admissionRating?.minRating),
    rating_max: num(event.admissionRating?.maxRating),
    capacity,
    team_size: Number.isFinite(Number(event.teamSize)) ? Number(event.teamSize) : null,
    signups: active.length,
    guests,
    fill_rate: canceled || !capacity ? null : Math.round((1000 * active.length) / capacity) / 10,
  };
}

async function getAll(client: RetentionPodplayBatchClient, base: string, apiKey: string, path: string, ipp: number): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await client.fetch(`${base}/apis/v2/${path}${sep}page=${page}&ipp=${ipp}`, {
      headers: { "x-api-key": apiKey }, requestTimeoutMs: 15_000,
    });
    if (!res.ok) throw new Error(`PodPlay GET ${path.split("?")[0]} page ${page} returned ${res.status}`);
    const payload: any = await res.json();
    const items = Array.isArray(payload?.items) ? payload.items : [];
    out.push(...items);
    const more = payload?.hasMore === true || Number(payload?.totalPages ?? 0) > page
      || (payload?.total && page * ipp < Number(payload.total));
    if (!more && items.length < ipp) break;
  }
  return out;
}

export async function loadProgrammingHistory(clubId: string, fromDate: string, toDate: string) {
  const live = await loadLiveClub(clubId);
  const client = new RetentionPodplayBatchClient({ minimumSpacingMs: 250 });
  // ET day bounds, padded a day each side, then filtered to the exact ET dates.
  const start = new Date(Date.parse(`${fromDate}T00:00:00Z`) - 86_400_000).toISOString();
  const end = new Date(Date.parse(`${toDate}T23:59:59Z`) + 86_400_000).toISOString();
  const events = (await getAll(client, live.base, live.apiKey,
    `events?startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}&includeCanceled=true`, 100))
    .filter((e) => typeof e?.startTime === "string")
    .filter((e) => { const d = etParts(e.startTime).date; return d >= fromDate && d <= toDate; });
  const sessions: ProgrammingSession[] = [];
  for (const event of events) {
    const signups = event.isCanceled === true ? [] : await getAll(client, live.base, live.apiKey,
      `events/${encodeURIComponent(event.id)}/signups`, 100);
    sessions.push(toProgrammingSession(event, signups));
  }
  sessions.sort((a, b) => `${a.date_et} ${a.start_et}`.localeCompare(`${b.date_et} ${b.start_et}`));
  return { from: fromDate, to: toDate, count: sessions.length, sessions, podplay_calls: client.telemetry.total_calls };
}
