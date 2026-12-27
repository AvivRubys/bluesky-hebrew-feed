import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { Secp256k1Keypair } from '@atproto/crypto';
import { BlockMap, blocksToCarFile } from '@atproto/repo';
import {
  createServiceJwt,
  MessageFrame,
  XrpcStreamServer,
} from '@atproto/xrpc-server';

export const BOT = 'did:plc:bot';
export const SERVICE_DID = 'did:web:feeds.test';
const COLLECTION = 'app.bsky.feed.post';
const CID = 'bafyreie5ur6z5nmgvg5lxvem6qjxezqmilqcz4cytqdbh45ii6acdtcyxu';
const NOW = new Date().toISOString();

type Post = {
  author: string;
  text: string;
  createdAt?: string;
  replyTo?: string;
  linkCard?: string;
};

// Stands in for Bluesky's API and firehose. Tests change its fields to set up a scenario
export class FakeBluesky {
  optedOut: string[] = [];
  manualList: string[] = [];
  blocks: Record<string, string[]> = {};
  failingMethods = new Set<string>();
  sentMessages: string[] = [];

  private readerKey!: Secp256k1Keypair;
  private posts = new Map<string, Post>();
  private firehose: MessageFrame[] = [];
  private newEvent = new EventEmitter();
  private server = http.createServer(async (req, res) => {
    const { status, body } = await this.respond(req);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });

  async start() {
    this.readerKey = await Secp256k1Keypair.create();
    new XrpcStreamServer({
      server: this.server,
      handler: (req: http.IncomingMessage, signal: AbortSignal) =>
        this.streamFirehose(req, signal),
    });
    this.server.listen(0);
    await once(this.server, 'listening');
  }

  stop() {
    this.server.close();
    this.server.closeAllConnections();
  }

  get port() {
    return (this.server.address() as AddressInfo).port;
  }

  // A reader whose public key the server can look up, to verify their tokens
  get signedInReader() {
    return `did:web:localhost%3A${this.port}`;
  }

  signReaderToken({
    aud = SERVICE_DID,
    lxm = 'app.bsky.feed.sendInteractions',
  } = {}) {
    return createServiceJwt({
      iss: this.signedInReader,
      keypair: this.readerKey,
      aud,
      lxm,
    });
  }

  async publish(post: Post) {
    const seq = this.firehose.length + 1;
    const path = `${COLLECTION}/post${seq}`;
    const uri = `at://${post.author}/${path}`;
    this.posts.set(uri, post);

    const blocks = new BlockMap();
    const cid = await blocks.add(toRecord(post));
    this.firehose.push(
      new MessageFrame(
        {
          seq,
          repo: post.author,
          commit: cid,
          rev: '3k5kjdysvef25',
          since: null,
          blocks: await blocksToCarFile(cid, blocks),
          ops: [{ action: 'create', path, cid }],
          blobs: [],
          rebase: false,
          tooBig: false,
          time: new Date().toISOString(),
        },
        { type: '#commit' },
      ),
    );
    this.newEvent.emit('event');

    return uri;
  }

  private async *streamFirehose(
    req: http.IncomingMessage,
    signal: AbortSignal,
  ) {
    const { searchParams } = new URL(req.url!, 'http://localhost');
    let position = Number(searchParams.get('cursor') ?? 0);

    while (!signal.aborted) {
      while (position < this.firehose.length) {
        yield this.firehose[position++];
      }
      await once(this.newEvent, 'event', { signal });
    }
  }

  private async respond(req: http.IncomingMessage) {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const method = url.pathname.replace('/xrpc/', '');
    if (this.failingMethods.has(method)) {
      return { status: 500, body: { error: 'InternalServerError' } };
    }

    // Only the bot is stored on its own server, which it uses once it logged in
    const repo = url.searchParams.get('repo');
    if (url.hostname === 'localhost' && repo && repo !== BOT) {
      return { status: 400, body: { error: 'RepoNotFound' } };
    }

    const body = req.method === 'POST' ? await json(req) : undefined;
    return { status: 200, body: this.call(method, url.searchParams, body) };
  }

