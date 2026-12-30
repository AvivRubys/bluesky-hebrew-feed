import { on } from 'events';
import { AppBskyFeedPost, jsonToLex, RichText } from '@atproto/api';
import { differenceInMilliseconds, isValid, min } from 'date-fns';
import { AsyncIterable } from 'ix';
import { interval } from 'ix/asynciterable';
import { bufferCountOrTime } from 'ix/asynciterable/operators';
import { Counter, Gauge, Histogram } from 'prom-client';
import { WebSocket } from 'ws';
import { Database } from './db';
import logger from './logger';
import { extractTextLanguage, hasHebrewLetters } from './util/hebrew';

const POST_COLLECTION = 'app.bsky.feed.post';
const MAX_BUFFERED_EVENTS = 1000;

const commits_handled = new Counter({
  name: 'indexer_commits_handled',
  help: 'Number of commits received and handled',
});

const commit_lag = new Gauge({
  name: 'indexer_commit_lag',
  help: 'Indexer firehose handling lag',
});

const handle_commits_histogram = new Histogram({
  name: 'handle_commit',
  help: 'Handle commit phase',
  buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2000, 5000],
});

const indexerPostsCreated = new Counter({
  name: 'indexer_posts_created',
  help: 'Posts indexed',
});

// https://bsky.network/docs/jetstream
type PostEvent = {
  did: string;
  rkey: string;
  time: string;
  operation: 'create' | 'update' | 'delete';
  record?: unknown;
};

export class FirehoseSubscription {
  public lastEventDate?: Date;

  constructor(
    private db: Database,
    private service: string,
    private signal: AbortSignal,
  ) {}

  async run(subscriptionReconnectDelay: number) {
    for await (const _ of interval(subscriptionReconnectDelay)) {
      if (this.signal.aborted) break;

      try {
        await this.processSubscription();
      } catch (err) {
        if (this.signal.aborted) break;
        logger.error(err, 'repo subscription errored');
      }
    }
  }

  private async processSubscription() {
    const cursor = await this.getCursor();
    logger.info('Starting subscription from cursor=%s', cursor);

    for await (const events of AsyncIterable.from(this.readEvents(cursor)).pipe(
      bufferCountOrTime(100, 1000),
    )) {
      if (events.length === 0) {
        continue;
      }

      const endTimer = handle_commits_histogram.startTimer();
      try {
        await this.savePosts(events);
      } catch (err) {
        logger.error(err, 'repo subscription could not handle message');
      }
      endTimer();

      this.lastEventDate = new Date(events.at(-1)!.time);
      commits_handled.inc(events.length);
      commit_lag.set(differenceInMilliseconds(new Date(), this.lastEventDate));
      await this.updateCursor(this.lastEventDate);
    }
  }

  private async *readEvents(cursor?: string): AsyncGenerator<PostEvent> {
    const url = new URL(
      '/xrpc/network.bsky.jetstream.subscribeEvents',
      this.service,
    );
    url.searchParams.set('collections', POST_COLLECTION);
    url.searchParams.set('kinds', 'commit');
    if (cursor) {
      url.searchParams.set('cursor', cursor);
    }

    const socket = new WebSocket(url, 'xrpc.v1.json');
    // Closing a socket that is still connecting emits an error, after the loop below ended
    socket.on('error', () => {});
    try {
      for await (const [message] of on(socket, 'message', {
        close: ['close'],
        signal: this.signal,
        highWaterMark: MAX_BUFFERED_EVENTS,
      })) {
        const { payload, ...rest } = JSON.parse(message);
        if (payload?.operation) {
          yield payload;
        } else {
          logger.warn({ ...payload, ...rest }, 'Jetstream sent a notice');
        }
      }
    } finally {
      socket.terminate();
    }
  }

  private async savePosts(events: PostEvent[]) {
    const postsToCreate = await AsyncIterable.from(events)
      .filter(({ operation }) => operation === 'create')
      .flatMap(async ({ did, rkey, record }) => {
        const post = AppBskyFeedPost.validateRecord(jsonToLex(record));
        if (!post.success || !hasHebrewLetters(post.value.text)) {
          return [];
        }

        const uri = `at://${did}/${POST_COLLECTION}/${rkey}`;
        const { text, reply } = post.value;
        const language = await extractTextLanguage(removeFacets(post.value));
        const createdAt = new Date(post.value.createdAt);
        const timestamp = min([
          new Date(),
          isValid(createdAt) ? createdAt : new Date(),
        ]).toISOString();
        logger.info({ uri, text, timestamp }, 'Indexing new post');

        return [
          { uri, author: did, replyTo: reply?.parent.uri, timestamp, language },
        ];
      })
      .toArray();

    if (postsToCreate.length > 0) {
      indexerPostsCreated.inc(postsToCreate.length);

      await this.db
        .insertInto('post')
        .values(postsToCreate)
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  }

  // Saves a time and not an event number. After a long outage, Jetstream continues from its
  // oldest event when given a time, but refuses an event number
  private async updateCursor(lastEventDate: Date) {
    const cursor = String(lastEventDate.getTime() * 1000);
    const result = await this.db
      .updateTable('sub_state')
      .set({ cursor })
      .where('service', '=', this.service)
      .executeTakeFirst();

    if (result.numUpdatedRows === 0n) {
      logger.info('Updating sub_state changed no rows, upserting instead');

      await this.db
        .insertInto('sub_state')
        .values({ service: this.service, cursor })
        .onConflict((oc) =>
          oc
            .column('service')
            .doUpdateSet({ cursor: (eb) => eb.ref('excluded.cursor') }),
        )
        .execute();
    }
  }

  private async getCursor() {
    const state = await this.db
      .selectFrom('sub_state')
      .select('cursor')
      .where('service', '=', this.service)
      .executeTakeFirst();
    return state?.cursor;
  }
}

function removeFacets(record: AppBskyFeedPost.Record) {
  const richText = new RichText({
    text: record.text,
    facets: record.facets,
    entities: record.entities,
  });

  for (const facet of richText.facets ?? []) {
    richText.delete(facet.index.byteStart, facet.index.byteEnd);
  }

  return richText.text.trim();
}
