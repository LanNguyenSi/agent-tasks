import type {
  TemplateData,
  TaskType,
  TaskTypeThresholds,
  QualityFinding,
  ThresholdSource,
  TaskQualitySubscores,
} from "./confidence";

// TemplateData is owned by ./confidence (the scorer is its primary consumer);
// re-export it so existing `import { TemplateData } from "../lib/api"`
// call-sites keep working without a duplicated definition.
export type { TemplateData };

const BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface User {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
  githubConnected: boolean;
  allowAgentPrCreate: boolean;
  allowAgentPrMerge: boolean;
  allowAgentPrComment: boolean;
}

export interface TemplatePreset {
  name: string;
  description?: string;
  goal?: string;
  acceptanceCriteria?: string;
  context?: string;
  constraints?: string;
  // scorer-v2 executability fields (1:1 with the backend templatePresetSchema).
  scope?: string;
  outOfScope?: string;
  dependencies?: string;
  risk?: string;
  agentPrompt?: string;
  taskType?: TaskType;
}

export interface TaskTemplate {
  fields: {
    goal: boolean;
    acceptanceCriteria: boolean;
    context: boolean;
    constraints: boolean;
    // scorer-v2 executability fields. Optional: rows predating the schema
    // widening (T2) have no value for these keys, so a project that never
    // enabled them reads `undefined` (falsy → editor gated off).
    scope?: boolean;
    outOfScope?: boolean;
    dependencies?: boolean;
    risk?: boolean;
    agentPrompt?: boolean;
  };
  presets?: TemplatePreset[];
}

/**
 * Confidence-gate enforcement mode (scorer-v2, T5; see backend
 * lib/enforcement-mode.ts, the source of truth for this value):
 *   - `OFF`   — advisory only, agents are never blocked.
 *   - `WARN`  — advisory + shadow-logged, never blocks (the rollout default).
 *   - `BLOCK` — a below-threshold or keystone-violating claim is rejected.
 */
export type EnforcementMode = "OFF" | "WARN" | "BLOCK";

export interface Project {
  id: string;
  teamId: string;
  name: string;
  slug: string;
  description: string | null;
  githubRepo: string | null;
  githubSyncAt: string | null;
  taskTemplate: TaskTemplate | null;
  confidenceThreshold: number;
  /** M2 (task b8629b99): optional per-task-type override of confidenceThreshold.
   *  Resolution order (see `resolveEffectiveThreshold` in ./confidence):
   *  taskTypeThresholds[EXPLICIT templateData.taskType] -> confidenceThreshold
   *  -> global default (60). Any subset of the six taskType keys; null/undefined
   *  when the project never set an override. */
  taskTypeThresholds?: TaskTypeThresholds | null;
  /** M2 (task a9dc7e58): raw DB column, `null` for rows predating the
   *  column and `undefined` on API responses that predate this field.
   *  The backend treats both as the `WARN` rollout default (never blocks) —
   *  callers that render enforcement-dependent copy should do the same
   *  rather than defaulting to the blocking `BLOCK` wording. */
  enforcementMode?: EnforcementMode | null;
  /** @deprecated prefer governanceMode. Derived from governanceMode server-side through the deprecation window. */
  requireDistinctReviewer: boolean;
  /** @deprecated prefer governanceMode. Derived from governanceMode server-side through the deprecation window. */
  soloMode: boolean;
  /** Null only for rows predating the migration; the server derives from legacy flags at read time. Prefer reading this over the old flags. */
  governanceMode: "REQUIRES_DISTINCT_REVIEWER" | "AWAITS_CONFIRMATION" | "AUTONOMOUS" | null;
  /** Outbound webhook target for Signal push-delivery; see docs/notification-webhooks.md. Null when push delivery is off (poll-only). */
  notificationWebhookUrl: string | null;
  /** True iff a signing secret is configured. The raw secret is never returned by the API — PATCH with a new value to rotate. */
  hasNotificationWebhookSecret: boolean;
  /** When true, any agent with project write access may respec an open task it did not create (POST /tasks/:id/respec). Optional because older API responses may omit it; treat `undefined` as `false`. */
  allowNonCreatorRespec?: boolean;
  createdAt: string;
  /** Source of the user's access to this project. `"team"` means the
   * project is in a team the user is a member of; `"project"` means
   * access is granted via a per-project share (ProjectMember row).
   * Optional because some legacy API responses may omit it; treat
   * `undefined` as `"team"` for backward-compatibility. */
  accessSource?: "team" | "project";
  /** The caller's role on this project: team role (e.g. `"ADMIN"`) when
   * `accessSource` is `"team"`, or a `ProjectMemberRole` (e.g.
   * `"PROJECT_ADMIN"`) when access comes from a per-project share. Only
   * returned by `GET /projects/:id` (not the list endpoint) — `null` when
   * the role itself is unset, `undefined` on responses that predate this
   * field. The team role wins when the caller has one, so a team
   * `HUMAN_MEMBER` who also holds `PROJECT_ADMIN` reports `HUMAN_MEMBER`:
   * do NOT infer admin-ness from this field, read `canAdmin` (see
   * `projectCanAdmin`). */
  accessRole?: string | null;
  /** Whether the caller passes the backend's project-admin check (team
   * `ADMIN` or per-project `PROJECT_ADMIN`, the gate every workflow, force-
   * transition, invite and project-settings write route enforces). Unlike
   * `accessRole` it also sees a `PROJECT_ADMIN` grant held by a team member.
   * Only returned by `GET /projects/:id`; `undefined` on responses from a
   * backend that predates the field (see `projectCanAdmin` for the fallback). */
  canAdmin?: boolean;
  /** M4 (task fc4f2dc7): opt-in gate for the LLM-advisory "Suggest
   *  improvement" rewrite helper (POST /tasks/:id/suggest-rewrite).
   *  Default false server-side; `undefined` on API responses that predate
   *  this field is treated the same as `false` by every caller. */
  aiHelpersEnabled?: boolean;
}

/** Whether a project `accessRole` (from GET /projects/:id) is an admin role:
 * a team `ADMIN` or a per-project `PROJECT_ADMIN`; anything else
 * (HUMAN_MEMBER / REVIEWER / CONTRIBUTOR / VIEWER / null / undefined) is not.
 * It cannot see a `PROJECT_ADMIN` grant behind a team role, so UI gates call
 * `projectCanAdmin`, which prefers the server's `canAdmin` and uses this only
 * as the fallback for responses that lack it. */
