/** @vitest-environment jsdom */
/**
 * /settings/team and the header switcher agree about the current team.
 *
 * The page and AppHeader are rendered together on one in-memory history
 * (tests/setup/fakeNavigation.ts), so a pick in the header pushes a real URL,
 * and `nav.back()` / `nav.forward()` stand in for the browser buttons. After
 * every step the header's team and the team named in the page's API Tokens
 * section must be the same team, whatever order the token responses arrive in.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import type { AgentToken, Team, User } from "../../src/lib/api";

vi.mock("next/navigation", async () => {
  const m = await import("../setup/fakeNavigation");
  return {
    usePathname: m.usePathname,
    useRouter: m.useRouter,
    useSearchParams: m.useSearchParams,
  };
});

vi.mock("../../src/lib/api", () => ({
  getCurrentUser: vi.fn(),
  getTeamMembers: vi.fn(async () => []),
  getTeamInvites: vi.fn(async () => []),
  getTeams: vi.fn(),
  getAgentTokens: vi.fn(),
  createAgentToken: vi.fn(),
  revokeAgentToken: vi.fn(),
  renameAgentToken: vi.fn(),
  getAvailableScopes: vi.fn(),
  logout: vi.fn(),
}));

import TeamSettingsPageRaw from "../../src/app/settings/team/page";
import { withTeamList } from "./helpers/withTeamList";
const TeamSettingsPage = withTeamList(TeamSettingsPageRaw);
import AppHeader from "../../src/components/AppHeader";
import { nav } from "../setup/fakeNavigation";
import { getCurrentUser, getTeams, getTeamMembers, getAgentTokens, getAvailableScopes } from "../../src/lib/api";

Element.prototype.scrollIntoView = vi.fn();
class IntersectionObserverStub {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => []);
}
(global as unknown as { IntersectionObserver: unknown }).IntersectionObserver =
  IntersectionObserverStub;

const mockGetAgentTokens = vi.mocked(getAgentTokens);

function team(id: string, name: string): Team {
  return { id, name, slug: id, role: "ADMIN", createdAt: "2026-01-01T00:00:00Z" };
}
const TEAMS = [team("team-a", "Alpha"), team("team-b", "Beta")];

function token(id: string, name: string): AgentToken {
  return {
    id,
    name,
    scopes: ["tasks:read"],
    expiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-08-01T00:00:00Z",
  };
}

/** A promise the test settles by hand, to control response order. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let pending promise callbacks and effects run. */
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function renderBoth() {
  return render(
    <>
      <AppHeader user={{ login: "lan", avatarUrl: null }} teams={TEAMS} />
      <TeamSettingsPage />
    </>,
  );
}

