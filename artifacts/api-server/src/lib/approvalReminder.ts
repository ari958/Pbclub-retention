/**
 * Daily "texts are waiting for your approval" reminder (Ari, 2026-12-07).
 *
 * Runs inside the elected watchdog (once a minute, background worker only).
 * From APPROVAL_REMINDER_TIME (default 12:40 ET) on each day, if any fresh
 * retention drafts are waiting, texts ALERT_OPERATOR_TO once through the
 * operator-alert path keyed `approval_reminder:<ET date>`, which claims each
 * key once, so the reminder is sent at most once a day. No drafts, no text.
 * Off with APPROVAL_REMINDER=false.
 */
import { supabase } from "./supabaseClient";
import { getDefaultClubSlug } from "./clubResolver";
import { toEtDate } from "./retentionDates";
import { RETENTION_DRAFT_EXPIRY_DAYS } from "./retentionFreshness";
import { WINBACK_PLAYBOOK_KEY } from "./winbackRules";

export interface WaitingDraft { playbook_key: string; created_at: string; context: { draft_generated_at?: string } | null }

export function reminderTimeEt(env: NodeJS.ProcessEnv = process.env): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(env.APPROVAL_REMINDER_TIME?.trim() ?? "");
  const hour = match ? Number(match[1]) : 12;
  const minute = match ? Number(match[2]) : 40;
  return hour >= 8 && hour <= 19 && minute <= 59 ? { hour, minute } : { hour: 12, minute: 40 };
}

function etClock(now: Date): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  return {
    hour: Number(parts.find((p) => p.type === "hour")?.value) % 24,
    minute: Number(parts.find((p) => p.type === "minute")?.value),
  };
}

/** Drafts that can still be approved (not past the 5-day expiry). */
export function freshDrafts(drafts: WaitingDraft[], now: Date): WaitingDraft[] {
  return drafts.filter((d) => {
    const made = Date.parse(d.context?.draft_generated_at ?? d.created_at);
    return Number.isFinite(made) && now.getTime() - made < RETENTION_DRAFT_EXPIRY_DAYS * 86_400_000;
  });
}

export function composeApprovalReminder(drafts: WaitingDraft[], approvalsUrl: string | null): string {
  const winback = drafts.filter((d) => d.playbook_key === WINBACK_PLAYBOOK_KEY).length;
  const other = drafts.length - winback;
  const parts = [
    winback ? `${winback} win-back text${winback === 1 ? "" : "s"}` : null,
    other ? `${other} other text${other === 1 ? "" : "s"}` : null,
  ].filter(Boolean).join(" and ");
  return `${parts} ${drafts.length === 1 ? "is" : "are"} waiting for your approval. Approve in your Claude chat`
    + (approvalsUrl ? `, or here: ${approvalsUrl}` : ", or in the dashboard Approvals page.");
}

export interface ApprovalReminderDeps {
  enabled: () => boolean;
  now: () => Date;
  loadDrafts: () => Promise<WaitingDraft[]>;
  approvalsUrl: () => string | null;
  alert: (key: string, text: string) => Promise<boolean>;
}

/** Returns true when a reminder was sent (or already claimed) for today. */
export async function sendDailyApprovalReminder(deps: ApprovalReminderDeps = defaultApprovalReminderDeps): Promise<boolean> {
  if (!deps.enabled()) return false;
  const now = deps.now();
  const at = reminderTimeEt();
  const clock = etClock(now);
  if (clock.hour * 60 + clock.minute < at.hour * 60 + at.minute) return false;
  if (clock.hour >= 20) return false; // never after the evening; the next day starts fresh
  const drafts = freshDrafts(await deps.loadDrafts(), now);
  if (!drafts.length) return false;
  return deps.alert(`approval_reminder:${toEtDate(now)}`, composeApprovalReminder(drafts, deps.approvalsUrl()));
}

export const defaultApprovalReminderDeps: ApprovalReminderDeps = {
  enabled: () => process.env.APPROVAL_REMINDER?.trim().toLowerCase() !== "false",
  now: () => new Date(),
  async loadDrafts() {
    const { data, error } = await supabase.from("retention_candidates")
      .select("playbook_key,created_at,context").eq("status", "drafted").limit(500);
    if (error) throw new Error(`Cannot read drafts for the approval reminder: ${error.message}`);
    return (data ?? []) as WaitingDraft[];
  },
  approvalsUrl: () => {
    const base = process.env.PUBLIC_API_URL?.replace(/\/$/, "");
    return base ? `${base}/dashboard/c/${encodeURIComponent(getDefaultClubSlug())}/approvals` : null;
  },
  alert: async (key, text) => (await import("./operatorMonitoring")).observeOperatorCondition(key, true, text, "approval-reminder"),
};
