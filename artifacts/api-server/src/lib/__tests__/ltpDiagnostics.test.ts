import test from "node:test";
import assert from "node:assert/strict";
import { summarizeLtpAttendees } from "../ltpDiagnostics";
import { approvalKeyRouteAllowed } from "../approvalKey";

test("flags first-timers vs returning players and same-day other programs", () => {
  const out = summarizeLtpAttendees({
    ltpRows: [
      { player_id: "new", attended_at: "2026-11-28", program_name: "Learn to Play Clinic", event_id: "e1" },
      { player_id: "old", attended_at: "2026-11-28", program_name: "Learn to Play Clinic", event_id: "e1" },
      { player_id: "mixed", attended_at: "2026-11-28", program_name: "Learn to Play Clinic", event_id: "e1" },
    ],
    historyByPlayer: new Map([
      ["new", [{ date: "2026-11-28", program: "Learn to Play Clinic" }]],
      ["old", [{ date: "2026-10-01", program: "Open Play" }, { date: "2026-11-28", program: "Learn to Play Clinic" }]],
      ["mixed", [{ date: "2026-11-28", program: "Learn to Play Clinic" }, { date: "2026-11-28", program: "Beginner Drills" }]],
    ]),
    players: new Map([
      ["new", { name: "Sam Lee", phone: "+1", opted_out: false, external_id: "x" }],
      ["old", { name: "Ana", phone: null, opted_out: false, external_id: "y" }],
    ]),
    candidateStatus: new Map([["new", "step 1: drafted"]]),
  });
  const by = Object.fromEntries(out.map((o) => [o.player, o]));
  assert.equal(by["Sam L."].first_timer, true);
  assert.equal(by["Sam L."].ltp_candidate_status, "step 1: drafted");
  assert.equal(by["Ana"].first_timer, false);
  assert.equal(by["Ana"].visits_before_ltp, 1);
  assert.equal(by["Ana"].has_phone, false);
  assert.deepEqual(by["(no name)"].other_programs_on_ltp_day, ["Beginner Drills"]);
  assert.equal(by["(no name)"].first_timer, false);
});

test("the approval key may read the diagnostics (GET only)", () => {
  assert.equal(approvalKeyRouteAllowed("GET", "/api/retention/diagnostics/ltp"), true);
  assert.equal(approvalKeyRouteAllowed("POST", "/api/retention/diagnostics/ltp"), false);
});