/** Pick a team in the header switcher, the way a user would. */
function pick(name: string) {
  fireEvent.click(screen.getByRole("button", { name: /Switch team/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

function headerTeam(): string {
  const label = screen.getByRole("button", { name: /Switch team/ }).getAttribute("aria-label");
  return /current team (.+)$/.exec(label ?? "")?.[1] ?? "";
}
function pageTeam(): string {
  // "API tokens for <strong>Team</strong>", in both the loaded section and
  // the loading/error placeholder.
  return document.querySelector("#api-tokens strong")?.textContent ?? "";
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  nav.reset("/settings/team?teamId=team-a");
  vi.mocked(getCurrentUser).mockResolvedValue({ id: "u-1", login: "lan" } as User);
  vi.mocked(getTeams).mockResolvedValue(TEAMS);
  vi.mocked(getAvailableScopes).mockResolvedValue([]);
  mockGetAgentTokens.mockImplementation(async (teamId: string) => [
    token(`tok-${teamId}`, teamId === "team-b" ? "beta-bot" : "alpha-bot"),
  ]);
});
afterEach(() => cleanup());

describe("/settings/team follows the header team", () => {
  it("a fast B then A switch ends on A, and B's late response is ignored", async () => {
    renderBoth();
    expect(await screen.findByText("alpha-bot")).toBeInTheDocument();

    const lateB = deferred<AgentToken[]>();
    mockGetAgentTokens.mockImplementation((teamId: string) =>
      teamId === "team-b"
        ? lateB.promise
        : Promise.resolve([token("tok-team-a", "alpha-bot")]),
    );
    pick("Beta");
    pick("Alpha");

    expect(await screen.findByText("alpha-bot")).toBeInTheDocument();
    expect(headerTeam()).toBe("Alpha");
    expect(pageTeam()).toBe("Alpha");

    // B's response arrives after A has loaded: it must not replace A.
    await act(async () => {
      lateB.resolve([token("tok-team-b", "beta-bot")]);
    });
    expect(screen.queryByText("beta-bot")).not.toBeInTheDocument();
    expect(screen.getByText("alpha-bot")).toBeInTheDocument();
    expect(headerTeam()).toBe("Alpha");
    expect(pageTeam()).toBe("Alpha");
  });

  it("a fast A, B, A switch while B is still loading leaves A on the page", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");
    const lateB = deferred<AgentToken[]>();
    mockGetAgentTokens.mockImplementation((teamId: string) =>
      teamId === "team-b" ? lateB.promise : Promise.resolve([token("tok-team-a", "alpha-bot")]),
    );

    pick("Beta");
    await waitFor(() => expect(mockGetAgentTokens).toHaveBeenCalledWith("team-b"));
    pick("Alpha");
    await screen.findByText("alpha-bot");
    await act(async () => {
      lateB.resolve([token("tok-team-b", "beta-bot")]);
    });

    expect(screen.queryByText("beta-bot")).not.toBeInTheDocument();
    expect(pageTeam()).toBe("Alpha");
    expect(headerTeam()).toBe("Alpha");
  });

  it("browser back and forward move the page and the header together", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");

    pick("Beta");
    expect(await screen.findByText("beta-bot")).toBeInTheDocument();
    expect(headerTeam()).toBe("Beta");
    expect(pageTeam()).toBe("Beta");

    act(() => nav.back());
    expect(await screen.findByText("alpha-bot")).toBeInTheDocument();
    expect(headerTeam()).toBe("Alpha");
    expect(pageTeam()).toBe("Alpha");
    expect(mockGetAgentTokens).toHaveBeenLastCalledWith("team-a");

    act(() => nav.forward());
    expect(await screen.findByText("beta-bot")).toBeInTheDocument();
    expect(headerTeam()).toBe("Beta");
    expect(pageTeam()).toBe("Beta");
    expect(mockGetAgentTokens).toHaveBeenLastCalledWith("team-b");
  });

  it("back to an earlier team while a later team is still loading drops the later response", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");
    const lateB = deferred<AgentToken[]>();
    mockGetAgentTokens.mockImplementation((teamId: string) =>
      teamId === "team-b" ? lateB.promise : Promise.resolve([token("tok-team-a", "alpha-bot")]),
    );

    pick("Beta");
    await waitFor(() => expect(mockGetAgentTokens).toHaveBeenCalledWith("team-b"));
    act(() => nav.back());
    await screen.findByText("alpha-bot");
    await act(async () => {
      lateB.resolve([token("tok-team-b", "beta-bot")]);
    });

    expect(screen.queryByText("beta-bot")).not.toBeInTheDocument();
    expect(pageTeam()).toBe("Alpha");
    expect(headerTeam()).toBe("Alpha");
  });

  it("a token fetch that rejects on a switch shows the error for that team, and page and header agree", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");
    mockGetAgentTokens.mockImplementation(async (teamId: string) => {
      if (teamId === "team-b") throw new Error("Tokens unavailable");
      return [token("tok-team-a", "alpha-bot")];
    });

    pick("Beta");

    expect(await screen.findByText("Tokens unavailable")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load API tokens");
    // The old team's tokens are gone and the page names the new team.
    expect(screen.queryByText("alpha-bot")).not.toBeInTheDocument();
    expect(headerTeam()).toBe("Beta");
    expect(pageTeam()).toBe("Beta");

    // Switching on from the failed team recovers.
    pick("Alpha");
    expect(await screen.findByText("alpha-bot")).toBeInTheDocument();
    expect(screen.queryByText("Tokens unavailable")).not.toBeInTheDocument();
    expect(headerTeam()).toBe("Alpha");
    expect(pageTeam()).toBe("Alpha");
  });

  it("never mounts the token section for the new team with the old team's tokens", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");
    // One mount so far: the section of the first team. getAvailableScopes is
    // called from the section's passive mount effect, which can run after the
    // DOM update findByText saw, so wait for it instead of reading the count.
    await waitFor(() => expect(vi.mocked(getAvailableScopes)).toHaveBeenCalledTimes(1));

    // Beta's token load on a hand-held promise: the window between the pick
    // and Beta's answer is exactly where a section mounted for Beta and
    // seeded with Alpha's tokens would show.
    const pendingB = deferred<AgentToken[]>();
    mockGetAgentTokens.mockImplementation((teamId: string) =>
      teamId === "team-b" ? pendingB.promise : Promise.resolve([token("tok-team-a", "alpha-bot")]),
    );

    pick("Beta");
    await waitFor(() => expect(mockGetAgentTokens).toHaveBeenCalledWith("team-b"));

    // Pending: the page is Beta's (its loading placeholder names Beta) and
    // shows none of Alpha's tokens.
    expect(screen.queryByText("alpha-bot")).not.toBeInTheDocument();
    expect(pageTeam()).toBe("Beta");

    await act(async () => {
      pendingB.resolve([token("tok-team-b", "beta-bot")]);
    });
    expect(await screen.findByText("beta-bot")).toBeInTheDocument();
    expect(screen.queryByText("alpha-bot")).not.toBeInTheDocument();

    // Exactly one more mount: Beta's own, once its tokens had arrived. A
    // Beta section seeded with Alpha's tokens (before Beta's load started)
    // would be a third. Wait for the second call, then let pending effects
    // and promises settle and require that no third call follows.
    await waitFor(() => expect(vi.mocked(getAvailableScopes)).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.mocked(getAvailableScopes)).toHaveBeenCalledTimes(2);
  });

  it("Retry reloads the current team's tokens after a failure", async () => {
    mockGetAgentTokens.mockRejectedValueOnce(new Error("Tokens unavailable"));
    renderBoth();
    expect(await screen.findByText("Tokens unavailable")).toBeInTheDocument();
    expect(pageTeam()).toBe("Alpha");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("alpha-bot")).toBeInTheDocument();
    expect(screen.queryByText("Tokens unavailable")).not.toBeInTheDocument();
    expect(mockGetAgentTokens).toHaveBeenCalledTimes(2);
  });

  it("a rejection that arrives after the user moved on is dropped", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");
    const failingB = deferred<AgentToken[]>();
    mockGetAgentTokens.mockImplementation((teamId: string) =>
      teamId === "team-b" ? failingB.promise : Promise.resolve([token("tok-team-a", "alpha-bot")]),
    );

    pick("Beta");
    await waitFor(() => expect(mockGetAgentTokens).toHaveBeenCalledWith("team-b"));
    pick("Alpha");
    await screen.findByText("alpha-bot");
    await act(async () => {
      failingB.reject(new Error("late failure"));
    });

    expect(screen.queryByText("late failure")).not.toBeInTheDocument();
    expect(pageTeam()).toBe("Alpha");
  });
});

