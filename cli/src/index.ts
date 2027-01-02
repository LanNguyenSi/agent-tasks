#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { loadConfig } from "./config.js";
import * as api from "./api.js";
import { resolveTaskId } from "./resolve.js";
import {
  formatTasks,
  formatTask,
  formatSignals,
  formatProjects,
  formatProject,
  formatPickup,
  formatStart,
  formatGates,
  formatRespec,
  formatCreate,
  type OutputMode,
} from "./format.js";

const program = new Command();

// --json and --quiet are mutually exclusive: a hard error rather than a
// silent precedence rule. This matches the CLI's existing flag-conflict
// convention elsewhere (--outcome/--pr-url and --auto-merge/request_changes
// in `tasks finish`, the browse-mode-flag guard in `tasks list`) and avoids
// a script that passes both by mistake silently losing its --json output
// with no indication why. Called at the top of every action that registers
// both flags, before any network call, so a conflicting *mutating* command
// (e.g. `tasks finish --json --quiet`) never performs a state change it
// then can't render.
function getMode(opts: { json?: boolean; quiet?: boolean }): OutputMode {
  if (opts.json && opts.quiet) {
    console.error("Error: --json and --quiet are mutually exclusive. Pick one.");
    process.exit(1);
  }
  if (opts.json) return "json";
  if (opts.quiet) return "quiet";
  return "table";
}

// The two release aliases stay the only way to hand a claim back for a caller
// that `tasks abandon` refuses.
const NO_WRITE_ACCESS_NOTE = " Without project write access, keep using this command: abandon is refused.";

// Single warning per process — repeated calls (e.g. piped scripts looping over
// many ids) shouldn't spam stderr more than once.
const warnedDeprecations = new Set<string>();
function warnDeprecated(oldCmd: string, newCmd: string, note = ""): void {
  if (warnedDeprecations.has(oldCmd)) return;
  warnedDeprecations.add(oldCmd);
  process.stderr.write(
    `[deprecated] '${oldCmd}' is a v1 alias; use '${newCmd}' (v2 verb API). Aliases will be removed in a future release.${note}\n`,
  );
}

// Minimum length the backend enforces for the operator override reason
// (`forceReason` on the claim route). Checked client-side so a too-short or
// missing reason fails before the network call with a clear message.
const MIN_FORCE_REASON_LENGTH = 10;

// Validates the `--force` / `--force-reason` pair of `tasks claim`. Returns an
// error message, or null when the combination is acceptable.
function checkForceFlags(force: boolean | undefined, reason: string | undefined): string | null {
  if (force) {
    if (reason === undefined || reason.trim().length < MIN_FORCE_REASON_LENGTH) {
      return `Error: --force requires --force-reason of at least ${MIN_FORCE_REASON_LENGTH} characters.`;
    }
    return null;
  }
  if (reason !== undefined) {
    return "Error: --force-reason is only valid together with --force.";
  }
  return null;
}

// Reads a `--file` argument for `tasks respec`: a JSON object with an
// optional `description` (string) and/or `templateData` (object) key. Exits
// with a usage error (before any network call) on a missing file, invalid
// JSON, wrong top-level shape, or a file that supplies neither key.
function readRespecFile(path: string): api.RespecInput {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    console.error(`Error: could not read --file '${path}': ${(err as Error).message}`);
    process.exit(1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`Error: --file '${path}' is not valid JSON: ${(err as Error).message}`);
    process.exit(1);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error(
      `Error: --file '${path}' must contain a JSON object with 'description' and/or 'templateData'.`,
    );
    process.exit(1);
  }
  const obj = parsed as Record<string, unknown>;
  const input: api.RespecInput = {};
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") {
      console.error(`Error: --file '${path}': 'description' must be a string.`);
      process.exit(1);
    }
    input.description = obj.description;
  }
  if (obj.templateData !== undefined) {
    if (typeof obj.templateData !== "object" || obj.templateData === null || Array.isArray(obj.templateData)) {
      console.error(`Error: --file '${path}': 'templateData' must be a JSON object.`);
      process.exit(1);
    }
    input.templateData = obj.templateData as Record<string, unknown>;
  }
  if (input.description === undefined && input.templateData === undefined) {
    console.error(
      `Error: --file '${path}' must contain 'description' and/or 'templateData'.`,
    );
    process.exit(1);
  }
  return input;
}

