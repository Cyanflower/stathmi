import type { FastifyInstance } from 'fastify';
import { appContext } from '../container.js';
import { getRedis } from '../lib/redis.js';
import { resolveDiscordAttachment } from '../services/discordAttachmentCache.js';

type DiscordAttachmentParams = {
  channelId: string;
  attachmentId: string;
  filename: string;
};

const MIN_REDIRECT_TTL_SECONDS = 60;
const MAX_REDIRECT_TTL_SECONDS = 60 * 60;
const EXPIRY_SAFETY_WINDOW_MS = 5 * 60 * 1000;
const NOT_FOUND_TTL_SECONDS = 10 * 60;
const SNOWFLAKE_PATTERN = /^\d{1,20}$/;

const getRedirectTtlSeconds = (expiresAt: number): number => {
  const safeTtl = Math.floor((expiresAt - Date.now() - EXPIRY_SAFETY_WINDOW_MS) / 1000);
  return Math.max(MIN_REDIRECT_TTL_SECONDS, Math.min(MAX_REDIRECT_TTL_SECONDS, safeTtl));
};

export const assetsRoutes = async (app: FastifyInstance) => {
  app.get<{ Params: DiscordAttachmentParams }>(
    '/discord-attachments/:channelId/:attachmentId/:filename',
    async (request, reply) => {
      const { channelId, attachmentId } = request.params;
      const redis = getRedis();

      if (!SNOWFLAKE_PATTERN.test(channelId) || !SNOWFLAKE_PATTERN.test(attachmentId)) {
        return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Discord attachment not found' });
      }

      if (!redis) {
        return reply
          .code(503)
          .header('Cache-Control', 'no-store')
          .send({ error: 'Discord attachment cache is unavailable' });
      }

      try {
        const attachment = await resolveDiscordAttachment(appContext.db, redis, channelId, attachmentId);

        if (!attachment) {
          return reply
            .code(404)
            .header('Cache-Control', `private, max-age=${NOT_FOUND_TTL_SECONDS}`)
            .send({ error: 'Discord attachment not found' });
        }

        return reply
          .code(302)
          .header('Cache-Control', `private, max-age=${getRedirectTtlSeconds(attachment.expiresAt)}`)
          .header('Location', attachment.url)
          .send();
      } catch (error) {
        request.log.error({ err: error, channelId, attachmentId }, 'Failed to resolve Discord attachment');
        return reply
          .code(503)
          .header('Cache-Control', 'no-store')
          .header('Retry-After', '2')
          .send({ error: 'Failed to resolve Discord attachment' });
      }
    }
  );
};
