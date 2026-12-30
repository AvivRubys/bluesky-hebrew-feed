import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { BOT, FakeBluesky, SERVICE_DID, toToken } from './fake-bluesky';

const POSTGRES_URL =
  process.env.TEST_POSTGRES_URL ??
  'postgres://postgres:postgres@localhost:5432/postgres';
const DATABASE = 'bluesky_hebrew_feed_test';
const DATABASE_URL = new URL(`/${DATABASE}`, POSTGRES_URL).href;
const SERVER_PORT = 4999;
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;
const PUBLISHER = 'did:plc:publisher';
const READER = 'did:plc:reader';
const TIMEOUT_MS = 10_000;

const SPAM_TEXT =
  '👇 מבצע ענק לסוף השנה! 👇 כל המוצרים באתר שלנו בהנחה של עד חמישים אחוז, משלוח חינם לכל הארץ ואפשרות לתשלומים ללא ריבית. ' +
  'מספר המוצרים מוגבל, אז כדאי להזדרז ולהזמין עכשיו באתר או בטלפון 📞 #מבצע #הנחות #קניות';

let bluesky: FakeBluesky;
let server: ChildProcess;

beforeEach(async () => {
  await queryPostgres(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await queryPostgres(`CREATE DATABASE ${DATABASE}`);
  bluesky = new FakeBluesky();
  await bluesky.start();
});

afterEach(async () => {
  await stopServer();
  bluesky.stop();
});

test('puts Hebrew and Yiddish posts in their feeds', async () => {
  await startServer();

  await publish('noa', 'Good morning everyone, what a lovely day');
  const yiddish = await publish(
    'mendl',
    'איך האָב דיר געזאָגט אַז מיר וועלן גיין אַהיים',
  );
  const hebrew = await publish('noa', 'בוקר טוב לכולם, איזה יום יפה היום', {
    minutesAgo: 1,
  });
  const secondLine = await publish(
    'noa',
    '1/5\nהיום אני רוצה לספר לכם על הטיול שלי לצפון',
  );

  await waitForFeed('hebrew-feed', [secondLine, hebrew]);
  await waitForFeed('yiddish-all', [yiddish]);
});

test('saves the other posts when one has an invalid date', async () => {
  await startServer();

  await publish('noa', 'הפוסט הזה הגיע עם תאריך משובש', {
    createdAt: '2024-12-31T23:59:60Z',
  });
  await publish('noa', 'והפוסט הזה הגיע עם תאריך רגיל');

  await waitFor(async () => (await getFeed('hebrew-feed')).length === 2);
});

test('pages through a feed without repeating or skipping posts', async () => {
  await startServer();
  const posts = [];
  for (let i = 0; i < 25; i++) {
    posts.unshift(
      await publish('noa', `זה הפוסט מספר ${i} שלי בפיד`, {
        minutesAgo: 25 - i,
      }),
    );
  }
  await waitFor(async () => (await getFeed('hebrew-feed')).length === 25);

  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await getFeedPage('hebrew-feed', { limit: '10', cursor });
    seen.push(...page.feed.map(({ post }) => post));
    cursor = page.cursor;
  } while (cursor && seen.length <= posts.length);

  assert.deepEqual(seen, posts);
});

test('shows only the first post of each account in hebrew-noobs', async () => {
  await startServer();

  const first = await publish('noa', 'שלום לכולם, זה הפוסט הראשון שלי', {
    minutesAgo: 3,
  });
  await publish('noa', 'וזה כבר הפוסט השני שלי כאן', { minutesAgo: 2 });
  const other = await publish('omer', 'גם אני חדש כאן, נעים להכיר', {
    minutesAgo: 1,
  });

  await waitForFeed('hebrew-noobs', [other, first]);
});

test('hides replies to accounts the reader blocks', async () => {
  bluesky.blocks[READER] = ['did:plc:blocked'];
  await startServer();

  const blocked = await publish('blocked', 'מה דעתכם על המצב היום?', {
    minutesAgo: 3,
  });
  const reply = await publish('noa', 'אני דווקא לא מסכימה איתך', {
    minutesAgo: 2,
    replyTo: blocked,
  });
  const post = await publish('noa', 'איזה מזג אוויר נהדר היום', {
    minutesAgo: 1,
  });

  await waitForFeed('hebrew-feed-all', [post, reply, blocked]);
  assert.deepEqual(await getFeed('hebrew-feed-all', READER), [post, blocked]);
});

