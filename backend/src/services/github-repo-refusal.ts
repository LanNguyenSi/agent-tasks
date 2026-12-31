/**
 * The HTTP answer for a repository link the acting human may not make, shared
 * by the routes that write `Project.githubRepo` or `Task.deliverableRepo`
 * (task create, import and PATCH).
 */
import type { Context } from "hono";
import type { AppVariables } from "../types/hono.js";
import { checkActorRepoAccess } from "./github-repo-access.js";

/**
 * Linking a repository needs the acting human's own GitHub connection to be
 * able to read it. Returns the refusal to send, or null when the repository is
 * readable. Every outcome other than readable refuses. `field` is the request
 * field the refusal of an invalid name names.
 */
export async function githubRepoRefusal(
  c: Context<{ Variables: AppVariables }>,
  userId: string,
  repo: string,
  field: "githubRepo" | "deliverableRepo" = "githubRepo",
): Promise<Response | null> {
  const access = await checkActorRepoAccess(userId, repo);
  switch (access) {
    case "readable":
      return null;
    case "not_connected":
    case "token_invalid":
      return c.json({ error: "github_not_connected", message: "Connect your GitHub account in settings before linking a repository" }, 403);
    case "invalid_name":
      return c.json({ error: "github_repo_invalid", message: `${field} must be owner/repo using letters, digits, '.', '-' or '_', and neither part may be . or ..` }, 400);
    case "unreadable":
      return c.json({ error: "github_repo_unreadable", message: `Your GitHub account cannot read ${repo}` }, 422);
    case "unavailable":
    default:
      // Anything not named above refuses as well.
      return c.json({ error: "github_unavailable", message: `GitHub could not be reached to check access to ${repo}. Try again shortly.` }, 502);
  }
}
