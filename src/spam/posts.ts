import { AppContext } from '../context';
import { LANGS_HEBREW } from '../util/hebrew';

const POSTS_PER_ACCOUNT = 10;

export async function fetchFirstHebrewPosts(
  ctx: Pick<AppContext, 'db' | 'bsky'>,
  author: string,
) {
  const rows = await ctx.db
    .selectFrom('post')
    .select('uri')
    .where('author', '=', author)
    .where('language', 'in', LANGS_HEBREW)
    .orderBy('timestamp', 'asc')
    .limit(POSTS_PER_ACCOUNT)
    .execute();
  if (rows.length === 0) {
    return [];
  }

  const { data } = await ctx.bsky.getPosts({
    uris: rows.map((row) => row.uri),
  });
  return data.posts;
}
