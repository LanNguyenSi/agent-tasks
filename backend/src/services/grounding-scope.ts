import { Prisma, type PrismaClient } from "@prisma/client";
import type { Context } from "hono";
import type { AppVariables } from "../types/hono.js";
import { canonicalGithubRepo } from "./grounding-github-fence.js";
import { logger } from "../lib/logger.js";

/**
 * The enforced scope of an enabled runtime configuration: the projects whose
 * fresh remote operations must be enrolled, plus the canonical GitHub
 * repositories those same projects own. Both sets are computed once at
 * startup from the frozen creationPolicy and never change for the process
 * lifetime (see composeGroundingRuntime).
 */
export interface GroundingEnforcedScope {
  projectIds: ReadonlySet<string>;
  repos: ReadonlySet<string>;
}

/** Whether a task's own project is enforced. A missing scope enforces every project. */
export function groundingProjectEnforced(scope: GroundingEnforcedScope | undefined, projectId: string): boolean {
  return !scope || scope.projectIds.has(projectId);
}

/**
 * The exact GitHub target a legacy remote handler is about to send: the
 * repository string exactly as it goes into the GitHub URL, the PR number
 * exactly as it goes into the URL (none for a PR create), and the kind of
 * write.
 */
export interface GroundingRemoteTarget {
  repo: string;
  prNumber?: number;
  kind: "merge" | "create" | "comment";
  taskId: string;
}
export type GroundingRemoteRefusalCode = "grounding_enrollment_required" | "grounding_finalization_pending";
export interface GroundingRemoteRefusal {
  error: GroundingRemoteRefusalCode;
  status: 409;
  message: string;
}
/** Resolves to a refusal when the target must not be written by a legacy handler, else null. */
export type GroundingRemoteTargetGuard = (target: GroundingRemoteTarget) => Promise<GroundingRemoteRefusal | null>;

const refusalMessages: Record<GroundingRemoteRefusalCode, string> = {
  grounding_enrollment_required: "This GitHub target is under Grounding enforcement; the task must be enrolled before this operation can run.",
  grounding_finalization_pending: "Another Grounding operation owns this repository; retry after it finishes.",
};
function refusal(error: GroundingRemoteRefusalCode): GroundingRemoteRefusal {
  return { error, status: 409, message: refusalMessages[error] };
}

/**
 * Canonical identity of exactly the repository string a legacy handler sends
 * to GitHub, or null when that string is not one: surrounding whitespace, a
 * dot segment, an escaped or percent-encoded name, or an owner containing
 * '/' may all resolve on GitHub to a repository the guard cannot name, so the
 * caller fails closed on it.
 */
export function exactGithubRepo(raw: string): string | null {
  if (raw.length === 0 || raw !== raw.trim()) return null;
  try { return canonicalGithubRepo(raw); } catch { return null; }
}

/**
 * Ids of every peer-class task: protected or EXTERNAL_V1 cohort, bound, or
 * held. Shared by the merge grouping discovery and the effect-boundary guard,
 * so both read the enrollment and hold tables first and then the tasks by id,
 * never every task.
 */
export const groundingPeerTaskIds = Prisma.sql`ARRAY(
  SELECT "taskId" FROM grounding_cohorts WHERE protected OR mode = 'EXTERNAL_V1'
  UNION SELECT "taskId" FROM grounding_bindings
  UNION SELECT "taskId" FROM grounding_migration_states WHERE held)`;

/**
 * The effect-boundary check a legacy remote handler runs immediately before
 * its GitHub write, on exactly the repository and PR number it sends. A
 * missing scope refuses every target. Otherwise the target is refused with
 * `grounding_enrollment_required` when its repository string is not a
 * canonical identity, when the repository belongs to an enforced project, or
 * when the PR is a peer's: a protected, EXTERNAL_V1, bound or held task whose
 * effective repository or PR URL repository is the target repository and
 * whose own PR number or PR URL number is the target number, or such a task
 * whose repository string is not canonical (so it could be an alias of the
 * target repository) sharing the number. A merge or create is refused the same
 * way when the requesting task is itself such a task, whatever PR number it
 * sends: the router handed it on as unprovisioned, so it became one since.
 * A comment is refused by the same enforced repository and peer PR checks
 * whoever requests it, the requesting task's own stored PR included: an agent
 * can set a task's PR number and repository, so they prove no authorship.
 *
 * A merge or create is refused with `grounding_finalization_pending` when
 * another operation owns the fence of the target repository or of any
 * repository the legacy task write's fence trigger checks for the requesting
 * task (`grounding_github_task_repos`: its effective repository, its stored PR
 * URL repository and the repositories its own active PR-create intents
 * fence), because that task write would then fail on the fence after the
 * GitHub effect. Comments write no task, so they take no fence. Everything is
 * read in one statement, without the trigger's project lock, so the only
 * window before the GitHub call is that one round trip.
 */
