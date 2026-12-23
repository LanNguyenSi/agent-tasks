"use client";

// Team settings: /settings/team. Team name (rename), members and invitations, API tokens (Connect an agent, create, rename,
// revoke) and the Enterprise SSO entry. Personal settings (account,
// appearance, GitHub, agent permissions) live at /settings.

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  getCurrentUser,
  getAgentTokens,
  type AgentToken,
  type Team,
} from "../../../lib/api";
import { projectsHref, settingsHref, ssoSettingsHref } from "../../../lib/routes";
import { useCurrentTeam } from "../../../lib/teamSwitch";
import { usePageTeams, useTeamList } from "../../../lib/teamList";
import AlertBanner from "../../../components/ui/AlertBanner";
import { Button } from "../../../components/ui/Button";
import Card from "../../../components/ui/Card";
import { PageHeader } from "../../../components/ui/PageHeader";
import { PageShell } from "../../../components/ui/PageShell";
import { SkeletonList } from "../../../components/ui/Skeleton";
import ApiTokensSection from "../../../components/settings/ApiTokensSection";
import TeamMembersSection from "../../../components/settings/TeamMembersSection";
import TeamNameSection from "../../../components/settings/TeamNameSection";
import {
  TokenRevealBanner,
  useTokenReveals,
} from "../../../components/settings/TokenReveal";

// Section ids for the sticky side-nav anchors.
const SECTIONS = [
  { id: "team-name", label: "Team name" },
  { id: "members", label: "Members" },
  { id: "api-tokens", label: "API Tokens" },
  { id: "sso", label: "Enterprise SSO" },
];

// How long an arriving hash waits for the lists before it scrolls anyway.
const HASH_SCROLL_LIMIT_MS = 5000;

