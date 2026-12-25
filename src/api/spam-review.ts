import express, { NextFunction, Request, Response } from 'express';
import {
  AppBskyActorDefs,
  AppBskyFeedDefs,
  AppBskyFeedPost,
  XRPCError,
} from '@atproto/api';
import { Selectable } from 'kysely';
import { Counter } from 'prom-client';
import { z } from 'zod';
import { AppContext } from '../context';
import { SpamDecision, SpamReviewsSchema } from '../db/schema';
import logger from '../logger';
import { scoreAccount } from '../spam/model';
import { fetchFirstHebrewPosts } from '../spam/posts';

type SpamReview = Selectable<SpamReviewsSchema>;

const decisionSchema = z.object({ decision: z.enum(['spam', 'not_spam']) });

const spam_review_decisions = new Counter({
  name: 'spam_review_decisions',
  help: 'Decisions made on the spam review page',
  labelNames: ['decision'],
});

const makeRouter = (ctx: AppContext) => {
  const router = express.Router();

  router.get(
    '/spam-review/:token',
    forwardErrors(async (req, res) => {
      const review = await findReview(ctx, req.params.token);
      if (!review) {
        res.status(404).send('Review not found');
        return;
      }

      const [profile, posts] = await Promise.all([
        fetchProfileIfExists(ctx, review.did),
        fetchFirstHebrewPosts(ctx, review.did),
      ]);
      res.send(renderReviewPage(review, profile, posts));
    }),
  );

  router.post(
    '/spam-review/:token',
    express.urlencoded({ extended: false }),
    forwardErrors(async (req, res) => {
      const body = decisionSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).send('Unknown decision');
        return;
      }

      await decide(ctx, req.params.token, body.data.decision);
      res.redirect(303, `/spam-review/${encodeURIComponent(req.params.token)}`);
    }),
  );

  return router;
};
export default makeRouter;

async function findReview(ctx: AppContext, token: string) {
  return ctx.db
    .selectFrom('spam_reviews')
    .selectAll()
    .where('token', '=', token)
    .executeTakeFirst();
}

async function fetchProfileIfExists(ctx: AppContext, did: string) {
  try {
    const { data } = await ctx.bsky.getProfile({ actor: did });
    return data;
  } catch (err: unknown) {
    // Accounts that were suspended, deactivated or deleted
    if (err instanceof XRPCError && err.status === 400) {
      return undefined;
    }

    throw err;
  }
}

async function decide(ctx: AppContext, token: string, decision: SpamDecision) {
  const review = await ctx.db
    .updateTable('spam_reviews')
    .set({ decision, decidedAt: new Date() })
    .where('token', '=', token)
    .returning('did')
    .executeTakeFirst();
  if (!review) {
    return;
  }

  spam_review_decisions.inc({ decision });
  logger.info({ did: review.did, decision }, 'Spam review decided');
}

function renderReviewPage(
  review: SpamReview,
  profile: AppBskyActorDefs.ProfileViewDetailed | undefined,
  posts: AppBskyFeedDefs.PostView[],
) {
  const { reasons } = scoreAccount(review.facts);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Review ${escapeHtml(profile?.handle ?? review.did)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 0 auto; padding: 1rem 1rem 6rem; }
  .post { border-top: 1px solid #8886; padding: .75rem 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .decision { position: fixed; inset: auto 0 0; display: flex; gap: .75rem; justify-content: center; align-items: center; padding: 1rem; background: Canvas; border-top: 1px solid #8886; }
  button { font: inherit; padding: .6rem 1.25rem; border-radius: .5rem; border: 1px solid #8888; cursor: pointer; }
  button[value=spam] { background: #c62828; color: #fff; border-color: #c62828; }
</style>
</head>
<body>
${renderProfile(review.did, profile)}
<h2>Why it was flagged</h2>
<ul>${reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('')}</ul>
<h2>First Hebrew posts</h2>
${posts.map(renderPost).join('\n')}
${renderDecision(review)}
</body>
</html>`;
}

function renderProfile(
  did: string,
  profile: AppBskyActorDefs.ProfileViewDetailed | undefined,
) {
  if (!profile) {
    return `<h1>Account not available</h1>
<p>${escapeHtml(did)} was suspended, deactivated or deleted.</p>`;
  }

  return `<h1 dir="auto">${escapeHtml(profile.displayName || profile.handle)}</h1>
<p><a href="https://bsky.app/profile/${escapeHtml(did)}">@${escapeHtml(profile.handle)}</a> · ${profile.followersCount ?? 0} followers · ${profile.postsCount ?? 0} posts</p>
<p dir="auto">${escapeHtml(profile.description ?? '')}</p>`;
}

function renderPost(post: AppBskyFeedDefs.PostView) {
  const { text } = post.record as AppBskyFeedPost.Record;
  return `<div class="post" dir="auto">${escapeHtml(text)}</div>`;
}

function renderDecision({ decision }: SpamReview) {
  const filterButton =
    '<button name="decision" value="spam">Filter from feed</button>';
  const keepButton = '<button name="decision" value="not_spam">Keep</button>';

  switch (decision) {
    case 'spam':
      return renderDecisionForm(`Filtered from the feed ${keepButton}`);
    case 'not_spam':
      return renderDecisionForm(`Kept in the feed ${filterButton}`);
    case null:
      return renderDecisionForm(`${filterButton} ${keepButton}`);
  }
}

function renderDecisionForm(content: string) {
  return `<form class="decision" method="post">${content}</form>`;
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Express 4 doesn't catch errors from async handlers
function forwardErrors(
  handler: (req: Request, res: Response) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}
