/**
 * Thin API client for agent-tasks.
 */
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";

export class ApiError extends Error {
  constructor(public status: number, public body: unknown) {
    super(`API error ${status}: ${typeof body === "object" ? JSON.stringify(body) : body}`);
  }
}

// ── Operation keys (Idempotency-Key) ────────────────────────────────────────
//
// taskFinish, taskAbandon and mergePullRequest use the tighter format (it
// matches the Grounding router's own pattern for those endpoints,
// backend/src/routes/grounding-task-completion.ts and
// grounding-github.ts's mergeKey); createPullRequest uses the relaxed
// printable-ASCII format, a header-safe subset of the backend's own bounds
// (\x21-\x7E, 1-255: grounding-github.ts's createKey and the legacy
// github.ts body-field bound both accept a wider byte range, but a header
// value can't safely carry whitespace or control bytes, so this format is
// narrower than what the backend itself accepts). A caller-supplied
// --operation-key is validated against the endpoint's own format and
// forwarded unchanged; when omitted, a fresh UUID is generated for that
// single call, so every one of these four calls always reaches the backend
// with a key.
export const OPERATION_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const PR_OPERATION_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

export class InvalidOperationKeyError extends Error {}

// Exported so a caller (the CLI's own action handlers) can validate
// --operation-key up front, before doing any other work such as resolving
// an id prefix, without having to duplicate the pattern-match logic.
export function assertValidOperationKey(explicit: string | undefined, pattern: RegExp, flagHint: string): void {
  if (explicit === undefined) return;
  if (!pattern.test(explicit)) {
    throw new InvalidOperationKeyError(
      `Invalid --operation-key for ${flagHint}: must match ${pattern}`,
    );
  }
}

function resolveOperationKey(explicit: string | undefined, pattern: RegExp, flagHint: string): string {
  if (explicit === undefined) return randomUUID();
  assertValidOperationKey(explicit, pattern, flagHint);
  return explicit;
}

