import { AsyncIterable } from 'ix';
import { AppBskyRichtextFacet, Facet, RichText } from '@atproto/api';
import { Counter } from 'prom-client';
import { Commit } from './lexicon/types/com/atproto/sync/subscribeRepos';
import { FirehoseSubscriptionBase } from './util/subscription';
import { extractTextLanguage, hasHebrewLetters } from './util/hebrew';
import { Record as PostRecord } from './lexicon/types/app/bsky/feed/post';
import { getOpsByType } from './util/commit-parser';
import { isValid, min } from 'date-fns';
import logger from './logger';

export const OPT_OUT_HASHTAG = 'לאלפידעברית';

const indexerPostsCreated = new Counter({
  name: 'indexer_posts_created',
  help: 'Posts indexed',
});

export class FirehoseSubscription extends FirehoseSubscriptionBase {
  async handleCommits(commits: Commit[]) {
    const ops = await Promise.all(commits.map(getOpsByType));
    const postsToCreate = await AsyncIterable.from(ops)
      .flatMap((op) => op.posts.creates)
      .filter(
        (op) =>
          hasHebrewLetters(op.record.text) && !hasOptOutHashtag(op.record),
      )
      .map(async (create) => {
        const language = await extractTextLanguage(removeFacets(create.record));
        const createdAt = new Date(create.record.createdAt);
        const timestamp = min([
          new Date(),
          isValid(createdAt) ? createdAt : new Date(),
        ]).toISOString();
        logger.info({uri: create.uri, text: create.record.text, timestamp}, "Indexing new post")

        return {
          uri: create.uri,
          author: create.author,
          replyTo: create.record.reply?.parent.uri,
          timestamp,
          language,
        };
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
}

function normalizeTag(tag: string) {
  return tag.startsWith('#') ? tag.slice(1) : tag;
}

function hasTagFacet(
  facets: PostRecord['facets'] | Facet[] | undefined,
  targetTag: string,
) {
  return (facets ?? []).some((facet) =>
    facet.features.some(
      (feature) =>
        AppBskyRichtextFacet.isTag(feature) &&
        typeof feature.tag === 'string' &&
        normalizeTag(feature.tag) === targetTag,
    ),
  );
}

/** Checks whether a post record carries the opt-out hashtag in facets, tags, or raw text. */
export function hasOptOutHashtag(record: PostRecord): boolean {
  if (hasTagFacet(record.facets, OPT_OUT_HASHTAG)) {
    return true;
  }

  if (
    Array.isArray(record.tags) &&
    record.tags.some(
      (tag) =>
        typeof tag === 'string' && normalizeTag(tag) === OPT_OUT_HASHTAG,
    )
  ) {
    return true;
  }

  if (!record.text.includes(OPT_OUT_HASHTAG)) {
    return false;
  }

  // Fallback for posts created without precomputed tag facets
  const richText = new RichText({ text: record.text });
  richText.detectFacetsWithoutResolution();
  return hasTagFacet(richText.facets, OPT_OUT_HASHTAG);
}

function removeFacets(record: PostRecord) {
  const richText = new RichText({
    text: record.text,
    facets: record.facets as Facet[],
    entities: record.entities,
  });

  for (const facet of richText.facets ?? []) {
    richText.delete(facet.index.byteStart, facet.index.byteEnd);
  }

  return richText.text.trim();
}
