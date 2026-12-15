/**
 * attendanceCron.js — Server-side 7:00 PM IST Automatic Absent Scheduler & Missed-Run Recovery
 *
 * - Primary schedule: 19:00 Asia/Kolkata every day (0 19 * * *).
 * - Recovery schedule: Every 15 minutes + initial startup check to catch
 *   any missed 7 PM run after VPS downtime or server restart without touching pre-activation history.
 */
const cron = require('node-cron');
const { runScheduledAutoAbsentCheck } = require('../modules/attendance/attendance.automation');

let recoveryIntervalStarted = false;

function startAttendanceCron() {
  // Primary 7:00 PM IST daily job
  cron.schedule(
    '0 19 * * *',
    () => {
      runScheduledAutoAbsentCheck({ trigger: 'scheduled_7pm_ist' }).catch((err) =>
        console.error('[ATTENDANCE-CRON] 7 PM auto-absent run failed:', err.message)
      );
    },
    { timezone: 'Asia/Kolkata' }
  );

  // Periodic missed-job recovery check every 15 minutes (idempotent & cutoff-guarded)
  if (!recoveryIntervalStarted) {
    recoveryIntervalStarted = true;
    cron.schedule(
      '*/15 * * * *',
      () => {
        runScheduledAutoAbsentCheck({ trigger: 'periodic_recovery_check' }).catch((err) =>
          console.error('[ATTENDANCE-CRON] Recovery check failed:', err.message)
        );
      },
      { timezone: 'Asia/Kolkata' }
    );
  }

  // Immediate startup catch-up check (non-blocking)
  setImmediate(() => {
    runScheduledAutoAbsentCheck({ trigger: 'startup_recovery_check' })
      .then((res) => {
        const createdTotal = (res.runs || []).reduce((acc, r) => acc + (r.createdCount || 0), 0);
        if (createdTotal > 0) {
          console.log(`[ATTENDANCE-CRON] Startup missed-job recovery marked ${createdTotal} absent record(s).`);
        }
      })
      .catch((err) => console.error('[ATTENDANCE-CRON] Startup recovery check failed:', err.message));
  });

  console.log('[ATTENDANCE-CRON] 📅 Daily 7:00 PM IST auto-absent scheduler active (Asia/Kolkata)');
}

module.exports = { startAttendanceCron };
