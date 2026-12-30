import { RichText } from '@atproto/api';
import { AppContext } from './context';

export async function messageOwner(ctx: AppContext, text: string) {
  const message = new RichText({ text });
  await message.detectFacets(ctx.bsky);

  const chat = ctx.bsky.withProxy('bsky_chat', 'did:web:api.bsky.chat').chat;
  const { data } = await chat.bsky.convo.getConvoForMembers({
    members: [ctx.cfg.FEEDGEN_PUBLISHER_DID],
  });
  await chat.bsky.convo.sendMessage({
    convoId: data.convo.id,
    message: { text: message.text, facets: message.facets },
  });
}
