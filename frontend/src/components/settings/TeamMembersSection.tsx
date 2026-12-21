"use client";

// Members of the current team on /settings/team. Every member sees who is in
// the team. Team admins also see the open invitations (and can withdraw them),
// invite a person by exact login name and remove members. Removing a member
// ends all of their access to the team, so the dialog says what goes with it.
// Every member can leave the team from their own row; that is the same removal
// with a dialog worded for the person who is leaving.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getTeamInvites,
  getTeamMembers,
  inviteTeamMember,
  removeTeamMember,
  withdrawTeamInvite,
  type OpenTeamInvite,
  type Team,
  type TeamMemberEntry,
  type TeamRole,
} from "../../lib/api";
import AlertBanner from "../ui/AlertBanner";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import Card from "../ui/Card";
import ConfirmDialog from "../ui/ConfirmDialog";
import FormField from "../ui/FormField";
import { formatShortDate } from "../../lib/time";

const ROLE_LABEL: Record<TeamRole, string> = {
  ADMIN: "Admin",
  HUMAN_MEMBER: "Member",
  REVIEWER: "Reviewer",
};

interface TeamMembersSectionProps {
  team: Team;
  /** The signed-in person: their own row has Leave team instead of Remove. */
  currentUserId: string | null;
  /** Called after a member was removed, so what hung on them (their tokens) can be read again. */
  onMemberRemoved?: () => void;
  /** Called after the signed-in person left the team: the page they were on no longer belongs to them. */
  onLeft?: () => void;
  /** The person left but claims stay pending: their access is gone now, `onLeft` follows their Continue. */
  onLeftPending?: () => void;
  /** After `onLeftPending`: reloading the team list failed, so the shell may still offer the left team. */
  listReloadFailed?: boolean;
  /** A retry of that reload is in flight. */
  listReloading?: boolean;
  onRetryListReload?: () => void;
  /** The page is moving on after a confirmed leave: Leave, its confirmation and Continue stay off until it has. */
  leaveInFlight?: boolean;
}

interface Loaded {
  teamId: string;
  members: TeamMemberEntry[];
  invites: OpenTeamInvite[];
}

interface PendingClaims {
  teamId: string;
  userId: string;
  name: string;
  count: number;
}

/** `all` with the entry of that person in that team replaced by `entry`, or dropped when nothing is pending. */
function withPending(all: PendingClaims[], entry: PendingClaims): PendingClaims[] {
  const others = all.filter((held) => held.teamId !== entry.teamId || held.userId !== entry.userId);
  return entry.count > 0 ? [...others, entry] : others;
}

