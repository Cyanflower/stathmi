import { sql, type Kysely } from 'kysely';
import type { MeiliSearch } from 'meilisearch';
import type { DB } from '../types/database.js';
import { getAppConfig } from '../config/app-config.js';
import { mapPostToSearchDoc } from '../domain/post.js';
import { KyselyPostsReadRepository } from '../repositories/db/PostsReadRepository.kysely.js';
import { createDiscordFetcher, type DiscordContentFetcher } from '../services/discordFetcher.js';
import { MeiliDocBatcher, type BatcherOptions } from './meili-doc-batcher.js';

export type SyncAction = 'INSERT' | 'UPDATE' | 'DELETE';

interface SyncOptions {
  /** 进度回调 */
  onProgress?: (current: number, total: number, fixed: number) => void;
}

interface EngineOptions {
  /** 是否自动修复缺失内容（需要 DISCORD_BOT_TOKEN） */
  autoFixContent?: boolean;
  /** 启用后 apply/stage 写入走攒批（定量或定时），不传则逐条直写 */
  batch?: BatcherOptions;
}

export class PostSyncEngine {
  private readonly indexName: string;
  private readonly whitelist: Set<string>;
  private readonly postsRepo: KyselyPostsReadRepository;
  private readonly discordFetcher: DiscordContentFetcher | null;
  private readonly autoFixContent: boolean;
  private readonly batcher: MeiliDocBatcher | null;

  constructor(
    private readonly db: Kysely<DB>,
    private readonly searchClient: MeiliSearch,
    indexName?: string,
    options?: EngineOptions
  ) {
    this.indexName = indexName ?? process.env.MEILI_INDEX_POSTS ?? 'posts';
    this.postsRepo = new KyselyPostsReadRepository(db);
    const { whitelistedChannelIds } = getAppConfig();
    this.whitelist = new Set(whitelistedChannelIds ?? []);
    this.discordFetcher = createDiscordFetcher();
    this.autoFixContent = options?.autoFixContent ?? false;
    this.batcher = options?.batch ? new MeiliDocBatcher(searchClient, this.indexName, options.batch) : null;
  }

  async apply(postId: string, action: SyncAction): Promise<void> {
    const { done } = await this.stage(postId, action);
    await done;
  }

  /**
   * 读库并提交写入；启用批量时只放入批次，done 在实际写入 Meili 后 resolve
   */
  async stage(postId: string, action: SyncAction): Promise<{ done: Promise<void> }> {
    if (action === 'DELETE') {
      return { done: this.softDelete(postId) };
    }

    return this.syncPost(postId);
  }

  async flush(): Promise<void> {
    await this.batcher?.flush();
  }

  async syncAllPosts(batchSize = 200, options?: SyncOptions): Promise<void> {
    const { onProgress } = options ?? {};
    const total = await this.postsRepo.count(true);
    const index = this.searchClient.index(this.indexName);
    let offset = 0;
    let fixedCount = 0;

    if (this.autoFixContent && !this.discordFetcher) {
      console.warn('[PostSyncEngine] autoFixContent enabled but DISCORD_BOT_TOKEN not set, skipping content fix');
    }

    while (offset < total) {
      const posts = await this.postsRepo.listLatest(batchSize, offset, true);
      if (posts.length === 0) break;

      // 自动修复缺失内容
      if (this.autoFixContent && this.discordFetcher) {
        const postsNeedingFix = posts.filter((p) => !p.content || p.content.trim() === '');
        if (postsNeedingFix.length > 0) {
          fixedCount += await this.fixMissingContent(postsNeedingFix);
        }
      }

      // 重新获取帖子（可能已被修复）
      const refreshedPosts = this.autoFixContent
        ? await this.postsRepo.findByIds(posts.map((p) => p.id), true)
        : posts;

      const documents = refreshedPosts
        .filter((post) => {
          if (this.whitelist.size > 0 && !this.whitelist.has(post.categoryId)) {
            return false;
          }
          return true;
        })
        .map((post) => mapPostToSearchDoc(post));

      if (documents.length > 0) {
        await index.addDocuments(documents, { primaryKey: 'id' });
      }

      offset += posts.length;
      onProgress?.(offset, total, fixedCount);
    }

    if (this.autoFixContent && fixedCount > 0) {
      console.log(`[PostSyncEngine] Fixed content for ${fixedCount} posts`);
    }
  }

  /**
   * 修复缺失内容的帖子
   */
  private async fixMissingContent(posts: Array<{ id: string; categoryId: string }>): Promise<number> {
    if (!this.discordFetcher) return 0;

    let fixed = 0;

    for (const post of posts) {
      try {
        const [content, threadInfo] = await Promise.all([
          this.discordFetcher.fetchMessage(post.id, post.id),
          this.discordFetcher.fetchThread(post.id),
        ]);

        if (content || threadInfo) {
          await this.db
            .updateTable('posts_main')
            .set({
              first_message_content: content?.content || null,
              attachment_urls: content ? sql`${JSON.stringify(content.attachmentUrls)}::jsonb` : undefined,
              reaction_count: content?.reactionCount ?? 0,
              reply_count: threadInfo?.replyCount ?? 0,
            })
            .where('thread_id', '=', post.id)
            .execute();

          fixed++;
        }
      } catch (error) {
        // 忽略单个帖子的错误，继续处理其他帖子
        console.error(`[PostSyncEngine] Failed to fix content for post ${post.id}:`, error);
      }
    }

    return fixed;
  }

  private async syncPost(postId: string): Promise<{ done: Promise<void> }> {
    let post = await this.postsRepo.findById(postId, true);
    if (!post) {
      // 查不到未删除记录（软删 / 物理删 / 不存在）：同步为软删，避免 Meili 留下僵尸文档
      return { done: this.softDelete(postId) };
    }

    if (this.whitelist.size > 0 && !this.whitelist.has(post.categoryId)) {
      return { done: this.softDelete(postId) };
    }

    // 自动修复缺失内容和统计数据
    if (this.autoFixContent && this.discordFetcher && (!post.content || post.content.trim() === '')) {
      try {
        const [content, threadInfo] = await Promise.all([
          this.discordFetcher.fetchMessage(postId, postId),
          this.discordFetcher.fetchThread(postId),
        ]);

        if (content || threadInfo) {
          await this.db
            .updateTable('posts_main')
            .set({
              first_message_content: content?.content || null,
              attachment_urls: content ? sql`${JSON.stringify(content.attachmentUrls)}::jsonb` : undefined,
              reaction_count: content?.reactionCount ?? 0,
              reply_count: threadInfo?.replyCount ?? 0,
            })
            .where('thread_id', '=', postId)
            .execute();

          // 重新获取更新后的帖子
          post = (await this.postsRepo.findById(postId, true))!;
        }
      } catch (error) {
        console.error(`[PostSyncEngine] Failed to fix content for post ${postId}:`, error);
      }
    }

    const doc = mapPostToSearchDoc(post);
    if (this.batcher) {
      return { done: this.batcher.upsert(doc) };
    }
    await this.searchClient.index(this.indexName).addDocuments([doc], { primaryKey: 'id' });
    return { done: Promise.resolve() };
  }

  private async softDelete(postId: string): Promise<void> {
    if (this.batcher) {
      return this.batcher.softDelete(postId);
    }
    await this.searchClient.index(this.indexName).updateDocuments([{ id: postId, isDeleted: true }]);
  }
}