program
  .name("agent-tasks")
  .description("CLI client for agent-tasks — task management for local AI agents")
  .version("0.3.0");

// ── Signals ─────────────────────────────────────────────────────────────────

program
  .command("signals")
  .description("List signals (inbox)")
  .option("--unread", "Show unread signals (default)")
  .option("--acknowledged", "Show acknowledged signals")
  .option("--all", "Show all signals")
  .option("--limit <n>", "Max signals to return", "50")
  .option("--json", "JSON output")
  .option("--quiet", "Only signal IDs")
  .action(async (opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const status = opts.acknowledged ? "acknowledged" : opts.all ? "all" : "unread";
    const signals = await api.getSignals(config, status, Number(opts.limit));
    console.log(formatSignals(signals, mode));
  });

program
  .command("ack <signal-id>")
  .description("Acknowledge a signal")
  .option("--json", "JSON output")
  .action(async (signalId, opts) => {
    const config = loadConfig();
    const signal = await api.ackSignal(config, signalId);
    if (opts.json) {
      console.log(JSON.stringify(signal, null, 2));
    } else {
      console.log(`Acknowledged: ${signal.id}`);
    }
  });

// ── v2 verb API ─────────────────────────────────────────────────────────────
//
// `pickup` / `tasks start` / `tasks finish` / `tasks abandon` / `tasks submit-pr`
// are the canonical v2 surface. They mirror the MCP tools of the same name and
// supersede the v1 claim/release/transition/review subcommands further down
// (which still work but emit a deprecation warning).

program
  .command("pickup")
  .description("Pick up the next signal, review, or work item (v2)")
  .option("--json", "JSON output")
  .option("--quiet", "Only the id (signal id or task id)")
  .action(async (opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const result = await api.taskPickup(config);
    console.log(formatPickup(result, mode));
  });

// ── Tasks ───────────────────────────────────────────────────────────────────

const tasks = program
  .command("tasks")
  .description("Task operations");

tasks
  .command("start <task-id>")
  .description("Begin work on a task (v2 — atomic claim + transition)")
  .option(
    "--branch <name>",
    "Branch to record with the start, for a workflow that requires one to start (ignored when the task has a branch or is in review)",
  )
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const result = await api.taskStart(config, resolvedId, opts.branch);
    console.log(formatStart(result, mode));
  });

