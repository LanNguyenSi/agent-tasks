"use client";

// TaskDetail: orchestration layer for the task detail surface.
//
// Renders in two contexts:
//   variant="modal" (default) — inside a Modal overlay, title carried by
//     the Modal's own heading (default <h2>), so the section titles below it
//     are <h3>; the TaskHeader component renders only the action row.
//   variant="page" — on /tasks/[id]; TaskHeader renders breadcrumb + H1 +
//     action row; the section titles stay <h2>; no Modal wrapper.
//
// WORKFLOW GATE: status changes only happen through the gated transition
// buttons (handleAdvance). The status Select has been intentionally removed
// from edit mode to prevent bypassing workflow gate policies via raw PATCH.
// This closes the gate bypass documented in the UI overhaul audit (HIGH).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  updateTask,
  deleteTask,
  releaseTask,
  startTask,
  createComment,
  deleteComment,
  addDependency,
  removeDependency,
  reviewTask,
  transitionTask,
  adminReleaseClaim,
  ApiRequestError,
  type User,
  type Task,
  type Comment,
  type WorkflowTransition,
  type EnforcementMode,
  type TaskConfidenceDetail,
} from "../lib/api";
import {
  calculateConfidence,
  resolveEffectiveThreshold,
  resolveConfidenceWarning,
  TASK_TYPES,
  type TaskType,
  type TaskTypeThresholds,
  type TemplateFields,
} from "../lib/confidence";
import { parseChecklistProgress } from "../lib/checklist";
import { isResolvedBlocker } from "../lib/blockerStatus";
import { isHttpUrl, parsePrNumberFromUrl } from "../lib/pr";
import { buildSavedTemplateData } from "../lib/templateData";
import type { TemplateDataEdits } from "../lib/templateData";
import { formatRelativeTime, formatAbsoluteDate, toLocalDayInput } from "../lib/time";
import ConfidenceBadge, { getConfidenceTier } from "./ConfidenceBadge";
import ImprovementPanel from "./task-detail/ImprovementPanel";
import Markdown from "./Markdown";
import TaskArtifactsSection from "./TaskArtifactsSection";
import TaskAttachmentsSection from "./TaskAttachmentsSection";
import { Button } from "./ui/Button";
import CollapsibleSection from "./ui/CollapsibleSection";
import ConfirmDialog from "./ui/ConfirmDialog";
import FormField from "./ui/FormField";
import InlineConfirmDelete from "./ui/InlineConfirmDelete";
import Modal from "./ui/Modal";
import Select from "@/components/ui/Select";
import { Icon } from "./ui/Icon";
import { KeyHint } from "./ui/KeyHint";
import { humanizeField } from "../lib/humanizeField";
import { taskFromBoardHref } from "../lib/routes";
import TaskHeader, { type AdvanceAction, type StatusOverrideResult } from "./task-detail/TaskHeader";
import TaskMetaSidebar from "./task-detail/TaskMetaSidebar";
import ReviewPanel from "./task-detail/ReviewPanel";
import CommentList from "./task-detail/CommentList";

type Priority = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

// ── Template field config ──────────────────────────────────────────────────
// One entry per editable templateData key. Drives BOTH view and edit rendering,
// replacing the 9 copy-pasted blocks that existed before.
// agentPrompt uses kind:'text' → rendered as <pre> in view, mono textarea in edit.
// All other markdown fields use kind:'markdown' → rendered with <Markdown>.

type FieldKind = "text" | "markdown";

interface TemplateFieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  rows?: number;
  mono?: boolean;
}

const TEMPLATE_FIELD_DEFS: TemplateFieldDef[] = [
  { key: "goal",               label: "Goal",                kind: "markdown", rows: 2 },
  { key: "acceptanceCriteria", label: "Acceptance Criteria", kind: "markdown", rows: 3 },
  { key: "context",            label: "Context",             kind: "markdown", rows: 2 },
  { key: "constraints",        label: "Constraints",         kind: "markdown", rows: 2 },
  { key: "scope",              label: "Scope",               kind: "markdown", rows: 2 },
  { key: "outOfScope",         label: "Out of Scope",        kind: "markdown", rows: 2 },
  { key: "dependencies",       label: "Dependencies",        kind: "markdown", rows: 2 },
  { key: "risk",               label: "Risk",                kind: "markdown", rows: 2 },
  { key: "agentPrompt",        label: "Agent Prompt",        kind: "text",     rows: 4, mono: true },
];

// ── Helpers ────────────────────────────────────────────────────────────────

// A due date is entered as the viewer's local midnight. `toLocalDayInput`
// (lib/time.ts) reads the local day back out of the stored instant for the
// date field; the save sends `dueAt` only when that day was changed, so a
// stored instant the field cannot express (another zone, a time of day) is
// never rewritten by saving another field.
function toIsoDateOrNull(value: string): string | null {
  if (!value) return null;
  return new Date(`${value}T00:00:00`).toISOString();
}

function buildEdits(
  td: Record<string, string>,
  taskType: TaskType | "",
): TemplateDataEdits {
  return {
    goal:               td.goal               ?? "",
    acceptanceCriteria: td.acceptanceCriteria  ?? "",
    context:            td.context             ?? "",
    constraints:        td.constraints         ?? "",
    scope:              td.scope               ?? "",
    outOfScope:         td.outOfScope          ?? "",
    dependencies:       td.dependencies        ?? "",
    risk:               td.risk                ?? "",
    agentPrompt:        td.agentPrompt         ?? "",
    taskType,
  };
}

// ── Component ──────────────────────────────────────────────────────────────

