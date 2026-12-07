/**
 * Read-only Learn to Play diagnostics (2026-12-07): why did recent Learn to
 * Play attendees get, or not get, a follow-up text? Powers
 * GET /api/retention/diagnostics/ltp. Shows first names and last initials
 * only, no phone numbers.
 */
import { supabase } from "./supabaseClient";
import { addCalendarDays, toEtDate } from "./retentionDates";
import { isLearnToPlayName } from "./retentionFlows";

export interface LtpAttendeeRow {
  player_id: string;
  attended_at: string;
  program_name: string | null;
  event_id: string | null;
}

export interface LtpAttendeeSummary {
  player: string;
  ltp_date: string;
  program: string | null;
  first_ever_visit: string | null;
  visits_before_ltp: number;
  other_programs_on_ltp_day: string[];
  first_timer: boolean;
  has_phone: boolean;
  opted_out: boolean;
  has_external_id: boolean;
  ltp_candidate_status: string | null;
}

const shortName = (name: string | null | undefined) => {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0] ?? "(no name)";
};

export function summarizeLtpAttendees(args: {
  ltpRows: LtpAttendeeRow[];
  historyByPlayer: Map<string, { date: string; program: string | null }[]>;
  players: Map<string, { name: string | null; phone: string | null; opted_out: boolean | null; external_id: string | null }>;
  candidateStatus: Map<string, string>;
}): LtpAttendeeSummary[] {
  const seen = new Set<string>();
  const out: LtpAttendeeSummary[] = [];
  for (const row of [...args.ltpRows].sort((a, b) => a.attended_at.localeCompare(b.attended_at))) {
    const ltpDate = toEtDate(row.attended_at);
    const key = `${row.player_id}:${ltpDate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const history = args.historyByPlayer.get(row.player_id) ?? [];
    const dates = history.map((h) => h.date).sort();
    const sameDayOther = [...new Set(history.filter((h) => h.date === ltpDate && !isLearnToPlayName(h.program ?? ""))
      .map((h) => h.program ?? "(unnamed)"))];
    const before = new Set(history.filter((h) => h.date < ltpDate).map((h) => h.date)).size;
    const player = args.players.get(row.player_id);
    out.push({
      player: shortName(player?.name),
      ltp_date: ltpDate,
      program: row.program_name,
      first_ever_visit: dates[0] ?? null,
      visits_before_ltp: before,
      other_programs_on_ltp_day: sameDayOther,
      first_timer: before === 0 && sameDayOther.length === 0,
      has_phone: !!player?.phone?.trim(),
      opted_out: player?.opted_out === true,
      has_external_id: !!player?.external_id,
      ltp_candidate_status: args.candidateStatus.get(row.player_id) ?? null,
    });
  }
  return out;
}

const BULK_REASONS = [/^Outside the /, /^First attendance was not/];

export async function loadLtpDiagnostics(clubId: string, days = 14) {
  const since = addCalendarDays(toEtDate(new Date()), -days);
  const ltp = await supabase.from("attendances").select("player_id,attended_at,program_name,event_id")
    .eq("club_id", clubId).gte("attended_at", since).ilike("program_name", "%learn to play%").limit(1000);
  if (ltp.error) throw new Error(ltp.error.message);
  const ltpRows = ((ltp.data ?? []) as LtpAttendeeRow[]).filter((r) => r.player_id && isLearnToPlayName(r.program_name ?? ""));
  const ids = [...new Set(ltpRows.map((r) => r.player_id))];

  const historyByPlayer = new Map<string, { date: string; program: string | null }[]>();
  const players = new Map<string, { name: string | null; phone: string | null; opted_out: boolean | null; external_id: string | null }>();
  const candidateStatus = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const [hist, pl, cand] = await Promise.all([
      supabase.from("attendances").select("player_id,attended_at,program_name").in("player_id", chunk).limit(5000),
      supabase.from("players").select("id,name,phone,opted_out,external_id").eq("club_id", clubId).in("id", chunk),
      supabase.from("retention_candidates").select("player_id,status,step").eq("playbook_key", "ltp_followup").in("player_id", chunk),
    ]);
    for (const r of [hist, pl, cand]) if (r.error) throw new Error(r.error.message);
    for (const h of (hist.data ?? []) as { player_id: string; attended_at: string; program_name: string | null }[]) {
      const list = historyByPlayer.get(h.player_id) ?? [];
      list.push({ date: toEtDate(h.attended_at), program: h.program_name });
      historyByPlayer.set(h.player_id, list);
    }
    for (const p of (pl.data ?? []) as any[]) players.set(p.id, p);
    for (const c of (cand.data ?? []) as any[]) candidateStatus.set(c.player_id, `step ${c.step ?? 1}: ${c.status}`);
  }

  const runs = await supabase.from("retention_generation_runs")
    .select("started_at,trigger,status,evaluated,drafted,skipped,errors,details")
    .eq("club_id", clubId).eq("playbook_key", "ltp_followup")
    .gte("started_at", new Date(Date.now() - days * 86_400_000).toISOString())
    .order("started_at", { ascending: false }).limit(30);
  if (runs.error) throw new Error(runs.error.message);

  return {
    window_days: days,
    attendees: summarizeLtpAttendees({ ltpRows, historyByPlayer, players, candidateStatus }),
    runs: ((runs.data ?? []) as any[]).map((r) => ({
      started_at: r.started_at, trigger: r.trigger, status: r.status,
      evaluated: r.evaluated, drafted: r.drafted, skipped: r.skipped, errors: r.errors,
      notable_outcomes: ((r.details?.outcomes ?? []) as any[])
        .filter((o) => !BULK_REASONS.some((re) => re.test(String(o.reason ?? ""))))
        .slice(0, 50)
        .map((o) => ({ player: shortName(o.player_name), outcome: o.outcome, reason: o.reason })),
      bulk_skips: ((r.details?.outcomes ?? []) as any[]).filter((o) => BULK_REASONS.some((re) => re.test(String(o.reason ?? "")))).length,
    })),
  };
}
