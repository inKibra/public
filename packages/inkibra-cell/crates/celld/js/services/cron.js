// Copyright 2026 Deno Land Inc. Apache-2.0 license.

// Cron triggers: the reserved cell that carries a script's whole schedule.
//
// A function declaration, as `services/queue.js` is, so a host appends this
// text and calls it from above. `host` is what differs between hosts:
//
// - `crons()`: the deployment's cron expressions, read at each use, so a
//   changed expression takes effect on the next activation.
// - `plan(crons, firedMs, nowMs, retry, failed)`: `celld_logic::cron::plan`
//   behind one synchronous call: `{ matching, armAt, armIsRetry }`. A
//   negative `firedMs` means "arming only, nothing fired".
// - `run(controller)`: one invocation of the script's `scheduled` handler,
//   resolved when the handler and what it left with `waitUntil` are done. It
//   rejects when the handler fails or the script has none.
function cronService(host) {
  class CronSchedule {
    constructor(state) {
      this._state = state;
      // Failures within one occurrence. Held in memory on purpose: losing the
      // count to an eviction only makes the next retry sooner, and every retry
      // is capped at the next occurrence anyway, so it need not be durable.
      this._retry = 0;
      // What a pending retry owes: the occurrence, the expressions of it that
      // failed, and the deadline the retry was armed for. A retry deadline is a
      // backoff instant and not an occurrence, so nothing about it can be
      // recovered from the deadline itself -- without this record the wake
      // matches no expression, runs nothing, and drops the failed tick in
      // silence. Held in memory beside `_retry` and for the same reason: an
      // eviction costs the retry, never the next occurrence.
      this._owed = null;
    }
    // celld calls this once per node after a deployment loads, because a cron
    // cell has no client to wake it. Arming is idempotent -- the same schedule
    // and the same clock give the same answer -- so it does not matter which
    // node wins the cell.
    async fetch() {
      // A pending retry is a deadline this cell already owes, and re-arming
      // would move it to the next occurrence and lose the tick it owes with it.
      if (this._owed !== null) return new Response(null, { status: 204 });
      const armed = await this._state.storage.getAlarm();
      // An alarm already due is a tick that is late, not one that is wrong.
      // Leaving it alone is what makes a fleet that was down fire the missed
      // occurrence once, instead of skipping it by re-arming into the future.
      if (armed === null || armed > Date.now()) await this._arm(null, [], false);
      return new Response(null, { status: 204 });
    }
    async alarm(info) {
      const crons = host.crons();
      // A retry wake carries the backoff instant as its deadline, so what to run
      // and what time to report both come from the record the failure left. Only
      // a deadline that is not a retry is an occurrence to match against.
      const owed = this._owed !== null && this._owed.armedFor === info.scheduledTime
        ? this._owed
        : null;
      const occurrence = owed === null ? info.scheduledTime : owed.at;
      // One deadline can belong to several expressions, and each is its own
      // invocation with its own controller.cron, as on Cloudflare. A retry
      // repeats only the expressions that failed, because the ones that
      // succeeded already ran for this occurrence.
      const due = owed === null
        ? host.plan(crons, info.scheduledTime, Date.now(), 0, false).matching
        : owed.indices;
      const failed = [];
      for (const index of due) {
        let noRetry = false;
        const controller = {
          // The occurrence, never the instant this attempt started, so a late
          // run and a retry both report the minute they were scheduled for.
          scheduledTime: occurrence,
          cron: crons[index],
          noRetry() { noRetry = true; },
        };
        try {
          await host.run(controller);
        } catch (error) {
          // Swallowed on purpose: this handler owns the re-arm below, so
          // throwing would hand the deadline to the generic alarm retry and
          // lose the next occurrence with it.
          console.error(
            `scheduled handler for cron ${JSON.stringify(crons[index])} failed:`,
            error);
          if (!noRetry) failed.push(index);
        }
      }
      await this._arm(occurrence, failed, owed !== null);
    }
    // `occurrence` is the tick just handled, or null when the cell is only
    // arming, `failed` holds the expressions of it still owed, and `retried`
    // says the deadline just handled was a backoff rather than an occurrence.
    async _arm(occurrence, failed, retried) {
      const crons = host.crons();
      // The count is failures within one occurrence, so a fresh occurrence
      // starts at one however the last one ended. Carrying it across would
      // spend `alarm_retry`'s ceiling once and leave every later occurrence
      // with no retry at all, which is a budget for the schedule and not for
      // the tick.
      this._retry = failed.length ? (retried ? this._retry + 1 : 1) : 0;
      // A negative first argument means "arming only, nothing fired".
      const plan = host.plan(crons, -1, Date.now(), this._retry, failed.length > 0);
      // The next occurrence beats the backoff whenever it is sooner, and it then
      // cancels the retry rather than queueing behind it, so the record the
      // retry needed goes when the retry does.
      this._owed = plan.armIsRetry
        ? { at: occurrence, indices: failed, armedFor: plan.armAt }
        : null;
      // No expression matches again and nothing is owed: the deployment dropped
      // its crons, so the cell retires rather than waking forever.
      if (plan.armAt === null) await this._state.storage.deleteAlarm();
      else await this._state.storage.setAlarm(plan.armAt);
    }
  }
  return { CronSchedule };
}
