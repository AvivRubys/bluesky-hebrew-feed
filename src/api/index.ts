import path from 'path';
import { schemas } from '@atproto/api';
import { createServer } from '@atproto/xrpc-server';
import express from 'express';
import promBundle from 'express-prom-bundle';
import morgan from 'morgan';
import feedFeedback from './feed-feedback';
import feedGeneration from './feed-generation';
import describeGenerator from './describe-generator';
import { createHealthCheckRoute as healthCheckRoute } from './health-check';
import wellKnown from './well-known';
import spamReview from './spam-review';
import './configure-morgan';
import { AppContext } from '../context';
import { collectDefaultMetrics } from 'prom-client';

export function createApi(ctx: AppContext) {
  const app = express();
  app.use(morgan('bsky-feed-generator'));
  app.use(
    promBundle({
      includePath: true,
      normalizePath: (req) => {
        // req.route is ONLY present if Express successfully matched a registered route
        if (req.route) {
          return req.route.path;
        }

        return 'other';
      },
    }),
  );
  collectDefaultMetrics();

  const server = createServer(schemas, {
    validateResponse: true,
    payload: {
      jsonLimit: 100 * 1024, // 100kb
      textLimit: 100 * 1024, // 100kb
      blobLimit: 5 * 1024 * 1024, // 5mb
    },
  });
  feedGeneration(server, ctx);
  describeGenerator(server, ctx);
  feedFeedback(server, ctx);
  app.use(server.router);
  app.use(wellKnown(ctx));
  app.use(spamReview(ctx));
  app.get('/health', healthCheckRoute(ctx.db, ctx.firehose));
  app.use(express.static(path.join(__dirname, 'static')));

  return app;
}
