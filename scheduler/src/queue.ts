import { RateLimitInfo } from './types';

interface QueuedSession {
  sessionId: string;
  retryAfterMs: number;
  request: any;
}

class RetryQueue {
  private queue: Map<string, QueuedSession> = new Map();
  private globalRetryAfter: Date = new Date();
  private scheduleTimer: NodeJS.Timeout | null = null;
  private onRetry: ((sessionId: string) => Promise<void>) | null = null;

  setOnRetry(callback: (sessionId: string) => Promise<void>) {
    this.onRetry = callback;
  }

  enqueue(sessionId: string, retryAfterMs: number, request: any): void {
    const retryTime = new Date(Date.now() + retryAfterMs);

    // Update global retry time if this would retry later
    if (retryTime > this.globalRetryAfter) {
      this.globalRetryAfter = retryTime;
    }

    this.queue.set(sessionId, {
      sessionId,
      retryAfterMs,
      request,
    });

    this.scheduleCheck();
  }

  private scheduleCheck(): void {
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
    }

    const delayMs = Math.max(0, this.globalRetryAfter.getTime() - Date.now());
    this.scheduleTimer = setTimeout(() => {
      this.processQueue();
    }, delayMs);
  }

  private async processQueue(): Promise<void> {
    const now = new Date();
    const toRetry: string[] = [];

    for (const [sessionId, item] of this.queue) {
      const retryTime = new Date(item.sessionId);
      // Calculate retry time from when it was enqueued
      // For simplicity, just check if we should retry now based on globalRetryAfter
      if (now >= this.globalRetryAfter) {
        toRetry.push(sessionId);
      }
    }

    // Remove from queue and retry
    for (const sessionId of toRetry) {
      this.queue.delete(sessionId);
      if (this.onRetry) {
        try {
          await this.onRetry(sessionId);
        } catch (err) {
          console.error(`Failed to retry session ${sessionId}:`, err);
        }
      }
    }

    // If queue still has items, reschedule
    if (this.queue.size > 0) {
      this.scheduleCheck();
    }
  }

  getBackoffMs(retryCount: number): number {
    // Start at 60s, multiply 2x per retry, cap at 240s
    const backoff = Math.min(60000 * Math.pow(2, retryCount), 240000);
    return backoff;
  }

  size(): number {
    return this.queue.size;
  }
}

export const retryQueue = new RetryQueue();

export function detectRateLimit(output: string): RateLimitInfo {
  const lines = output.split('\n');
  let retryAfterMs = 0;

  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'error') {
        if (
          obj.error?.type === 'rate_limit_error' ||
          obj.error?.type === 'overloaded_error'
        ) {
          if (obj.error?.retry_after_ms) {
            retryAfterMs = obj.error.retry_after_ms;
          }
          return {
            isRateLimited: true,
            retryAfterMs,
          };
        }
      }
    } catch (e) {
      // Not JSON, skip
    }
  }

  return {
    isRateLimited: false,
    retryAfterMs: 0,
  };
}
