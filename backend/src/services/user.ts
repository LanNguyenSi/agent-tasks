/**
 * User service
 */
import { Prisma } from "@prisma/client";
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
 * Thrown by `upsertUserFromGitHub` when a GitHub login that no user is tied to
 * reports an e-mail address another user already holds. A GitHub login never
 * links to a user by e-mail: the address is only as trustworthy as whoever set
 * it on the account, and the account may have been made by SSO or by a
 * password registration that checked nothing. The only way to tie GitHub to an
 * existing user is `connectGitHubToExistingUser`, from that user's session.
 * `userId` is the user holding the address (for the audit row; never the
 * address itself).
 */
export class GitHubEmailLinkRefusedError extends Error {
  constructor(readonly userId: string) {
    super("GitHub login refused: its e-mail belongs to an existing user");
    this.name = "GitHubEmailLinkRefusedError";
  }
}

/**
 * Thrown by `connectGitHubToExistingUser` when the GitHub account is already
 * connected to a different user, either seen by the check or refused by the
 * unique index on the GitHub id after the check passed. Carries no id of the
 * other user: the caller answers the person connecting, who is not told who
 * holds the account.
 */
export class GitHubAlreadyLinkedError extends Error {
  constructor() {
    super("This GitHub account is already connected to another user");
    this.name = "GitHubAlreadyLinkedError";
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

/**
 * Whether this instance creates new accounts. Only an explicit `false`
 * closes it, so an unset switch (and a partial config in a test) is open.
 * Every function here that inserts a `User` row checks this first, inside
 * itself; routes may also ask it up front to answer before doing any work.
 * SSO auto-provisioning (services/sso.ts) asks it directly before its user
 * insert; SSO logins of existing users are not affected.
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

  const signInKnownGithubUser = async (
    known: NonNullable<typeof byGithubId>,
  ) => {
    const profile = {
      name: githubUser.name ?? known.name,
      avatarUrl: githubUser.avatar_url,
      ...tokenFields,
    };
    // The e-mail GitHub reports only fills an account that has none, and never
    // replaces one: password login and the SSO link by e-mail depend on the
    // address the account holds. The fill is conditional on the column still
    // being empty, so a concurrent write is not overwritten. The column is
    // unique, and a login must not fail on that: an account that cannot take
    // the address stays without it.
    if (email !== null) {
      try {
        await prisma.user.updateMany({
          where: { id: known.id, email: null },
          data: { email },
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    return prisma.user.update({ where: { id: known.id }, data: profile });
  };

  if (byGithubId) return signInKnownGithubUser(byGithubId);

  // No user is tied to this GitHub id. An address another user holds is
  // refused, whatever that user's account is and whether registration is open:
  // the refusal comes before the registration check on purpose.
  if (email) {
    const holder = await prisma.user.findUnique({ where: { email } });
    if (holder) {
      // The row a parallel first login of this same person just wrote: it is
      // tied to this GitHub id, so it is no one else's account. The link is
      // always the GitHub id, never the address.
      if (holder.githubId === githubId) return signInKnownGithubUser(holder);
      throw new GitHubEmailLinkRefusedError(holder.id);
    }
  }

  // Nobody has the address (or GitHub sent none): the next step creates a user.
  assertRegistrationOpen();
  const githubLogin = await generateUniqueLogin(githubUser.login);
  try {
    return await prisma.user.create({
      data: {
        githubId,
        login: githubLogin,
        name: githubUser.name ?? undefined,
        avatarUrl: githubUser.avatar_url,
        email: email ?? undefined,
        ...tokenFields,
      },
    });
  } catch (err) {
    // A parallel request wrote a row between the lookups and the insert. A row
    // tied to this very GitHub id (two first logins of one person in parallel)
    // is the known-id case. An address held by someone else is the refusal
    // above, not a 500. The comparison is always the GitHub id.
    if (isUniqueViolation(err)) {
      const raced = await prisma.user.findUnique({ where: { githubId } });
      if (raced) return signInKnownGithubUser(raced);
      if (email) {
        const holder = await prisma.user.findUnique({ where: { email } });
        if (holder) throw new GitHubEmailLinkRefusedError(holder.id);
      }
    }
    throw err;
  }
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
    throw new GitHubAlreadyLinkedError();
  }

  try {
    return await prisma.user.update({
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
  } catch (err) {
    // Another user took this GitHub id between the check and the write. Only
    // the index on the GitHub id means that; any other unique violation is not
    // this refusal.
    if (
      isUniqueViolation(err) &&
      isGithubIdTarget((err as Prisma.PrismaClientKnownRequestError).meta?.target)
    ) {
      throw new GitHubAlreadyLinkedError();
    }
    throw err;
  }
}

/** The `meta.target` of a P2002 is the list of columns of the violated index. */
function isGithubIdTarget(target: unknown): boolean {
  return Array.isArray(target) && target.includes("githubId");
}