export default function TeamSettingsPage() {
  const router = useRouter();
  const [userReady, setUserReady] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  // The shell's team list (one lookup for the header and the pages), not a
  // copy of this page's own; empty until the session check answered, so
  // without a session no team resolves and nothing is requested or written
  // into the URL. `teamsHeld`: ?teamId names a team that list lacks and its
  // one refresh is pending.
  const {
    teams,
    status: teamsStatus,
    error: teamsError,
    held: teamsHeld,
  } = usePageTeams(userReady);
  // A rename reloads the shell's one list, so the header, the switcher and
  // this page all show the new name without a page reload.
  const { refreshTeams, forgetTeam } = useTeamList();
  // Retry of a failed team list: while that request is in flight the page
  // stays in its loading frame, exactly as the hook's own mount retry does.
  const [teamsRetrying, setTeamsRetrying] = useState(false);
  const [activeSection, setActiveSection] = useState<string>("team-name");

  // The current team is derived from the URL, the same input the header
  // switcher uses (?teamId, then the remembered team, then the first team).
  // The page keeps no team state of its own: a switch, back/forward and a
  // pasted link all re-resolve it.
  // The team the signed-in person just left with claims still pending: the
  // shell's list is reloaded at once (so the header stops offering it), which
  // makes the team resolve to another one or to none. The page keeps showing
  // the result of the leave, for the team that was left, until Continue.
  const [leftTeam, setLeftTeam] = useState<Team | null>(null);
  // Set from Continue (or a leave without pending claims) until the page has
  // moved on. With `leftTeam` it holds back useCurrentTeam's fallback write:
  // the reload that drops the left team would otherwise put another team into
  // the URL, racing the navigation to /projects.
  const [leaving, setLeaving] = useState(false);
  // The reload after a leave with pending claims: `failed` keeps the old list
  // (it still has the left team), shown on the result with a Retry.
  const [leaveReload, setLeaveReload] = useState<"idle" | "retrying" | "failed">("idle");
  const currentTeam = useCurrentTeam(teams, { hold: teamsHeld || leftTeam !== null || leaving });
  // The team left without a result to show: kept on screen while the reload
  // that drops it is in flight, so the page does not render another team's
  // settings (nor fetch its data) before the move to /projects.
  const [leavingTeam, setLeavingTeam] = useState<Team | null>(null);
  const team = leftTeam ?? leavingTeam ?? currentTeam;
  const teamId = team?.id ?? null;

  // Tokens of the team that was loaded last, tagged with that team so the
  // section only ever renders tokens of the current team.
  const [loadedTokens, setLoadedTokens] = useState<{
    teamId: string;
    tokens: AgentToken[];
  } | null>(null);
  const [tokenError, setTokenError] = useState<{
    teamId: string;
    message: string;
  } | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  // One-time secrets of created tokens live here, not in the section: the
  // section remounts on a team switch, and a create that is still in flight
  // then answers after its section is gone. Each reveal is tagged with the
  // team it was created in.
  const reveals = useTokenReveals();
  // Creates that failed after their section was gone, naming their team.
  const [createFailures, setCreateFailures] = useState<
    { id: number; teamName: string; message: string }[]
  >([]);
  const failureSeq = useRef(0);
  const teamIdRef = useRef<string | null>(null);
  useEffect(() => {
    teamIdRef.current = teamId;
  }, [teamId]);
  const handleCreateFailed = useCallback(
    (_teamId: string, teamName: string, message: string) => {
      failureSeq.current += 1;
      const id = failureSeq.current;
      setCreateFailures((prev) => [...prev, { id, teamName, message }]);
    },
    [],
  );
  // Tokens created for the team now on screen while its section was gone (a
  // switch away and back). A list loaded before the create answered does not
  // have them: they are appended to it, so nothing is reloaded and an open
  // dialog in the section stays open. Cleared with the list, whenever a load
  // for the team starts.
  const [addedTokens, setAddedTokens] = useState<AgentToken[]>([]);
  const handleCreatedAway = useCallback((createdTeamId: string, token: AgentToken) => {
    if (createdTeamId === teamIdRef.current) setAddedTokens((prev) => [...prev, token]);
  }, []);

  useEffect(() => {
    void (async () => {
      const me = await getCurrentUser();
      if (!me) {
        router.replace("/auth");
        return;
      }

      setCurrentUserId(me.id);
      setUserReady(true);
    })();
  }, [router]);

  // Loading until the user is known and the shell's team list has answered,
  // and again while a Retry of a failed list is in flight. A list that could
  // not be loaded with no retry running is the error state below, never a
  // frame that spins forever.
  const teamsLoadFailed = userReady && teamsStatus === "error" && !teamsRetrying;
  const loading = !userReady || (teamsStatus !== "ready" && !teamsLoadFailed);

  // Load the current team's tokens. The effect is keyed on the resolved team,
  // so the last resolution always wins: leaving a team (a later switch, back,
  // forward, unmount) cancels its load and a late response is dropped. A
  // failed load is shown in the section, never left unhandled.
  useEffect(() => {
    if (!teamId) return;
    let cancelled = false;
    setLoadedTokens(null);
    setTokenError(null);
    setAddedTokens([]);
    getAgentTokens(teamId)
      .then((tokens) => {
        if (!cancelled) setLoadedTokens({ teamId, tokens });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setTokenError({
          teamId,
          message: err instanceof Error ? err.message : "Failed to load API tokens.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [teamId, retryToken]);

  const foreignReveals = reveals.reveals.filter((r) => r.teamId !== teamId);
  // The current team's reveals show in its section; while that section is not
  // there (list loading or failed) they show in its place, never nowhere.
  const currentReveals = reveals.reveals.filter((r) => r.teamId === teamId);

  const tokensForTeam =
    loadedTokens && loadedTokens.teamId === teamId ? loadedTokens.tokens : null;
  const errorForTeam =
    tokenError && tokenError.teamId === teamId ? tokenError.message : null;

  // Arriving with a hash (a link, /settings#api-tokens, a full load): the
  // sections exist only once loading is done, and the page is tall enough to
  // scroll to one only once the members and tokens are in. So wait until no
  // section says it is still loading (role="status"), then scroll, at most
  // once. A list may never answer: after a limit, counted from when the
  // sections are on the page, scroll with what is there. A key or pointer
  // press ends the wait for good, as does a scroll that moves the page, also
  // one that comes back: the person is using the page and must not be pulled
  // away from it. A list that answers after the jump grows above the section;
  // until no section is loading, the groups before the section's group are no
  // scroll anchors, so the browser holds on to the section or what follows it.
  // The hold also ends as soon as the person scrolls: they look elsewhere then.
  const contentRef = useRef<HTMLDivElement>(null);
  const hashScrollRef = useRef<{ startY: number | null; over: boolean }>({ startY: null, over: false });
  useEffect(() => {
    const wait = hashScrollRef.current;
    const id = window.location.hash.slice(1);
    if (!id || wait.over) return;
    wait.startY ??= window.scrollY;
    const content = contentRef.current;
    const observer = new MutationObserver(scrollWhenLoaded);
    let limit: number | undefined;
    let lift = () => {};
    let stopWatching = () => {};
    const isLoading = () => content?.querySelector('[role="status"]');
    const release = () => {
      observer.disconnect();
      window.clearTimeout(limit);
      window.removeEventListener("keydown", end, true);
      window.removeEventListener("pointerdown", end, true);
      window.removeEventListener("scroll", endIfMoved, true);
    };
    function end() {
      hashScrollRef.current.over = true;
      release();
    }
    function endIfMoved() {
      if (window.scrollY !== hashScrollRef.current.startY) end();
    }
    function excludeGroupsBefore(target: Element) {
      const before = [...(content?.querySelectorAll<HTMLElement>(".settings-section-group") ?? [])].filter(
        (group) => group.compareDocumentPosition(target) === Node.DOCUMENT_POSITION_FOLLOWING,
      );
      let frame = 0;
      const loaded = new MutationObserver(() => {
        if (isLoading()) return;
        loaded.disconnect();
        // The browser corrects the scroll position when it next lays out the
        // page, and only with the groups still excluded: lift a frame later.
        frame = window.requestAnimationFrame(() => {
          frame = window.requestAnimationFrame(lift);
        });
      });
      lift = () => {
        loaded.disconnect();
        window.cancelAnimationFrame(frame);
        stopWatching();
        for (const group of before) group.style.removeProperty("overflow-anchor");
      };
      for (const group of before) group.style.setProperty("overflow-anchor", "none");
      loaded.observe(content as Node, { childList: true, subtree: true });
    }
    // The jump and the browser's correction for a list that arrives above both
    // fire scroll events and both change scrollY, but leave the section where
    // the jump put it in the viewport. Only a scroll of the person moves it.
    // The rects are fractions of a pixel, hence the tolerance.
    function liftOnPersonScroll(target: Element) {
      const jumpedTo = target.getBoundingClientRect().top;
      const onScroll = () => {
        if (Math.abs(target.getBoundingClientRect().top - jumpedTo) > 1) lift();
      };
      window.addEventListener("scroll", onScroll, true);
      stopWatching = () => window.removeEventListener("scroll", onScroll, true);
    }
    function scrollToSection() {
      end();
      const target = document.getElementById(id);
      if (!target || window.scrollY !== hashScrollRef.current.startY) return;
      const hold = Boolean(isLoading());
      if (hold) excludeGroupsBefore(target);
      // The sections' scroll margin (globals.css) keeps the heading clear of
      // the sticky headers.
      target.scrollIntoView();
      if (hold) liftOnPersonScroll(target);
    }
    function scrollWhenLoaded() {
      if (!isLoading()) scrollToSection();
    }
    window.addEventListener("keydown", end, true);
    window.addEventListener("pointerdown", end, true);
    window.addEventListener("scroll", endIfMoved, true);
    if (!loading && content) {
      observer.observe(content, { childList: true, subtree: true });
      limit = window.setTimeout(scrollToSection, HASH_SCROLL_LIMIT_MS);
      scrollWhenLoaded();
    }
    return () => {
      release();
      lift();
    };
  }, [loading]);

  // Scroll spy: update active section based on the section currently in view.
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveSection(entry.target.id);
          }
        }
      },
      { rootMargin: "-40% 0px -55% 0px", threshold: 0 },
    );

    for (const { id } of SECTIONS) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [loading]);

  // The same band in both states, so the title does not move when the
  // sections arrive.
  const header = (
    <PageHeader
      breadcrumb={
        <a href={settingsHref()} className="settings-breadcrumb">
          Settings
        </a>
      }
      title="Team settings"
    />
  );

  // A team list that could not be loaded is not a reason to keep the loading
  // frame: the page says so and offers a Retry, like the failed token list
  // below does.
  if (teamsLoadFailed) {
    return (
      <PageShell header={header}>
        <AlertBanner tone="danger" title="Could not load teams">
          {teamsError?.message ?? "Failed to load teams."}
        </AlertBanner>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setTeamsRetrying(true);
            void refreshTeams().then(() => setTeamsRetrying(false));
          }}
        >
          Retry
        </Button>
      </PageShell>
    );
  }

  if (loading) {
    return (
      <PageShell busy header={header}>
        <SkeletonList rows={3} rowHeight="8rem" label="Loading team settings…" />
      </PageShell>
    );
  }

  return (
    <PageShell header={header}>
      <div className={`settings-layout${leftTeam ? " settings-layout--single" : ""}`}>
        {/* Sticky side-nav: hidden under 1000px via CSS */}
        {!leftTeam && (
        <aside className="settings-side-nav" aria-label="Team settings sections">
          <nav>
            <p className="settings-side-nav-group-label">General</p>
            <a
              href="#team-name"
              className={`settings-side-nav-link${activeSection === "team-name" ? " settings-side-nav-link--active" : ""}`}
            >
              Team name
            </a>
            <a
              href="#members"
              className={`settings-side-nav-link${activeSection === "members" ? " settings-side-nav-link--active" : ""}`}
            >
              Members
            </a>
            <p className="settings-side-nav-group-label">Developer</p>
            <a
              href="#api-tokens"
              className={`settings-side-nav-link${activeSection === "api-tokens" ? " settings-side-nav-link--active" : ""}`}
            >
              API Tokens
            </a>
            <p className="settings-side-nav-group-label">Integrations</p>
            <a
              href="#sso"
              className={`settings-side-nav-link${activeSection === "sso" ? " settings-side-nav-link--active" : ""}`}
            >
              Enterprise SSO
            </a>
          </nav>
        </aside>
        )}

        <div ref={contentRef} className="settings-content">
          {team && (
            <div className="settings-section-group">
              <p className="settings-group-eyebrow">General</p>
              {!leftTeam && (
                <TeamNameSection
                  key={team.id}
                  team={team}
                  onRenamed={() => void refreshTeams()}
                />
              )}
              <TeamMembersSection
                key={`members:${team.id}`}
                team={team}
                currentUserId={currentUserId}
                onMemberRemoved={() => setRetryToken((n) => n + 1)}
                onLeftPending={() => {
                  // Forget the team and reload the shell's list now, so the
                  // header does not offer the team that was just left while
                  // the result is shown (a failed reload keeps the rest of
                  // the list, never the left team).
                  forgetTeam(team.id);
                  setLeftTeam(team);
                  setLeaveReload("idle");
                  void refreshTeams().then((ok) => setLeaveReload(ok ? "idle" : "failed"));
                }}
                leaveInFlight={leaving}
                listReloadFailed={leaveReload !== "idle"}
                listReloading={leaveReload === "retrying"}
                onRetryListReload={() => {
                  setLeaveReload("retrying");
                  void refreshTeams().then((ok) => setLeaveReload(ok ? "idle" : "failed"));
                }}
                onLeft={() => {
                  // Forget the left team (list and remembered id), then reload
                  // the shell's list, so /projects does not offer or resolve
                  // it. A failed reload does not stop the move: the list it
                  // keeps no longer has the left team, so the move names a
                  // remaining team of it, or none when there is no other.
                  forgetTeam(team.id);
                  setLeavingTeam(team);
                  setLeaving(true);
                  void refreshTeams().then((ok) => {
                    const remaining = ok ? undefined : teams.find((t) => t.id !== team.id);
                    router.replace(projectsHref({ teamId: remaining?.id }));
                  });
                }}
              />
            </div>
          )}

          {!leftTeam && (<>
          <div className="settings-section-group">
            <p className="settings-group-eyebrow">Developer</p>

            {createFailures.map((f) => (
              <AlertBanner
                key={f.id}
                tone="danger"
                title={`Failed to create token for ${f.teamName}`}
                onDismiss={() =>
                  setCreateFailures((prev) => prev.filter((x) => x.id !== f.id))
                }
              >
                {f.message}
              </AlertBanner>
            ))}
            {foreignReveals.map((r) => (
              <TokenRevealBanner key={r.id} reveal={r} api={reveals} foreign />
            ))}

            {!team ? (
              <ApiTokensSection
                teams={teams}
                selectedTeamId=""
                initialTokens={[]}
                reveals={reveals}
                onCreateFailed={handleCreateFailed}
                onCreatedAway={handleCreatedAway}
              />
            ) : tokensForTeam ? (
              <ApiTokensSection
                key={team.id}
                teams={teams}
                selectedTeamId={team.id}
                initialTokens={tokensForTeam}
                reveals={reveals}
                onCreateFailed={handleCreateFailed}
                onCreatedAway={handleCreatedAway}
                addedTokens={addedTokens}
              />
            ) : (
              <Card>
                <section id="api-tokens">
                  <h2 className="settings-section-heading">API Tokens</h2>
                  <p className="settings-section-desc">
                    API tokens for <strong>{team.name}</strong>
                  </p>
                  {currentReveals.map((r) => (
                    <TokenRevealBanner key={r.id} reveal={r} api={reveals} />
                  ))}
                  {errorForTeam ? (
                    <>
                      <AlertBanner tone="danger" title="Could not load API tokens">
                        {errorForTeam}
                      </AlertBanner>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setRetryToken((n) => n + 1)}
                      >
                        Retry
                      </Button>
                    </>
                  ) : (
                    <p className="settings-section-desc" role="status">
                      Loading tokens…
                    </p>
                  )}
                </section>
              </Card>
            )}
          </div>

          <div className="settings-section-group">
            <p className="settings-group-eyebrow">Integrations</p>

            <Card>
              <section id="sso">
                <h2 className="settings-section-heading">Enterprise SSO</h2>
                <p className="settings-section-desc">
                  Configure OpenID Connect so members of your team can sign in with their
                  company identity provider (Okta, Azure AD, Google Workspace, Auth0,
                  Keycloak, and others). Gated by an API token with the{" "}
                  <code>sso:admin</code> scope -- not by your normal session -- so stolen
                  browser sessions cannot touch SSO config. Generate a token under{" "}
                  <a href="#api-tokens" className="settings-inline-link">
                    API Tokens
                  </a>{" "}
                  and hand it out-of-band to whoever owns IdP setup.
                </p>
                <Button href={ssoSettingsHref()} variant="secondary">
                  Manage SSO connection
                </Button>
              </section>
            </Card>
          </div>
          </>)}
        </div>
      </div>
    </PageShell>
  );
}
