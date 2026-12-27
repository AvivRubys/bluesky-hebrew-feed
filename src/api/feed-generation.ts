import { Counter, Histogram } from 'prom-client';
import { InvalidRequestError, Server } from '@atproto/xrpc-server';
import { AtUri } from '@atproto/syntax';
import algos, { QueryParams } from '../algos';
import logger from '../logger';
import { getRequestingActor } from '../util/auth';
import { AppContext } from '../context';

const feedGenerationHistogram = new Histogram({
  name: 'feed_generation_duration',
  help: 'Feed generation duration',
  labelNames: ['status', 'feed'],
});

const feedGenerations = new Counter({
  name: 'feed_generation',
  help: 'Feed generations',
  labelNames: ['actor', 'feed'],
});

function decipherAlgorithm(publisherDid: string, params: QueryParams) {
  const feedUri = new AtUri(params.feed);
  const feedGenerator = algos[feedUri.rkey];

  if (
    feedUri.hostname !== publisherDid ||
    feedUri.collection !== 'app.bsky.feed.generator' ||
    !feedGenerator
  ) {
    throw new InvalidRequestError(
      'Unsupported algorithm',
      'UnsupportedAlgorithm',
    );
  }

  return { feedGenerator, feedUri };
}

export default function (server: Server, ctx: AppContext) {
  server.method('app.bsky.feed.getFeedSkeleton', async (request) => {
    const params = request.params as QueryParams;
    const { feedGenerator, feedUri } = decipherAlgorithm(
      ctx.cfg.FEEDGEN_PUBLISHER_DID,
      params,
    );
    const actor = getRequestingActor(request.req);
    const endTimer = feedGenerationHistogram.startTimer({
      feed: feedUri.rkey,
    });
    try {
      const body = await feedGenerator(ctx, params, actor);
      endTimer({ status: 'success' });
      feedGenerations.inc({ actor, feed: feedUri.rkey });

      return {
        encoding: 'application/json',
        body: body,
      };
    } catch (err) {
      logger.error({ err, feedUri }, 'Error while generating feed');
      endTimer({ status: 'failure' });
      throw err;
    }
  });
}
