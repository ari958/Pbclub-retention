// @ts-ignore — plain JS module
import { importAllPlayers } from "../importAllPlayers.js";
// @ts-ignore — plain JS module
import { importPhoneNumbers } from "../importPhoneNumbers.js";
import { autoApproveRetentionDrafts } from "./retentionAutoApprove";
import { logWinbackResult, runWinback } from "./winback";
import { WINBACK_PLAYBOOK_KEY } from "./winbackRules";
// @ts-ignore — plain JS module
import { syncEventAttendance } from "../syncEventAttendance.js";
import { getJob, startJob, finishJob, appendJobLog, isCancelled, heartbeatJob, reclaimStaleJobs } from "./jobStore";
import { computeLevelConfidence } from "./levelConfidence";
import { sendFeedbackForRecentEvents } from "./postSessionFeedback";
import { computeBuddyPairs } from "./socialGraph";
import { runChurnScoreBatch } from "./churnScore";
import { runMilestoneBatch } from "./milestoneCheck";
import { runMonthlyRecapBatch } from "./monthlyRecap";
import { computeProgramRatings } from "./programRatings";
import { syncEventFill } from "./eventFillSync";
import { batchComputePlayerTiming } from "./playerTiming";
import { logger } from "./logger";
import { supabase } from "./supabaseClient";
import { isRetentionOnlyMode } from "./retentionPolicy";
import { generateDueLtpStep2Drafts, generateRetentionDrafts } from "./retentionEngine";
import { RETENTION_FLOWS } from "./retentionFlows";
import { backgroundJobsEnabled } from "./backgroundPolicy";
import { withBackgroundLock } from "./backgroundLock";
import { recordRuntime, alertOperator, resolveOperatorAlert } from "./operatorMonitoring";
import { withNightlyRun, observeSyncStep, recordSyncStepMessage, recordSkippedSyncStep, markNightlyFailed, nightlyFailureDescription, nightlyFailureKey } from "./runHistory";

const CLUB_ID = "c8976e15-e002-4619-bb4b-b1a70f5cd7ab";
const JOB_NIGHTLY             = "nightly_sync";
const JOB_IMPORT              = "import_players";
const JOB_IMPORT_PHONES       = "import_phones";
const JOB_EVENTS              = "sync_events";
const JOB_CONFIDENCE_NIGHTLY  = "confidence_nightly";
const INCREMENTAL_DAYS        = 14;

async function getClubSchedule(): Promise<{ scheduledTime: string; timezone: string } | null> {
  try {
    const { data, error } = await supabase
      .from("clubs")
      .select("scheduled_sync_time, timezone")
      .eq("id", CLUB_ID)
      .maybeSingle();
    if (error || !data?.scheduled_sync_time) return null;
    return {
      scheduledTime: data.scheduled_sync_time as string,
      timezone: (data.timezone as string) ?? "America/New_York",
    };
  } catch {
    return null;
  }
}

function localDateStr(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value  ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value   ?? "01";
  return `${y}-${m}-${d}`;
}

function isTimeToRun(scheduledTime: string, timezone: string): boolean {
  const [h, m] = scheduledTime.split(":").map(Number);
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const nowH = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const nowM = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return nowH === h && nowM === m;
}

export async function runNightlyChain(todayStr?: string, incrementalDaysOverride?: number): Promise<void> {
  if (!backgroundJobsEnabled()) throw new Error("Background jobs are disabled");
  try {
    await withBackgroundLock("nightly-chain", () => runNightlyChainUnlocked(todayStr, incrementalDaysOverride));
  } catch (error) {
    await alertOperator((error as any)?.nightly_run_id ? `nightly-run-failed:${(error as any).nightly_run_id}` : `nightly-start:${new Date().toISOString().slice(0, 10)}`,
      `Nightly sync failed at ${(error as any)?.nightly_failed_step ?? "startup"}. Check worker and sync history.`);
    throw error;
  }
}

async function runNightlyChainUnlocked(todayStr?: string, incrementalDaysOverride?: number): Promise<void> {
  return withNightlyRun(CLUB_ID, todayStr ? "scheduled" : "manual",
    () => executeNightlyChain(todayStr, incrementalDaysOverride));
}

