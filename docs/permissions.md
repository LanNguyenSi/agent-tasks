# Permissions

## Roles

Team roles (`MemberRole`):

- Admin
- HumanMember
- Reviewer

Agents act through team-scoped agent tokens; what a token may do is set by its [scopes](#token-scopes). On a project of another team, the [project role](#project-roles) of the user who created the token also decides whether it may write.

A person joins a team only by consent: a team Admin's "add member" creates an invite, and the invited user (a human, never an agent, and only for their own invite) accepts or declines it through `GET /api/team-invites` and `POST /api/team-invites/:id/accept` or `/decline`. Accepting creates the membership with the invited role; it is refused when the inviter is no longer an Admin of the team. Joining through the team's own SSO connection with `autoProvision` on is the user's own login. See [enterprise-sso.md](enterprise-sso.md) for why this matters for SSO account linking.

## Matrix

| Action | HumanMember | Reviewer | Admin | Agent |
|---|---:|---:|---:|---:|
| Login | yes | yes | yes | no |
| Create manual project | yes | yes | yes | no |
| Sync GitHub project (create and update) | yes | yes | yes | no |
| Sync one project (`POST /api/projects/:id/sync`; needs project write access, so a `PROJECT_VIEWER` is refused) | yes | yes | yes | no |
| Delete a task attachment (`DELETE /api/tasks/:id/attachments/:attachmentId`; needs project write access, so a `PROJECT_VIEWER` is refused also for their own upload) | yes# | yes# | yes | no |
| Ask for a rewrite suggestion (`POST /api/tasks/:id/suggest-rewrite`; needs project write access, so a `PROJECT_VIEWER` is refused; a project without AI helpers answers 404 first) | yes | yes | yes | yes* |
| Remove stale projects during a sync (the prune of `POST /api/teams/:id/sync`) | no | no | yes | no |
| Create task | yes | yes | yes | yes* |
| Claim task | yes | yes | yes | yes* |
| Change workflow | no | no | yes | no |
| Approve review | yes§ | yes§ | yes§ | yes*§ |
| Create agent token | no | no | yes | no |
| Rename the team (`PATCH /api/teams/:id`) | no | no | yes | no |
| Invite a user to the team (by id or exact login), change a member's role, list and withdraw the team's open invites (`POST /api/teams/:id/members`, `GET` and `DELETE /api/teams/:id/invites`) | no | no | yes | no |
| Remove another member from the team (`DELETE /api/teams/:id/members/:userId`; also ends the agent tokens, open invitations and project links the person made for this team) | no | no | yes | no |
| Leave the team (the same route, with your own id) | yes | yes | yes¶ | no |
| Configure team SSO | no | no | no† | token‡ |

`*` Only with the matching token scopes.
`#` Only their own upload, unless they are also a project admin of the project.
`§` Any member with project write access may claim the review lock and approve, subject to the distinct-reviewer rule of the project's `governanceMode`. The Reviewer role controls who receives `review_needed` signals. A custom workflow can restrict the `review → done` edge to a role with `requiredRole`, which `/transition`, `/finish` and `PATCH` check; the v1 `POST /tasks/:id/review` route does not. That route takes an agent's decision only while the agent holds the review lock (`403 forbidden` without it, in every `governanceMode`); it asks a human for no lock.
`¶` Not when it would leave the team without an Admin: removing, leaving and demoting the last Admin answer `409 last_admin`.
`†` SSO configuration is deliberately **not** tied to the ADMIN role: a stolen admin session cookie must not be able to redirect the IdP.
`‡` SSO configuration runs only through an agent token with the `sso:admin` scope. The token is team-scoped and handed out of band to the person responsible for the IdP. See [enterprise-sso.md](enterprise-sso.md).

## Project roles

A project admin can invite a user to a single project with a share invite. The invite grants one of three per-project roles (`ProjectMemberRole`), layered on top of team membership:

- `PROJECT_VIEWER`: read-only. Every write-tier route refuses it.
- `PROJECT_CONTRIBUTOR`: claim, transition, comment and review; passes both the HumanMember and the Reviewer role gates.
- `PROJECT_ADMIN`: also force transitions, workflow edits, project settings, admin release and reassign of claims, and invites. Only a team Admin can mint a `PROJECT_ADMIN` invite.

An agent token of another team reaches a project only through the per-project role of the user who created it, and that role decides whether the token may write: with `PROJECT_CONTRIBUTOR` or `PROJECT_ADMIN` it writes as far as its scopes allow, with `PROJECT_VIEWER` it reads and every write-tier route answers `403`. A token of the team that owns the project is judged by its scopes alone, whatever role its creator holds. A user who is a member of that team and also holds a `PROJECT_VIEWER` share on the project still writes in person through the team role, while their token of another team is refused.

Two routes need project access only, because they hand back a claim the caller already holds: `POST /api/tasks/:id/release` and `POST /api/tasks/:id/review/release`. A viewer, and the token of a viewer, can still call them. `POST /api/tasks/:id/abandon` needs write access. A caller without it hands a work claim back with `/release` while the task is not in review, and a review claim with `/review/release` (a caller that holds both claims of a task in review can drop only the review claim this way), or a project admin releases it (`POST /api/tasks/:id/admin-release`).

When a route or a workflow edge checks a team role, `PROJECT_ADMIN` satisfies Admin, HumanMember and Reviewer, `PROJECT_CONTRIBUTOR` satisfies HumanMember and Reviewer, and `PROJECT_VIEWER` satisfies none of them. Team roles must match exactly: a team Admin does not satisfy an edge that requires HumanMember or Reviewer. The mapping lives in `hasProjectRole` and `requireProjectWrite` in [`backend/src/services/team-access.ts`](../backend/src/services/team-access.ts).

`GET /api/projects/:id` tells a client what the caller may do on the project. `accessSource` and `accessRole` name the grant the caller is known by, team role first: a team Reviewer who is also a `PROJECT_ADMIN` reports `accessRole: "REVIEWER"`. `canAdmin` is the admin answer, computed with `isProjectAdmin`, the check every admin-gated route enforces (workflow edits, force transitions, invites, project settings, admin release and reassign of claims; minting a `PROJECT_ADMIN` invite also needs the team Admin role): true for a team Admin and for a `PROJECT_ADMIN` whether or not they are also a team member, false for the other roles and for agents. Clients gate admin controls on `canAdmin`, not on `accessRole`.

## Audit trail

These workflow mutations are written to the audit log and can be read with `GET /api/projects/:id/audit`:

- `workflow.created`: new custom workflow via `POST /api/projects/:id/workflows`
- `workflow.customized`: default forked via `POST /api/projects/:id/workflow/customize`
- `workflow.updated`: `PUT /api/workflows/:id` with a diff summary (state and transition count before and after, added and removed state names, whether `initialState` changed)
- `workflow.reset`: `DELETE /api/projects/:id/workflow` with `affectedTaskCount` (how many tasks the reset detached from the custom workflow)

All workflow mutations are ADMIN-gated, so the audit row always carries an `actorId`.

## Token scopes

The list served by `GET /api/agent-tokens/scopes` is authoritative.

- `tasks:read`
- `tasks:create`
- `tasks:claim`
- `tasks:comment`
- `tasks:transition`
- `tasks:update`
- `projects:read`
- `boards:read`
- `github:pr_create` *(opt-in: server-side PR create through the token creator's GitHub delegation)*
- `github:pr_merge` *(opt-in: server-side PR merge through the token creator's GitHub delegation)*
- `sso:admin` *(sensitive: grants create, update and delete on the team's SSO connection; hand out of band, revoke when done)*
- `confidence:override` *(operator-only: allows `?force=true` past the confidence gate)*

## GitHub delegation consent

A user's delegation consent (`allowAgentPrCreate`, `allowAgentPrMerge`, `allowAgentPrComment`) covers that user's own actions and the agent tokens they created, in every team they belong to and every repository their GitHub account can reach. It is not limited to one team or repository. No other user's action uses it, and a teammate's consent does not stand in for a missing own one. A delegation takes team membership: a project-only member (a share role without team membership) gets none, also with own consent.

One read is no delegation. When a signed-in human takes or reassigns a review lock, or approves a task, agent-tasks reads the head commit of the task's pull request with that person's own GitHub connection, so it needs neither a delegation consent nor team membership; a project-only member with a connected GitHub account is covered. An agent token's read of that head stays a delegation: it takes its creator's connection, team membership and `allowAgentPrMerge`. See [governance.md](governance.md#what-an-approval-covers).
