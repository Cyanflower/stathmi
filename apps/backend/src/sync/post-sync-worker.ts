import { PostSyncEngine } from './post-sync-engine.js';
import { PostSyncEventStore, type SyncEvent } from './post-sync-event-store.js';
import { PostgresListener } from './postgres-listener.js';

type SimpleLogger = {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
};

interface WorkerOptions {
  concurrency: number;
  pollIntervalMs: number;
  maxRetries: number;
  backoffStepsMs?: number[];
  listener?: PostgresListener;
  logger?: SimpleLogger;
}

export class PostSyncWorker {
  private readonly queue = new Set<string>();
  private readonly cooldownUntil = new Map<string, number>();
  /** 已放入批次、等待写入 Meili 的帖子，不占并发槽位 */
  private readonly inFlight = new Set<string>();
  private readonly backoffSteps: number[];
  private readonly logger: SimpleLogger;
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private active = 0;

  constructor(
    private readonly eventStore: PostSyncEventStore,
    private readonly engine: PostSyncEngine,
    private readonly options: WorkerOptions
  ) {
    this.backoffSteps = options.backoffStepsMs ?? [1000, 5000, 30000, 60000];
    this.logger = options.logger ?? console;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    if (this.options.listener) {
      await this.options.listener.start((postId) => this.enqueue(postId));
    }

    await this.pollOnce();
    this.pollTimer = setInterval(() => {
      this.pollOnce().catch((error) => {
        this.logger.error?.('[PostSyncWorker] poll failed', error);
      });
    }, this.options.pollIntervalMs);

    this.logger.info?.(
      `[PostSyncWorker] started (concurrency=${this.options.concurrency}, poll=${this.options.pollIntervalMs}ms)`
    );
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.options.listener) {
      await this.options.listener.stop();
    }
    // 尽量提交已攒的批次；未 ack 的事件留在表里，重启后会重新处理
    await this.engine.flush();
  }

  private enqueue(postId: string): void {
    if (!this.running) return;

    const cooldownUntil = this.cooldownUntil.get(postId);
    if (cooldownUntil && cooldownUntil > Date.now()) {
      return;
    }
    if (this.inFlight.has(postId)) {
      return;
    }

    this.queue.add(postId);
    void this.drain();
  }

  private async pollOnce(): Promise<void> {
    if (!this.running) return;
    // 最旧的事件可能都在批次中等待，放宽 limit 以免轮询看不到后面的事件
    const limit = this.options.concurrency * 2 + this.inFlight.size;
    const postIds = await this.eventStore.pollPostIds(limit, this.options.maxRetries);
    postIds.forEach((postId) => this.enqueue(postId));
  }

  private async drain(): Promise<void> {
    if (!this.running) return;
    while (this.active < this.options.concurrency && this.queue.size > 0) {
      const next = this.queue.values().next().value as string;
      this.queue.delete(next);
      this.active++;

      void this.process(next)
        .catch((error) => {
          this.logger.error?.('[PostSyncWorker] task failed', error);
        })
        .finally(() => {
          this.active--;
          void this.drain();
        });
    }
  }

  private async process(postId: string): Promise<void> {
    const event = await this.eventStore.getLatestEvent(postId, this.options.maxRetries);
    if (!event) {
      return;
    }

    this.inFlight.add(postId);
    let done: Promise<void>;
    try {
      ({ done } = await this.engine.stage(event.post_id, event.action));
    } catch (error) {
      this.inFlight.delete(postId);
      await this.handleFailure(event, error);
      throw error;
    }

    // 等待批量写入期间释放并发槽位
    void done
      .then(
        async () => {
          await this.eventStore.ackUntil(event.post_id, event.id);
          this.cooldownUntil.delete(postId);
        },
        async (error: unknown) => {
          this.logger.error?.('[PostSyncWorker] task failed', error);
          await this.handleFailure(event, error);
        }
      )
      .catch((error: unknown) => {
        this.logger.error?.('[PostSyncWorker] ack/markFailed failed', error);
      })
      .finally(() => {
        this.inFlight.delete(postId);
      });
  }

  private async handleFailure(event: SyncEvent, error: unknown): Promise<void> {
    const nextRetries = event.retries + 1;
    await this.eventStore.markFailed(event.id, nextRetries, error);
    if (nextRetries < this.options.maxRetries) {
      this.scheduleRetry(event.post_id, nextRetries);
    } else {
      this.logger.error?.(
        `[PostSyncWorker] reached max retries for post ${event.post_id}, action=${event.action}`
      );
    }
  }

  private scheduleRetry(postId: string, retryCount: number): void {
    const delay = this.computeBackoff(retryCount);
    const retryAt = Date.now() + delay;
    this.cooldownUntil.set(postId, retryAt);

    setTimeout(() => {
      this.cooldownUntil.delete(postId);
      this.enqueue(postId);
    }, delay);
  }

  private computeBackoff(retryCount: number): number {
    const index = Math.min(retryCount - 1, this.backoffSteps.length - 1);
    return this.backoffSteps[index] ?? 1000;
  }
}
