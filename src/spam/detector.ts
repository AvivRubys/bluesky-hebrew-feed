import { randomUUID } from 'crypto';
import { RichText } from '@atproto/api';
import { subDays } from 'date-fns';
import { interval } from 'ix/asynciterable';
import { Counter } from 'prom-client';
import { AppContext } from '../context';
import logger from '../logger';
import { LANGS_HEBREW } from '../util/hebrew';
import { extractAccountFacts, scoreAccount } from './model';
import { fetchFirstHebrewPosts } from './posts';

const CHECK_AT_POST_COUNTS = [1, 3, 10];
const LAST_CHECK_AT_POST_COUNT = Math.max(...CHECK_AT_POST_COUNTS);
const NEW_ACCOUNT_MAX_AGE_DAYS = 7;

const spam_detector_checks = new Counter({
  name: 'spam_detector_checks',
  help: 'Accounts checked by the spam detector',
  labelNames: ['result'],
});

export async function runSpamDetector(ctx: AppContext) {
  for await (const _ of interval(ctx.cfg.SPAM_DETECTOR_INTERVAL_MS)) {
    try {
      await checkNewAccounts(ctx);
    } catch (err: unknown) {
      logger.error({ err }, 'Spam detector iteration failed');
    }
  }
}

async function checkNewAccounts(ctx: AppContext) {
  for (const { author, postCount } of await findAccountsToCheck(ctx)) {
    try {
      await checkAccount(ctx, author, postCount);
    } catch (err: unknown) {
      logger.error({ err, author }, 'Failed checking account for spam');
    }
  }
}

async function findAccountsToCheck(ctx: AppContext) {
  const now = new Date();
  const accounts = await ctx.db
    .selectFrom((eb) =>
      eb
        .selectFrom('post')
        .distinct()
        .select('author')
        .where('language', 'in', LANGS_HEBREW)
        .where('timestamp', '>', subDays(now, 1).toISOString())
        .as('recent'),
    )
    .leftJoin('spam_reviews', 'spam_reviews.did', 'recent.author')
    .select((eb) => [
      'recent.author',
      'spam_reviews.checkedPostCount',
      eb
        .selectFrom('post')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .whereRef('post.author', '=', 'recent.author')
        .where('post.language', 'in', LANGS_HEBREW)
        .as('postCount'),
    ])
    .where('recent.author', 'not in', (eb) =>
      eb.selectFrom('filtered_users').select('did'),
    )
    .where('spam_reviews.notifiedAt', 'is', null)
    .where('spam_reviews.decision', 'is', null)
    .where((eb) =>
      eb.or([
        eb('spam_reviews.checkedPostCount', '<', LAST_CHECK_AT_POST_COUNT),
        eb.not(
          eb.exists(
            eb
              .selectFrom('post')
              .select('post.uri')
              .whereRef('post.author', '=', 'recent.author')
              .where('post.language', 'in', LANGS_HEBREW)
              .where(
                'post.timestamp',
                '<=',
                subDays(now, NEW_ACCOUNT_MAX_AGE_DAYS).toISOString(),
              ),
          ),
        ),
      ]),
    )
    .execute();

  return accounts
    .map(({ author, checkedPostCount, postCount }) => ({
      author,
      checkedPostCount: checkedPostCount ?? 0,
      postCount: Number(postCount),
    }))
    .filter(({ checkedPostCount, postCount }) =>
      CHECK_AT_POST_COUNTS.some(
        (count) => checkedPostCount < count && count <= postCount,
      ),
    );
}

async function checkAccount(ctx: AppContext, did: string, postCount: number) {
  const [profile, posts] = await Promise.all([
    ctx.bsky.getProfile({ actor: did }),
    fetchFirstHebrewPosts(ctx, did),
  ]);
  if (posts.length === 0) {
    return;
  }

  const facts = extractAccountFacts(profile.data, posts);
  const { score, isSuspicious, reasons } = scoreAccount(facts);
  const check = {
    checkedPostCount: postCount,
    score,
    facts: JSON.stringify(facts),
    notifiedAt: isSuspicious ? new Date() : null,
  };

  // In a transaction so that an account whose DM failed is checked again
  await ctx.db.transaction().execute(async (tx) => {
    const { token } = await tx
      .insertInto('spam_reviews')
      .values({ did, token: randomUUID(), ...check })
      .onConflict((oc) => oc.column('did').doUpdateSet(check))
      .returning('token')
      .executeTakeFirstOrThrow();

    if (isSuspicious) {
      await sendReviewRequest(ctx, profile.data.handle, score, reasons, token);
    }
  });

  spam_detector_checks.inc({ result: isSuspicious ? 'suspicious' : 'ok' });
  logger.info(
    { did, postCount, score, reasons, isSuspicious },
    'Checked account for spam',
  );
}

async function sendReviewRequest(
  ctx: AppContext,
  handle: string,
  score: number,
  reasons: string[],
  token: string,
) {
  const message = new RichText({
    text: `New account to review: @${handle} (score ${score.toFixed(1)})\n${reasons.join(' · ')}\nhttps://${ctx.cfg.FEEDGEN_HOSTNAME}/spam-review/${token}`,
  });
  await message.detectFacets(ctx.bsky);

  const chat = ctx.bsky.withProxy('bsky_chat', 'did:web:api.bsky.chat').chat;
  const { data } = await chat.bsky.convo.getConvoForMembers({
    members: [ctx.cfg.FEEDGEN_PUBLISHER_DID],
  });
  await chat.bsky.convo.sendMessage({
    convoId: data.convo.id,
    message: { text: message.text, facets: message.facets },
  });
}