tasks
  .command("finish <task-id>")
  .description("Finish a task — work-claim or review-claim (v2)")
  .option("--result <text>", "Result summary")
  .option("--pr-url <url>", "PR URL (work-claim only; must be a github.com PR)")
  .option(
    "--outcome <outcome>",
    "Review outcome: approve | request_changes (review-claim only)",
  )
  .option(
    "--auto-merge",
    "Merge the PR as part of the finish: after an approve outcome (review claim), or for a work " +
      "claim only when the project's governanceMode is AUTONOMOUS (the backend rejects it otherwise)",
  )
  .option(
    "--merge-method <method>",
    "Merge method: merge | squash | rebase (default: squash)",
  )
  .option(
    "--operation-key <key>",
    "Idempotency key for this finish (1-128 chars: letters, digits, '.', '_', ':', '-'). " +
      "A fresh key is generated per invocation when omitted; passing the same --operation-key " +
      "again makes a retry idempotent only where the backend enforces operation keys " +
      "(a grounding-provisioned task); a legacy finish ignores the key, " +
      "so a retry there just re-runs the finish.",
  )
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    if (opts.outcome && !["approve", "request_changes"].includes(opts.outcome)) {
      console.error(
        `Error: --outcome must be 'approve' or 'request_changes' (got: ${opts.outcome})`,
      );
      process.exit(1);
    }
    if (opts.mergeMethod && !["merge", "squash", "rebase"].includes(opts.mergeMethod)) {
      console.error(
        `Error: --merge-method must be one of merge, squash, rebase (got: ${opts.mergeMethod})`,
      );
      process.exit(1);
    }
    if (opts.prUrl && opts.outcome) {
      console.error(
        "Error: --pr-url is for work-claim finish; --outcome is for review-claim finish. Pick one.",
      );
      process.exit(1);
    }
    // Backend's finishReviewSchema rejects this combination — surface it
    // as a clean CLI error instead of a 400 round-trip.
    if (opts.autoMerge && opts.outcome === "request_changes") {
      console.error(
        "Error: --auto-merge is not allowed with --outcome request_changes.",
      );
      process.exit(1);
    }

    // Validate before resolveTaskId so a bad --operation-key fails fast: an
    // id prefix would otherwise cost a GET to the search endpoint before
    // this rejection ever runs.
    api.assertValidOperationKey(opts.operationKey, api.OPERATION_KEY_PATTERN, "finish");

    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const body: api.FinishInput = opts.outcome
      ? { outcome: opts.outcome as "approve" | "request_changes" }
      : {};
    if (opts.result) body.result = opts.result;
    if (opts.prUrl && !opts.outcome) (body as api.FinishWorkInput).prUrl = opts.prUrl;
    if (opts.autoMerge) body.autoMerge = true;
    if (opts.mergeMethod) body.mergeMethod = opts.mergeMethod as api.MergeMethod;

    const result = await api.taskFinish(config, resolvedId, body, opts.operationKey);
    console.log(formatTask(result.task, mode));
  });

tasks
  .command("abandon <task-id>")
  .description("Release a claim without finishing (v2)")
  .option(
    "--operation-key <key>",
    "Idempotency key for this abandon (1-128 chars: letters, digits, '.', '_', ':', '-'). " +
      "A fresh key is generated per invocation when omitted; passing the same --operation-key " +
      "again makes a retry idempotent only where the backend enforces operation keys " +
      "(a grounding-provisioned task); a legacy abandon ignores the key, " +
      "so a retry there just re-runs the abandon.",
  )
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    // Same fail-fast ordering as `tasks finish`: reject before spending a
    // network call resolving an id prefix.
    api.assertValidOperationKey(opts.operationKey, api.OPERATION_KEY_PATTERN, "abandon");

    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const { task } = await api.taskAbandon(config, resolvedId, opts.operationKey);
    console.log(formatTask(task, mode));
  });

tasks
  .command("submit-pr <task-id>")
  .description("Attach branch + PR metadata to a work-claimed task (v2)")
  .requiredOption("--branch <name>", "Branch name")
  .requiredOption("--pr-url <url>", "PR URL (must be a github.com PR)")
  .requiredOption("--pr-number <n>", "PR number")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    const prNumber = Number(opts.prNumber);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      console.error(`Error: --pr-number must be a positive integer (got: ${opts.prNumber})`);
      process.exit(1);
    }
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const { task } = await api.submitPr(config, resolvedId, {
      branchName: opts.branch,
      prUrl: opts.prUrl,
      prNumber,
    });
    console.log(formatTask(task, mode));
  });

