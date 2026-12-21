import type { MeiliSearch } from 'meilisearch';
import type { PostSearchDoc } from '../domain/post.js';

type Waiter = { resolve: () => void; reject: (error: unknown) => void };
type Pending<T> = { doc: T; waiters: Waiter[] };
type SoftDeleteDoc = { id: string; isDeleted: true };

export interface BatcherOptions {
  /** 单批最大文档数，达到即 flush */
  maxBatchSize: number;
  /** 批次中第一条文档最长等待时间（毫秒） */
  maxWaitMs: number;
}

/**
 * 攒批写入 Meilisearch：定量或定时，任一先到即 flush。
 * 同一 id 在一个批次内只保留最后一次操作（upsert / 软删互相覆盖），
 * 返回的 Promise 在该文档实际提交给 Meili 后 resolve，失败则 reject。
 */
export class MeiliDocBatcher {
  private upserts = new Map<string, Pending<PostSearchDoc>>();
  private deletes = new Map<string, Pending<SoftDeleteDoc>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly searchClient: MeiliSearch,
    private readonly indexName: string,
    private readonly options: BatcherOptions
  ) {}

  upsert(doc: PostSearchDoc): Promise<void> {
    return this.add(doc.id, doc, this.upserts, this.deletes);
  }

  softDelete(id: string): Promise<void> {
    return this.add(id, { id, isDeleted: true }, this.deletes, this.upserts);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const upserts = this.upserts;
    const deletes = this.deletes;
    if (upserts.size === 0 && deletes.size === 0) return;
    this.upserts = new Map();
    this.deletes = new Map();

    const index = this.searchClient.index(this.indexName);
    await Promise.all([
      this.send(upserts, (docs) => index.addDocuments(docs, { primaryKey: 'id' })),
      this.send(deletes, (docs) => index.updateDocuments(docs)),
    ]);
  }

  private add<T>(
    id: string,
    doc: T,
    target: Map<string, Pending<T>>,
    other: Map<string, { waiters: Waiter[] }>
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // 被覆盖的旧操作的等待者随最新操作一起完成
      const waiters = [...(target.get(id)?.waiters ?? []), ...(other.get(id)?.waiters ?? []), { resolve, reject }];
      other.delete(id);
      target.set(id, { doc, waiters });

      if (this.upserts.size + this.deletes.size >= this.options.maxBatchSize) {
        void this.flush();
      } else if (!this.timer) {
        this.timer = setTimeout(() => void this.flush(), this.options.maxWaitMs);
      }
    });
  }

  private async send<T>(batch: Map<string, Pending<T>>, write: (docs: T[]) => Promise<unknown>): Promise<void> {
    if (batch.size === 0) return;
    const entries = [...batch.values()];
    try {
      await write(entries.map((entry) => entry.doc));
      entries.forEach((entry) => entry.waiters.forEach((waiter) => waiter.resolve()));
    } catch (error) {
      entries.forEach((entry) => entry.waiters.forEach((waiter) => waiter.reject(error)));
    }
  }
}
