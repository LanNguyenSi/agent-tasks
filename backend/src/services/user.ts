/**
 * User service
 */
import { prisma } from "../lib/prisma.js";
import { config } from "../config/index.js";
import type { GitHubUser } from "./github-oauth.js";
import { hashPassword } from "./password.js";
import { encryptGithubToken } from "./github-token-crypto.js";

/**
 * Thrown by the functions below when they would create a new user row on an
 * instance with `ALLOW_REGISTRATION=false`.
 */
export class RegistrationClosedError extends Error {
  constructor() {
    super("Registration is closed on this instance");
    this.name = "RegistrationClosedError";
  }
}

/**
 * Whether this instance creates new accounts. Only an explicit `false`
 * closes it, so an unset switch (and a partial config in a test) is open.
 * Every function here that inserts a `User` row checks this first, inside
 * itself; routes may also ask it up front to answer before doing any work.
 * SSO auto-provisioning (services/sso.ts) does not ask: its autoProvision
 * flag defaults to on and any signed-in user can set up a connection while
 * SSO_ENCRYPTION_KEY is set, so a closed instance still has to deal with
 * SSO separately (docs/self-hosting.md).
 */
export function isRegistrationOpen(): boolean {
  return config.ALLOW_REGISTRATION !== false;
}

function assertRegistrationOpen(): void {
  if (!isRegistrationOpen()) throw new RegistrationClosedError();
}

function slugifyLogin(input: string): string {
  const normalized = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized.slice(0, 40) : "user";
}

async function generateUniqueLogin(base: string): Promise<string> {
  const candidate = slugifyLogin(base);
  let index = 0;

  while (true) {
    const login = index === 0 ? candidate : `${candidate}-${index}`;
    const existing = await prisma.user.findUnique({ where: { login } });
    if (!existing) return login;
    index += 1;
  }
}

export async function getUserById(userId: string) {
  return prisma.user.findUnique({ where: { id: userId } });
}

export async function getUserByEmail(email: string) {
  return prisma.user.findUnique({ where: { email } });
}

export async function createLocalUser(input: {
  email: string;
  password: string;
  name?: string;
}) {
  assertRegistrationOpen();
  const email = input.email.toLowerCase().trim();
  const passwordHash = await hashPassword(input.password);
  const login = await generateUniqueLogin(email.split("@")[0] ?? email);

  return prisma.user.create({
    data: {
      email,
      passwordHash,
      login,
      name: input.name?.trim() || null,
    },
  });
}

export async function upsertUserFromGitHub(
  githubUser: GitHubUser,
  accessToken: string,
) {
  const githubId = String(githubUser.id);
  const email = githubUser.email?.toLowerCase() ?? null;

  const byGithubId = await prisma.user.findUnique({
    where: { githubId },
  });

  // When a user stores a new token, clear any previous health-probe
  // state — the previous `healthy=false` verdict is stale and would
  // otherwise keep the UI's "reconnect" banner stuck until the probe
  // TTL (1h) expired. Null forces a fresh probe on the next Settings
  // visit.
  const tokenFields = {
    githubAccessToken: encryptGithubToken(accessToken),
    githubConnectedAt: new Date(),
    githubTokenHealthy: null,
    githubTokenLastCheckedAt: null,
  };

  if (byGithubId) {
    return prisma.user.update({
      where: { id: byGithubId.id },
      data: {
        name: githubUser.name ?? byGithubId.name,
        avatarUrl: githubUser.avatar_url,
        email: email ?? byGithubId.email,
        ...tokenFields,
      },
    });
  }

  if (email) {
    const byEmail = await prisma.user.findUnique({ where: { email } });
    if (byEmail) {
      return prisma.user.update({
        where: { id: byEmail.id },
        data: {
          githubId,
          avatarUrl: githubUser.avatar_url,
          name: githubUser.name ?? byEmail.name,
          ...tokenFields,
        },
      });
    }
  }

  // No existing account matched (by GitHub id, nor by e-mail): the next step
  // creates one.
  assertRegistrationOpen();
  const githubLogin = await generateUniqueLogin(githubUser.login);
  return prisma.user.create({
    data: {
      githubId,
      login: githubLogin,
      name: githubUser.name ?? undefined,
      avatarUrl: githubUser.avatar_url,
      email: email ?? undefined,
      ...tokenFields,
    },
  });
}

export async function updateUserDelegation(
  userId: string,
  settings: {
    allowAgentPrCreate: boolean;
    allowAgentPrMerge: boolean;
    allowAgentPrComment: boolean;
  },
) {
  return prisma.user.update({
    where: { id: userId },
    data: {
      allowAgentPrCreate: settings.allowAgentPrCreate,
      allowAgentPrMerge: settings.allowAgentPrMerge,
      allowAgentPrComment: settings.allowAgentPrComment,
    },
  });
}

export async function connectGitHubToExistingUser(
  userId: string,
  githubUser: GitHubUser,
  accessToken: string,
) {
  const githubId = String(githubUser.id);
  const existing = await prisma.user.findUnique({ where: { githubId } });

  if (existing && existing.id !== userId) {
    throw new Error("This GitHub account is already connected to another user");
  }

  return prisma.user.update({
    where: { id: userId },
    data: {
      githubId,
      avatarUrl: githubUser.avatar_url,
      name: githubUser.name ?? undefined,
      githubAccessToken: encryptGithubToken(accessToken),
      githubConnectedAt: new Date(),
      // See upsertUserFromGitHub — clear probe state so the next
      // Settings visit re-probes with the new token instead of showing
      // a stale "invalid" banner.
      githubTokenHealthy: null,
      githubTokenLastCheckedAt: null,
    },
  });
}