tasks
  .command("list")
  .description(
    "List tasks. Without --project: the global claimable slice. With --project: every task in that project that matches the filters.",
  )
  .option("-p, --project <slug-or-id>", "Restrict to one project (slug or UUID). Switches to browse mode.")
  .option(
    "-s, --status <csv>",
    "Filter by status (browse mode only). CSV of: backlog, open, in_progress, review, done, abandoned.",
  )
  .option(
    "--priority <csv>",
    "Filter by priority (browse mode only). CSV of: LOW, MEDIUM, HIGH, CRITICAL.",
  )
  .option(
    "-l, --labels <csv>",
    "Filter by labels (browse mode only). Matches tasks tagged with ANY of the listed labels.",
  )
  .option(
    "--unclaimed",
    "Only tasks with no active claim (browse mode only).",
  )
  .option("--limit <n>", "Max tasks to return (browse mode only, default 50, max 500)")
  .option("--json", "JSON output")
  .option("--quiet", "Only task IDs")
  .action(async (opts) => {
    const mode = getMode(opts);
    const config = loadConfig();

    if (!opts.project) {
      // Reject browse-only flags up front so they fail loudly instead of
      // silently being ignored; easier to diagnose than "I passed --status
      // and it returned everything anyway".
      const stray = [
        opts.status && "--status",
        opts.priority && "--priority",
        opts.labels && "--labels",
        opts.unclaimed && "--unclaimed",
        opts.limit && "--limit",
      ].filter(Boolean);
      if (stray.length > 0) {
        console.error(
          `Error: ${stray.join(", ")} require --project. Without --project, 'tasks list' returns the global claimable slice.`,
        );
        process.exit(1);
      }
      const taskList = await api.getClaimableTasks(config);
      console.log(formatTasks(taskList, mode));
      return;
    }

    // Browse mode. Validate enum-shaped filters before the network round-trip
    // so a typo fails fast.
    const splitCsv = (raw: string): string[] =>
      raw.split(",").map((v) => v.trim()).filter(Boolean);

    const statuses = opts.status ? splitCsv(opts.status) : undefined;
    if (statuses) {
      // A status is a workflow state name, and a project can store a workflow
      // with other names than the four built-in ones (plus backlog and
      // abandoned), so the CLI only checks the shape a stored name can have
      // and lets the backend judge which names exist: an unknown one comes
      // back as the backend's 400, shown unchanged. "backlog" is allowed here
      // (D18 revision): `tasks list --project` is browse/display, and the
      // project-scoped tasks endpoint already accepts it (checked per
      // workflow, backend/src/services/task-status-input.ts). Claim-oriented
      // commands (start, claim, ...) don't take a --status filter at all, so
      // this can't leak backlog into a claim path.
      const bad = statuses.find((s) => !api.isStatusName(s));
      if (bad) {
        console.error(
          `Error: invalid status '${bad}'. A status is a workflow state name: lowercase letters, digits and underscores, at most ${api.STATUS_NAME_MAX_LENGTH} characters (for example backlog, open, in_progress, review, done, abandoned, or a state of the project's workflow)`,
        );
        process.exit(1);
      }
    }

    const priorities = opts.priority ? splitCsv(opts.priority) : undefined;
    if (priorities) {
      const validPriorities = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
      const bad = priorities.find((p) => !validPriorities.includes(p));
      if (bad) {
        console.error(
          `Error: invalid priority '${bad}'. Expected one of: ${validPriorities.join(", ")} (case-sensitive)`,
        );
        process.exit(1);
      }
    }

    const labels = opts.labels ? splitCsv(opts.labels) : undefined;

    // CLI-side default: in browse mode we want a sane cap so an accidental
    // `at tasks list --project huge-project` doesn't dump thousands of rows.
    // The backend stays unbounded by default for the frontend dashboard's
    // sake; only the CLI opts in to the 50-row default.
    let limit = 50;
    if (opts.limit !== undefined) {
      const parsed = Number(opts.limit);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        console.error(`Error: --limit must be a positive integer (got: ${opts.limit})`);
        process.exit(1);
      }
      limit = parsed;
    }

    // Accept slug or UUID. In table mode we always resolve the *full*
    // project record: the project-scoped tasks endpoint doesn't attach
    // `project` to each row the way the global claimable slice does (see
    // api.withProject), so the full record is needed to backfill the
    // PROJECT column instead of leaving it blank. json/quiet output doesn't
    // render that column, so when --project is already a UUID we skip the
    // extra round-trip there and use it directly as the project id; a slug
    // still needs resolving regardless of mode, since the tasks endpoint
    // requires the UUID. Resolving via getProject (rather than trusting a
    // raw --project UUID as-is) also gives a bad UUID the same clean
    // "project not found" error a bad slug gets, instead of a confusing
    // 403/404 surfacing from the tasks call itself -- a project the token
    // has no access to 403s rather than 404s, so both are treated the same
    // here.
    let project: api.Project | undefined;
    let projectId: string;
    if (mode !== "table" && api.isUuid(opts.project)) {
      projectId = opts.project;
    } else {
      try {
        project = await api.getProject(config, opts.project);
      } catch (err) {
        if (err instanceof api.ApiError && (err.status === 404 || err.status === 403)) {
          console.error(
            `Error: project '${opts.project}' not found (no match for slug or id).`,
          );
          process.exit(1);
        }
        throw err;
      }
      projectId = project.id;
    }

    const taskList = await api.listProjectTasks(config, projectId, {
      status: statuses,
      priority: priorities,
      labels,
      unclaimed: opts.unclaimed,
      limit,
    });
    console.log(formatTasks(project ? api.withProject(taskList, project) : taskList, mode));
  });

