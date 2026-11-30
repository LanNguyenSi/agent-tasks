"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  getCurrentUser,
  getProjects,
  getTasks,
  createProject,
  deleteProject,
  syncTeamFromGitHub,
  type User,
  type Project,
  type Workflow,
} from "../../lib/api";
import { loadMissingProjectWorkflows } from "../home/projectWorkflows";
import { formatAbsoluteDate, formatRelativeTime } from "../../lib/time";
import {
  readStoredView,
  storeView,
  resolveInitialView,
  type TeamsViewMode,
} from "../../lib/teamsPrefs";
import { needsOnboarding } from "../../lib/access";
import { teamSyncFeedback } from "../../lib/teamSyncFeedback";
import { accessContextForTeams, usePageTeams, useTeamList } from "../../lib/teamList";
import { useCurrentTeam } from "../../lib/teamSwitch";
import { SharedProjectsList } from "../../components/projects/SharedProjectsList";
import { boardHref, settingsHref } from "../../lib/routes";
import AlertBanner from "../../components/ui/AlertBanner";
import { Button } from "../../components/ui/Button";
import Card from "../../components/ui/Card";
import ConfirmDialog from "../../components/ui/ConfirmDialog";
import DropdownMenu from "../../components/ui/DropdownMenu";
import EmptyState from "../../components/ui/EmptyState";
import FormField from "../../components/ui/FormField";
import { FullPageLoader } from "../../components/ui/FullPageLoader";
import Modal from "../../components/ui/Modal";
import Pagination from "../../components/ui/Pagination";
import { PageHeader } from "../../components/ui/PageHeader";
import { PageShell } from "../../components/ui/PageShell";
import Select from "../../components/ui/Select";
import { Skeleton, SkeletonList } from "../../components/ui/Skeleton";
import { Table, type ColumnDef } from "../../components/ui/Table";
import { Tabs } from "../../components/ui/Tabs";
import {
  nextSort,
  sortProjects,
  type ProjectSortColumn,
  type SortDirection,
} from "../../lib/projectSort";
import { activeStatesResolver, isActiveTask } from "../home/widgetFilters";

const PROJECT_PAGE_SIZE = 25;

// Sort choices as `column:direction` values, grouped by column for the
// native (mobile) select; the shared Select takes them flattened.
const PROJECT_SORT_GROUPS: {
  label: string;
  options: { value: string; label: string }[];
}[] = [
  {
    label: "Name",
    options: [
      { value: "name:asc", label: "Name: A to Z" },
      { value: "name:desc", label: "Name: Z to A" },
    ],
  },
  {
    label: "Repo",
    options: [
      { value: "repo:asc", label: "Repo: A to Z" },
      { value: "repo:desc", label: "Repo: Z to A" },
    ],
  },
  {
    label: "Active tasks",
    options: [
      { value: "activeTasks:asc", label: "Active tasks: Low to High" },
      { value: "activeTasks:desc", label: "Active tasks: High to Low" },
    ],
  },
  {
    label: "Created",
    options: [
      { value: "createdAt:asc", label: "Created: Oldest first" },
      { value: "createdAt:desc", label: "Created: Newest first" },
    ],
  },
  {
    label: "Synced",
    options: [
      { value: "syncedAt:asc", label: "Synced: Oldest first" },
      { value: "syncedAt:desc", label: "Synced: Newest first" },
    ],
  },
];

// ── Project card components ────────────────────────────────────────────────

