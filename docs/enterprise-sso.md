# Enterprise SSO (OIDC)

agent-tasks supports team-scoped Enterprise Single Sign-On via **OpenID Connect**
as an alternative to email/password or GitHub login. Each team can connect its
own identity provider (Okta, Azure AD, Google Workspace, Auth0, Keycloak, and
others). Users whose email domain matches the team's SSO connection are offered
a one-click login on the auth page and auto-provisioned into the team on first
login. A person who already has an agent-tasks account (GitHub or password
login) and is matched only by email is not joined by SSO: a team admin must
add that account to the team before its first SSO login, otherwise the login
is refused with `not_provisioned` (rules 1 and 4 below give the full rule).

SSO is additive — existing email/password and GitHub login paths continue to
work, and a user can log in to the same underlying account via any configured
method once the methods are linked to it. SSO links by verified e-mail under the
rules below; a GitHub login never links by e-mail (a user connects GitHub from a
signed-in session, "Connect GitHub" in the settings).

`ALLOW_REGISTRATION=false` also stops SSO from creating users: a login that
would create one ends on `/auth/error?reason=registration_closed` and writes
nothing. With `autoProvision` off SSO creates no user anyway and the login ends
on `not_provisioned`. Existing users, and team members
linked by verified e-mail, still sign in, see
[self-hosting.md](self-hosting.md#closing-registration).

## How it works

```
┌──────────┐   1. enter work email   ┌────────────┐
│ end user │ ─────────────────────▶ │ /auth page │
└──────────┘                         └─────┬──────┘
      ▲                                    │ 2. domain → IdP lookup
      │                                    ▼
      │                            ┌──────────────────┐
      │        3. redirect         │ /api/auth/sso/:s │
      │  ◀──────────────────────── │   (OIDC start)   │
      │                            └──────────────────┘
      │
      ▼
┌─────────────┐  4. OIDC authorize code flow (PKCE, nonce)
│ company IdP │ ──────────────────────────────────────────┐
└─────────────┘                                           │
                                                          ▼
                                              ┌───────────────────────────┐
                                              │ /api/auth/sso/:s/callback │
                                              │ verify id_token           │
                                              │ upsert user+identity      │
                                              │ auto-join team            │
                                              │ set session cookie        │
                                              └───────────────────────────┘
```

The OIDC client is dependency-free and uses WebCrypto for JWKS verification
(RS256 and ES256). PKCE (S256) is mandatory. ID tokens are validated against
the configured issuer, audience, expiry, and the nonce cookie set at
authorize-time.

## Security model

SSO configuration is **deliberately not protected by the normal team ADMIN
role or session cookies**. The motivation: the team ADMIN role is often
granted liberally for project-management needs, and a stolen browser session
should not be enough to repoint a team's IdP (which would let an attacker
redirect all logins to a provider they control).

Instead, SSO admin endpoints require an **API token with the `sso:admin`
scope**:

- Tokens are team-scoped — a token for team A cannot configure team B, even
  with the scope present. The backend enforces `token.teamId === urlTeamId`.
- Tokens carry their own revocation and rotation through the existing
  `/settings/team` (API Tokens) UI.
- The session-based `authMiddleware` explicitly does **not** run for
  `/api/teams/:teamId/sso`, so only the scope-aware guard applies.

A typical rollout:

1. Team admin generates an API token with scope `sso:admin` under
   Team settings → API Tokens.
2. Token is handed **out-of-band** (password manager, secure channel) to
   whoever owns IdP configuration — this is usually not the same person.
3. That person opens `/settings/team/sso`, pastes the token, configures the IdP,
   verifies login.
4. Token is revoked once setup is done. A new token can be minted when the
   config next needs to change.

### What stops account takeover

Three checks protect against the most common IdP-linked-account attacks:

