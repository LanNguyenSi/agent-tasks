import { Hono, type Context } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import { Prisma, type Project } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import type { Actor } from "../types/auth.js";
import type { AppVariables } from "../types/hono.js";
import { conflict, forbidden, notFound } from "../middleware/error.js";
import { ensureDefaultBoardForProject } from "../services/board-default.js";
import { riskModifiersSchema, taskTemplateSchema, taskTypeThresholdsSchema } from "../lib/confidence.js";
import {
  hasProjectAccess,
  hasProjectRole,
  isProjectAdmin,
  resolveTeamId,
  resolveTeamIdErrorBody,
  getProjectMembership,
  type ResolveTeamIdResult,
} from "../services/team-access.js";
import { logAuditEvent } from "../services/audit.js";
import { listEligibleActors } from "../services/eligible-actors.js";
import {
  GovernanceMode,
  deriveGovernanceModeFromFlags,
  legacyFlagsFromGovernanceMode,
  resolveGovernanceMode,
} from "../lib/governance-mode.js";
import { resolveEnforcementMode, EnforcementMode } from "../lib/enforcement-mode.js";
import { describeTaskCreation } from "../lib/task-creation-readiness.js";
import { computeEffectiveGates } from "../services/gates/index.js";
import { httpUrl } from "../lib/url-guard.js";
import {
  computeConfidenceTelemetryAggregates,
  CLAIM_EVALUATION_ACTIONS,
} from "../services/confidence-telemetry.js";
import { decryptGithubToken } from "../services/github-token-crypto.js";
import { checkActorRepoAccess } from "../services/github-repo-access.js";
import { mutateGroundingContext } from "../services/grounding-context-mutation.js";
import { GroundingAccessError, unavailable } from "../services/grounding-context.js";
import { deleteProjectWithSafeguards, removeStoredAttachments, type ProjectDeletionResult } from "../services/project-deletion.js";
import { createProjectAsMember, PROJECT_CREATE_RETRY_AFTER_SECONDS } from "../services/member-project-create.js";

function assertNever(value: never): never {
  throw new Error(`Unhandled project deletion refusal: ${String(value)}`);
}

export const projectRouter = new Hono<{ Variables: AppVariables }>();
projectRouter.onError((error, c) => {
  if (error instanceof GroundingAccessError) {
    if (error.code === "not_found") return notFound(c);
    if (error.code === "forbidden") return forbidden(c, "Only team admins can update project settings");
    return conflict(c, "Project settings changed before the request completed");
  }
  throw error;
});

const createProjectSchema = z.object({
  name: z.string().min(1).max(255),
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9-]+$/, "Slug must be lowercase alphanumeric with dashes"),
  description: z.string().optional(),
  teamId: z.guid(),
  githubRepo: z
    .string()
    .regex(/^[^/]+\/[^/]+$/, "GitHub repo format: owner/repo")
    .optional(),
});