  private call(method: string, params: URLSearchParams, body: any) {
    switch (method) {
      case '/.well-known/did.json':
        return {
          id: this.signedInReader,
          verificationMethod: [
            {
              id: `${this.signedInReader}#atproto`,
              type: 'Multikey',
              controller: this.signedInReader,
              publicKeyMultibase: this.readerKey.did().replace('did:key:', ''),
            },
          ],
        };
      case 'com.atproto.server.createSession':
        return this.createSession();
      case 'com.atproto.repo.listRecords':
        return {
          records: (this.blocks[params.get('repo')!] ?? []).map((subject) => ({
            uri: `at://${params.get('repo')}/app.bsky.graph.block/1`,
            cid: CID,
            value: { subject, createdAt: NOW },
          })),
        };
      case 'com.atproto.identity.resolveHandle':
        return { did: BOT };
      case 'app.bsky.feed.getLikes':
        return {
          uri: params.get('uri'),
          likes: this.optedOut.map((did) => ({
            actor: toProfile(did),
            createdAt: NOW,
            indexedAt: NOW,
          })),
        };
      case 'app.bsky.graph.getList':
        return {
          list: {
            uri: params.get('list'),
            cid: CID,
            creator: toProfile(BOT),
            name: 'Filtered',
            purpose: 'app.bsky.graph.defs#modlist',
            indexedAt: NOW,
          },
          items: this.manualList.map((did) => ({
            uri: `at://${BOT}/app.bsky.graph.listitem/1`,
            subject: toProfile(did),
          })),
        };
      case 'app.bsky.actor.getProfile':
        return { ...toProfile(params.get('actor')!), followsCount: 0 };
      case 'app.bsky.feed.getPosts':
        return {
          posts: params.getAll('uris').map((uri) => this.toPostView(uri)),
        };
      case 'chat.bsky.convo.getConvoForMembers':
        return {
          convo: {
            id: '1',
            rev: '1',
            members: [],
            muted: false,
            unreadCount: 0,
          },
        };
      case 'chat.bsky.convo.sendMessage':
        this.sentMessages.push(body.message.text);
        return {
          id: '1',
          rev: '1',
          text: body.message.text,
          sender: { did: BOT },
          sentAt: NOW,
        };
      default:
        throw new Error(`The fake Bluesky doesn't support ${method}`);
    }
  }

  private createSession() {
    const token = toToken({ sub: BOT, exp: 9999999999 });
    return {
      did: BOT,
      handle: toHandle(BOT),
      accessJwt: token,
      refreshJwt: token,
      active: true,
      didDoc: {
        id: BOT,
        service: [
          {
            id: '#atproto_pds',
            type: 'AtprotoPersonalDataServer',
            serviceEndpoint: `http://localhost:${this.port}`,
          },
        ],
      },
    };
  }

  private toPostView(uri: string) {
    const post = this.posts.get(uri)!;
    return {
      uri,
      cid: CID,
      author: toProfile(post.author),
      record: toRecord(post),
      embed: post.linkCard && {
        $type: 'app.bsky.embed.external#view',
        external: { uri: post.linkCard, title: '', description: '' },
      },
      indexedAt: NOW,
    };
  }
}

export function toToken(payload: object) {
  const encode = (part: object) =>
    Buffer.from(JSON.stringify(part)).toString('base64url');
  return `${encode({ typ: 'JWT', alg: 'ES256K' })}.${encode(payload)}.c2ln`;
}

function toRecord({ text, createdAt, replyTo }: Post) {
  const ref = { uri: replyTo, cid: CID };
  return {
    $type: COLLECTION,
    text,
    createdAt: createdAt ?? new Date().toISOString(),
    ...(replyTo && { reply: { root: ref, parent: ref } }),
  };
}

function toProfile(did: string) {
  return { did, handle: toHandle(did) };
}

function toHandle(did: string) {
  return `${did.split(/:|%3A/)[2]}.test`;
}