describe("/settings/team opened with a section in the hash", () => {
  const scrolledTo300 = () =>
    Object.defineProperty(window, "scrollY", { configurable: true, value: 300 });
  const pressKey = () => fireEvent.keyDown(document.body, { key: "a" });
  const pressPointer = () => fireEvent.pointerDown(document.body);
  const scrolls = (y: number) => {
    Object.defineProperty(window, "scrollY", { configurable: true, value: y });
    fireEvent.scroll(window);
  };
  const scrollsAwayAndBack = () => {
    scrolls(300);
    scrolls(0);
  };
  const scrollsWithoutMoving = () => scrolls(0);
  const nothing = () => {};

  it.each([
    { does: "nothing, tokens last", hash: "#api-tokens", act1: nothing, early: nothing, last: "tokens", targets: ["api-tokens"] },
    { does: "nothing, members last", hash: "#api-tokens", act1: nothing, early: nothing, last: "members", targets: ["api-tokens"] },
    { does: "scrolls", hash: "#api-tokens", act1: scrolledTo300, early: nothing, last: "tokens", targets: [] },
    { does: "presses a key", hash: "#api-tokens", act1: pressKey, early: nothing, last: "tokens", targets: [] },
    { does: "presses the pointer", hash: "#api-tokens", act1: pressPointer, early: nothing, last: "tokens", targets: [] },
    { does: "presses a key before the team list is in", hash: "#api-tokens", act1: nothing, early: pressKey, last: "tokens", targets: [] },
    { does: "scrolls before the team list is in", hash: "#api-tokens", act1: nothing, early: scrolledTo300, last: "tokens", targets: [] },
    { does: "nothing, no hash", hash: "", act1: nothing, early: nothing, last: "tokens", targets: [] },
  ])(
    "'$hash', the person $does: scrolls to $targets, once",
    async ({ hash, act1, early, last, targets }) => {
      const scroll = vi.mocked(Element.prototype.scrollIntoView);
      const scrolled = () => scroll.mock.contexts.map((el) => (el as Element).id);
      const teams = deferred<Team[]>();
      const members = deferred<never[]>();
      const tokens = deferred<AgentToken[]>();
      vi.mocked(getTeams).mockReturnValueOnce(teams.promise);
      vi.mocked(getTeamMembers).mockReturnValueOnce(members.promise);
      mockGetAgentTokens.mockReturnValueOnce(tokens.promise);
      const arrive = {
        members: () => act(async () => members.resolve([])),
        tokens: () => act(async () => tokens.resolve([token("tok-team-a", "alpha-bot")])),
      };
      nav.reset(`/settings/team?teamId=team-a${hash}`);
      window.history.replaceState(null, "", `/settings/team${hash}`);
      renderBoth();
      await settle();
      early();
      await act(async () => teams.resolve(TEAMS));
      expect(await screen.findByText("Loading tokens…")).toBeInTheDocument();
      await arrive[last === "tokens" ? "members" : "tokens"]();
      expect(scrolled()).toEqual([]);

      act1();
      await arrive[last as "members" | "tokens"]();
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
      expect(scrolled()).toEqual(targets);

      // A later team switch loads again and does not scroll again.
      pick("Beta");
      expect(await screen.findByText("beta-bot")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
      expect(scrolled()).toEqual(targets);

      Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
      window.history.replaceState(null, "", "/");
    },
  );

  const leaves = () => cleanup();

  // The token list never answers before the limit. The team list takes longer
  // than the limit, which must not count: the sections are not there yet.
  it.each([
    { does: "nothing", hash: "#api-tokens", act1: nothing, targets: ["api-tokens"] },
    { does: "scrolls", hash: "#api-tokens", act1: scrolledTo300, targets: [] },
    { does: "presses a key", hash: "#api-tokens", act1: pressKey, targets: [] },
    { does: "presses the pointer", hash: "#api-tokens", act1: pressPointer, targets: [] },
    { does: "scrolls away and back", hash: "#api-tokens", act1: scrollsAwayAndBack, targets: [] },
    { does: "sees a scroll event that moves nothing", hash: "#api-tokens", act1: scrollsWithoutMoving, targets: ["api-tokens"] },
    { does: "leaves the page", hash: "#api-tokens", act1: leaves, targets: [] },
    { does: "nothing, no hash", hash: "", act1: nothing, targets: [] },
  ])(
    "'$hash', a list hangs and the person $does: scrolls to $targets at the limit, once",
    async ({ hash, act1, targets }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const scroll = vi.mocked(Element.prototype.scrollIntoView);
        const scrolled = () => scroll.mock.contexts.map((el) => (el as Element).id);
        const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
        const teams = deferred<Team[]>();
        const tokens = deferred<AgentToken[]>();
        vi.mocked(getTeams).mockReturnValueOnce(teams.promise);
        mockGetAgentTokens.mockReturnValueOnce(tokens.promise);
        nav.reset(`/settings/team?teamId=team-a${hash}`);
        window.history.replaceState(null, "", `/settings/team${hash}`);
        renderBoth();
        await pass(60_000);
        await act(async () => teams.resolve(TEAMS));
        await pass(0);
        expect(screen.getByText("Loading tokens…")).toBeInTheDocument();

        act1();
        await pass(4999);
        expect(scrolled()).toEqual([]);
        await pass(1);
        expect(scrolled()).toEqual(targets);

        // The list arrives late and does not scroll (again).
        await act(async () => tokens.resolve([token("tok-team-a", "alpha-bot")]));
        await pass(60_000);
        expect(scrolled()).toEqual(targets);
      } finally {
        vi.useRealTimers();
        Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
        window.history.replaceState(null, "", "/");
      }
    },
  );

  // The groups that must not anchor the scroll: those before the target's,
  // only while a list is loading at the jump. They stay excluded until no
  // list is loading and the browser has had a frame to lay out what came in,
  // or until the person scrolls. jsdom has no layout, so the row says where the
  // target lies in the viewport: AT_JUMP after the jump.
  const AT_JUMP = 127.5;
  const excluded = () =>
    [...document.querySelectorAll<HTMLElement>(".settings-section-group")].map(
      (group) => group.style.getPropertyValue("overflow-anchor") === "none",
    );

  it.each([
    { hash: "#sso", hang: ["tokens"], then: "arrive", atJump: [true, true, false], after: [false, false, false] },
    { hash: "#sso", hang: ["members", "tokens"], then: "arrive", atJump: [true, true, false], after: [false, false, false] },
    { hash: "#api-tokens", hang: ["tokens"], then: "arrive", atJump: [true, false, false], after: [false, false, false] },
    { hash: "#api-tokens", hang: ["tokens"], then: "leave", atJump: [true, false, false], after: [false, false, false] },
    { hash: "#sso", hang: [], then: "arrive", atJump: [false, false, false], after: [false, false, false] },
    // A scroll event with the target where the jump left it (the jump's own,
    // rounded, or the browser's correction, which moves scrollY) ends nothing.
    { hash: "#sso", hang: ["members", "tokens"], then: "the browser scrolls, then arrive", atJump: [true, true, false], after: [false, false, false] },
    // The person scrolls: the target moves, up or down, with a list still out.
    { hash: "#sso", hang: ["tokens"], then: "the person scrolls down", atJump: [true, true, false], after: [false, false, false] },
    { hash: "#api-tokens", hang: ["tokens"], then: "the person scrolls up", atJump: [true, false, false], after: [false, false, false] },
  ])(
    "'$hash' (lists hanging: $hang), then $then: excludes $atJump at the jump, $after afterwards",
    async ({ hash, hang, then, atJump, after }) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
      });
      try {
        const scroll = vi.mocked(Element.prototype.scrollIntoView);
        let seen: boolean[] = [];
        let top = 900;
        scroll.mockImplementationOnce(function (this: Element) {
          seen = excluded();
          top = AT_JUMP;
          this.getBoundingClientRect = () => ({ top }) as DOMRect;
        });
        // A scroll event with the window at `y` and the target at `at`.
        const scrollEvent = (y: number, at: number) =>
          act(async () => {
            Object.defineProperty(window, "scrollY", { configurable: true, value: y });
            top = at;
            fireEvent.scroll(window);
          });
        const members = deferred<never[]>();
        const tokens = deferred<AgentToken[]>();
        if (hang.includes("members")) vi.mocked(getTeamMembers).mockReturnValueOnce(members.promise);
        if (hang.includes("tokens")) mockGetAgentTokens.mockReturnValueOnce(tokens.promise);
        nav.reset(`/settings/team?teamId=team-a${hash}`);
        window.history.replaceState(null, "", `/settings/team${hash}`);
        renderBoth();
        const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
        // The first pass mounts the sections, which starts the limit.
        await pass(0);
        await pass(5000);
        expect(scroll).toHaveBeenCalledTimes(1);
        expect(seen).toEqual(atJump);
        expect(excluded()).toEqual(atJump);

        // Held on to, so that they can be read after the page is gone.
        const groups = [...document.querySelectorAll<HTMLElement>(".settings-section-group")];
        const held = () => groups.map((group) => group.style.getPropertyValue("overflow-anchor") === "none");
        const browserScrolls = async () => {
          if (then !== "the browser scrolls, then arrive") return;
          await scrollEvent(820, 128);
          expect(held()).toEqual(atJump);
        };
        if (then === "leave") cleanup();
        else if (then === "the person scrolls down") await scrollEvent(590, AT_JUMP - 150);
        else if (then === "the person scrolls up") await scrollEvent(290, AT_JUMP + 150);
        else {
          await browserScrolls();
          if (hang.includes("members")) {
            // The first of two lists is in, the other is still out.
            await act(async () => members.resolve([]));
            await pass(100);
            expect(held()).toEqual(atJump);
            await browserScrolls();
          }
          await act(async () => tokens.resolve([token("tok-team-a", "alpha-bot")]));
          // In: no frame yet, so nothing is lifted, nor after the first one.
          expect(held()).toEqual(atJump);
          const frame = () => act(async () => void vi.advanceTimersToNextFrame());
          await frame();
          expect(held()).toEqual(atJump);
          await frame();
        }
        expect(held()).toEqual(after);

        // Nothing of the hold is left: marks set again by hand stay, through
        // the lists still to come and a scroll that moves the target.
        const mark = () =>
          groups.forEach((group, i) => atJump[i] && group.style.setProperty("overflow-anchor", "none"));
        mark();
        await act(async () => tokens.resolve([token("tok-team-a", "alpha-bot")]));
        await pass(100);
        await scrollEvent(0, AT_JUMP + 300);
        expect(held()).toEqual(atJump);
      } finally {
        vi.useRealTimers();
        Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
        window.history.replaceState(null, "", "/");
      }
    },
  );
});