const updateProjectSchema = createProjectSchema.partial().omit({ teamId: true, slug: true }).extend({
  taskTemplate: taskTemplateSchema.nullable().optional(),
  confidenceThreshold: z.number().int().min(0).max(100).optional(),
  // M2 (task b8629b99): optional per-task-type override of confidenceThreshold.
  // Unknown taskType keys are rejected (see taskTypeThresholdsSchema); null
  // clears any existing overrides, mirroring taskTemplate's nullable().optional().
  taskTypeThresholds: taskTypeThresholdsSchema,
  // M3 (task 05b5eba8): opt-in risk-modifier points read by
  // resolveTriggeredRiskModifiers. Unknown names, non-integer, out-of-range
  // values and a sum above 100 are rejected (see riskModifiersSchema); null
  // clears the stored config.
  riskModifiers: riskModifiersSchema,
  // scorer-v2 (T5): per-project confidence-gate enforcement level.
  enforcementMode: z.enum(["OFF", "WARN", "BLOCK"]).optional(),
  // Required to flip a project TO `BLOCK` (the gate enforces it; this is not a
  // stored column). Operationalizes "review the shadow report before blocking"
  // — see docs/scorer-v2-enforcement.md.
  acknowledgeShadowReport: z.boolean().optional(),
  governanceMode: z
    .enum(["REQUIRES_DISTINCT_REVIEWER", "AWAITS_CONFIRMATION", "AUTONOMOUS"])
    .optional(),
  /** @deprecated prefer `governanceMode`. Kept for backward compatibility. */
  requireDistinctReviewer: z.boolean().optional(),
  /** @deprecated prefer `governanceMode`. Kept for backward compatibility. */
  soloMode: z.boolean().optional(),
  // Phase 3 of the grounding-hint integration. Default false: the gate
  // reads the evidence ledger from the backend host's filesystem, so it
  // works only when agents share that host; the Docker deployment always
  // sees an empty ledger. A PATCH setting this true answers a warning
  // (grounding_ledger_single_host). See ADR 0013.
  requireGroundingForDebug: z.boolean().optional(),
  // Respec verb (POST /api/tasks/:id/respec). Default false: only the
  // task's own creator may respec it. True relaxes that to any agent with
  // project write access and the tasks:update scope. See routes/tasks.ts.
  allowNonCreatorRespec: z.boolean().optional(),
  // M4 (task fc4f2dc7): opt-in gate for the LLM-advisory "Suggest
  // improvement" rewrite helper (POST /tasks/:id/suggest-rewrite). Default
  // false: an off project gets a 404 on that endpoint and no LLM call is
  // ever made for it. See routes/tasks.ts and services/llm-rewrite.ts.
  aiHelpersEnabled: z.boolean().optional(),
  // Outbound Signal-webhook target. See docs/notification-webhooks.md.
  // Pass an empty string OR null to clear. URL is validated for shape only —
  // we do not probe reachability here; failed deliveries surface in audit.
  notificationWebhookUrl: z
    .union([httpUrl(), z.literal(""), z.null()])
    .optional(),
  // Signing secret. Empty string / null clears. Never echoed in responses.
  notificationWebhookSecret: z
    .union([z.string().min(1).max(255), z.literal(""), z.null()])
    .optional(),
});

/**
 * Strip the webhook secret from API responses and expose a boolean
 * indicating whether one is set. Operators can tell the secret exists
 * (so the UI can show "•••• (set)" with a Replace affordance) without
 * us round-tripping the value.
 */
function redactProject<T extends { notificationWebhookSecret?: string | null }>(
  project: T,
): Omit<T, "notificationWebhookSecret"> & { hasNotificationWebhookSecret: boolean } {
  const { notificationWebhookSecret, ...rest } = project;
  return {
    ...rest,
    hasNotificationWebhookSecret: !!notificationWebhookSecret,
  };
}

/**
 * JSON.stringify with object keys sorted at every level, so two values that
 * differ only in key order compare equal. Arrays keep their order: that
 * ordering is semantic, not cosmetic. Used by the `taskTypeThresholds` audit-change
 * check below: a plain `JSON.stringify` comparison would write a spurious
 * audit entry whenever a caller re-sends the same map with its keys in a
 * different order (review round-2 finding 4).
 */
