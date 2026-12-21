import 'dotenv/config';
import { closeRedis, initializeRedis } from '../lib/redis.js';
import { createDatabase } from '../services/db.js';
import { startPostSync } from '../sync/start-post-sync.js';

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const db = createDatabase(databaseUrl);
  await initializeRedis(console as never);
  const worker = await startPostSync(db, console);

  process.on('SIGINT', async () => {
    await worker.stop();
    await closeRedis();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    await worker.stop();
    await closeRedis();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error('[start-syncer] failed to start', error);
  process.exit(1);
});