export interface TaskDetailProps {
  task: Task;
  tasks: Task[];
  user: User | null;
  templateFields: TemplateFields | null;
  confidenceThreshold: number;
  /** M2 (task b8629b99): optional per-task-type override of confidenceThreshold
   *  (project.taskTypeThresholds). Feeds the Agent Template badge's effective-
   *  threshold derivation (resolveEffectiveThreshold) so a typed task with an
   *  override shows the SAME above/below-threshold verdict the /start claim
   *  gate enforces, instead of comparing against the flat project threshold
   *  alone. null/undefined when the project never set an override — every
   *  type then falls through to `confidenceThreshold` as before. */
  taskTypeThresholds?: TaskTypeThresholds | null;
  /** M2 (task a9dc7e58): the project's confidence-gate enforcement mode
   *  (`project.enforcementMode`). Only `BLOCK` actually stops an agent
   *  claim server-side (see backend lib/enforcement-mode.ts); `WARN` and
   *  `OFF` are advisory-only. The Agent Template badge's below-threshold
   *  copy branches on this so it never claims a claim is blocked when the
   *  project isn't actually blocking it. `null`/`undefined` (row predates
   *  the column, or the caller hasn't threaded it) is treated the same as
   *  `WARN` — the backend's own default for an unset mode — rather than
   *  assumed to be blocking. */
  enforcementMode: EnforcementMode | null;
  requireDistinctReviewer?: boolean;
  /** True for a human who is a team ADMIN or a per-project PROJECT_ADMIN
   * (derived from `projectCanAdmin(project)`, which, unlike `team?.role`
   * or `accessRole`, also covers per-project-only admins and team members
   * holding a PROJECT_ADMIN grant). Gates the status-override and
   * admin claim-release controls in TaskHeader / TaskMetaSidebar, and is
   * threaded through as `canManageAll` to TaskAttachmentsSection /
   * TaskArtifactsSection to gate the delete affordance on attachments and
   * artifacts the viewer did not create. Defaults to false so callers that
   * don't thread it simply don't expose the admin controls, rather than
   * erroring. */
  isProjectAdmin?: boolean;
  /** True for a human with project write access (see
   * `isProjectWriteRole` in lib/api.ts). Gates every control whose route
   * requires `requireProjectWrite`: the header's actions and editor, the
   * review panel, the comment box, the delete controls of comments,
   * attachments and artifacts, the attachment upload, the label editor and
   * the rewrite suggestion; write-tier, not admin-only (deleting another
   * user's attachment also needs `isProjectAdmin`). Releasing an own claim
   * needs no write access and stays. Defaults to false so callers that don't
   * thread it don't show these controls. */
  isProjectWrite?: boolean;
  /** Effective-workflow edges, used to constrain the admin status-override
   * dropdown to targets the backend will accept (force bypasses `requires`
   * gates, not edge existence). null = not loaded → fall back to base states. */
  workflowTransitions?: WorkflowTransition[] | null;
  /** Open directly in edit mode (e.g. from the create-confidence panel's
   *  "Edit task"), so the user lands on the editors for the missing fields. */
  initialEditing?: boolean;
  /**
   * M4 (task 67526c1c): the authoritative confidence detail from
   * GET /tasks/:id/instructions (lib/api.ts#getTaskConfidenceDetail),
   * fetched by the caller — TaskDetail does no fetching of its own. Renders
   * as <ImprovementPanel> above the description editor when present;
   * omitted entirely when null/undefined (the fetch failed, or the caller
   * — e.g. the board modal — never requested it).
   */
  improvementPanel?: TaskConfidenceDetail | null;
  /** M4 (task fc4f2dc7): project.aiHelpersEnabled -- gates the
   *  ImprovementPanel's opt-in "Suggest improvement" (LLM rewrite) button.
   *  Defaults to false so callers that don't thread it (e.g. the dashboard
   *  modal, which doesn't wire `improvementPanel` either yet) simply don't
   *  show the button. */
  aiHelpersEnabled?: boolean;
  onUpdate: (task: Task) => void;
  onDelete: (taskId: string) => void;
  onClose: () => void;
  onError: (message: string) => void;
  /**
   * "modal" (default) renders inside the Modal primitive.
   * "page" renders the bare detail for the full-page /tasks/[id] route.
   */
  variant?: "modal" | "page";
  // Breadcrumb data — supplied by the page context only
  teamId?: string;
  projectName?: string;
  projectId?: string;
  /** Validated list URL the page was opened from; adds a "Tasks" breadcrumb
   * crumb (page variant only). */
  backHref?: string | null;
}

// The detail is bound to one task: every piece of local and child state (drafts,
// prompts, busy flags, edit mode) lives in TaskDetailBody, which React replaces
// with a fresh instance when the task id changes. A request started for the
// previous task settles into an unmounted instance, so it cannot touch the new
// task's inputs or busy state; what it reports upward (onUpdate, onDelete,
// onError) carries its own task and is for the parent to place by id. A
// re-render with the same id (a poll refresh) keeps the instance, and with it
// what the user typed.
export default function TaskDetail(props: TaskDetailProps) {
  return <TaskDetailBody key={props.task.id} {...props} />;
}