function canonicalJsonString(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

/**
 * Team-only membership check. Used for routes that genuinely need team
 * scope (project creation, since per-project shares can't bootstrap a
 * project in a team the user is not in). All other reads/writes use
 * `hasProjectAccess` / `isProjectAdmin` from services/team-access.ts so
 * ProjectMember grants are honored.
 */
async function assertTeamMembership(actor: Actor, teamId: string): Promise<boolean> {
  if (actor.type === "agent") {
    return actor.teamId === teamId;
  }
  const membership = await prisma.teamMember.findUnique({
    where: { teamId_userId: { teamId, userId: actor.userId } },
  });
  return !!membership;
}

/**
 * Linking a project to a repository needs the acting human's own GitHub
 * connection to be able to read it. Returns the refusal to send, or null when
 * the repository is readable. Every outcome other than readable refuses.
 */
async function githubRepoRefusal(c: Context<{ Variables: AppVariables }>, userId: string, repo: string): Promise<Response | null> {
  const access = await checkActorRepoAccess(userId, repo);
  switch (access) {
    case "readable":
      return null;
    case "not_connected":
    case "token_invalid":
      return c.json({ error: "github_not_connected", message: "Connect your GitHub account in settings before linking a repository" }, 403);
    case "invalid_name":
      return c.json({ error: "github_repo_invalid", message: "githubRepo must be owner/repo using letters, digits, '.', '-' or '_', and neither part may be . or .." }, 400);
    case "unreadable":
      return c.json({ error: "github_repo_unreadable", message: `Your GitHub account cannot read ${repo}` }, 422);
    case "unavailable":
    default:
      // Anything not named above refuses as well.
      return c.json({ error: "github_unavailable", message: `GitHub could not be reached to check access to ${repo}. Try again shortly.` }, 502);
  }
}

// ── List projects ─────────────────────────────────────────────────────────────

/**
 * Team scope for the two list endpoints. Wraps `resolveTeamId` and turns the
 * human "no_teams" outcome into a shared-only scope (`teamId: null`): a
 * human who has no team but was invited to individual projects still has a
 * meaningful listing. `resolveTeamId` itself stays strict for every other
 * caller. Agents never take the shared-only branch, and every other error
 * (`multiple_teams`, `forbidden`) passes through unchanged.
 */
type ListingScope =
  | { ok: true; teamId: string | null }
  | Extract<ResolveTeamIdResult, { ok: false }>;

async function resolveListingScope(
  actor: Actor,
  requestedTeamId: string | undefined,
): Promise<ListingScope> {
  const resolved = await resolveTeamId(actor, requestedTeamId);
  if (resolved.ok) return resolved;
  if (actor.type === "human" && resolved.code === "no_teams") {
    return { ok: true, teamId: null };
  }
  return resolved;
}

/**
 * Prisma `where` for the listings. Humans see their team's projects (when
 * they have a resolved team) plus every project shared with them; a
 * shared-only scope (`teamId === null`) lists the shared projects alone and
 * never any team's projects. Agents see team-only; a null team for an agent
 * cannot happen (`resolveListingScope` only produces it for humans) and fails
 * closed instead of widening the query.
 */
function listingWhere(actor: Actor, teamId: string | null): Prisma.ProjectWhereInput {
  if (actor.type === "human") {
    const shared = { projectMembers: { some: { userId: actor.userId } } };
    return teamId === null ? shared : { OR: [{ teamId }, shared] };
  }
  if (teamId === null) throw new Error("agent listing requires a resolved team");
  return { teamId };
}

projectRouter.get("/projects", async (c) => {
  const actor = c.get("actor");
  const resolved = await resolveListingScope(actor, c.req.query("teamId"));
  if (!resolved.ok) {
    return c.json(
      resolveTeamIdErrorBody(resolved),
      resolved.status,
    );
  }

  // Humans see team projects PLUS any project they have a per-project
  // grant on (shared via invite from another team). Agents see team-only;
  // their per-project access is exercised through specific project IDs,
  // not through this listing.
  const projects = await prisma.project.findMany({
    where: listingWhere(actor, resolved.teamId),
    orderBy: { createdAt: "desc" },
  });

  // Annotate each project with `accessSource` so the UI can mark shared
  // projects. For agents this is always "team" by construction.
  // `redactProject` strips notificationWebhookSecret and replaces it with
  // a boolean — secrets never round-trip on read paths.
  const projectsAnnotated =
    actor.type === "human"
      ? projects.map((p) =>
          redactProject({
            ...p,
            accessSource: p.teamId === resolved.teamId ? "team" : "project",
          }),
        )
      : projects.map((p) => redactProject({ ...p, accessSource: "team" as const }));

  return c.json({ projects: projectsAnnotated });
});

// ── List token-available projects (agent-friendly) ──────────────────────────

projectRouter.get("/projects/available", async (c) => {
  const actor = c.get("actor");
  const resolved = await resolveListingScope(actor, c.req.query("teamId"));
  if (!resolved.ok) {
    return c.json(
      resolveTeamIdErrorBody(resolved),
      resolved.status,
    );
  }

  // Same access expansion as `/projects`: humans see team projects plus
  // shared projects.
  const projects = await prisma.project.findMany({
    where: listingWhere(actor, resolved.teamId),
    orderBy: { name: "asc" },
    select: {
      id: true,
      teamId: true,
      name: true,
      slug: true,
      description: true,
      githubRepo: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return c.json({
    projects: projects.map((project) => ({
      ...project,
      displayName: `${project.name} (${project.slug})`,
      accessSource:
        actor.type === "human" && project.teamId !== resolved.teamId
          ? ("project" as const)
          : ("team" as const),
    })),
  });
});

// ── Get project by slug ──────────────────────────────────────────────────────

projectRouter.get("/projects/by-slug/:slug", async (c) => {
  const actor = c.get("actor");
  const slug = c.req.param("slug");

  const resolved = await resolveTeamId(actor, c.req.query("teamId"));
  if (!resolved.ok) {
    return c.json(
      resolveTeamIdErrorBody(resolved),
      resolved.status,
    );
  }
  const teamId = resolved.teamId;

  const project = await prisma.project.findUnique({
    where: { teamId_slug: { teamId, slug } },
  });

  if (!project) return notFound(c);

  // Mirror GET /projects/:id so the `projects_get` verb returns the same shape
  // for slug lookups: the gate map plus the task-creation readiness block.
  return c.json({
    project: redactProject(project),
    effectiveGates: computeEffectiveGates(project),
    taskCreation: describeTaskCreation(project),
  });
});

// ── Create project ────────────────────────────────────────────────────────────

const PROJECT_SLUG_TAKEN_BODY = { error: "conflict", message: "Project slug already exists in this team" } as const;

projectRouter.post("/projects", zValidate("json", createProjectSchema), async (c) => {
  const actor = c.get("actor");
  const body = c.req.valid("json");

  // Only humans can create projects
  if (actor.type === "agent") {
    return forbidden(c, "Agents cannot create projects");
  }

  if (!(await assertTeamMembership(actor, body.teamId))) {
    return forbidden(c, "Access denied to this team");
  }

  if (body.githubRepo !== undefined) {
    const refusal = await githubRepoRefusal(c, actor.userId, body.githubRepo);
    if (refusal) return refusal;
  }

  // Check slug uniqueness within team
  const existing = await prisma.project.findUnique({
    where: { teamId_slug: { teamId: body.teamId, slug: body.slug } },
  });
  if (existing) return c.json(PROJECT_SLUG_TAKEN_BODY, 409);

  // Written with the creator's team row locked and read again: a creator who
  // was removed in the meantime makes no project (see
  // services/member-project-create.ts).
  const created = await createProjectAsMember(actor.userId, {
    teamId: body.teamId,
    name: body.name,
    slug: body.slug,
    description: body.description,
    githubRepo: body.githubRepo,
  });
  if (!created.ok) {
    if (created.reason === "not_member") return forbidden(c, "Access denied to this team");
    // A concurrent create took the slug after the check above: the same answer.
    if (created.reason === "slug_taken") return c.json(PROJECT_SLUG_TAKEN_BODY, 409);
    c.header("Retry-After", String(PROJECT_CREATE_RETRY_AFTER_SECONDS));
    return c.json(
      {
        error: "conflict",
        message: "The team's members are being changed right now. Try again in a moment.",
        retryAfterSeconds: PROJECT_CREATE_RETRY_AFTER_SECONDS,
      },
      409,
    );
  }
  const project = created.project;

  await ensureDefaultBoardForProject(project.id);

  return c.json({ project: redactProject(project) }, 201);
});

// ── Get project ───────────────────────────────────────────────────────────────

projectRouter.get("/projects/:id", async (c) => {
  const actor = c.get("actor");
  const project = await prisma.project.findUnique({
    where: { id: c.req.param("id") },
  });

  if (!project) return notFound(c);

  const membership = await getProjectMembership(actor, project.id);
  if (!membership) {
    return forbidden(c, "Access denied");
  }

  // `effectiveGates` is a per-project projection of the gate registry:
  // for each registered gate, whether it would evaluate on this project
  // and why. Lets clients (agents, UI, external integrations) learn the
  // invariant surface BEFORE tripping a 4xx. See services/gates/.
  // `accessRole` is additive alongside `accessSource`: it lets the frontend
  // gate admin-only controls (e.g. the claim admin-release action) for
  // per-project-only PROJECT_ADMINs, who hold no team-level role and are
  // otherwise invisible to GET /teams. `membership` is guaranteed non-null
  // here (the forbidden check above already returned), but role itself can
  // be null for the agent-via-team case — pass it through as-is rather than
  // coercing, so the frontend can distinguish "no role info" from a role.
  //
  // `accessRole` is the team role when the caller has one (team first), so a
  // team HUMAN_MEMBER or REVIEWER who also holds PROJECT_ADMIN reports
  // `HUMAN_MEMBER` and the admin grant is hidden. `canAdmin` is the
  // authoritative admin answer: it calls `isProjectAdmin`, the exact check the
  // workflow, force-transition, invite and project-settings write routes
  // enforce, so the frontend's admin controls agree with what the backend
  // will accept. False for agents (the admin tier is human-only).
  const canAdmin = await isProjectAdmin(actor, project.id);
  return c.json({
    project: redactProject({
      ...project,
      accessSource: membership.source,
      accessRole: membership.role,
      canAdmin,
    }),
    effectiveGates: computeEffectiveGates(project),
    taskCreation: describeTaskCreation(project),
  });
});

// Dedicated discovery endpoint — same data as `GET /projects/:id` but
// without the project payload, for clients that only need the gate map.
projectRouter.get("/projects/:id/effective-gates", async (c) => {
  const actor = c.get("actor");
  const project = await prisma.project.findUnique({
    where: { id: c.req.param("id") },
    select: {
      teamId: true,
      githubRepo: true,
      governanceMode: true,
      soloMode: true,
      requireDistinctReviewer: true,
      // Task-creation readiness — lets an agent learn, before composing a task,
      // whether template mode is on and which structured fields are required.
      taskTemplate: true,
      enforcementMode: true,
      confidenceThreshold: true,
      // M2 (task f186b88b): describeTaskCreation's per-type
      // taskTypeThresholds summary needs this key; without it every type
      // falls back silently to the project/global layer on THIS endpoint,
      // and an agent calling projects_get_effective_gates never sees a
      // per-type override before creating the task.
      taskTypeThresholds: true,
    },
  });

  if (!project) return notFound(c);

  if (!(await hasProjectAccess(actor, c.req.param("id")))) {
    return forbidden(c, "Access denied");
  }

  return c.json({
    effectiveGates: computeEffectiveGates(project),
    taskCreation: describeTaskCreation(project),
  });
});

// Who may hold a claim on this project: the candidate list for the admin claim
// reassignment (POST /tasks/:id/admin-reassign, which validates its target
// against this same set). Humans are the project's non-viewer members plus the
// owning team's members; agents are the owning team's live tokens. Human
// project admins only: it enumerates every member and token name of the
// project, which an agent token or a plain member has no business reading.
projectRouter.get("/projects/:id/eligible-actors", async (c) => {
  const actor = c.get("actor");
  const projectId = c.req.param("id");

  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) return notFound(c);

  if (actor.type !== "human" || !(await isProjectAdmin(actor, projectId))) {
    return forbidden(c, "Only project admins can list eligible claim holders");
  }

  const eligible = await listEligibleActors(projectId);
  if (!eligible) return notFound(c);

  return c.json(eligible);
});

// ── Calibration telemetry (M5, task 698eeb01) ───────────────────────────────
//
// Read-only. Surfaces the four signals collected by task_finish's snapshot
// hook (services/confidence-telemetry.ts) so a future, deliberately
// SEPARATE milestone can calibrate confidence-gate weights against real
// outcomes — nothing here or anywhere in this milestone auto-adjusts a
// threshold, a weight, or riskModifiers. See that module's header comment
// for the full signal-to-field mapping and the known "no audit row for a
// human/OFF-mode claim" gap in scoreAtClaim coverage.
const CONFIDENCE_TELEMETRY_PERIOD_DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;
type ConfidenceTelemetryPeriod = keyof typeof CONFIDENCE_TELEMETRY_PERIOD_DAYS;

function isConfidenceTelemetryPeriod(value: string): value is ConfidenceTelemetryPeriod {
  return Object.prototype.hasOwnProperty.call(CONFIDENCE_TELEMETRY_PERIOD_DAYS, value);
}

projectRouter.get("/projects/:id/telemetry/confidence", async (c) => {
  const actor = c.get("actor");
  const projectId = c.req.param("id");

  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) return notFound(c);

  if (!(await hasProjectAccess(actor, projectId))) {
    return forbidden(c, "Access denied");
  }

  const periodParam = c.req.query("period") ?? "30d";
  if (!isConfidenceTelemetryPeriod(periodParam)) {
    return c.json(
      {
        error: "bad_request",
        message: `period must be one of: ${Object.keys(CONFIDENCE_TELEMETRY_PERIOD_DAYS).join(", ")}`,
      },
      400,
    );
  }
  const period = periodParam;
  const periodStart = new Date(
    Date.now() - CONFIDENCE_TELEMETRY_PERIOD_DAYS[period] * 24 * 60 * 60 * 1000,
  );

  const [rows, claimEvents] = await Promise.all([
    // `updatedAt` — a row is touched by every bounce-back and by the terminal
    // snapshot, so filtering on it keeps the window focused on tasks with
    // telemetry ACTIVITY in the period, not merely ones created before it.
    prisma.confidenceTelemetry.findMany({
      where: { projectId, updatedAt: { gte: periodStart } },
      select: { scoreAtClaim: true, finalStatus: true, finalDisposition: true, bounceBackCount: true, clarificationCount: true },
    }),
    prisma.auditLog.findMany({
      where: {
        projectId,
        action: { in: [...CLAIM_EVALUATION_ACTIONS] },
        createdAt: { gte: periodStart },
      },
      select: { action: true, createdAt: true },
    }),
  ]);

  return c.json({
    period,
    periodStart: periodStart.toISOString(),
    aggregates: computeConfidenceTelemetryAggregates(rows, claimEvents),
  });
});

// ── Update project ────────────────────────────────────────────────────────────

type ProjectPatch = z.infer<typeof updateProjectSchema>;

function projectPatchData(body: ProjectPatch, project: Project): Prisma.ProjectUpdateInput {
  const { taskTemplate, taskTypeThresholds, riskModifiers, notificationWebhookUrl, notificationWebhookSecret, acknowledgeShadowReport: _ack, ...rest } = body;
  const data: Prisma.ProjectUpdateInput = { ...rest };
  if (taskTemplate !== undefined) data.taskTemplate = taskTemplate === null ? Prisma.JsonNull : taskTemplate;
  if (taskTypeThresholds !== undefined) data.taskTypeThresholds = taskTypeThresholds === null ? Prisma.JsonNull : taskTypeThresholds;
  if (riskModifiers !== undefined) data.riskModifiers = riskModifiers === null ? Prisma.JsonNull : riskModifiers;
  if (notificationWebhookUrl !== undefined) data.notificationWebhookUrl = notificationWebhookUrl === "" ? null : notificationWebhookUrl;
  if (notificationWebhookSecret !== undefined) data.notificationWebhookSecret = notificationWebhookSecret === "" ? null : notificationWebhookSecret;
  if (body.governanceMode !== undefined) {
    const mode = body.governanceMode as GovernanceMode;
    const legacy = legacyFlagsFromGovernanceMode(mode);
    data.governanceMode = mode;
    data.soloMode = legacy.soloMode;
    data.requireDistinctReviewer = legacy.requireDistinctReviewer;
  } else if (body.soloMode !== undefined || body.requireDistinctReviewer !== undefined) {
    data.governanceMode = deriveGovernanceModeFromFlags({
      soloMode: body.soloMode ?? project.soloMode,
      requireDistinctReviewer: body.requireDistinctReviewer ?? project.requireDistinctReviewer,
    });
  }
  return data;
}

/** Fields included in a signed context or consulted by its completion gates. */
function projectPatchChangesGroundingContext(before: Project, after: Project): boolean {
  return before.githubRepo !== after.githubRepo ||
    before.requireGroundingForDebug !== after.requireGroundingForDebug ||
    canonicalJsonString(before.taskTemplate) !== canonicalJsonString(after.taskTemplate) ||
    resolveGovernanceMode(before) !== resolveGovernanceMode(after);
}

function projectPatchAuditChanges(body: ProjectPatch, project: Project): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  if (body.requireDistinctReviewer !== undefined && body.requireDistinctReviewer !== project.requireDistinctReviewer) changes.requireDistinctReviewer = { from: project.requireDistinctReviewer, to: body.requireDistinctReviewer };
  if (body.confidenceThreshold !== undefined && body.confidenceThreshold !== project.confidenceThreshold) changes.confidenceThreshold = { from: project.confidenceThreshold, to: body.confidenceThreshold };
  if (body.taskTypeThresholds !== undefined && canonicalJsonString(body.taskTypeThresholds) !== canonicalJsonString(project.taskTypeThresholds)) changes.taskTypeThresholds = { from: project.taskTypeThresholds, to: body.taskTypeThresholds };
  if (body.riskModifiers !== undefined && canonicalJsonString(body.riskModifiers) !== canonicalJsonString(project.riskModifiers)) changes.riskModifiers = { from: project.riskModifiers, to: body.riskModifiers };
  if (body.enforcementMode !== undefined && body.enforcementMode !== project.enforcementMode) changes.enforcementMode = { from: project.enforcementMode, to: body.enforcementMode };
  if (body.soloMode !== undefined && body.soloMode !== project.soloMode) changes.soloMode = { from: project.soloMode, to: body.soloMode };
  if (body.governanceMode !== undefined && body.governanceMode !== project.governanceMode) changes.governanceMode = { from: project.governanceMode, to: body.governanceMode };
  if (body.requireGroundingForDebug !== undefined && body.requireGroundingForDebug !== project.requireGroundingForDebug) changes.requireGroundingForDebug = { from: project.requireGroundingForDebug, to: body.requireGroundingForDebug };
  if (body.allowNonCreatorRespec !== undefined && body.allowNonCreatorRespec !== project.allowNonCreatorRespec) changes.allowNonCreatorRespec = { from: project.allowNonCreatorRespec, to: body.allowNonCreatorRespec };
  if (body.aiHelpersEnabled !== undefined && body.aiHelpersEnabled !== project.aiHelpersEnabled) changes.aiHelpersEnabled = { from: project.aiHelpersEnabled, to: body.aiHelpersEnabled };
  if (body.notificationWebhookUrl !== undefined) {
    const nextUrl = body.notificationWebhookUrl === "" ? null : body.notificationWebhookUrl;
    if (nextUrl !== project.notificationWebhookUrl) changes.notificationWebhookUrl = { from: project.notificationWebhookUrl, to: nextUrl };
  }
  if (body.notificationWebhookSecret !== undefined) {
    const had = !!project.notificationWebhookSecret;
    const has = body.notificationWebhookSecret !== "" && body.notificationWebhookSecret !== null;
    if (had !== has || (had && has && body.notificationWebhookSecret !== project.notificationWebhookSecret)) changes.notificationWebhookSecret = { from: had ? "set" : "unset", to: has ? "set" : "unset" };
  }
  return changes;
}

async function lockProjectAdminGrants(db: Prisma.TransactionClient, actor: Extract<Actor, { type: "human" }>, project: Project) {
  // The Serializable snapshot starts before a queued parent lock is granted.
  // Locking membership rows makes a concurrent revocation retry that snapshot,
  // and holds the authorization used below until this mutation commits.
  await db.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${project.teamId} AND "userId" = ${actor.userId} FOR SHARE`;
  await db.$queryRaw`SELECT id FROM project_members WHERE "projectId" = ${project.id} AND "userId" = ${actor.userId} FOR SHARE`;
}

// ADR 0013 deployment limit, stated in the PATCH answer so an operator who
// flips the flag on the wrong deployment learns it from the response.
const GROUNDING_LEDGER_SINGLE_HOST_WARNING = {
  code: "grounding_ledger_single_host",
  message:
    "The grounding finish gate reads the evidence ledger from the backend host's filesystem, so it works only when the agents run on that same host. The Docker deployment mounts no ledger volume: the backend always sees an empty ledger, and every debug-flavored finish there answers 409 grounding_required. See docs/adr/0013-grounding-finish-gate.md.",
};

projectRouter.patch("/projects/:id", zValidate("json", updateProjectSchema), async (c) => {
  const actor = c.get("actor");
  if (actor.type === "agent") return forbidden(c, "Agents cannot update projects");
  const body = c.req.valid("json");
  const projectId = c.req.param("id");
  let freshProject: Project | undefined;

  // Changing the linked repository needs the actor's own GitHub connection to
  // read the new one. The role check comes first so a non-admin triggers no
  // request, and the request runs here, outside the transaction that holds the
  // project locks. The transaction below authorizes again and refuses with 409
  // when the stored link is no longer the one this check saw, whatever the
  // body carries. Existing links are not re-checked: only a changed value is.
  let stored: Project | null = null;
  if (body.githubRepo !== undefined) {
    stored = await prisma.project.findUnique({ where: { id: projectId } });
    if (!stored) return notFound(c);
    if (!await hasProjectRole(actor, stored.id, "ADMIN")) return forbidden(c, "Only team admins can update project settings");
    if (body.githubRepo !== stored.githubRepo) {
      const refusal = await githubRepoRefusal(c, actor.userId, body.githubRepo);
      if (refusal) return refusal;
    }
  }

  const result = await mutateGroundingContext(prisma, {
    projectIds: [projectId],
    audit: { actor, reason: "project_patch_grounding_context" },
    selectAndAuthorize: async db => {
      freshProject = await db.project.findUnique({ where: { id: projectId } }) ?? undefined;
      if (!freshProject) throw new GroundingAccessError("not_found", 404);
      await lockProjectAdminGrants(db, actor, freshProject);
      if (!await hasProjectRole(actor, freshProject.id, "ADMIN", db)) throw new GroundingAccessError("forbidden", 403);
      if (stored && freshProject.githubRepo !== stored.githubRepo) throw new GroundingAccessError("precondition_failed", 409);
      return (await db.task.findMany({ where: { projectId }, select: { id: true } })).map(task => task.id);
    },
    mutate: async db => {
      const project = freshProject;
      if (!project) throw new GroundingAccessError("not_found", 404);
      if (body.enforcementMode === "BLOCK" && resolveEnforcementMode(project) !== EnforcementMode.BLOCK && body.acknowledgeShadowReport !== true) {
        return { updated: project, changes: {}, groundingChanged: false, unacknowledged: true };
      }
      const updated = await db.project.update({ where: { id: project.id }, data: projectPatchData(body, project) });
      return { updated, changes: projectPatchAuditChanges(body, project), groundingChanged: projectPatchChangesGroundingContext(project, updated), unacknowledged: false };
    },
    didMutate: result => result.groundingChanged,
  });

  if (result.unacknowledged) {
    return c.json({ error: "shadow_report_unacknowledged", message: "Flipping enforcementMode to BLOCK requires acknowledgeShadowReport=true. Review the project's shadow report first (npm run shadow:report), then re-send with the acknowledgement. See docs/scorer-v2-enforcement.md." }, 400);
  }
  if (Object.keys(result.changes).length > 0) {
    void logAuditEvent({ action: "project.updated", actorId: actor.userId, projectId, payload: { changes: result.changes } });
  }
  // Computed from the request body, not the stored value: the flag was
  // already persisted above, and a refused PATCH never reaches this point.
  if (body.requireGroundingForDebug === true) {
    return c.json({ project: redactProject(result.updated), warnings: [GROUNDING_LEDGER_SINGLE_HOST_WARNING] });
  }
  return c.json({ project: redactProject(result.updated) });
});

// ── Delete project ────────────────────────────────────────────────────────────

projectRouter.delete("/projects/:id", async (c) => {
  const actor = c.get("actor");

  if (actor.type === "agent") {
    return forbidden(c, "Agents cannot delete projects");
  }

  const projectId = c.req.param("id");
  let result: ProjectDeletionResult;
  try {
    result = await deleteProjectWithSafeguards(prisma, projectId, {
      admit: async (db, project) => {
        await lockProjectAdminGrants(db, actor, project);
        if (!await hasProjectRole(actor, project.id, "ADMIN", db)) throw new GroundingAccessError("forbidden", 403);
        return true;
      },
    });
  } catch (error) {
    if (error instanceof GroundingAccessError && error.code === "forbidden") return forbidden(c, "Only project admins can delete projects");
    throw error;
  }
  if (!result.ok) {
    switch (result.reason) {
      case "not_found": return notFound(c);
      case "reservation_pending": return c.json({ error: "grounding_finalization_pending" }, 409);
      case "retained": return c.json({ error: "grounding_history_retained" }, 409);
      // A repository fence refusal: the grounding transaction's own
      // "verification unavailable" error, as before the service existed.
      case "fenced": return unavailable();
      // This route passes no `admit` hook that returns false.
      case "not_eligible": return unavailable();
      default: return assertNever(result.reason);
    }
  }
  await removeStoredAttachments(result.attachmentUrls);

  return c.json({ success: true });
});

// ── GitHub sync trigger (placeholder for Wave 3) ─────────────────────────────

projectRouter.post("/projects/:id/sync", async (c) => {
  const actor = c.get("actor");

  if (actor.type === "agent") {
    return forbidden(c, "Agents cannot trigger project sync");
  }

  const project = await prisma.project.findUnique({ where: { id: c.req.param("id") } });
  if (!project) return notFound(c);

  if (!(await hasProjectAccess(actor, project.id))) {
    return forbidden(c, "Access denied");
  }

  if (!project.githubRepo) {
    return c.json({ error: "bad_request", message: "Project has no GitHub repository configured" }, 400);
  }

  const user = await prisma.user.findUnique({ where: { id: actor.userId } });
  // An unreadable stored token counts as not connected, like `/auth/me` reports.
  if (!decryptGithubToken(user?.githubAccessToken)) {
    return c.json(
      { error: "forbidden", message: "Connect your GitHub account in settings before syncing" },
      403,
    );
  }

  const updated = await prisma.project.update({
    where: { id: project.id },
    data: { githubSyncAt: new Date() },
  });

  await ensureDefaultBoardForProject(updated.id);

  return c.json({ project: redactProject(updated), message: "Sync initiated (Wave 3: full implementation)" });
});