tasks
  .command("get <task-id>")
  .description("Fetch a single task by id")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.getTask(config, resolvedId);
    console.log(formatTask(task, mode));
  });

tasks
  .command("create <project-slug-or-id>")
  .description("Create a task in a project")
  .requiredOption("-t, --title <title>", "Task title (required)")
  .option("-d, --description <text>", "Task description")
  .option(
    "-p, --priority <level>",
    "Priority: LOW | MEDIUM | HIGH | CRITICAL",
  )
  .option("-w, --workflow <id>", "Workflow id (UUID)")
  .option("--due-at <iso>", "Due date (ISO 8601)")
  .option("--external-ref <ref>", "External reference (idempotency key)")
  .option(
    "-l, --label <label>",
    "Label (repeatable)",
    (value: string, acc: string[]) => acc.concat(value),
    [] as string[],
  )
  .option("--debug-flavor", "Force debug-flavor classification (grounding hint at pickup)")
  .option("--no-debug-flavor", "Suppress debug-flavor classification (overrides the heuristic)")
  .option(
    "--depends-on <task-id>",
    "Blocking task id in the same project (repeatable)",
    (value: string, acc: string[]) => acc.concat(value),
    [] as string[],
  )
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (projectRef, opts) => {
    const mode = getMode(opts);
    // Validate priority BEFORE hitting the network so a typo fails fast
    // without a wasted round-trip to resolve the project slug.
    if (
      opts.priority &&
      !["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(opts.priority)
    ) {
      console.error(
        `Error: --priority must be one of LOW, MEDIUM, HIGH, CRITICAL (got: ${opts.priority})`,
      );
      process.exit(1);
    }

    const config = loadConfig();
    // Accept either a slug or a UUID. If it's a slug, resolve to id first
    // so we hit the canonical POST /api/projects/:id/tasks path. Wrap
    // the resolve error so a bad slug reads as "project not found"
    // rather than as a confusing CREATE failure.
    let projectId: string;
    if (api.isUuid(projectRef)) {
      projectId = projectRef;
    } else {
      try {
        projectId = (await api.getProject(config, projectRef)).id;
      } catch (err) {
        if (err instanceof api.ApiError && err.status === 404) {
          console.error(
            `Error: project '${projectRef}' not found (no match for slug or id).`,
          );
          process.exit(1);
        }
        throw err;
      }
    }

    const input: api.CreateTaskInput = { title: opts.title };
    if (opts.description) input.description = opts.description;
    if (opts.priority) input.priority = opts.priority;
    if (opts.workflow) input.workflowId = opts.workflow;
    if (opts.dueAt) input.dueAt = opts.dueAt;
    if (opts.externalRef) input.externalRef = opts.externalRef;
    if (opts.label && opts.label.length > 0) input.labels = opts.label;
    // commander yields debugFlavor undefined unless --debug-flavor /
    // --no-debug-flavor was passed, so an unset flag leaves the backend
    // heuristic in charge.
    if (opts.debugFlavor !== undefined) input.debugFlavor = opts.debugFlavor;
    if (opts.dependsOn && opts.dependsOn.length > 0) input.dependsOn = opts.dependsOn;

    const result = await api.createTask(config, projectId, input);
    console.log(formatCreate(result, mode));
  });