function TaskDetailBody({
  task,
  tasks,
  user,
  templateFields,
  confidenceThreshold,
  taskTypeThresholds = null,
  enforcementMode,
  requireDistinctReviewer = false,
  isProjectAdmin = false,
  isProjectWrite = false,
  workflowTransitions = null,
  improvementPanel = null,
  aiHelpersEnabled = false,
  onUpdate,
  onDelete,
  onClose,
  onError,
  variant = "modal",
  initialEditing = false,
  teamId,
  projectName,
  projectId,
  backHref,
}: TaskDetailProps) {
  // Heading level of the four sections (Description, Agent Template, Agent
  // Output, Comments), derived from the variant in one place so they always
  // sit directly below the task title in the heading outline: in the dialog
  // the title is the Modal's level-2 heading and the sections are level 3; on
  // the page the title is the level-1 <h1> and the sections stay level 2. The
  // same number is handed to every <Markdown> as its required `sectionLevel`,
  // which ranks the headings an author wrote in a text below this section
  // (see components/Markdown.tsx).
  const sectionLevel = variant === "modal" ? 3 : 2;
  const SectionHeading = `h${sectionLevel}` as const;

  const [editRequested, setIsEditing] = useState(false);
  // The editor is a write control: without write access it never opens, also
  // not through `initialEditing` or the keyboard shortcut.
  const isEditing = editRequested && isProjectWrite;
  const [savingTask, setSavingTask] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  const [showDeleteTaskConfirm, setShowDeleteTaskConfirm] = useState(false);
  const [backlogActionBusy, setBacklogActionBusy] = useState(false);
  const [showDiscardTaskConfirm, setShowDiscardTaskConfirm] = useState(false);
  const [claimBusy, setClaimBusy] = useState(false);
  const [advanceBusy, setAdvanceBusy] = useState(false);
  const [adminReleaseBusy, setAdminReleaseBusy] = useState(false);
  const [labelsBusy, setLabelsBusy] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [resultExpanded, setResultExpanded] = useState(false);
  const [reviewComment, setReviewComment] = useState("");
  const [depPickerValue, setDepPickerValue] = useState("");
  const [commentText, setCommentText] = useState("");
  const [submittingComment, setSubmittingComment] = useState(false);
  const [resultOverflows, setResultOverflows] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  const reviewSectionRef = useRef<HTMLElement>(null);

  // Edit-mode field state (status intentionally excluded — transitions only
  // happen through the gated advance buttons, never via direct status PATCH).
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editPriority, setEditPriority] = useState<Priority>("MEDIUM");
  const [editDueAt, setEditDueAt] = useState("");
  const [editBranchName, setEditBranchName] = useState("");
  const [editPrUrl, setEditPrUrl] = useState("");
  const [editTaskType, setEditTaskType] = useState<TaskType | "">("");
  // All 9 string templateData fields consolidated into one record.
  const [editTemplateData, setEditTemplateData] = useState<Record<string, string>>({});

  const getField = (key: string): string => editTemplateData[key] ?? "";
  const setField = (key: string, value: string): void =>
    setEditTemplateData((prev) => ({ ...prev, [key]: value }));

  const initEditState = useCallback(() => {
    setEditTitle(task.title);
    setEditDescription(task.description ?? "");
    setEditPriority(task.priority);
    setEditDueAt(toLocalDayInput(task.dueAt));
    setEditBranchName(task.branchName ?? "");
    setEditPrUrl(task.prUrl ?? "");
    setEditTaskType(task.templateData?.taskType ?? "");
    const td = task.templateData as Record<string, string | undefined> | null;
    setEditTemplateData({
      goal:               td?.goal               ?? "",
      acceptanceCriteria: td?.acceptanceCriteria  ?? "",
      context:            td?.context             ?? "",
      constraints:        td?.constraints         ?? "",
      scope:              td?.scope               ?? "",
      outOfScope:         td?.outOfScope          ?? "",
      dependencies:       td?.dependencies        ?? "",
      risk:               td?.risk                ?? "",
      agentPrompt:        td?.agentPrompt         ?? "",
    });
  }, [task]);

  // Seed the edit state on the first render (initialEditing opens the detail in
  // edit mode with the fields already filled), adjusted during that render so
  // the first paint never shows empty fields. Later renders do not run it: a
  // task switch is a new instance (see TaskDetail above), not a reset.
  const [seeded, setSeeded] = useState(false);
  if (!seeded) {
    setSeeded(true);
    if (initialEditing) {
      initEditState();
      setIsEditing(true);
    }
  }

  // False once this instance is gone (the detail was closed or another task
  // was opened). A late delete must not close what the user opened since.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Only show the result Show-more toggle when the collapsed box actually overflows.
  useEffect(() => {
    const el = resultRef.current;
    if (!el || resultExpanded) return;
    setResultOverflows(el.scrollHeight > el.clientHeight + 4);
  }, [task.result, task.id, resultExpanded]);

  const submitReview = useCallback(
    async (outcome: "approve" | "request_changes") => {
      setReviewBusy(true);
      try {
        const updated = await reviewTask(task.id, outcome, reviewComment);
        onUpdate(updated);
        setReviewComment("");
      } catch (err) {
        onError((err as Error).message);
      } finally {
        setReviewBusy(false);
      }
    },
    [task.id, reviewComment, onUpdate, onError],
  );

  const handleMarkDone = useCallback(async () => {
    setReviewBusy(true);
    try {
      const updated = await transitionTask(task.id, "done");
      onUpdate(updated);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setReviewBusy(false);
    }
  }, [task.id, onUpdate, onError]);

  const submitComment = useCallback(async () => {
    if (!commentText.trim() || submittingComment) return;
    setSubmittingComment(true);
    try {
      const newComment = await createComment(task.id, commentText.trim());
      onUpdate({ ...task, comments: [...(task.comments ?? []), newComment] });
      setCommentText("");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSubmittingComment(false);
    }
  }, [commentText, submittingComment, task, onUpdate, onError]);

  const deleteCommentConfirmed = useCallback(
    async (commentId: string) => {
      try {
        await deleteComment(task.id, commentId);
        onUpdate({ ...task, comments: task.comments?.filter((co) => co.id !== commentId) });
      } catch (err) {
        onError((err as Error).message);
      }
    },
    [task, onUpdate, onError],
  );

  const removeDependencyConfirmed = useCallback(
    async (depId: string) => {
      try {
        await removeDependency(task.id, depId);
        onUpdate({ ...task, blockedBy: task.blockedBy?.filter((d) => d.id !== depId) });
      } catch (err) {
        onError((err as Error).message);
      }
    },
    [task, onUpdate, onError],
  );

  const [showDiscardPrompt, setShowDiscardPrompt] = useState(false);

  const isDirty = useMemo(() => {
    if (!isEditing) return false;
    const td = task.templateData as Record<string, string | undefined> | null;
    const templateDataDirty = TEMPLATE_FIELD_DEFS.some(
      ({ key }) => (editTemplateData[key] ?? "") !== (td?.[key] ?? ""),
    );
    return (
      editTitle !== task.title ||
      editDescription !== (task.description ?? "") ||
      editPriority !== task.priority ||
      editDueAt !== toLocalDayInput(task.dueAt) ||
      editBranchName !== (task.branchName ?? "") ||
      editPrUrl !== (task.prUrl ?? "") ||
      editTaskType !== (task.templateData?.taskType ?? "") ||
      templateDataDirty
    );
  }, [isEditing, editTitle, editDescription, editPriority, editDueAt, editBranchName, editPrUrl, editTaskType, editTemplateData, task]);

  const editedTemplateData = useMemo(
    () => buildSavedTemplateData(task.templateData, buildEdits(editTemplateData, editTaskType)),
    [task.templateData, editTemplateData, editTaskType],
  );

  // Live confidence score + effective threshold (reflects edit state in edit
  // mode). One computation feeds the Agent Template badge, the sidebar bar
  // and its tier colour, so all three always agree (the task
  // page shows ONE score; the client mirror of the server scorer, i.e. the
  // value board cards use).
  const liveConfidence = useMemo(() => {
    if (!templateFields) return null;
    const conf = calculateConfidence({
      title: isEditing ? editTitle : task.title,
      description: isEditing ? (editDescription || null) : (task.description ?? null),
      templateData: isEditing ? editedTemplateData : task.templateData,
      templateFields,
    });
    const { effectiveThreshold, thresholdSource } = resolveEffectiveThreshold(
      conf.inferredTaskType,
      taskTypeThresholds,
      confidenceThreshold,
    );
    return { conf, effectiveThreshold, thresholdSource };
  }, [templateFields, isEditing, editTitle, editDescription, editedTemplateData, task, taskTypeThresholds, confidenceThreshold]);

  const confidenceScore = liveConfidence ? liveConfidence.conf.score : null;
  const confidenceTier = liveConfidence
    ? getConfidenceTier(liveConfidence.conf.score, liveConfidence.effectiveThreshold)
    : undefined;

  const startEditing = useCallback(() => {
    initEditState();
    setIsEditing(true);
  }, [initEditState]);

  const cancelEditing = useCallback(() => {
    if (isDirty) {
      setShowDiscardPrompt(true);
    } else {
      setIsEditing(false);
    }
  }, [isDirty]);

  function discardChanges() {
    setShowDiscardPrompt(false);
    setIsEditing(false);
  }

  const handleClose = useCallback(() => {
    if (isEditing && isDirty) {
      setShowDiscardPrompt(true);
    } else {
      onClose();
    }
  }, [isEditing, isDirty, onClose]);

  // Keyboard shortcuts
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (showDiscardPrompt || showDeleteTaskConfirm) return;
      if (e.key === "e" && !isEditing) {
        const tag = (e.target as HTMLElement).tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        e.preventDefault();
        startEditing();
      }
      if (e.key === "Escape") {
        if (isEditing) {
          e.preventDefault();
          cancelEditing();
        } else if (variant === "modal") {
          e.preventDefault();
          handleClose();
        }
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isEditing, startEditing, cancelEditing, handleClose, showDiscardPrompt, showDeleteTaskConfirm, variant]);

  async function handleSaveTask() {
    setSavingTask(true);
    try {
      const branchName = editBranchName.trim() || null;
      const prUrl = editPrUrl.trim() || null;
      // prNumber follows prUrl: derive it from a changed github.com link and
      // clear it when the URL was cleared. Otherwise leave it out: an unchanged
      // URL keeps the stored number (an agent may have set one the URL alone
      // does not encode), and for a link on another host the backend decides.
      const prUrlChanged = prUrl !== (task.prUrl ?? null);
      const prNumber = prUrl ? parsePrNumberFromUrl(prUrl) : null;
      // dueAt follows the date field the same way: absent when the day is the
      // one the stored instant shows, null when cleared, local midnight of the
      // new day otherwise.
      const dueAtChanged = editDueAt !== toLocalDayInput(task.dueAt);
      const updated = await updateTask(task.id, {
        title: editTitle.trim(),
        description: editDescription.trim() || null,
        priority: editPriority,
        ...(dueAtChanged ? { dueAt: toIsoDateOrNull(editDueAt) } : {}),
        branchName,
        prUrl,
        ...(prUrlChanged && (prNumber !== null || prUrl === null) ? { prNumber } : {}),
        templateData: editedTemplateData,
      });
      onUpdate(updated);
      setIsEditing(false);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingTask(false);
    }
  }

  async function handleDeleteTask() {
    setDeletingTask(true);
    try {
      await deleteTask(task.id);
      onDelete(task.id);
      if (aliveRef.current) onClose();
      setShowDeleteTaskConfirm(false);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setDeletingTask(false);
    }
  }

  // Backlog Promote/Discard: direct PATCH, not the gated /transition
  // endpoint — mirrors the backend contract (PATCH status "open"/"abandoned"
  // on a backlog task is the human promote/discard path, see
  // backend/src/routes/tasks.ts). Visible unconditionally; the server
  // enforces the write-tier gate and any failure surfaces via onError.
  async function handlePromoteBacklog() {
    setBacklogActionBusy(true);
    try {
      const updated = await updateTask(task.id, { status: "open" });
      onUpdate(updated);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBacklogActionBusy(false);
    }
  }

  // Move an open, unclaimed task back to backlog: same direct PATCH lane as
  // promote/discard. The server refuses (409) when a claim exists or lands
  // first, which surfaces through onError like any other failure.
  async function handleDemoteToBacklog() {
    setBacklogActionBusy(true);
    try {
      const updated = await updateTask(task.id, { status: "backlog" });
      onUpdate(updated);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBacklogActionBusy(false);
    }
  }

  async function handleDiscardBacklog() {
    setBacklogActionBusy(true);
    try {
      const updated = await updateTask(task.id, { status: "abandoned" });
      onUpdate(updated);
      setShowDiscardTaskConfirm(false);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBacklogActionBusy(false);
    }
  }

  async function handleRelease() {
    setClaimBusy(true);
    try {
      const updated = await releaseTask(task.id);
      onUpdate(updated);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setClaimBusy(false);
    }
  }

  // Gate-respecting workflow advance.
  async function handleAdvance(action: AdvanceAction) {
    setAdvanceBusy(true);
    try {
      const updated =
        action === "start"
          ? await startTask(task.id)
          : action === "submit_review"
            ? await transitionTask(task.id, "review")
            : await transitionTask(task.id, "done");
      onUpdate(updated);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setAdvanceBusy(false);
    }
  }

  // Admin status override (TaskHeader owns the target/forceReason UI state;
  // this handler owns the actual fetch, mirroring handleAdvance above). On a
  // 422 precondition_failed it returns the failing rules + canForce instead
  // of calling onError, so TaskHeader can render them inline with a retry
  // affordance rather than a dead-end toast. Any other error still goes
  // through onError like every other handler in this file.
  const handleStatusOverride = useCallback(
    async (
      target: string,
      options?: { force?: boolean; forceReason?: string },
    ): Promise<StatusOverrideResult> => {
      try {
        const updated = await transitionTask(task.id, target, options);
        onUpdate(updated);
        return { kind: "success" };
      } catch (err) {
        if (err instanceof ApiRequestError && err.code === "precondition_failed") {
          return {
            kind: "blocked",
            message: err.message,
            failed: err.failed ?? [],
            canForce: err.canForce ?? false,
          };
        }
        // A 400 bad_request means the target is not a defined edge of the
        // effective workflow (force bypasses `requires` preconditions, NOT
        // edge existence). Surface it inline in the same blocked panel with
        // canForce=false instead of a bare toast — so the admin sees WHY the
        // pick did nothing rather than hitting a silent dead end.
        if (err instanceof ApiRequestError && err.code === "bad_request") {
          return {
            kind: "blocked",
            message: err.message,
            failed: [],
            canForce: false,
          };
        }
        onError((err as Error).message);
        return { kind: "error" };
      }
    },
    [task.id, onUpdate, onError],
  );

  // Admin claim release (work and/or review claim, held by anyone).
  const handleAdminRelease = useCallback(
    async (opts: { releaseWorkClaim?: boolean; releaseReviewClaim?: boolean }): Promise<boolean> => {
      setAdminReleaseBusy(true);
      try {
        const { task: updated } = await adminReleaseClaim(task.id, opts);
        onUpdate(updated);
        return true;
      } catch (err) {
        onError((err as Error).message);
        return false;
      } finally {
        setAdminReleaseBusy(false);
      }
    },
    [task.id, onUpdate, onError],
  );

  // Labels editor (TaskMetaSidebar). Persists the full replacement array
  // against the existing human PATCH /tasks/:id lane (updateTask), same
  // gate (requireProjectWrite) the backend already enforces server-side --
  // isProjectWrite here only controls whether the editor renders.
  const handleUpdateLabels = useCallback(
    async (labels: string[]): Promise<boolean> => {
      setLabelsBusy(true);
      try {
        const updated = await updateTask(task.id, { labels });
        onUpdate(updated);
        return true;
      } catch (err) {
        // A 400 here is almost always the schema limits (trim/empty/
        // >100 chars/>20 labels) rejecting a payload the client-side
        // validateNewLabel check should have already caught -- most
        // likely a stale client vs. a since-changed label set on the
        // server. The raw "Validation failed" backend message names no
        // field, so swap in a label-specific one instead of surfacing it
        // verbatim.
        if (err instanceof ApiRequestError && err.status === 400) {
          onError("Could not save labels: the server rejected the label set. Reload and try again.");
        } else {
          onError((err as Error).message);
        }
        return false;
      } finally {
        setLabelsBusy(false);
      }
    },
    [task.id, onUpdate, onError],
  );

  // Suggestion source for the label editor's datalist: every label already
  // used somewhere in the project, deduped and sorted. `tasks` is the
  // project's task list the caller already fetches for the dependency
  // picker above, so this needs no new data source.
  const projectLabels = useMemo(() => {
    const set = new Set<string>();
    for (const t of tasks) {
      for (const label of t.labels ?? []) set.add(label);
    }
    return [...set].sort();
  }, [tasks]);

  const webhookEvents = (task.comments ?? []).filter((c: Comment) =>
    c.content.startsWith("[webhook]"),
  );
  const userComments = (task.comments ?? []).filter(
    (c: Comment) => !c.content.startsWith("[webhook]"),
  );

  // Spec fields: the ones the project template enables plus every filled one.
  // The section exists when there is a template or anything filled.
  const storedFields = task.templateData as Record<string, string | undefined> | null;
  const showSpecSection =
    templateFields !== null ||
    Boolean(task.templateData?.taskType) ||
    TEMPLATE_FIELD_DEFS.some(({ key }) => storedFields?.[key]);

  const resultClamped = !resultExpanded;
  const showResultToggle = resultOverflows || resultExpanded;

  // ── Edit mode footer ───────────────────────────────────────────────────────
  const editFooter = isEditing ? (
    <div className="td-edit-footer">
      <Button variant="ghost" size="sm" onClick={cancelEditing} disabled={savingTask}>
        Cancel
      </Button>
      <Button onClick={() => void handleSaveTask()} disabled={savingTask} loading={savingTask} size="sm">
        {savingTask ? "Saving…" : "Save"}
      </Button>
    </div>
  ) : null;

  // ── Header component ───────────────────────────────────────────────────────
  const header = (
    <TaskHeader
      task={task}
      user={user}
      variant={variant}
      teamId={teamId}
      projectName={projectName}
      projectId={projectId}
      backHref={backHref}
      isEditing={isEditing}
      canWrite={isProjectWrite}
      advanceBusy={advanceBusy}
      onStartEditing={startEditing}
      onAdvance={(action) => void handleAdvance(action)}
      onDeleteRequest={() => setShowDeleteTaskConfirm(true)}
      onPromote={() => void handlePromoteBacklog()}
      onDiscardRequest={() => setShowDiscardTaskConfirm(true)}
      onDemote={() => void handleDemoteToBacklog()}
      backlogActionBusy={backlogActionBusy}
      onScrollToReview={() =>
        reviewSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" })
      }
      isProjectAdmin={isProjectAdmin}
      statusOverrideTargets={
        workflowTransitions
          ? workflowTransitions
              .filter((t) => t.from === task.status)
              .map((t) => t.to)
          : null
      }
      onOverrideStatus={handleStatusOverride}
    />
  );

  // ── Main column ────────────────────────────────────────────────────────────
  const mainColumn = (
    <div className="td-main">

      {/* ── Improvement panel (M4, task 67526c1c) ─────────────── */}
      {improvementPanel && (
        <ImprovementPanel
          confidence={improvementPanel}
          taskId={task.id}
          description={task.description}
          aiHelpersEnabled={aiHelpersEnabled}
          canWrite={isProjectWrite}
          onUpdate={onUpdate}
          onError={onError}
        />
      )}

      {/* ── Description ─────────────────────────────────────── */}
      <section className="td-section">
        {isEditing ? (
          <>
            <p className="section-kicker">Overview</p>
            <div className="td-field-row">
              <FormField label="Title">
                <input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="td-form-input"
                />
              </FormField>
            </div>
            <FormField label="Description">
              <textarea
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                rows={5}
                className="td-form-textarea"
              />
            </FormField>
          </>
        ) : (
          <>
            <div className="td-section-head">
              <SectionHeading className="td-section-title">
                Description
                {task.description && (() => {
                  const p = parseChecklistProgress(task.description);
                  if (!p) return null;
                  return (
                    <span
                      className="td-checklist-progress num"
                      title={`Checklist in description: ${p.checked} of ${p.total} items checked`}
                    >
                      <Icon name="check" size={12} aria-hidden="true" />
                      <span className="td-checklist-bar">
                        {/* dynamic: progress bar width = percentage */}
                        <span
                          className="td-checklist-bar-fill"
                          // eslint-disable-next-line no-restricted-syntax
                          style={{ width: `${Math.round((p.checked / p.total) * 100)}%` }}
                        />
                      </span>
                      <span className="sr-only">checklist </span>
                      {p.checked} of {p.total} checked
                    </span>
                  );
                })()}
              </SectionHeading>
            </div>
            {task.description ? (
              <Markdown sectionLevel={sectionLevel}>{task.description}</Markdown>
            ) : (
              <p className="td-empty-desc">No description</p>
            )}
          </>
        )}
      </section>

      {/* ── Workflow (edit mode: priority + due date) ─── */}
      {isEditing && (
        <section className="td-section">
          <p className="section-kicker">Workflow</p>
          <div className="td-field-row">
            <FormField label="Priority">
              <Select
                value={editPriority}
                onChange={(v) => setEditPriority(v as Priority)}
                options={[
                  { value: "LOW",      label: "LOW" },
                  { value: "MEDIUM",   label: "MEDIUM" },
                  { value: "HIGH",     label: "HIGH" },
                  { value: "CRITICAL", label: "CRITICAL" },
                ]}
                className="td-form-input"
              />
            </FormField>
          </div>
          <div className="td-field-row">
            <FormField label="Due Date">
              <input
                type="date"
                value={editDueAt}
                onChange={(e) => setEditDueAt(e.target.value)}
                className="td-form-input"
              />
            </FormField>
          </div>
          <div className="td-field-row">
            <FormField label="Branch">
              <input
                value={editBranchName}
                onChange={(e) => setEditBranchName(e.target.value)}
                className="td-form-input"
                placeholder="feature/my-branch"
              />
            </FormField>
          </div>
          <FormField
            label="PR URL"
            hint="GitHub pull-request URL; the PR number is derived automatically."
          >
            <input
              type="url"
              value={editPrUrl}
              onChange={(e) => setEditPrUrl(e.target.value)}
              className="td-form-input"
              placeholder="https://github.com/owner/repo/pull/123"
            />
          </FormField>
        </section>
      )}

      {/* ── Agent Template ───────────────────────────────── */}
      {showSpecSection && (
        <section className="td-section">
          <div className="td-section-head">
            <SectionHeading className="td-section-title">Agent Template</SectionHeading>
          </div>
          {(() => {
            // same live computation the sidebar consumes (liveConfidence
            // above); one score, one effective threshold, one tier across the
            // page. Inputs are identical to the section's previous inline
            // calculateConfidence call.
            if (!liveConfidence) return null;
            const { conf, effectiveThreshold, thresholdSource } = liveConfidence;
            // M2 (task f186b88b): compare against the EFFECTIVE threshold, not
            // the flat project value — a project with a per-task-type override
            // (e.g. security: 90) must show below-threshold for a typed task
            // scoring under its own type's bar, even when that score clears
            // the flat `confidenceThreshold`. `conf.inferredTaskType` is the
            // scorer's echo of the EXPLICIT templateData.taskType (never a
            // heuristic guess), matching what resolveEffectiveThreshold and
            // the /start claim gate both key on. (Resolved once in the
            // liveConfidence memo above; destructured here.)
            // M2 (task a9dc7e58): only `BLOCK` actually stops a claim server-side
            // (see backend lib/enforcement-mode.ts); `WARN` and `OFF` are both
            // advisory-only there, so both get the same non-blocking copy here —
            // splitting OFF out to hide the below-threshold warning entirely
            // would be a badge-behavior change beyond this fix's scope. The
            // badge itself computes `conf` above unconditionally, independent
            // of enforcementMode, so OFF still shows the score and this copy
            // here even though the backend's OFF-mode gate never runs that
            // computation server-side (confidence-gate.ts short-circuits
            // before scoring; see the updated enforcement-mode.ts docstring).
            // `null`/`undefined` (row predates the column, or a caller hasn't
            // threaded it yet) is treated as `WARN` too, matching the
            // backend's own default for an unset mode — the safe choice, since
            // claiming "cannot claim this task" when the project doesn't
            // actually block claims is the misleading direction this fix
            // exists to remove.
            //
            // task c271feb9: `resolveConfidenceWarning` additionally surfaces a
            // keystone violation (`conf.blocking`) independent of the
            // threshold comparison, mirroring the backend's
            // `wouldBlock = belowThreshold || report.blocking`: a BLOCK
            // project's /start gate rejects a keystone-violating claim even
            // when the score itself clears the threshold, so the badge must
            // warn about that too, or an over-threshold keystone-blocking
            // task shows no warning while the claim gate still 422s.
            const belowThreshold = conf.score < effectiveThreshold;
            const warning = resolveConfidenceWarning({
              score: conf.score,
              effectiveThreshold,
              blocking: conf.blocking,
              enforcementMode,
            });
            return (
              <div className="td-conf-section">
                <div className="td-conf-badge-row">
                  <ConfidenceBadge score={conf.score} size="md" threshold={effectiveThreshold} />
                  {warning.show && (
                    <span className="td-conf-threshold-warn">
                      {belowThreshold ? (
                        <>
                          Below threshold ({effectiveThreshold}) —{" "}
                          {warning.claimsBlocked
                            ? "agents cannot claim this task"
                            : "advisory in this project; agents can still claim it"}
                          {thresholdSource === "taskType" && ` (${conf.inferredTaskType} override)`}
                        </>
                      ) : (
                        <>
                          Keystone violation:{" "}
                          {warning.claimsBlocked
                            ? "agents cannot claim this task"
                            : "advisory in this project; agents can still claim it"}
                        </>
                      )}
                    </span>
                  )}
                </div>
                {conf.missing.length > 0 && (
                  <p className="td-conf-missing">
                    Missing: {conf.missing.map(humanizeField).join(", ")}
                  </p>
                )}
              </div>
            );
          })()}

          {isEditing ? (
            <>
              {TEMPLATE_FIELD_DEFS.map(({ key, label, rows, mono }) => {
                if (!templateFields?.[key as keyof TemplateFields] && !storedFields?.[key]) return null;
                return (
                  <div key={key} className="td-field-row">
                    <FormField label={label}>
                      <textarea
                        value={getField(key)}
                        onChange={(e) => setField(key, e.target.value)}
                        rows={rows ?? 2}
                        className={["td-form-textarea", mono ? "td-form-textarea--mono" : ""].filter(Boolean).join(" ")}
                      />
                    </FormField>
                  </div>
                );
              })}
              <div className="td-field-row">
                <FormField label="Task Type">
                  <Select
                    value={editTaskType}
                    onChange={(v) => setEditTaskType(v as TaskType | "")}
                    options={[
                      { value: "", label: "— none —" },
                      ...TASK_TYPES.map((t) => ({ value: t, label: t })),
                    ]}
                    ariaLabel="Task type"
                    className="td-form-input"
                  />
                </FormField>
              </div>
            </>
          ) : (
            <div className="td-template-fields-view">
              {TEMPLATE_FIELD_DEFS.map(({ key, label, kind }) => {
                const value = storedFields?.[key];
                if (!value) return null;
                return (
                  <div key={key}>
                    <span className="td-template-field-kicker">{label}</span>
                    {kind === "text" ? (
                      <pre className="td-template-field-pre">{value}</pre>
                    ) : (
                      <Markdown className="td-template-field-prose" sectionLevel={sectionLevel}>
                        {value}
                      </Markdown>
                    )}
                  </div>
                );
              })}
              {task.templateData?.taskType && (
                <div>
                  <span className="td-template-field-kicker">Task Type</span>
                  <div className="td-template-field-text">{task.templateData.taskType}</div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* ── Dependencies ──────────────────────────────────── */}
      {isEditing ? (
        <section className="td-section">
          <p className="section-kicker">Dependencies</p>
          {(task.blockedBy?.length ?? 0) === 0 && (task.blocks?.length ?? 0) === 0 ? (
            <p className="td-dep-empty">No dependencies.</p>
          ) : (
            <div className="td-dep-edit-list">
              {task.blockedBy?.map((dep) => (
                <div key={dep.id} className="td-dep-edit-row">
                  <span className="td-dep-edit-row-left">
                    <span className={["td-dep-status-dot", isResolvedBlocker(dep.status) ? "td-dep-status-dot--done" : "td-dep-status-dot--blocked"].join(" ")} />
                    <span>{dep.title}</span>
                    <span className="td-dep-status">({dep.status})</span>
                  </span>
                  <InlineConfirmDelete
                    label="Remove"
                    onConfirm={() => void removeDependencyConfirmed(dep.id)}
                  />
                </div>
              ))}
              {task.blocks?.map((dep) => (
                <div key={dep.id} className="td-dep-blocks-line">
                  blocks: {dep.title} ({dep.status})
                </div>
              ))}
            </div>
          )}
          <div className="td-dep-picker-row">
            <Select
              value={depPickerValue}
              onChange={(v) => setDepPickerValue(v)}
              options={[
                { value: "", label: "Add blocker..." },
                ...tasks
                  .filter(
                    (t) =>
                      t.id !== task.id &&
                      t.projectId === task.projectId &&
                      !task.blockedBy?.some((d) => d.id === t.id),
                  )
                  .map((t) => ({
                    value: t.id,
                    label: t.title,
                    detail: `${t.id.slice(0, 8)} · ${t.status}`,
                    idPrefix: t.id,
                  })),
              ]}
              searchable
              ariaLabel="Add blocker"
              emptyText="No matching tasks"
              className="td-dep-picker-select"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={!depPickerValue}
              onClick={async () => {
                if (!depPickerValue) return;
                try {
                  await addDependency(task.id, depPickerValue);
                  const blockerTask = tasks.find((t) => t.id === depPickerValue);
                  if (blockerTask) {
                    onUpdate({
                      ...task,
                      blockedBy: [
                        ...(task.blockedBy ?? []),
                        { id: blockerTask.id, title: blockerTask.title, status: blockerTask.status },
                      ],
                    });
                  }
                  setDepPickerValue("");
                } catch (err) {
                  onError((err as Error).message);
                }
              }}
            >
              Add
            </Button>
          </div>
        </section>
      ) : (task.blockedBy?.length ?? 0) > 0 || (task.blocks?.length ?? 0) > 0 ? (
        <CollapsibleSection
          key={task.id}
          title="Dependencies"
          count={(task.blockedBy?.length ?? 0) + (task.blocks?.length ?? 0)}
        >
          <div className="td-dep-view-list">
            {task.blockedBy?.map((dep) => (
              <div key={dep.id} className="td-dep-view-row">
                <span className={["td-dep-status-dot", isResolvedBlocker(dep.status) ? "td-dep-status-dot--done" : "td-dep-status-dot--blocked"].join(" ")} />
                <span>{dep.title}</span>
                <span className="td-dep-status">({dep.status})</span>
              </div>
            ))}
            {task.blocks?.map((dep) => (
              <div key={dep.id} className="td-dep-view-blocks">
                blocks: {dep.title} ({dep.status})
              </div>
            ))}
          </div>
        </CollapsibleSection>
      ) : null}

      {/* ── Agent Output (branch / PR / result) ─────────────── */}
      {(task.branchName || task.prUrl || task.result) && (
        <section className="td-section">
          <div className="td-section-head">
            <SectionHeading className="td-section-title">Agent Output</SectionHeading>
          </div>
          <div className="td-output-list">
            {task.branchName && (
              <div className="td-output-row">
                <span className="td-output-label">Branch</span>
                <code className="td-output-code">{task.branchName}</code>
              </div>
            )}
            {task.prUrl && (
              <div className="td-output-row">
                <span className="td-output-label">PR</span>
                {isHttpUrl(task.prUrl) ? (
                  <a
                    href={task.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {task.prNumber ? `#${task.prNumber}` : "Open PR"}
                  </a>
                ) : (
                  <span>{task.prNumber ? `#${task.prNumber}` : "PR"}</span>
                )}
              </div>
            )}
            {task.result && (
              <div>
                <span className="td-output-label td-output-label-block">Result</span>
                <div
                  ref={resultRef}
                  className={[
                    "td-result-section",
                    resultClamped ? "td-result--clamped" : "",
                    resultClamped && resultOverflows ? "td-result--masked" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <Markdown sectionLevel={sectionLevel}>{task.result}</Markdown>
                </div>
                {showResultToggle && (
                  <button
                    type="button"
                    className="td-result-toggle"
                    onClick={() => setResultExpanded((v) => !v)}
                  >
                    {resultExpanded ? "Show less" : "Show more"}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* ── Review panel ─────────────────────────────────────── */}
      {task.status === "review" && isProjectWrite && (
        <section className="td-section">
          <ReviewPanel
            task={task}
            user={user}
            requireDistinctReviewer={requireDistinctReviewer}
            reviewComment={reviewComment}
            onReviewCommentChange={setReviewComment}
            reviewBusy={reviewBusy}
            onSubmitReview={(outcome) => void submitReview(outcome)}
            onMarkDone={() => void handleMarkDone()}
            reviewSectionRef={reviewSectionRef}
          />
        </section>
      )}

      {/* ── Attachments ──────────────────────────────────────── */}
      <section className="td-section">
        <TaskAttachmentsSection
          taskId={task.id}
          initial={task.attachments}
          user={user}
          canWrite={isProjectWrite}
          canManageAll={isProjectAdmin}
          onError={onError}
        />
      </section>

      {/* ── Artifacts ────────────────────────────────────────── */}
      <section className="td-section">
        <TaskArtifactsSection
          taskId={task.id}
          initial={task.artifacts}
          user={user}
          canWrite={isProjectWrite}
          canManageAll={isProjectAdmin}
          onError={onError}
        />
      </section>

      {/* ── Activity (webhook events) ─────────────────────────── */}
      {webhookEvents.length > 0 && (
        <section className="td-section">
          <CollapsibleSection key={task.id} title="Activity" count={webhookEvents.length}>
            <div className="td-activity-list">
              {webhookEvents.map((event: Comment) => {
                const message = event.content.replace(/^\[webhook]\s*/, "");
                const isTransition =
                  message.includes("merged") ||
                  message.includes("in_progress") ||
                  message.includes("→");
                const isReview =
                  message.includes("approved") ||
                  message.includes("Changes requested") ||
                  message.includes("dismissed");
                const eventKind = isTransition
                  ? "transition"
                  : isReview
                    ? "review"
                    : "default";
                const eventLabel = isTransition
                  ? "Transition event"
                  : isReview
                    ? "Review event"
                    : "Activity event";
                return (
                  <div key={event.id} className="td-activity-item">
                    <span
                      role="img"
                      aria-label={eventLabel}
                      className={[
                        "td-activity-dot",
                        eventKind !== "default" ? `td-activity-dot--${eventKind}` : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    />
                    <span className="td-activity-message">{message}</span>
                    <span
                      title={formatAbsoluteDate(event.createdAt)}
                      className="td-activity-time"
                    >
                      {formatRelativeTime(event.createdAt)}
                    </span>
                  </div>
                );
              })}
            </div>
          </CollapsibleSection>
        </section>
      )}

      {/* ── Comments ─────────────────────────────────────────── */}
      {(isProjectWrite || userComments.length > 0) && (
        <section className="td-section">
          <div className="td-section-head">
            <SectionHeading className="td-section-title">Comments</SectionHeading>
            {userComments.length > 0 && (
              <span className="td-section-count num">{userComments.length}</span>
            )}
          </div>
          <CommentList
            comments={userComments}
            user={user}
            sectionLevel={sectionLevel}
            canWrite={isProjectWrite}
            onConfirmDelete={(id) => void deleteCommentConfirmed(id)}
          />
          {/* Composer */}
          {isProjectWrite && (
            <div className="td-composer">
              <textarea
                className="td-composer-input"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void submitComment();
                  }
                }}
                aria-label="Write a comment"
                placeholder="Leave a comment… markdown supported"
              />
              <div className="td-composer-foot">
                <span className="td-composer-hint">
                  <KeyHint>⌘</KeyHint> <KeyHint>↵</KeyHint> to post
                </span>
                <span className="td-composer-spacer" />
                <Button
                  size="sm"
                  disabled={!commentText.trim() || submittingComment}
                  loading={submittingComment}
                  onClick={() => void submitComment()}
                >
                  Comment
                </Button>
              </div>
            </div>
          )}
        </section>
      )}

    </div>
  );

  // ── Sidebar ────────────────────────────────────────────────────────────────
  const sidebar = (
    <aside className="td-sidebar" aria-label="Task properties">
      <TaskMetaSidebar
        task={task}
        user={user}
        confidenceScore={confidenceScore}
        confidenceTier={confidenceTier}
        onRelease={() => void handleRelease()}
        claimBusy={claimBusy}
        canWrite={isProjectWrite}
        isProjectAdmin={isProjectAdmin}
        onAdminRelease={handleAdminRelease}
        adminReleaseBusy={adminReleaseBusy}
        onClaimReassigned={onUpdate}
        canEditLabels={isProjectWrite}
        projectLabels={projectLabels}
        onUpdateLabels={handleUpdateLabels}
        labelsBusy={labelsBusy}
      />
    </aside>
  );

  // ── Layout ────────────────────────────────────────────────────────────────
  const layout = (
    <div className="td-layout">
      {mainColumn}
      {sidebar}
    </div>
  );

  return (
    <>
      {variant === "page" ? (
        <div className="td-page">
          {header}
          {layout}
          {editFooter && (
            <div className="task-detail-page-actions">{editFooter}</div>
          )}
        </div>
      ) : (
        <Modal
          open
          onClose={handleClose}
          closeOnEscape={false}
          title={task.title}
          actions={editFooter}
          headerActions={
            !isEditing ? (
              // `from=board` (not a list URL, so there is no Tasks crumb) keeps
              // Projects highlighted in the header and the board fallback.
              <Link
                href={taskFromBoardHref(task.id)}
                className="modal-maximize"
                aria-label="Open as full page"
                title="Open as full page"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                </svg>
              </Link>
            ) : undefined
          }
        >
          {header}
          {layout}
        </Modal>
      )}

      <ConfirmDialog
        open={showDiscardPrompt}
        title="Discard changes?"
        message="You have unsaved changes. Do you want to discard them?"
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={discardChanges}
        onCancel={() => setShowDiscardPrompt(false)}
      />

      <ConfirmDialog
        open={showDiscardTaskConfirm}
        title="Discard task?"
        message={`Task "${task.title}" will be marked abandoned.`}
        confirmLabel="Discard task"
        cancelLabel="Keep task"
        tone="danger"
        busy={backlogActionBusy}
        onConfirm={() => void handleDiscardBacklog()}
        onCancel={() => {
          if (backlogActionBusy) return;
          setShowDiscardTaskConfirm(false);
        }}
      />

      <ConfirmDialog
        open={showDeleteTaskConfirm}
        title="Delete task?"
        message={`Task "${task.title}" will be permanently removed.`}
        confirmLabel="Delete task"
        cancelLabel="Keep task"
        tone="danger"
        busy={deletingTask}
        onConfirm={() => void handleDeleteTask()}
        onCancel={() => {
          if (deletingTask) return;
          setShowDeleteTaskConfirm(false);
        }}
      />
    </>
  );
}
