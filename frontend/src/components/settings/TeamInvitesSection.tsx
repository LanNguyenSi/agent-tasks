"use client";

// Open team invitations on /settings. Joining a team takes the invited user's
// own accept: an admin's "add member" only creates the invitation. Renders
// nothing while there are no invitations.

import { useState } from "react";
import { acceptTeamInvite, declineTeamInvite, type TeamInvite } from "../../lib/api";
import AlertBanner from "../ui/AlertBanner";
import { Button } from "../ui/Button";
import Card from "../ui/Card";
import { formatShortDate } from "../../lib/time";

const ROLE_LABEL: Record<TeamInvite["role"], string> = {
  ADMIN: "Admin",
  HUMAN_MEMBER: "Member",
  REVIEWER: "Reviewer",
};

interface TeamInvitesSectionProps {
  invites: TeamInvite[];
  /** The invitation is gone (accepted or declined, or no longer there). */
  onResolved: (invite: TeamInvite, outcome: "accepted" | "declined" | "gone") => void;
}

export default function TeamInvitesSection({ invites, onResolved }: TeamInvitesSectionProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (invites.length === 0 && !error) return null;

  async function answer(invite: TeamInvite, action: "accept" | "decline") {
    if (busyId) return;
    setBusyId(invite.id);
    setError(null);
    try {
      if (action === "accept") await acceptTeamInvite(invite.id);
      else await declineTeamInvite(invite.id);
      onResolved(invite, action === "accept" ? "accepted" : "declined");
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) {
        // Expired, withdrawn or already answered elsewhere: it is no longer open.
        onResolved(invite, "gone");
        setError(`The invitation to ${invite.team.name} is no longer open.`);
      } else {
        setError(err instanceof Error ? err.message : "The invitation could not be answered.");
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Card>
      <section id="invitations">
        <h2 className="settings-section-heading">Team invitations</h2>
        <p className="settings-section-desc">
          You only join a team when you accept its invitation. Once you are a member, a
          team that has its own single sign-on can sign you in through it.
        </p>
        <ul className="settings-invite-list">
          {invites.map((invite) => (
            <li key={invite.id} className="settings-invite-row">
              <div className="settings-invite-text">
                <p className="settings-invite-team">
                  {invite.team.name}{" "}
                  <span className="settings-invite-slug">({invite.team.slug})</span>
                </p>
                <p className="settings-invite-meta">
                  Role: {ROLE_LABEL[invite.role]}. Invited by {invite.invitedBy.name ?? invite.invitedBy.login}
                  {invite.invitedBy.name ? ` (${invite.invitedBy.login})` : ""}. Open until{" "}
                  {formatShortDate(invite.expiresAt)}.
                </p>
              </div>
              <div className="settings-invite-actions">
                <Button
                  size="sm"
                  loading={busyId === invite.id}
                  disabled={busyId !== null}
                  aria-label={`Accept the invitation to ${invite.team.name}`}
                  onClick={() => void answer(invite, "accept")}
                >
                  Accept
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busyId !== null}
                  aria-label={`Decline the invitation to ${invite.team.name}`}
                  onClick={() => void answer(invite, "decline")}
                >
                  Decline
                </Button>
              </div>
            </li>
          ))}
        </ul>
        {error && (
          <AlertBanner tone="danger" title="Invitation not answered">
            {error}
          </AlertBanner>
        )}
      </section>
    </Card>
  );
}
