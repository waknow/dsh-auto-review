import { nextCronOccurrence, parseCronExpression } from '../src/schedule.js';

const MAX_TIMEOUT = 2147483647;

/**
 * Small one-expression cron scheduler built on setTimeout; injectable clock/timers for tests.
 */
export class CronScheduler {
  constructor(options = {}) {
    const {
      expression = '30 2 * * *',
      timeZone = 'Asia/Shanghai',
      enabled = true,
      runOnStart = false,
      onRun = null,
      logger = null,
      now = () => new Date(),
      setTimeoutImpl = setTimeout,
      clearTimeoutImpl = clearTimeout,
    } = options;
    this.expression = expression;
    this.timeZone = timeZone;
    this.enabled = enabled !== false;
    this.runOnStart = runOnStart === true;
    this.onRun = onRun;
    this.logger = logger;
    this.now = now;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.timer = null;
    this.stopped = true;
    this.nextRunAt = null;
    this.lastTriggeredAt = null;
    this.lastError = null;
    this.valid = true;
    if (this.enabled) {
      try {
        parseCronExpression(this.expression);
      } catch (err) {
        this.valid = false;
        this.lastError = err?.message || String(err);
        this.logger?.warn?.(`dsh-auto-review: 无效的 cron 表达式 ${this.expression}: ${this.lastError}`);
      }
    }
  }

  start() {
    if (!this.enabled || !this.valid || !this.stopped) return;
    this.stopped = false;
    if (this.runOnStart) {
      Promise.resolve().then(() => this.fire('startup'));
    }
    this.scheduleNext();
  }

  scheduleNext() {
    if (this.stopped || !this.enabled || !this.valid) return;
    try {
      const nowDate = this.now();
      const next = nextCronOccurrence(this.expression, nowDate, this.timeZone);
      this.nextRunAt = next.toISOString();
      this.lastError = null;
      const targetMs = next.getTime();
      const delay = Math.max(1, targetMs - nowDate.getTime());
      const wait = Math.min(delay, MAX_TIMEOUT);
      this.timer = this.setTimeoutImpl(() => {
        this.timer = null;
        if (this.stopped) return;
        if (this.now().getTime() >= targetMs) {
          this.fire(this.nextRunAt);
        }
        this.scheduleNext();
      }, wait);
      if (this.timer && typeof this.timer === 'object' && typeof this.timer.unref === 'function') {
        this.timer.unref();
      }
    } catch (err) {
      this.lastError = err?.message || String(err);
      this.nextRunAt = null;
      this.logger?.error?.(`dsh-auto-review: 计算下次调度失败: ${this.lastError}`);
    }
  }

  async fire(scheduledFor) {
    if (this.stopped) return;
    this.lastTriggeredAt = this.now().toISOString();
    try {
      await this.onRun?.({ scheduledFor, trigger: 'schedule' });
    } catch (err) {
      this.lastError = err?.message || String(err);
      this.logger?.warn?.(`dsh-auto-review: 调度触发失败: ${this.lastError}`);
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer !== null && this.timer !== undefined) {
      try { this.clearTimeoutImpl(this.timer); } catch { /* ignore */ }
    }
    this.timer = null;
    this.nextRunAt = null;
  }

  info() {
    return {
      enabled: this.enabled,
      cron: this.expression,
      timeZone: this.timeZone,
      nextRunAt: this.nextRunAt,
      lastTriggeredAt: this.lastTriggeredAt,
      lastError: this.lastError,
    };
  }
}
