/**
 * Whom a signed GitHub delivery is trusted on: the rules both webhook receivers
 * (`github-webhook.ts` and `grounding-github-webhook.ts`) apply before a
 * delivery binds a task by branch name or moves it on a review.
 */
import type { Prisma } from "@prisma/client";

/**
 * The head branch of a pull request as a binding hint. Only a branch of the
 * delivery's own repository binds a task by name: for a head in another
 * repository (a fork) or without a repository this is undefined.
 */
export function ownRepoHeadBranch(
  head: { ref?: string; repo?: { full_name?: string } | null } | undefined,
  repoFullName: string,
): string | undefined {
  return head?.repo?.full_name?.toLowerCase() === repoFullName.toLowerCase() ? head.ref : undefined;
}

/** `author_association` values with which a review counts on the repository's say alone. */
const TRUSTED_REVIEWER_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The parts of a delivery's `review` object that say who its author is. */
export interface ReviewAuthor {
  author_association?: string;
  user: { id?: number };
}

/**
 * Whether a review may move a task of a project of team `teamId`: GitHub names
 * its author an owner, member or collaborator of the repository, or a member of
 * the team has connected the author's GitHub account. The team member is found
 * by GitHub user id, not by login: a local `User.login` is not a GitHub
 * identity.
 */
export async function isTrustedReviewer(
  review: ReviewAuthor,
  teamId: string,
  db: Prisma.TransactionClient,
): Promise<boolean> {
  if (TRUSTED_REVIEWER_ASSOCIATIONS.has(review.author_association ?? "")) return true;
  // Without a user id there is no account to look up.
  if (typeof review.user.id !== "number") return false;
  const member = await db.teamMember.findFirst({
    where: { teamId, user: { githubId: String(review.user.id), githubConnectedAt: { not: null } } },
    select: { id: true },
  });
  return member !== null;
}