describe("/settings/team ignores superseded loads of the same team", () => {
  it("an earlier failed load of B does not show its error while B's newer load is pending", async () => {
    renderBoth();
    await screen.findByText("alpha-bot");
    const firstB = deferred<AgentToken[]>();
    const secondB = deferred<AgentToken[]>();
    let bCalls = 0;
    mockGetAgentTokens.mockImplementation((teamId: string) => {
      if (teamId !== "team-b") return Promise.resolve([token("tok-team-a", "alpha-bot")]);
      bCalls += 1;
      return bCalls === 1 ? firstB.promise : secondB.promise;
    });

    pick("Beta");
    await waitFor(() => expect(bCalls).toBe(1));
    pick("Alpha");
    await screen.findByText("alpha-bot");
    pick("Beta");
    await waitFor(() => expect(bCalls).toBe(2));
    await act(async () => {
      firstB.reject(new Error("first load failed"));
    });

    expect(screen.queryByText("first load failed")).not.toBeInTheDocument();
    expect(screen.getByText("Loading tokens…")).toBeInTheDocument();

    await act(async () => {
      secondB.resolve([token("tok-team-b", "beta-bot")]);
    });
    expect(await screen.findByText("beta-bot")).toBeInTheDocument();
    expect(pageTeam()).toBe("Beta");
    expect(headerTeam()).toBe("Beta");
  });
});