function displayName(person: { login: string; name: string | null }) {
  return person.name?.trim() || person.login;
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number }).status;
}

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export default function TeamMembersSection({ team, currentUserId, onMemberRemoved, onLeft, onLeftPending, listReloadFailed, listReloading, onRetryListReload, leaveInFlight }: TeamMembersSectionProps) {
  const isAdmin = team.role === "ADMIN";
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The failure of one particular load; a later load (a retry, another team) outdates it.
  const [loadFailure, setLoadFailure] = useState<{ teamId: string; key: number; message: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [login, setLogin] = useState("");
  const [role, setRole] = useState<TeamRole>("HUMAN_MEMBER");
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<TeamMemberEntry | null>(null);
  const [removing, setRemoving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // A refusal of the removal stays in the dialog, next to the button that was pressed.
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Claims that were still on their tasks when a removal answered, for each
  // removed person of each team: removing the next member keeps the earlier ones.
  const [pendingClaims, setPendingClaims] = useState<PendingClaims[]>([]);
  const [releasingId, setReleasingId] = useState<string | null>(null);
  // Set when the signed-in person left and claims could not be released at once:
  // the page stays on this result until they continue.
  const [leftPending, setLeftPending] = useState<number | null>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  // Results show above a long list, possibly far off screen: they take the focus.
  const messageRef = useRef<HTMLDivElement>(null);
  const removeErrorRef = useRef<HTMLDivElement>(null);
  // Set at once, unlike state: two events of one tick both see the closure of the same render.
  const busy = useRef({ invite: false, withdraw: false, remove: false });

  useEffect(() => {
    if (notice || actionError) messageRef.current?.focus();
  }, [notice, actionError]);
  // The button that was pressed is disabled while the request runs and loses
  // the focus; a refusal takes it, inside the dialog.
  useEffect(() => {
    if (removeError) removeErrorRef.current?.focus();
  }, [removeError]);
  useEffect(() => {
    if (leftPending !== null) leftRef.current?.focus();
  }, [leftPending]);

  const reload = useCallback(() => setReloadKey((n) => n + 1), []);

  // Members for everyone, invitations only for an admin (the server refuses
  // them to anyone else). The last team resolved wins: a late answer for a
  // team that is no longer shown is dropped.
  useEffect(() => {
    let cancelled = false;
    Promise.all([getTeamMembers(team.id), isAdmin ? getTeamInvites(team.id) : Promise.resolve([])])
      .then(([members, invites]) => {
        if (!cancelled) setLoaded({ teamId: team.id, members, invites });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadFailure({ teamId: team.id, key: reloadKey, message: messageOf(err, "Failed to load the team members.") });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [team.id, isAdmin, reloadKey]);

  const leaving = removeTarget !== null && removeTarget.userId === currentUserId;
  const view = loaded && loaded.teamId === team.id ? loaded : null;
  const loadError =
    loadFailure && loadFailure.teamId === team.id && loadFailure.key === reloadKey ? loadFailure.message : null;

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = login.trim();
    if (busy.current.invite || !trimmed) return;
    busy.current.invite = true;
    setInviting(true);
    setInviteError(null);
    setNotice(null);
    try {
      const { kind } = await inviteTeamMember(team.id, { login: trimmed, role });
      setNotice(
        kind === "member"
          ? `${trimmed} is already a member. Their role is now ${ROLE_LABEL[role]}.`
          : `Invitation sent to ${trimmed}. They join the team once they accept it.`,
      );
      setLogin("");
      reload();
    } catch (err) {
      setInviteError(
        statusOf(err) === 404
          ? `No user has the login "${trimmed}". Enter the exact login name.`
          : messageOf(err, "The invitation could not be sent."),
      );
    } finally {
      busy.current.invite = false;
      setInviting(false);
    }
  }

  async function handleWithdraw(invite: OpenTeamInvite) {
    if (busy.current.withdraw) return;
    busy.current.withdraw = true;
    setWithdrawingId(invite.id);
    setActionError(null);
    setNotice(null);
    try {
      await withdrawTeamInvite(team.id, invite.id);
      reload();
    } catch (err) {
      if (statusOf(err) === 404) {
        setActionError(`The invitation to ${invite.user.login} is no longer open.`);
        reload();
      } else {
        setActionError(messageOf(err, "The invitation could not be withdrawn."));
      }
    } finally {
      busy.current.withdraw = false;
      setWithdrawingId(null);
    }
  }

  async function handleConfirmRemove() {
    if (!removeTarget || busy.current.remove) return;
    const target = removeTarget;
    busy.current.remove = true;
    setRemoving(true);
    setActionError(null);
    setRemoveError(null);
    setNotice(null);
    try {
      const result = await removeTeamMember(team.id, target.userId);
      if (target.userId === currentUserId) {
        // Their own access is gone: nothing on this page is theirs to read or
        // change any more, so nothing is reloaded. Without pending claims the
        // page moves on; with them, the result is shown first.
        setRemoveTarget(null);
        if (result.claimsPending.length > 0) {
          setLeftPending(result.claimsPending.length);
          onLeftPending?.();
        } else {
          onLeft?.();
        }
        return;
      }
      setNotice(
        `${displayName(target.user)} was removed from the team. ` +
          `${result.agentTokensRevoked} agent ${result.agentTokensRevoked === 1 ? "token was" : "tokens were"} revoked.`,
      );
      setPendingClaims((all) =>
        withPending(all, { teamId: team.id, userId: target.userId, name: displayName(target.user), count: result.claimsPending.length }),
      );
      setRemoveTarget(null);
      reload();
      onMemberRemoved?.();
    } catch (err) {
      const status = statusOf(err);
      if (status === 404) {
        setActionError(
          target.userId === currentUserId
            ? "You are no longer a member of this team."
            : `${displayName(target.user)} is no longer a member of this team.`,
        );
        setRemoveTarget(null);
        reload();
      } else {
        // 409: the last admin, or someone else is changing the members right
        // now. The server's message says which. The dialog stays open with it,
        // so it is in view however long the list is; Keep member closes it.
        setRemoveError(messageOf(err, "The member could not be removed."));
      }
    } finally {
      busy.current.remove = false;
      setRemoving(false);
    }
  }

  // The removal again, for someone who is no longer a member: it releases the
  // claims the first call had to leave.
  async function handleReleasePending(held: PendingClaims) {
    if (busy.current.remove) return;
    busy.current.remove = true;
    setReleasingId(held.userId);
    setActionError(null);
    setNotice(null);
    try {
      const result = await removeTeamMember(held.teamId, held.userId);
      setPendingClaims((all) => withPending(all, { ...held, count: result.claimsPending.length }));
      if (result.claimsPending.length === 0) {
        setNotice(`The remaining task claims of ${held.name} were released.`);
      } else {
        setActionError("The tasks are still being changed. Try again in a moment.");
      }
    } catch (err) {
      if (statusOf(err) === 404) {
        setPendingClaims((all) => withPending(all, { ...held, count: 0 }));
        setNotice(`No task claims of ${held.name} are left.`);
      } else {
        setActionError(messageOf(err, "The claims could not be released."));
      }
    } finally {
      busy.current.remove = false;
      setReleasingId(null);
    }
  }

  if (leftPending !== null) {
    const many = leftPending !== 1;
    return (
      <Card>
        <section id="members">
          <h2 className="settings-section-heading">You left {team.name}</h2>
          <div ref={leftRef} tabIndex={-1} className="settings-member-messages">
            <AlertBanner tone="warning" title={`${leftPending} task ${many ? "claims" : "claim"} not released yet`}>
              <p>
                {many ? `${leftPending} tasks you held were` : "One task you held was"} being changed at that moment, so{" "}
                {many ? "their claims stay" : "its claim stays"} for now. The periodic cleanup releases{" "}
                {many ? "them" : "it"}; it can be switched off, so there is no fixed time.
              </p>
            </AlertBanner>
          </div>
          {listReloadFailed && (
            <div className="settings-member-messages">
              <AlertBanner tone="danger" title="Could not reload your teams">
                <p>Your team list may be out of date. Retry to reload it, or continue.</p>
              </AlertBanner>
              <Button variant="secondary" size="sm" disabled={listReloading || leaveInFlight} onClick={() => onRetryListReload?.()}>
                {listReloading ? "Retrying…" : "Retry"}
              </Button>
            </div>
          )}
          <div className="settings-team-name-actions">
            <Button size="sm" disabled={leaveInFlight} onClick={() => onLeft?.()}>
              Continue
            </Button>
          </div>
        </section>
      </Card>
    );
  }

  return (
    <Card>
      <section id="members">
        <h2 className="settings-section-heading">Members</h2>
        <p className="settings-section-desc">
          The people in this team.
          {isAdmin
            ? " Invite a person by their exact login name; they join when they accept the invitation."
            : " Only team admins can invite or remove other people. Members can leave on their own."}
        </p>

        <div ref={messageRef} tabIndex={-1} className="settings-member-messages">
          {notice && (
            <AlertBanner tone="success" onDismiss={() => setNotice(null)}>
              {notice}
            </AlertBanner>
          )}
          {actionError && (
            <AlertBanner tone="danger" title="Not done" onDismiss={() => setActionError(null)}>
              {actionError}
            </AlertBanner>
          )}
        </div>
        {pendingClaims.filter((held) => held.teamId === team.id).map((held) => (
          <AlertBanner key={held.userId} tone="warning" title={`${held.count} task ${held.count === 1 ? "claim" : "claims"} of ${held.name} not released yet`}>
            <p>
              {held.name} has no access to the team any more. {held.count === 1 ? "One task they held" : `${held.count} tasks they held`}{" "}
              {held.count === 1 ? "was" : "were"} being changed at that moment (an edit by a colleague, a pull request merge or another running change), so{" "}
              {held.count === 1 ? "its claim stays" : "their claims stay"} for now. The server keeps trying for about a minute. If{" "}
              {held.count === 1 ? "the claim is" : "the claims are"} still there after that, release {held.count === 1 ? "it" : "them"} here.
            </p>
            <Button variant="secondary" size="sm" onClick={() => handleReleasePending(held)} disabled={releasingId !== null}>
              {releasingId === held.userId ? "Releasing…" : held.count === 1 ? "Release the claim now" : "Release the claims now"}
            </Button>
          </AlertBanner>
        ))}

        {loadError && (
          <>
            <AlertBanner tone="danger" title="Could not load the members">
              {loadError}
            </AlertBanner>
            <Button variant="secondary" size="sm" onClick={reload}>
              Retry
            </Button>
          </>
        )}
        {!view ? (
          loadError ? null : (
            <p className="settings-section-desc" role="status">
              Loading members…
            </p>
          )
        ) : (
          <>
            <ul className="settings-member-list" role="list" aria-label="Team members">
              {view.members.map((member) => {
                const isSelf = member.userId === currentUserId;
                return (
                  <li key={member.id} className="settings-member-row">
                    <div className="settings-member-text">
                      <p className="settings-member-name">
                        {displayName(member.user)}
                        {isSelf && <span className="settings-member-self"> (you)</span>}
                      </p>
                      <p className="settings-member-meta">{member.user.login}</p>
                    </div>
                    <div className="settings-member-actions">
                      <Badge tone={member.role === "ADMIN" ? "primary" : "neutral"}>
                        {ROLE_LABEL[member.role]}
                      </Badge>
                      {isSelf && (
                        <Button
                          variant="outline-danger"
                          size="sm"
                          disabled={leaveInFlight}
                          onClick={() => {
                            setActionError(null);
                            setRemoveError(null);
                            setNotice(null);
                            setRemoveTarget(member);
                          }}
                        >
                          Leave team
                        </Button>
                      )}
                      {isAdmin && !isSelf && (
                        <Button
                          variant="outline-danger"
                          size="sm"
                          aria-label={`Remove ${displayName(member.user)} from the team`}
                          onClick={() => {
                            setActionError(null);
                            setRemoveError(null);
                            setNotice(null);
                            setRemoveTarget(member);
                          }}
                        >
                          Remove
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            {isAdmin && (
              <>
                <h3 className="settings-subsection-heading">Open invitations</h3>
                {view.invites.length === 0 ? (
                  <p className="settings-section-desc">No open invitations.</p>
                ) : (
                  <ul className="settings-member-list" role="list" aria-label="Open invitations">
                    {view.invites.map((invite) => (
                      <li key={invite.id} className="settings-member-row">
                        <div className="settings-member-text">
                          <p className="settings-member-name">{displayName(invite.user)}</p>
                          <p className="settings-member-meta">
                            {invite.user.login} · {ROLE_LABEL[invite.role]} · open until{" "}
                            {formatShortDate(invite.expiresAt)}
                          </p>
                        </div>
                        <div className="settings-member-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={withdrawingId === invite.id}
                            disabled={withdrawingId !== null}
                            aria-label={`Withdraw the invitation to ${invite.user.login}`}
                            onClick={() => void handleWithdraw(invite)}
                          >
                            Withdraw
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                <h3 className="settings-subsection-heading">Invite a person</h3>
                <form onSubmit={(e) => void handleInvite(e)} className="settings-member-invite-form">
                  <FormField label="Login name" hint="The exact login of an existing user. Partial names find nobody.">
                    <input
                      value={login}
                      onChange={(e) => {
                        setLogin(e.target.value);
                        setInviteError(null);
                      }}
                      required
                      className="settings-input"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                    />
                  </FormField>
                  <FormField label="Role">
                    <select
                      value={role}
                      onChange={(e) => setRole(e.target.value as TeamRole)}
                      className="settings-input"
                    >
                      <option value="HUMAN_MEMBER">Member</option>
                      <option value="REVIEWER">Reviewer</option>
                      <option value="ADMIN">Admin</option>
                    </select>
                  </FormField>
                  {inviteError && (
                    <AlertBanner tone="danger" title="Not invited">
                      {inviteError}
                    </AlertBanner>
                  )}
                  <div className="settings-team-name-actions">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={inviting || login.trim() === ""}
                      loading={inviting}
                    >
                      Invite
                    </Button>
                  </div>
                </form>
              </>
            )}
          </>
        )}
      </section>

      <ConfirmDialog
        open={removeTarget !== null}
        title={
          removeTarget
            ? leaving
              ? `Leave ${team.name}?`
              : `Remove ${displayName(removeTarget.user)} from the team?`
            : "Remove member?"
        }
        message={
          removeTarget ? (
            <RemoveMessage team={team} member={removeTarget} self={leaving} error={removeError} errorRef={removeErrorRef} />
          ) : (
            ""
          )
        }
        confirmLabel={leaving ? "Leave team" : "Remove from team"}
        cancelLabel={leaving ? "Stay in team" : "Keep member"}
        tone="danger"
        busy={removing || leaveInFlight}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => {
          if (removing) return;
          setRemoveTarget(null);
          setRemoveError(null);
        }}
      />
    </Card>
  );
}

function RemoveMessage({
  team,
  member,
  self,
  error,
  errorRef,
}: {
  team: Team;
  member: TeamMemberEntry;
  /** The person leaving is the one who reads the dialog. */
  self: boolean;
  error: string | null;
  errorRef: React.RefObject<HTMLDivElement | null>;
}) {
  const tokens = member.agentTokenCount ?? 0;
  return (
    <>
      {self ? (
        <>
          <p className="settings-remove-note">
            You lose all access to {team.name} and its projects, and your claims on tasks of those
            projects are released; a claim on a task that is being changed at that moment can stay for a while.
            Project links and invitations you sent stop working.
          </p>
          <p className="settings-remove-note">
            The agent tokens you created for this team are revoked and stop working at once.
          </p>
        </>
      ) : (
        <>
          <p className="settings-remove-note">
            {displayName(member.user)} ({member.user.login}) loses all access to {team.name} and its
            projects, and their claims on tasks of those projects are released. Project links and
            invitations they sent stop working.
          </p>
          <p className="settings-remove-note">
            {tokens === 0
              ? "They have no agent tokens for this team."
              : `${tokens} agent ${tokens === 1 ? "token" : "tokens"} they created for this team will be revoked and stop working at once.`}
          </p>
        </>
      )}
      <p className="settings-remove-note">
        If single sign-on with automatic joining is switched on for this team, {self ? "you are" : "they are"} added again
        the next time {self ? "you sign" : "they sign"} in through it.
      </p>
      {error && (
        <div ref={errorRef} tabIndex={-1} className="settings-remove-error">
          <AlertBanner tone="danger" title={self ? "Not left" : "Not removed"}>
            {error}
          </AlertBanner>
        </div>
      )}
    </>
  );
}
