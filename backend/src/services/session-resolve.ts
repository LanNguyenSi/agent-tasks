/**
 * Live-session check shared by every site that accepts a session token:
 * `authMiddleware` (cookie and Bearer paths), `GET /api/auth/me`, the GitHub
 * connect callback and the logout handler.
 *
 * A signed, unexpired token is only a session while its `epoch` claim equals
 * the user's current `sessionEpoch`. A logout bumps the epoch, so a token
 * captured earlier is refused everywhere from the next request on, without a
 * per-session store. No cache: revocation must hold on the next request.
 */
import { prisma } from "../lib/prisma.js";
import { verifySessionToken } from "./session.js";

export interface ResolvedSession {
  userId: string;
  epoch: number;
}

/**
 * Returns the session the token stands for, or `null` when the signature, the
 * expiry or the claims are bad, the user no longer exists, or the user's epoch
 * has moved past the token's. The database is read only after the signature
 * check passed, so a forged token costs no query.
 */
export async function resolveSession(token: string, secret: string): Promise<ResolvedSession | null> {
  const payload = await verifySessionToken(token, secret);
  if (!payload) return null;

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { sessionEpoch: true },
  });
  if (!user || user.sessionEpoch !== payload.epoch) return null;

  return { userId: payload.userId, epoch: payload.epoch };
}