function ProjectCard({
  project,
  href,
  onDelete,
  activeTaskCount,
}: {
  project: Project;
  href: string;
  onDelete?: () => void;
  activeTaskCount?: number;
}) {
  return (
    <Card interactive className="project-card">
      <Link href={href} className="project-card-link">
        <div className="project-card-title-row">
          <h2 className="project-card-title">{project.name}</h2>
        </div>
        {project.githubRepo ? (
          <p className="project-card-repo">GitHub: {project.githubRepo}</p>
        ) : (
          <p className="project-card-repo">Manual project</p>
        )}
        {project.description && (
          <p className="project-card-desc">{project.description}</p>
        )}
        {/* Reserve chip space so the card doesn't reflow when async counts arrive. */}
        <div className="project-card-chip-placeholder">
          {activeTaskCount !== undefined && activeTaskCount > 0 && (
            <span className="status-chip project-card-chip">
              {activeTaskCount} active {activeTaskCount === 1 ? "task" : "tasks"}
            </span>
          )}
        </div>
      </Link>
      {/* Positioned at top-right via .project-card-actions */}
      <div className="project-card-actions">
        <ProjectRowActions project={project} onDelete={onDelete} />
      </div>
    </Card>
  );
}

function ProjectCardSkeleton() {
  return (
    <Card className="project-card project-card--skeleton">
      <Skeleton height="1rem" width="60%" />
      <Skeleton height="0.75rem" width="40%" />
      <Skeleton height="0.75rem" width="80%" />
    </Card>
  );
}

// ── Table row actions (kebab menu) ────────────────────────────────────────

function ProjectRowActions({
  project,
  onDelete,
}: {
  project: Project;
  onDelete?: () => void;
}) {
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <>
      <button
        ref={menuBtnRef}
        className="project-row-actions-btn"
        onClick={(e) => {
          e.stopPropagation();
          setMenuOpen((v) => !v);
        }}
        // Keep keyboard activation from bubbling to the Table row's onKeyDown,
        // which would otherwise navigate the row instead of opening the menu.
        // The button still activates natively (Enter/Space toggle the menu).
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") e.stopPropagation();
        }}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`Actions for ${project.name}`}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="12" cy="5" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="12" cy="19" r="1.8" />
        </svg>
      </button>
      {/* Menu semantics as on the /tasks row menu and AppHeader: the panel
          holds a role="menu" named after the project, its entries are
          role="menuitem", and the GitHub-sync note is an aria-disabled
          menuitem the keyboard can reach but the panel never activates
          (see DropdownMenu.getFocusableItems). */}
      <DropdownMenu
        anchorRef={menuBtnRef}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        minWidth={160}
      >
        <div role="menu" aria-label={`Actions for ${project.name}`}>
          <Link
            href={`/projects/workflow?projectId=${project.id}`}
            role="menuitem"
            className="app-dropdown-item"
            onClick={() => setMenuOpen(false)}
          >
            Workflow
          </Link>
          {onDelete ? (
            <button
              type="button"
              role="menuitem"
              className="app-dropdown-item app-dropdown-item-danger"
              onClick={() => {
                setMenuOpen(false);
                onDelete();
              }}
            >
              Delete project
            </button>
          ) : project.githubRepo ? (
            <p
              className="app-dropdown-item app-dropdown-item-disabled"
              role="menuitem"
              aria-disabled="true"
              tabIndex={-1}
            >
              Managed by GitHub sync
            </p>
          ) : null}
        </div>
      </DropdownMenu>
    </>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────

const NO_PROJECTS: Project[] = [];

