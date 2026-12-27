import { AppBskyFeedSendInteractions } from '@atproto/api';
import { AtUri } from '@atproto/syntax';
import { Server } from '@atproto/xrpc-server';
import { Counter } from 'prom-client';
import { AppContext } from '../context';
import logger from '../logger';
import { messageOwner } from '../message-owner';
import { verifyRequestingActor } from '../util/auth';

const METHOD = 'app.bsky.feed.sendInteractions';

// The app also reports every post a reader sees, likes or replies to, which we ignore
const BUTTONS_BY_EVENT = new Map([
  ['app.bsky.feed.defs#requestMore', 'Show more like this'],
  ['app.bsky.feed.defs#requestLess', 'Show less like this'],
]);

const feed_feedback = new Counter({
  name: 'feed_feedback',
  help: 'Feedback buttons pressed by readers',
  labelNames: ['button'],
});

export default function (server: Server, ctx: AppContext) {
  server.method(METHOD, async ({ input, req }) => {
    const { feed, interactions } = input!
      .body as AppBskyFeedSendInteractions.InputSchema;
    const presses = interactions.flatMap(({ event = '', item }) => {
      const button = BUTTONS_BY_EVENT.get(event);
      return button && item ? [{ button, item }] : [];
    });

    if (presses.length > 0) {
      const reader = await verifyRequestingActor(
        req,
        `did:web:${ctx.cfg.FEEDGEN_HOSTNAME}`,
        METHOD,
      );
      logger.info({ reader, feed, presses }, 'Received feed feedback');
      presses.forEach(({ button }) => feed_feedback.inc({ button }));
      await sendFeedback(ctx, reader, presses, feed);
    }

    return { encoding: 'application/json', body: {} };
  });
}

async function sendFeedback(
  ctx: AppContext,
  reader: string,
  presses: { button: string; item: string }[],
  feed?: string,
) {
  const profile = await ctx.bsky.getProfile({ actor: reader });
  const feedName = feed ? new AtUri(feed).rkey : 'an unknown feed';

  await messageOwner(
    ctx,
    [
      `Feedback from @${profile.data.handle} on ${feedName}`,
      ...presses.map(({ button, item }) => `${button}: ${toPostUrl(item)}`),
    ].join('\n'),
  );
}

function toPostUrl(uri: string) {
  const { hostname, rkey } = new AtUri(uri);
  return `https://bsky.app/profile/${hostname}/post/${rkey}`;
}
