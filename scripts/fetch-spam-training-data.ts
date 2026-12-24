import 'dotenv/config';
import { AtpAgent, XRPCError } from '@atproto/api';
import { parseEnvironment } from '../src/config';
import { createDb } from '../src/db';
import { Record as PostRecord } from '../src/lexicon/types/app/bsky/feed/post';
import { extractAccountFacts } from '../src/spam/model';
import { POSTS_PER_ACCOUNT } from '../src/spam/posts';
import { removeFacets } from '../src/subscription';
import {
  extractTextLanguage,
  hasHebrewLetters,
  LANGS_HEBREW,
} from '../src/util/hebrew';
import {
  hasAllFacts,
  readTrainingData,
  TrainingAccount,
  writeTrainingData,
} from './training-accounts';

// The most profiles Bluesky returns in one request
const BATCH_SIZE = 25;

const bsky = new AtpAgent({ service: 'https://public.api.bsky.app' });

async function run() {
  const accountsByDid = new Map(
    readTrainingData().map((account) => [account.did, account]),
  );
  for (const { did, decision, facts } of await readDecidedReviews()) {
    const existing = accountsByDid.get(did);
    accountsByDid.set(did, {
      did,
      label: decision === 'spam' ? 'spam' : 'normal',
      isRandomNewAccount: existing?.isRandomNewAccount ?? false,
      facts: { ...existing?.facts, ...facts },
    });
  }

  const incomplete = [...accountsByDid.values()].filter(
    (account) => !hasAllFacts(account),
  );
  console.log(
    `${accountsByDid.size} accounts, fetching facts for ${incomplete.length}`,
  );

  try {
    for (let i = 0; i < incomplete.length; i += BATCH_SIZE) {
      const batch = await fetchFacts(incomplete.slice(i, i + BATCH_SIZE));
      batch.forEach((account) => accountsByDid.set(account.did, account));
      console.log(`Fetched ${i + batch.length} of ${incomplete.length}`);
    }
  } finally {
    // Saved even after a failure, so that the next run continues from here
    writeTrainingData([...accountsByDid.values()]);
  }

  const missing = [...accountsByDid.values()].filter((a) => !hasAllFacts(a));
  console.log(
    `Done. ${missing.length} accounts are gone or have no Hebrew posts, training skips them`,
  );
}

async function readDecidedReviews() {
  const db = createDb(parseEnvironment());
  const reviews = await db
    .selectFrom('spam_reviews')
    .select(['did', 'decision', 'facts'])
    .where('decision', 'is not', null)
    .execute();
  await db.destroy();
  return reviews;
}

async function fetchFacts(
  accounts: TrainingAccount[],
): Promise<TrainingAccount[]> {
  const { data } = await bsky.getProfiles({
    actors: accounts.map((account) => account.did),
  });

  return Promise.all(
    accounts.map(async (account) => {
      const profile = data.profiles.find(({ did }) => did === account.did);
      const posts = profile ? await fetchHebrewPosts(account.did) : [];
      if (!profile || posts.length === 0) {
        return account;
      }

      return { ...account, facts: extractAccountFacts(profile, posts) };
    }),
  );
}

// Picks the same posts the server would have scored: the earliest Hebrew ones
async function fetchHebrewPosts(did: string) {
  const posts = [];
  for (const { post, reason } of await fetchAuthorFeed(did)) {
    const record = post.record as PostRecord;
    if (reason || post.author.did !== did || !hasHebrewLetters(record.text)) {
      continue;
    }

    if (
      LANGS_HEBREW.includes(await extractTextLanguage(removeFacets(record)))
    ) {
      posts.push({ post, createdAt: record.createdAt });
    }
  }

  return posts
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, POSTS_PER_ACCOUNT)
    .map(({ post }) => post);
}

async function fetchAuthorFeed(did: string) {
  try {
    const { data } = await bsky.getAuthorFeed({
      actor: did,
      filter: 'posts_with_replies',
      limit: 100,
    });
    return data.feed;
  } catch (err: unknown) {
    // Accounts that were suspended or deactivated
    if (err instanceof XRPCError && err.status === 400) {
      return [];
    }

    throw err;
  }
}

run();
