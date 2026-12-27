// Properties sidebar for the task detail two-column layout.
// Shows: status chip, priority, assignee (with release), labels,
// branch chip, due date, created date, confidence bar (if templateFields exist).
// Below a divider: next-workflow-step note.
//
// Confidence score is passed pre-calculated by the parent (TaskDetail) so it
// reflects the live editing state without this component importing calculateConfidence.

import { useState } from "react";
import type { ClaimHolder, Task, User } from "@/lib/api";
import type { ConfidenceTier } from "@/components/ConfidenceBadge";
import { normalizeStatus } from "@/lib/status";
import { StatusChip } from "@/components/ui/StatusChip";
import { PriorityLabel } from "@/components/ui/PriorityLabel";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import ClaimReassignPicker from "./ClaimReassignPicker";
import { formatAbsoluteDate, formatShortDate } from "@/lib/time";
import { isHttpUrl } from "@/lib/pr";
import { validateNewLabel } from "@/lib/labels";

type AdminReleaseKind = "work" | "review";

interface TaskMetaSidebarProps {
  task: Task;
  user: User | null;
  confidenceScore: number | null;
  /** Tier of `confidenceScore` against the EFFECTIVE threshold, computed by
   *  TaskDetail with the badge's own getConfidenceTier so the sidebar bar and
   *  number carry the SAME tier colour as the badge. Omitted =
   *  no tier modifier, legacy neutral look. */
  confidenceTier?: ConfidenceTier;
  onRelease: () => void;
  claimBusy: boolean;
  /** True for a human with project write access. Without it no control for
   * another actor's claim renders; releasing an own claim needs no write
   * access and stays. Defaults to false. */
  canWrite?: boolean;
  /** True for a human who is a team ADMIN or a per-project PROJECT_ADMIN.
   * Gates the admin claim-release controls below (see TaskHeader's
   * isProjectAdmin doc for the same derivation). */
  isProjectAdmin: boolean;
  /** Force-releases a claim held by anyone via `adminReleaseClaim`
   * (implemented in TaskDetail.tsx). Resolves `true` on success so this
   * component knows whether to close the confirm dialog. */
  onAdminRelease: (opts: { releaseWorkClaim?: boolean; releaseReviewClaim?: boolean }) => Promise<boolean>;
  adminReleaseBusy: boolean;
  /** Called with the updated task after an admin hands a claim to another
   * actor through the reassign picker. The picker is offered only to a human
   * project admin (`isProjectAdmin` with a signed-in `user`); it is hidden,
   * not disabled, for everyone else. */
  onClaimReassigned: (task: Task) => void;
  /** True for a human with project write access (any team role, or a
   * per-project PROJECT_ADMIN/PROJECT_CONTRIBUTOR share; mirrors the
   * backend's `requireProjectWrite` gate that PATCH /tasks/:id enforces
   * for the `labels` field). Gates the label add/remove editor below;
   * unlike `isProjectAdmin` this is NOT admin-only, since label editing is
   * routine write-tier work, not an admin escape hatch. Defaults to false
   * so callers that don't thread it simply don't expose the editor. */
  canEditLabels?: boolean;
  /** Suggestion source for the label input's datalist: every label already
   * used somewhere in the project (deduped, sorted by the caller). Free
   * input beyond this list stays possible. Defaults to []. */
  projectLabels?: string[];
  /** Persists a full replacement label array via PATCH /tasks/:id (the
   * existing human-write lane; see TaskDetail.tsx). Resolves `true` on
   * success so the input can clear itself only after the save lands. */
  onUpdateLabels?: (labels: string[]) => Promise<boolean>;
  labelsBusy?: boolean;
}

function isOverdue(task: Task): boolean {
  if (!task.dueAt || task.status === "done") return false;
  return new Date(task.dueAt).getTime() < Date.now();
}

function getAssigneeLabel(task: Task): string {
  if (!task.claimedByUserId && !task.claimedByAgentId) return "Unassigned";
  if (task.claimedByUser) return task.claimedByUser.name ?? task.claimedByUser.login;
  if (task.claimedByAgent) return `Agent ${task.claimedByAgent.name}`;
  return "Assigned";
}

