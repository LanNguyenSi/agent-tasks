"use client";

// Members of the current team on /settings/team. Every member sees who is in
// the team. Team admins also see the open invitations (and can withdraw them),
// invite a person by exact login name and remove members. Removing a member
// ends all of their access to the team, so the dialog says what goes with it.

import { useCallback, useEffect, useState } from "react";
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

const ROLE_LABEL: Record<TeamRole, string> = {
  ADMIN: "Admin",
  HUMAN_MEMBER: "Member",
  REVIEWER: "Reviewer",
};

interface TeamMembersSectionProps {
  team: Team;
  /** The signed-in person: their own row has no Remove button. */
  currentUserId: string | null;
}

interface Loaded {
  teamId: string;
  members: TeamMemberEntry[];
  invites: OpenTeamInvite[];
}

function displayName(person: { login: string; name: string | null }) {
  return person.name ?? person.login;
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number }).status;
}

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export default function TeamMembersSection({ team, currentUserId }: TeamMembersSectionProps) {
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

  const view = loaded && loaded.teamId === team.id ? loaded : null;
  const loadError =
    loadFailure && loadFailure.teamId === team.id && loadFailure.key === reloadKey ? loadFailure.message : null;

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = login.trim();
    if (inviting || !trimmed) return;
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
      setInviting(false);
    }
  }

  async function handleWithdraw(invite: OpenTeamInvite) {
    if (withdrawingId) return;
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
      setWithdrawingId(null);
    }
  }

  async function handleConfirmRemove() {
    if (!removeTarget || removing) return;
    const target = removeTarget;
    setRemoving(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await removeTeamMember(team.id, target.userId);
      setNotice(
        `${displayName(target.user)} was removed from the team. ` +
          `${result.agentTokensRevoked} agent ${result.agentTokensRevoked === 1 ? "token was" : "tokens were"} revoked.`,
      );
      setRemoveTarget(null);
      reload();
    } catch (err) {
      const status = statusOf(err);
      if (status === 404) {
        setActionError(`${displayName(target.user)} is no longer a member of this team.`);
        setRemoveTarget(null);
        reload();
      } else {
        // 409: the last admin, or a pull request merge in progress. The server's
        // message says which; the dialog closes and the message stays on the card.
        setActionError(messageOf(err, "The member could not be removed."));
        setRemoveTarget(null);
      }
    } finally {
      setRemoving(false);
    }
  }

  return (
    <Card>
      <section id="members">
        <h2 className="settings-section-heading">Members</h2>
        <p className="settings-section-desc">
          The people in this team.
          {isAdmin
            ? " Invite a person by their exact login name; they join when they accept the invitation."
            : " Only team admins can invite or remove people."}
        </p>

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
                      {isAdmin && !isSelf && (
                        <Button
                          variant="outline-danger"
                          size="sm"
                          aria-label={`Remove ${displayName(member.user)} from the team`}
                          onClick={() => {
                            setActionError(null);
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
                            {new Date(invite.expiresAt).toLocaleDateString()}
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
        title={removeTarget ? `Remove ${displayName(removeTarget.user)} from the team?` : "Remove member?"}
        message={removeTarget ? <RemoveMessage team={team} member={removeTarget} /> : ""}
        confirmLabel="Remove from team"
        cancelLabel="Keep member"
        tone="danger"
        busy={removing}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => {
          if (removing) return;
          setRemoveTarget(null);
        }}
      />
    </Card>
  );
}

function RemoveMessage({ team, member }: { team: Team; member: TeamMemberEntry }) {
  const tokens = member.agentTokenCount ?? 0;
  return (
    <>
      <p className="settings-remove-note">
        {displayName(member.user)} ({member.user.login}) loses all access to {team.name} and its
        projects, and their claims on tasks of those projects are released.
      </p>
      <p className="settings-remove-note">
        {tokens === 0
          ? "They have no agent tokens for this team."
          : `${tokens} agent ${tokens === 1 ? "token" : "tokens"} they created for this team will be revoked and stop working at once.`}
      </p>
      <p className="settings-remove-note">
        If single sign-on with automatic joining is switched on for this team, they are added again
        the next time they sign in through it.
      </p>
    </>
  );
}