tasks
  .command("claim <task-id>")
  .description("[deprecated] Claim a task — use 'tasks start' (v2)")
  .option(
    "--force",
    "Operator override of the confidence gate (needs the confidence:override token scope and --force-reason)",
  )
  .option(
    "--force-reason <text>",
    `Justification for --force, at least ${MIN_FORCE_REASON_LENGTH} characters (recorded in the audit event)`,
  )
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    const forceError = checkForceFlags(opts.force, opts.forceReason);
    if (forceError) {
      console.error(forceError);
      process.exit(1);
    }
    warnDeprecated("tasks claim", "tasks start");
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.claimTask(config, resolvedId, opts.force, opts.forceReason);
    console.log(formatTask(task, mode));
  });

tasks
  .command("status <task-id> <status>")
  .description("[deprecated] Transition task status — use 'tasks start' / 'tasks finish' (v2)")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, status, opts) => {
    const mode = getMode(opts);
    warnDeprecated("tasks status", "tasks start / tasks finish");
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.transitionTask(config, resolvedId, status);
    console.log(formatTask(task, mode));
  });

tasks
  .command("release <task-id>")
  .description("[deprecated] Release a claimed task: use 'tasks abandon' (v2), or keep this command without project write access")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    warnDeprecated("tasks release", "tasks abandon", NO_WRITE_ACCESS_NOTE);
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.releaseTask(config, resolvedId);
    console.log(formatTask(task, mode));
  });

tasks
  .command("update <task-id>")
  .description("Update task fields (branchName, prUrl, prNumber, result)")
  .option("--branch <name>", "Branch name")
  .option("--pr-url <url>", "PR URL")
  .option("--pr-number <n>", "PR number")
  .option("--result <text>", "Result text")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const data: Record<string, unknown> = {};
    if (opts.branch) data.branchName = opts.branch;
    if (opts.prUrl) data.prUrl = opts.prUrl;
    if (opts.prNumber) data.prNumber = Number(opts.prNumber);
    if (opts.result) data.result = opts.result;
    if (Object.keys(data).length === 0) {
      console.error("Error: No fields to update. Use --branch, --pr-url, --pr-number, or --result.");
      process.exit(1);
    }
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.updateTask(config, resolvedId, data);
    console.log(formatTask(task, mode));
  });

tasks
  .command("respec <task-id>")
  .description(
    "Update a task's description/templateData in place and show the recalculated confidence " +
      "score. Requires the task to be open or backlog and unclaimed (no work claim, no review claim). " +
      "Agent callers must be the task's creator, unless the project has allowNonCreatorRespec " +
      "enabled or the task is in backlog; human callers need project write access.",
  )
  .option("--description <text>", "New task description (mutually exclusive with --file)")
  .option(
    "--template-data <json>",
    "New templateData as a JSON object string (mutually exclusive with --file)",
  )
  .option(
    "--file <path>",
    "JSON file with { description?, templateData? } (mutually exclusive with --description/--template-data)",
  )
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    const hasDescription = opts.description !== undefined;
    const hasTemplateData = opts.templateData !== undefined;
    const hasFile = opts.file !== undefined;

    if (hasFile && (hasDescription || hasTemplateData)) {
      console.error(
        "Error: --file cannot be combined with --description or --template-data. " +
          "Use --file alone, or --description/--template-data alone.",
      );
      process.exit(1);
    }
    if (!hasFile && !hasDescription && !hasTemplateData) {
      console.error(
        "Error: provide at least one of --description, --template-data, or --file.",
      );
      process.exit(1);
    }

    let input: api.RespecInput;
    if (hasFile) {
      input = readRespecFile(opts.file);
    } else {
      input = {};
      if (hasDescription) input.description = opts.description;
      if (hasTemplateData) {
        try {
          const parsed = JSON.parse(opts.templateData);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("not an object");
          }
          input.templateData = parsed as Record<string, unknown>;
        } catch {
          console.error(
            `Error: --template-data must be a valid JSON object string (got: ${opts.templateData}).`,
          );
          process.exit(1);
        }
      }
    }

    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const result = await api.respecTask(config, resolvedId, input);
    console.log(formatRespec(result, mode));
  });