export function isProjectAdminRole(accessRole: string | null | undefined): boolean {
  return accessRole === "ADMIN" || accessRole === "PROJECT_ADMIN";
}

/** Whether the caller is a project admin: the single source of truth for
 * gating the admin status-override, claim-release and workflow-editor
 * controls. `canAdmin` from `GET /projects/:id` wins whenever the backend sent
 * a boolean, because `accessRole` alone hides a `PROJECT_ADMIN` grant held by
 * a team member. A project without a boolean `canAdmin` (a backend that
 * predates the field, or a project object that did not come from that
 * endpoint) falls back to `isProjectAdminRole(project.accessRole)`. */
export function projectCanAdmin(
  project: Pick<Project, "canAdmin" | "accessRole"> | null | undefined,
): boolean {
  if (typeof project?.canAdmin === "boolean") return project.canAdmin;
  return isProjectAdminRole(project?.accessRole);
}

/** Whether a project `accessRole` grants write access to task fields: the
 * frontend mirror of the backend's `requireProjectWrite` gate
 * (backend/src/services/team-access.ts). Every team role (ADMIN /
 * HUMAN_MEMBER / REVIEWER) is write-capable there; on a per-project share
 * only PROJECT_ADMIN / PROJECT_CONTRIBUTOR write (PROJECT_VIEWER is
 * read-only). Deliberately an allow-list rather than "anything that isn't
 * PROJECT_VIEWER": the backend itself fails closed the same way (an
 * unrecognized per-project role falls through `getUserRoleInProject` to
 * neither PROJECT_ADMIN nor PROJECT_CONTRIBUTOR and is rejected), so a
 * future read-only role added to the vocabulary is excluded here too by
 * default instead of silently becoming write-capable. `null`/`undefined`
 * (role unset, or a response that predates the field) is not write-capable
 * either, same fail-closed default as `isProjectAdminRole`. */
const PROJECT_WRITE_ROLES = new Set([
  "ADMIN",
  "HUMAN_MEMBER",
  "REVIEWER",
  "PROJECT_ADMIN",
  "PROJECT_CONTRIBUTOR",
]);

export function isProjectWriteRole(accessRole: string | null | undefined): boolean {
  return accessRole != null && PROJECT_WRITE_ROLES.has(accessRole);
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string | null;
  status: string;
  priority: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  templateData: TemplateData | null;
  claimedByUserId: string | null;
  claimedByAgentId: string | null;
  claimedAt: string | null;
  dueAt: string | null;
  branchName: string | null;
  prUrl: string | null;
  prNumber: number | null;
  result: string | null;
  externalRef: string | null;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  attachments: TaskAttachment[];
  artifacts?: TaskArtifactMeta[];
  comments?: Comment[];
  claimedByUser?: {
    id: string;
    login: string;
    name: string | null;
    avatarUrl: string | null;
  } | null;
  claimedByAgent?: {
    id: string;
    name: string;
  } | null;
  /** The review claim: set while the task is under review and someone has
   * claimed the reviewer slot (mirrors claimedBy* for the work claim). The
   * backend's task-fetch `include` now joins the resolved
   * `reviewClaimedByUser` / `reviewClaimedByAgent` object (symmetric with the
   * work claim), so the resolved name is normally present; the UI keeps a
   * truncated-id fallback for responses that predate or omit the include. */
  reviewClaimedByUserId?: string | null;
  reviewClaimedByAgentId?: string | null;
  reviewClaimedByUser?: {
    id: string;
    login: string;
    name: string | null;
    avatarUrl: string | null;
  } | null;
  reviewClaimedByAgent?: {
    id: string;
    name: string;
  } | null;
  blockedBy?: { id: string; title: string; status: string }[];
  blocks?: { id: string; title: string; status: string }[];
  /** Server-computed: whether the task sits in a review-like state of ITS
   * effective workflow (task-pinned, else project default). Carried by the
   * single-task routes the task detail view reads (GET /tasks/:id and the
   * mutation responses); absent on list payloads. */
  inReviewState?: boolean;
}

export interface Comment {
  id: string;
  taskId: string;
  content: string;
  createdAt: string;
  authorUser?: {
    id: string;
    login: string;
    name: string | null;
    avatarUrl: string | null;
  } | null;
  authorAgent?: {
    id: string;
    name: string;
  } | null;
}

export interface TaskAttachment {
  id: string;
  taskId: string;
  name: string;
  // Uploaded files: /uploads/<uuid>.<ext>. URL pointers: an external http(s) URL.
  url: string;
  mimeType: string | null;
  sizeBytes: number;
  type: "IMAGE" | "DOCUMENT";
  createdByUserId: string | null;
  createdByUser?: { id: string; login: string; name: string | null; avatarUrl: string | null } | null;
  createdAt: string;
}

export type TaskArtifactType =
  | "build_log"
  | "test_report"
  | "generated_code"
  | "coverage"
  | "diff"
  | "other";

export interface TaskArtifactMeta {
  id: string;
  taskId: string;
  type: TaskArtifactType;
  name: string;
  description: string | null;
  url: string | null;
  mimeType: string | null;
  sizeBytes: number;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  createdAt: string;
  createdByUser?: {
    id: string;
    login: string;
    name: string | null;
    avatarUrl: string | null;
  } | null;
  createdByAgent?: { id: string; name: string } | null;
}

export interface TaskArtifact extends TaskArtifactMeta {
  content: string | null;
}

export interface Team {
  id: string;
  name: string;
  slug: string;
  role?: string;
  memberCount?: number;
  projectCount?: number;
  createdAt: string;
}

