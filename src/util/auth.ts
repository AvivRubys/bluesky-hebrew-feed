import { DidResolver } from '@atproto/identity';
import { AuthRequiredError, verifyJwt } from '@atproto/xrpc-server';
import express from 'express';
import jws from 'jws';

const didResolver = new DidResolver({});

// Doesn't check the signature, so the reader could be someone else
export function getRequestingActor(req: express.Request): string | undefined {
  const token = getBearerToken(req);
  if (!token) {
    return undefined;
  }

  try {
    return jws.decode(token)?.payload?.iss ?? undefined;
  } catch {
    // The payload isn't valid JSON
    return undefined;
  }
}

export async function verifyRequestingActor(
  req: express.Request,
  serviceDid: string,
  method: string,
): Promise<string> {
  const token = getBearerToken(req);
  if (!token) {
    throw new AuthRequiredError();
  }

  const { iss } = await verifyJwt(
    token,
    serviceDid,
    method,
    (did, forceRefresh) => didResolver.resolveAtprotoKey(did, forceRefresh),
  );
  return iss;
}

function getBearerToken(req: express.Request): string | undefined {
  const { authorization } = req.headers;
  return authorization?.startsWith('Bearer ')
    ? authorization.substring('Bearer '.length).trim()
    : undefined;
}