tasks
  .command("comment <task-id> <message>")
  .description("Add a comment to a task")
  .action(async (taskId, message) => {
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    await api.addComment(config, resolvedId, message);
    console.log("Comment added.");
  });

tasks
  .command("instructions <task-id>")
  .description("Get task instructions (agent context)")
  .action(async (taskId) => {
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const instructions = await api.getTaskInstructions(config, resolvedId);
    console.log(JSON.stringify(instructions, null, 2));
  });

// ── Projects ────────────────────────────────────────────────────────────────

const projects = program
  .command("projects")
  .description("Project operations");

projects
  .command("list")
  .description("List all available projects")
  .option("--json", "JSON output")
  .option("--quiet", "Only project slugs")
  .action(async (opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const projectList = await api.listProjects(config);
    console.log(formatProjects(projectList, mode));
  });

projects
  .command("get <slug-or-id>")
  .description("Fetch a single project by slug or UUID")
  .option("--json", "JSON output")
  .option("--quiet", "Only project ID")
  .action(async (slugOrId, opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    const project = await api.getProject(config, slugOrId);
    console.log(formatProject(project, mode));
  });

projects
  .command("effective-gates <slug-or-id>")
  .description("Show which workflow gates apply to a project")
  .option("--json", "JSON output")
  .option("--quiet", "Only the names of gates that apply")
  .action(async (slugOrId, opts) => {
    const mode = getMode(opts);
    const config = loadConfig();
    // Gate endpoint takes the UUID — resolve slug first if needed.
    const projectId = api.isUuid(slugOrId)
      ? slugOrId
      : (await api.getProject(config, slugOrId)).id;
    const gates = await api.getEffectiveGates(config, projectId);
    console.log(formatGates(gates, mode));
  });

// ── GitHub delegation ───────────────────────────────────────────────────────

const github = program
  .command("github")
  .description("GitHub delegation operations");

const githubPr = github.command("pr").description("Pull request operations");

githubPr
  .command("create")
  .description("Create a pull request via GitHub delegation and record it on the task (needs the work claim, task in a work state)")
  .requiredOption("--task <id>", "Task id the PR belongs to")
  .requiredOption("--owner <owner>", "GitHub repo owner")
  .requiredOption("--repo <repo>", "GitHub repo name")
  .requiredOption("--head <branch>", "Head branch")
  .requiredOption("--base <branch>", "Base branch")
  .requiredOption("--title <title>", "PR title")
  .option("--body <text>", "PR body")
  .option(
    "--operation-key <key>",
    "Idempotency key for this create (1-255 printable ASCII chars, no whitespace). " +
      "A fresh key is generated per invocation when omitted; to retry a timed-out create " +
      "idempotently, pass the same --operation-key again.",
  )
  .option("--json", "JSON output")
  .action(async (opts) => {
    const config = loadConfig();
    const pr = await api.createPullRequest(config, {
      taskId: opts.task,
      owner: opts.owner,
      repo: opts.repo,
      head: opts.head,
      base: opts.base,
      title: opts.title,
      body: opts.body,
    }, opts.operationKey);
    if (opts.json) {
      console.log(JSON.stringify(pr, null, 2));
    } else {
      console.log(`PR #${pr.number}: ${pr.url}`);
    }
  });