export interface AuditLog {
  id: string;
  action: string;
  actorId: string | null;
  taskId: string | null;
  projectId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ApiError {
  error: string;
  message: string;
}

/** One failed workflow-transition precondition, as returned in the 422
 * `precondition_failed` body from `POST /tasks/:id/transition`. */
export interface TransitionRuleFailure {
  rule: string;
  message: string;
  error?: string;
}

// ── Core request ──────────────────────────────────────────────────────────────

/**
 * Error class that preserves the structured `error` code returned by
 * the backend. The previous shape (`new Error(err.message)`) dropped
 * the code on the floor, forcing callers to string-match on the
 * human-readable message — brittle and i18n-unfriendly. Callers can
 * now branch on `e instanceof ApiRequestError && e.code === "..."`.
 *
 * `failed` and `canForce` are populated only for the `precondition_failed`
 * 422 shape returned by the transition endpoint (see docs/workflow-preconditions.md);
 * every other error response leaves them `undefined`, so existing callers
 * that only read `.code` / `.message` / `.status` are unaffected.
 */
export class ApiRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly failed?: TransitionRuleFailure[];
  readonly canForce?: boolean;
  constructor(
    code: string,
    message: string,
    status: number,
    extra?: { failed?: TransitionRuleFailure[]; canForce?: boolean },
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.code = code;
    this.status = status;
    this.failed = extra?.failed;
    this.canForce = extra?.canForce;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...init?.headers },
    credentials: "include",
    ...init,
  });

  if (!res.ok) {
    const err = (await res.json().catch(() => ({ message: "Request failed" }))) as ApiError & {
      failed?: TransitionRuleFailure[];
      canForce?: boolean;
    };
    throw new ApiRequestError(
      err.error ?? "request_failed",
      err.message ?? "Request failed",
      res.status,
      { failed: err.failed, canForce: err.canForce },
    );
  }

  return res.json() as Promise<T>;
}

// ── Teams ───────────────────────────────────────────────────────────────────

export async function getTeams(): Promise<Team[]> {
  const data = await request<{ teams: Team[] }>("/api/teams");
  return data.teams;
}

