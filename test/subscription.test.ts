import assert from 'node:assert/strict';
import test from 'node:test';
import { AppBskyRichtextFacet, RichText } from '@atproto/api';
import { BlockMap, blocksToCarFile } from '@atproto/repo';
import { Database } from '../src/db';
import { PostSchema } from '../src/db/schema';
import { Commit } from '../src/lexicon/types/com/atproto/sync/subscribeRepos';
import { FirehoseSubscription } from '../src/subscription';

type CreateCommitInput = {
  rkey: string;
  author?: string;
  text: string;
  facets?: AppBskyRichtextFacet.Main[];
  tags?: string[];
  detectFacets?: boolean;
};

async function createPostCommit(input: CreateCommitInput): Promise<Commit> {
  const author = input.author ?? 'did:plc:testauthor';
  let facets = input.facets;

  if (input.detectFacets) {
    const richText = new RichText({ text: input.text });
    richText.detectFacetsWithoutResolution();
    facets = richText.facets;
  }

  const record: Record<string, unknown> = {
    $type: 'app.bsky.feed.post',
    text: input.text,
    createdAt: '2026-01-01T12:00:00.000Z',
  };

  if (facets !== undefined) {
    record.facets = facets;
  }
  if (input.tags !== undefined) {
    record.tags = input.tags;
  }

  const blocks = new BlockMap();
  const cid = await blocks.add(record);
  const car = await blocksToCarFile(cid, blocks);

  return {
    seq: 1,
    rebase: false,
    tooBig: false,
    repo: author,
    commit: cid,
    prev: null,
    rev: 'rev1',
    since: null,
    blocks: car,
    ops: [
      {
        action: 'create',
        path: `app.bsky.feed.post/${input.rkey}`,
        cid,
      },
    ],
    blobs: [],
    time: '2026-01-01T12:00:00.000Z',
  };
}

function createFakeDb() {
  const insertedPosts: PostSchema[] = [];

  const db = {
    insertInto(table: string) {
      assert.equal(table, 'post');
      return {
        values(rows: PostSchema[]) {
          return {
            onConflict(cb: (oc: { doNothing: () => unknown }) => unknown) {
              cb({ doNothing: () => ({}) });
              return {
                async execute() {
                  insertedPosts.push(...rows);
                },
              };
            },
          };
        },
      };
    },
  } as unknown as Database;

  return { db, insertedPosts };
}

test('FirehoseSubscription indexes normal Hebrew posts and skips posts with #לאלפידעברית', async () => {
  const { db, insertedPosts } = createFakeDb();
  const controller = new AbortController();
  const subscription = new FirehoseSubscription(
    db,
    'wss://example.invalid',
    controller.signal,
  );

  const commits = await Promise.all([
    createPostCommit({
      rkey: 'normal',
      text: 'שלום עולם, זה פוסט בעברית',
      detectFacets: true,
    }),
    createPostCommit({
      rkey: 'optout-facet',
      text: 'פוסט בעברית שלא צריך להיכנס לפיד #לאלפידעברית',
      detectFacets: true,
    }),
    createPostCommit({
      rkey: 'optout-plain-text',
      text: 'עוד פוסט בעברית ללא פאסטים #לאלפידעברית',
    }),
    createPostCommit({
      rkey: 'optout-tags-field',
      text: 'פוסט עם תגית בשדה tags',
      tags: ['לאלפידעברית'],
    }),
    createPostCommit({
      rkey: 'optout-explicit-facet',
      text: 'פוסט עם פאסט מפורש (סוגריים #לאלפידעברית)',
      facets: [
        {
          index: { byteStart: 42, byteEnd: 65 },
          features: [
            {
              $type: 'app.bsky.richtext.facet#tag',
              tag: 'לאלפידעברית',
            },
          ],
        },
      ],
    }),
    createPostCommit({
      rkey: 'different-hashtag',
      text: 'פוסט עם האשטאג אחר #לאלפידעבריתאחר',
      detectFacets: true,
    }),
    createPostCommit({
      rkey: 'url-fragment',
      text: 'קישור רגיל בעברית https://example.com/#לאלפידעברית',
      detectFacets: true,
    }),
    createPostCommit({
      rkey: 'embedded-hash',
      text: 'פוסט בעברית עם word#לאלפידעברית באמצע מילה',
    }),
    createPostCommit({
      rkey: 'plain-word-without-hash',
      text: 'דיון על המילה לאלפידעברית בלי האשטאג',
    }),
  ]);

  await subscription.handleCommits(commits);

  const indexedRkeys = insertedPosts.map((post) => post.uri.split('/').pop());
  assert.deepEqual(indexedRkeys, [
    'normal',
    'different-hashtag',
    'url-fragment',
    'embedded-hash',
    'plain-word-without-hash',
  ]);
  assert.equal(insertedPosts[0]?.language, 'he');
});

test('FirehoseSubscription skips db insert when all Hebrew posts in batch opt out', async () => {
  let insertCalled = false;
  const db = {
    insertInto() {
      insertCalled = true;
      throw new Error('insertInto should not be called');
    },
  } as unknown as Database;

  const controller = new AbortController();
  const subscription = new FirehoseSubscription(
    db,
    'wss://example.invalid',
    controller.signal,
  );

  const commits = await Promise.all([
    createPostCommit({
      rkey: 'only-optout',
      text: 'hello #לאלפידעברית',
      detectFacets: true,
    }),
  ]);

  await subscription.handleCommits(commits);
  assert.equal(insertCalled, false);
});