githubPr
  .command("merge <pr-number>")
  .description("Merge a pull request via GitHub delegation")
  .requiredOption("--task <id>", "Task id the PR belongs to")
  .requiredOption("--owner <owner>", "GitHub repo owner")
  .requiredOption("--repo <repo>", "GitHub repo name")
  .option(
    "--method <method>",
    "Merge method: merge | squash | rebase (default: squash)",
    "squash",
  )
  .option(
    "--operation-key <key>",
    "Idempotency key for this merge (1-128 chars: letters, digits, '.', '_', ':', '-'). " +
      "A fresh key is generated per invocation when omitted; to retry a timed-out merge " +
      "idempotently, pass the same --operation-key again.",
  )
  .option("--json", "JSON output")
  .action(async (prNumberStr, opts) => {
    const prNumber = Number(prNumberStr);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      console.error(`Error: pr-number must be a positive integer (got: ${prNumberStr})`);
      process.exit(1);
    }
    if (!["merge", "squash", "rebase"].includes(opts.method)) {
      console.error(`Error: --method must be one of merge, squash, rebase (got: ${opts.method})`);
      process.exit(1);
    }
    const config = loadConfig();
    const result = await api.mergePullRequest(config, prNumber, {
      taskId: opts.task,
      owner: opts.owner,
      repo: opts.repo,
      merge_method: opts.method as "merge" | "squash" | "rebase",
    }, opts.operationKey);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Merged: ${result.merged}${result.sha ? ` (${result.sha})` : ""}`);
    }
  });

githubPr
  .command("comment <pr-number> <body>")
  .description("Comment on a pull request via GitHub delegation")
  .requiredOption("--task <id>", "Task id the PR belongs to")
  .requiredOption("--owner <owner>", "GitHub repo owner")
  .requiredOption("--repo <repo>", "GitHub repo name")
  .action(async (prNumberStr, body, opts) => {
    const prNumber = Number(prNumberStr);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      console.error(`Error: pr-number must be a positive integer (got: ${prNumberStr})`);
      process.exit(1);
    }
    const config = loadConfig();
    await api.commentPullRequest(config, prNumber, {
      taskId: opts.task,
      owner: opts.owner,
      repo: opts.repo,
      body,
    });
    console.log(`Commented on PR #${prNumber}.`);
  });

// ── Review ──────────────────────────────────────────────────────────────────

const review = program
  .command("review")
  .description("Review operations");

review
  .command("approve <task-id>")
  .description("[deprecated] Approve a task; use 'tasks finish --outcome approve' (v2). An agent token must hold the review claim first")
  .option("-c, --comment <text>", "Review comment")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    warnDeprecated("review approve", "tasks finish --outcome approve");
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.reviewTask(config, resolvedId, "approve", opts.comment);
    console.log(formatTask(task, mode));
  });

review
  .command("request-changes <task-id>")
  .description("[deprecated] Request changes; use 'tasks finish --outcome request_changes' (v2). An agent token must hold the review claim first")
  .option("-c, --comment <text>", "Review comment")
  .option("--json", "JSON output")
  .option("--quiet", "Only task ID")
  .action(async (taskId, opts) => {
    const mode = getMode(opts);
    warnDeprecated("review request-changes", "tasks finish --outcome request_changes");
    const config = loadConfig();
    const resolvedId = await resolveTaskId(config, taskId);
    const task = await api.reviewTask(config, resolvedId, "request_changes", opts.comment);
    console.log(formatTask(task, mode));
  });

review
  .command("claim <task-id>")
  .description("[deprecated] Claim the review lock — use 'tasks start' (v2 polymorphic)")
  .option("--json", "JSON output")
  .action(async (taskId, opts) => {
    warnDeprecated("review claim", "tasks start");
    const config = loadConfig();
    const task = await api.claimReview(config, taskId);
    if (opts.json) console.log(JSON.stringify(task, null, 2));
    else console.log(`Review claimed: ${task.id}`);
  });

review
  .command("release <task-id>")
  .description("[deprecated] Release the review lock: use 'tasks abandon' (v2), or keep this command without project write access")
  .action(async (taskId) => {
    warnDeprecated("review release", "tasks abandon", NO_WRITE_ACCESS_NOTE);
    const config = loadConfig();
    await api.releaseReview(config, taskId);
    console.log("Review lock released.");
  });

// ── Run ─────────────────────────────────────────────────────────────────────

program.parseAsync().catch((err) => {
  if (err instanceof api.ApiError) {
    console.error(`API error (${err.status}): ${JSON.stringify(err.body, null, 2)}`);
  } else {
    console.error(`Error: ${err.message}`);
  }
  process.exit(1);
});
