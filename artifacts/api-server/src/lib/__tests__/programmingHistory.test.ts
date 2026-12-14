import test from "node:test";
import assert from "node:assert/strict";
import { toProgrammingSession } from "../programmingHistory";
import { approvalKeyRouteAllowed } from "../approvalKey";

test("session: ET date/time, price, capacity, fill counting INVALID but not CANCELED/DRAFT", () => {
  const s = toProgrammingSession({
    id: "e1", name: " Intermediate Open Play ", startTime: "2025-12-06T23:00:00Z", endTime: "2025-12-07T01:00:00Z",
    type: "OPEN_PLAY", status: "PUBLISHED", totalTeams: 16, teamSize: 1,
    admissionRate: { regular: 24, member: 18 }, admissionRating: { minRating: 3, maxRating: 3.5 },
  }, [
    { status: "CONFIRMED", guests: 1 }, { status: "CHECKED_IN" }, { status: "INVALID" },
    { status: "CANCELED", guests: 2 }, { status: "DRAFT" },
  ]);
  assert.equal(s.name, "Intermediate Open Play");
  assert.equal(s.date_et, "2025-12-06");
  assert.equal(s.weekday, "Saturday");
  assert.equal(s.start_et, "18:00");
  assert.equal(s.end_et, "20:00");
  assert.equal(s.minutes, 120);
  assert.equal(s.price_regular, 24);
  assert.equal(s.price_member, 18);
  assert.equal(s.rating_min, 3);
  assert.equal(s.signups, 3);
  assert.equal(s.guests, 1);
  assert.equal(s.capacity, 16);
  assert.equal(s.fill_rate, 18.8);
});

test("canceled sessions and missing capacity have no fill rate", () => {
  assert.equal(toProgrammingSession({ id: "a", name: "x", startTime: "2026-01-02T15:00:00Z", isCanceled: true, totalTeams: 8 }, []).fill_rate, null);
  assert.equal(toProgrammingSession({ id: "b", name: "x", startTime: "2026-01-02T15:00:00Z" }, [{ status: "CONFIRMED" }]).fill_rate, null);
});

test("approval key may GET programming history only", () => {
  assert.equal(approvalKeyRouteAllowed("GET", "/api/reports/programming-history"), true);
  assert.equal(approvalKeyRouteAllowed("POST", "/api/reports/programming-history"), false);
});
