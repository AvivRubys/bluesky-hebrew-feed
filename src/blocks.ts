import { Counter, Histogram } from 'prom-client';
import { AtpAgent, XRPCError } from '@atproto/api';
import { LRUCache } from 'lru-cache';
import logger from './logger';
import { Config } from './config';
import { measure } from './util/monitoring';

const block_fetch_cache = new Counter({
  name: 'block_fetch_cache',
  help: 'Hits/misses of blocklist fetching',
  labelNames: ['status'],
});

const block_fetch_duration = new Histogram({
  name: 'block_fetch_duration',
  help: 'Duration of bsky api calls to fetch blocklists',
  labelNames: ['status'],
});

// The most Bluesky returns in one request
const MAX_BLOCKS = 100;

export class BlockService {
  #cache: LRUCache<string, string[]>;

  constructor(private bsky: AtpAgent, config: Config) {
    this.#cache = new LRUCache<string, string[]>({
      max: 2000,
      ttl: config.CACHE_TTL_MS,
    });
  }

  async getBlocksFor(actor: string) {
    if (this.#cache.has(actor)) {
      const blocks = this.#cache.get(actor);
      block_fetch_cache.inc({ status: 'hit' });

      return blocks;
    }

    block_fetch_cache.inc({ status: 'miss' });
    try {
      const blocks = await this.getBlocksFromSource(actor);
      this.#cache.set(actor, blocks);

      return blocks;
    } catch (err: unknown) {
      logger.error({ err, actor }, 'Error while fetching blocks');
      return [];
    }
  }

  private async getBlocksFromSource(actor: string) {
    try {
      const { records } = await measure(block_fetch_duration, () =>
        this.bsky.app.bsky.graph.block.list({
          repo: actor,
          limit: MAX_BLOCKS,
        }),
      );
      return records.map((r) => r.value.subject);
    } catch (err: unknown) {
      // Accounts hosted outside Bluesky, whose blocks can't be read from here.
      // For example, when the account is stored on https://pds.example.com,
      // bsky.social returns 400 "Could not find repo: did:plc:abc123"
      if (err instanceof XRPCError && err.status === 400) {
        return [];
      }

      throw err;
    }
  }
}
