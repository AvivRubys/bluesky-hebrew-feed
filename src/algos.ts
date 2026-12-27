import { AppBskyFeedGetFeedSkeleton } from '@atproto/api';
import { InvalidRequestError } from '@atproto/xrpc-server';
import { Selectable, SelectQueryBuilder, sql } from 'kysely';
import { addYears } from 'date-fns';
import { PostSchema } from './db/schema';
import { LANGS_HEBREW, LANGS_YIDDISH } from './util/hebrew';
import { AppContext } from './context';

type Post = Selectable<PostSchema>;
type AlgoOutput = AppBskyFeedGetFeedSkeleton.OutputSchema;
export type QueryParams = AppBskyFeedGetFeedSkeleton.QueryParams & {
  limit: number;
};

function addCursor<T>(
  builder: SelectQueryBuilder<any, any, T>,
  params: QueryParams,
) {
  const {cursor} = params;
  if (!cursor) {
    return builder;
  }

  const cursorNum = parseInt(cursor);
  if (Number.isNaN(cursorNum)) {
    throw new InvalidRequestError('malformed cursor');
  }

  const timeStr = new Date(cursorNum).toISOString();
  return builder.where('timestamp', '<', timeStr);
}

function renderFeed(posts: Pick<Post, 'timestamp' | 'uri'>[]) {
  const feed = posts.map((row) => ({
    post: row.uri,
  }));

  let cursor: string | undefined;
  const last = posts.at(-1);
  if (last) {
    cursor = new Date(last.timestamp).getTime().toString();
  }

  return {
    cursor,
    feed,
  };
}

function createLanguageFeed(
  languages: string[],
  includeReplies: boolean,
): AlgoHandler {
  return async (ctx: AppContext, params: QueryParams, actor?: string) => {
    let builder = ctx.db
      .selectFrom('post')
      .select(['timestamp', 'uri'])
      .where('language', 'in', languages)
      .where('author', 'not in', (qb) =>
        qb.selectFrom('filtered_users').select('did'),
      )
      .orderBy('timestamp', 'desc')
      .limit(params.limit);

    if (includeReplies) {
      if (actor) {
        const blocklist = await ctx.block.getBlocksFor(actor);

        if (blocklist && blocklist.length > 0) {
          builder = builder.where((eb) =>
            eb.or([
              eb('replyTo', 'is', null),
              // The third part of at://<author>/app.bsky.feed.post/<id>
              eb(sql`split_part("replyTo", '/', 3)`, 'not in', blocklist),
            ]),
          );
        }
      }
    } else {
      builder = builder.where('post.replyTo', 'is', null);
    }

    builder = addCursor(builder, params);

    return renderFeed(await builder.execute());
  };
}

async function firstHebrewPostsFeed(
  ctx: AppContext,
  params: QueryParams,
): Promise<AlgoOutput> {
  let builder = ctx.db
    .selectFrom('post')
    .select(['uri', 'timestamp'])
    .where('language', 'in', LANGS_HEBREW)
    .where('replyTo', 'is', null)
    .where('author', 'not in', (qb) =>
      qb.selectFrom('filtered_users').select('did'),
    )
    // Only an account's first post: there is no earlier one by the same author
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('post as earlier')
            .select('earlier.uri')
            .whereRef('earlier.author', '=', 'post.author')
            .whereRef('earlier.timestamp', '<', 'post.timestamp')
            .where('earlier.language', 'in', LANGS_HEBREW)
            .where('earlier.replyTo', 'is', null),
        ),
      ),
    )
    .orderBy('timestamp', 'desc')
    .limit(params.limit);

  builder = addCursor(builder, params);

  return renderFeed(await builder.execute());
}

function oneYearAgo(feedGenerator: AlgoHandler) {
  return async (ctx: AppContext, params: QueryParams, actor?: string) => {
    if (params.cursor) {
      return await feedGenerator(ctx, params, actor);
    }

    const oneYearAgo = addYears(new Date(), -1);
    return await feedGenerator(
      ctx,
      { ...params, cursor: oneYearAgo.getTime().toString() },
      actor,
    );
  };
}

type AlgoHandler = (
  ctx: AppContext,
  params: QueryParams,
  actor?: string,
) => Promise<AlgoOutput>;

const algos: Record<string, AlgoHandler> = {
  'yiddish-all': createLanguageFeed(LANGS_YIDDISH, true),
  'hebrew-feed-all': createLanguageFeed(LANGS_HEBREW, true),
  'hebrew-milifney': oneYearAgo(createLanguageFeed(LANGS_HEBREW, true)),
  'hebrew-feed': createLanguageFeed(LANGS_HEBREW, false),
  'hebrew-noobs': firstHebrewPostsFeed,
};

export default algos;