async function executeNightlyChain(todayStr?: string, incrementalDaysOverride?: number): Promise<void> {
  const INCREMENTAL_DAYS_EFFECTIVE = incrementalDaysOverride ?? INCREMENTAL_DAYS;
  logger.info("[scheduler] Starting nightly chain");
  await startJob(JOB_NIGHTLY);
  // The player import (especially DUPR) can take longer than the stale-job
  // threshold. Keep both job records alive independently of request progress.
  const heartbeat = setInterval(() => {
    void Promise.all([heartbeatJob(JOB_NIGHTLY), heartbeatJob(JOB_IMPORT), heartbeatJob(JOB_IMPORT_PHONES)]);
  }, 30_000);
  heartbeat.unref();
  await appendJobLog(
    JOB_NIGHTLY,
    incrementalDaysOverride
      ? `Nightly chain started (manual catch-up — window override: ${INCREMENTAL_DAYS_EFFECTIVE} days)`
      : "Nightly chain started"
  );

  // Log crash-recovery reclaim results so they appear in GET /api/sync/nightly/status
  const reclaimed = await reclaimStaleJobs();
  if (reclaimed > 0) {
    await appendJobLog(JOB_NIGHTLY, `Crash recovery: reclaimed ${reclaimed} stale job(s) before starting chain`);
    logger.info({ reclaimed }, "[scheduler] reclaimStaleJobs: reclaimed stale jobs at nightly chain start");
  } else {
    await appendJobLog(JOB_NIGHTLY, "Crash recovery: reclaimStaleJobs check complete — no stale jobs found");
  }

  let failureStep = "Player import and DUPR refresh";
  try {
    // Step 1: Player import
    await startJob(JOB_IMPORT);
    await appendJobLog(JOB_IMPORT, "Nightly: player import started");
    try {
      const importStats: Record<string, number> = await observeSyncStep("Player import and DUPR refresh", () => importAllPlayers(
        CLUB_ID,
        (msg: string) => { recordSyncStepMessage(msg); return appendJobLog(JOB_IMPORT, msg); },
        () => isCancelled(JOB_IMPORT),
        true  // skipAttendanceSync — nightly chain handles this in step 2
      ));
      await finishJob(JOB_IMPORT, "done", importStats);
      await appendJobLog(JOB_IMPORT, "Nightly: player import finished");
    } catch (err: any) {
      const wasCancelled = err.name === "CancelledError";
      await finishJob(JOB_IMPORT, wasCancelled ? "cancelled" : "error", undefined, err.message);
      await appendJobLog(JOB_IMPORT, `Nightly: player import ${wasCancelled ? "cancelled" : "failed"}: ${err.message}`);
      throw err;
    }

    // Step 1b: Phone numbers for players who have none (PodPlay's user list
    // omits them; each is fetched per player). Without this, players who
    // joined after the last manual phone import can never be texted.
    // Fills only empty numbers; non-fatal.
    try {
      await startJob(JOB_IMPORT_PHONES);
      const phoneStats: Record<string, number> = await observeSyncStep("Phone numbers", () => importPhoneNumbers(
        CLUB_ID,
        (msg: string) => /no phone in PodPlay|phone already filled/.test(msg) ? Promise.resolve() : appendJobLog(JOB_IMPORT_PHONES, msg),
        () => isCancelled(JOB_IMPORT_PHONES),
      ));
      await finishJob(JOB_IMPORT_PHONES, "done", phoneStats);
      await appendJobLog(JOB_NIGHTLY,
        `Phone numbers — checked=${phoneStats.total ?? 0}, added=${phoneStats.updated ?? 0}, none_in_podplay=${phoneStats.skipped ?? 0}, errors=${phoneStats.errors ?? 0}`);
    } catch (phoneError: any) {
      await finishJob(JOB_IMPORT_PHONES, phoneError?.name === "CancelledError" ? "cancelled" : "error", undefined, phoneError?.message);
      logger.error({ err: phoneError }, "[scheduler] nightly phone import failed (non-fatal)");
      await appendJobLog(JOB_NIGHTLY, `Phone numbers failed (non-fatal): ${phoneError?.message ?? String(phoneError)}`);
    }

    // Step 2: Incremental event sync (last 14 days)
    failureStep = "Event/attendance sync";
    // Cross-job guard: if a manual event sync is already running, skip this step
    // to avoid concurrent double-writes to the attendances table.
    const manualEventsJob = await getJob(JOB_EVENTS);
    if (manualEventsJob.status === "running") {
      recordSkippedSyncStep("Event/attendance sync", "Manual event sync is already running");
      recordSkippedSyncStep("Retention step-1 drafts", "Event sync was skipped");
      recordSkippedSyncStep("LTP step-2 drafts", "Event sync was skipped");
      await appendJobLog(JOB_NIGHTLY, "Step 2: skipped — manual sync in progress");
      logger.info("[scheduler] Step 2 (event sync) skipped — manual event sync already running");
    } else {
      await startJob(JOB_EVENTS);
      await appendJobLog(JOB_EVENTS, `Nightly: incremental event sync (last ${INCREMENTAL_DAYS_EFFECTIVE} days)`);
      try {
        const syncStats: Record<string, number> = await observeSyncStep("Event/attendance sync", () => syncEventAttendance(
          CLUB_ID,
          (msg: string) => { recordSyncStepMessage(msg); return appendJobLog(JOB_EVENTS, msg); },
          () => isCancelled(JOB_EVENTS),
          INCREMENTAL_DAYS_EFFECTIVE,
          () => heartbeatJob(JOB_EVENTS)   // Phase 3 §1b — keeps last_heartbeat fresh
        ));
        const cancelled = await isCancelled(JOB_EVENTS);
        await finishJob(JOB_EVENTS, cancelled ? "cancelled" : "done", syncStats);
        await appendJobLog(JOB_EVENTS, `Nightly: event sync ${cancelled ? "cancelled" : "finished"}`);
        if (cancelled) {
          throw Object.assign(new Error("Event sync cancelled by operator"), { name: "CancelledError" });
        }
        // Retention generation is isolated from the event sync job result and
        // creates drafts only; a draft-generation failure must not fail sync.
        // Every registered flow runs in turn; a flow whose playbook row is
        // missing or disabled produces no drafts. One flow's failure never
        // blocks the next.
        for (const flow of RETENTION_FLOWS) {
          try {
            const drafts = await observeSyncStep(`Retention step-1 drafts (${flow.shortLabel})`, () =>
              generateRetentionDrafts(CLUB_ID, undefined, flow.key));
            const summary = `${flow.name} drafts generated — created=${drafts.stats.created}, skipped=${drafts.stats.skipped}, errors=${drafts.errors.length}`;
            await appendJobLog(JOB_NIGHTLY, summary);
            if (drafts.errors.length) logger.warn({ flow: flow.key, errors: drafts.errors }, "[scheduler] retention draft generation reported item errors");
          } catch (draftError) {
            logger.error({ flow: flow.key, err: draftError }, "[scheduler] retention draft generation failed after successful event sync");
            await appendJobLog(JOB_NIGHTLY, `${flow.name} draft generation failed (non-fatal): ${draftError instanceof Error ? draftError.message : String(draftError)}`);
          }
          if (!flow.sequence) continue;
          // Step 2 is an independent, migration-gated draft-only cohort. It may
          // create only an unscheduled draft; approval happens below (auto-approver) or in the dashboard.
          try {
            const stepTwo = await observeSyncStep(`${flow.shortLabel} step-2 drafts`, () =>
              generateDueLtpStep2Drafts(CLUB_ID, undefined, flow.key));
            const summary =
              `${flow.shortLabel} step-2 drafts generated — created=${stepTwo.results.length}, ` +
              `blocked=${stepTwo.failures.length}`;
            await appendJobLog(JOB_NIGHTLY, summary);
            if (stepTwo.failures.length) {
              logger.warn({ flow: flow.key, failures: stepTwo.failures }, "[scheduler] step-2 draft generation reported item failures");
            }
          } catch (stepTwoError) {
            logger.error({ flow: flow.key, err: stepTwoError }, "[scheduler] step-2 draft generation failed after successful event sync");
            await appendJobLog(
              JOB_NIGHTLY,
              `${flow.shortLabel} step-2 draft generation failed (non-fatal): ${stepTwoError instanceof Error ? stepTwoError.message : String(stepTwoError)}`,
            );
          }
        }
        // Auto-approve this flow's fresh drafts (steps 1 and 2) when
        // RETENTION_AUTO_APPROVE=true and live SMS is on. Same checks as an
        // operator approval; failures and over-cap drafts stay for review.
        for (const flow of RETENTION_FLOWS) {
          try {
            const auto = await observeSyncStep(`${flow.shortLabel} auto-approve`, () =>
              autoApproveRetentionDrafts(CLUB_ID, flow.key));
            if (auto.status !== "disabled") {
              await appendJobLog(
                JOB_NIGHTLY,
                `${flow.shortLabel} auto-approve ${auto.status} — approved=${auto.approved.length}, held=${auto.held.length}, ` +
                `cap=${auto.cap}, already_today=${auto.approved_today_before}`,
              );
            }
            if (auto.held.length) logger.warn({ flow: flow.key, held: auto.held }, "[scheduler] auto-approve held drafts for review");
          } catch (autoError) {
            logger.error({ flow: flow.key, err: autoError }, "[scheduler] auto-approve failed; drafts remain for manual review");
            await appendJobLog(
              JOB_NIGHTLY,
              `${flow.shortLabel} auto-approve failed (non-fatal): ${autoError instanceof Error ? autoError.message : String(autoError)}`,
            );
          }
        }
        // Lapsing-regular win-back (migration 032). Drafts only; its auto-approve
        // has its own switch (RETENTION_AUTO_APPROVE_WINBACK) and starts off.
        try {
          const winback = await observeSyncStep("Win-back drafts", () => runWinback(CLUB_ID));
          logWinbackResult(winback);
          await appendJobLog(
            JOB_NIGHTLY,
            `Win-back ${winback.status} — data_through=${winback.data_through ?? "none"}, lapsing=${winback.lapsing}, ` +
            `drafted=${winback.drafted}, holdout=${winback.holdout}, refreshed=${winback.refreshed}, ` +
            `skipped=${JSON.stringify(winback.skipped_by_reason)}, errors=${winback.errors.length}`,
          );
          if (winback.errors.length) logger.warn({ errors: winback.errors.slice(0, 20) }, "[scheduler] win-back reported item errors");
          if (process.env.RETENTION_AUTO_APPROVE_WINBACK?.trim().toLowerCase() === "true") {
            const auto = await observeSyncStep("Win-back auto-approve", () =>
              autoApproveRetentionDrafts(CLUB_ID, WINBACK_PLAYBOOK_KEY));
            if (auto.status !== "disabled") {
              await appendJobLog(JOB_NIGHTLY,
                `Win-back auto-approve ${auto.status} — approved=${auto.approved.length}, held=${auto.held.length}, cap=${auto.cap}`);
            }
          }
        } catch (winbackError) {
          logger.error({ err: winbackError }, "[scheduler] win-back failed; nothing was sent");
          await appendJobLog(
            JOB_NIGHTLY,
            `Win-back failed (non-fatal): ${winbackError instanceof Error ? winbackError.message : String(winbackError)}`,
          );
        }
      } catch (err: any) {
        const wasCancelled = err.name === "CancelledError";
        if (!wasCancelled) {
          await finishJob(JOB_EVENTS, "error", undefined, err.message);
          await appendJobLog(JOB_EVENTS, `Nightly: event sync failed: ${err.message}`);
        }
        throw err;
      }
    }

    // Step 3: Incremental confidence recompute for players with recent tagged sessions
    failureStep = "Confidence recomputation";
    await heartbeatJob(JOB_NIGHTLY); // keep nightly alive across multi-step chain
    await startJob(JOB_CONFIDENCE_NIGHTLY);
    await appendJobLog(JOB_CONFIDENCE_NIGHTLY, `Confidence nightly started — window: last ${INCREMENTAL_DAYS_EFFECTIVE} days`);
    try {
      const confidenceStats = await observeSyncStep("Confidence recomputation", async () => {
        const cutoff = new Date(Date.now() - INCREMENTAL_DAYS_EFFECTIVE * 24 * 60 * 60 * 1000).toISOString();
        const { data: recentRows, error: recentErr } = await supabase
          .from("attendances")
          .select("player_id")
          .gte("attended_at", cutoff)
          .not("player_id", "is", null)
          .not("level", "is", null);         // only players with level-tagged records
        if (recentErr) throw new Error(recentErr.message);
        const recentPlayerIds = [...new Set((recentRows ?? []).map((r: any) => r.player_id as string))];
        await appendJobLog(JOB_CONFIDENCE_NIGHTLY, `Recomputing confidence for ${recentPlayerIds.length} players`);
        for (const pid of recentPlayerIds) await computeLevelConfidence(pid);
        return { players_computed: recentPlayerIds.length };
      });
      await finishJob(JOB_CONFIDENCE_NIGHTLY, "done", confidenceStats);
      await appendJobLog(JOB_CONFIDENCE_NIGHTLY, `Recomputed confidence for ${confidenceStats.players_computed} players`);
      await appendJobLog(JOB_NIGHTLY, `Step 3 complete — confidence recomputed for ${confidenceStats.players_computed} players`);
    } catch (err: any) {
      await finishJob(JOB_CONFIDENCE_NIGHTLY, "error", undefined, err.message);
      await appendJobLog(JOB_NIGHTLY, `Confidence recompute error (non-fatal): ${err.message}`);
    }

    // Step 4: Buddy pair graph (non-fatal)
    failureStep = "Buddy pairs";
    await heartbeatJob(JOB_NIGHTLY);
    try {
      await appendJobLog(JOB_NIGHTLY, "Step 4: updating buddy pair graph");
      const result = await observeSyncStep("Buddy pairs", () => computeBuddyPairs());
      const statsLine = Object.entries(result.stats).map(([k, v]) => `${k}: ${v}`).join(", ");
      await appendJobLog(JOB_NIGHTLY, `Step 4 complete — ${statsLine}`);
      if (result.errors?.length) {
        await appendJobLog(JOB_NIGHTLY, `Step 4 had ${result.errors.length} non-fatal errors`);
      }
    } catch (err: any) {
      await appendJobLog(JOB_NIGHTLY, `Buddy pair update error (non-fatal): ${err.message}`);
    }

    // Step 5: Churn score recompute (non-fatal, awaited directly)
    failureStep = "Churn scores";
    //
    // Behavior change from previous fetch-localhost pattern: this now blocks
    // until the entire batch finishes before Step 6 starts. Previously the
    // fetch returned 202 immediately and Step 6 ran concurrently against
    // stale churn scores. Total nightly chain runtime grows by ~6 minutes
    // (typical churn batch duration) but Step 6 (milestones) now runs
    // against fresh churn data — correctness win.
    await heartbeatJob(JOB_NIGHTLY);
    try {
      await appendJobLog(JOB_NIGHTLY, "Step 5: recomputing churn scores");
      const result = await observeSyncStep("Churn scores", () => runChurnScoreBatch());
      const statsLine = Object.entries(result.stats).map(([k, v]) => `${k}: ${v}`).join(", ");
      await appendJobLog(JOB_NIGHTLY, `Step 5 complete — ${statsLine}`);
      if (result.errors?.length) {
        await appendJobLog(JOB_NIGHTLY, `Step 5 had ${result.errors.length} non-fatal errors`);
      }
    } catch (err: any) {
      await appendJobLog(JOB_NIGHTLY, `Churn score recompute error (non-fatal): ${err.message}`);
    }

    // Manual data catch-up must not queue outbound milestone messages.
    failureStep = "Legacy milestones";
    await heartbeatJob(JOB_NIGHTLY);
    if (isRetentionOnlyMode()) {
      recordSkippedSyncStep("Legacy milestones", "Parked in retention-only mode");
      await appendJobLog(JOB_NIGHTLY, "Step 6: legacy milestone generation parked by RETENTION_ONLY_MODE");
    } else if (incrementalDaysOverride !== undefined) {
      recordSkippedSyncStep("Legacy milestones", "Skipped for manual catch-up");
      await appendJobLog(JOB_NIGHTLY, "Step 6: milestone messages skipped (manual catch-up)");
    } else {
      try {
        await appendJobLog(JOB_NIGHTLY, "Step 6: checking player milestones");
        const result = await observeSyncStep("Legacy milestones", () => runMilestoneBatch());
        const statsLine = Object.entries(result.stats).map(([k, v]) => `${k}: ${v}`).join(", ");
        await appendJobLog(JOB_NIGHTLY, `Step 6 complete — ${statsLine}`);
        if (result.errors?.length) {
          await appendJobLog(JOB_NIGHTLY, `Step 6 had ${result.errors.length} non-fatal errors`);
        }
      } catch (err: any) {
        await appendJobLog(JOB_NIGHTLY, `Milestone check error (non-fatal): ${err.message}`);
      }
    }

    // Step 7: Monthly recap — only on 1st of month (non-fatal)
    failureStep = "Legacy monthly recap";
    await heartbeatJob(JOB_NIGHTLY);
    try {
      const now = new Date();
      if (isRetentionOnlyMode()) {
        recordSkippedSyncStep("Legacy monthly recap", "Parked in retention-only mode");
        await appendJobLog(JOB_NIGHTLY, "Step 7: legacy monthly recap generation parked by RETENTION_ONLY_MODE");
      } else if (incrementalDaysOverride !== undefined) {
        recordSkippedSyncStep("Legacy monthly recap", "Skipped for manual catch-up");
        await appendJobLog(JOB_NIGHTLY, "Step 7: recap messages skipped (manual catch-up)");
      } else if (now.getDate() === 1) {
        const priorMonth = now.getMonth() === 0 ? 12 : now.getMonth();
        const priorYear  = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
        await appendJobLog(JOB_NIGHTLY, `Step 7: generating monthly recaps for ${priorYear}-${priorMonth}`);
        const result = await observeSyncStep("Legacy monthly recap", () => runMonthlyRecapBatch(priorMonth, priorYear));
        const statsLine = Object.entries(result.stats).map(([k, v]) => `${k}: ${v}`).join(", ");
        await appendJobLog(JOB_NIGHTLY, `Step 7 complete — ${statsLine}`);
        if (result.errors?.length) {
          await appendJobLog(JOB_NIGHTLY, `Step 7 had ${result.errors.length} non-fatal errors`);
        }
      } else {
        recordSkippedSyncStep("Legacy monthly recap", "Not the first day of the month");
        await appendJobLog(JOB_NIGHTLY, "Step 7: monthly recap skipped (not 1st of month)");
      }
    } catch (err: any) {
      await appendJobLog(JOB_NIGHTLY, `Monthly recap error (non-fatal): ${err.message}`);
    }

    // Step 8a: Incremental event fill sync — fetch capacity for newly-completed sessions
    failureStep = "Event fill";
    await heartbeatJob(JOB_NIGHTLY);
    try {
      await appendJobLog(JOB_NIGHTLY, "Step 8a: syncing event fill for recently-completed sessions");
      const fillStats = await observeSyncStep("Event fill", () => syncEventFill(
        CLUB_ID,
        (msg) => { recordSyncStepMessage(msg); return appendJobLog(JOB_NIGHTLY, msg); },
        { mode: "incremental", incrementalDays: INCREMENTAL_DAYS_EFFECTIVE },
      ));
      await appendJobLog(
        JOB_NIGHTLY,
        `Step 8a complete — fetched=${fillStats.fetched} ` +
          `skipped_already=${fillStats.skipped_already_recorded} ` +
          `errors=${fillStats.errors}`,
      );
    } catch (err: any) {
      await appendJobLog(JOB_NIGHTLY, `Event fill sync error (non-fatal): ${err.message}`);
    }

    // Step 8b: Program ratings recompute (non-fatal, every night)
    failureStep = "Program ratings";
    await heartbeatJob(JOB_NIGHTLY);
    try {
      await appendJobLog(JOB_NIGHTLY, "Step 8b: recomputing program ratings");
      const result = await observeSyncStep("Program ratings", () => computeProgramRatings(
        CLUB_ID,
        (msg) => { recordSyncStepMessage(msg); return appendJobLog(JOB_NIGHTLY, msg); },
      ));
      await appendJobLog(
        JOB_NIGHTLY,
        `Step 8b complete — archetypes: ${result.archetypes_computed}, ` +
          `fill_events: ${result.event_fill_rows_used}, ` +
          `attendances: ${result.attendances_classified}, ` +
          `ratings_upserted: ${result.ratings_upserted}`,
      );
      if (result.errors > 0) {
        await appendJobLog(JOB_NIGHTLY, `Step 8b had ${result.errors} non-fatal errors`);
      }
    } catch (err: any) {
      await appendJobLog(JOB_NIGHTLY, `Program ratings error (non-fatal): ${err.message}`);
    }

    // Step 9: Batch player timing computation (non-fatal)
    failureStep = "Player timing";
    // Computes attendance_archetype, avg_booking_lead_days, preferred_booking_dow
    // for every player whose timing_computed_at is stale (>22 h) or missing.
    await heartbeatJob(JOB_NIGHTLY);
    try {
      await appendJobLog(JOB_NIGHTLY, "Step 9: batch player timing computation");
      const timingResult = await observeSyncStep("Player timing", () => batchComputePlayerTiming(CLUB_ID));
      await appendJobLog(
        JOB_NIGHTLY,
        `Step 9 complete — computed=${timingResult.computed} skipped_cached=${timingResult.skipped_cached} ` +
        `errors=${timingResult.errors} dist=${JSON.stringify(timingResult.distribution)}`,
      );
    } catch (err: any) {
      await appendJobLog(JOB_NIGHTLY, `Batch timing error (non-fatal): ${err.message}`);
    }

    // Mark nightly_sync done — persist last_run_day so a same-day restart skips re-fire
    failureStep = "Nightly completion";
    await finishJob(
      JOB_NIGHTLY,
      "done",
      todayStr ? ({ last_run_day: todayStr } as unknown as Record<string, number>) : undefined,
    );
    await appendJobLog(JOB_NIGHTLY, "Nightly chain completed successfully");
    logger.info("[scheduler] Nightly chain completed");
    await recordRuntime("nightly", "done");
    await resolveOperatorAlert("nightly_failure");
    await resolveOperatorAlert("nightly_start_failure");
  } catch (err: any) {
    markNightlyFailed(err, failureStep);
    const wasCancelled = err.name === "CancelledError";
    await finishJob(JOB_NIGHTLY, wasCancelled ? "cancelled" : "error", undefined, err.message);
    await appendJobLog(JOB_NIGHTLY, `Nightly chain ${wasCancelled ? "cancelled" : "failed"}: ${err.message}`);
    logger.error({ err }, "[scheduler] Nightly chain ended with error");
    await recordRuntime("nightly", wasCancelled ? "cancelled" : "error");
    await alertOperator(nightlyFailureKey(), nightlyFailureDescription());
  } finally {
    clearInterval(heartbeat);
  }
}