1. **Email-verified requirement for linking.** `upsertUserFromOidc` will only
   link an SSO login to an existing local/GitHub user when the IdP asserts
   `email_verified=true`, the email's domain is one the SSO connection has
   explicitly claimed **and** the user is already a member of the
   connection's team (any role, with `autoProvision` on or off). A login
   that matches an existing user by email but not by identity, and whose
   user is not a member of the team, is refused with
   `/auth/error?reason=not_provisioned`: no session, no identity row, no
   profile update and no membership are written, and one
   `user.sso_email_link_refused` audit event records the user, team and
   connection ids (never the email or the `sub`). This stops a team that
   claimed a domain from linking users it has not added to the team. A team
   `ADMIN` cannot add an existing user on their own: `POST /api/teams/:id/members`
   only creates an invite for a user who is not a member yet, and the
   membership exists once that user accepts it (see the paragraph on team
   membership consent after rule 4), so a user who never accepted, or
   declined, stays unlinkable through the team. The check is still not a proof of
   ownership of the account: a user who accepted an invite from a team that
   controls the IdP and the domain claim can be linked by that team (see the
   residuals below).
2. **Domain uniqueness across teams.** A domain can only be claimed by one
   SSO connection. Public free-mail domains (`gmail.com`, `outlook.com`, and
   a few others) are blocked outright. This prevents one team from silently
   auto-joining users from another team.
