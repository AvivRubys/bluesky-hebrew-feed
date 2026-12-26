import events from 'events';
import { AtpAgent } from '@atproto/api';
import { createDb, migrateToLatest } from './db';
import { BlockService } from './blocks';
import { FirehoseSubscription } from './subscription';
import { Config } from './config';
import { createApi } from './api';
import { filteredUsersUpdater } from './filtered-users';
import { runSpamDetector } from './spam/detector';
import { startHealthWatchdog } from './health-watchdog';
import logger from './logger';

export async function runFeedGenerator(cfg: Config): Promise<void> {
  const db = createDb(cfg);
  const abortController = new AbortController();
  const firehose = new FirehoseSubscription(
    db,
    cfg.FEEDGEN_SUBSCRIPTION_ENDPOINT,
    abortController.signal,
  );
  const bsky = new AtpAgent({ service: cfg.BLUESKY_API_ENDPOINT });
  // Never logs in, because a logged-in client skips bsky.social and only reaches
  // accounts on its own server: https://bsky.network/docs/entryway
  const block = new BlockService(
    new AtpAgent({ service: cfg.BLUESKY_API_ENDPOINT }),
    cfg,
  );

  const ctx = {
    db,
    cfg,
    block,
    firehose,
    bsky,
  };

  const app = createApi(ctx);

  await migrateToLatest(db);

  void firehose.run(cfg.SUBSCRIPTION_RECONNECT_DELAY);
  const server = app.listen(cfg.PORT, cfg.HOST);

  await events.once(server, 'listening');
  startHealthWatchdog(db, firehose);

  const shutdown = async () => {
    logger.info('Shutting down...');
    server.close();
    abortController.abort();
    try {
      await db.destroy();
    } catch (err) {
      logger.error(err, 'Error closing database');
    }
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  if (ctx.cfg.FILTERED_USERS_UPDATER || ctx.cfg.SPAM_DETECTOR_ENABLED) {
    await ctx.bsky.login({
      identifier: cfg.BLUESKY_CLIENT_LOGIN_IDENTIFIER,
      password: cfg.BLUESKY_CLIENT_LOGIN_PASSWORD,
    });

    if (ctx.cfg.FILTERED_USERS_UPDATER) {
      void filteredUsersUpdater(bsky, db);
    }

    if (ctx.cfg.SPAM_DETECTOR_ENABLED) {
      void runSpamDetector(ctx);
    }
  }
}