export async function createTeam(body: { name: string; slug: string }): Promise<Team> {
  const data = await request<{ team: Team }>("/api/teams", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return data.team;
}

/** Rename a team (team admins only). The slug never changes. */
export async function renameTeam(teamId: string, name: string): Promise<Team> {
  const data = await request<{ team: Team }>(`/api/teams/${teamId}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
  return data.team;
}

/** An open offer of team membership addressed to the signed-in user. */
export interface TeamInvite {
  id: string;
  role: "ADMIN" | "HUMAN_MEMBER" | "REVIEWER";
  expiresAt: string;
  createdAt: string;
  team: { id: string; name: string; slug: string };
  invitedBy: { id: string; login: string; name: string | null; avatarUrl: string | null };
}

/** The signed-in user's open team invitations (none when there are none). */
export async function getMyTeamInvites(): Promise<TeamInvite[]> {
  const data = await request<{ invites: TeamInvite[] }>("/api/team-invites");
  return data.invites;
}

/** Join the team with the invited role. The server answers 404 once the invite is gone. */
export async function acceptTeamInvite(inviteId: string): Promise<void> {
  await request(`/api/team-invites/${encodeURIComponent(inviteId)}/accept`, { method: "POST" });
}

/** Turn the invite down; nothing is written to the team. */
export async function declineTeamInvite(inviteId: string): Promise<void> {
  await request(`/api/team-invites/${encodeURIComponent(inviteId)}/decline`, { method: "POST" });
}

export type TeamRole = "ADMIN" | "HUMAN_MEMBER" | "REVIEWER";

/** One member of a team. `agentTokenCount` is only sent to team admins. */
export interface TeamMemberEntry {
  id: string;
  userId: string;
  role: TeamRole;
  createdAt: string;
  agentTokenCount?: number;
  user: { id: string; login: string; name: string | null; avatarUrl: string | null };
}

/** The team's members (every member may read them). */
export async function getTeamMembers(teamId: string): Promise<TeamMemberEntry[]> {
  const data = await request<{ team: { members: TeamMemberEntry[] } }>(
    `/api/teams/${encodeURIComponent(teamId)}`,
  );
  return data.team.members;
}

/** An invitation the team has sent and nobody has answered yet (team admins only). */
export interface OpenTeamInvite {
  id: string;
  role: TeamRole;
  expiresAt: string;
  createdAt: string;
  user: { id: string; login: string; name: string | null; avatarUrl: string | null };
  invitedBy: { id: string; login: string; name: string | null; avatarUrl: string | null };
}

export async function getTeamInvites(teamId: string): Promise<OpenTeamInvite[]> {
  const data = await request<{ invites: OpenTeamInvite[] }>(
    `/api/teams/${encodeURIComponent(teamId)}/invites`,
  );
  return data.invites;
}

/**
 * Invite a person by their exact login name (team admins only). The server
 * answers 404 for a login nobody has. A person who already is a member gets
 * the role at once instead of an invitation; `kind` tells the two apart.
 */
export async function inviteTeamMember(
  teamId: string,
  body: { login: string; role: TeamRole },
): Promise<{ kind: "invite" | "member" }> {
  const data = await request<{ invite?: unknown; member?: unknown }>(
    `/api/teams/${encodeURIComponent(teamId)}/members`,
    { method: "POST", body: JSON.stringify(body) },
  );
  return { kind: data.member ? "member" : "invite" };
}

export async function withdrawTeamInvite(teamId: string, inviteId: string): Promise<void> {
  await request(
    `/api/teams/${encodeURIComponent(teamId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE" },
  );
}

/** A claim the removal could not release yet, and why. */
export interface TeamMemberPendingClaim {
  taskId: string;
  title: string;
  reason: "merge_in_progress" | "grounding_finalization_pending" | "retry";
  retryAfterSeconds: number;
}

/** What removing a member changed, as the server counted it. */
export interface TeamMemberRemoval {
  /** Set when the person was no longer a member and only claims left from an earlier removal were handled. */
  alreadyRemoved?: true;
  projectMembershipsRemoved: number;
  claimsReleased: number;
  agentTokensRevoked: number;
  agentClaimsReleased: number;
  /** Claims that are still there; the same call again releases them once nothing holds their tasks. */
  claimsPending: TeamMemberPendingClaim[];
}

/**
 * Remove a member from the team (team admins; 409 for the last admin). Called
 * again for someone who is no longer a member it releases the claims an
 * earlier removal left pending, and answers 404 when there are none.
 */
export async function removeTeamMember(teamId: string, userId: string): Promise<TeamMemberRemoval> {
  return request<TeamMemberRemoval>(
    `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export interface AgentToken {
  id: string;
  name: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateAgentTokenResponse {
  token: AgentToken;
  rawToken: string;
}

export async function createAgentToken(
  body: {
    teamId: string;
    name: string;
    scopes: string[];
    expiresAt?: string;
  },
  options?: { signal?: AbortSignal },
): Promise<CreateAgentTokenResponse> {
  return request<CreateAgentTokenResponse>("/api/agent-tokens", {
    method: "POST",
    body: JSON.stringify(body),
    signal: options?.signal,
  });
}

export async function revokeAgentToken(tokenId: string): Promise<void> {
  await request(`/api/agent-tokens/${tokenId}/revoke`, { method: "POST" });
}

export async function renameAgentToken(tokenId: string, name: string): Promise<AgentToken> {
  const data = await request<{ token: AgentToken }>(`/api/agent-tokens/${tokenId}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
  return data.token;
}

export async function getAgentTokens(teamId: string): Promise<AgentToken[]> {
  const data = await request<{ tokens: AgentToken[] }>(`/api/agent-tokens?teamId=${teamId}`);
  return data.tokens;
}

export interface ScopeDescriptor {
  id: string;
  label: string;
}

export async function getAvailableScopes(): Promise<ScopeDescriptor[]> {
  const data = await request<{ scopes: ScopeDescriptor[] }>(`/api/agent-tokens/scopes`);
  return data.scopes;
}

// ── Auth ──────────────────────────────────────────────────────────────────────

export async function getCurrentUser(): Promise<User | null> {
  try {
    const data = await request<{ user: User | null }>("/api/auth/me");
    return data.user;
  } catch {
    return null;
  }
}

export async function updateDelegationSettings(body: {
  allowAgentPrCreate: boolean;
  allowAgentPrMerge: boolean;
  allowAgentPrComment: boolean;
}): Promise<User> {
  const data = await request<{ user: User }>("/api/auth/delegation", {
    method: "PUT",
    body: JSON.stringify(body),
  });
  return data.user;
}

export type GithubTokenHealthState = "healthy" | "invalid" | "unknown" | "not_connected";

export interface GithubTokenHealth {
  state: GithubTokenHealthState;
  lastCheckedAt: string | null;
}

export async function getGithubTokenHealth(): Promise<GithubTokenHealth> {
  return request<GithubTokenHealth>("/api/auth/github/health");
}

export async function logout(): Promise<void> {
  await request("/api/auth/logout", { method: "POST" });
}

export async function register(body: {
  email: string;
  password: string;
  name?: string;
}): Promise<User> {
  const data = await request<{ user: User }>("/api/auth/register", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return data.user;
}

/**
 * Whether this instance creates new accounts (`GET /api/auth/registration`).
 * Only an explicit `open: false` answers closed: a failed request or an
 * answer of another shape leaves the sign-in page as it always was.
 */
export async function getRegistrationOpen(): Promise<boolean> {
  try {
    const data = await request<{ open?: boolean }>("/api/auth/registration");
    return data.open !== false;
  } catch {
    return true;
  }
}

export async function login(body: { email: string; password: string }): Promise<User> {
  const data = await request<{ user: User }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return data.user;
}

// ── SSO (OIDC) ────────────────────────────────────────────────────────────────

export interface SsoDiscoverResult {
  teamSlug: string;
  teamName: string;
  displayName: string;
  loginUrl: string;
}

export async function discoverSso(email: string): Promise<SsoDiscoverResult | null> {
  const data = await request<{ connection: SsoDiscoverResult | null }>(
    `/api/auth/sso/discover?email=${encodeURIComponent(email)}`,
  );
  return data.connection;
}

// SSO admin endpoints are token-gated (AgentToken with sso:admin scope) and
// called directly from /settings/team/sso with a user-supplied token — they are
// intentionally NOT exposed through this session-authed api.ts client.

// ── Projects ──────────────────────────────────────────────────────────────────

/** Without a `teamId` the server lists the projects shared with the caller;
 * that is the whole listing for a user who belongs to no team. */
export async function getProjects(teamId?: string): Promise<Project[]> {
  const data = await request<{ projects: Project[] }>(
    teamId ? `/api/projects?teamId=${teamId}` : "/api/projects",
  );
  return data.projects;
}

export async function createProject(body: {
  teamId: string;
  name: string;
  slug: string;
  description?: string;
  githubRepo?: string;
}): Promise<Project> {
  const data = await request<{ project: Project }>("/api/projects", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return data.project;
}

export async function getProject(id: string): Promise<Project> {
  const data = await request<{ project: Project }>(`/api/projects/${id}`);
  return data.project;
}

export async function updateProject(
  id: string,
  body: {
    name?: string;
    description?: string;
    githubRepo?: string;
    taskTemplate?: TaskTemplate | null;
    confidenceThreshold?: number;
    governanceMode?: "REQUIRES_DISTINCT_REVIEWER" | "AWAITS_CONFIRMATION" | "AUTONOMOUS";
    /** @deprecated prefer governanceMode. */
    requireDistinctReviewer?: boolean;
    /** @deprecated prefer governanceMode. */
    soloMode?: boolean;
    /** Set, replace, or clear the outbound Signal webhook target. Empty string is the wire convention for "clear". */
    notificationWebhookUrl?: string | null;
    /** Set, replace, or clear the HMAC signing secret. Never returned on read. Empty string is "clear". */
    notificationWebhookSecret?: string | null;
    /** Let any agent with project write access respec open tasks it did not create. Project-admin only server-side. */
    allowNonCreatorRespec?: boolean;
  },
): Promise<Project> {
  const data = await request<{ project: Project }>(`/api/projects/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return data.project;
}

export async function deleteProject(id: string): Promise<void> {
  await request(`/api/projects/${id}`, { method: "DELETE" });
}

export async function syncProject(id: string): Promise<Project> {
  const data = await request<{ project: Project }>(`/api/projects/${id}/sync`, { method: "POST" });
  return data.project;
}

export interface TeamSyncResult {
  synced: number;
  created: number;
  updated: number;
  pruned: number;
  /** Repos skipped because an active grounding fence rejected their write. */
  fenced?: number;
  /** True when the prune was postponed because a stale binding is fenced. */
  pruneDeferred?: boolean;
  /** Stale projects the prune kept, with the safeguard reason; absent on an older backend. */
  pruneRetained?: { projectId: string; reason: string }[];
  skippedPrune: boolean;
  /** `"not_admin"` when the caller is not a team admin, so no stale project was pruned. */
  pruneSkipped?: "not_admin" | null;
  message: string;
}

export async function syncTeamFromGitHub(teamId: string): Promise<TeamSyncResult> {
  return request(`/api/teams/${teamId}/sync`, { method: "POST" });
}

// ── Tasks ─────────────────────────────────────────────────────────────────────

export async function getTasks(projectId: string): Promise<Task[]> {
  const data = await request<{ tasks: Task[] }>(`/api/projects/${projectId}/tasks`);
  return data.tasks;
}

export interface TeamTasksProject {
  id: string;
  name: string;
  slug: string;
  accessSource: "team" | "project";
}

export interface TeamTasksCounts {
  open: number;
  review: number;
  done: number;
  // Team-wide done split at the 14-day window (added with the done recency
  // filter). Optional for forward-compat with a backend predating it.
  doneRecent?: number;
  doneOlder?: number;
  priority: number;
  mine: number;
  // Agent-created drafts awaiting operator promotion. Optional for
  // forward-compat with a backend predating this field.
  backlog?: number;
  total: number;
}

export interface TeamTasksResponse {
  tasks: Task[];
  projects: TeamTasksProject[];
  // Optional for forward-compat: a backend predating the counts rollout
  // will simply omit this; callers should fall back to `tasks.length`.
  counts?: TeamTasksCounts;
  // Total rows matching the active filter, for server-side pagination.
  // Optional for forward-compat; callers fall back to `tasks.length`.
  filteredTotal?: number;
}

/**
 * Aggregation endpoint for the home dashboard: returns tasks across all
 * team-accessible projects in a single roundtrip plus a small projects
 * map so callers can decorate each task with its project name without a
 * second request. Replaces the per-project fan-out the home page used to
 * do.
 */
export async function getTeamTasks(
  teamId: string,
  opts: {
    status?: string;
    priority?: string;
    labels?: string;
    limit?: number;
    // Server-side filter/sort/pagination params for the /tasks browser.
    recency?: "recent" | "older" | "all";
    projectId?: string;
    mine?: boolean;
    q?: string;
    sort?: string;
    offset?: number;
  } = {},
): Promise<TeamTasksResponse> {
  const params = new URLSearchParams();
  if (opts.status) params.set("status", opts.status);
  if (opts.priority) params.set("priority", opts.priority);
  if (opts.labels) params.set("labels", opts.labels);
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts.recency && opts.recency !== "all") params.set("recency", opts.recency);
  if (opts.projectId) params.set("projectId", opts.projectId);
  if (opts.mine) params.set("mine", "1");
  if (opts.q) params.set("q", opts.q);
  if (opts.sort) params.set("sort", opts.sort);
  if (opts.offset) params.set("offset", String(opts.offset));
  const qs = params.toString();
  const path = `/api/teams/${teamId}/tasks${qs ? `?${qs}` : ""}`;
  return request<TeamTasksResponse>(path);
}

export async function getTask(taskId: string): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}`);
  return data.task;
}

/**
 * A single triggered risk modifier NAME (M3, task 8e88cfc0, landed on branch
 * batch18/m3-risk-modifiers, commit 49b4afc). Verified against the real M3
 * response shape (backend/src/routes/tasks.ts + backend/src/lib/confidence.ts
 * on that branch, fix-round 1 of task 67526c1c): `triggeredRiskModifiers` is
 * `RiskModifierName[]` — bare modifier names like `"touchesAuth"`,
 * `"touchesDatabase"`, `"touchesPersonalData"`, `"productionImpact"` — NOT
 * `{code, message}` objects (that shape was an unverified guess made before
 * M3 landed and rendered as empty `<li>`s with a React key warning against
 * the real payload). Kept as a bare `string` rather than importing the
 * backend's exact 4-name union: the ImprovementPanel renders an
 * unrecognized name tolerantly (falls back to the raw string via
 * RISK_MODIFIER_LABELS) rather than failing to compile against a modifier
 * name the backend adds later.
 */
export type TriggeredRiskModifier = string;

/**
 * The authoritative confidence detail returned by `GET /tasks/:id/instructions`
 * (the `confidence` field of that response). Distinct from `CreateConfidence`
 * below (a different endpoint, a different response shape, and computed at a
 * different moment — task creation vs. "right now"): this one additionally
 * carries `subscores`, `effectiveThreshold`/`thresholdSource`, and
 * `inferredTaskType`, and it has no precomputed `nextActions` of its own —
 * callers derive that from `findings` via `deriveNextActions` in
 * `./confidence` (mirroring the backend's own derivation used by the
 * endpoints that DO precompute it).
 */
export interface TaskConfidenceDetail {
  score: number;
  missing: string[];
  threshold: number;
  effectiveThreshold: number;
  thresholdSource: ThresholdSource;
  blocking: boolean;
  subscores: TaskQualitySubscores;
  findings: QualityFinding[];
  inferredTaskType?: TaskType;
  /** Optional/provisional — see TriggeredRiskModifier above. */
  triggeredRiskModifiers?: TriggeredRiskModifier[];
}

/**
 * Fetches only the `confidence` slice of the agent-instructions endpoint —
 * the ImprovementPanel's data source. Non-critical for the task page: a
 * caller should treat a rejected promise as "no panel today" rather than a
 * page-breaking error (see the tasks/[id] page's use of `.catch(() => null)`).
 */
export async function getTaskConfidenceDetail(taskId: string): Promise<TaskConfidenceDetail> {
  const data = await request<{ confidence: TaskConfidenceDetail }>(`/api/tasks/${taskId}/instructions`);
  return data.confidence;
}

/**
 * M4 (task fc4f2dc7): the ImprovementPanel's "Suggest improvement" button.
 * Response of `POST /tasks/:id/suggest-rewrite` -- advisory only (ADR-0011),
 * this call never changes the task. `changedSignals` lists the confidence
 * `findings[].code` values the suggestion addresses. 404s when the
 * project's `aiHelpersEnabled` flag is off (the caller should not show the
 * button at all in that case -- see `Project.aiHelpersEnabled`); 503 when
 * the server has no LLM configured.
 */
export interface RewriteSuggestion {
  suggestion: string;
  changedSignals: string[];
}

export async function suggestTaskRewrite(taskId: string): Promise<RewriteSuggestion> {
  return request<RewriteSuggestion>(`/api/tasks/${taskId}/suggest-rewrite`, { method: "POST" });
}

/**
 * The authoritative create-time confidence the backend returns alongside a
 * newly-created task (POST /api/projects/:id/tasks responds `{ task, confidence }`).
 * It is the deterministic scorer-v2 output plus the project threshold and the
 * derived nextActions; the create form renders this rather than recomputing
 * client-side. `confidence` is optional only as a guard against an older backend.
 */
export interface CreateConfidence {
  score: number;
  threshold: number;
  blocking: boolean;
  missing: string[];
  findings: QualityFinding[];
  nextActions: string[];
}

export async function createTask(
  projectId: string,
  body: {
    title: string;
    description?: string;
    // Human create can target "backlog" too (2026-08-20 operator decision,
    // supersedes D19); the backend's POST create route accepts it.
    status?: "backlog" | "open" | "in_progress" | "review" | "done";
    priority?: string;
    dueAt?: string;
    templateData?: TemplateData;
  },
): Promise<{ task: Task; confidence?: CreateConfidence }> {
  return request<{ task: Task; confidence?: CreateConfidence }>(`/api/projects/${projectId}/tasks`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateTask(
  taskId: string,
  body: {
    title?: string;
    description?: string | null;
    priority?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    // "open" promotes a backlog task; "abandoned" discards one; "backlog"
    // demotes an open, unclaimed task back to backlog. The backend only
    // accepts "open"/"abandoned" when the task's current status is "backlog"
    // and "backlog" only from "open" with no claim (see
    // backend/src/routes/tasks.ts); any other combination is rejected
    // server-side.
    status?: "backlog" | "open" | "in_progress" | "review" | "done" | "abandoned";
    dueAt?: string | null;
    branchName?: string | null;
    prUrl?: string | null;
    prNumber?: number | null;
    result?: string | null;
    templateData?: TemplateData | null;
    labels?: string[];
  },
): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return data.task;
}

export async function deleteTask(taskId: string): Promise<void> {
  await request(`/api/tasks/${taskId}`, { method: "DELETE" });
}

export async function addTaskAttachment(
  taskId: string,
  body: { name: string; url: string },
): Promise<TaskAttachment> {
  const data = await request<{ attachment: TaskAttachment }>(`/api/tasks/${taskId}/attachments`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return data.attachment;
}

export async function deleteTaskAttachment(taskId: string, attachmentId: string): Promise<void> {
  await request(`/api/tasks/${taskId}/attachments/${attachmentId}`, { method: "DELETE" });
}

/**
 * Upload an image or text file to a task. Uses FormData and deliberately does
 * NOT set Content-Type so the browser adds the multipart boundary. Does not go
 * through `request()` (which forces application/json).
 */
export async function uploadTaskAttachmentFile(
  taskId: string,
  file: File,
  name?: string,
): Promise<TaskAttachment> {
  const form = new FormData();
  form.append("file", file);
  if (name) form.append("name", name);

  const res = await fetch(`${BASE}/api/tasks/${taskId}/attachments/upload`, {
    method: "POST",
    credentials: "include",
    body: form,
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as ApiError;
    // The upload/raw endpoints return { error: "<reason>" } without a separate
    // `message`, so fall back to `error` for the human-readable string rather
    // than stranding the reason (e.g. a magic-byte rejection) in the code slot.
    const msg = err.message ?? err.error ?? "Upload failed";
    throw new ApiRequestError(err.error ?? "upload_failed", msg, res.status);
  }
  const data = (await res.json()) as { attachment: TaskAttachment };
  return data.attachment;
}

/**
 * Absolute URL of an uploaded attachment's bytes. The endpoint is auth-gated by
 * the session cookie, so a same-origin `<img src>` or download link works
 * without a query-string token. NOTE: in split-origin local dev (frontend on
 * :3000, API on :3001) the browser will not attach the SameSite=Lax session
 * cookie to these `<img>`/download requests, so thumbnails 401 locally; this
 * works in same-origin prod (or behind a same-origin dev proxy).
 */
export function rawAttachmentUrl(taskId: string, attachmentId: string): string {
  return `${BASE}/api/tasks/${taskId}/attachments/${attachmentId}/raw`;
}

// ── Artifacts (typed, agent-produced task outputs) ──────────────────────────

export async function listTaskArtifacts(
  taskId: string,
  type?: TaskArtifactType,
): Promise<TaskArtifactMeta[]> {
  const qs = type ? `?type=${encodeURIComponent(type)}` : "";
  const data = await request<{ artifacts: TaskArtifactMeta[] }>(
    `/api/tasks/${taskId}/artifacts${qs}`,
  );
  return data.artifacts;
}

export async function getTaskArtifact(
  taskId: string,
  artifactId: string,
): Promise<TaskArtifact> {
  const data = await request<{ artifact: TaskArtifact }>(
    `/api/tasks/${taskId}/artifacts/${artifactId}`,
  );
  return data.artifact;
}

export async function createTaskArtifact(
  taskId: string,
  body: {
    type: TaskArtifactType;
    name: string;
    description?: string;
    content?: string;
    url?: string;
    mimeType?: string;
  },
): Promise<TaskArtifact> {
  const data = await request<{ artifact: TaskArtifact }>(
    `/api/tasks/${taskId}/artifacts`,
    { method: "POST", body: JSON.stringify(body) },
  );
  return data.artifact;
}

export async function deleteTaskArtifact(
  taskId: string,
  artifactId: string,
): Promise<void> {
  await request(`/api/tasks/${taskId}/artifacts/${artifactId}`, { method: "DELETE" });
}

export async function createComment(taskId: string, content: string): Promise<Comment> {
  const data = await request<{ comment: Comment }>(`/api/tasks/${taskId}/comments`, {
    method: "POST",
    body: JSON.stringify({ content }),
  });
  return data.comment;
}

export async function deleteComment(taskId: string, commentId: string): Promise<void> {
  await request(`/api/tasks/${taskId}/comments/${commentId}`, { method: "DELETE" });
}

export async function addDependency(taskId: string, blockedByTaskId: string): Promise<void> {
  await request(`/api/tasks/${taskId}/dependencies`, {
    method: "POST",
    body: JSON.stringify({ blockedByTaskId }),
  });
}

export async function removeDependency(taskId: string, blockerTaskId: string): Promise<void> {
  await request(`/api/tasks/${taskId}/dependencies/${blockerTaskId}`, { method: "DELETE" });
}

export async function claimTask(taskId: string, force = false): Promise<Task> {
  const qs = force ? "?force=true" : "";
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}/claim${qs}`, { method: "POST" });
  return data.task;
}

export async function releaseTask(taskId: string): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}/release`, { method: "POST" });
  return data.task;
}

/** Project-admin escape hatch: force-release a work and/or review claim held
 * by anyone (self-service `releaseTask` above only releases the caller's own
 * claim and resets status). Does not touch `task.status`. 403 for agents and
 * non-admins; 400 if neither boolean is set. Idempotent — releasing an
 * already-absent claim returns `released.<x>: false` rather than erroring. */
export async function adminReleaseClaim(
  taskId: string,
  body: { releaseWorkClaim?: boolean; releaseReviewClaim?: boolean; reason?: string },
): Promise<{ task: Task; released: { workClaim: boolean; reviewClaim: boolean } }> {
  return request<{ task: Task; released: { workClaim: boolean; reviewClaim: boolean } }>(
    `/api/tasks/${taskId}/admin-release`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

/** One human who may hold a claim on a project (GET /projects/:id/eligible-actors). */
export interface EligibleHuman {
  userId: string;
  name: string;
  source: "team" | "project";
  role: string;
}

/** One live agent token that may hold a claim on a project. */
export interface EligibleAgent {
  tokenId: string;
  name: string;
}

export interface EligibleActors {
  humans: EligibleHuman[];
  agents: EligibleAgent[];
}

/** Candidates for an admin claim reassignment. Human project admins only:
 * 403 for agents and non-admins, 404 for an unknown project. */
export async function getEligibleActors(projectId: string): Promise<EligibleActors> {
  return request<EligibleActors>(`/api/projects/${projectId}/eligible-actors`);
}

export interface ClaimHolder {
  type: "human" | "agent";
  id: string;
}

export interface AdminReassignBody {
  claim: "work" | "review";
  target: ClaimHolder;
  reason?: string;
}

export interface AdminReassignResult {
  task: Task;
  reassigned: { claim: "work" | "review"; priorHolder: ClaimHolder; newHolder: ClaimHolder };
}

/** Project-admin claim handoff: moves the work or review claim straight from
 * its current holder to an eligible human or agent without touching
 * `task.status`. 403 for agents and non-admins; 400 for a target outside the
 * eligible set; 409 when the claim has no holder, the target already holds it,
 * the distinct-reviewer rule or the agent single-claim rule forbids it, or the
 * claim changed hands meanwhile. */
export async function adminReassignClaim(taskId: string, body: AdminReassignBody): Promise<AdminReassignResult> {
  return request<AdminReassignResult>(`/api/tasks/${taskId}/admin-reassign`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// Claim + advance an open task to in_progress in one call (the v2 `/start`
// endpoint). Workflow gates and the dependency gate are enforced server-side.
export async function startTask(taskId: string): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}/start`, { method: "POST" });
  return data.task;
}

export async function transitionTask(
  taskId: string,
  status: string,
  options: { force?: boolean; forceReason?: string } = {},
): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}/transition`, {
    method: "POST",
    body: JSON.stringify({ status, ...options }),
  });
  return data.task;
}

export async function reviewTask(taskId: string, action: "approve" | "request_changes", comment?: string): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${taskId}/review`, {
    method: "POST",
    body: JSON.stringify({ action, ...(comment?.trim() ? { comment: comment.trim() } : {}) }),
  });
  return data.task;
}

// ── Audit ─────────────────────────────────────────────────────────────────────

// ── Workflows ────────────────────────────────────────────────────────────────

export interface WorkflowState {
  name: string;
  label: string;
  terminal: boolean;
  agentInstructions?: string;
}

export interface WorkflowTransition {
  from: string;
  to: string;
  label?: string;
  requiredRole?: string;
  requires?: string[];
}

export interface WorkflowDefinition {
  states: WorkflowState[];
  transitions: WorkflowTransition[];
  initialState: string;
}

// ── Workflow editor: effective-workflow + customize / reset / rules catalog ──

export interface WorkflowRule {
  id: string;
  label: string;
  description: string;
  failureMessage: string;
}

export interface EffectiveWorkflow {
  source: "custom" | "default";
  workflowId: string | null;
  definition: WorkflowDefinition;
}

/**
 * Runtime shape check for an effective-workflow response (`GET
 * /projects/:id/effective-workflow` and the customize / apply-template /
 * reset answers). The workflow editor feeds every such response straight
 * into its state, and a body that is not one (a proxy or mock answering
 * `{ ok: true }`, an HTML error page read as JSON) would blank the page
 * when the editor reads `definition.states`. Callers that fail this guard
 * keep their previous workflow and show an error instead. Extra keys
 * (the `report` the write routes add) are allowed through.
 */
export function isEffectiveWorkflow(value: unknown): value is EffectiveWorkflow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.source !== "custom" && v.source !== "default") return false;
  if (v.workflowId !== null && typeof v.workflowId !== "string") return false;
  const def = v.definition as Record<string, unknown> | null | undefined;
  if (typeof def !== "object" || def === null || Array.isArray(def)) return false;
  if (!Array.isArray(def.states)) return false;
  return true;
}

/** A task a workflow change left on a status the workflow it follows does not have. */
export interface StrandedTaskRef {
  id: string;
  status: string;
}

/**
 * What a successful workflow write reports about tasks it leaves where they
 * are (backend `strandingReportFields`): finished tasks whose status the new
 * definition lacks, and tasks already on a status their definition does not
 * have; each list holds at most 50 and its `...Truncated` flag says it was cut.
 * Every field is optional: an older backend sends none of them.
 */
export interface StrandingReport {
  terminalOutsideWorkflow?: StrandedTaskRef[];
  terminalOutsideTruncated?: boolean;
  outsideWorkflow?: StrandedTaskRef[];
  outsideTruncated?: boolean;
}

function pickStrandingReport(body: StrandingReport): StrandingReport {
  return {
    terminalOutsideWorkflow: body.terminalOutsideWorkflow,
    terminalOutsideTruncated: body.terminalOutsideTruncated,
    outsideWorkflow: body.outsideWorkflow,
    outsideTruncated: body.outsideTruncated,
  };
}

function withReport(data: EffectiveWorkflow & StrandingReport): EffectiveWorkflow & { report: StrandingReport } {
  return {
    source: data.source,
    workflowId: data.workflowId,
    definition: data.definition,
    report: pickStrandingReport(data),
  };
}

export async function getWorkflowRules(): Promise<WorkflowRule[]> {
  const data = await request<{ rules: WorkflowRule[] }>(`/api/workflow-rules`);
  return data.rules;
}

export async function getEffectiveWorkflow(projectId: string): Promise<EffectiveWorkflow> {
  return request<EffectiveWorkflow>(
    `/api/projects/${projectId}/effective-workflow`,
  );
}

export async function customizeProjectWorkflow(projectId: string): Promise<EffectiveWorkflow> {
  return request<EffectiveWorkflow>(`/api/projects/${projectId}/workflow/customize`, {
    method: "POST",
  });
}

export async function resetProjectWorkflow(
  projectId: string,
): Promise<EffectiveWorkflow & { report: StrandingReport }> {
  const data = await request<EffectiveWorkflow & StrandingReport>(`/api/projects/${projectId}/workflow`, {
    method: "DELETE",
  });
  return withReport(data);
}

export interface WorkflowTemplateSummary {
  slug: string;
  name: string;
  description: string;
  stateCount: number;
  initialState: string;
}

export async function listWorkflowTemplates(): Promise<WorkflowTemplateSummary[]> {
  const data = await request<{ templates: WorkflowTemplateSummary[] }>("/api/workflow-templates");
  return data.templates;
}

export async function applyWorkflowTemplate(
  projectId: string,
  slug: string,
): Promise<EffectiveWorkflow & { report: StrandingReport }> {
  const data = await request<EffectiveWorkflow & StrandingReport>(
    `/api/projects/${projectId}/workflow/apply-template/${slug}`,
    { method: "POST" },
  );
  return withReport(data);
}

export interface Workflow {
  id: string;
  projectId: string;
  name: string;
  isDefault: boolean;
  definition: WorkflowDefinition;
  createdAt: string;
  updatedAt: string;
}

export async function getWorkflows(projectId: string): Promise<Workflow[]> {
  const data = await request<{ workflows: Workflow[] }>(`/api/projects/${projectId}/workflows`);
  return data.workflows;
}

export async function createWorkflow(
  projectId: string,
  body: { name: string; isDefault?: boolean; definition: WorkflowDefinition },
): Promise<Workflow & { report: StrandingReport }> {
  const data = await request<{ workflow: Workflow } & StrandingReport>(`/api/projects/${projectId}/workflows`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return { ...data.workflow, report: pickStrandingReport(data) };
}

export async function updateWorkflow(
  workflowId: string,
  body: { name?: string; isDefault?: boolean; definition?: WorkflowDefinition },
): Promise<{ workflow: Workflow; report: StrandingReport }> {
  const data = await request<{ workflow: Workflow } & StrandingReport>(`/api/workflows/${workflowId}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
  return { workflow: data.workflow, report: pickStrandingReport(data) };
}

export async function getProjectAuditLogs(projectId: string, limit = 50): Promise<AuditLog[]> {
  const data = await request<{ logs: AuditLog[] }>(
    `/api/projects/${projectId}/audit?limit=${limit}`,
  );
  return data.logs;
}

export async function getGitHubDelegationLogs(projectId: string, opts?: { action?: string; limit?: number }): Promise<AuditLog[]> {
  const params = new URLSearchParams();
  if (opts?.action) params.set("action", opts.action);
  if (opts?.limit) params.set("limit", String(opts.limit));
  const qs = params.toString() ? `?${params.toString()}` : "";
  const data = await request<{ logs: AuditLog[] }>(
    `/api/projects/${projectId}/audit/github-delegation${qs}`,
  );
  return data.logs;
}

// ── Per-project sharing ─────────────────────────────────────────────────────

export type ProjectMemberRole = "PROJECT_VIEWER" | "PROJECT_CONTRIBUTOR" | "PROJECT_ADMIN";

export interface ProjectMember {
  id: string;
  userId: string;
  role: ProjectMemberRole;
  joinedAt: string;
  user: {
    id: string;
    login: string;
    name: string | null;
    avatarUrl: string | null;
  };
}

export interface ProjectInvite {
  id: string;
  projectId: string;
  role: ProjectMemberRole;
  createdById: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedById: string | null;
  createdAt: string;
  status: "pending" | "expired" | "consumed";
}

export interface CreateInviteResponse {
  invite: ProjectInvite;
  plainToken: string;
}

export interface InvitePreview {
  projectId: string;
  projectName: string;
  projectSlug: string;
  ownerLogin: string;
  role: ProjectMemberRole;
  expiresAt: string;
}

export async function createProjectInvite(
  projectId: string,
  body: { role: ProjectMemberRole; expiresInDays?: number },
): Promise<CreateInviteResponse> {
  return request<CreateInviteResponse>(`/api/projects/${projectId}/invites`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function listProjectInvites(projectId: string): Promise<ProjectInvite[]> {
  const data = await request<{ invites: ProjectInvite[] }>(
    `/api/projects/${projectId}/invites`,
  );
  return data.invites;
}

export async function revokeProjectInvite(projectId: string, inviteId: string): Promise<void> {
  await request<{ success: true }>(`/api/projects/${projectId}/invites/${inviteId}`, {
    method: "DELETE",
  });
}

export async function previewInvite(token: string): Promise<InvitePreview> {
  const data = await request<{ preview: InvitePreview }>(`/api/invites/preview`, {
    method: "POST",
    body: JSON.stringify({ token }),
  });
  return data.preview;
}

export async function acceptInvite(token: string): Promise<{
  projectId: string;
  role: ProjectMemberRole;
  soloModeChanged: boolean;
}> {
  const data = await request<{
    success: true;
    projectId: string;
    role: ProjectMemberRole;
    soloModeChanged: boolean;
  }>(`/api/invites/accept`, {
    method: "POST",
    body: JSON.stringify({ token }),
  });
  return {
    projectId: data.projectId,
    role: data.role,
    soloModeChanged: data.soloModeChanged,
  };
}

export async function listProjectMembers(projectId: string): Promise<ProjectMember[]> {
  const data = await request<{ members: ProjectMember[] }>(
    `/api/projects/${projectId}/members`,
  );
  return data.members;
}

export async function removeProjectMember(projectId: string, userId: string): Promise<{
  claimsReleased: number;
}> {
  const data = await request<{ success: true; claimsReleased: number }>(
    `/api/projects/${projectId}/members/${userId}`,
    { method: "DELETE" },
  );
  return { claimsReleased: data.claimsReleased };
}