function getAssigneeInitials(task: Task): string {
  const name = task.claimedByUser?.name ?? task.claimedByUser?.login;
  if (!name) return "?";
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function getReviewerLabel(task: Task): string {
  if (!task.reviewClaimedByUserId && !task.reviewClaimedByAgentId) return "Unassigned";
  if (task.reviewClaimedByUser) return task.reviewClaimedByUser.name ?? task.reviewClaimedByUser.login;
  if (task.reviewClaimedByAgent) return `Agent ${task.reviewClaimedByAgent.name}`;
  // The backend task-fetch include now resolves reviewClaimedByUser/Agent
  // (symmetric with the work claim), so the branches above normally win.
  // This truncated-id fallback is defensive, for a response that predates the
  // include or omits it — still names *something* in the release confirm.
  if (task.reviewClaimedByUserId) return `User ${task.reviewClaimedByUserId.slice(0, 8)}…`;
  if (task.reviewClaimedByAgentId) return `Agent ${task.reviewClaimedByAgentId.slice(0, 8)}…`;
  return "Assigned";
}

// One full sentence per status of the default workflow: what the next step is.
export const NEXT_STEP: Record<string, string> = {
  backlog: "This task is a draft; promote it to Open to make it pickable.",
  open: "This task can be started.",
  in_progress: "This task can move to Review.",
  review: "This task awaits a review decision.",
  done: "This task is complete.",
};

/** Workflow note for a status; a custom state outside the default workflow
 *  gets a neutral sentence instead of a raw status name. */
export function nextStepSentence(status: string): string {
  return NEXT_STEP[status] ?? "This task is in a custom workflow state.";
}

export default function TaskMetaSidebar({
  task,
  user,
  confidenceScore,
  confidenceTier,
  onRelease,
  claimBusy,
  canWrite = false,
  isProjectAdmin,
  onAdminRelease,
  adminReleaseBusy,
  onClaimReassigned,
  canEditLabels = false,
  projectLabels = [],
  onUpdateLabels,
  labelsBusy = false,
}: TaskMetaSidebarProps) {
  const overdue = isOverdue(task);
  const assigned = Boolean(task.claimedByUserId || task.claimedByAgentId);
  const isOwnTask = task.claimedByUserId === user?.id;
  // The release route answers 409 in a review state of the task's effective
  // workflow; the server computes that per task (pinned workflow included).
  // A payload without the flag (e.g. a list row) falls back to the built-in
  // default workflow's literal `review` state.
  const inReview = task.inReviewState ?? task.status === "review";
  const nextStep = nextStepSentence(task.status);
  const hasReviewClaim = Boolean(task.reviewClaimedByUserId || task.reviewClaimedByAgentId);
  // Admin reassign picker: hidden (not disabled) unless a human project admin
  // is looking, and never on a finished task.
  const canReassign = isProjectAdmin && user !== null && task.status !== "done";
  const workHolder: ClaimHolder | null = task.claimedByUserId
    ? { type: "human", id: task.claimedByUserId }
    : task.claimedByAgentId
      ? { type: "agent", id: task.claimedByAgentId }
      : null;
  const reviewHolder: ClaimHolder | null = task.reviewClaimedByUserId
    ? { type: "human", id: task.reviewClaimedByUserId }
    : task.reviewClaimedByAgentId
      ? { type: "agent", id: task.reviewClaimedByAgentId }
      : null;

  // Admin release: which confirm dialog (if any) is open. Self-service
  // release (above) already covers "the claimant releases their own work
  // claim", so the admin control here is scoped to claims held by someone
  // else (or an agent, which has no self-service release affordance at all)
  // — the case the self-service Release button can't reach.
  const [adminReleaseConfirm, setAdminReleaseConfirm] = useState<AdminReleaseKind | null>(null);

  async function confirmAdminRelease() {
    if (!adminReleaseConfirm) return;
    const ok = await onAdminRelease(
      adminReleaseConfirm === "review" ? { releaseReviewClaim: true } : { releaseWorkClaim: true },
    );
    if (ok) setAdminReleaseConfirm(null);
  }

  // ── Labels editor (write-tier, not admin-only) ────────────────────────
  const labels = task.labels ?? [];
  const [labelDraft, setLabelDraft] = useState("");
  const [labelError, setLabelError] = useState<string | null>(null);

  async function handleAddLabel() {
    if (!onUpdateLabels) return;
    const validationError = validateNewLabel(labelDraft, labels);
    if (validationError) {
      setLabelError(validationError);
      return;
    }
    setLabelError(null);
    const ok = await onUpdateLabels([...labels, labelDraft.trim()]);
    if (ok) setLabelDraft("");
  }

  async function handleRemoveLabel(label: string) {
    if (!onUpdateLabels) return;
    setLabelError(null);
    await onUpdateLabels(labels.filter((l) => l !== label));
  }

  return (
    <div>
      <p className="td-props-kicker">Properties</p>
      <div className="td-props">

        {/* Status */}
        <span className="td-prop-label">Status</span>
        <span className="td-prop-value">
          <StatusChip status={normalizeStatus(task.status)} />
        </span>

        {/* Priority */}
        <span className="td-prop-label">Priority</span>
        <span className="td-prop-value">
          <PriorityLabel priority={task.priority} />
        </span>

        {/* Assignee + release */}
        <span className="td-prop-label">Assignee</span>
        <span className="td-prop-value">
          <span className="td-assignee-row">
            {assigned ? (
              <>
                <span className="td-avatar" aria-hidden="true">
                  {task.claimedByAgent ? "AI" : getAssigneeInitials(task)}
                </span>
                <span>{getAssigneeLabel(task)}</span>
                {/* Never offer Release on a terminal task: the release route
                    resets to the workflow's initial state, which would
                    silently reopen completed work. */}
                {/* In a review state the route answers 409 bad_state (the
                    reviewer's lock only means something while the task stays
                    in review), so the button is shown disabled with the
                    reason instead of failing on click. */}
                {isOwnTask && task.status !== "done" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onRelease}
                    disabled={claimBusy || inReview}
                    loading={claimBusy}
                    title={
                      inReview
                        ? "A claim cannot be released while the task is in review. Wait for the reviewer to approve or request changes."
                        : undefined
                    }
                  >
                    Release
                  </Button>
                )}
                {/* Admin escape hatch: releases a claim the claimant can't
                    (someone else's, or an agent's — self-service Release
                    above only ever covers the current human's own claim).
                    Shown DISABLED with a reason to non-admins rather than
                    hidden, so the boundary is visible, not a dead end. */}
                {!isOwnTask && canWrite && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setAdminReleaseConfirm("work")}
                    disabled={!isProjectAdmin || adminReleaseBusy}
                    title={
                      isProjectAdmin
                        ? "Release this claim as a project admin"
                        : "Only project admins can release another actor's claim"
                    }
                  >
                    Release (admin)
                  </Button>
                )}
                {canReassign && (
                  <ClaimReassignPicker
                    taskId={task.id}
                    projectId={task.projectId}
                    claim="work"
                    currentHolder={workHolder}
                    onReassigned={onClaimReassigned}
                  />
                )}
              </>
            ) : (
              <>
                <span className="td-prop-label">Unassigned</span>
                {/* No Claim button: POST /tasks/:id/claim only succeeds from the
                    workflow's initial state, where the header's Start button
                    already claims and starts. Every other unassigned state
                    would answer 409 bad_state, and no reassign exists for a
                    task without a holder, so nothing is offered here. */}
              </>
            )}
          </span>
        </span>

        {/* Reviewer (review claim) + admin release */}
        {hasReviewClaim && (
          <>
            <span className="td-prop-label">Reviewer</span>
            <span className="td-prop-value">
              <span className="td-assignee-row">
                <span>{getReviewerLabel(task)}</span>
                {/* Disabled-with-reason for non-admins, mirroring the work
                    claim + status-override controls (never hidden). */}
                {canWrite && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setAdminReleaseConfirm("review")}
                    disabled={!isProjectAdmin || adminReleaseBusy}
                    title={
                      isProjectAdmin
                        ? "Release this review claim as a project admin"
                        : "Only project admins can release another actor's claim"
                    }
                  >
                    Release
                  </Button>
                )}
                {canReassign && (
                  <ClaimReassignPicker
                    taskId={task.id}
                    projectId={task.projectId}
                    claim="review"
                    currentHolder={reviewHolder}
                    onReassigned={onClaimReassigned}
                  />
                )}
              </span>
            </span>
          </>
        )}

        {/* Labels: read-only badges for everyone; add/remove editor only for
            a human with project write access (canEditLabels). A non-write
            viewer with no labels sees nothing here at all (same as the
            pre-editor behavior) rather than a dead editor -- "sees no
            editor" is one of the two acceptable non-permitted outcomes
            alongside disabled-with-reason. */}
        {(canEditLabels || labels.length > 0) && (
          <>
            <span className="td-prop-label">Labels</span>
            <span className="td-prop-value">
              <span className="td-labels-list">
                {labels.map((label) => (
                  <span key={label} className="badge badge--neutral td-label-chip">
                    {label}
                    {canEditLabels && (
                      <button
                        type="button"
                        className="td-label-remove"
                        onClick={() => void handleRemoveLabel(label)}
                        disabled={labelsBusy}
                        aria-label={`Remove label ${label}`}
                      >
                        <Icon name="x" size={9} aria-hidden />
                      </button>
                    )}
                  </span>
                ))}
              </span>
              {canEditLabels && (
                <span className="td-label-add-row">
                  <input
                    className="td-label-input"
                    list="td-label-suggestions"
                    value={labelDraft}
                    onChange={(e) => {
                      setLabelDraft(e.target.value);
                      setLabelError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAddLabel();
                      }
                    }}
                    placeholder="Add label…"
                    disabled={labelsBusy}
                    aria-label="Add label"
                  />
                  <datalist id="td-label-suggestions">
                    {projectLabels
                      .filter((l) => !labels.includes(l))
                      .map((l) => (
                        <option key={l} value={l} />
                      ))}
                  </datalist>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleAddLabel()}
                    disabled={labelsBusy || labelDraft.length === 0}
                    loading={labelsBusy}
                  >
                    Add
                  </Button>
                </span>
              )}
              {labelError && (
                <span className="td-label-error" role="alert">
                  {labelError}
                </span>
              )}
            </span>
          </>
        )}

        {/* Branch */}
        {task.branchName && (
          <>
            <span className="td-prop-label">Branch</span>
            <span className="td-prop-value">
              <span className="td-branch-chip" title={task.branchName}>
                <Icon name="branch" size={11} aria-hidden />
                {task.branchName}
              </span>
            </span>
          </>
        )}

        {/* PR */}
        {task.prUrl && (
          <>
            <span className="td-prop-label">PR</span>
            <span className="td-prop-value">
              {isHttpUrl(task.prUrl) ? (
                <a
                  href={task.prUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="td-branch-chip"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Icon name="pr" size={11} aria-hidden />
                  {task.prNumber ? `#${task.prNumber}` : "Open PR"}
                </a>
              ) : (
                <span className="td-branch-chip">
                  <Icon name="pr" size={11} aria-hidden />
                  {task.prNumber ? `#${task.prNumber}` : "PR"}
                </span>
              )}
            </span>
          </>
        )}

        {/* Due date */}
        <span className="td-prop-label">Due date</span>
        <span className="td-prop-value">
          {task.dueAt ? (
            <span
              className={["td-due-val", overdue ? "td-due-val--overdue" : ""]
                .filter(Boolean)
                .join(" ")}
              title={formatAbsoluteDate(task.dueAt)}
            >
              <Icon name="calendar" size={12} aria-hidden />
              {formatShortDate(task.dueAt)}
              {overdue && " · Overdue"}
            </span>
          ) : (
            <span className="td-prop-label">None</span>
          )}
        </span>

        {/* Created */}
        <span className="td-prop-label">Created</span>
        <span className="td-prop-value td-prop-value--muted num">
          {formatShortDate(task.createdAt)}
        </span>

        {/* Spec score (label matches the badge's name; no "/100"). */}
        {confidenceScore !== null && (
          <>
            <span className="td-prop-label">Spec</span>
            <span className="td-prop-value">
              <span
                className={[
                  "td-conf",
                  confidenceTier ? `td-conf--${confidenceTier}` : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <span className="td-conf-bar" aria-hidden="true">
                  <span
                    className="td-conf-bar-fill"
                    // eslint-disable-next-line no-restricted-syntax
                    style={{ width: `${confidenceScore}%` }} /* dynamic: confidence percentage width */
                  />
                </span>
                <span className="td-conf-num num">{confidenceScore}</span>
              </span>
            </span>
          </>
        )}

      </div>

      <div className="td-aside-divider" />
      <p className="td-next-transition">
        Workflow: {nextStep}{" "}
        {task.status === "in_progress" && (
          <>
            Next:{" "}
            <span className="td-next-transition-to">Review</span>.
          </>
        )}
        {task.status === "open" && (
          <>
            Claim and start to begin work.
          </>
        )}
        {task.status === "review" && (
          <>
            Awaiting{" "}
            <span className="td-next-transition-to">approval</span>{" "}
            or change request.
          </>
        )}
      </p>

      <ConfirmDialog
        open={adminReleaseConfirm !== null}
        title={adminReleaseConfirm === "review" ? "Release review claim?" : "Release claim?"}
        message={
          adminReleaseConfirm === "review"
            ? `${getReviewerLabel(task)} currently holds the review claim on this task. Releasing it may interrupt an in-progress review.`
            : `${getAssigneeLabel(task)} currently holds the work claim on this task. Releasing it may interrupt work in progress.`
        }
        confirmLabel="Release"
        cancelLabel="Cancel"
        tone="danger"
        busy={adminReleaseBusy}
        onConfirm={() => void confirmAdminRelease()}
        onCancel={() => {
          if (!adminReleaseBusy) setAdminReleaseConfirm(null);
        }}
      />
    </div>
  );
}
