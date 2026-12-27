"use client";

// Task detail header: breadcrumb (page context) + level-1 title (page
// context) + action row (StatusChip · gated transition button · Edit ·
// overflow menu).
//
// Heading levels rendered by the task detail surface, by context:
//   MODAL (variant="modal"): the modal's own title is a level-2 heading
//   (<h2>, Modal's default headingLevel) and the four section titles below it
//   are level-3 (<h3>); this component only renders the action row.
//   PAGE (variant="page"): this component renders the level-1 title (<h1>)
//   and the four section titles are level-2 (<h2>).
// Headings written inside the markdown of a description, a template field, a
// result or a comment rank one level below the section title they stand in;
// the section level is derived once in TaskDetail.tsx and passed to
// components/Markdown.tsx, which re-ranks them (see its header comment).

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { Task, User, TransitionRuleFailure } from "@/lib/api";
import { normalizeStatus } from "@/lib/status";
import { boardHref, projectsHref } from "@/lib/routes";
import { DEMOTE_LABEL, demoteBlockedHint } from "@/lib/backlogDemote";
import { StatusChip } from "@/components/ui/StatusChip";
import { Icon } from "@/components/ui/Icon";
import DropdownMenu from "@/components/ui/DropdownMenu";
import Select from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import FormField from "@/components/ui/FormField";

export type AdvanceAction = "start" | "submit_review" | "mark_done";

/** Result of an admin status-override attempt, returned by the
 * `onOverrideStatus` handler (implemented in TaskDetail.tsx, which owns the
 * actual `transitionTask` call). `"blocked"` carries the 422
 * `precondition_failed` body so this component can render the failing
 * rules and, when `canForce` is true, the forceReason retry form.
 * `"error"` means a non-precondition error was already surfaced via
 * `onError` upstream; this component has nothing further to render. */
export type StatusOverrideResult =
  | { kind: "success" }
  | { kind: "blocked"; message: string; failed: TransitionRuleFailure[]; canForce: boolean }
  | { kind: "error" };

// Fallback state list used when the caller hasn't threaded the project's
// effective workflow states through to the task detail surface. Covers the
// built-in default workflow; a follow-up could fetch getEffectiveWorkflow()
// here to offer the project's actual custom states instead of these four.
const BASE_STATES = [
  { value: "open", label: "Open" },
  { value: "in_progress", label: "In Progress" },
  { value: "review", label: "Review" },
  { value: "done", label: "Done" },
];

const MIN_FORCE_REASON_LENGTH = 10;

interface TaskHeaderProps {
  task: Task;
  user: User | null;
  variant: "modal" | "page";
  /** Team id — used to build breadcrumb link */
  teamId?: string;
  /** Project display name (page context only) */
  projectName?: string;
  /** Project id — used to build breadcrumb link */
  projectId?: string;
  /** Validated list URL the page was opened from (see `safeBackHref`).
   * When set, the page breadcrumb starts with a "Tasks" crumb linking to it;
   * when absent that crumb is not rendered. Page context only. */
  backHref?: string | null;
  isEditing: boolean;
  /** True for a human with project write access. Without it the header shows
   * only the status chip: every action here calls a write route. */
  canWrite: boolean;
  advanceBusy: boolean;
  onStartEditing: () => void;
  onAdvance: (action: AdvanceAction) => void;
  /** Opens the delete task confirm dialog */
  onDeleteRequest: () => void;
  /** Promotes a backlog task (PATCH status "open"). Only rendered/called
   * when task.status === "backlog" and, like Edit and Delete, only with
   * write access; the server enforces the same gate. */
  onPromote: () => void;
  /** Opens the discard confirm dialog for a backlog task (PATCH status
   * "abandoned" on confirm, see TaskDetail's onDiscardRequest handler). */
  onDiscardRequest: () => void;
  /** Moves an open, unclaimed task back to backlog (PATCH status
   * "backlog"). Only rendered when task.status === "open"; disabled with a
   * hint while a work or review claim exists. The server enforces both the
   * write-tier gate and the no-claim rule. */
  onDemote: () => void;
  /** True while a promote, discard or demote request for this task is in
   * flight; disables those buttons, mirroring advanceBusy above. */
  backlogActionBusy: boolean;
  /** Scrolls to the review panel section */
  onScrollToReview: () => void;
  /** True for a human who is a team ADMIN or a per-project PROJECT_ADMIN.
   * Gates the admin status-override control below; false renders it
   * disabled with an inline reason (never hidden). */
  isProjectAdmin: boolean;
  /** Valid target states for the admin status-override dropdown, derived from
   * the effective workflow's outgoing edges from the current status (so no
   * pick can 400 on a non-edge). null = not loaded → fall back to the base
   * states; [] = a terminal state with no outgoing edges. */
  statusOverrideTargets?: string[] | null;
  /** Attempts `transitionTask(task.id, target, options)`. Implemented in
   * TaskDetail.tsx so the actual fetch + task refresh stays alongside the
   * other status-mutating handlers (handleAdvance, handleClaim, ...). */
  onOverrideStatus: (
    target: string,
    options?: { force?: boolean; forceReason?: string },
  ) => Promise<StatusOverrideResult>;
}

