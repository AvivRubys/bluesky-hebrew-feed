import 'dotenv/config';
import { AtpAgent } from '@atproto/api';
import { parseEnvironment } from '../src/config';
import { createDb, Database } from '../src/db';
import { extractAccountFacts, hasAllFacts } from '../src/spam/model';
import { fetchFirstHebrewPosts } from '../src/spam/posts';

// The most profiles Bluesky returns in one request
const BATCH_SIZE = 25;

const bsky = new AtpAgent({ service: 'https://public.api.bsky.app' });

async function run() {
  const db = createDb(parseEnvironment());
  const incomplete = await findReviewsMissingFacts(db);
  console.log(`Fetching facts for ${incomplete.length} accounts`);

  for (let i = 0; i < incomplete.length; i += BATCH_SIZE) {
    const batch = incomplete.slice(i, i + BATCH_SIZE);
    await updateFacts(db, batch);
    console.log(`Fetched ${i + batch.length} of ${incomplete.length}`);
  }

  const missing = await findReviewsMissingFacts(db);
  console.log(
    `Done. ${missing.length} accounts are gone or have no Hebrew posts in the database, training skips them`,
  );
  await db.destroy();
}

async function findReviewsMissingFacts(db: Database) {
  const reviews = await db
    .selectFrom('spam_reviews')
    .select(['did', 'facts'])
    .where('decision', 'is not', null)
    .orderBy('did')
    .execute();
  return reviews
    .filter(({ facts }) => !hasAllFacts(facts))
    .map(({ did }) => did);
}

async function updateFacts(db: Database, dids: string[]) {
  const { data } = await bsky.getProfiles({ actors: dids });

  await Promise.all(
    data.profiles.map(async (profile) => {
      const posts = await fetchFirstHebrewPosts({ db, bsky }, profile.did);
      if (posts.length === 0) {
        return;
      }

      await db
        .updateTable('spam_reviews')
        .set({ facts: JSON.stringify(extractAccountFacts(profile, posts)) })
        .where('did', '=', profile.did)
        .execute();
    }),
  );
}

run();
