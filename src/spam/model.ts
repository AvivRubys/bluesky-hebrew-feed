import {
  AppBskyActorDefs,
  AppBskyFeedDefs,
  AppBskyFeedPost,
} from '@atproto/api';
import { SPAM_WEIGHTS } from './weights';

export type AccountFacts = {
  hashtagsPerPost: number;
  averagePostLength: number;
  sameSiteLinkShare: number;
  attachmentShare: number;
  adSymbolsPerPost: number;
  followsCount: number;
};

type FactName = keyof AccountFacts;

export type SpamWeights = {
  startingScore: number;
  suspiciousAbove: number;
  facts: Record<FactName, { weight: number; average: number; spread: number }>;
};

export const FACT_NAMES: FactName[] = [
  'hashtagsPerPost',
  'averagePostLength',
  'sameSiteLinkShare',
  'attachmentShare',
  'adSymbolsPerPost',
  'followsCount',
];

const MAX_REASONS = 3;

// False for accounts checked before a new fact was added
export function hasAllFacts(
  facts: Partial<AccountFacts>,
): facts is AccountFacts {
  return FACT_NAMES.every((name) => facts[name] !== undefined);
}

export function extractAccountFacts(
  profile: AppBskyActorDefs.ProfileViewDetailed,
  posts: AppBskyFeedDefs.PostView[],
): AccountFacts {
  const records = posts.map((post) => post.record as AppBskyFeedPost.Record);

  return {
    hashtagsPerPost: average(records.map(countHashtags)),
    averagePostLength: average(records.map((record) => record.text.length)),
    sameSiteLinkShare: getSameSiteLinkShare(posts),
    attachmentShare: average(posts.map((post) => (post.embed ? 1 : 0))),
    adSymbolsPerPost: average(
      records.map((record) => countMatches(record.text, /[|•👇👉✅📞💬]/gu)),
    ),
    followsCount: profile.followsCount ?? 0,
  };
}

export function scoreAccount(facts: AccountFacts) {
  const contributions = FACT_NAMES.map((name) => {
    const { weight, average, spread } = SPAM_WEIGHTS.facts[name];
    return {
      name,
      points: (weight * (toModelScale(name, facts[name]) - average)) / spread,
    };
  });
  const score = contributions.reduce(
    (total, { points }) => total + points,
    SPAM_WEIGHTS.startingScore,
  );

  const reasons = contributions
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points)
    .slice(0, MAX_REASONS)
    .map(({ name }) => describeFact(name, facts[name]));

  return {
    score,
    isSuspicious: score > SPAM_WEIGHTS.suspiciousAbove,
    reasons,
  };
}

// Lengths and follow counts span several orders of magnitude
export function toModelScale(name: FactName, value: number) {
  return name === 'averagePostLength' || name === 'followsCount'
    ? Math.log1p(value)
    : value;
}

function describeFact(name: FactName, value: number): string {
  switch (name) {
    case 'hashtagsPerPost':
      return `${value.toFixed(1)} hashtags per post`;
    case 'averagePostLength':
      return `long posts (about ${Math.round(value)} characters)`;
    case 'sameSiteLinkShare':
      return `${formatPercent(value)} of posts link to the same site`;
    case 'attachmentShare':
      return `${formatPercent(value)} of posts have an image or link card`;
    case 'adSymbolsPerPost':
      return 'ad-style symbols (👇 ✅ 📞)';
    case 'followsCount':
      return `follows ${value} ${value === 1 ? 'account' : 'accounts'}`;
  }
}

function getSameSiteLinkShare(posts: AppBskyFeedDefs.PostView[]) {
  const postsBySite = new Map<string, number>();
  for (const site of posts.flatMap((post) => [...getLinkedSites(post)])) {
    postsBySite.set(site, (postsBySite.get(site) ?? 0) + 1);
  }

  const mostLinked = Math.max(0, ...postsBySite.values());
  return mostLinked > 1 ? mostLinked / posts.length : 0;
}

function getLinkedSites(post: AppBskyFeedDefs.PostView): Set<string> {
  const record = post.record as AppBskyFeedPost.Record;
  const embed = post.embed as { external?: { uri: string } } | undefined;
  const urls = [
    embed?.external?.uri,
    ...getFacetFeatures(record).map((feature) => feature.uri as string),
    ...(record.text.match(/https?:\/\/\S+/g) ?? []),
  ];

  return new Set(
    urls
      .filter((url) => url !== undefined && URL.canParse(url))
      .map((url) => new URL(url!).host.replace(/^www\./, '')),
  );
}

function countHashtags(record: AppBskyFeedPost.Record) {
  const tagFacets = getFacetFeatures(record).filter(
    (feature) => feature.$type === 'app.bsky.richtext.facet#tag',
  );
  return tagFacets.length || countMatches(record.text, /#\S/g);
}

function getFacetFeatures(record: AppBskyFeedPost.Record) {
  return (record.facets ?? []).flatMap(
    (facet) => facet.features as { $type: string; uri?: unknown }[],
  );
}

function countMatches(text: string, pattern: RegExp) {
  return text.match(pattern)?.length ?? 0;
}

function average(values: number[]) {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function formatPercent(share: number) {
  return `${Math.round(share * 100)}%`;
}