export function startScheduler(): void {
  if (!backgroundJobsEnabled()) return;
  logger.info("[scheduler] Scheduler started — checking every 60s");

  // Feedback poller — retained but parked by RETENTION_ONLY_MODE.
  setInterval(async () => {
    if (!backgroundJobsEnabled() || isRetentionOnlyMode()) return;
    try {
      const fbLog = (msg: string) => logger.info(msg);
      const { value: result } = await withBackgroundLock("feedback-poller",
        () => sendFeedbackForRecentEvents(undefined, fbLog, 0.5));
      // windowHours = 0.5 = look back 30 minutes only
      if (result && result.eventsFound > 0) {
        logger.info(result, "[feedback-poller] Feedback texts triggered");
      }
    } catch (err) {
      logger.error({ err }, "[feedback-poller] Error — will retry next interval");
    }
  }, 30 * 60 * 1000); // every 30 minutes

  logger.info("[scheduler] Feedback poller started — checking every 30 minutes");

  setInterval(async () => {
    if (!backgroundJobsEnabled()) return;
    try {
      const schedule = await getClubSchedule();
      if (!schedule) return;

      if (!isTimeToRun(schedule.scheduledTime, schedule.timezone)) return;

      // Reclaim any crashed nightly job BEFORE checking its status.
      // Without this, a crash that left status="running" blocks every future tick.
      const reclaimed = await reclaimStaleJobs();
      if (reclaimed > 0) {
        logger.info({ reclaimed }, "[scheduler] reclaimStaleJobs: cleared stale job(s) before nightly tick check");
      }

      const nightlyJob = await getJob(JOB_NIGHTLY);
      if (nightlyJob.status === "running") {
        logger.info("[scheduler] Nightly job already running — skipping tick");
        return;
      }

      // Guard: skip if the chain already ran successfully today (protects against
      // same-day re-fire after a server restart during the scheduled hour).
      const todayStr = localDateStr(new Date(), schedule.timezone);
      const lastRunDay = (nightlyJob.stats as any)?.last_run_day ?? null;
      if (lastRunDay === todayStr) {
        logger.info({ todayStr }, "[scheduler] Nightly chain already ran today — skipping");
        return;
      }

      logger.info(
        { scheduledTime: schedule.scheduledTime, timezone: schedule.timezone, todayStr },
        "[scheduler] Time matched — triggering nightly chain"
      );

      runNightlyChain(todayStr).catch((err) => {
        logger.error({ err }, "[scheduler] Uncaught error in nightly chain");
      });
    } catch (err) {
      logger.error({ err }, "[scheduler] Tick error — will retry next interval");
    }
  }, 60_000);
}
