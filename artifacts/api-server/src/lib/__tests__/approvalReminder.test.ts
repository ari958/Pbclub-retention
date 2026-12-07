import test from "node:test";
import assert from "node:assert/strict";
import { composeApprovalReminder, freshDrafts, reminderTimeEt, sendDailyApprovalReminder, type ApprovalReminderDeps, type WaitingDraft } from "../approvalReminder";

const draft = (key: string, created: string): WaitingDraft => ({ playbook_key: key, created_at: created, context: {} });

function deps(nowIso: string, drafts: WaitingDraft[], over: Partial<ApprovalReminderDeps> = {}) {
  const alerts: [string, string][] = [];
  const d: ApprovalReminderDeps = {
    enabled: () => true, now: () => new Date(nowIso), loadDrafts: async () => drafts,
    approvalsUrl: () => "https://app/dashboard/c/pb-club/approvals",
    alert: async (k, t) => { alerts.push([k, t]); return true; }, ...over,
  };
  return { d, alerts };
}

test("texts once after 12:40pm ET when fresh drafts are waiting", async () => {
  const drafts = [draft("winback_regular", "2026-12-07T08:05:00Z"), draft("winback_regular", "2026-12-06T08:05:00Z")];
  const before = deps("2026-12-07T17:39:00Z", drafts); // 12:39 ET
  assert.equal(await sendDailyApprovalReminder(before.d), false);
  assert.equal(before.alerts.length, 0);
  const after = deps("2026-12-07T17:40:00Z", drafts); // 12:40 ET
  assert.equal(await sendDailyApprovalReminder(after.d), true);
  assert.deepEqual(after.alerts[0], ["approval_reminder:2026-12-07",
    "2 win-back texts are waiting for your approval. Approve in your Claude chat, or here: https://app/dashboard/c/pb-club/approvals"]);
});

test("no drafts, or only expired ones, means no text", async () => {
  const none = deps("2026-12-07T18:00:00Z", []);
  assert.equal(await sendDailyApprovalReminder(none.d), false);
  const stale = deps("2026-12-07T18:00:00Z", [draft("ltp_followup", "2026-10-16T07:08:00Z")]);
  assert.equal(await sendDailyApprovalReminder(stale.d), false);
  assert.equal(stale.alerts.length, 0);
});

test("never in the evening, and off with APPROVAL_REMINDER=false", async () => {
  const late = deps("2026-12-08T01:30:00Z", [draft("winback_regular", "2026-12-07T08:05:00Z")]); // 8:30pm ET
  assert.equal(await sendDailyApprovalReminder(late.d), false);
  const off = deps("2026-12-07T18:00:00Z", [draft("winback_regular", "2026-12-07T08:05:00Z")], { enabled: () => false });
  assert.equal(await sendDailyApprovalReminder(off.d), false);
});

test("wording, fresh filter and time setting", () => {
  assert.equal(composeApprovalReminder([draft("winback_regular", "x"), draft("ltp_followup", "x")], null),
    "1 win-back text and 1 other text are waiting for your approval. Approve in your Claude chat, or in the dashboard Approvals page.");
  assert.equal(freshDrafts([draft("w", "2026-12-01T00:00:00Z"), draft("w", "2026-12-06T00:00:00Z")], new Date("2026-12-07T12:00:00Z")).length, 1);
  assert.deepEqual(reminderTimeEt({} as NodeJS.ProcessEnv), { hour: 12, minute: 40 });
  assert.deepEqual(reminderTimeEt({ APPROVAL_REMINDER_TIME: "9:15" } as NodeJS.ProcessEnv), { hour: 9, minute: 15 });
  assert.deepEqual(reminderTimeEt({ APPROVAL_REMINDER_TIME: "23:00" } as NodeJS.ProcessEnv), { hour: 12, minute: 40 });
});
