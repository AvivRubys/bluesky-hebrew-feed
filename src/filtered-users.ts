import AtpAgent from '@atproto/api';
import logger from './logger';
import { Database } from './db';
import { interval } from 'ix/asynciterable';
import { startWith } from 'ix/asynciterable/operators';
import { minutesToMilliseconds } from 'date-fns';

const FILTERED_USERS_BY_REQUEST_POST =
  'at://did:plc:ioo5uzicjxs5i6nfpjcxbugg/app.bsky.feed.post/3lbf7z7lb6c2x';

const FILTERED_USERS_LISTS = [
  'at://did:plc:63fijvrra4pxxj34obunxp6f/app.bsky.graph.list/3lgeadj4f4l26',
];

const UPDATE_INTERVAL_MINUTES = minutesToMilliseconds(10);

export async function filteredUsersUpdater(bsky: AtpAgent, db: Database) {
  logger.info('Starting filtered users updater');

  for await (const _ of interval(UPDATE_INTERVAL_MINUTES).pipe(startWith(0))) {
    try {
      await updateFilteredUsers(bsky, db);
    } catch (err: unknown) {
      logger.error({ err }, 'Failed updating filtered users list');
    }
  }
}

async function updateFilteredUsers(bsky: AtpAgent, db: Database) {
  logger.info('Updating filtered users');

  // First, so that review decisions apply even when Bluesky can't be reached
  await filterUsersReviewedAsSpam(db);

  const users: string[] = [];

  const selfFilteredUsers = await fetchSelfFilteredUsers(bsky);
  logger.info({ users: selfFilteredUsers }, 'Fetched self filtered users');
  users.push(...selfFilteredUsers);

  for (const filterList of FILTERED_USERS_LISTS) {
    try {
      const filteredUsers = await fetchFilteredUsersList(bsky, filterList);
      logger.info({ users: filteredUsers, filterList }, 'Fetched filtered users from list');
      users.push(...filteredUsers);
    } catch (err: unknown) {
      logger.error({ err, filterList }, 'Failed fetching filtered users from list');
    }
  }

  const reviewedAsSpam = await findUsersReviewedAsSpam(db);
  logger.info({ users: reviewedAsSpam }, 'Found users reviewed as spam');
  users.push(...reviewedAsSpam);

  const uniqueUsers = [...new Set(users)];

  if (uniqueUsers.length > 0) {
    await db.transaction().execute(async (tx) => {
      await tx.deleteFrom('filtered_users').execute();

      await tx
        .insertInto('filtered_users')
        .values(uniqueUsers.map((did) => ({ did })))
        .onConflict((oc) => oc.doNothing())
        .execute();
    });
  }

  logger.info('Finished updating filtered users');
}

async function fetchSelfFilteredUsers(bsky: AtpAgent): Promise<string[]> {
  let cursor: string | undefined = undefined;

  const users: string[] = [];
  do {
    const response = await bsky.getLikes({
      uri: FILTERED_USERS_BY_REQUEST_POST,
      cursor,
    });
    users.push(...response.data.likes.map((like) => like.actor.did));
    cursor = response.data.cursor;
  } while (cursor !== undefined);

  return users;
}

async function filterUsersReviewedAsSpam(db: Database) {
  await db
    .insertInto('filtered_users')
    .columns(['did'])
    .expression((eb) =>
      eb.selectFrom('spam_reviews').select('did').where('decision', '=', 'spam'),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
}

async function findUsersReviewedAsSpam(db: Database): Promise<string[]> {
  const reviews = await db
    .selectFrom('spam_reviews')
    .select('did')
    .where('decision', '=', 'spam')
    .execute();
  return reviews.map((review) => review.did);
}

async function fetchFilteredUsersList(
  bsky: AtpAgent,
  list: string,
): Promise<string[]> {
  let cursor: string | undefined = undefined;

  const users: string[] = [];
  do {
    const response = await bsky.app.bsky.graph.getList({
      list,
      cursor,
    });
    users.push(...response.data.items.map((item) => item.subject.did));
    cursor = response.data.cursor;
  } while (cursor !== undefined);

  return users;
}
