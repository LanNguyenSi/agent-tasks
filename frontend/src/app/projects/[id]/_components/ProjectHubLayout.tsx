"use client";

// Hub layout for /projects/[id]/* routes, rendered by the segment's server
// layout (../layout.tsx), which only adds the segment metadata. It sets the tab
// title ("<project name> · <tab>") client-side.
// Fetches the project once (name, slug, githubRepo, governanceMode) and renders
// one header band:
//   1. The crumb `Projects / <project name> v`: the name is a picker over the
//      current team's projects (the shared projects for a user without a
//      team); choosing one opens the same tab of that project.
//   2. A compact project identity row (name H1, slug chip, repo chip, gov badge).
//   3. ProjectSubnav tab row (Board | Members | Workflow | Settings).
//   4. {children} in the PageShell content slot (1200px column, centred; the
//      board is wide and flush, see below); the board adds its toolbar
//      directly below the band.
// The band is the PageShell header slot: full-width background and border,
// inner content aligned to the page column of the active tab (the centred
// column on members, workflow and settings; the plain gutter on the wide
// board), so identity header, tab row and content share one left edge. The
// shell renders the page's only <main>.
//
// Child pages render no project heading of their own; this layout owns the
// page's only H1.
// Geometry in .proj-hub-* / .proj-subnav-* in globals.css.

import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSelectedLayoutSegment } from "next/navigation";
import { ApiRequestError, getProject, getProjects, type Project } from "../../../../lib/api";
import { usePageTeams } from "../../../../lib/teamList";
import { resolveCurrentTeam } from "../../../../lib/currentTeam";
import { authHref, projectHubHref, projectsHref, type ProjectHubTab } from "../../../../lib/routes";
import DocumentTitle from "../../../../components/DocumentTitle";
import { Skeleton } from "../../../../components/ui/Skeleton";
import ProjectSubnav from "../../../../components/projects/ProjectSubnav";
import ProjectPicker, { type ProjectOption } from "../../../../components/dashboard/ProjectPicker";
import AlertBanner from "../../../../components/ui/AlertBanner";
import { Button } from "../../../../components/ui/Button";
import { PageShell } from "../../../../components/ui/PageShell";
import { BOARD_REGION_ID } from "../../../../components/dashboard/boardRegion";
import { GOVERNANCE_LABELS } from "../../../../lib/governance";

const HUB_TAB_TITLES: Record<ProjectHubTab, string> = {
  board: "Board",
  members: "Members",
  workflow: "Workflow",
  settings: "Settings",
};

// The hub root has no segment and redirects to the board.
function hubTabTitle(segment: string | null): string {
  return HUB_TAB_TITLES[(segment ?? "board") as ProjectHubTab] ?? "Project";
}