export default function TaskHeader({
  task,
  user,
  variant,
  teamId,
  projectName,
  projectId,
  backHref,
  isEditing,
  canWrite,
  advanceBusy,
  onStartEditing,
  onAdvance,
  onDeleteRequest,
  onPromote,
  onDiscardRequest,
  onDemote,
  backlogActionBusy,
  onScrollToReview,
  isProjectAdmin,
  statusOverrideTargets = null,
  onOverrideStatus,
}: TaskHeaderProps) {
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowRef = useRef<HTMLButtonElement>(null);

  // ── Admin status override ─────────────────────────────────────────────
  // The control lives behind the "More actions" menu: `adminOpen` shows it.
  const [adminOpen, setAdminOpen] = useState(false);
  const adminRowRef = useRef<HTMLDivElement>(null);
  const adminHintRef = useRef<HTMLSpanElement>(null);
  // Opening the row moves focus to its first control: the status picker, or
  // the "no status changes" hint when the workflow offers none.
  useEffect(() => {
    if (!adminOpen) return;
    const picker = adminRowRef.current?.querySelector<HTMLElement>('[role="combobox"]');
    (picker ?? adminHintRef.current)?.focus();
  }, [adminOpen]);
  const [overrideTarget, setOverrideTarget] = useState("");
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [blocked, setBlocked] = useState<
    { target: string; message: string; failed: TransitionRuleFailure[]; canForce: boolean } | null
  >(null);
  const [showForceForm, setShowForceForm] = useState(false);
  const [forceReason, setForceReason] = useState("");

  // When the effective-workflow edges are known, offer ONLY the reachable
  // targets (so no pick can 400 on a non-edge); otherwise fall back to the
  // base states minus the current one. A known-but-empty list means the
  // current state is terminal (no outgoing edges) — the control renders a
  // note instead of an empty dropdown.
  const statusOptions =
    statusOverrideTargets === null
      ? BASE_STATES.filter((s) => s.value !== task.status)
      : statusOverrideTargets
          .filter((to) => to !== task.status)
          .map((to) => BASE_STATES.find((s) => s.value === to) ?? { value: to, label: to });
  const noOutgoingEdges = statusOverrideTargets !== null && statusOptions.length === 0;

  async function submitOverride(target: string, options?: { force?: boolean; forceReason?: string }) {
    setOverrideBusy(true);
    try {
      const result = await onOverrideStatus(target, options);
      if (result.kind === "success") {
        setBlocked(null);
        setShowForceForm(false);
        setForceReason("");
        setOverrideTarget("");
      } else if (result.kind === "blocked") {
        setBlocked({ target, message: result.message, failed: result.failed, canForce: result.canForce });
      }
      // "error": already surfaced via onError upstream; nothing to do here.
    } finally {
      setOverrideBusy(false);
    }
  }

  function closeAdminRow() {
    setAdminOpen(false);
    setBlocked(null);
    setShowForceForm(false);
    setForceReason("");
    setOverrideTarget("");
    overflowRef.current?.focus();
  }

  function cancelForceForm() {
    setShowForceForm(false);
    setForceReason("");
    setBlocked(null);
  }

  // Mirrors the backend branchPresent + prPresent gates exactly: prPresent
  // requires the PR number too (the edit form derives it from the PR URL).
  const hasWorkArtifacts = Boolean(
    task.branchName && task.prUrl && task.prNumber != null,
  );

  // The gated-workflow transitions allowed from the current state. The
  // default workflow allows BOTH review and done from in_progress; the
  // sidebar's Release covers the third edge (back to open, claim cleared).
  interface TransitionDef {
    action: AdvanceAction;
    label: string;
    disabled: boolean;
    hint: string | undefined;
  }
  const transitions: TransitionDef[] = [];
  if (!isEditing && canWrite) {
    if (
      task.status === "open" &&
      !task.claimedByUserId &&
      !task.claimedByAgentId
    ) {
      transitions.push({
        action: "start",
        label: "Start",
        disabled: false,
        hint: undefined,
      });
    } else if (
      task.status === "in_progress" &&
      task.claimedByUserId === user?.id
    ) {
      // Distinguish "nothing recorded yet" from "URL saved but no PR number
      // derived" (non-canonical URL), so the hint stays actionable.
      const gateHint = hasWorkArtifacts
        ? undefined
        : task.prUrl && task.prNumber == null
          ? "PR URL must be the canonical github.com/owner/repo/pull/N form, re-save it via Edit"
          : "Record branch and PR URL via Edit first";
      transitions.push({
        action: "submit_review",
        label: "Move to Review",
        disabled: !hasWorkArtifacts,
        hint: gateHint,
      });
      transitions.push({
        action: "mark_done",
        label: "Mark done",
        disabled: !hasWorkArtifacts,
        hint: gateHint,
      });
    }
  }
  const transitionHint = transitions.find((t) => t.hint)?.hint;
  const demoteHint = demoteBlockedHint(task);

  const boardUrl = boardHref({ teamId, projectId });

  return (
    <div>
      {/* Breadcrumb: page context only, rendered when project data is supplied */}
      {variant === "page" && teamId && (
        <nav className="td-breadcrumb" aria-label="Breadcrumb">
          {backHref && (
            <>
              <Link href={backHref}>Tasks</Link>
              <span className="td-breadcrumb-sep" aria-hidden="true">
                /
              </span>
            </>
          )}
          <Link href={projectsHref({ teamId })}>Projects</Link>
          <span className="td-breadcrumb-sep" aria-hidden="true">
            /
          </span>
          {projectName && projectId && (
            <>
              <Link href={boardUrl}>{projectName}</Link>
              <span className="td-breadcrumb-sep" aria-hidden="true">
                /
              </span>
            </>
          )}
          <span aria-current="page">{task.title}</span>
        </nav>
      )}

      {/* Task title H1: page context only (the modal's own title slot is an h2) */}
      {variant === "page" && !isEditing && (
        <h1 className="td-title">{task.title}</h1>
      )}

      {/* Action row: always rendered (view mode and edit mode) */}
      <div className="td-head-row">
        <StatusChip status={normalizeStatus(task.status)} />

        {/* Gated transition buttons (view mode only) */}
        {!isEditing && transitions.length > 0 && (
          <>
            {transitions.map((t) => (
              <button
                key={t.action}
                type="button"
                className="td-btn-transition"
                onClick={() => void onAdvance(t.action)}
                disabled={advanceBusy || t.disabled}
                title={t.hint}
                aria-busy={advanceBusy || undefined}
              >
                <Icon name="arrow-right" size={13} aria-hidden />
                {t.label}
              </button>
            ))}
            {transitionHint && (
              <span className="td-transition-hint">{transitionHint}</span>
            )}
          </>
        )}

        {/* Backlog Promote/Discard: same slot as the gated transition
            buttons above, since a backlog task has no workflow transitions
            of its own. */}
        {!isEditing && canWrite && task.status === "backlog" && (
          <>
            <button
              type="button"
              className="td-btn-transition"
              onClick={onPromote}
              disabled={backlogActionBusy}
              aria-busy={backlogActionBusy || undefined}
            >
              <Icon name="arrow-right" size={13} aria-hidden />
              Promote
            </button>
            <button
              type="button"
              className="td-btn-transition"
              onClick={onDiscardRequest}
              disabled={backlogActionBusy}
            >
              Discard
            </button>
          </>
        )}

        {/* Open task: move it back out of the claimable pool. Disabled with a
            visible reason while anyone holds a work or review claim. */}
        {!isEditing && canWrite && task.status === "open" && (
          <>
            <button
              type="button"
              className="td-btn-transition"
              onClick={onDemote}
              disabled={backlogActionBusy || demoteHint !== null}
              title={demoteHint ?? undefined}
              aria-busy={backlogActionBusy || undefined}
            >
              {DEMOTE_LABEL}
            </button>
            {demoteHint && <span className="td-transition-hint">{demoteHint}</span>}
          </>
        )}

        {/* Review state: scroll affordance (view mode only) */}
        {!isEditing && canWrite && task.status === "review" && (
          <button
            type="button"
            className="td-btn-transition"
            onClick={onScrollToReview}
          >
            <Icon name="arrow-right" size={13} aria-hidden />
            Jump to review
          </button>
        )}

        {/* Right-aligned: Edit + overflow menu (view mode) */}
        {!isEditing && canWrite && (
          <div className="td-head-right">
            <button
              type="button"
              className="td-btn-edit"
              onClick={onStartEditing}
              aria-label="Edit"
            >
              <Icon name="edit" size={13} aria-hidden />
              Edit
            </button>

            <button
              ref={overflowRef}
              type="button"
              className="td-btn-icon"
              aria-label="More actions"
              aria-expanded={overflowOpen}
              onClick={() => setOverflowOpen((v) => !v)}
            >
              <Icon name="dots" size={14} aria-hidden />
            </button>

            <DropdownMenu
              anchorRef={overflowRef}
              open={overflowOpen}
              onClose={() => setOverflowOpen(false)}
              align="end"
            >
              {isProjectAdmin ? (
                <button
                  type="button"
                  className="app-dropdown-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    setAdminOpen(true);
                  }}
                >
                  Change status…
                </button>
              ) : (
                <button
                  type="button"
                  className="app-dropdown-item app-dropdown-item-disabled"
                  disabled
                >
                  Change status (admins only)
                  <span className="app-dropdown-item-reason">
                    Only project admins can override task status
                  </span>
                </button>
              )}
              <button
                type="button"
                className="app-dropdown-item app-dropdown-item-danger"
                onClick={() => {
                  setOverflowOpen(false);
                  onDeleteRequest();
                }}
              >
                Delete task
              </button>
            </DropdownMenu>
          </div>
        )}
      </div>

      {/* Admin status override: opened from the "More actions" menu (admins
          only; non-admins see a disabled menu entry with the reason). Never
          rendered mid-edit (mirrors the other controls above). */}
      {!isEditing && isProjectAdmin && adminOpen && (
        <div className="td-admin-row" ref={adminRowRef}>
          <span className="td-admin-row-kicker">Admin</span>
          {noOutgoingEdges ? (
              <span className="td-transition-hint" ref={adminHintRef} tabIndex={-1}>
                No status changes are defined from this state in the workflow.
              </span>
            ) : (
              <>
                <Select
                  value={overrideTarget}
                  onChange={setOverrideTarget}
                  options={statusOptions}
                  placeholder="Change status to…"
                  ariaLabel="Change task status (admin override)"
                  className="td-admin-select"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!overrideTarget || overrideBusy}
                  loading={overrideBusy}
                  onClick={() => void submitOverride(overrideTarget)}
                >
                  Set status
                </Button>
              </>
            )}
          <Button size="sm" variant="ghost" onClick={closeAdminRow} disabled={overrideBusy}>
            Close
          </Button>

          {blocked && (
            <div className="td-admin-blocked">
              <p className="td-admin-blocked-message">{blocked.message}</p>
              {blocked.failed.length > 0 && (
                <ul className="td-admin-blocked-list">
                  {blocked.failed.map((f) => (
                    <li key={f.rule}>
                      {f.message}
                      {f.error ? ` (${f.error})` : ""}
                    </li>
                  ))}
                </ul>
              )}
              {!blocked.canForce ? (
                <span className="td-transition-hint">This transition cannot be forced.</span>
              ) : !showForceForm ? (
                <Button
                  size="sm"
                  variant="outline-danger"
                  onClick={() => setShowForceForm(true)}
                >
                  Override anyway…
                </Button>
              ) : (
                <div className="td-force-form">
                  <FormField
                    label="Reason for override"
                    hint={`Required, at least ${MIN_FORCE_REASON_LENGTH} characters. This is audited as task.transitioned.forced.`}
                  >
                    <textarea
                      value={forceReason}
                      onChange={(e) => setForceReason(e.target.value)}
                      rows={2}
                      className="td-form-textarea"
                    />
                  </FormField>
                  <div className="td-force-form-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={cancelForceForm}
                      disabled={overrideBusy}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={forceReason.trim().length < MIN_FORCE_REASON_LENGTH || overrideBusy}
                      loading={overrideBusy}
                      onClick={() =>
                        void submitOverride(blocked.target, {
                          force: true,
                          forceReason: forceReason.trim(),
                        })
                      }
                    >
                      Confirm override
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