3. **An identity is bound to its issuer.** An OIDC `sub` is only unique
   within one issuer, so an existing identity row (looked up by
   `provider=oidc` and `sub`) is only used when the connection it is bound
   to has the same issuer as the connection the login comes through.
   Issuers are compared as exact strings after removing trailing slashes. A
   login through a connection with another issuer, or for an identity whose
   bound connection is unset or was deleted, is refused with
   `/auth/error?reason=sso_identity_conflict`: no session is issued, the
   identity is not rebound, the profile is not updated and no team
   membership is added. The backend logs a warning with the identity row id
   and both connection ids, never the `sub`. The same issuer through another
   team's connection signs in as before (the identity is rebound to that
   connection and the user joins that team, subject to rule 4). When a
   connection's issuer is changed, every identity bound to that connection
   is unbound in the same transaction, so the new IdP cannot reuse those
   `sub` values; the affected users are refused until an operator rebinds
   them (see below). The same happens when a `PUT` saves over a connection
   row it did not see when it started (two concurrent `PUT`s creating the
   team's first connection): it cannot compare issuers, so it unbinds. The
   lockout reaches further than that one team: an identity is a single row
   per `sub`, bound to the connection of the user's last SSO login, so an
   issuer change or a delete of that one connection locks the user out of
   SSO through every team on that issuer.

   A login decides and writes in one database transaction and reads every
   input of that decision under a row lock there, connections before the
   identity: its own connection (issuer, `autoProvision`, claimed domains;
   the login fails with `sso_failed` when the issuer is no longer the one
   the ID token was verified against, or the row is gone), then the
   connection the identity is bound to, then the identity row, which must
   still be bound to the connection that was just locked. If the identity
   was unbound, rebound or created by someone else in between, the attempt
   is rolled back and run once more against the new state. One case is not
   retried: two first logins for a new `sub` that would also create the
   same login name (the same user signing in twice in parallel). The second
   fails on the unique login name before it reaches the identity and ends
   in `sso_failed` with nothing written; the next attempt signs in. `PUT`
   locks the connection row before it compares issuers and saves, and a
   `DELETE` waits for a row that a login holds, so an issuer change or a
   delete of either connection takes effect entirely before a login reads
   or entirely after it committed, and the unbind of an issuer change then
   covers what that login wrote. This also holds for a login through one
   connection while the connection the identity is bound to changes its
   issuer.
4. **No team join without auto-provisioning.** With `autoProvision=false`,
   an SSO login only succeeds for a user who is already a member of the
   connection's team, also when the identity or a verified email matches;
   anyone else gets `not_provisioned` (no session, no membership, the
   identity is not rebound). Such a login never writes a membership row, so
   a member who is removed while their login runs is not added back (this
   holds only with `autoProvision` off: with `autoProvision` on, a login
   that matched the user by email or identity upserts the membership at the
   end, so a member removed in that window comes back as `HUMAN_MEMBER`),
   and `autoProvision` is the value stored when the login takes its lock,
   not the one the callback read earlier. With `autoProvision=true` a user
   who is not yet a member joins as `HUMAN_MEMBER`, unless an existing
   account is matched only by its email (rule 1: that account must already
   be a member); an existing role is kept.

Residual, domain claims: a domain claim carries no proof of DNS ownership
(there is no TXT record check), so a team can still claim a domain it does
not own as long as no other connection holds it. That team can route
`GET /auth/sso/discover` for the domain to its own IdP, and, with
`autoProvision` on, provision new users with an address on that domain
(not with `ALLOW_REGISTRATION=false`). With `autoProvision` on, the answers
also tell that team which addresses on the domain have an account: an
existing account outside the team ends on `not_provisioned`, an unknown
address signs in as a new user or, on a closed instance, ends on
`registration_closed`.

Team membership consent: a user becomes a member only by accepting an invite. `POST /api/teams/:id/members` (team
`ADMIN` only) no longer adds a user who is not a member: it creates, or
renews, one open invite per team and user (`201 { invite }`, seven days, the
invited role) and writes no `TeamMember` row. The invited user lists their
invites (`GET /api/team-invites`) and accepts or declines them
(`POST /api/team-invites/:id/accept` and `/decline`, humans only, only their
own; a request with the session cookie, no Bearer credential and an `Origin`
header that is not in `CORS_ORIGINS`, `null` included, is refused with `403`
(a Bearer request is not checked for its `Origin`), so a page on a same-site sibling origin cannot
answer an invite for a signed-in user); accepting creates the membership with the invited role and consumes the
invite in one transaction. An invite that is unknown, someone else's, expired,
withdrawn or already used answers the same `404`, and so does one whose
inviter is no longer an admin of the team when it is accepted. Team admins
list and withdraw the open invites of their team (a repeated invite renews the
invite under a new id, so an accept aimed at the old id never grants a role
that was not shown)
(`GET /api/teams/:id/invites`, `DELETE /api/teams/:id/invites/:inviteId`). For
a user who already is a member the same route changes the role at once (`201 {
member }`): that user agreed to the team already. Every step writes an audit
event (`team.invite_created`, `team.invite_accepted`, `team.invite_declined`,
`team.invite_revoked`, `team.member_role_changed`). So the chain "claim a
domain, add a victim by id, sign in through the team's IdP with the victim's
verified email" no longer links the victim's account, neither while the
invite is open nor after it was declined; the SSO link rule itself is
unchanged and still needs a membership.

Residual, memberships from before this change: they were created by the old
route without asking the user and they stay. A team `ADMIN` who controls the IdP
and a claimed domain can link any such member by email. Review who is a member
of a team with an SSO connection and remove the ones that should not be (a team
admin does this in the Members section of the team settings or with
`DELETE /api/teams/:id/members/:userId`, which also revokes the agent tokens
the person created for the team and releases their claims). A removed person
who signs in through the team's SSO with `autoProvision` on is added again as
`HUMAN_MEMBER` at that login: switch `autoProvision` off first when the removal
should hold.

Residual, consent to a hostile team: a user who accepts an invite from a team
that controls an IdP and a claimed domain can then be linked by that team by
email. A domain claim has no ownership proof (see "Residual, domain claims"),
and the invite shows the team name and slug and the inviter (the card also says that
a team with its own single sign-on can sign you in through it once you are a member).

Residual, an address on a claimed domain: the SSO login of a team that claimed
a domain can create a user with an address on that domain (`autoProvision`),
whoever owns that address. A GitHub sign-in no longer adopts such a row: a
GitHub login that no user is tied to never links to a user by e-mail, whether
the row came from SSO or from a password registration and whether registration is
open (`backend/src/services/user.ts`). It creates nothing, changes nothing and
issues no session; the callback ends on `/auth/error?reason=github_not_linked`
and `POST /api/auth/register-from-project-pilot` answers `409 github_not_linked`.
Each refusal writes a `user.github_email_link_refused` audit event with the
holder's user id and no address. A user links GitHub to an account from a
signed-in session (`GET /api/auth/github/connect`), and a user whose GitHub id
is already linked signs in, with one rule for the address: the e-mail GitHub
reports only fills an account that has none (and only when no other user holds
it), and never replaces an address the account has, because password login and
the SSO link by e-mail depend on that address. This route does not involve an invite and
is not changed by the consent rule; the missing ownership proof for a claimed
domain is what still lets a team create the row.

Two points remain. First, an address held by someone else blocks the GitHub
login of its real owner until an admin steps in: the owner cannot link by
e-mail. What the operator has to do depends on the holder. A password account
signs in with the address, so changing it changes how that person signs in. An
SSO holder's next SSO login takes the address back: it writes it to the existing
account or, after that account or its IdP identity was removed, creates or links
a user with it while `autoProvision` is on and the team claims the domain. So
free the address (in the database) and have the owner sign in with GitHub before
the holder's next SSO login. Second, accounts that GitHub was linked to by e-mail before this
change stay linked, and so does the team's IdP identity on them; review the
users of a team that claimed a domain and unlink by hand what should not be
there.

Residual, no consent for SSO provisioning: `autoProvision` still adds a user
who signs in through the team's own IdP as `HUMAN_MEMBER`; that is the user's
own login, not an admin adding someone.

Residual, identities: identities are keyed by `sub` alone. The first connection that
asserts a `sub` that has never been seen claims it, so an IdP of another
issuer can pre-claim a `sub` before its real owner first signs in, and the
real owner is then refused with `sso_identity_conflict`. Keying identities by
issuer and `sub` would close this and needs a schema change.

**Rebinding a locked-out identity by hand.** Check which IdP the user
really belongs to, then point the row at a connection of that issuer:

```sql
UPDATE user_identities
SET "ssoConnectionId" = '<id of a connection with the right issuer>'
WHERE provider = 'oidc' AND "providerUserId" = '<sub>';
```

Rows that would currently be refused (unset or deleted connection):

```sql
SELECT ui.id, ui."userId", ui."ssoConnectionId"
FROM user_identities ui
LEFT JOIN sso_connections sc ON sc.id = ui."ssoConnectionId"
WHERE ui.provider = 'oidc' AND (ui."ssoConnectionId" IS NULL OR sc.id IS NULL);
```

### What's *not* enforced

- **SSO enforcement.** SSO is additive, not mandatory. A user who knows
  their password (or GitHub login) can still sign in without SSO, even if
  their team has SSO configured. If you want SSO to be the only permitted
  method, that's a separate enforcement feature that doesn't ship today.
- **Project-level ACLs.** Team membership is all-or-nothing: every member
  sees every project and task in the team. SSO doesn't change this — users
  auto-provisioned via SSO land as `HUMAN_MEMBER` with full team visibility.
  If that's too permissive, set `autoProvision=false` on the connection and
  admit users manually.

## Configuration

### Backend environment

| Variable             | Required          | Description |
| -------------------- | ----------------- | ----------- |
| `SSO_ENCRYPTION_KEY` | For any SSO usage | 32 bytes, hex (64 chars) or base64. AES-256-GCM key used to encrypt OIDC client secrets at rest. The backend refuses to accept new connections until this is set. |
| `BACKEND_URL`        | For any SSO usage | Public URL of the backend, used to build the OIDC redirect URI. The prod compose defaults it to `https://$APP_DOMAIN`. Must match what you register in the IdP. |

Generate a key:

```sh
openssl rand -hex 32
```

### Prisma

Two new tables ship with this feature:

- `sso_connections` — one row per team, stores issuer, client ID, encrypted
  client secret, claimed email domains, auto-provision flag.
- `user_identities` — federated identity rows (`provider`,
  `providerUserId`) that link back to a `User`. This decouples identity
  from the `User.githubId` column and allows multiple providers per user.

Apply with `prisma db push` or a migration on deploy.

### IdP setup

In your IdP (Okta, Azure AD, etc.), create an OIDC app with:

- **Grant type**: Authorization Code with PKCE
- **Redirect URI**: `$BACKEND_URL/api/auth/sso/<team-slug>/callback`
- **Scopes**: `openid`, `email`, `profile`
- **Token endpoint auth**: `client_secret_post`
- **Sign-in initiated by**: user (the frontend always starts the flow)

Copy the client ID and client secret. You'll paste them into the
`/settings/team/sso` page.

### In agent-tasks

1. **Generate an SSO admin token.** Team settings → API Tokens → Create custom token →
   select the `sso:admin` scope. Copy the token.
2. **Open `/settings/team/sso`**, paste the token, click "Unlock SSO settings".
3. Fill in the form:
   - **Display name** — shown on the login page (e.g. "Acme Okta").
   - **Issuer URL** — the OIDC issuer, without `/.well-known/...`. agent-tasks
     fetches the discovery document and rejects the save if it doesn't
     respond. The issuer must be an `https` URL on a public address: see
     [Outbound requests](#outbound-requests-and-the-public-address-rule).
   - **Client ID** / **Client secret** — from the IdP.
   - **Email domains** — comma- or space-separated list of registrable
     domains. Used for login-page discovery and account-linking trust.
   - **Auto-provision new users on first login** — if off, only users who
     already exist in the team can log in via SSO. New SSO logins get a
     `not_provisioned` error.
   - **Enabled** — turn the connection off without deleting it.
4. Click **Create connection** (or **Update connection** when editing). The backend re-verifies discovery before
   saving.
5. **Test the login.** Log out, go to `/auth`, enter your work email, and
   blur the email field. A "Continue with &lt;IdP&gt;" button should appear.

## Outbound requests and the public address rule

The backend makes three kinds of server-side requests to the IdP: the
discovery document (`<issuer>/.well-known/openid-configuration`), the JWKS
(`jwks_uri`) and the token exchange (`token_endpoint`). The last two URLs come
from the discovery document, so the IdP controls them. All three are held to
the same rule:

- The URL must use `https`.
- The host must not be, or resolve to, a private, loopback, link-local
  (including the cloud metadata address), carrier-grade NAT, documentation,
  multicast or reserved address, and must not be `localhost` or a `.localhost`
  name. Every address a name resolves to is checked when the connection is
  made, so one private address in an otherwise public answer refuses the whole
  name. IP literals in any spelling (decimal, hex, octal, IPv4-mapped IPv6) are
  checked as the address they denote.
- Redirects are not followed; a redirecting endpoint is an error.
- A request is cut off after 10 seconds, and a response larger than 1 MiB is
  refused.

A refused issuer answers `400 invalid_issuer` with `OIDC discovery failed:
issuer URL must be a public https address`; the response never names the
address a host resolved to. An IdP whose discovery document advertises a
`jwks_uri` or `token_endpoint` that breaks the rule fails with `the identity
provider advertises an endpoint that is not a public https address`. An IdP
that is only reachable on a private network (for example a self-hosted
Keycloak on an internal address) cannot be used with SSO: there is no
allowlist for private IdPs. These requests also do not use a proxy from the
environment (`HTTP_PROXY`, `HTTPS_PROXY`, `NODE_USE_ENV_PROXY`); the backend
must reach the IdP directly.

## API reference

All SSO admin endpoints require `Authorization: Bearer <api-token>` with
the `sso:admin` scope, **not** a session cookie.

| Method | Path | Description |
| ------ | ---- | ----------- |
| `GET`  | `/api/sso/whoami` | Returns the team the token belongs to and the current connection (or `null`). Used by the `/settings/team/sso` page to resolve the team without an out-of-band team ID. |
| `GET`  | `/api/teams/:teamId/sso` | Current SSO connection for the team. `clientSecretEnc` is never returned. |
| `PUT`  | `/api/teams/:teamId/sso` | Create or update. Fails with `400` if OIDC discovery fails (including an issuer that is not an `https` URL on a public address) or the domain is a blocked public-mail provider, and with `409` if a claimed domain is already owned by another team. |
| `DELETE` | `/api/teams/:teamId/sso` | Remove the connection. Existing sessions for SSO-provisioned users are not invalidated. The identities bound to the connection keep pointing at the deleted row, so a later SSO login for them is refused with `sso_identity_conflict`, also after the connection is recreated with the same issuer (the new row has a new id). To change the client ID or secret, use `PUT`, not delete and recreate; after a recreate, rebind the identities by hand (see "What stops account takeover"). |

Login-flow endpoints are public:

| Method | Path | Description |
| ------ | ---- | ----------- |
| `GET` | `/api/auth/sso/discover?email=...` | Returns the matching team's login URL if an enabled SSO connection claims the email domain, else `null`. |
| `GET` | `/api/auth/sso/:teamSlug` | Start the OIDC authorize flow (redirects to the IdP). An optional `?redirect=` deep-link target (`/invite/...` or `/projects/<id>...`, validated again here) is kept in the short-lived `sso_redirect` cookie, and the callback sends the user there instead of `/home`; a missing or invalid target means `/home`. |
| `GET` | `/api/auth/sso/:teamSlug/callback` | IdP callback. Validates state, nonce, PKCE verifier, ID token signature, issuer, audience, and expiry, then upserts the user and issues a session cookie. |

## Troubleshooting

| Symptom | Likely cause |
| ------- | ------------ |
| PUT returns `503 SSO_ENCRYPTION_KEY must be set` | The env var is missing on the backend. Set a 32-byte key and restart. |
| PUT returns `400 OIDC discovery failed: ...` | The issuer URL doesn't serve `/.well-known/openid-configuration`, or the discovery document's `issuer` field doesn't match the URL you entered. Double-check trailing slashes. |
| PUT returns `400 OIDC discovery failed: issuer URL must be a public https address` | The issuer is not an `https` URL, or its host is (or resolves to) a private, loopback, link-local or `localhost` address. Use the IdP's public `https` issuer URL. |
| PUT or login fails with `the identity provider advertises an endpoint that is not a public https address` | The discovery document names a `jwks_uri` or `token_endpoint` that is `http` or on a non-public address. Fix it on the IdP side. |
| PUT returns `409 Domain(s) already claimed by another team` | Another team has already configured an SSO connection that lists the same domain. Domains are unique across the installation. |
| PUT returns `400 Domain ... is a public mail provider` | `gmail.com`, `outlook.com`, etc. cannot be claimed. Use your company's own domain. |
| Login redirect lands on `/auth/error?reason=sso_unavailable` | OIDC discovery failed at login time (network, IdP outage). Check backend logs for the sanitized error message. |
| Login redirect lands on `/auth/error?reason=state_mismatch` | State/nonce cookies were dropped or tampered with. Usually means a cross-origin cookie issue — verify `BACKEND_URL` matches the origin serving the backend. |
| Login redirect lands on `/auth/error?reason=not_provisioned` | The SSO connection has `autoProvision=false` and the user isn't already a member of the team (also when the user already has an SSO identity or a matching account), or the login matched an existing account only by its verified, claimed email and that account is not a member of the team (with `autoProvision` on or off; a `user.sso_email_link_refused` audit event is written). Have a team admin invite them (`POST /api/teams/:id/members`) and accept the invite first. |
| Login redirect lands on `/auth/error?reason=registration_closed` | The instance has `ALLOW_REGISTRATION=false` and the login found no account to sign in to. Either the person has none: reopen registration for their first login, see [self-hosting.md](self-hosting.md#closing-registration). Or they have one that could not be matched, because the IdP sent no email or no `email_verified=true`, or the email's domain is not claimed by the connection: fix that and keep registration closed, since reopening would give them a second account. |
| Login redirect lands on `/auth/error?reason=sso_identity_conflict` | The IdP's `sub` already belongs to an identity minted by a connection with a different issuer, or the identity's connection is unset, was deleted (also deleted and recreated) or changed its issuer. The login is refused on purpose (see "What stops account takeover"); an operator rebinds the identity row by hand. |
| Login redirect lands on `/auth/error?reason=sso_failed` | Generic fall-through; check backend logs. ID token verification failures (bad signature, wrong audience, expired, nonce mismatch) land here, and so does a login that was in flight while its connection's issuer was changed or the connection was deleted (`SSO connection changed during login`), and the second of two parallel first logins of one new user (unique constraint on the login name); the user starts the login again. |
| Login redirect lands on `/auth/error?reason=bad_request` | The callback arrived without a `code`, or without the transient state/nonce/PKCE cookies. Usually a cookie that was blocked or expired (the cookies live 10 minutes), or the callback URL was opened directly. |
| Login redirect lands on `/auth/error?reason=sso_not_configured` | The connection was disabled or deleted between the login redirect and the callback. |
| Login redirect lands on `/auth/error?reason=access_denied` (or another OAuth code) | The IdP sent back an `error` instead of a `code`. The callback forwards the value after reducing it to `[A-Za-z0-9_-]` (40 characters at most); the error page has its own message for `access_denied`, `server_error`, `temporarily_unavailable`, `login_required`, `consent_required` and `interaction_required`, and a generic one for any other code. |

The GitHub OAuth callback also sends `reason=github_not_linked`: the GitHub account reported an e-mail that an existing user holds and no user is tied to that GitHub id. The page says to sign in with the earlier method and connect GitHub in the settings; it names neither the e-mail nor the kind of account.

A connect from the settings sends `reason=github_linked_elsewhere` when the GitHub account is already connected to a different user, whether the check saw it or the unique index on the GitHub id refused the write after the check (any other database error stays `callback_failed`). Nothing is stored. The page says the account belongs to a different user here, that using it means signing out and signing in with it, and that trying again will not help; its button is "Back to settings" (`/settings`) instead of "Try again", because the person is already signed in, and names neither the other user nor an address. There is no way to disconnect GitHub from an account in the product, so the page offers none. The refusal is logged at `warn` without the GitHub login, token, e-mail or user id.

The error page reads one query parameter, `reason`, for the SSO callback and the GitHub OAuth callback alike. Each known code has a user-facing message (`frontend/src/app/auth/error/messages.ts`); an unknown or malformed code shows the generic "Something went wrong during authentication" text, and only a code made of letters, digits, `_` and `-` (40 characters at most) is shown as the "Reference".

## Rotating or removing SSO

- **Rotate client secret**: paste a new secret into the form and save. The
  old secret is overwritten; there is no dual-secret window, so rotate during
  low-traffic hours.
- **Change issuer**: update the issuer URL; the backend invalidates both the
  old and new issuer's discovery cache on save, and unbinds every SSO
  identity bound to the connection (a trailing slash alone is not a
  change). Those users are refused with `sso_identity_conflict` until an
  operator rebinds them.
- **Disable temporarily**: toggle the **Enabled** checkbox. The connection
  row stays intact; login attempts return 404 and the discovery endpoint
  stops matching.
- **Delete**: removes the row entirely. Users who were auto-provisioned via
  SSO are *not* removed from the team and can continue to log in via other
  methods if they have them set. Their SSO identities stay bound to the
  deleted row and are refused with `sso_identity_conflict`, also after a
  recreate with the same issuer; change client ID or secret with `PUT`
  instead.
