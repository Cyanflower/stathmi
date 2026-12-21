/**
 * 修复缺失内容的帖子
 *
 * 运行方式：
 *   cd apps/backend && npx tsx src/scripts/fix-missing-content.ts [--dry-run] [--limit=100]
 *
 * 环境变量：
 *   DISCORD_BOT_TOKEN - Discord Bot Token（必需）
 *   DATABASE_URL - 数据库连接字符串（必需）
 *
 * 功能：
 * 1. 查找数据库中缺少内容的帖子
 * 2. 从 Discord API 获取首楼内容和附件
 * 3. 更新数据库（以正确的 JSONB 格式写入 attachment_urls）
 * 4. 触发 Meilisearch 重新同步
 *
 * 附加功能：
 *   --fix-format  修复之前以偏差格式写入的 attachment_urls（双重序列化）
 */
import 'dotenv/config';
import { createDatabase } from '../services/db.js';
import { createDiscordFetcher } from '../services/discordFetcher.js';
import { sql } from 'kysely';

const parseArgs = () => {
  const args = process.argv.slice(2);
  return {
    dryRun: args.includes('--dry-run'),
    fixFormat: args.includes('--fix-format'),
    limit: parseInt(args.find((arg) => arg.startsWith('--limit='))?.split('=')[1] ?? '100', 10),
    daysBack: parseInt(args.find((arg) => arg.startsWith('--days='))?.split('=')[1] ?? '30', 10),
  };
};

/**
 * 将 URL 数组以正确的 JSONB 格式写入数据库
 */
const toJsonb = (urls: string[]) => sql<string>`${JSON.stringify(urls)}::jsonb`;

