/** @vitest-environment jsdom */
/**
 * Members and open invitations on /settings/team. A new file because no
 * existing suite renders this component; the settings page tests mock the api
 * module and stop at the section's mount point.
 *
 * Covers what an admin or a plain member sees, the invite form (exact login,
 * server refusals in words), withdrawing an invitation, and the remove dialog
 * with its warnings and its 404 and 409 answers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OpenTeamInvite, Team, TeamMemberEntry } from "../../src/lib/api";

vi.mock("../../src/lib/api", () => ({
  getTeamMembers: vi.fn(),
  getTeamInvites: vi.fn(),
  inviteTeamMember: vi.fn(),
  withdrawTeamInvite: vi.fn(),
  removeTeamMember: vi.fn(),
}));

import TeamMembersSection from "../../src/components/settings/TeamMembersSection";
import {
  getTeamMembers,
  getTeamInvites,
  inviteTeamMember,
  withdrawTeamInvite,
  removeTeamMember,
} from "../../src/lib/api";

const mockMembers = vi.mocked(getTeamMembers);
const mockInvites = vi.mocked(getTeamInvites);
const mockInvite = vi.mocked(inviteTeamMember);
const mockWithdraw = vi.mocked(withdrawTeamInvite);
const mockRemove = vi.mocked(removeTeamMember);

const person = (id: string, login: string, name: string | null = null) => ({ id, login, name, avatarUrl: null });

function member(id: string, login: string, role: TeamMemberEntry["role"], over: Partial<TeamMemberEntry> = {}): TeamMemberEntry {
  return { id: `m-${id}`, userId: id, role, createdAt: "2026-01-01T00:00:00Z", user: person(id, login, login === "ada" ? "Ada Lovelace" : null), ...over };
}

const MEMBERS = [
  member("u-admin", "root", "ADMIN", { agentTokenCount: 0 }),
  member("u-ada", "ada", "HUMAN_MEMBER", { agentTokenCount: 2 }),
  member("u-bob", "bob", "REVIEWER", { agentTokenCount: 0 }),
];

const INVITE: OpenTeamInvite = {
  id: "inv-1",
  role: "REVIEWER",
  expiresAt: "2026-12-31T00:00:00Z",
  createdAt: "2026-12-01T00:00:00Z",
  user: person("u-cy", "cy"),
  invitedBy: person("u-admin", "root"),
};

function team(role: string): Team {
  return { id: "team-1", name: "Pandora", slug: "pandora", role, createdAt: "2026-01-01T00:00:00Z" };
}

function apiError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

async function renderSection(role = "ADMIN") {
  render(<TeamMembersSection team={team(role)} currentUserId="u-admin" />);
  await screen.findByRole("list", { name: "Team members" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockMembers.mockResolvedValue(MEMBERS);
  mockInvites.mockResolvedValue([INVITE]);
});
afterEach(() => cleanup());

describe("what each role sees", () => {
  it("shows an admin the members with their roles, the open invitations, the invite form and Remove for everyone but themselves", async () => {
    await renderSection("ADMIN");

    const list = screen.getByRole("list", { name: "Team members" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("root (you)");
    expect(rows[0]).toHaveTextContent("Admin");
    expect(rows[1]).toHaveTextContent("Ada Lovelace");
    expect(rows[1]).toHaveTextContent("ada");
    expect(rows[1]).toHaveTextContent("Member");
    expect(rows[2]).toHaveTextContent("Reviewer");
    expect(screen.queryByRole("button", { name: "Remove root from the team" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Ada Lovelace from the team" })).toBeInTheDocument();
    const invites = screen.getByRole("list", { name: "Open invitations" });
    expect(invites).toHaveTextContent("cy");
    expect(within(invites).getByRole("button", { name: "Withdraw the invitation to cy" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Login name" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Role" })).toBeInTheDocument();
  });

  it.each(["HUMAN_MEMBER", "REVIEWER"])("shows a %s the members only: no invitations asked for, no form, no Remove", async (role) => {
    await renderSection(role);

    expect(screen.getByRole("list", { name: "Team members" })).toHaveTextContent("Ada Lovelace");
    expect(mockInvites).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Open invitations" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Login name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Remove / })).not.toBeInTheDocument();
  });

  it("says so when there are no open invitations", async () => {
    mockInvites.mockResolvedValue([]);
    await renderSection("ADMIN");
    expect(screen.getByText("No open invitations.")).toBeInTheDocument();
  });

  it("offers a Retry when the members cannot be loaded", async () => {
    const user = userEvent.setup();
    mockMembers.mockRejectedValueOnce(new Error("boom"));
    render(<TeamMembersSection team={team("ADMIN")} currentUserId="u-admin" />);

    expect(await screen.findByText("boom")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("list", { name: "Team members" })).toBeInTheDocument();
    expect(screen.queryByText("boom")).not.toBeInTheDocument();
  });
});

describe("inviting by login", () => {
  it("sends the trimmed login with the chosen role, says an invitation was sent and reloads", async () => {
    const user = userEvent.setup();
    mockInvite.mockResolvedValue({ kind: "invite" });
    await renderSection();

    await user.type(screen.getByRole("textbox", { name: "Login name" }), "  dora  ");
    await user.selectOptions(screen.getByRole("combobox", { name: "Role" }), "REVIEWER");
    await user.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() => expect(mockInvite).toHaveBeenCalledWith("team-1", { login: "dora", role: "REVIEWER" }));
    expect(await screen.findByText(/Invitation sent to dora/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Login name" })).toHaveValue("");
    await waitFor(() => expect(mockInvites).toHaveBeenCalledTimes(2));
  });

  it("says a person who already is a member got the role at once", async () => {
    const user = userEvent.setup();
    mockInvite.mockResolvedValue({ kind: "member" });
    await renderSection();

    await user.type(screen.getByRole("textbox", { name: "Login name" }), "ada");
    await user.click(screen.getByRole("button", { name: "Invite" }));

    expect(await screen.findByText(/ada is already a member. Their role is now Member/)).toBeInTheDocument();
  });

  it("explains a 404 as an unknown login and keeps what was typed", async () => {
    const user = userEvent.setup();
    mockInvite.mockRejectedValue(apiError(404, "Resource not found"));
    await renderSection();

    await user.type(screen.getByRole("textbox", { name: "Login name" }), "ad");
    await user.click(screen.getByRole("button", { name: "Invite" }));

    expect(await screen.findByText(/No user has the login "ad". Enter the exact login name./)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Login name" })).toHaveValue("ad");
  });

  it("cannot be sent with an empty or blank login", async () => {
    const user = userEvent.setup();
    await renderSection();
    expect(screen.getByRole("button", { name: "Invite" })).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: "Login name" }), "   ");
    expect(screen.getByRole("button", { name: "Invite" })).toBeDisabled();
    expect(mockInvite).not.toHaveBeenCalled();
  });
});

describe("withdrawing an invitation", () => {
  it("withdraws it and reloads the list", async () => {
    const user = userEvent.setup();
    mockWithdraw.mockResolvedValue();
    await renderSection();
    mockInvites.mockResolvedValue([]);

    await user.click(screen.getByRole("button", { name: "Withdraw the invitation to cy" }));

    await waitFor(() => expect(mockWithdraw).toHaveBeenCalledWith("team-1", "inv-1"));
    expect(await screen.findByText("No open invitations.")).toBeInTheDocument();
  });

  it("says the invitation is gone on a 404 and reloads", async () => {
    const user = userEvent.setup();
    mockWithdraw.mockRejectedValue(apiError(404, "Resource not found"));
    await renderSection();
    mockInvites.mockResolvedValue([]);

    await user.click(screen.getByRole("button", { name: "Withdraw the invitation to cy" }));

    expect(await screen.findByText("The invitation to cy is no longer open.")).toBeInTheDocument();
    expect(await screen.findByText("No open invitations.")).toBeInTheDocument();
  });
});

describe("removing a member", () => {
  async function openDialog(name: string) {
    const user = userEvent.setup();
    await renderSection();
    await user.click(screen.getByRole("button", { name: `Remove ${name} from the team` }));
    const dialog = await screen.findByRole("dialog");
    return { user, dialog };
  }

  it("names the agent tokens that will be revoked and warns about automatic SSO joining before anything is sent", async () => {
    const { dialog } = await openDialog("Ada Lovelace");

    expect(dialog).toHaveTextContent("Remove Ada Lovelace from the team?");
    expect(dialog).toHaveTextContent("2 agent tokens they created for this team will be revoked");
    expect(dialog).toHaveTextContent("single sign-on with automatic joining");
    expect(dialog).toHaveTextContent("added again");
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it.each([
    { who: "bob", count: 0, text: "They have no agent tokens for this team." },
    { who: "Ada Lovelace", count: 1, text: "1 agent token they created for this team will be revoked" },
  ])("says '$text' for $count token(s)", async ({ who, count, text }) => {
    mockMembers.mockResolvedValue(MEMBERS.map((m) => (m.user.login === "ada" ? { ...m, agentTokenCount: count } : m)));
    const { dialog } = await openDialog(who);
    expect(dialog).toHaveTextContent(text);
  });

  it("removes on confirm, reports the revoked tokens and reloads the members", async () => {
    mockRemove.mockResolvedValue({ projectMembershipsRemoved: 1, claimsReleased: 1, agentTokensRevoked: 2, agentClaimsReleased: 0 });
    const { user, dialog } = await openDialog("Ada Lovelace");
    mockMembers.mockResolvedValue(MEMBERS.filter((m) => m.userId !== "u-ada"));

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith("team-1", "u-ada"));
    expect(await screen.findByText(/Ada Lovelace was removed from the team. 2 agent tokens were revoked./)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Ada Lovelace from the team" })).not.toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sends nothing when the dialog is cancelled", async () => {
    const { user, dialog } = await openDialog("Ada Lovelace");
    await user.click(within(dialog).getByRole("button", { name: "Keep member" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it.each([
    { name: "the last admin", error: apiError(409, "This person is the last admin of the team. Make someone else an admin first."), shown: /last admin of the team/ },
    { name: "a merge in progress", error: apiError(409, "A pull request merge is in progress for this task."), shown: /merge is in progress/ },
  ])("shows the server's words for a 409 ($name) and keeps the member", async ({ error, shown }) => {
    mockRemove.mockRejectedValue(error);
    const { user, dialog } = await openDialog("Ada Lovelace");

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Team members" })).toHaveTextContent("Ada Lovelace");
  });

  it("says the person is no longer a member on a 404 and reloads", async () => {
    mockRemove.mockRejectedValue(apiError(404, "Resource not found"));
    const { user, dialog } = await openDialog("Ada Lovelace");
    mockMembers.mockResolvedValue(MEMBERS.filter((m) => m.userId !== "u-ada"));

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    expect(await screen.findByText("Ada Lovelace is no longer a member of this team.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Ada Lovelace from the team" })).not.toBeInTheDocument());
  });
});