export default function ProjectsPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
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
  } = usePageTeams(user !== null);
  // Retry of a failed team list: the same lookup the shell owns, so the header
  // recovers with the page. `teamsRetrying` keeps the loading frame while this
  // request is in flight, exactly as the hook's own mount retry does.
  const { refreshTeams } = useTeamList();
  const [teamsRetrying, setTeamsRetrying] = useState(false);
  // Derived from the URL like the header's team (?teamId, remembered, first):
  // no team state of its own, so a switch and back/forward always agree.
  const selectedTeam = useCurrentTeam(teams, { hold: teamsHeld });
  // The loaded project list is tagged with its team, so a list of another
  // team is never shown (or acted on) under the current team's name.
  const [projectsState, setProjectsState] = useState<{
    teamId: string | null;
    list: Project[];
  }>({ teamId: null, list: NO_PROJECTS });
  const projects =
    selectedTeam && projectsState.teamId === selectedTeam.id
      ? projectsState.list
      : NO_PROJECTS;
  // Projects shared with a user who has no team (zero-team state only).
  const [sharedProjects, setSharedProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchingProjects, setFetchingProjects] = useState(false);
  // Loading until the current team's list has arrived (also the frame after a
  // team change, before the load effect has started).
  const projectsLoading =
    fetchingProjects || (selectedTeam !== null && projectsState.teamId !== selectedTeam.id);
  // Bumped by every load: only the newest load may write its result.
  const loadSeq = useRef(0);
  // The team the load effect is currently serving; a load for any other team
  // (a GitHub sync that finished after a switch) is dropped.
  const activeTeamRef = useRef<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [feedback, setFeedback] = useState<{
    message: string;
    tone: "success" | "warning" | "danger";
    title: string;
  } | null>(null);

  const [showNewProject, setShowNewProject] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [projectSlug, setProjectSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [githubRepo, setGithubRepo] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [deletingProject, setDeletingProject] = useState(false);

  const [taskCounts, setTaskCounts] = useState<Record<string, number>>({});
  // The workflow rows behind the counts and the projects whose list answered
  // 403, kept in refs so they survive the poll and the projects effect
  // re-run: each project is read once per team (see the comment on
  // fetchTaskCounts). The team effect drops both when the team changes.
  const workflowCacheRef = useRef<Map<string, Workflow[]>>(new Map());
  const workflowForbiddenRef = useRef<Set<string>>(new Set());
  const [projectQuery, setProjectQuery] = useState("");
  const [githubOnly, setGithubOnly] = useState(false);
  const [projectPage, setProjectPage] = useState(1);
  const [sortColumn, setSortColumn] = useState<ProjectSortColumn>("name");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  // View-mode: "table" is the SSR-safe default. `explicitView` is the user's
  // sticky choice (persisted on toggle); when null the view auto-defaults by
  // project count. `viewHydrated` gates resolution until the stored pref has
  // been read on the client. `resolvedTeamRef` makes the count-based default
  // re-resolve once per team rather than freezing after the first load.
  const [viewMode, setViewMode] = useState<TeamsViewMode>("table");
  const [explicitView, setExplicitView] = useState<TeamsViewMode | null>(null);
  const [viewHydrated, setViewHydrated] = useState(false);
  const resolvedTeamRef = useRef<string | null>(null);

  useEffect(() => {
    void (async () => {
      const me = await getCurrentUser();
      if (!me) {
        router.replace("/auth");
        return;
      }
      setUser(me);
    })();
  }, [router]);

  // Access decision once the user and the shell's team list are known.
  // `error` (the list could not be loaded) is not decided here: the
  // teamsLoadFailed branch below answers it with a banner and a Retry.
  if (user && teamsStatus === "ready" && teams.length > 0 && loading) setLoading(false);

  useEffect(() => {
    if (!user || teamsStatus !== "ready") return;
    if (teams.length > 0) return;
    let cancelled = false;
    void (async () => {
      const ctx = await accessContextForTeams(teams);
      if (cancelled) return;
      if (needsOnboarding(ctx)) {
        router.replace("/onboarding");
        return;
      }
      // No team but shared projects: list them (no create or sync, those
      // need a team) and offer to create a team.
      setSharedProjects(ctx.sharedProjects);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [user, teamsStatus, teams, router]);

  // Read the persisted explicit choice once on the client (SSR-safe). Applying
  // it to viewMode immediately avoids a table->cards flash for a returning user
  // whose stored preference is "cards".
  useEffect(() => {
    const stored = readStoredView();
    if (stored) {
      setExplicitView(stored);
      setViewMode(stored);
    }
    setViewHydrated(true);
  }, []);

  // Auto-default the view by project count, re-resolving once per team (so a
  // switch to a differently sized team picks the right default instead of
  // freezing on the first team's choice). An explicit choice always wins via
  // resolveInitialView's `storedView ?? ...`. Persistence happens ONLY on an
  // explicit toggle (Tabs onChange), never here — otherwise the auto-default
  // would turn into a permanent override after the first visit.
  useEffect(() => {
    if (!viewHydrated || !selectedTeam || projectsLoading) return;
    if (resolvedTeamRef.current === selectedTeam.id) return;
    resolvedTeamRef.current = selectedTeam.id;
    setViewMode(resolveInitialView({ storedView: explicitView, projectCount: projects.length }));
  }, [viewHydrated, selectedTeam, projectsLoading, explicitView, projects.length]);

  // Load a team's projects. Only the newest load writes: a response that
  // arrives after a later load started is dropped, and so is a load for a
  // team the page no longer shows.
  async function loadProjects(teamId: string) {
    if (activeTeamRef.current !== teamId) return;
    const seq = ++loadSeq.current;
    setFetchingProjects(true);
    try {
      const list = await getProjects(teamId);
      if (seq !== loadSeq.current) return;
      setProjectsState({ teamId, list });
    } catch (err) {
      if (seq !== loadSeq.current) return;
      // Mark the team as loaded (empty) so the page does not spin forever,
      // and say why the list is empty.
      setProjectsState({ teamId, list: NO_PROJECTS });
      setFeedback({
        tone: "danger",
        title: "Could not load projects",
        message: err instanceof Error ? err.message : "Failed to load projects.",
      });
    } finally {
      if (seq === loadSeq.current) setFetchingProjects(false);
    }
  }

  // Follow the resolved team: load its projects and drop what belongs to the
  // team that was left (open dialogs, feedback). Keyed on the team id, so the
  // last resolution always wins.
  const selectedTeamId = selectedTeam?.id ?? null;
  useEffect(() => {
    if (!selectedTeamId) return;
    closeNewProjectModal();
    setDeleteTarget(null);
    setFeedback(null);
    // The task-count poll's workflow cache and 403 set belong to the team
    // that was left, so they are dropped here (same rule as Home and /tasks).
    workflowCacheRef.current = new Map();
    workflowForbiddenRef.current = new Set();
    activeTeamRef.current = selectedTeamId;
    void loadProjects(selectedTeamId);
    const active = activeTeamRef;
    return () => {
      active.current = null;
    };
  }, [selectedTeamId]);

  function handleProjectNameChange(name: string) {
    setProjectName(name);
    if (!slugTouched) {
      setProjectSlug(
        name
          .toLowerCase()
          .replace(/[^a-z0-9\s-]/g, "")
          .replace(/\s+/g, "-")
          .slice(0, 50),
      );
    }
  }

  function closeNewProjectModal() {
    setShowNewProject(false);
    setProjectName("");
    setProjectSlug("");
    setSlugTouched(false);
    setGithubRepo("");
    setError(null);
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedTeam) return;
    const teamId = selectedTeam.id;
    setCreating(true);
    setError(null);
    try {
      const project = await createProject({
        teamId,
        name: projectName.trim(),
        slug: projectSlug.trim(),
        githubRepo: githubRepo.trim() || undefined,
      });
      // The user switched teams meanwhile: the outcome belongs to the team
      // that was left (its dialog is already closed).
      if (activeTeamRef.current !== teamId) return;
      setProjectsState((prev) =>
        prev.teamId === teamId ? { ...prev, list: [...prev.list, project] } : prev,
      );
      closeNewProjectModal();
    } catch (err) {
      if (activeTeamRef.current !== teamId) return;
      setError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  async function handleConfirmDeleteProject() {
    if (!deleteTarget || !selectedTeam) return;
    const target = deleteTarget;
    const teamId = selectedTeam.id;
    setDeletingProject(true);
    setError(null);
    try {
      await deleteProject(target.id);
      // The user switched teams meanwhile: the outcome belongs to the team
      // that was left, not under the new team's name.
      if (activeTeamRef.current !== teamId) return;
      setProjectsState((prev) =>
        prev.teamId === teamId
          ? { ...prev, list: prev.list.filter((project) => project.id !== target.id) }
          : prev,
      );
      setFeedback({
        tone: "success",
        title: "Project deleted",
        message: `Project "${target.name}" deleted.`,
      });
      setDeleteTarget(null);
    } catch (err) {
      if (activeTeamRef.current !== teamId) return;
      setFeedback({
        tone: "danger",
        title: "Delete failed",
        message: (err as Error).message,
      });
    } finally {
      setDeletingProject(false);
    }
  }

  // Controlled sort callback: flips direction if same column, else applies the
  // column's natural first-click direction (see lib/projectSort#nextSort).
  function handleSortChange(key: string): void {
    const { column, direction } = nextSort(
      { column: sortColumn, direction: sortDirection },
      key as ProjectSortColumn,
    );
    setSortColumn(column);
    setSortDirection(direction);
  }

  const filteredProjects = useMemo(() => {
    const normalizedQuery = projectQuery.trim().toLowerCase();
    const filtered = projects.filter((project) => {
      if (githubOnly && !project.githubRepo) return false;
      if (!normalizedQuery) return true;
      return `${project.name} ${project.slug} ${project.githubRepo ?? ""} ${project.description ?? ""}`
        .toLowerCase()
        .includes(normalizedQuery);
    });

    return sortProjects(filtered, sortColumn, sortDirection, taskCounts);
  }, [projects, projectQuery, githubOnly, sortColumn, sortDirection, taskCounts]);

  useEffect(() => {
    if (projects.length === 0) return;
    let cancelled = false;

    // One getTasks per project every 15 s, but a workflow list is read only
    // once per project (per team): loadMissingProjectWorkflows asks for the
    // projects the cache does not hold yet, remembers a 403 in the forbidden
    // set instead of retrying it every cycle, and retries any other failure
    // on the next poll (see home/projectWorkflows.ts). The active count
    // follows each project's own workflow, the same rule as Home's "Your
    // projects" strip. A workflow list that cannot be read leaves the project
    // out of the cache, which reads as the built-in workflow
    // (open, in_progress).
    async function fetchTaskCounts() {
      const ids = projects.map((p) => p.id);
      const [, results] = await Promise.all([
        loadMissingProjectWorkflows(ids, workflowCacheRef.current, workflowForbiddenRef.current),
        Promise.allSettled(
          projects.map(async (p) => {
            const tasks = await getTasks(p.id);
            return [p.id, tasks] as const;
          }),
        ),
      ]);
      if (cancelled) return;
      const activeStatesOf = activeStatesResolver(workflowCacheRef.current);
      const counts: Record<string, number> = {};
      for (const r of results) {
        if (r.status === "fulfilled") {
          counts[r.value[0]] = r.value[1].filter((t) => isActiveTask(t, activeStatesOf)).length;
        }
      }
      setTaskCounts(counts);
    }

    void fetchTaskCounts();
    const interval = setInterval(() => void fetchTaskCounts(), 15_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [projects]);

  // Back to page 1 whenever the team, the filter or the sort changes.
  const projectListKey = JSON.stringify([
    selectedTeam?.id,
    projectQuery,
    sortColumn,
    sortDirection,
    githubOnly,
  ]);
  const [seenProjectListKey, setSeenProjectListKey] = useState(projectListKey);
  if (seenProjectListKey !== projectListKey) {
    setSeenProjectListKey(projectListKey);
    setProjectPage(1);
  }

  // Columns are built inside the component so render closures can close over
  // taskCounts and setDeleteTarget (component state, not module-level constants).
  const columns = useMemo<ColumnDef<Project>[]>(
    () => [
      {
        key: "name",
        header: "Name",
        sortable: true,
        width: "30%",
        render: (project) => (
          <span className="tasks-row-title">{project.name}</span>
        ),
      },
      {
        key: "repo",
        header: "Repo",
        sortable: true,
        width: "24%",
        render: (project) => (
          <span className="table-cell-secondary table-cell-mono">
            {project.githubRepo ?? "Manual project"}
          </span>
        ),
      },
      {
        key: "activeTasks",
        header: "Active tasks",
        sortable: true,
        align: "right",
        width: "12%",
        render: (project) => {
          const count = taskCounts[project.id];
          return (
            <span className="table-cell-secondary num">
              {count !== undefined ? count : "—"}
            </span>
          );
        },
      },
      {
        key: "createdAt",
        header: "Created",
        sortable: true,
        width: "13%",
        render: (project) => (
          <span
            className="table-cell-secondary num"
            title={formatAbsoluteDate(project.createdAt)}
          >
            {formatRelativeTime(project.createdAt)}
          </span>
        ),
      },
      {
        key: "syncedAt",
        header: "Synced",
        sortable: true,
        width: "13%",
        render: (project) =>
          project.githubSyncAt ? (
            <span
              className="table-cell-secondary num"
              title={formatAbsoluteDate(project.githubSyncAt)}
            >
              {formatRelativeTime(project.githubSyncAt)}
            </span>
          ) : (
            <span className="table-cell-secondary">—</span>
          ),
      },
      {
        key: "actions",
        header: "Actions",
        sortable: false,
        align: "right",
        width: "8%",
        render: (project) => (
          <ProjectRowActions
            project={project}
            onDelete={
              !project.githubRepo
                ? () => setDeleteTarget({ id: project.id, name: project.name })
                : undefined
            }
          />
        ),
      },
    ],
    [taskCounts, setDeleteTarget],
  );

  const totalProjectPages = Math.max(1, Math.ceil(filteredProjects.length / PROJECT_PAGE_SIZE));
  const currentProjectPage = Math.min(projectPage, totalProjectPages);
  const pagedProjects = filteredProjects.slice(
    (currentProjectPage - 1) * PROJECT_PAGE_SIZE,
    currentProjectPage * PROJECT_PAGE_SIZE,
  );

  // Sort control. Table view: the table header sorts at desktop widths and
  // the native select is the stacked (mobile) compactSort. Cards view has no
  // header, so the shared Select sits in the filter card row at every width.
  const sortValue = `${sortColumn}:${sortDirection}`;
  const applySort = (value: string) => {
    const [col, dir] = value.split(":");
    setSortColumn(col as ProjectSortColumn);
    setSortDirection(dir as "asc" | "desc");
  };
  const compactSortSelect = (
    <select
      className="table-sort-native"
      aria-label="Sort by"
      value={sortValue}
      onChange={(e) => applySort(e.target.value)}
    >
      {PROJECT_SORT_GROUPS.map((group) => (
        <optgroup key={group.label} label={group.label}>
          {group.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
  const cardsSortSelect = (
    <Select
      className="teams-sort-select"
      ariaLabel="Sort by"
      options={PROJECT_SORT_GROUPS.flatMap((group) => group.options)}
      value={sortValue}
      onChange={applySort}
    />
  );

  // A team list that could not be loaded is not a reason to keep the loading
  // frame: the page says so and offers a Retry (the failed project list uses
  // the same banner). While a retry is in flight `teamsStatus` is still
  // `loading` (the hook's own mount retry) or `teamsRetrying` is set (this
  // page's Retry), so the loading frame covers both.
  const teamsLoadFailed = user !== null && teamsStatus === "error" && !teamsRetrying;

  if (teamsLoadFailed) {
    return (
      <PageShell header={<PageHeader title="Projects" />}>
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
    return <FullPageLoader variant="shell" label="Loading teams…" headerActions={2} />;
  }

  // One band for both states: the title is the page, the summary carries the
  // team, its own project count and, when the team view also lists projects
  // shared in from elsewhere, that shared count too (the toolbar's
  // "Showing a-b of N" counts the whole list, team-owned and shared alike),
  // and the actions sit on the right like on /tasks and /settings.
  const sharedProjectCount = projects.filter((p) => p.accessSource === "project").length;
  const teamProjectCount = selectedTeam
    ? (selectedTeam.projectCount ?? projects.length - sharedProjectCount)
    : 0;
  const summary = selectedTeam
    ? `${selectedTeam.name} · ${teamProjectCount} ${teamProjectCount === 1 ? "project" : "projects"}` +
      (sharedProjectCount > 0 ? `, ${sharedProjectCount} shared` : "")
    : `${sharedProjects.length} shared ${sharedProjects.length === 1 ? "project" : "projects"}`;
  const header = (
    <PageHeader title="Projects" summary={summary} truncateSummary>
      {selectedTeam ? (
        <>
          {!user?.githubConnected ? (
            <Button href="/api/auth/github/connect" variant="primary">
              Connect GitHub
            </Button>
          ) : (
            <Button
              variant="secondary"
              onClick={() => {
                void (async () => {
                  setFeedback(null);
                  setSyncing(true);
                  const syncedTeamId = selectedTeam.id;
                  try {
                    const result = await syncTeamFromGitHub(syncedTeamId);
                    await loadProjects(syncedTeamId);
                    // The user switched teams meanwhile: the outcome
                    // belongs to the team that was left.
                    if (activeTeamRef.current !== syncedTeamId) return;
                    setFeedback(teamSyncFeedback(result));
                  } catch (err) {
                    if (activeTeamRef.current !== syncedTeamId) return;
                    setFeedback({
                      tone: "danger",
                      title: "Sync failed",
                      message: (err as Error).message,
                    });
                  } finally {
                    setSyncing(false);
                  }
                })();
              }}
              disabled={syncing}
              loading={syncing}
            >
              {syncing ? "Syncing…" : "Sync GitHub"}
            </Button>
          )}
          <Button
            onClick={() => {
              setError(null);
              setShowNewProject(true);
            }}
          >
            + New Project
          </Button>
        </>
      ) : (
        <Button href="/onboarding" variant="secondary">
          Create a team
        </Button>
      )}
    </PageHeader>
  );

  return (
    <PageShell header={header}>
      {!selectedTeam && <SharedProjectsList projects={sharedProjects} />}

      {selectedTeam && (
        <>

          {!user?.githubConnected && (
            <AlertBanner tone="warning" title="GitHub is not connected">
              Sync is unavailable until GitHub is connected.{" "}
              <Link href={settingsHref()} className="settings-inline-link">
                Connect now
              </Link>
            </AlertBanner>
          )}

          {feedback && (
            <AlertBanner
              tone={feedback.tone}
              title={feedback.title}
              onDismiss={() => setFeedback(null)}
            >
              {feedback.message}
            </AlertBanner>
          )}

          <Modal open={showNewProject} onClose={closeNewProjectModal} title="New Project">
            <form onSubmit={(e) => void handleCreateProject(e)}>
              <div className="project-form-grid">
                <FormField label="Name">
                  <input
                    value={projectName}
                    onChange={(e) => handleProjectNameChange(e.target.value)}
                    placeholder="My Project"
                    required
                    className="settings-input"
                  />
                </FormField>
                <FormField label="Slug">
                  <input
                    value={projectSlug}
                    onChange={(e) => {
                      setSlugTouched(true);
                      setProjectSlug(e.target.value);
                    }}
                    placeholder="my-project"
                    pattern="[a-z0-9-]+"
                    required
                    className="settings-input settings-input--mono"
                  />
                </FormField>
              </div>
              {!slugTouched && (
                <p className="teams-slug-hint">
                  The slug auto-generates from the name. Edit it to customize
                  (lowercase letters, numbers, hyphens).
                </p>
              )}
              <div className="teams-github-repo-field">
                <FormField label="GitHub Repo (optional)">
                  <input
                    value={githubRepo}
                    onChange={(e) => setGithubRepo(e.target.value)}
                    placeholder="owner/repo"
                    className="settings-input"
                  />
                </FormField>
              </div>
              {error && (
                <AlertBanner tone="danger" title="Failed to create project">
                  {error}
                </AlertBanner>
              )}
              <div className="settings-modal-actions">
                <Button type="submit" disabled={creating} loading={creating} size="sm">
                  {creating ? "Creating…" : "Create"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={closeNewProjectModal}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </Modal>

          <Card padding="sm" className="teams-filter-card">
            <div
              className={[
                "teams-filter-bar",
                viewMode === "cards" ? "teams-filter-bar--sort" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <input
                type="search"
                aria-label="Search projects"
                value={projectQuery}
                onChange={(e) => setProjectQuery(e.target.value)}
                placeholder="Search projects (name, slug, repo)..."
                className="teams-search-input"
              />
              <label className="teams-github-only-label">
                <input
                  type="checkbox"
                  checked={githubOnly}
                  onChange={(e) => setGithubOnly(e.target.checked)}
                />
                GitHub projects only
              </label>
              {viewMode === "cards" && cardsSortSelect}
              <Tabs
                value={viewMode}
                onChange={(v) => {
                  const view = v as TeamsViewMode;
                  // An explicit toggle is the sticky override: record it, apply
                  // it, and persist it. The per-team auto-default no longer
                  // overrides it (resolveInitialView honours storedView).
                  setExplicitView(view);
                  setViewMode(view);
                  storeView(view);
                }}
                tabs={[
                  { value: "table", label: "Table" },
                  { value: "cards", label: "Cards" },
                ]}
                label="View"
              />
            </div>
            <p className="teams-count-hint">
              {filteredProjects.length === 0
                ? "No projects"
                : `Showing ${(currentProjectPage - 1) * PROJECT_PAGE_SIZE + 1}-${Math.min(currentProjectPage * PROJECT_PAGE_SIZE, filteredProjects.length)} of ${filteredProjects.length}`}
            </p>
          </Card>

          {projectsLoading ? (
            viewMode === "cards" ? (
              <div
                className="projects-grid"
                role="status"
                aria-busy="true"
                aria-label="Loading projects"
              >
                {Array.from({ length: 6 }, (_, i) => (
                  <ProjectCardSkeleton key={i} />
                ))}
              </div>
            ) : (
              <SkeletonList rows={10} rowHeight="3rem" label="Loading projects" />
            )
          ) : filteredProjects.length === 0 ? (
            <EmptyState
              icon="box"
              title={projects.length === 0 ? "No projects yet." : "No projects match this filter."}
              description={
                projects.length === 0
                  ? "Create your first project to get started."
                  : "Try adjusting the search or filter."
              }
              dashed
              action={
                projects.length === 0 ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      setError(null);
                      setShowNewProject(true);
                    }}
                  >
                    + New Project
                  </Button>
                ) : undefined
              }
            />
          ) : viewMode === "cards" ? (
            <>
              <div className="projects-grid">
                {pagedProjects.map((project) => (
                  <ProjectCard
                    key={project.id}
                    project={project}
                    href={boardHref({ teamId: selectedTeam.id, projectId: project.id })}
                    onDelete={
                      !project.githubRepo
                        ? () =>
                            setDeleteTarget({ id: project.id, name: project.name })
                        : undefined
                    }
                    activeTaskCount={taskCounts[project.id]}
                  />
                ))}
              </div>
              <Pagination
                page={currentProjectPage}
                totalPages={totalProjectPages}
                onPageChange={setProjectPage}
              />
            </>
          ) : (
            <>
              <Table
                columns={columns}
                rows={pagedProjects}
                rowKey={(project) => project.id}
                rowHref={
                  selectedTeam
                    ? (project) =>
                        boardHref({ teamId: selectedTeam.id, projectId: project.id })
                    : undefined
                }
                sortKey={sortColumn}
                sortDirection={sortDirection === "asc" ? "ascending" : "descending"}
                onSortChange={handleSortChange}
                emptyLabel="No projects match the current filters."
                compactSort={compactSortSelect}
              />
              <Pagination
                page={currentProjectPage}
                totalPages={totalProjectPages}
                onPageChange={setProjectPage}
              />
            </>
          )}
        </>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete project?"
        message={
          deleteTarget
            ? `Project "${deleteTarget.name}" including boards and tasks will be permanently removed.`
            : ""
        }
        confirmLabel="Delete project"
        cancelLabel="Keep project"
        tone="danger"
        busy={deletingProject}
        onConfirm={() => void handleConfirmDeleteProject()}
        onCancel={() => {
          if (deletingProject) return;
          setDeleteTarget(null);
        }}
      />
    </PageShell>
  );
}