test('hides filtered accounts, also when Bluesky stops returning them', async () => {
  bluesky.optedOut = ['did:plc:optedout'];
  bluesky.manualList = ['did:plc:advertiser'];
  await startServer();

  await publish('optedout', 'אני מעדיף לא להופיע בפיד הזה');
  await publish('advertiser', 'רק היום הנחה על כל הנעליים באתר');
  const post = await publish('noa', 'איזה מזג אוויר נהדר היום');
  await waitForFeed('hebrew-feed', [post]);

  bluesky.failingMethods.add('app.bsky.graph.getList');
  await stopServer();
  await startServer();
  assert.deepEqual(await getFeed('hebrew-feed'), [post]);
});

test('sends a suspected spam account for review and hides it once filtered', async () => {
  await startServer();
  const spam = await publish('shop', SPAM_TEXT, {
    linkCard: 'https://shop.test',
  });
  await waitForFeed('hebrew-feed', [spam]);

  await waitFor(() => bluesky.sentMessages.length > 0);
  assert.match(bluesky.sentMessages[0], /@shop\.test/);
  const [reviewPath] = bluesky.sentMessages[0].match(/\/spam-review\/.*/)!;
  const review = await fetch(SERVER_URL + reviewPath);
  assert.match(await review.text(), /מבצע ענק/);

  await fetch(SERVER_URL + reviewPath, {
    method: 'POST',
    body: new URLSearchParams({ decision: 'spam' }),
  });
  // Decisions are applied every 10 minutes and on startup
  await stopServer();
  await startServer();
  await waitForFeed('hebrew-feed', []);
  assert.equal(bluesky.sentMessages.length, 1);
});

test('sends the owner a message when a reader presses a feedback button', async () => {
  await startServer();
  const token = await bluesky.signReaderToken();

  const response = await sendInteractions(token, [
    {
      event: 'app.bsky.feed.defs#interactionSeen',
      item: 'at://did:plc:noa/app.bsky.feed.post/seen',
    },
    {
      event: 'app.bsky.feed.defs#requestLess',
      item: 'at://did:plc:shop/app.bsky.feed.post/ad',
    },
  ]);

  assert.equal(response.status, 200);
  assert.deepEqual(bluesky.sentMessages, [
    'Feedback from @localhost.test on hebrew-feed\n' +
      'Show less like this: https://bsky.app/profile/did:plc:shop/post/ad',
  ]);
});

test('sends no message when a reader only scrolls', async () => {
  await startServer();
  const token = await bluesky.signReaderToken();

  const response = await sendInteractions(token, [
    {
      event: 'app.bsky.feed.defs#interactionSeen',
      item: 'at://did:plc:noa/app.bsky.feed.post/seen',
    },
  ]);

  assert.equal(response.status, 200);
  assert.deepEqual(bluesky.sentMessages, []);
});

test('rejects feedback without a valid login token', async () => {
  await startServer();
  const unsignedToken = toToken({
    iss: bluesky.signedInReader,
    aud: SERVICE_DID,
    lxm: 'app.bsky.feed.sendInteractions',
    exp: 9999999999,
  });
  const tokens = [
    undefined,
    unsignedToken,
    await bluesky.signReaderToken({ aud: 'did:web:other.test' }),
    await bluesky.signReaderToken({ lxm: 'app.bsky.feed.getFeedSkeleton' }),
  ];

  for (const token of tokens) {
    const response = await sendInteractions(token, [
      {
        event: 'app.bsky.feed.defs#requestLess',
        item: 'at://did:plc:shop/app.bsky.feed.post/ad',
      },
    ]);
    assert.equal(response.status, 401);
  }
  assert.deepEqual(bluesky.sentMessages, []);
});

test('recovers when its database connections drop', async () => {
  await startServer();
  await publish('noa', 'פוסט שנשמר לפני שהחיבור נפל', { minutesAgo: 1 });
  await waitFor(async () => (await getFeed('hebrew-feed')).length === 1);

  for (let i = 0; i < 10; i++) {
    await Promise.all([
      getFeedPage('hebrew-feed').catch(() => {}),
      dropDatabaseConnections(),
    ]);
  }

  await publish('noa', 'ופוסט שנשמר אחרי שהוא חזר');
  await waitFor(async () => (await getFeed('hebrew-feed')).length === 2);
});

test('catches up after the stream drops', async () => {
  await startServer();
  const before = await publish('noa', 'פוסט שפורסם לפני שהחיבור נפל', {
    minutesAgo: 1,
  });
  await waitForFeed('hebrew-feed', [before]);

  bluesky.dropStream();
  const during = await publish('noa', 'פוסט שפורסם בזמן שלא היה חיבור');

  await waitForFeed('hebrew-feed', [during, before]);
});