async function request<T>(config: Config, path: string, init?: RequestInit): Promise<T> {
  const url = `${config.endpoint}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  const data = await res.json() as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// ── Signals ─────────────────────────────────────────────────────────────────

export interface Signal {
  id: string;
  type: string;
  taskId: string;
  projectId: string;
  context: Record<string, unknown>;
  acknowledgedAt: string | null;
  createdAt: string;
}

export async function getSignals(config: Config, status = "unread", limit = 50): Promise<Signal[]> {
  const { signals } = await request<{ signals: Signal[] }>(
    config, `/api/agent/signals?status=${status}&limit=${limit}`,
  );
  return signals;
}

export async function ackSignal(config: Config, signalId: string): Promise<Signal> {
  const { signal } = await request<{ signal: Signal }>(
    config, `/api/agent/signals/${signalId}/ack`, { method: "POST" },
  );
  return signal;
}

// ── Projects ────────────────────────────────────────────────────────────────

export interface Project {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  githubRepo?: string | null;
}

export async function listProjects(config: Config): Promise<Project[]> {
  const { projects } = await request<{ projects: Project[] }>(
    config,
    "/api/projects/available",
  );
  return projects;
}

/**
 * Slugs are lowercase alphanumeric + dashes; IDs are UUIDs. Shared
 * detection helper so callers in `index.ts` don't re-implement the
 * regex and drift from the server's id shape.
 */
export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export async function getProject(
  config: Config,
  slugOrId: string,
): Promise<Project> {
  const path = isUuid(slugOrId)
    ? `/api/projects/${slugOrId}`
    : `/api/projects/by-slug/${encodeURIComponent(slugOrId)}`;
  const { project } = await request<{ project: Project }>(config, path);
  return project;
}

// ── Tasks ───────────────────────────────────────────────────────────────────

export interface Task {
  id: string;
  title: string;
  description?: string | null;
  status: string;
  priority: string;
  branchName?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  claimedByAgentId?: string | null;
  project?: { id?: string; name: string; slug: string };
}

export async function getClaimableTasks(config: Config): Promise<Task[]> {
  const { tasks } = await request<{ tasks: Task[] }>(config, "/api/tasks/claimable");
  return tasks;
}

export interface ProjectTasksFilters {
  status?: string[];
  priority?: string[];
  labels?: string[];
  unclaimed?: boolean;
  limit?: number;
}

export async function listProjectTasks(
  config: Config,
  projectId: string,
  filters: ProjectTasksFilters = {},
): Promise<Task[]> {
  const params = new URLSearchParams();
  if (filters.status && filters.status.length > 0) {
    params.set("status", filters.status.join(","));
  }
  if (filters.priority && filters.priority.length > 0) {
    params.set("priority", filters.priority.join(","));
  }
  if (filters.labels && filters.labels.length > 0) {
    params.set("labels", filters.labels.join(","));
  }
  if (filters.unclaimed) {
    params.set("unclaimed", "true");
  }
  if (filters.limit !== undefined) {
    params.set("limit", String(filters.limit));
  }
  const qs = params.toString();
  const path = `/api/projects/${projectId}/tasks${qs ? `?${qs}` : ""}`;
  const { tasks } = await request<{ tasks: Task[] }>(config, path);
  return tasks;
}

/**
 * Backfills `project` on each task from the browse-mode list endpoint
 * (`/api/projects/:id/tasks`, listProjectTasks above). Unlike the global
 * claimable slice (getClaimableTasks), that endpoint doesn't attach
 * `project` per row -- backend/src/routes/tasks.ts's taskListInclude has no
 * project relation, since every row already shares the project the caller
 * filtered by. Without this, `tasks list --project`'s table left the
 * PROJECT column blank (task e7911cdd). `t.project ?? ...` is a no-op if the
 * backend ever starts returning it itself.
 */
export function withProject(tasks: Task[], project: Pick<Project, "id" | "name" | "slug">): Task[] {
  return tasks.map((t) => ({
    ...t,
    project: t.project ?? { id: project.id, name: project.name, slug: project.slug },
  }));
}

export async function getTask(config: Config, taskId: string): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config,
    `/api/tasks/${taskId}`,
  );
  return task;
}

// ── Task-id prefix resolution ─────────────────────────────────────────────
//
// `get`/`start`/`finish`/`comment` and friends accept either a full UUID or
// a short prefix (task e7911cdd). There is no dedicated task-search
// endpoint, and adding one is out of scope (backend changes not allowed for
// this task), so resolution reuses the widest existing read affordance: GET
// /api/tasks/claimable normally answers "what can I claim right now?"
// (status=open, unclaimed), but passing an explicit `status` list flips it
// into a search across every status and claim state -- still scoped to the
// caller's team (backend/src/routes/tasks.ts, `isExplicitSearch`). That is
// the pool `resolveTaskId` (resolve.ts) matches a prefix against.
//
// `tasks list` shows the newest tasks first, so the search sorts
// `createdAt:desc` too -- with the endpoint's own default (`asc`), the
// search would scan the OLDEST tasks first and could miss the very ids a
// user just copied out of `tasks list` (the newest ones) once a team has
// more than one page of tasks. Pages are followed via `nextCursor` until a
// match resolves or the pool is exhausted, capped at
// SEARCH_TASK_POOL_MAX_PAGES pages of `limit` each (default: 10 * 200 =
// 2000 tasks) so a prefix with zero matches on a very large team can't page
// forever. Hitting the cap without a match is disclosed to the caller (see
// resolve.ts) rather than silently reported as "no such task" -- it may
// just be further back than this search went.
// "backlog" is included (D18 revision): the backend's `/tasks/claimable` accepts it as an explicit-search-only
// status value (checked per workflow, backend/src/services/task-status-input.ts) that does not
// change claim eligibility -- a backlog task found this way is still 403
// backlog_not_promoted at start/claim time until a human promotes it. This
// only makes backlog tasks reachable by id-prefix search, which previously
// required the full UUID.
//
// The six names above are the built-in workflow's states plus backlog and
// abandoned. A project may store a workflow with other state names, and the
// endpoint's status filter accepts the states of every workflow row in the
// team (the backend judges the names), so a task sitting in such a state would
// never show up in a pool filtered by the six. searchTaskPool therefore runs a
// second pass over those names when the first pass finds nothing (see
// listCustomTaskStatuses); the common case, a prefix that resolves in the
// built-in pool, costs no extra request.
export const ALL_TASK_STATUSES = ["backlog", "open", "in_progress", "review", "done", "abandoned"];
export const SEARCH_TASK_POOL_MAX_PAGES = 10;

// A task status is a state name of a workflow. The workflow API stores names
// that match [a-z0-9_]+; the length bound keeps a client from sending what no
// backend row could hold. Which names exist is the backend's call: it answers
// a well-formed but unknown name with a 400 the CLI shows unchanged.
export const STATUS_NAME_MAX_LENGTH = 64;
const STATUS_NAME_PATTERN = /^[a-z0-9_]+$/;
export function isStatusName(value: string): boolean {
  return value.length <= STATUS_NAME_MAX_LENGTH && STATUS_NAME_PATTERN.test(value);
}

/**
 * The state names of the projects' workflows that are not in
 * ALL_TASK_STATUSES, i.e. the extra statuses a task can sit in. One workflow
 * list per project the caller can see. `complete` is false when a project's
 * list could not be read (no access, an error), so the caller can say the
 * search may have missed a state instead of reporting "no such task".
 */
export async function listCustomTaskStatuses(
  config: Config,
): Promise<{ names: string[]; complete: boolean }> {
  const builtIn = new Set(ALL_TASK_STATUSES);
  const names = new Set<string>();
  let complete = true;
  let projects: Project[];
  try {
    projects = await listProjects(config);
  } catch {
    return { names: [], complete: false };
  }
  const lists = await Promise.all(
    projects.map(async (p) => {
      try {
        const { workflows } = await request<{
          workflows: { definition?: { states?: { name?: unknown }[] } }[];
        }>(config, `/api/projects/${p.id}/workflows`);
        return workflows;
      } catch {
        complete = false;
        return [];
      }
    }),
  );
  for (const workflows of lists) {
    for (const w of workflows) {
      for (const st of w.definition?.states ?? []) {
        if (typeof st?.name === "string" && isStatusName(st.name) && !builtIn.has(st.name)) {
          names.add(st.name);
        }
      }
    }
  }
  return { names: [...names].sort(), complete };
}

export type PrefixMatch =
  | { kind: "unique"; id: string }
  | { kind: "none" }
  | { kind: "ambiguous"; matches: Task[] };

/**
 * Pure matcher: case-insensitive prefix match of `prefix` against each
 * task's id in `pool`. Zero matches and multiple matches are both reported
 * distinctly (never silently resolved to a guess) so the caller can render
 * a clear error with the full candidate list.
 */
export function matchTaskIdPrefix(pool: Task[], prefix: string): PrefixMatch {
  const lower = prefix.toLowerCase();
  const matches = pool.filter((t) => t.id.toLowerCase().startsWith(lower));
  if (matches.length === 1) return { kind: "unique", id: matches[0]!.id };
  if (matches.length === 0) return { kind: "none" };
  return { kind: "ambiguous", matches };
}

interface TaskPoolPage {
  tasks: Task[];
  nextCursor: string | null;
}

async function fetchTaskPoolPage(
  config: Config,
  limit: number,
  cursor: string | undefined,
  statuses: readonly string[],
): Promise<TaskPoolPage> {
  const params = new URLSearchParams();
  params.set("status", statuses.join(","));
  params.set("limit", String(limit));
  params.set("sort", "createdAt:desc");
  if (cursor) params.set("cursor", cursor);
  return request<TaskPoolPage>(config, `/api/tasks/claimable?${params.toString()}`);
}

export interface SearchTaskPoolResult {
  match: PrefixMatch;
  /** How many tasks were scanned across every page fetched. */
  searched: number;
  /** True when SEARCH_TASK_POOL_MAX_PAGES was hit with pages still remaining. */
  capped: boolean;
  /**
   * Present (true) only when the pass over custom workflow states ran and some
   * project's workflow list could not be read, so a task in a state only that
   * workflow has may not have been searched.
   */
  customStatesIncomplete?: true;
}

interface PoolPass {
  match: PrefixMatch;
  seen: number;
  capped: boolean;
}

/** Pages one status set newest-first until the prefix resolves or the pool ends. */
async function searchStatuses(
  config: Config,
  prefix: string,
  limit: number,
  statuses: readonly string[],
): Promise<PoolPass> {
  const seen: Task[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SEARCH_TASK_POOL_MAX_PAGES; page++) {
    const { tasks, nextCursor } = await fetchTaskPoolPage(config, limit, cursor, statuses);
    seen.push(...tasks);
    const match = matchTaskIdPrefix(seen, prefix);
    if (match.kind !== "none" || !nextCursor) {
      return { match, seen: seen.length, capped: false };
    }
    cursor = nextCursor;
  }
  return { match: { kind: "none" }, seen: seen.length, capped: true };
}

// The status filter of the pool endpoint is checked per team: a state name
// that exists in a workflow the caller can see but not in the searched team
// comes back as `400 invalid status: <name>; must be one of ...`. The names
// are candidates, so such a name is dropped and the pass retried.
function rejectedStatus(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || err.status !== 400) return undefined;
  const body = err.body as { message?: unknown } | null;
  const m = typeof body?.message === "string" ? /^invalid status: (\S+);/.exec(body.message) : null;
  return m?.[1];
}

/**
 * Searches the team's task pool for `prefix`, newest tasks first, following
 * `nextCursor` until a unique match is found, an ambiguous match is
 * confirmed, or the pool is exhausted -- whichever comes first. Bounded by
 * SEARCH_TASK_POOL_MAX_PAGES so a prefix with zero matches on a very large
 * team can't page forever; `capped` tells the caller whether that bound
 * (rather than a genuinely exhausted pool) is why nothing was found.
 *
 * The first pass covers ALL_TASK_STATUSES. When it finds nothing, a second
 * pass covers the custom workflow states (listCustomTaskStatuses), paged the
 * same way with its own page budget, so a task in a state no built-in workflow
 * has is still reachable by its id prefix. A prefix that already resolves, or
 * is ambiguous, in the first pass is not widened.
 */
export async function searchTaskPool(
  config: Config,
  prefix: string,
  limit = 200,
): Promise<SearchTaskPoolResult> {
  const first = await searchStatuses(config, prefix, limit, ALL_TASK_STATUSES);
  if (first.match.kind !== "none") {
    return { match: first.match, searched: first.seen, capped: false };
  }

  const custom = await listCustomTaskStatuses(config);
  let names = custom.names;
  let second: PoolPass = { match: { kind: "none" }, seen: 0, capped: false };
  while (names.length > 0) {
    try {
      second = await searchStatuses(config, prefix, limit, names);
      break;
    } catch (err) {
      const rejected = rejectedStatus(err);
      if (rejected === undefined || !names.includes(rejected)) throw err;
      names = names.filter((n) => n !== rejected);
    }
  }

  return {
    match: second.match,
    searched: first.seen + second.seen,
    capped: first.capped || second.capped,
    ...(custom.complete ? {} : { customStatesIncomplete: true as const }),
  };
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  priority?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  workflowId?: string;
  dueAt?: string;
  externalRef?: string;
  labels?: string[];
  // Explicit debug-flavor opt-in/out. When omitted the backend runs its
  // title/label heuristic at task_pickup; when set it persists
  // metadata.debugFlavor verbatim. See backend createTaskSchema.
  debugFlavor?: boolean;
  // Blocking task ids in the same project. Create-time only.
  dependsOn?: string[];
}

// POST /api/projects/:id/tasks returns { task, confidence } -- the same
// score/threshold/blocking/missing/nextActions envelope `respecTask` below
// already forwards in full. A low score never blocks creation (task e7911cdd
// keeps the exit code informative, not gating); the caller just gets to see
// it instead of it being silently discarded.
export interface CreateTaskResult {
  task: Task;
  confidence: Confidence;
}

export async function createTask(
  config: Config,
  projectId: string,
  input: CreateTaskInput,
): Promise<CreateTaskResult> {
  return request<CreateTaskResult>(
    config,
    `/api/projects/${projectId}/tasks`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function claimTask(
  config: Config,
  taskId: string,
  force = false,
  forceReason?: string,
): Promise<Task> {
  const query = force
    ? `?force=true${forceReason !== undefined ? `&forceReason=${encodeURIComponent(forceReason.trim())}` : ""}`
    : "";
  const { task } = await request<{ task: Task }>(
    config, `/api/tasks/${taskId}/claim${query}`, { method: "POST" },
  );
  return task;
}

export async function releaseTask(config: Config, taskId: string): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config,
    `/api/tasks/${taskId}/release`,
    { method: "POST" },
  );
  return task;
}

export async function transitionTask(config: Config, taskId: string, status: string): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config, `/api/tasks/${taskId}/transition`,
    { method: "POST", body: JSON.stringify({ status }) },
  );
  return task;
}

export async function updateTask(config: Config, taskId: string, data: Record<string, unknown>): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config, `/api/tasks/${taskId}`,
    { method: "PATCH", body: JSON.stringify(data) },
  );
  return task;
}

// ── Respec ──────────────────────────────────────────────────────────────────
//
// Mirrors the QualityFinding/confidence shape computed by
// backend/src/lib/confidence.ts and echoed by POST /tasks/:id/respec (same
// shape as the create-time confidence surfacing). The CLI only renders
// score/threshold/blocking/missing/nextActions today (see
// format.ts#formatConfidence); `findings` is still typed and forwarded so
// --json consumers get the full payload.
export interface ConfidenceFinding {
  code: string;
  severity: "info" | "warning" | "blocking";
  dimension: string;
  message: string;
  suggestion?: string;
  keystone?: boolean;
}

export interface Confidence {
  score: number;
  threshold: number;
  enforcementMode: string;
  blocking: boolean;
  missing: string[];
  findings: ConfidenceFinding[];
  nextActions: string[];
}

export interface RespecInput {
  description?: string;
  templateData?: Record<string, unknown>;
}

export interface RespecResult {
  task: Task;
  confidence: Confidence;
}

/**
 * Re-spec a task's description/templateData in place. Backend requires the
 * task to be open and unclaimed (no work or review claim), and — for agent
 * actors — that the caller is the task's creator, unless the project has
 * allowNonCreatorRespec set. Returns the updated task plus the recalculated
 * confidence score (purely informational; a low score never blocks the
 * respec itself).
 */
export async function respecTask(
  config: Config,
  taskId: string,
  input: RespecInput,
): Promise<RespecResult> {
  return request<RespecResult>(
    config,
    `/api/tasks/${taskId}/respec`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function addComment(config: Config, taskId: string, content: string): Promise<unknown> {
  return request(config, `/api/tasks/${taskId}/comments`, {
    method: "POST",
    body: JSON.stringify({ content }),
  });
}

export async function getTaskInstructions(config: Config, taskId: string): Promise<unknown> {
  return request(config, `/api/tasks/${taskId}/instructions`);
}

// ── v2 verb API ─────────────────────────────────────────────────────────────
//
// Mirrors the agent-tasks v2 verb endpoints: pickup, start, finish, abandon,
// submit-pr. These supersede the v1 claim/release/transition/review surface
// (still callable via the helpers above for backwards compatibility). See
// agent-tasks `backend/src/routes/tasks.ts` for the canonical schema.

export interface PickupSignal {
  kind: "signal";
  signal: Signal;
}

export interface PickupReview {
  kind: "review";
  task: Task;
  project: Project;
}

export interface PickupWork {
  kind: "work";
  task: Task;
  project: Project;
}

export interface PickupIdle {
  kind: "idle";
}

export type PickupResult = PickupSignal | PickupReview | PickupWork | PickupIdle;

export async function taskPickup(config: Config): Promise<PickupResult> {
  return request<PickupResult>(config, "/api/tasks/pickup", { method: "POST" });
}

export interface StartResult {
  kind: "work" | "review";
  task: Task;
  project: Project;
  /** On a work claim, null when a finish from the start stage is refused
   *  because the workflow has no edge from it into the finish target (a
   *  multi-stage workflow moves the task forward with task_advance first). */
  expectedFinishState: string | null;
  /** Work claim only, sent only when non-empty: the stages task_advance can
   *  move the task to from the start stage. */
  advanceTargets?: string[];
}

/** `branchName` goes with the start, so a workflow that requires a branch on
 *  the start edge is met in this one call. The server keeps a branch the task
 *  already has. Without it the request has no body. */
export async function taskStart(
  config: Config,
  taskId: string,
  branchName?: string,
): Promise<StartResult> {
  return request<StartResult>(config, `/api/tasks/${taskId}/start`, {
    method: "POST",
    ...(branchName === undefined ? {} : { body: JSON.stringify({ branchName }) }),
  });
}

export type MergeMethod = "merge" | "squash" | "rebase";

export interface FinishWorkInput {
  result?: string;
  prUrl?: string;
  autoMerge?: boolean;
  mergeMethod?: MergeMethod;
}

export interface FinishReviewInput {
  result?: string;
  outcome: "approve" | "request_changes";
  autoMerge?: boolean;
  mergeMethod?: MergeMethod;
}

export type FinishInput = FinishWorkInput | FinishReviewInput;

export interface FinishResult {
  task: Task;
}

export async function taskFinish(
  config: Config,
  taskId: string,
  body: FinishInput,
  operationKey?: string,
): Promise<FinishResult> {
  const key = resolveOperationKey(operationKey, OPERATION_KEY_PATTERN, "finish");
  return request<FinishResult>(
    config,
    `/api/tasks/${taskId}/finish`,
    { method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": key } },
  );
}

export async function taskAbandon(
  config: Config,
  taskId: string,
  operationKey?: string,
): Promise<{ task: Task }> {
  const key = resolveOperationKey(operationKey, OPERATION_KEY_PATTERN, "abandon");
  return request<{ task: Task }>(
    config,
    `/api/tasks/${taskId}/abandon`,
    { method: "POST", headers: { "Idempotency-Key": key } },
  );
}

export interface SubmitPrInput {
  branchName: string;
  prUrl: string;
  prNumber: number;
}

export async function submitPr(
  config: Config,
  taskId: string,
  body: SubmitPrInput,
): Promise<{ task: Task }> {
  return request<{ task: Task }>(
    config,
    `/api/tasks/${taskId}/submit-pr`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export interface EffectiveGate {
  code: string;
  name: string;
  active: boolean;
  because: string;
  appliesTo: string[];
}

export async function getEffectiveGates(
  config: Config,
  projectId: string,
): Promise<EffectiveGate[]> {
  // Backend returns a Record<gateCode, EffectiveGate> under `effectiveGates`.
  // We flatten to an array so output formatting can iterate it directly.
  const { effectiveGates } = await request<{
    effectiveGates: Record<string, EffectiveGate>;
  }>(config, `/api/projects/${projectId}/effective-gates`);
  return Object.values(effectiveGates);
}

// ── Reviews ─────────────────────────────────────────────────────────────────

export async function reviewTask(config: Config, taskId: string, action: "approve" | "request_changes", comment?: string): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config, `/api/tasks/${taskId}/review`,
    { method: "POST", body: JSON.stringify({ action, comment }) },
  );
  return task;
}

export async function claimReview(config: Config, taskId: string): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config, `/api/tasks/${taskId}/review/claim`, { method: "POST" },
  );
  return task;
}

export async function releaseReview(config: Config, taskId: string): Promise<Task> {
  const { task } = await request<{ task: Task }>(
    config, `/api/tasks/${taskId}/review/release`, { method: "POST" },
  );
  return task;
}

// ── GitHub delegation ───────────────────────────────────────────────────────
//
// These three endpoints delegate GitHub operations (PR create/merge/comment)
// to the user who created the agent token, who must be a team member with
// GitHub connected and the matching `allowAgentPr*` consent. The server resolves
// that user at call time. The CLI just forwards the request.

export interface PullRequestRef {
  number: number;
  url: string;
  title?: string;
}

export interface CreatePullRequestInput {
  taskId: string;
  owner: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body?: string;
}

export async function createPullRequest(
  config: Config,
  input: CreatePullRequestInput,
  operationKey?: string,
): Promise<PullRequestRef> {
  const key = resolveOperationKey(operationKey, PR_OPERATION_KEY_PATTERN, "pr create");
  const { pullRequest } = await request<{ pullRequest: PullRequestRef }>(
    config,
    "/api/github/pull-requests",
    {
      method: "POST",
      body: JSON.stringify({ ...input, idempotencyKey: key }),
      headers: { "Idempotency-Key": key },
    },
  );
  return pullRequest;
}

export interface MergePullRequestInput {
  taskId: string;
  owner: string;
  repo: string;
  // snake_case matches the backend schema (GitHub's own merge API uses
  // the same casing). Don't "fix" this in a refactor — it would break
  // the wire format.
  merge_method?: "merge" | "squash" | "rebase";
}

export async function mergePullRequest(
  config: Config,
  prNumber: number,
  input: MergePullRequestInput,
  operationKey?: string,
): Promise<{ merged: boolean; sha?: string; message?: string }> {
  const key = resolveOperationKey(operationKey, OPERATION_KEY_PATTERN, "pr merge");
  return request<{ merged: boolean; sha?: string; message?: string }>(
    config,
    `/api/github/pull-requests/${prNumber}/merge`,
    {
      method: "POST",
      body: JSON.stringify({ ...input, idempotencyKey: key }),
      headers: { "Idempotency-Key": key },
    },
  );
}

export interface CommentPullRequestInput {
  taskId: string;
  owner: string;
  repo: string;
  body: string;
}

export async function commentPullRequest(
  config: Config,
  prNumber: number,
  input: CommentPullRequestInput,
): Promise<unknown> {
  return request(
    config,
    `/api/github/pull-requests/${prNumber}/comments`,
    { method: "POST", body: JSON.stringify(input) },
  );
}
