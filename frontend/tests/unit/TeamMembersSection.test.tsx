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
import { render, screen, waitFor, cleanup, within, act } from "@testing-library/react";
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
  // Local noon: the same calendar day in every time zone, in a year that is not the current one.
  expiresAt: new Date(2099, 0, 15, 12, 0).toISOString(),
  createdAt: "2026-12-01T00:00:00Z",
  user: person("u-cy", "cy"),
  invitedBy: person("u-admin", "root"),
};

function team(role: string): Team {
  return { id: "team-1", name: "Pandora", slug: "pandora", role, createdAt: "2026-01-01T00:00:00Z" };
}

const PENDING = { taskId: "t-1", title: "Ship it", reason: "merge_in_progress" as const, retryAfterSeconds: 120 };

function apiError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

async function renderSection(role = "ADMIN", onMemberRemoved?: () => void, self = "u-admin", onLeft?: () => void) {
  render(<TeamMembersSection team={team(role)} currentUserId={self} onMemberRemoved={onMemberRemoved} onLeft={onLeft} />);
  await screen.findByRole("list", { name: "Team members" });
}

/** The container a result is shown in; it takes the focus so a result far off screen is reached. */
const messages = (text: RegExp | string) => screen.getByText(text).closest<HTMLElement>(".settings-member-messages")!;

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
    expect(invites).toHaveTextContent("open until Jan 15, 2099");
    expect(within(invites).getByRole("button", { name: "Withdraw the invitation to cy" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Login name" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Role" })).toBeInTheDocument();
  });

  it.each([
    { name: "no name", given: null, shown: "bob" },
    { name: "an empty name", given: "", shown: "bob" },
    { name: "a name of blanks", given: "   ", shown: "bob" },
    { name: "a name", given: "Bob Builder", shown: "Bob Builder" },
  ])("names a person with $name by '$shown'", async ({ given, shown }) => {
    mockMembers.mockResolvedValue([MEMBERS[0]!, member("u-bob", "bob", "REVIEWER", { user: person("u-bob", "bob", given) })]);

    await renderSection("ADMIN");

    expect(screen.getByRole("button", { name: `Remove ${shown} from the team` })).toBeInTheDocument();
  });

  it("does not show the members of the previous team while another team's list is loading", async () => {
    const { rerender } = render(<TeamMembersSection team={team("ADMIN")} currentUserId="u-admin" />);
    await screen.findByRole("list", { name: "Team members" });
    mockMembers.mockImplementation(() => new Promise(() => {}));

    rerender(<TeamMembersSection team={{ ...team("ADMIN"), id: "team-2" }} currentUserId="u-admin" />);

    expect(screen.queryByRole("list", { name: "Team members" })).not.toBeInTheDocument();
    expect(screen.queryByText("Ada Lovelace")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading members");
  });

  it("drops the answer for a team that is no longer shown", async () => {
    let late!: (m: TeamMemberEntry[]) => void;
    mockMembers.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const { rerender } = render(<TeamMembersSection team={team("ADMIN")} currentUserId="u-admin" />);
    mockMembers.mockResolvedValue([member("u-zed", "zed", "ADMIN")]);

    rerender(<TeamMembersSection team={{ ...team("ADMIN"), id: "team-2" }} currentUserId="u-admin" />);
    await waitFor(() => expect(screen.getByRole("list", { name: "Team members" })).toHaveTextContent("zed"));
    late(MEMBERS);
    await Promise.resolve();

    expect(screen.queryByText("Ada Lovelace")).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Team members" })).toHaveTextContent("zed");
  });

  it.each(["HUMAN_MEMBER", "REVIEWER"])("shows a %s the members only: no invitations asked for, no form, no Remove", async (role) => {
    await renderSection(role);

    expect(screen.getByRole("list", { name: "Team members" })).toHaveTextContent("Ada Lovelace");
    expect(mockInvites).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Open invitations" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Login name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Remove / })).not.toBeInTheDocument();
    expect(screen.getByText(/Only team admins can invite or remove other people\. Members can leave on their own\./)).toBeInTheDocument();
  });

  it("tells an admin how to invite and nothing about who may remove", async () => {
    await renderSection("ADMIN");

    expect(screen.getByText(/Invite a person by their exact login name/)).toBeInTheDocument();
    expect(screen.queryByText(/Only team admins can invite or remove/)).not.toBeInTheDocument();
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

  it("invites a second person after the first invitation went out", async () => {
    const user = userEvent.setup();
    mockInvite.mockResolvedValue({ kind: "invite" });
    await renderSection();

    await user.type(screen.getByRole("textbox", { name: "Login name" }), "dora");
    await user.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByText(/Invitation sent to dora/)).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: "Login name" }), "eli");
    await user.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() => expect(mockInvite).toHaveBeenCalledTimes(2));
    expect(mockInvite).toHaveBeenLastCalledWith("team-1", { login: "eli", role: "HUMAN_MEMBER" });
  });

  it("sends one invitation for a double submit in one tick", async () => {
    const user = userEvent.setup();
    let finish!: (v: { kind: "invite" }) => void;
    mockInvite.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await renderSection();
    await user.type(screen.getByRole("textbox", { name: "Login name" }), "dora");
    const send = screen.getByRole("button", { name: "Invite" });

    act(() => {
      send.click();
      send.click();
    });

    expect(mockInvite).toHaveBeenCalledTimes(1);
    finish({ kind: "invite" });
    expect(await screen.findByText(/Invitation sent to dora/)).toBeInTheDocument();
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
    expect(messages("The invitation to cy is no longer open.")).toHaveFocus();
  });

  it("shows the server's words when withdrawing fails for another reason and keeps the invitation", async () => {
    const user = userEvent.setup();
    mockWithdraw.mockRejectedValue(apiError(500, "Database is away"));
    await renderSection();

    await user.click(screen.getByRole("button", { name: "Withdraw the invitation to cy" }));

    expect(await screen.findByText("Database is away")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Withdraw the invitation to cy" })).toBeEnabled();
    expect(messages("Database is away")).toHaveFocus();
  });

  it("withdraws again after a failed withdrawal", async () => {
    const user = userEvent.setup();
    mockWithdraw.mockRejectedValueOnce(apiError(500, "Database is away")).mockResolvedValueOnce();
    await renderSection();

    await user.click(screen.getByRole("button", { name: "Withdraw the invitation to cy" }));
    expect(await screen.findByText("Database is away")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Withdraw the invitation to cy" }));

    await waitFor(() => expect(mockWithdraw).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("Database is away")).not.toBeInTheDocument());
  });

  it("sends one withdrawal while it runs and blocks the button", async () => {
    let finish!: () => void;
    mockWithdraw.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    await renderSection();
    const button = screen.getByRole("button", { name: "Withdraw the invitation to cy" });

    // Two events in one tick (a double click faster than a render) see the same closure.
    act(() => {
      button.click();
      button.click();
    });

    expect(mockWithdraw).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    finish();
    await waitFor(() => expect(button).toBeEnabled());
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
    expect(dialog).toHaveTextContent("Ada Lovelace (ada) loses all access to Pandora and its projects");
    expect(dialog).toHaveTextContent("their claims on tasks of those projects are released");
    expect(dialog).toHaveTextContent("Project links and invitations they sent stop working");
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

  it("removes on confirm, reports the revoked tokens, reloads the members, tells the page and takes the focus to the result", async () => {
    mockRemove.mockResolvedValue({ projectMembershipsRemoved: 1, claimsReleased: 1, agentTokensRevoked: 2, agentClaimsReleased: 0, claimsPending: [] });
    const onMemberRemoved = vi.fn();
    const user = userEvent.setup();
    await renderSection("ADMIN", onMemberRemoved);
    await user.click(screen.getByRole("button", { name: "Remove Ada Lovelace from the team" }));
    const dialog = await screen.findByRole("dialog");
    mockMembers.mockResolvedValue(MEMBERS.filter((m) => m.userId !== "u-ada"));

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith("team-1", "u-ada"));
    expect(await screen.findByText(/Ada Lovelace was removed from the team. 2 agent tokens were revoked./)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Ada Lovelace from the team" })).not.toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onMemberRemoved).toHaveBeenCalledTimes(1);
    expect(messages(/was removed from the team/)).toHaveFocus();
    expect(screen.queryByText(/not released yet/)).not.toBeInTheDocument();
  });

  it.each([
    { name: "releases them", second: () => Promise.resolve({ alreadyRemoved: true as const, projectMembershipsRemoved: 0, claimsReleased: 2, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] }), after: /The remaining task claims of Ada Lovelace were released./, kept: false },
    { name: "finds nothing left (404)", second: () => Promise.reject(apiError(404, "Resource not found")), after: /No task claims of Ada Lovelace are left./, kept: false },
    { name: "finds one still held", second: () => Promise.resolve({ alreadyRemoved: true as const, projectMembershipsRemoved: 0, claimsReleased: 1, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [PENDING] }), after: /The tasks are still being changed/, kept: true },
  ])("a removal that left claims pending says how many and offers to release them; the second call $name", async ({ second, after, kept }) => {
    mockRemove
      .mockResolvedValueOnce({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [PENDING, { ...PENDING, taskId: "t-2" }] })
      .mockImplementationOnce(second);
    const { user, dialog } = await openDialog("Ada Lovelace");
    mockMembers.mockResolvedValue(MEMBERS.filter((m) => m.userId !== "u-ada"));

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    // Removed, and told so; the claims that are still there are a warning of their own.
    expect(await screen.findByText(/Ada Lovelace was removed from the team/)).toBeInTheDocument();
    const warning = (await screen.findByText("2 task claims of Ada Lovelace not released yet")).closest(".alert-banner") as HTMLElement;
    expect(warning).toHaveTextContent("Ada Lovelace has no access to the team any more.");
    expect(warning).toHaveTextContent(/pull request merge or another running change/);
    await user.click(within(warning).getByRole("button", { name: "Release the claims now" }));

    await waitFor(() => expect(mockRemove).toHaveBeenCalledTimes(2));
    expect(mockRemove).toHaveBeenLastCalledWith("team-1", "u-ada");
    expect(await screen.findByText(after)).toBeInTheDocument();
    if (kept) expect(screen.getByText("1 task claim of Ada Lovelace not released yet")).toBeInTheDocument();
    else expect(screen.queryByText(/not released yet/)).not.toBeInTheDocument();
  });

  it("keeps the pending claims of one removed person, with their button, when the next member is removed without any", async () => {
    mockRemove
      .mockResolvedValueOnce({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [PENDING, { ...PENDING, taskId: "t-2" }] })
      .mockResolvedValueOnce({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] })
      .mockResolvedValueOnce({ alreadyRemoved: true as const, projectMembershipsRemoved: 0, claimsReleased: 2, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] });
    const { user, dialog } = await openDialog("Ada Lovelace");
    mockMembers.mockResolvedValue(MEMBERS.filter((m) => m.userId !== "u-ada"));
    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));
    await screen.findByText("2 task claims of Ada Lovelace not released yet");

    await user.click(screen.getByRole("button", { name: "Remove bob from the team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from team" }));
    expect(await screen.findByText(/bob was removed from the team/)).toBeInTheDocument();

    const warning = screen.getByText("2 task claims of Ada Lovelace not released yet").closest(".alert-banner") as HTMLElement;
    await user.click(within(warning).getByRole("button", { name: "Release the claims now" }));
    await waitFor(() => expect(mockRemove).toHaveBeenCalledTimes(3));
    expect(mockRemove).toHaveBeenLastCalledWith("team-1", "u-ada");
    await waitFor(() => expect(screen.queryByText(/not released yet/)).not.toBeInTheDocument());
  });

  it("sends one removal while it runs, blocks both dialog buttons and keeps the dialog open", async () => {
    let finish!: (v: { projectMembershipsRemoved: number; claimsReleased: number; agentTokensRevoked: number; agentClaimsReleased: number; claimsPending: never[] }) => void;
    mockRemove.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { user, dialog } = await openDialog("Ada Lovelace");
    const confirm = within(dialog).getByRole("button", { name: /Please wait|Remove from team/ });

    act(() => {
      confirm.click();
      confirm.click();
    });
    await user.click(within(dialog).getByRole("button", { name: "Keep member" }));

    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("button", { name: "Keep member" })).toBeDisabled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    finish({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("sends nothing when the dialog is cancelled", async () => {
    const { user, dialog } = await openDialog("Ada Lovelace");
    await user.click(within(dialog).getByRole("button", { name: "Keep member" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it.each([
    { name: "the last admin", error: apiError(409, "This person is the last admin of the team. Make someone else an admin first."), shown: /last admin of the team/ },
    { name: "the members being changed by someone else", error: apiError(409, "The team's members are being changed by someone else right now. Nothing was changed. Try again."), shown: /being changed by someone else/ },
  ])("shows the server's words for a 409 ($name) inside the dialog, which stays open, and keeps the member", async ({ error, shown }) => {
    mockRemove.mockRejectedValue(error);
    const { user, dialog } = await openDialog("Ada Lovelace");

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    expect(await within(dialog).findByText(shown)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBe(dialog);
    // The button that was pressed went disabled and lost the focus: the refusal takes it, inside the dialog.
    await waitFor(() => expect(within(dialog).getByText(shown).closest(".settings-remove-error")).toHaveFocus());
    expect(screen.getByRole("list", { name: "Team members" })).toHaveTextContent("Ada Lovelace");
    // Closing it drops the refusal: the next dialog starts clean.
    await user.click(within(dialog).getByRole("button", { name: "Keep member" }));
    await user.click(screen.getByRole("button", { name: "Remove Ada Lovelace from the team" }));
    expect(within(await screen.findByRole("dialog")).queryByText(shown)).not.toBeInTheDocument();
  });

  it("removes on a second try after a refusal: a second request, no old refusal while it runs", async () => {
    let finish!: (v: { projectMembershipsRemoved: number; claimsReleased: number; agentTokensRevoked: number; agentClaimsReleased: number; claimsPending: never[] }) => void;
    mockRemove
      .mockRejectedValueOnce(apiError(409, "The team's members are being changed by someone else right now. Nothing was changed. Try again."))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { user, dialog } = await openDialog("Ada Lovelace");

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));
    expect(await within(dialog).findByText(/being changed by someone else/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    expect(mockRemove).toHaveBeenCalledTimes(2);
    expect(within(dialog).queryByText(/being changed by someone else/)).not.toBeInTheDocument();
    finish({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] });
    expect(await screen.findByText(/Ada Lovelace was removed from the team/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says the person is no longer a member on a 404 and reloads", async () => {
    mockRemove.mockRejectedValue(apiError(404, "Resource not found"));
    const { user, dialog } = await openDialog("Ada Lovelace");
    mockMembers.mockResolvedValue(MEMBERS.filter((m) => m.userId !== "u-ada"));

    await user.click(within(dialog).getByRole("button", { name: "Remove from team" }));

    expect(await screen.findByText("Ada Lovelace is no longer a member of this team.")).toBeInTheDocument();
    expect(messages("Ada Lovelace is no longer a member of this team.")).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Ada Lovelace from the team" })).not.toBeInTheDocument());
  });
});

describe("leaving the team", () => {
  const GONE = { projectMembershipsRemoved: 1, claimsReleased: 1, agentTokensRevoked: 1, agentClaimsReleased: 0, claimsPending: [] };

  async function openLeaveDialog(role: string, self: string, onLeft?: () => void) {
    const user = userEvent.setup();
    await renderSection(role, undefined, self, onLeft);
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    const dialog = await screen.findByRole("dialog");
    return { user, dialog };
  }

  it.each([
    { role: "ADMIN", self: "u-admin", row: 0 },
    { role: "HUMAN_MEMBER", self: "u-ada", row: 1 },
    { role: "REVIEWER", self: "u-bob", row: 2 },
  ])("offers Leave team in the own row only, for a $role", async ({ role, self, row }) => {
    await renderSection(role, undefined, self);

    const rows = within(screen.getByRole("list", { name: "Team members" })).getAllByRole("listitem");
    rows.forEach((r, i) => {
      expect(within(r).queryByRole("button", { name: "Leave team" }) !== null).toBe(i === row);
    });
    expect(screen.getAllByRole("button", { name: "Leave team" })).toHaveLength(1);
  });

  it("words the dialog for the person who leaves, with the SSO notice, and sends nothing before the confirm", async () => {
    const { dialog } = await openLeaveDialog("HUMAN_MEMBER", "u-ada");

    expect(dialog).toHaveTextContent("Leave Pandora?");
    expect(dialog).toHaveTextContent("You lose all access to Pandora and its projects");
    expect(dialog).toHaveTextContent("your claims on tasks of those projects are released; a claim on a task that is being changed at that moment can stay for a while");
    expect(dialog).toHaveTextContent("The agent tokens you created for this team are revoked");
    expect(dialog).toHaveTextContent("single sign-on with automatic joining");
    expect(dialog).toHaveTextContent("you are added again");
    expect(within(dialog).getByRole("button", { name: "Stay in team" })).toBeInTheDocument();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it.each([
    { role: "ADMIN", self: "u-admin" },
    { role: "HUMAN_MEMBER", self: "u-ada" },
  ])("removes the signed-in $role by their own id, tells the page and shows no removal notice", async ({ role, self }) => {
    mockRemove.mockResolvedValue(GONE);
    const onLeft = vi.fn();
    const onMemberRemoved = vi.fn();
    const user = userEvent.setup();
    await renderSection(role, onMemberRemoved, self, onLeft);
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    const dialog = await screen.findByRole("dialog");

    await user.click(within(dialog).getByRole("button", { name: "Leave team" }));

    await waitFor(() => expect(onLeft).toHaveBeenCalledTimes(1));
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith("team-1", self);
    expect(onMemberRemoved).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(/was removed from the team/)).not.toBeInTheDocument();
  });

  it.each([
    { name: "one claim pending", count: 1, notice: "1 task claim not released yet" },
    { name: "two claims pending", count: 2, notice: "2 task claims not released yet" },
    { name: "no claim pending", count: 0, notice: null },
  ])("with $name: the notice shows first and onLeft follows the click, or onLeft comes at once", async ({ count, notice }) => {
    const claimsPending = Array.from({ length: count }, (_, i) => ({
      taskId: `t-${i}`,
      title: `Task ${i}`,
      reason: "merge_in_progress" as const,
      retryAfterSeconds: 30,
    }));
    mockRemove.mockResolvedValue({ ...GONE, claimsPending });
    const onLeft = vi.fn();
    const { user, dialog } = await openLeaveDialog("HUMAN_MEMBER", "u-ada", onLeft);

    await user.click(within(dialog).getByRole("button", { name: "Leave team" }));

    if (notice === null) {
      await waitFor(() => expect(onLeft).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(/not released yet/)).not.toBeInTheDocument();
      return;
    }
    expect(await screen.findByText(notice)).toBeInTheDocument();
    expect(screen.getByText(/periodic cleanup releases.*it can be switched off, so there is no fixed time/)).toBeInTheDocument();
    expect(messages(notice)).toHaveFocus();
    expect(screen.queryByRole("button", { name: /release/i })).not.toBeInTheDocument();
    expect(onLeft).not.toHaveBeenCalled();
    expect(mockMembers).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(onLeft).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "the last admin", message: "You are the last admin of this team. Make someone else an admin first." },
    { name: "a change by someone else", message: "The members are being changed. Try again." },
  ])("keeps the dialog open with the server's words for a 409 about $name", async ({ message }) => {
    mockRemove.mockRejectedValue(apiError(409, message));
    const onLeft = vi.fn();
    const { user, dialog } = await openLeaveDialog("ADMIN", "u-admin", onLeft);

    await user.click(within(dialog).getByRole("button", { name: "Leave team" }));

    expect(await within(dialog).findByText(message)).toBeInTheDocument();
    expect(within(dialog).getByText("Not left")).toBeInTheDocument();
    expect(onLeft).not.toHaveBeenCalled();
  });

  it("says the person is no longer a member on a 404 and does not leave the page", async () => {
    mockRemove.mockRejectedValue(apiError(404, "Resource not found"));
    const onLeft = vi.fn();
    const { user, dialog } = await openLeaveDialog("HUMAN_MEMBER", "u-ada", onLeft);

    await user.click(within(dialog).getByRole("button", { name: "Leave team" }));

    expect(await screen.findByText("You are no longer a member of this team.")).toBeInTheDocument();
    expect(onLeft).not.toHaveBeenCalled();
  });
});