const main = async () => {
  const { dryRun, fixFormat, limit, daysBack } = parseArgs();

  console.log(`\n🔧 修复缺失内容的帖子\n`);
  console.log(`模式: ${dryRun ? '检查模式 (dry-run)' : '修复模式'}`);
  console.log(`限制: ${limit} 条`);
  console.log(`时间范围: 最近 ${daysBack} 天`);
  if (fixFormat) {
    console.log(`附加: 修复偏差格式的 attachment_urls`);
  }

  // 检查环境变量
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const db = createDatabase(databaseUrl);
  const fetcher = createDiscordFetcher();

  // 修复偏差格式（不需要 Discord token）
  if (fixFormat) {
    console.log(`\n🔍 检查偏差格式的 attachment_urls...`);

    const malformedPosts = await db
      .selectFrom('posts_main')
      .select(['thread_id', 'attachment_urls'])
      .where('attachment_urls', 'is not', null)
      .where(sql<boolean>`jsonb_typeof(attachment_urls) = 'string'`)
      .limit(limit)
      .execute();

    console.log(`找到 ${malformedPosts.length} 个偏差格式的记录`);

    if (malformedPosts.length > 0 && !dryRun) {
      let formatFixed = 0;
      let formatFailed = 0;

      for (const post of malformedPosts) {
        try {
          const rawValue = post.attachment_urls as unknown as string;
          const parsed = JSON.parse(rawValue);

          if (Array.isArray(parsed)) {
            await db
              .updateTable('posts_main')
              .set({ attachment_urls: toJsonb(parsed) })
              .where('thread_id', '=', post.thread_id)
              .execute();

            await db
              .insertInto('web_app.post_sync_events' as any)
              .values({ post_id: post.thread_id, action: 'UPDATE' })
              .execute();

            formatFixed++;
          }
        } catch (error) {
          console.error(`\n❌ 修复格式失败 ${post.thread_id}:`, error);
          formatFailed++;
        }
      }

      console.log(`\n✅ 格式修复完成!`);
      console.log(`  - 成功: ${formatFixed}`);
      console.log(`  - 失败: ${formatFailed}`);
    } else if (dryRun && malformedPosts.length > 0) {
      console.log('📋 偏差格式的记录:');
      for (const post of malformedPosts.slice(0, 10)) {
        console.log(`  - ${post.thread_id}`);
      }
      if (malformedPosts.length > 10) {
        console.log(`  ... 还有 ${malformedPosts.length - 10} 个`);
      }
    }
  }

  // 如果没有 Discord token 且不是纯 fix-format 模式，则退出
  if (!fetcher) {
    if (!fixFormat) {
      throw new Error('DISCORD_BOT_TOKEN is required');
    }
    console.log('\n⚠️  没有 DISCORD_BOT_TOKEN，跳过内容修复');
    await db.destroy();
    return;
  }

  const cutoffDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

  // 查找缺少内容的帖子
  console.log(`\n📊 查找缺少内容的帖子...\n`);

  const postsToFix = await db
    .selectFrom('posts_main')
    .select(['thread_id', 'title', 'created_at'])
    .where('is_deleted', '=', false)
    .where('created_at', '>=', cutoffDate)
    .where((eb) =>
      eb.or([eb('first_message_content', 'is', null), eb('first_message_content', '=', '')])
    )
    .orderBy('created_at', 'desc')
    .limit(limit)
    .execute();

  console.log(`找到 ${postsToFix.length} 个需要修复的帖子\n`);

  if (postsToFix.length === 0) {
    console.log('✅ 没有需要修复的帖子');
    await db.destroy();
    return;
  }

  if (dryRun) {
    console.log('📋 需要修复的帖子:');
    for (const post of postsToFix.slice(0, 20)) {
      console.log(`  - ${post.thread_id}: ${post.title?.slice(0, 40)}...`);
    }
    if (postsToFix.length > 20) {
      console.log(`  ... 还有 ${postsToFix.length - 20} 个`);
    }
    await db.destroy();
    return;
  }

  // 开始修复
  console.log('🔄 开始从 Discord 获取内容...\n');

  let fixed = 0;
  let failed = 0;
  let skipped = 0;

  for (let i = 0; i < postsToFix.length; i++) {
    const post = postsToFix[i];
    process.stdout.write(`\r  进度: ${i + 1}/${postsToFix.length} (已修复: ${fixed}, 失败: ${failed})`);

    try {
      const [content, threadInfo] = await Promise.all([
        fetcher.fetchMessage(String(post.thread_id), String(post.thread_id)),
        fetcher.fetchThread(String(post.thread_id)),
      ]);

      if (!content && !threadInfo) {
        failed++;
        continue;
      }

      if (!content?.content && !content?.attachmentUrls.length && !threadInfo) {
        // Discord 上也没有内容
        skipped++;
        continue;
      }

      // 更新数据库（使用正确的 JSONB 格式）
      await db
        .updateTable('posts_main')
        .set({
          first_message_content: content?.content || null,
          attachment_urls: content ? toJsonb(content.attachmentUrls) : undefined,
          reaction_count: content?.reactionCount ?? 0,
          reply_count: threadInfo?.replyCount ?? 0,
        })
        .where('thread_id', '=', post.thread_id)
        .execute();

      // 插入同步事件，触发 Meilisearch 重新同步
      await db
        .insertInto('web_app.post_sync_events' as any)
        .values({
          post_id: post.thread_id,
          action: 'UPDATE',
        })
        .execute();

      fixed++;
    } catch (error) {
      console.error(`\n❌ 修复帖子 ${post.thread_id} 失败:`, error);
      failed++;
    }
  }

  console.log(`\n\n✅ 修复完成!`);
  console.log(`  - 成功修复: ${fixed}`);
  console.log(`  - 失败: ${failed}`);
  console.log(`  - 跳过（Discord 上也没内容）: ${skipped}`);

  if (fixed > 0) {
    console.log(`\n📝 已触发 ${fixed} 个帖子的 Meilisearch 重新同步`);
    console.log('   如果 syncer 正在运行，内容会自动同步到搜索索引');
  }

  await db.destroy();
};

main().catch((error) => {
  console.error('\n❌ 修复脚本执行失败:', error);
  process.exit(1);
});