test('survives malformed requests', async () => {
  await startServer();
  const [header, , signature] = toToken({}).split('.');
  const notJson = Buffer.from('not json').toString('base64url');

  await fetch(`${SERVER_URL}/%E0%A4%A`);
  await fetch(SERVER_URL, {
    headers: { authorization: `Bearer ${header}.${notJson}.${signature}` },
  });

  assert.deepEqual(await getFeed('hebrew-feed'), []);
});

test('stops cleanly and continues from where it stopped', async () => {
  await startServer();
  const before = await publish('noa', 'פוסט שפורסם לפני ההפעלה מחדש', {
    minutesAgo: 1,
  });
  await waitForFeed('hebrew-feed', [before]);

  assert.equal(await stopServer(), 0);
  const during = await publish('noa', 'פוסט שפורסם בזמן שהשרת היה כבוי');
  await startServer();

  await waitForFeed('hebrew-feed', [during, before]);
});

test('crashes when the login fails', async () => {
  bluesky.failingMethods.add('com.atproto.server.createSession');
  spawnServer();

  const [exitCode] = await once(server, 'exit');
  assert.equal(exitCode, 1);
});

function spawnServer() {
  server = spawn('node', ['dist/index.js'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(SERVER_PORT),
      POSTGRES_CONNECTION_STRING: DATABASE_URL,
      POSTGRES_CA_CERT_FILEPATH: '',
      BLUESKY_API_ENDPOINT: `http://127.0.0.1:${bluesky.port}`,
      BLUESKY_CLIENT_LOGIN_IDENTIFIER: BOT,
      BLUESKY_CLIENT_LOGIN_PASSWORD: 'password',
      JETSTREAM_ENDPOINT: `ws://127.0.0.1:${bluesky.port}`,
      SUBSCRIPTION_RECONNECT_DELAY: '100',
      FEEDGEN_HOSTNAME: 'feeds.test',
      FEEDGEN_PUBLISHER_DID: PUBLISHER,
      FILTERED_USERS_UPDATER: 'true',
      SPAM_DETECTOR_ENABLED: 'true',
      SPAM_DETECTOR_INTERVAL_MS: '200',
    },
  });
}

async function startServer() {
  spawnServer();
  await waitFor(() =>
    getFeed('hebrew-feed').then(
      () => true,
      () => false,
    ),
  );
}

async function stopServer() {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM');
    await once(server, 'exit');
  }
  return server.exitCode;
}

function publish(
  name: string,
  text: string,
  {
    minutesAgo = 0,
    ...post
  }: {
    minutesAgo?: number;
    createdAt?: string;
    replyTo?: string;
    linkCard?: string;
  } = {},
) {
  const createdAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return bluesky.publish({
    author: `did:plc:${name}`,
    text,
    createdAt,
    ...post,
  });
}

type FeedPage = { cursor?: string; feed: { post: string }[] };

async function getFeedPage(
  name: string,
  {
    reader,
    ...params
  }: { reader?: string; limit?: string; cursor?: string } = {},
): Promise<FeedPage> {
  const query = new URLSearchParams({
    feed: `at://${PUBLISHER}/app.bsky.feed.generator/${name}`,
  });
  Object.entries(params).forEach(
    ([key, value]) => value && query.set(key, value),
  );

  const response = await fetch(
    `${SERVER_URL}/xrpc/app.bsky.feed.getFeedSkeleton?${query}`,
    {
      headers: reader
        ? { authorization: `Bearer ${toToken({ iss: reader })}` }
        : {},
    },
  );
  assert.equal(response.status, 200);
  return (await response.json()) as FeedPage;
}

function sendInteractions(
  token: string | undefined,
  interactions: { event: string; item: string }[],
) {
  return fetch(`${SERVER_URL}/xrpc/app.bsky.feed.sendInteractions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({
      feed: `at://${PUBLISHER}/app.bsky.feed.generator/hebrew-feed`,
      interactions,
    }),
  });
}

async function getFeed(name: string, reader?: string) {
  const { feed } = await getFeedPage(name, { reader });
  return feed.map(({ post }) => post);
}

async function waitForFeed(name: string, expected: string[]) {
  const matches = async () => String(await getFeed(name)) === String(expected);
  await waitFor(matches).catch(() => {});
  assert.deepEqual(await getFeed(name), expected);
}

async function waitFor(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, 'Timed out');
    await sleep(50);
  }
}

function dropDatabaseConnections() {
  return queryPostgres(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DATABASE}'`,
  );
}

async function queryPostgres(query: string) {
  const client = new Client({ connectionString: POSTGRES_URL });
  await client.connect();
  await client.query(query);
  await client.end();
}
