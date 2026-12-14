'use strict';

const STALE_AFTER = 90000;
const MAX_DATE = 8640000000000000;

// Diagnostics must never interrupt a poll or a device operation.
function bestEffort(observe) {
  try {
    observe();
  } catch (error) {
    // The next observation can still succeed.
  }
}

class Health {

  constructor(endpoints, startedAt, logger) {
    this.startedAt = startedAt;
    this.logger = logger;
    this.sources = new Map(endpoints.map((endpoint) => [endpoint, {
      active: null,
      successes: [],
      fetchError: null,
      processingErrors: [],
      deviceIssues: new Map(),
      pollFailed: false,
    }]));
  }

  activity(endpoint, active) {
    const source = this.sources.get(endpoint);
    if (source.active === active) return;
    source.active = active;
    this.logger.log(`VMA ${endpoint} polling ${active ? 'active' : 'inactive'}`);
  }

  success(endpoint, at, rawCount, normalizedCount) {
    const source = this.sources.get(endpoint);
    const first = source.successes.length === 0;
    const recovered = source.fetchError !== null;
    source.successes = [{ at, rawCount, normalizedCount }, ...source.successes.slice(0, 1)];
    source.fetchError = null;
    if (first) this.logger.log(`VMA ${endpoint} first successful poll`);
    if (recovered) this.logger.log(`VMA ${endpoint} fetch recovered`);
  }

  failure(endpoint, kind, status) {
    const source = this.sources.get(endpoint);
    const previous = source.fetchError;
    source.fetchError = { kind, status };
    if (!previous || previous.kind !== kind || previous.status !== status) {
      this.logger.error(`VMA ${endpoint} fetch failed: ${kind}${status === null ? '' : ` ${status}`}`);
    }
  }

  processing(endpoint, results, getDevices) {
    const source = this.sources.get(endpoint);
    for (const { device, completed, issues } of results) {
      // Skipped or interrupted targets leave their previous errors unresolved.
      if (completed) source.deviceIssues.delete(device);
      if (issues.size) {
        const previous = source.deviceIssues.get(device) || [];
        source.deviceIssues.set(device, new Set([...previous, ...issues]));
      }
    }

    if (results.some(({ completed, issues }) => completed && !issues.size)) {
      source.pollFailed = false;
      if (source.deviceIssues.size) {
        bestEffort(() => {
          const devices = new Set(getDevices());
          for (const device of source.deviceIssues.keys()) {
            if (!devices.has(device)) source.deviceIssues.delete(device);
          }
        });
      }
    }
    this.updateProcessingErrors(endpoint);
  }

  pollFailure(endpoint) {
    this.sources.get(endpoint).pollFailed = true;
    this.updateProcessingErrors(endpoint);
  }

  updateProcessingErrors(endpoint) {
    const source = this.sources.get(endpoint);
    const issues = new Set(source.pollFailed ? ['poll'] : []);
    for (const deviceIssues of source.deviceIssues.values()) {
      for (const issue of deviceIssues) issues.add(issue);
    }
    const errors = [...issues].sort();
    if (errors.join() === source.processingErrors.join()) return;
    source.processingErrors = errors;
    if (errors.length) this.logger.error(`VMA ${endpoint} processing failed: ${errors.join(', ')}`);
    else this.logger.log(`VMA ${endpoint} processing recovered`);
  }

  snapshot(now, polls) {
    const sources = {};
    for (const [endpoint, source] of this.sources) {
      const {
        active, successes, fetchError, processingErrors,
      } = source;
      const { timer, due, retryAt } = polls.get(endpoint);
      // The scheduler also applies jitter and may wake early for a long Retry-After.
      const scheduledRetry = active === true && retryAt > 0 && timer !== null
        ? Math.max(due, retryAt) : null;
      sources[endpoint] = {
        active,
        stale: active === true && successes.length > 0 && now - successes[0].at >= STALE_AFTER,
        successes: successes.map(({ at, rawCount, normalizedCount }) => ({ at, rawCount, normalizedCount })),
        fetchError: fetchError && { kind: fetchError.kind, status: fetchError.status },
        nextRetryAt: scheduledRetry > now && scheduledRetry <= MAX_DATE ? scheduledRetry : null,
        processingErrors: processingErrors.slice(),
      };
    }
    return { startedAt: this.startedAt, sources };
  }

}

module.exports = { Health, bestEffort };
