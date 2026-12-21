import type { Redis } from 'ioredis';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { DB } from '../types/database.js';
import { getDiscordCdnExpiry, parseDiscordAttachmentUrl } from '../utils/discord-attachments.js';

export type CachedDiscordAttachment = {
  url: string;
  expiresAt: number;
};

const CACHE_KEY_PREFIX = 'opz:discord-attachment:cache';
const MISSING_KEY_PREFIX = 'opz:discord-attachment:missing';
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const EXPIRY_SAFETY_WINDOW_MS = 5 * 60 * 1000;
const MIN_CACHE_TTL_SECONDS = 60;
const MISSING_TTL_SECONDS = 10 * 60;
const REFRESH_BATCH_SIZE = 50;
const REFRESH_TIMEOUT_MS = 5000;
const MAX_RATE_LIMIT_WAIT_MS = 2000;

const cacheKey = (channelId: string, attachmentId: string): string =>
  `${CACHE_KEY_PREFIX}:${channelId}:${attachmentId}`;

const missingKey = (channelId: string, attachmentId: string): string =>
  `${MISSING_KEY_PREFIX}:${channelId}:${attachmentId}`;

const isFresh = (expiresAt: number | null): expiresAt is number =>
  expiresAt !== null && expiresAt > Date.now() + EXPIRY_SAFETY_WINDOW_MS;

const isFreshUrl = (url: string): boolean => isFresh(getDiscordCdnExpiry(url));

const parseCachedAttachment = (raw: string | null): CachedDiscordAttachment | null => {
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as CachedDiscordAttachment;
    return parsed.url && isFresh(parsed.expiresAt) ? { url: parsed.url, expiresAt: parsed.expiresAt } : null;
  } catch {
    return null;
  }
};

const cacheAttachmentUrls = async (redis: Redis, urls: string[]): Promise<void> => {
  const pipeline = redis.pipeline();
  const now = Date.now();

  for (const url of urls) {
    const ref = parseDiscordAttachmentUrl(url);
    const expiresAt = getDiscordCdnExpiry(url);
    if (!ref || !isFresh(expiresAt)) continue;

    const ttlSeconds = Math.max(MIN_CACHE_TTL_SECONDS, Math.floor((expiresAt - now - EXPIRY_SAFETY_WINDOW_MS) / 1000));
    const cached: CachedDiscordAttachment = { url, expiresAt };
    pipeline.set(cacheKey(ref.channelId, ref.attachmentId), JSON.stringify(cached), 'EX', ttlSeconds);
  }

  if (pipeline.length > 0) {
    await pipeline.exec();
  }
};

const toDiscordUrls = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((url): url is string => typeof url === 'string' && parseDiscordAttachmentUrl(url) !== null)
    : [];

const matchesAttachment = (url: string, channelId: string, attachmentId: string): boolean => {
  const ref = parseDiscordAttachmentUrl(url);
  return ref?.channelId === channelId && ref.attachmentId === attachmentId;
};

// 只为库里登记过的附件签名，避免路由变成任意附件的签名代理
const findStoredAttachmentUrls = async (
  db: Kysely<DB>,
  channelId: string,
  attachmentId: string
): Promise<string[] | null> => {
  const byThread = await db
    .selectFrom('posts_main')
    .select('attachment_urls')
    .where('thread_id', '=', channelId)
    .where('is_deleted', '=', false)
    .executeTakeFirst();

  const threadUrls = toDiscordUrls(byThread?.attachment_urls);
  if (threadUrls.some((url) => matchesAttachment(url, channelId, attachmentId))) {
    return threadUrls;
  }

  // 少数附件 URL 里的频道 ID 与帖子 ID 不一致
  const byAttachment = await db
    .selectFrom('posts_main')
    .select('attachment_urls')
    .where('is_deleted', '=', false)
    .where(sql<boolean>`jsonb_typeof(attachment_urls) = 'array'`)
    .where(sql<boolean>`attachment_urls::text like ${`%/attachments/${channelId}/${attachmentId}/%`}`)
    .executeTakeFirst();

  const urls = toDiscordUrls(byAttachment?.attachment_urls);
  return urls.some((url) => matchesAttachment(url, channelId, attachmentId)) ? urls : null;
};

type RefreshUrlsResponse = {
  refreshed_urls?: Array<{ original: string; refreshed: string }>;
  retry_after?: number;
};

const requestRefreshedUrls = async (token: string, urls: string[]): Promise<string[]> => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(`${DISCORD_API_BASE}/attachments/refresh-urls`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ attachment_urls: urls }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });

    const body = (await response.json().catch(() => ({}))) as RefreshUrlsResponse;

    if (response.status === 429) {
      const waitMs = Math.ceil((body.retry_after ?? 1) * 1000);
      if (attempt > 0 || waitMs > MAX_RATE_LIMIT_WAIT_MS) break;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    if (!response.ok) {
      throw new Error(`Discord refresh-urls returned ${response.status} ${response.statusText}`);
    }

    return (body.refreshed_urls ?? []).map((item) => item.refreshed).filter(Boolean);
  }

  throw new Error('Discord refresh-urls rate limited');
};

const refreshDiscordAttachmentUrls = async (urls: string[]): Promise<string[]> => {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    throw new Error('DISCORD_BOT_TOKEN is not configured');
  }

  const refreshed: string[] = [];
  for (let i = 0; i < urls.length; i += REFRESH_BATCH_SIZE) {
    refreshed.push(...(await requestRefreshedUrls(token, urls.slice(i, i + REFRESH_BATCH_SIZE))));
  }
  return refreshed;
};

const loadDiscordAttachment = async (
  db: Kysely<DB>,
  redis: Redis,
  channelId: string,
  attachmentId: string
): Promise<CachedDiscordAttachment | null> => {
  const stored = await findStoredAttachmentUrls(db, channelId, attachmentId);
  if (!stored) {
    await redis.set(missingKey(channelId, attachmentId), '1', 'EX', MISSING_TTL_SECONDS);
    return null;
  }

  const stale = stored.filter((url) => !isFreshUrl(url));
  const urls = stored.filter(isFreshUrl);
  if (stale.length > 0) {
    urls.push(...(await refreshDiscordAttachmentUrls(stale)));
  }

  await cacheAttachmentUrls(redis, urls);

  const url = urls.find((item) => matchesAttachment(item, channelId, attachmentId) && isFreshUrl(item));
  return url ? { url, expiresAt: getDiscordCdnExpiry(url)! } : null;
};

const inflight = new Map<string, Promise<CachedDiscordAttachment | null>>();

export const resolveDiscordAttachment = async (
  db: Kysely<DB>,
  redis: Redis,
  channelId: string,
  attachmentId: string
): Promise<CachedDiscordAttachment | null> => {
  const [cachedRaw, missing] = await Promise.all([
    redis.get(cacheKey(channelId, attachmentId)),
    redis.exists(missingKey(channelId, attachmentId)),
  ]);

  const cached = parseCachedAttachment(cachedRaw);
  if (cached) return cached;
  if (missing) return null;

  const key = `${channelId}:${attachmentId}`;
  let pending = inflight.get(key);
  if (!pending) {
    pending = loadDiscordAttachment(db, redis, channelId, attachmentId).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return pending;
};