export default function ProjectHubLayout({ children }: { children: ReactNode }) {
  const params = useParams<{ id: string }>();
  const projectId = params.id;
  const router = useRouter();
  const segment = useSelectedLayoutSegment();

  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // Counts the failures that show the banner. It keys the AlertBanner: a
  // screen reader announces an inserted role=alert node but not an existing
  // one whose text stays the same, so a repeated identical failure after
  // Retry needs a fresh node. A retry start does not change it.
  const [failureCount, setFailureCount] = useState(0);
  // The picker's list. Empty until it loads or when it fails: the picker then
  // offers the current project alone (see `pickerProjects`).
  const [siblings, setSiblings] = useState<ProjectOption[]>([]);

  // A reload under way while the error branch is still rendered: only the
  // retry of a failed load has both (the first load has no error yet), so
  // this is the Retry button's busy state.
  const retrying = loading && loadError !== null;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // loadError is deliberately NOT cleared here: a retry keeps the error
    // branch (banner and Retry button) mounted until the reload proves the
    // project loads. Clearing it at the start of every run unmounted the
    // banner, mounted the child tab and unmounted it again when the reload
    // failed, so a second failure flickered and stole focus from Retry.
    void (async () => {
      try {
        const proj = await getProject(projectId);
        if (!cancelled) {
          setProject(proj);
          setLoadError(null);
        }
      } catch (err) {
        if (cancelled) return;
        // Expired or invalid session (401): sign in, with the current
        // location (path and query) as the way back.
        if (err instanceof ApiRequestError && err.status === 401) {
          router.replace(authHref(window.location.pathname + window.location.search));
        } else if (err instanceof ApiRequestError && (err.status === 403 || err.status === 404)) {
          // Missing or not accessible (404/403): back to the Projects page.
          // Not boardHref(): its bare /dashboard resumes the last board, which
          // may be this one. Any other failure (500, network) is not proof the
          // project is gone, so stay and show the error instead.
          router.replace(projectsHref());
        } else {
          setLoadError((err as Error).message || "Could not load the project");
          setFailureCount((n) => n + 1);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, router, reloadKey]);

  // Picker source, read from the shell's one team list (AppChrome's provider)
  // through `usePageTeams` instead of a lookup of its own, so opening a project
  // page asks for the team list once. A member of the project's team lists that
  // team's projects. Anyone else (a per-project share) lists their current
  // team's projects, or, with no team at all, only the projects shared with
  // them: the call without a teamId. Both listings carry the projects shared
  // with the caller. The picker waits while the shell's list is still loading
  // (an empty list is not "no team" yet, and resolving too early would ask for
  // the wrong team's projects); a list that failed reads as empty, so the
  // picker falls back to the shared projects and the page still shows the
  // project, as before. The effect depends on the resolved team's id, not on
  // the list: a reload that resolves the same team asks for nothing again.
  // Best effort: a failure leaves the picker with the current project only.
  const projectTeamId = project?.teamId;
  const { teams: shellTeams, status: shellTeamsStatus } = usePageTeams(project !== null);
  const teamsSettled = shellTeamsStatus !== "loading";
  // `undefined` once settled means "no team" (the shared projects).
  const scopeTeamId = useMemo(
    () =>
      shellTeams.some((t) => t.id === projectTeamId)
        ? projectTeamId
        : resolveCurrentTeam(shellTeams, { urlTeamId: null })?.id,
    [shellTeams, projectTeamId],
  );
  useEffect(() => {
    if (!projectTeamId || !teamsSettled) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await getProjects(scopeTeamId);
        if (!cancelled) {
          setSiblings(
            list.map((p) => ({ id: p.id, name: p.name, accessSource: p.accessSource })),
          );
        }
      } catch {
        if (!cancelled) setSiblings([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectTeamId, teamsSettled, scopeTeamId]);

  const pickerProjects: ProjectOption[] = project
    ? siblings.some((p) => p.id === project.id)
      ? siblings
      : [{ id: project.id, name: project.name, accessSource: project.accessSource }, ...siblings]
    : [];

  // Choosing a project keeps the tab (board, members, ...); the hub root
  // has no segment and redirects to the board.
  function switchProject(nextId: string) {
    router.push(projectHubHref(nextId, (segment as ProjectHubTab | null) ?? undefined));
  }

  const govLabel = project?.governanceMode
    ? GOVERNANCE_LABELS[project.governanceMode]
    : null;

  // The Projects page of this project's team. Until the project is loaded the
  // plain Projects link keeps the row height stable.
  const crumbHref = project ? projectsHref({ teamId: project.teamId }) : projectsHref();

  const hubBand = (
    <>
      <DocumentTitle
        title={project ? `${project.name} · ${hubTabTitle(segment)}` : "Project"}
      />
      <div className="proj-hub-header">
        <nav className="proj-hub-breadcrumb" aria-label="Breadcrumb">
          <Link href={crumbHref}>Projects</Link>
          {project && (
            <>
              <span aria-hidden="true">/</span>
              <span className="proj-hub-breadcrumb-current" aria-current="page">
                <ProjectPicker
                  projects={pickerProjects}
                  selectedProjectId={project.id}
                  onSelect={switchProject}
                />
              </span>
            </>
          )}
        </nav>
        {loading ? (
          <div className="proj-hub-title-row">
            <h1 className="sr-only">Project</h1>
            <Skeleton
              width={200}
              height="1.25rem"
              /* dynamic: width/height are Skeleton props */
            />
            <Skeleton
              width={80}
              height="1rem"
              /* dynamic: width/height are Skeleton props */
            />
          </div>
        ) : project ? (
          <div className="proj-hub-title-row">
            <h1 className="proj-hub-name">{project.name}</h1>
            <span className="proj-chip"><span className="proj-chip-text">{project.slug}</span></span>
            {project.githubRepo && (
              <a
                href={`https://github.com/${project.githubRepo}`}
                target="_blank"
                rel="noopener noreferrer"
                className="proj-chip"
              >
                <span className="proj-chip-text">{project.githubRepo}</span>
              </a>
            )}
            {govLabel && (
              <span className="proj-gov-badge">{govLabel}</span>
            )}
          </div>
        ) : (
          <h1 className="sr-only">Project</h1>
        )}
      </div>

      <ProjectSubnav projectId={projectId} />
    </>
  );

  // One <main> for every tab. The hub band (identity header and tab row) is
  // the shell's full-width header slot, so it does not move between tabs. The
  // board keeps the full-width canvas its column breakpoints (.db-board,
  // viewport media queries) are written for and owns its side gutter (flush);
  // the other tabs sit in the centred 1200px content column, and the band
  // follows the tab's column.
  if (segment === "board") {
    // The board runs its own project load and shows its own error banner
    // with Retry, so a failed hub load never replaces it.
    // "Skip to board" comes first, before the hub band and the toolbar; the
    // board page renders its target (in every state), the layout knows
    // neither the view nor the load state.
    return (
      <PageShell
        variant="wide"
        flush
        header={
          <>
            <a className="skip-link" href={`#${BOARD_REGION_ID}`}>
              Skip to board
            </a>
            {hubBand}
          </>
        }
      >
        {children}
      </PageShell>
    );
  }

  return (
    <PageShell header={hubBand}>
      {loadError ? (
        <>
          <AlertBanner key={failureCount} tone="danger" title="Could not load project">
            {loadError}
          </AlertBanner>
          {/* While the retry is in flight the button is unavailable through
              aria-disabled (not the native `disabled`, which would blur it
              and drop the focus the click just placed there; the same
              pattern as the Select trigger) with a busy label, and its
              handler ignores clicks until the reload settles. */}
          <Button
            variant="ghost"
            size="sm"
            className="db-retry-btn"
            aria-disabled={retrying || undefined}
            onClick={() => {
              if (!retrying) setReloadKey((k) => k + 1);
            }}
          >
            {retrying ? "Retrying" : "Retry"}
          </Button>
        </>
      ) : (
        children
      )}
    </PageShell>
  );
}