export async function groundingRemoteTargetRefusal(db: PrismaClient | Prisma.TransactionClient, scope: GroundingEnforcedScope | undefined, target: GroundingRemoteTarget): Promise<GroundingRemoteRefusal | null> {
  if (!scope) return refusal("grounding_enrollment_required");
  const repo = exactGithubRepo(target.repo);
  if (repo === null) return refusal("grounding_enrollment_required");
  if (scope.repos.has(repo)) return refusal("grounding_enrollment_required");
  const comment = target.kind === "comment";
  const pr = target.prNumber === undefined ? null : String(target.prNumber);
  const fenced = !comment;
  const [row] = await db.$queryRaw<{ requesterPeer: boolean; peer: boolean; fenced: boolean }[]>`
    WITH requester AS (
      SELECT t.id,
        t.id = ANY (${groundingPeerTaskIds}) AS peer,
        ARRAY[coalesce(grounding_github_repo(t."deliverableRepo"), grounding_github_repo(p."githubRepo")),
          grounding_github_pr_repo(t."prUrl")] || grounding_github_intent_repos(t.id) AS repos
      FROM tasks t JOIN projects p ON p.id = t."projectId"
      WHERE t.id = ${target.taskId}
    )
    SELECT
      coalesce(r.peer, false) AS "requesterPeer",
      (${pr}::numeric IS NOT NULL AND EXISTS (
        SELECT 1 FROM tasks t JOIN projects p ON p.id = t."projectId"
        WHERE t.id = ANY (${groundingPeerTaskIds})
          AND (t."prNumber"::numeric = ${pr}::numeric
            OR substring(t."prUrl" from '/pull/([0-9]+)')::numeric = ${pr}::numeric)
          AND (grounding_github_repo(coalesce(t."deliverableRepo", p."githubRepo")) = ${repo}
            OR grounding_github_pr_repo(t."prUrl") = ${repo}
            OR (coalesce(t."deliverableRepo", p."githubRepo") <> '' AND grounding_github_repo(coalesce(t."deliverableRepo", p."githubRepo")) IS NULL)
            OR (t."prUrl" ~* 'github[.]com/[^/]+/[^/]+/pull/' AND grounding_github_pr_repo(t."prUrl") IS NULL)))) AS peer,
      (${fenced} AND (EXISTS (
        SELECT 1 FROM grounding_github_repository_fences WHERE repo = ${repo} AND "ownerId" IS NOT NULL)
        OR EXISTS (
        SELECT 1 FROM grounding_github_repository_fences WHERE repo = ANY (r.repos) AND "ownerId" IS NOT NULL))) AS fenced
    FROM (VALUES (1)) AS statement LEFT JOIN requester r ON true
  `;
  if (!row) return refusal("grounding_enrollment_required");
  if (row.peer) return refusal("grounding_enrollment_required");
  if (comment) return null;
  if (row.requesterPeer) return refusal("grounding_enrollment_required");
  if (row.fenced) return refusal("grounding_finalization_pending");
  return null;
}

/**
 * A pull request create always, and a legacy merge or comment with Grounding
 * configured, goes out with `redirect: "manual"`, and a redirect answer
 * (GitHub's answer for a renamed or transferred repository) is refused instead
 * of followed: following it would send the write to a repository the checks
 * never saw.
 */
export const groundingRedirectRefusal = {
  error: "github_redirect_refused",
  status: 409,
  message: "GitHub redirected this write, so the repository was renamed or transferred, and the write was not re-sent. Update the repository of the project or task to its current name and retry with that owner and repo.",
} as const;
/** Whether a GitHub answer to a write sent with `redirect: "manual"` is a redirect. */
export function isGithubRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

/** The guard an enabled runtime installs for every legacy remote handler. */
export function createGroundingRemoteTargetGuard(deps: { db: PrismaClient; scope: GroundingEnforcedScope | undefined }): GroundingRemoteTargetGuard {
  return async target => {
    const refused = await groundingRemoteTargetRefusal(deps.db, deps.scope, target);
    if (refused) logger.info({ taskId: target.taskId, kind: target.kind, refusal: refused.error }, "grounding remote target refused");
    return refused;
  };
}

/**
 * The guard a legacy handler consults at its effect boundary. The
 * application sets it for every request: the enabled runtime's guard, or null
 * in the unconfigured application, whose legacy handlers then make no guard
 * call at all. A handler mounted without that wiring cannot tell the two
 * apart, so it fails closed: its guard throws before any GitHub call.
 */
export function groundingRemoteGuardFor(c: Context<{ Variables: AppVariables }>): GroundingRemoteTargetGuard | null {
  const guard = c.get("groundingRemoteTargetGuard");
  return guard === undefined ? unwiredRemoteTargetGuard : guard;
}
const unwiredRemoteTargetGuard: GroundingRemoteTargetGuard = async () => { throw new Error("Grounding remote target guard is not wired"); };
