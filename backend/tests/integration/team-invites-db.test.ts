/**
 * Team membership by consent, against a real Postgres and the real app (the
 * actor comes from authMiddleware through a session token, so a missing auth
 * mount for /api/team-invites shows up here too). A new file because no
 * existing integration suite drives the team routes through createApp().
 */
import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppVariables } from "../../src/types/hono.js";
import { groundingPostgres } from "../helpers/grounding-postgres.js";

const shared = vi.hoisted(() => ({ db: undefined as PrismaClient | undefined }));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: new Proxy({}, {
    get: (_target, key) => {
      if (!shared.db) throw new Error("test database not connected");
      const value = Reflect.get(shared.db, key);
      return typeof value === "function" ? value.bind(shared.db) : value;
    },
  }),
}));
// GitHub is the outer boundary of the team sync: the list of repositories is given, the rest is real.
const gh = vi.hoisted(() => ({ listUserRepos: vi.fn() }));
vi.mock("../../src/services/github-sync.js", async (original) => ({
  ...(await original<typeof import("../../src/services/github-sync.js")>()),
  listUserRepos: gh.listUserRepos,
}));
const SECRET = "test-secret-which-is-long-enough-1234";
vi.mock("../../src/config/index.js", () => ({ config: { NODE_ENV: "test", SESSION_SECRET: "test-secret-which-is-long-enough-1234", TRUSTED_PROXY_HOPS: 0 } }));

import { createApp } from "../../src/app.js";
import { createSessionToken } from "../../src/services/session.js";
import { createProjectAsMember } from "../../src/services/member-project-create.js";
import { removeTeamMember } from "../../src/services/team-member-removal.js";
import { sweepOrphanedClaims } from "../../src/services/orphaned-claim-sweep.js";

let store: Awaited<ReturnType<typeof groundingPostgres>> | undefined;
let app: Hono<{ Variables: AppVariables }>;
let db: PrismaClient;

beforeAll(async () => {
  store = await groundingPostgres();
  // A pool of its own: the race tests need statements that really run at the
  // same time, which the helper's single-connection client would serialize.
  db = store.connect(10);
  shared.db = db;
  app = createApp("http://localhost:3000");
}, 60_000);
afterAll(async () => { if (store) await store.close(); });

const U = () => randomUUID().slice(0, 8);

interface Person { id: string; token: string; login: string }

async function person(name = "user"): Promise<Person> {
  const login = `${name}-${U()}`;
  const user = await db.user.create({ data: { login, name: `Name ${login}` } });
  return { id: user.id, login, token: await createSessionToken(user.id, 0, SECRET) };
}

async function team(admin: Person, extra: { id: string; role: "ADMIN" | "HUMAN_MEMBER" | "REVIEWER" }[] = []) {
  const id = randomUUID();
  await db.team.create({ data: { id, name: `Team ${id.slice(0, 6)}`, slug: id } });
  await db.teamMember.create({ data: { teamId: id, userId: admin.id, role: "ADMIN" } });
  for (const m of extra) await db.teamMember.create({ data: { teamId: id, userId: m.id, role: m.role } });
  return id;
}

function call(
  who: Person | "anonymous" | { agent: string },
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (who !== "anonymous") headers.authorization = `Bearer ${"agent" in who ? who.agent : who.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.request(path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The same request as the browser sends it: the session as a cookie, no Authorization header. */
const callByCookie = (who: Person, method: string, path: string, origin: string) =>
  call("anonymous", method, path, undefined, { cookie: `session=${who.token}`, origin });

const invite = (admin: Person, teamId: string, userId: string, role?: string) =>
  call(admin, "POST", `/api/teams/${teamId}/members`, { userId, ...(role ? { role } : {}) });

async function audit(action: string, teamId: string) {
  return db.auditLog.findMany({ where: { action, payload: { path: ["teamId"], equals: teamId } } });
}

const members = (teamId: string) => db.teamMember.findMany({ where: { teamId } });

async function agentFor(admin: Person, teamId: string): Promise<{ agent: string }> {
  const raw = `team-invite-agent-${randomUUID()}`;
  await db.agentToken.create({
    data: { teamId, createdById: admin.id, name: "agent", tokenHash: createHash("sha256").update(raw).digest("hex"), scopes: [] },
  });
  return { agent: raw };
}

describe("POST /teams/:id/members", () => {
  it("invites a user who is not a member: 201 {invite}, no TeamMember row, one audit event", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);

    const res = await invite(admin, teamId, target.id, "REVIEWER");

    expect(res.status).toBe(201);
    const body = (await res.json()) as { invite: { id: string; teamId: string; userId: string; role: string; invitedById: string }; member?: unknown };
    expect(body.member).toBeUndefined();
    expect(body.invite).toMatchObject({ teamId, userId: target.id, role: "REVIEWER", invitedById: admin.id });
    expect((await members(teamId)).map((m) => m.userId)).toEqual([admin.id]);
    // Valid for seven days from now (a minute of slack for the test's own time).
    const lifetimeMs = new Date((await db.teamInvite.findUniqueOrThrow({ where: { id: body.invite.id } })).expiresAt).getTime() - Date.now();
    expect(Math.abs(lifetimeMs - 7 * 24 * 60 * 60 * 1000)).toBeLessThan(60_000);
    const events = await audit("team.invite_created", teamId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: admin.id, payload: { inviteId: body.invite.id, inviteeId: target.id, role: "REVIEWER", refreshed: false } });
  });

  it("renews the one open invite instead of adding a second", async () => {
    const admin = await person("admin");
    const other = await person("admin2");
    const target = await person("target");
    const teamId = await team(admin, [{ id: other.id, role: "ADMIN" }]);
    const first = (await (await invite(admin, teamId, target.id, "HUMAN_MEMBER")).json()) as { invite: { id: string; expiresAt: string } };
    await db.teamInvite.update({ where: { id: first.invite.id }, data: { expiresAt: new Date(Date.now() + 1000) } });

    const res = await invite(other, teamId, target.id, "ADMIN");

    expect(res.status).toBe(201);
    const rows = await db.teamInvite.findMany({ where: { teamId, userId: target.id } });
    expect(rows).toHaveLength(1);
    // A renewal takes a new id: what the invitee saw under the old id cannot be accepted.
    expect(rows[0]).toMatchObject({ role: "ADMIN", invitedById: other.id });
    expect(rows[0]!.id).not.toBe(first.invite.id);
    expect(res.status).toBe(201);
    expect((await call(target, "POST", `/api/team-invites/${first.invite.id}/accept`)).status).toBe(404);
    expect(await members(teamId)).toHaveLength(2);
    expect(rows[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 24 * 60 * 60 * 1000);
    expect((await audit("team.invite_created", teamId)).map((e) => (e.payload as { refreshed: boolean }).refreshed)).toEqual([false, true]);
    expect(await members(teamId)).toHaveLength(2);
  });

  it("changes the role of an existing member at once (201 {member}), with an audit event only when it changed", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);

    const promoted = await invite(admin, teamId, member.id, "REVIEWER");
    expect(promoted.status).toBe(201);
    expect(await promoted.json()).toMatchObject({ member: { teamId, userId: member.id, role: "REVIEWER" } });
    const same = await invite(admin, teamId, member.id, "REVIEWER");
    expect(same.status).toBe(201);

    expect((await db.teamMember.findUniqueOrThrow({ where: { teamId_userId: { teamId, userId: member.id } } })).role).toBe("REVIEWER");
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    const events = await audit("team.member_role_changed", teamId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: admin.id, payload: { userId: member.id, from: "HUMAN_MEMBER", to: "REVIEWER" } });
  });

  it("answers 404, not a database error, for an unknown user and writes nothing", async () => {
    const admin = await person("admin");
    const teamId = await team(admin);

    const res = await invite(admin, teamId, randomUUID());

    expect(res.status).toBe(404);
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    expect(await members(teamId)).toHaveLength(1);
  });

  it.each([
    ["a plain member", "member"],
    ["a user outside the team", "outsider"],
    ["an agent token of the team", "agent"],
  ] as const)("refuses %s with 403 and creates nothing", async (_label, kind) => {
    const admin = await person("admin");
    const member = await person("member");
    const outsider = await person("outsider");
    const target = await person("target");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);
    const caller = kind === "member" ? member : kind === "outsider" ? outsider : await agentFor(admin, teamId);

    const res = await call(caller, "POST", `/api/teams/${teamId}/members`, { userId: target.id });

    expect(res.status).toBe(403);
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    expect(await members(teamId)).toHaveLength(2);
  });

  it("two simultaneous invites for the same user leave one invite and no 500", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);

    const results = await Promise.all([invite(admin, teamId, target.id), invite(admin, teamId, target.id), invite(admin, teamId, target.id)]);

    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(await db.teamInvite.count({ where: { teamId, userId: target.id } })).toBe(1);
  });
});

describe("the invited user's routes", () => {
  it("lists only the caller's open invites with team, role and inviter; nothing for a user without any", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const bystander = await person("bystander");
    const teamId = await team(admin);
    await invite(admin, teamId, target.id, "REVIEWER");

    const mine = await call(target, "GET", "/api/team-invites");
    const none = await call(bystander, "GET", "/api/team-invites");

    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({
      invites: [{ role: "REVIEWER", team: { id: teamId }, invitedBy: { id: admin.id, login: admin.login } }],
    });
    expect(await none.json()).toEqual({ invites: [] });
  });

  it("hides an expired invite and one whose inviter is no longer an admin", async () => {
    const admin = await person("admin");
    const stays = await person("admin2");
    const target = await person("target");
    const t1 = await team(admin);
    const t2 = await team(stays, [{ id: admin.id, role: "ADMIN" }]);
    await invite(admin, t1, target.id);
    await invite(admin, t2, target.id);
    await db.teamInvite.updateMany({ where: { teamId: t1 }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await db.teamMember.update({ where: { teamId_userId: { teamId: t2, userId: admin.id } }, data: { role: "HUMAN_MEMBER" } });

    const res = await call(target, "GET", "/api/team-invites");

    expect(await res.json()).toEqual({ invites: [] });
  });

  it("accept: 200 {member} with the invited role, invite consumed, one audit event, a second accept is 404", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id, "REVIEWER")).json()) as { invite: { id: string } };

    const res = await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ member: { teamId, userId: target.id, role: "REVIEWER" } });
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    expect(await audit("team.invite_accepted", teamId)).toMatchObject([
      { actorId: target.id, payload: { inviteId: created.invite.id, inviteeId: target.id, role: "REVIEWER", invitedById: admin.id } },
    ]);
    expect((await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`)).status).toBe(404);
  });

  it("accept keeps the role of a user who became a member in the meantime and consumes the invite", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id, "ADMIN")).json()) as { invite: { id: string } };
    await db.teamMember.create({ data: { teamId, userId: target.id, role: "HUMAN_MEMBER" } });

    const res = await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`);

    expect(res.status).toBe(200);
    expect(await db.teamMember.findMany({ where: { teamId, userId: target.id } })).toMatchObject([{ role: "HUMAN_MEMBER" }]);
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    // The audit event names the role the user holds, and what the invite offered.
    expect(await audit("team.invite_accepted", teamId)).toMatchObject([{ payload: { role: "HUMAN_MEMBER", invitedRole: "ADMIN" } }]);
  });

  it("does not list an invite for a team the user already belongs to, and the list changes nothing", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    await invite(admin, teamId, target.id, "ADMIN");
    await db.teamMember.create({ data: { teamId, userId: target.id, role: "HUMAN_MEMBER" } });

    const res = await call(target, "GET", "/api/team-invites");

    expect(await res.json()).toEqual({ invites: [] });
    // A read does not write: the dead invite is only filtered out.
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(1);
  });

  it("accept answers 200 and keeps the role when the membership appears at the very moment of the insert", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id, "ADMIN")).json()) as { invite: { id: string } };
    // A trigger in this test's own schema inserts the same membership (as an SSO login would) right before the accept's own insert.
    const schema = store!.schema;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${schema}".race_member() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF pg_trigger_depth() = 1 THEN INSERT INTO "${schema}".team_members (id, "teamId", "userId", role) VALUES ('race-' || NEW.id, NEW."teamId", NEW."userId", 'HUMAN_MEMBER'); END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER race_member BEFORE INSERT ON "${schema}".team_members FOR EACH ROW WHEN (NEW."userId" = '${target.id}') EXECUTE FUNCTION "${schema}".race_member()`);
    try {
      const res = await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`);

      expect(res.status).toBe(200);
      expect(await db.teamMember.findMany({ where: { teamId, userId: target.id } })).toMatchObject([{ role: "HUMAN_MEMBER" }]);
      expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER race_member ON "${schema}".team_members`);
    }
  });

  it("accept that fails while writing the membership leaves the invite open", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
    // A trigger in this test's own schema makes the membership insert fail for this one user.
    const schema = store!.schema;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${schema}".refuse_member() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'membership write refused'; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER refuse_member BEFORE INSERT ON "${schema}".team_members FOR EACH ROW WHEN (NEW."userId" = '${target.id}') EXECUTE FUNCTION "${schema}".refuse_member()`);
    try {
      const res = await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`);

      expect(res.status).toBe(500);
      expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(1);
      expect(await db.teamMember.count({ where: { teamId, userId: target.id } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER refuse_member ON "${schema}".team_members`);
    }
    // With the trigger gone the same invite can be accepted.
    expect((await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`)).status).toBe(200);
  });

  it("decline: 200, invite deleted, no membership, one audit event, then accept is 404", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };

    const res = await call(target, "POST", `/api/team-invites/${created.invite.id}/decline`);

    expect(res.status).toBe(200);
    expect(await members(teamId)).toHaveLength(1);
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    expect(await audit("team.invite_declined", teamId)).toMatchObject([{ actorId: target.id, payload: { inviteeId: target.id, invitedById: admin.id } }]);
    expect((await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`)).status).toBe(404);
  });

  it.each([
    ["accept", "someone else's invite"],
    ["decline", "someone else's invite"],
    ["accept", "an expired invite"],
    ["decline", "an expired invite"],
    ["accept", "a withdrawn invite"],
    ["decline", "a withdrawn invite"],
    ["accept", "an unknown id"],
    ["decline", "an unknown id"],
    ["accept", "an invite whose inviter lost the admin role"],
  ] as const)("%s on %s is the same 404 and creates no membership", async (action, situation) => {
    const admin = await person("admin");
    const second = await person("admin2");
    const target = await person("target");
    const stranger = await person("stranger");
    const teamId = await team(admin, [{ id: second.id, role: "ADMIN" }]);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
    let id = created.invite.id;
    let caller = target;
    if (situation === "someone else's invite") caller = stranger;
    if (situation === "an expired invite") await db.teamInvite.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    if (situation === "a withdrawn invite") expect((await call(admin, "DELETE", `/api/teams/${teamId}/invites/${id}`)).status).toBe(200);
    if (situation === "an unknown id") id = randomUUID();
    if (situation === "an invite whose inviter lost the admin role") {
      await db.teamMember.update({ where: { teamId_userId: { teamId, userId: admin.id } }, data: { role: "HUMAN_MEMBER" } });
    }

    const res = await call(caller, "POST", `/api/team-invites/${id}/${action}`);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", message: "Resource not found" });
    expect((await members(teamId)).map((m) => m.userId).sort()).toEqual([admin.id, second.id].sort());
    // Someone else's invite is left alone by the stranger's attempt.
    if (situation === "someone else's invite") expect(await db.teamInvite.count({ where: { id } })).toBe(1);
  });

  it.each([
    ["accept", "a foreign origin", "http://evil.example"],
    ["accept", "the null origin", "null"],
    ["accept", "an empty origin", ""],
    ["decline", "a foreign origin", "http://evil.example"],
    ["decline", "the null origin", "null"],
    ["decline", "an empty origin", ""],
  ] as const)("%s by cookie with %s is refused with 403 and changes nothing", async (action, _label, origin) => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };

    const res = await callByCookie(target, "POST", `/api/team-invites/${created.invite.id}/${action}`, origin);

    expect(res.status).toBe(403);
    expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(1);
    expect(await members(teamId)).toHaveLength(1);
    // Without a cookie there is nothing to ride on: the request ends at authentication.
    expect((await call("anonymous", "POST", `/api/team-invites/${created.invite.id}/${action}`, undefined, { origin })).status).toBe(401);
  });

  it.each(["accept", "decline"] as const)("%s by cookie with an allowed origin goes through", async (action) => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };

    const res = await callByCookie(target, "POST", `/api/team-invites/${created.invite.id}/${action}`, "http://localhost:3000");

    expect(res.status).toBe(200);
    expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(0);
  });

  it.each([
    ["GET", "/api/team-invites"],
    ["POST", "/api/team-invites/x/accept"],
    ["POST", "/api/team-invites/x/decline"],
  ])("answers an unauthenticated %s %s with 401", async (method, path) => {
    expect((await call("anonymous", method, path)).status).toBe(401);
  });

  it.each([
    ["GET", ""],
    ["POST", "/accept"],
    ["POST", "/decline"],
  ])("refuses an agent token on %s /api/team-invites%s with 403", async (method, suffix) => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
    const agent = await agentFor(admin, teamId);

    const res = await call(agent, method, `/api/team-invites${suffix ? `/${created.invite.id}${suffix}` : ""}`);

    expect(res.status).toBe(403);
    expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(1);
  });
});

describe("team admin invite routes", () => {
  it("lists open invites to an admin and withdraws one; the withdrawn invite can no longer be accepted", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id, "REVIEWER")).json()) as { invite: { id: string } };

    const list = await call(admin, "GET", `/api/teams/${teamId}/invites`);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ invites: [{ id: created.invite.id, role: "REVIEWER", user: { id: target.id }, invitedBy: { id: admin.id } }] });

    const del = await call(admin, "DELETE", `/api/teams/${teamId}/invites/${created.invite.id}`);
    expect(del.status).toBe(200);
    expect(await audit("team.invite_revoked", teamId)).toMatchObject([{ actorId: admin.id, payload: { inviteId: created.invite.id, inviteeId: target.id, role: "REVIEWER" } }]);
    expect(await (await call(admin, "GET", `/api/teams/${teamId}/invites`)).json()).toEqual({ invites: [] });
    expect((await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`)).status).toBe(404);
    expect((await call(admin, "DELETE", `/api/teams/${teamId}/invites/${created.invite.id}`)).status).toBe(404);
  });

  it.each([
    ["GET", "/api/teams/UNKNOWN/invites"],
    ["DELETE", "/api/teams/UNKNOWN/invites/UNKNOWN"],
  ])("answers 404 for an unknown team on %s %s", async (method, path) => {
    const admin = await person("admin");

    const res = await call(admin, method, path.replaceAll("UNKNOWN", randomUUID()));

    expect(res.status).toBe(404);
  });

  it("does not list an expired invite", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
    await db.teamInvite.update({ where: { id: created.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) } });

    expect(await (await call(admin, "GET", `/api/teams/${teamId}/invites`)).json()).toEqual({ invites: [] });
  });

  it.each([
    ["GET", ""],
    ["DELETE", "/INVITE"],
  ])("refuses an agent token of the team on %s /api/teams/:id/invites%s even when its creator is an admin", async (method, suffix) => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
    const agent = await agentFor(admin, teamId);

    const res = await call(agent, method, `/api/teams/${teamId}/invites${suffix.replace("INVITE", created.invite.id)}`);

    expect(res.status).toBe(403);
    expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(1);
  });

  it.each([
    ["a plain member", "member"],
    ["the invited user", "target"],
    ["a user outside the team", "outsider"],
  ] as const)("refuses %s on list and withdraw with 403 and leaves the invite", async (_label, kind) => {
    const admin = await person("admin");
    const member = await person("member");
    const target = await person("target");
    const outsider = await person("outsider");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);
    const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
    const caller = kind === "member" ? member : kind === "target" ? target : outsider;

    expect((await call(caller, "GET", `/api/teams/${teamId}/invites`)).status).toBe(403);
    expect((await call(caller, "DELETE", `/api/teams/${teamId}/invites/${created.invite.id}`)).status).toBe(403);
    expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(1);
  });

  it("cannot withdraw an invite of another team through the admin's own team path", async () => {
    const admin = await person("admin");
    const otherAdmin = await person("admin2");
    const target = await person("target");
    const mine = await team(admin);
    const theirs = await team(otherAdmin);
    const created = (await (await invite(otherAdmin, theirs, target.id)).json()) as { invite: { id: string } };

    const res = await call(admin, "DELETE", `/api/teams/${mine}/invites/${created.invite.id}`);

    expect(res.status).toBe(404);
    expect(await db.teamInvite.count({ where: { id: created.invite.id } })).toBe(1);
  });
});

describe("concurrent changes to one invite end in one consistent state", () => {
  const ROUNDS = 12;

  it("two simultaneous accepts: one 200, one 404, one membership, one audit event", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const admin = await person("admin");
      const target = await person("target");
      const teamId = await team(admin);
      const created = (await (await invite(admin, teamId, target.id, "REVIEWER")).json()) as { invite: { id: string } };

      const results = await Promise.all([
        call(target, "POST", `/api/team-invites/${created.invite.id}/accept`),
        call(target, "POST", `/api/team-invites/${created.invite.id}/accept`),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
      expect(await db.teamMember.count({ where: { teamId, userId: target.id } })).toBe(1);
      expect(await audit("team.invite_accepted", teamId)).toHaveLength(1);
    }
  });

  it("accept against withdraw: exactly one wins and the membership matches the accept result", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const admin = await person("admin");
      const target = await person("target");
      const teamId = await team(admin);
      const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };

      const [accept, withdraw] = await Promise.all([
        call(target, "POST", `/api/team-invites/${created.invite.id}/accept`),
        call(admin, "DELETE", `/api/teams/${teamId}/invites/${created.invite.id}`),
      ]);

      expect([accept.status, withdraw.status].sort()).toEqual([200, 404]);
      expect(await db.teamMember.count({ where: { teamId, userId: target.id } })).toBe(accept.status === 200 ? 1 : 0);
      expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
    }
  });

  it("accept against the demotion of the inviter: no 500, and a membership exists only when the accept answered 200", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const admin = await person("admin");
      const second = await person("admin2");
      const target = await person("target");
      const teamId = await team(admin, [{ id: second.id, role: "ADMIN" }]);
      const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };

      const [accept, demote] = await Promise.all([
        call(target, "POST", `/api/team-invites/${created.invite.id}/accept`),
        call(second, "POST", `/api/teams/${teamId}/members`, { userId: admin.id, role: "HUMAN_MEMBER" }),
      ]);

      expect(demote.status).toBe(201);
      expect([200, 404]).toContain(accept.status);
      expect(await db.teamMember.count({ where: { teamId, userId: target.id } })).toBe(accept.status === 200 ? 1 : 0);
    }
  });
});

// ── Removing a member, and the last admin ───────────────────────────────────

async function project(teamId: string) {
  const id = randomUUID();
  return db.project.create({ data: { id, teamId, name: `Project ${id.slice(0, 6)}`, slug: id } });
}

const taskIn = (projectId: string, data: Record<string, unknown> = {}) =>
  db.task.create({ data: { projectId, title: `Task ${U()}`, ...data } as never });

/** An agent token that `creator` made for `teamId`; `agent` is its bearer secret. */
async function tokenOf(creator: Person, teamId: string, extra: { expiresAt?: Date; scopes?: string[] } = {}) {
  const raw = `team-remove-agent-${randomUUID()}`;
  const row = await db.agentToken.create({
    data: { teamId, createdById: creator.id, name: "agent", tokenHash: createHash("sha256").update(raw).digest("hex"), scopes: [], ...extra },
  });
  return { agent: raw, id: row.id };
}

const remove = (who: Person | "anonymous" | { agent: string }, teamId: string, userId: string) =>
  call(who, "DELETE", `/api/teams/${teamId}/members/${userId}`);

const adminCount = (teamId: string) => db.teamMember.count({ where: { teamId, role: "ADMIN" } });

/** Polls until `read` says yes; fails when it does not within `withinMs`. */
async function eventually(read: () => Promise<boolean>, withinMs = 5000) {
  for (const until = Date.now() + withinMs; Date.now() < until; ) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`not within ${withinMs} ms`);
}

/** Polls until some statement is waiting for a lock that backend `pid` holds. */
async function waitUntilBlockedBy(pid: number) {
  for (let i = 0; i < 200; i++) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`;
    if (Number(rows[0]!.n) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("no statement waited for the lock within 5 s");
}

describe("DELETE /teams/:id/members/:userId", () => {
  it("ends the person's access to this team and nothing else: grants, claims, their tokens; other members, tokens and teams stay", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const colleague = await person("colleague");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }, { id: colleague.id, role: "HUMAN_MEMBER" }]);
    const otherTeamId = await team(colleague, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p1 = await project(teamId);
    const p2 = await project(teamId);
    const elsewhere = await project(otherTeamId);
    await db.projectMember.create({ data: { projectId: p1.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    // A grant in a team the person does not belong to: their only access to that project.
    const foreign = await project(await team(colleague));
    await db.projectMember.create({ data: { projectId: foreign.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: colleague.id } });
    const mine = await tokenOf(leaver, teamId);
    const mineElsewhere = await tokenOf(leaver, otherTeamId);
    // A token with an expiry date is still a live token until it runs out.
    const expiring = await tokenOf(leaver, teamId, { expiresAt: new Date(Date.now() + 86_400_000) });
    const colleaguesToken = await tokenOf(colleague, teamId);
    const now = new Date();
    const work = await taskIn(p1.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: now });
    // The record of a reviewed head, which ends with its review claim.
    const pin = { reviewedPrNumber: 1, reviewedHeadSha: "a".repeat(40), reviewPinnedAt: now };
    const review = await taskIn(p2.id, { status: "review", reviewClaimedByUserId: leaver.id, reviewClaimedAt: now, ...pin });
    const finished = await taskIn(p2.id, { status: "done", claimedByUserId: leaver.id, claimedAt: now, ...pin });
    const byToken = await taskIn(p2.id, { status: "in_progress", claimedByAgentId: mine.id, claimedAt: now, reviewClaimedByAgentId: colleaguesToken.id, reviewClaimedAt: now, ...pin });
    const tokenReview = await taskIn(p1.id, { status: "review", claimedByAgentId: colleaguesToken.id, reviewClaimedByAgentId: mine.id, reviewClaimedAt: now, claimedAt: now, ...pin });
    // A token the person made for the other team, which reaches this team only through the person.
    const foreignReview = await taskIn(p1.id, { status: "review", reviewClaimedByAgentId: mineElsewhere.id, reviewClaimedAt: now, ...pin });
    const colleaguesTask = await taskIn(p1.id, { status: "in_progress", claimedByAgentId: colleaguesToken.id, claimedAt: now });
    // A review claim of the token on a task that is not in review is not a live claim.
    const staleReview = await taskIn(p1.id, { status: "in_progress", reviewClaimedByAgentId: mine.id, reviewClaimedAt: now });
    // In the other team's project: the revoked token's claim goes, the person's own claim there stays.
    const foreignByToken = await taskIn(foreign.id, { status: "in_progress", claimedByAgentId: mine.id, claimedAt: now });
    const foreignByPerson = await taskIn(foreign.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: now });
    const strayInvite = await db.teamInvite.create({
      data: { teamId, userId: leaver.id, role: "ADMIN", invitedById: admin.id, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    expect((await call(leaver, "GET", `/api/projects/${p1.id}`)).status).toBe(200);
    expect((await call(mine, "GET", `/api/projects/${p1.id}`)).status).toBe(200);

    const res = await remove(admin, teamId, leaver.id);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      projectMembershipsRemoved: 1,
      claimsReleased: 2,
      agentTokensRevoked: 2,
      agentClaimsReleased: 4,
      claimsPending: [],
    });
    const unpinned = { reviewedPrNumber: null, reviewedHeadSha: null, reviewPinnedAt: null };
    for (const released of [review, tokenReview, foreignReview]) {
      expect(await db.task.findUniqueOrThrow({ where: { id: released.id } })).toMatchObject(unpinned);
    }
    for (const kept of [finished, byToken]) {
      expect(await db.task.findUniqueOrThrow({ where: { id: kept.id } })).toMatchObject(pin);
    }
    // The membership and what hung on it.
    expect(await db.teamMember.count({ where: { teamId, userId: leaver.id } })).toBe(0);
    expect(await db.projectMember.count({ where: { projectId: p1.id, userId: leaver.id } })).toBe(0);
    expect(await db.teamInvite.count({ where: { id: strayInvite.id } })).toBe(0);
    const claims = async (id: string) => db.task.findUniqueOrThrow({ where: { id } });
    expect(await claims(work.id)).toMatchObject({ claimedByUserId: null, claimedAt: null });
    expect(await claims(review.id)).toMatchObject({ reviewClaimedByUserId: null, reviewClaimedAt: null });
    expect((await claims(finished.id)).claimedByUserId).toBe(leaver.id); // terminal: not a live claim
    // Claims of the revoked token are free; a different agent's claim on the same task is not touched.
    expect(await claims(byToken.id)).toMatchObject({ claimedByAgentId: null, claimedAt: null, reviewClaimedByAgentId: colleaguesToken.id });
    expect((await claims(byToken.id)).reviewClaimedAt).toBeInstanceOf(Date);
    expect((await claims(foreignByToken.id)).claimedByAgentId).toBeNull();
    expect((await claims(foreignByPerson.id)).claimedByUserId).toBe(leaver.id);
    expect(await claims(tokenReview.id)).toMatchObject({ reviewClaimedByAgentId: null, reviewClaimedAt: null, claimedByAgentId: colleaguesToken.id });
    expect((await claims(tokenReview.id)).claimedAt).toBeInstanceOf(Date);
    expect((await claims(colleaguesTask.id)).claimedByAgentId).toBe(colleaguesToken.id);
    expect((await claims(staleReview.id)).reviewClaimedByAgentId).toBe(mine.id);
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: mine.id } })).revokedAt).toBeInstanceOf(Date);
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: expiring.id } })).revokedAt).toBeInstanceOf(Date);
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: mineElsewhere.id } })).revokedAt).toBeNull();
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: colleaguesToken.id } })).revokedAt).toBeNull();
    // HTTP: the person and their token are out of this team, every other access stays.
    expect((await call(leaver, "GET", `/api/teams/${teamId}`)).status).toBe(403);
    expect((await call(leaver, "GET", `/api/projects/${p1.id}`)).status).toBe(403);
    expect((await call(mine, "GET", `/api/projects/${p1.id}`)).status).toBe(401);
    expect((await call(colleaguesToken, "GET", `/api/projects/${p1.id}`)).status).toBe(200);
    expect((await call(leaver, "GET", `/api/teams/${otherTeamId}`)).status).toBe(200);
    expect((await call(leaver, "GET", `/api/projects/${elsewhere.id}`)).status).toBe(200);
    expect((await call(mineElsewhere, "GET", `/api/projects/${elsewhere.id}`)).status).toBe(200);
    expect(await db.projectMember.count({ where: { projectId: foreign.id, userId: leaver.id } })).toBe(1);
    expect((await call(leaver, "GET", `/api/projects/${foreign.id}`)).status).toBe(200);
    // One audit event: ids and counts, no e-mail.
    const events = await audit("team.member_removed", teamId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: admin.id });
    expect(events[0]!.payload).toEqual({
      teamId,
      userId: leaver.id,
      role: "HUMAN_MEMBER",
      selfRemoval: false,
      alreadyRemoved: false,
      projectMembershipsRemoved: 1,
      projectIds: [p1.id],
      claimsReleased: 2,
      agentTokensRevoked: 2,
      agentTokenIds: [mine.id, expiring.id].sort(),
      agentClaimsReleased: 4,
      claimsPending: 0,
      projectLinksEnded: 0,
      signalsRemoved: 0,
    });
  });

  it.each([
    { name: "an unknown team", status: 404, as: "admin", team: "unknown", target: "leaver" },
    { name: "an anonymous caller", status: 401, as: "anonymous", team: "mine", target: "leaver" },
    { name: "a person who is not in the team", status: 403, as: "outsider", team: "mine", target: "leaver" },
    { name: "a plain member removing someone else", status: 403, as: "member", team: "mine", target: "leaver" },
    { name: "an agent token, even of the team", status: 403, as: "agent", team: "mine", target: "leaver" },
    { name: "an admin removing a person who is not a member", status: 404, as: "admin", team: "mine", target: "outsider" },
    { name: "an admin removing an unknown user id", status: 404, as: "admin", team: "mine", target: "nobody" },
  ])("refuses $name with $status and changes nothing", async ({ status, as, team: which, target }) => {
    const admin = await person("admin");
    const member = await person("member");
    const leaver = await person("leaver");
    const outsider = await person("outsider");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }, { id: leaver.id, role: "HUMAN_MEMBER" }]);
    const caller = { admin, member, outsider, anonymous: "anonymous" as const, agent: await tokenOf(admin, teamId) }[as]!;
    const targetId = { leaver: leaver.id, outsider: outsider.id, nobody: randomUUID() }[target]!;

    const res = await remove(caller, which === "mine" ? teamId : randomUUID(), targetId);

    expect(res.status).toBe(status);
    expect((await members(teamId)).map((m) => m.userId).sort()).toEqual([admin.id, member.id, leaver.id].sort());
    expect(await audit("team.member_removed", teamId)).toHaveLength(0);
  });

  it("lets any member leave on their own, with selfRemoval in the audit event", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "REVIEWER" }]);

    const res = await remove(member, teamId, member.id);

    expect(res.status).toBe(200);
    expect((await members(teamId)).map((m) => m.userId)).toEqual([admin.id]);
    expect((await audit("team.member_removed", teamId))[0]!.payload).toMatchObject({ userId: member.id, role: "REVIEWER", selfRemoval: true });
  });

  it("an admin can remove another admin while a second admin stays", async () => {
    const admin = await person("admin");
    const second = await person("admin2");
    const teamId = await team(admin, [{ id: second.id, role: "ADMIN" }]);

    expect((await remove(admin, teamId, second.id)).status).toBe(200);
    expect(await adminCount(teamId)).toBe(1);
  });

  it("never takes the last admin: leaving, being removed and being demoted all answer 409 last_admin", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);
    const demote = await call(admin, "POST", `/api/teams/${teamId}/members`, { userId: admin.id, role: "HUMAN_MEMBER" });
    const leave = await remove(admin, teamId, admin.id);
    const sole = await person("sole");
    const soleTeam = await team(sole);
    const removeSole = await remove(sole, soleTeam, sole.id);

    const bodies: { error: string; message: string }[] = [];
    for (const res of [demote, leave, removeSole]) {
      expect(res.status).toBe(409);
      bodies.push((await res.json()) as { error: string; message: string });
    }
    expect(bodies.map((b) => b.error)).toEqual(["last_admin", "last_admin", "last_admin"]);
    // Leaving is addressed to the person leaving. (The wording for removing someone else is only
    // reachable when the acting admin is not the last one, so a request cannot produce it.)
    expect(bodies[1]!.message).toMatch(/^You are the last admin of this team\./);
    expect(bodies[2]!.message).toMatch(/^You are the last admin of this team\./);
    expect(await adminCount(teamId)).toBe(1);
    expect(await adminCount(soleTeam)).toBe(1);
    expect(await audit("team.member_role_changed", teamId)).toHaveLength(0);
  });

  it.each([
    { name: "a work claim of the person under a merge", by: "admin", hold: "merge", claim: { claimedByUserId: "person" } },
    { name: "a review claim of the person under a merge", by: "admin", hold: "merge", claim: { status: "review", reviewClaimedByUserId: "person" } },
    { name: "a claim of one of the person's agent tokens under a merge", by: "admin", hold: "merge", claim: { claimedByAgentId: "token" } },
    { name: "a work claim of the person under a grounding finalization", by: "admin", hold: "grounding", claim: { claimedByUserId: "person" } },
    { name: "a work claim of someone who leaves, under a merge", by: "person", hold: "merge", claim: { claimedByUserId: "person" } },
  ] as const)("$name stays pending: 200 and no access; once the hold is gone it is released without another call, and a call after that answers 404", async ({ by, hold, claim }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    await db.projectMember.create({ data: { projectId: p.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    const mine = await tokenOf(leaver, teamId);
    const ordinary = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const resolved = Object.fromEntries(
      Object.entries(claim).map(([key, value]) => [key, value === "person" ? leaver.id : value === "token" ? mine.id : value]),
    );
    const held = await taskIn(p.id, {
      status: "in_progress", claimedAt: new Date(), ...resolved,
      ...(hold === "merge" ? { mergeReservedAt: new Date(), mergeReservedByUserId: admin.id } : {}),
    });
    if (hold === "grounding") {
      const operation = await db.groundingOperation.create({
        data: { taskId: held.id, key: randomUUID(), actorType: "human", actorId: admin.id, fingerprint: "a".repeat(64), request: { intent: "merge" }, decision: {}, state: "RESERVED" },
      });
      await db.groundingCohort.create({ data: { taskId: held.id, projectId: p.id, mode: "OFF", protected: false, provenance: "test", reservationId: operation.id } });
    }
    const pending = [{
      taskId: held.id, title: held.title,
      reason: hold === "merge" ? "merge_in_progress" : "grounding_finalization_pending",
      retryAfterSeconds: expect.any(Number),
    }];
    const byToken = "claimedByAgentId" in claim;

    const res = await remove(by === "admin" ? admin : leaver, teamId, leaver.id);

    // The access is gone at once, with every claim nothing holds.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true, projectMembershipsRemoved: 1, claimsReleased: 1, agentTokensRevoked: 1, agentClaimsReleased: 0, claimsPending: pending,
    });
    expect(await db.teamMember.count({ where: { teamId, userId: leaver.id } })).toBe(0);
    expect(await db.projectMember.count({ where: { projectId: p.id, userId: leaver.id } })).toBe(0);
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: mine.id } })).revokedAt).toBeInstanceOf(Date);
    expect((await call(leaver, "GET", `/api/projects/${p.id}`)).status).toBe(403);
    expect((await db.task.findUniqueOrThrow({ where: { id: ordinary.id } })).claimedByUserId).toBeNull();
    expect(await db.task.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject(resolved);
    const events = await audit("team.member_removed", teamId);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ userId: leaver.id, claimsReleased: 1, claimsPending: 1 });

    // Asked again while the hold lasts: still pending, nothing else to do.
    const during = await remove(admin, teamId, leaver.id);
    expect(during.status).toBe(200);
    expect(await during.json()).toEqual({
      success: true, alreadyRemoved: true, projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: pending,
    });

    if (hold === "merge") await db.task.update({ where: { id: held.id }, data: { mergeReservedAt: null, mergeReservedByUserId: null } });
    else await db.groundingCohort.update({ where: { taskId: held.id }, data: { reservationId: null } });

    // Nobody calls again: the removal keeps trying after its answer, and says so in one more event.
    await eventually(async () => (await audit("team.member_removed", teamId)).length === 2, 20_000);
    expect(await db.task.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject(
      Object.fromEntries(Object.keys(resolved).filter((key) => key !== "status").map((key) => [key, null])),
    );
    // The call that only found the claim pending wrote no event.
    expect((await audit("team.member_removed", teamId)).map((event) => event.payload).find((payload) => (payload as { alreadyRemoved: boolean }).alreadyRemoved)).toMatchObject({
      userId: leaver.id, alreadyRemoved: true, afterAnswer: true, claimsReleased: byToken ? 0 : 1, agentClaimsReleased: byToken ? 1 : 0, claimsPending: 0,
    });
    expect((await remove(admin, teamId, leaver.id)).status).toBe(404);
  }, 30_000);

  it("a claim in a project whose id is not a GUID stays pending at once, and the access is gone all the same", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const old = await db.project.create({ data: { id: `legacy-${U()}`, teamId, name: "Old", slug: `old-${U()}` } });
    const stuck = await taskIn(old.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });

    const started = Date.now();
    const res = await remove(admin, teamId, leaver.id);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ claimsReleased: 0, claimsPending: [{ taskId: stuck.id, reason: "retry" }] });
    // Not tried again and again for the whole time step 2 has (3 s).
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await call(leaver, "GET", `/api/teams/${teamId}`)).status).toBe(403);
  });

  it.each([
    { where: "the team", way: "team" },
    { where: "the project", way: "grant" },
  ] as const)("a person let into $where again before their claim could be released keeps it", async ({ way }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const work = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    // A token the person made for a team of their own, with a claim in this project.
    const foreign = await tokenOf(leaver, await team(leaver));
    const byForeign = await taskIn(p.id, { status: "in_progress", claimedByAgentId: foreign.id, claimedAt: new Date() });
    const reviewedByForeign = await taskIn(p.id, { status: "review", claimedByUserId: admin.id, claimedAt: new Date(), reviewClaimedByAgentId: foreign.id, reviewClaimedAt: new Date() });
    // The access is gone; the release of the claims does not get these task rows.
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id IN (${work.id}, ${byForeign.id}, ${reviewedByForeign.id}) FOR UPDATE`);

    const removal = remove(admin, teamId, leaver.id);
    await eventually(async () => (await db.teamMember.count({ where: { teamId, userId: leaver.id } })) === 0);
    if (way === "team") await db.teamMember.create({ data: { teamId, userId: leaver.id, role: "HUMAN_MEMBER" } });
    else await db.projectMember.create({ data: { projectId: p.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    // Back in the team they make a token, and it claims a task: a live token is not one the removal ended.
    const fresh = way === "team" ? await tokenOf(leaver, teamId) : null;
    const theirs = fresh ? await taskIn(p.id, { status: "in_progress", claimedByAgentId: fresh.id, claimedAt: new Date() }) : null;
    holder.release();
    await holder.done;
    const res = await removal;

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ claimsReleased: 0, agentClaimsReleased: 0, claimsPending: [] });
    expect((await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId).toBe(leaver.id);
    expect((await db.task.findUniqueOrThrow({ where: { id: byForeign.id } })).claimedByAgentId).toBe(foreign.id);
    expect((await db.task.findUniqueOrThrow({ where: { id: reviewedByForeign.id } })).reviewClaimedByAgentId).toBe(foreign.id);
    if (theirs) expect((await db.task.findUniqueOrThrow({ where: { id: theirs.id } })).claimedByAgentId).toBe(fresh!.id);
  });

  it("a colleague keeps writing to the tasks the person holds, and one task row is held beyond the time the removal has: 200 with that claim pending as retry, and every claim is released afterwards without another call", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const colleague = await person("colleague");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }, { id: colleague.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const tasks = [];
    for (let i = 0; i < 5; i++) tasks.push(await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() }));
    const stuck = tasks[2]!;
    const claimsLeft = () => db.task.count({ where: { projectId: p.id, claimedByUserId: leaver.id } });
    let stop = false;
    const statuses = new Set<number>();
    const writing = tasks.filter((task) => task.id !== stuck.id).map(async (task) => {
      for (let n = 0; !stop; n++) statuses.add((await call(colleague, "PATCH", `/api/tasks/${task.id}`, { description: `edit ${n}` })).status);
    });
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${stuck.id} FOR UPDATE`);
    onTestFinished(async () => {
      stop = true;
      holder.release();
      await Promise.all([...writing, holder.done]);
    });

    const started = Date.now();
    const res = await remove(admin, teamId, leaver.id);
    const took = Date.now() - started;
    const body = (await res.json()) as { claimsReleased: number; claimsPending: { taskId: string; reason: string }[] };
    const leftAtAnswer = await claimsLeft();

    expect(res.status).toBe(200);
    expect(took).toBeLessThan(5000);
    // The busy task alone is left: the others were released around it.
    expect(body).toMatchObject({ claimsReleased: 4, claimsPending: [{ taskId: stuck.id, title: stuck.title, reason: "retry", retryAfterSeconds: expect.any(Number) }] });
    expect(leftAtAnswer).toBe(1);
    expect((await call(leaver, "GET", `/api/teams/${teamId}`)).status).toBe(403);

    // The row stays held for a while after the answer, the colleague goes on
    // writing, and nobody calls the removal again.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await claimsLeft()).toBe(1);
    holder.release();
    await holder.done;
    await eventually(async () => (await claimsLeft()) === 0, 20_000);
    await eventually(async () => (await audit("team.member_removed", teamId)).length === 2, 5000);
    stop = true;
    await Promise.all(writing);
    expect([...statuses]).toEqual([200]);
    const events = (await audit("team.member_removed", teamId)).map((event) => event.payload as { alreadyRemoved: boolean; claimsReleased: number });
    expect(events.find((event) => event.alreadyRemoved)).toMatchObject({ afterAnswer: true, claimsReleased: body.claimsPending.length, claimsPending: 0 });
    expect(await db.auditLog.count({ where: { action: "project.grounding.context_mutated", projectId: p.id } })).toBeGreaterThanOrEqual(2);
    expect((await remove(admin, teamId, leaver.id)).status).toBe(404);
  }, 40_000);

  it("other transactions take the project row one after another while the removal waits for it: it keeps its place in the line and releases the claim in the same call", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const work = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const lockProject = () => holding((tx) => tx.$queryRaw`SELECT id FROM projects WHERE id = ${p.id} FOR UPDATE`);
    const second = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Four holders of a second each; each next one asks for the row as soon as the one before has it.
    const first = await lockProject();
    const line = (async () => {
      let current = first;
      for (let i = 0; i < 3; i++) {
        const next = lockProject();
        await second(1000);
        current.release();
        await current.done;
        current = await next;
      }
      await second(1000);
      current.release();
      await current.done;
    })();
    await waitUntilBlockedBy(first.pid);

    // The removal asks for the row behind the second holder and before the third.
    const started = Date.now();
    const res = await remove(admin, teamId, leaver.id);
    const took = Date.now() - started;
    await line;

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ claimsReleased: 1, claimsPending: [] });
    expect(took).toBeLessThan(3000);
    expect((await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId).toBeNull();
  }, 30_000);

  it("the project row is held beyond the time the removal has: nothing of the call waits for it when it answers, a repeated call starts no second run of tries, and the claim goes once the row is free", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const work = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM projects WHERE id = ${p.id} FOR UPDATE`);
    onTestFinished(async () => {
      holder.release();
      await holder.done;
    });
    const watch = store!.db;
    // Who waits for the held row: the first in line is blocked by the holder, the next by the first.
    const waiting = async () =>
      Number((await watch.$queryRaw<{ n: bigint }[]>`
        WITH head AS (SELECT pid FROM pg_stat_activity WHERE ${holder.pid} = ANY(pg_blocking_pids(pid)))
        SELECT (SELECT count(*) FROM head)
             + (SELECT count(*) FROM pg_stat_activity a WHERE EXISTS (SELECT 1 FROM head WHERE head.pid = ANY(pg_blocking_pids(a.pid)))) AS n`)[0]!.n);

    const res = await remove(admin, teamId, leaver.id);
    const atAnswer = await waiting();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ claimsReleased: 0, claimsPending: [{ taskId: work.id, reason: "retry" }] });
    expect(atAnswer).toBe(0);

    // The tries after that answer are under way now. A second call adds none of its own.
    const again = await remove(admin, teamId, leaver.id);
    expect(await again.json()).toMatchObject({ alreadyRemoved: true, claimsPending: [{ taskId: work.id, reason: "retry" }] });
    let most = 0;
    for (const until = Date.now() + 1300; Date.now() < until; ) {
      most = Math.max(most, await waiting());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(most).toBe(1);

    holder.release();
    await holder.done;
    await eventually(async () => (await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId === null, 15_000);
  }, 40_000);

  it("a row the release needs after its project row is held by another transaction: a colleague's write to another task of the project is not kept waiting", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const colleague = await person("colleague");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }, { id: colleague.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const work = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const other = await taskIn(p.id, { status: "open" });
    await db.groundingCohort.create({ data: { taskId: work.id, projectId: p.id, mode: "OFF", protected: false, provenance: "test" } });
    const holder = await holding((tx) => tx.$queryRaw`SELECT "taskId" FROM grounding_cohorts WHERE "taskId" = ${work.id} FOR UPDATE`);
    onTestFinished(async () => {
      holder.release();
      await holder.done;
    });

    const removing = remove(admin, teamId, leaver.id);
    // The release has its project row and waits for the held row.
    await waitUntilBlockedBy(holder.pid);
    const started = Date.now();
    const write = await call(colleague, "PATCH", `/api/tasks/${other.id}`, { description: "meanwhile" });
    const took = Date.now() - started;
    holder.release();
    await holder.done;

    expect(write.status).toBe(200);
    expect(took).toBeLessThan(1500);
    expect((await removing).status).toBe(200);
    await eventually(async () => (await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId === null, 15_000);
  }, 30_000);

  it("no database connection comes free while a claim waits for its release: the removal still answers in its time, with the claim pending", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const busy = await person("busy");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const elsewhere = await team(busy);
    const stuck = await taskIn((await project(teamId)).id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const taskHolder = await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${stuck.id} FOR UPDATE`);
    const rowHolder = await holding((tx) => tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${elsewhere} AND "userId" = ${busy.id} FOR UPDATE`);

    const removing = remove(admin, teamId, leaver.id);
    await eventually(async () => (await db.teamMember.count({ where: { teamId, userId: leaver.id } })) === 0);
    // Token creations in another team, each waiting for the held row on a
    // connection of its own: more of them than the pool has connections.
    const flood = Array.from({ length: 30 }, () => call(busy, "POST", "/api/agent-tokens", { teamId: elsewhere, name: "wait", scopes: [] }));
    const answered = await Promise.race([removing, new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))]);
    rowHolder.release();
    await rowHolder.done;
    await Promise.all(flood);
    taskHolder.release();
    await taskHolder.done;

    expect(answered?.status).toBe(200);
    expect(await answered?.json()).toMatchObject({ claimsReleased: 0, claimsPending: [{ taskId: stuck.id, reason: "retry" }] });
    await eventually(async () => (await db.task.findUniqueOrThrow({ where: { id: stuck.id } })).claimedByUserId === null, 15_000);
  }, 30_000);

  it("the first step gets no database connection in its time: conflict within that time, and the person is still a member", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const busy = await person("busy");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const elsewhere = await team(busy);
    const rowHolder = await holding((tx) => tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${elsewhere} AND "userId" = ${busy.id} FOR UPDATE`);
    // Every other connection of the pool waits for the held row, the rest of the creations wait for a connection.
    const flood = Array.from({ length: 30 }, () => call(busy, "POST", "/api/agent-tokens", { teamId: elsewhere, name: "wait", scopes: [] }));
    const watch = store!.db;
    await eventually(async () => {
      const rows = await watch.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE ${rowHolder.pid} = ANY(pg_blocking_pids(pid))`;
      return Number(rows[0]!.n) >= 9;
    });

    const started = Date.now();
    // The service itself: the route reads the team first and would wait for a connection there.
    const outcome = await Promise.race([
      removeTeamMember({ teamId, actor: { type: "human", userId: admin.id }, targetUserId: leaver.id }).catch((error: unknown) => ({ threw: String(error) })),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
    ]);
    const took = Date.now() - started;
    rowHolder.release();
    await rowHolder.done;
    await Promise.all(flood);

    expect(outcome).toEqual({ ok: false, reason: "conflict" });
    expect(took).toBeLessThan(2500);
    expect(await db.teamMember.count({ where: { teamId, userId: leaver.id } })).toBe(1);
  }, 30_000);

  it("a second removal by an admin releases only what nobody can give back: a claim in a project the person was let into again stays", async () => {
    const admin = await person("admin");
    const guest = await person("guest");
    const teamId = await team(admin);
    const open = await project(teamId);
    const closed = await project(teamId);
    await db.projectMember.create({ data: { projectId: open.id, userId: guest.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    const kept = await taskIn(open.id, { status: "in_progress", claimedByUserId: guest.id, claimedAt: new Date() });
    const orphan = await taskIn(closed.id, { status: "in_progress", claimedByUserId: guest.id, claimedAt: new Date() });

    const res = await remove(admin, teamId, guest.id);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ alreadyRemoved: true, claimsReleased: 1, claimsPending: [] });
    expect((await db.task.findUniqueOrThrow({ where: { id: orphan.id } })).claimedByUserId).toBeNull();
    expect((await db.task.findUniqueOrThrow({ where: { id: kept.id } })).claimedByUserId).toBe(guest.id);
    expect(await db.projectMember.count({ where: { projectId: open.id, userId: guest.id } })).toBe(1);
    // A call for someone who is no member that released a claim says so in an event of its own.
    expect((await audit("team.member_removed", teamId)).map((event) => event.payload)).toEqual([
      expect.objectContaining({ userId: guest.id, alreadyRemoved: true, claimsReleased: 1, claimsPending: 0 }),
    ]);
    expect((await remove(admin, teamId, guest.id)).status).toBe(404);
  });

  it("a project deleted while the removal waits to release a claim in it does not fail the removal", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const doomed = await project(teamId);
    const staying = await project(teamId);
    await taskIn(doomed.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const work = await taskIn(staying.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const holder = await holding(
      (tx) => tx.$queryRaw`SELECT id FROM projects WHERE id = ${doomed.id} FOR UPDATE`,
      (tx) => tx.project.delete({ where: { id: doomed.id } }),
    );

    const pending = remove(admin, teamId, leaver.id);
    await waitUntilBlockedBy(holder.pid);
    holder.release();
    await holder.done;
    const res = await pending;

    expect(res.status).toBe(200);
    expect(((await res.json()) as { claimsPending: unknown[] }).claimsPending).toEqual([]);
    expect(await db.teamMember.count({ where: { teamId, userId: leaver.id } })).toBe(0);
    expect((await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId).toBeNull();
  });
});

// ── The periodic release of claims nobody with access holds ─────────────────

const CLAIM_COLUMNS = ["claimedByUserId", "claimedByAgentId", "claimedAt", "reviewClaimedByUserId", "reviewClaimedByAgentId", "reviewClaimedAt"] as const;
const claimsOf = async (taskId: string) => {
  const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  return Object.fromEntries(CLAIM_COLUMNS.map((column) => [column, row[column]]));
};
const orphanEvents = (projectId: string) => db.auditLog.findMany({ where: { action: "claims.orphan_released", projectId } });
/** The access of `who` to the team ends, as step 1 of a removal does, with no release of the claims. */
const endAccess = (teamId: string, who: Person) => db.teamMember.deleteMany({ where: { teamId, userId: who.id } });

describe("the periodic release of claims whose holder has no access", () => {
  interface World { admin: Person; gone: Person; teamId: string; p: { id: string }; now: Date }
  type Claimed = { task: { id: string }; cleared: (typeof CLAIM_COLUMNS)[number][] };
  interface Arranged { claimed: Claimed[]; released: { claimsReleased: number; agentClaimsReleased: number } | null; scopeTeamId?: string }
  const work = ["claimedByUserId", "claimedAt"] as const;
  const review = ["reviewClaimedByUserId", "reviewClaimedAt"] as const;
  const byAgent = ["claimedByAgentId", "claimedAt"] as const;
  const reviewByAgent = ["reviewClaimedByAgentId", "reviewClaimedAt"] as const;

  it.each<{ name: string; arrange: (w: World) => Promise<Arranged> }>([
    {
      name: "a removed member's work claim and review claim",
      arrange: async (w) => {
        await endAccess(w.teamId, w.gone);
        const mine = await taskIn(w.p.id, { status: "in_progress", claimedByUserId: w.gone.id, claimedAt: w.now });
        const reviewed = await taskIn(w.p.id, { status: "review", claimedByUserId: w.admin.id, claimedAt: w.now, reviewClaimedByUserId: w.gone.id, reviewClaimedAt: w.now });
        return { claimed: [{ task: mine, cleared: [...work] }, { task: reviewed, cleared: [...review] }], released: { claimsReleased: 2, agentClaimsReleased: 0 } };
      },
    },
    {
      name: "a removed member's review claim alone, no other claim of theirs in the team",
      arrange: async (w) => {
        await endAccess(w.teamId, w.gone);
        const reviewed = await taskIn(w.p.id, { status: "review", reviewClaimedByUserId: w.gone.id, reviewClaimedAt: w.now });
        return { claimed: [{ task: reviewed, cleared: [...review] }], released: { claimsReleased: 1, agentClaimsReleased: 0 } };
      },
    },
    {
      name: "the review claim of a revoked token of the team, its creator still a member",
      arrange: async (w: World) => {
        const token = await tokenOf(w.gone, w.teamId);
        await db.agentToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
        const reviewed = await taskIn(w.p.id, { status: "review", reviewClaimedByAgentId: token.id, reviewClaimedAt: w.now });
        return { claimed: [{ task: reviewed, cleared: [...reviewByAgent] }], released: { claimsReleased: 0, agentClaimsReleased: 1 } };
      },
    },
    {
      name: "the review claim of a live token made for another team, its creator without access to the project",
      arrange: async (w: World) => {
        await endAccess(w.teamId, w.gone);
        const token = await tokenOf(w.gone, await team(w.gone));
        const reviewed = await taskIn(w.p.id, { status: "review", reviewClaimedByAgentId: token.id, reviewClaimedAt: w.now });
        return { claimed: [{ task: reviewed, cleared: [...reviewByAgent] }], released: { claimsReleased: 0, agentClaimsReleased: 1 } };
      },
    },
    {
      name: "the claim of a revoked token of the team, its creator still a member",
      arrange: async (w: World) => {
        const token = await tokenOf(w.gone, w.teamId);
        await db.agentToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
        const held = await taskIn(w.p.id, { status: "in_progress", claimedByAgentId: token.id, claimedAt: w.now });
        return { claimed: [{ task: held, cleared: [...byAgent] }], released: { claimsReleased: 0, agentClaimsReleased: 1 } };
      },
    },
    {
      name: "the claim of a revoked token of another team, in a project its creator can still reach",
      arrange: async (w: World) => {
        const homeTeamId = await team(w.gone);
        const token = await tokenOf(w.gone, homeTeamId);
        await db.agentToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
        const held = await taskIn(w.p.id, { status: "in_progress", claimedByAgentId: token.id, claimedAt: w.now });
        // The pair that releases it is the token's team and its creator, not the project's team.
        return { claimed: [{ task: held, cleared: [...byAgent] }], released: { claimsReleased: 0, agentClaimsReleased: 1 }, scopeTeamId: homeTeamId };
      },
    },
    {
      name: "the claim of a live token made for another team, its creator without access to the project",
      arrange: async (w: World) => {
        await endAccess(w.teamId, w.gone);
        const token = await tokenOf(w.gone, await team(w.gone));
        const held = await taskIn(w.p.id, { status: "in_progress", claimedByAgentId: token.id, claimedAt: w.now });
        return { claimed: [{ task: held, cleared: [...byAgent] }], released: { claimsReleased: 0, agentClaimsReleased: 1 } };
      },
    },
    {
      name: "a person let into the team again keeps their claim",
      arrange: async (w: World) => {
        await endAccess(w.teamId, w.gone);
        const held = await taskIn(w.p.id, { status: "in_progress", claimedByUserId: w.gone.id, claimedAt: w.now });
        await db.teamMember.create({ data: { teamId: w.teamId, userId: w.gone.id, role: "HUMAN_MEMBER" } });
        return { claimed: [{ task: held, cleared: [] }], released: null };
      },
    },
    {
      name: "a person with a grant in the project and no team row keeps their claim",
      arrange: async (w: World) => {
        await endAccess(w.teamId, w.gone);
        const held = await taskIn(w.p.id, { status: "in_progress", claimedByUserId: w.gone.id, claimedAt: w.now });
        await db.projectMember.create({ data: { projectId: w.p.id, userId: w.gone.id, role: "PROJECT_CONTRIBUTOR", invitedById: w.admin.id } });
        return { claimed: [{ task: held, cleared: [] }], released: null };
      },
    },
    {
      name: "control: an active member's claims and their live token's claim stay",
      arrange: async (w: World) => {
        const token = await tokenOf(w.gone, w.teamId);
        const mine = await taskIn(w.p.id, { status: "in_progress", claimedByUserId: w.gone.id, claimedAt: w.now });
        const theirs = await taskIn(w.p.id, { status: "in_progress", claimedByAgentId: token.id, claimedAt: w.now });
        return { claimed: [{ task: mine, cleared: [] }, { task: theirs, cleared: [] }], released: null };
      },
    },
    {
      name: "a work claim on a finished task stays as the record of who did the work",
      arrange: async (w: World) => {
        await endAccess(w.teamId, w.gone);
        const finished = await taskIn(w.p.id, { status: "done", claimedByUserId: w.gone.id, claimedAt: w.now });
        return { claimed: [{ task: finished, cleared: [] }], released: null };
      },
    },
  ])("$name", async ({ arrange }) => {
    const admin = await person("admin");
    const gone = await person("gone");
    const teamId = await team(admin, [{ id: gone.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const { claimed, released, scopeTeamId } = await arrange({ admin, gone, teamId, p, now: new Date() });
    const before = await Promise.all(claimed.map(({ task }) => claimsOf(task.id)));

    await sweepOrphanedClaims();
    await sweepOrphanedClaims();

    for (const [i, { task, cleared }] of claimed.entries()) {
      expect(await claimsOf(task.id)).toEqual({ ...before[i], ...Object.fromEntries(cleared.map((column) => [column, null])) });
    }
    // One event for the person in the project, with no actor, naming ids and counts only; the second run found nothing.
    const events = await orphanEvents(p.id);
    if (released === null) {
      expect(events).toEqual([]);
      return;
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorId: null,
      taskId: null,
      payload: { teamId: scopeTeamId ?? teamId, userId: gone.id, projectId: p.id, taskIds: claimed.filter((c) => c.cleared.length).map((c) => c.task.id).sort(), ...released },
    });
    const context = await db.auditLog.findMany({ where: { action: "project.grounding.context_mutated", projectId: p.id } });
    expect(context).toHaveLength(1);
    expect(context[0]).toMatchObject({ actorId: null, payload: { actorType: "system", reason: "orphaned_claim_sweep_grounding_context" } });
  });

  it("a task a merge holds keeps its claim until the merge is over, and the next run releases it", async () => {
    const admin = await person("admin");
    const gone = await person("gone");
    const teamId = await team(admin, [{ id: gone.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    await endAccess(teamId, gone);
    const held = await taskIn(p.id, { status: "in_progress", claimedByUserId: gone.id, claimedAt: new Date(), mergeReservedAt: new Date(), mergeReservedByUserId: admin.id });

    await sweepOrphanedClaims();

    expect((await claimsOf(held.id)).claimedByUserId).toBe(gone.id);
    expect(await orphanEvents(p.id)).toEqual([]);
    await db.task.update({ where: { id: held.id }, data: { mergeReservedAt: null, mergeReservedByUserId: null } });
    await sweepOrphanedClaims();
    expect(await claimsOf(held.id)).toMatchObject({ claimedByUserId: null, claimedAt: null });
    expect(await orphanEvents(p.id)).toHaveLength(1);
  });

  it("a task that a writer has locked is left for the next run, and a project that fails does not stop the others", async () => {
    const admin = await person("admin");
    const gone = await person("gone");
    const teamId = await team(admin, [{ id: gone.id, role: "HUMAN_MEMBER" }]);
    const busy = await project(teamId);
    // Sorts before every GUID, so the failing project is visited first.
    const legacy = await db.project.create({ data: { id: `0-legacy-${U()}`, teamId, name: "Old", slug: `old-${U()}` } });
    const free = await project(teamId);
    await endAccess(teamId, gone);
    const locked = await taskIn(busy.id, { status: "in_progress", claimedByUserId: gone.id, claimedAt: new Date() });
    const refused = await taskIn(legacy.id, { status: "in_progress", claimedByUserId: gone.id, claimedAt: new Date() });
    const released = await taskIn(free.id, { status: "in_progress", claimedByUserId: gone.id, claimedAt: new Date() });
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${locked.id} FOR UPDATE`);

    await sweepOrphanedClaims();
    holder.release();
    await holder.done;

    expect((await claimsOf(released.id)).claimedByUserId).toBeNull();
    expect((await claimsOf(locked.id)).claimedByUserId).toBe(gone.id);
    // The grounding path refuses a project whose id is not a GUID, every time.
    expect((await claimsOf(refused.id)).claimedByUserId).toBe(gone.id);
    await sweepOrphanedClaims();
    expect((await claimsOf(locked.id)).claimedByUserId).toBeNull();
    expect((await orphanEvents(busy.id)).length + (await orphanEvents(free.id)).length).toBe(2);
  }, 30_000);
});

// ── What a person made before the removal ───────────────────────────────────

const mintLink = async (who: Person, projectId: string, role: string) => {
  const res = await call(who, "POST", `/api/projects/${projectId}/invites`, { role });
  expect(res.status).toBe(201);
  return ((await res.json()) as { plainToken: string }).plainToken;
};
const redeem = (who: Person, token: string) => call(who, "POST", "/api/invites/accept", { token });
const preview = (who: Person, token: string) => call(who, "POST", "/api/invites/preview", { token });

describe("a project link outlives its creator's right to make it only until it is redeemed", () => {
  it.each([
    { name: "a PROJECT_ADMIN link of a team admin who is still an admin", role: "PROJECT_ADMIN", change: "none", by: "guest", status: 201 },
    { name: "a PROJECT_ADMIN link redeemed by the removed admin himself", role: "PROJECT_ADMIN", change: "removed", by: "creator", status: 400 },
    { name: "a PROJECT_ADMIN link redeemed by someone else after the admin was removed", role: "PROJECT_ADMIN", change: "removed", by: "guest", status: 400 },
    { name: "a PROJECT_ADMIN link after the admin was demoted to member", role: "PROJECT_ADMIN", change: "demoted", by: "guest", status: 400 },
    { name: "a PROJECT_ADMIN link of a team admin who also holds the project grant, after the demotion to member", role: "PROJECT_ADMIN", change: "demoted-with-grant", by: "guest", status: 400 },
    { name: "a contributor link after the team admin was removed", role: "PROJECT_CONTRIBUTOR", change: "removed", by: "guest", status: 400 },
    { name: "a contributor link of a project admin whose grant was removed", role: "PROJECT_CONTRIBUTOR", change: "grant-removed", by: "guest", status: 400 },
    { name: "a contributor link of a project admin who still has the grant", role: "PROJECT_CONTRIBUTOR", change: "none-grant", by: "guest", status: 201 },
  ])("$name: $status", async ({ role, change, by, status }) => {
    const admin = await person("admin");
    const eve = await person("eve");
    const guest = await person("guest");
    const viaGrant = change === "grant-removed" || change === "none-grant";
    const teamId = await team(admin, viaGrant ? [] : [{ id: eve.id, role: "ADMIN" }]);
    const p = await project(teamId);
    if (viaGrant || change === "demoted-with-grant") await db.projectMember.create({ data: { projectId: p.id, userId: eve.id, role: "PROJECT_ADMIN", invitedById: admin.id } });
    const token = await mintLink(eve, p.id, role);
    if (change === "removed") expect((await remove(admin, teamId, eve.id)).status).toBe(200);
    if (change === "demoted" || change === "demoted-with-grant") expect((await invite(admin, teamId, eve.id, "HUMAN_MEMBER")).status).toBe(201);
    if (change === "grant-removed") expect((await call(admin, "DELETE", `/api/projects/${p.id}/members/${eve.id}`)).status).toBe(200);
    const redeemer = by === "creator" ? eve : guest;

    // The lists tell the same story as the redemption: a link that cannot be
    // redeemed shows as expired and is not counted as pending.
    const listed = (await (await call(admin, "GET", `/api/projects/${p.id}/invites`)).json()) as { invites: { status: string }[] };
    expect(listed.invites.map((i) => i.status)).toEqual([status === 201 ? "pending" : "expired"]);
    const shares = (await (await call(admin, "GET", "/api/admin/project-shares")).json()) as { projects: { projectId: string; pendingInviteCount: number }[] };
    expect(shares.projects.find((x) => x.projectId === p.id)?.pendingInviteCount ?? 0).toBe(status === 201 ? 1 : 0);

    const res = await redeem(redeemer, token);
    const previewed = await preview(redeemer, token);

    expect(res.status).toBe(status);
    if (status === 201) {
      expect((await call(redeemer, "GET", `/api/projects/${p.id}`)).status).toBe(200);
      return;
    }
    // Dead like an expired link: same answer, not consumed, no access.
    expect(await res.json()).toEqual({ error: "expired", message: "Invite has expired" });
    expect(previewed.status).toBe(400);
    expect((await db.projectInvite.findFirstOrThrow({ where: { projectId: p.id } })).consumedAt).toBeNull();
    expect(await db.projectMember.count({ where: { projectId: p.id, userId: redeemer.id } })).toBe(0);
    expect((await call(redeemer, "GET", `/api/projects/${p.id}`)).status).toBe(403);
  });

  it("a redeem that waits for the creator's membership row reads the removal that follows and is refused", async () => {
    const admin = await person("admin");
    const eve = await person("eve");
    const guest = await person("guest");
    const teamId = await team(admin, [{ id: eve.id, role: "ADMIN" }]);
    const p = await project(teamId);
    const token = await mintLink(eve, p.id, "PROJECT_ADMIN");
    let holderPid = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.$transaction(
      async (tx) => {
        holderPid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
        await tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${eve.id} FOR UPDATE`;
        locked();
        await gate;
        await tx.teamMember.deleteMany({ where: { teamId, userId: eve.id } });
      },
      { timeout: 30_000 },
    );
    await lockTaken;

    const pending = redeem(guest, token);
    await waitUntilBlockedBy(holderPid);
    release();
    await holder;
    const res = await pending;

    expect(res.status).toBe(400);
    expect(await db.projectMember.count({ where: { projectId: p.id, userId: guest.id } })).toBe(0);
    expect((await db.projectInvite.findFirstOrThrow({ where: { projectId: p.id } })).consumedAt).toBeNull();
  });

  it("ends the open links, invitations and signals the person made or has in this team, read or not, and only those", async () => {
    const admin = await person("admin");
    const eve = await person("eve");
    const guest = await person("guest");
    const teamId = await team(admin, [{ id: eve.id, role: "ADMIN" }]);
    const otherTeamId = await team(eve);
    const p = await project(teamId);
    const elsewhere = await project(otherTeamId);
    const eves = await mintLink(eve, p.id, "PROJECT_CONTRIBUTOR");
    const eveElsewhere = await mintLink(eve, elsewhere.id, "PROJECT_CONTRIBUTOR");
    const admins = await mintLink(admin, p.id, "PROJECT_CONTRIBUTOR");
    // A link that was used or has run out already: its dates are history and stay.
    const usedAt = new Date(Date.now() + 3_600_000);
    const lapsedAt = new Date(Date.now() - 3_600_000);
    const history = (tokenHash: string, expiresAt: Date, consumed: boolean) =>
      db.projectInvite.create({ data: { projectId: p.id, tokenHash, role: "PROJECT_CONTRIBUTOR", createdById: eve.id, expiresAt, ...(consumed ? { consumedAt: new Date(), consumedById: guest.id } : {}) } });
    const used = await history(`used-${U()}`, usedAt, true);
    const lapsed = await history(`lapsed-${U()}`, lapsedAt, false);
    const sent = await db.teamInvite.create({ data: { teamId, userId: guest.id, role: "ADMIN", invitedById: eve.id, expiresAt: new Date(Date.now() + 86_400_000) } });
    const sentElsewhere = await db.teamInvite.create({ data: { teamId: otherTeamId, userId: guest.id, role: "ADMIN", invitedById: eve.id, expiresAt: new Date(Date.now() + 86_400_000) } });
    const task = await taskIn(p.id);
    const otherTask = await taskIn(elsewhere.id);
    const signal = (userId: string, taskId: string, projectId: string, acknowledgedAt: Date | null = null) =>
      db.signal.create({ data: { type: "review_needed", taskId, projectId, recipientUserId: userId, context: {}, acknowledgedAt } });
    const waiting = await signal(eve.id, task.id, p.id);
    const read = await signal(eve.id, task.id, p.id, new Date());
    const otherTeams = await signal(eve.id, otherTask.id, elsewhere.id);
    const colleagues = await signal(admin.id, task.id, p.id);

    const res = await remove(admin, teamId, eve.id);

    expect(res.status).toBe(200);
    const linkEnds = async (token: string) => (await db.projectInvite.findFirstOrThrow({ where: { tokenHash: createHash("sha256").update(token).digest("hex") } })).expiresAt;
    expect((await linkEnds(eves)).getTime()).toBeLessThanOrEqual(Date.now());
    expect((await linkEnds(eveElsewhere)).getTime()).toBeGreaterThan(Date.now());
    expect((await linkEnds(admins)).getTime()).toBeGreaterThan(Date.now());
    expect((await db.projectInvite.findUniqueOrThrow({ where: { id: used.id } })).expiresAt.getTime()).toBe(usedAt.getTime());
    expect((await db.projectInvite.findUniqueOrThrow({ where: { id: lapsed.id } })).expiresAt.getTime()).toBe(lapsedAt.getTime());
    expect(await db.teamInvite.count({ where: { id: sent.id } })).toBe(0);
    expect(await db.teamInvite.count({ where: { id: sentElsewhere.id } })).toBe(1);
    expect(await db.signal.findMany({ where: { id: { in: [waiting.id, read.id, otherTeams.id, colleagues.id] } }, select: { id: true }, orderBy: { id: "asc" } }))
      .toEqual([otherTeams.id, colleagues.id].sort().map((id) => ({ id })));
    expect((await audit("team.member_removed", teamId))[0]!.payload).toMatchObject({ projectLinksEnded: 1, signalsRemoved: 2 });
  });
});

describe("an agent token made while the creator is being removed", () => {
  const tokenBody = (teamId: string) => ({ teamId, name: "late", scopes: [] });


  it("is refused when the removal commits between the admin check and the insert", async () => {
    const admin = await person("admin");
    const eve = await person("eve");
    const teamId = await team(admin, [{ id: eve.id, role: "ADMIN" }]);
    let holderPid = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.$transaction(
      async (tx) => {
        holderPid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
        await tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${eve.id} FOR UPDATE`;
        locked();
        await gate;
        await tx.teamMember.deleteMany({ where: { teamId, userId: eve.id } });
      },
      { timeout: 30_000 },
    );
    await lockTaken;

    const pending = call(eve, "POST", "/api/agent-tokens", tokenBody(teamId));
    await waitUntilBlockedBy(holderPid);
    release();
    await holder;
    const res = await pending;

    expect(res.status).toBe(403);
    expect(await db.agentToken.count({ where: { createdById: eve.id } })).toBe(0);
  });

  it("is made normally by an admin who stays", async () => {
    const admin = await person("admin");
    const teamId = await team(admin);

    const res = await call(admin, "POST", "/api/agent-tokens", tokenBody(teamId));

    expect(res.status).toBe(201);
    expect(await db.agentToken.count({ where: { createdById: admin.id, teamId, revokedAt: null } })).toBe(1);
  });
});

describe("claims of other people on the same task", () => {
  const fixture = async () => {
    const admin = await person("admin");
    const worker = await person("worker");
    const reviewer = await person("reviewer");
    const teamId = await team(admin, [{ id: worker.id, role: "HUMAN_MEMBER" }, { id: reviewer.id, role: "REVIEWER" }]);
    const p = await project(teamId);
    await db.project.update({ where: { id: p.id }, data: { governanceMode: "REQUIRES_DISTINCT_REVIEWER", requireDistinctReviewer: true } });
    const worked = new Date(Date.now() - 3_600_000);
    const t = await taskIn(p.id, { status: "review", claimedByUserId: worker.id, claimedAt: worked, reviewClaimedByUserId: reviewer.id, reviewClaimedAt: new Date() });
    return { admin, worker, reviewer, teamId, p, t, worked };
  };
  const removals = [
    { via: "the team", run: (f: Awaited<ReturnType<typeof fixture>>, id: string) => remove(f.admin, f.teamId, id) },
    { via: "the project", run: (f: Awaited<ReturnType<typeof fixture>>, id: string) => call(f.admin, "DELETE", `/api/projects/${f.p.id}/members/${id}`) },
  ];

  it.each(removals)("removing the reviewer from $via leaves the worker's claim, with its time", async ({ run }) => {
    const f = await fixture();
    // Through the project route the person needs a grant of their own.
    await db.projectMember.create({ data: { projectId: f.p.id, userId: f.reviewer.id, role: "PROJECT_CONTRIBUTOR", invitedById: f.admin.id } });

    const res = await run(f, f.reviewer.id);

    expect(res.status).toBe(200);
    const after = await db.task.findUniqueOrThrow({ where: { id: f.t.id } });
    expect(after).toMatchObject({ claimedByUserId: f.worker.id, reviewClaimedByUserId: null, reviewClaimedAt: null });
    expect(after.claimedAt?.getTime()).toBe(f.worked.getTime());
  });

  it.each(removals)("removing the worker from $via leaves the reviewer's claim", async ({ run }) => {
    const f = await fixture();
    await db.projectMember.create({ data: { projectId: f.p.id, userId: f.worker.id, role: "PROJECT_CONTRIBUTOR", invitedById: f.admin.id } });

    const res = await run(f, f.worker.id);

    expect(res.status).toBe(200);
    const after = await db.task.findUniqueOrThrow({ where: { id: f.t.id } });
    expect(after).toMatchObject({ claimedByUserId: null, claimedAt: null, reviewClaimedByUserId: f.reviewer.id });
    expect(after.reviewClaimedAt).toBeInstanceOf(Date);
  });

  it("removing a reviewer leaves the time of the work claim of an agent token on the task", async () => {
    const f = await fixture();
    const agent = await tokenOf(f.admin, f.teamId);
    await db.task.update({ where: { id: f.t.id }, data: { claimedByUserId: null, claimedByAgentId: agent.id } });

    const res = await remove(f.admin, f.teamId, f.reviewer.id);

    expect(res.status).toBe(200);
    const after = await db.task.findUniqueOrThrow({ where: { id: f.t.id } });
    expect(after).toMatchObject({ claimedByAgentId: agent.id, reviewClaimedByUserId: null });
    expect(after.claimedAt?.getTime()).toBe(f.worked.getTime());
  });
});

describe("refusals of the removal that are not about the last admin", () => {
  it.each([
    { name: "a deadlock the database resolved against the removal", code: "P2010", meta: { code: "40P01" }, status: 409 },
    { name: "a deadlock reported as a write conflict", code: "P2034", meta: undefined, status: 409 },
    { name: "a lock wait over its limit", code: "P2010", meta: { code: "55P03" }, status: 409 },
    { name: "a missing table", code: "P2010", meta: { code: "42P01" }, status: 500 },
    { name: "a constraint violation on a foreign key", code: "P2003", meta: undefined, status: 500 },
  ])("$name in every attempt of the first step answers $status, and nothing changes", async ({ code, meta, status }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    await project(teamId);
    const { Prisma } = await import("@prisma/client");
    const { logger } = await import("../../src/lib/logger.js");
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failing = vi.spyOn(db, "$transaction").mockRejectedValue(new Prisma.PrismaClientKnownRequestError("database said no", { code, clientVersion: "test", meta }));
    let res: Response;
    let logs: unknown[][];
    let attempts: number;
    try {
      res = await remove(admin, teamId, leaver.id);
      logs = logged.mock.calls.filter((call) => call[1] === "team member removal failed");
      attempts = failing.mock.calls.length;
    } finally {
      failing.mockRestore();
      logged.mockRestore();
    }

    expect(res.status).toBe(status);
    // A conflict is something to try again, and was tried again here; a
    // database fault is logged with the people it concerned.
    if (status === 409) {
      expect(((await res.json()) as { error: string }).error).toBe("conflict");
      expect(logs).toEqual([]);
      expect(attempts).toBe(3);
    } else {
      expect(logs).toEqual([[expect.objectContaining({ teamId, targetUserId: leaver.id }), "team member removal failed"]]);
      expect(attempts).toBe(1);
    }
    expect(await db.teamMember.count({ where: { teamId, userId: leaver.id } })).toBe(1);
  });

  it.each([
    { name: "the last read of the call, of the claims still there", when: "call" },
    { name: "the read of a round of tries after the answer", when: "after" },
  ] as const)("the database fails in $name: logged as an error with the people it concerned, and the release goes on", async ({ when }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    // For the read after the answer the claim has to be pending at the answer: a merge holds its task until then.
    const work = await taskIn(p.id, {
      status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date(),
      ...(when === "after" ? { mergeReservedAt: new Date(), mergeReservedByUserId: admin.id } : {}),
    });
    const { logger } = await import("../../src/lib/logger.js");
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const message = "team member removal: claims could not be read";
    // Rounds of tries left over from earlier tests in this file read through the same mock and log for their own
    // team, so only this team's lines count.
    const logs = () => logged.mock.calls.filter((call) => call[1] === message && (call[0] as { teamId?: string } | undefined)?.teamId === teamId);
    const one = [[expect.objectContaining({ teamId, targetUserId: leaver.id }), message]];
    // The tasks cannot be read outside a transaction: that is the read of the claims still there.
    const fail = () => vi.spyOn(db.task, "findMany").mockRejectedValue(new Error("database said no"));
    let failing: { mockRestore: () => void } | undefined;
    onTestFinished(() => {
      failing?.mockRestore();
      logged.mockRestore();
    });

    if (when === "call") failing = fail();
    const res = await remove(admin, teamId, leaver.id);
    if (when === "after") failing = fail();

    expect(res.status).toBe(200);
    if (when === "call") {
      // The answer is built from what the call wrote: the claim it released is not listed as pending.
      expect(await res.json()).toMatchObject({ claimsReleased: 1, claimsPending: [] });
      expect(logs()).toEqual(one);
    } else {
      expect(await res.json()).toMatchObject({ claimsReleased: 0, claimsPending: [{ taskId: work.id }] });
      await eventually(async () => logs().length > 0);
      failing!.mockRestore();
      expect(logs()).toEqual(one);
      // The run of tries did not end with that round: once the hold is gone a later round releases the claim.
      await db.task.update({ where: { id: work.id }, data: { mergeReservedAt: null, mergeReservedByUserId: null } });
      await eventually(async () => (await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId === null, 15_000);
    }
    expect((await db.task.findUniqueOrThrow({ where: { id: work.id } })).claimedByUserId).toBeNull();
  }, 30_000);

  it("the person's team row held by another writer beyond the wait of the first step: 409 conflict within seconds, and nothing changes", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const mine = await tokenOf(leaver, teamId);
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${leaver.id} FOR UPDATE`);

    const started = Date.now();
    const res = await remove(admin, teamId, leaver.id);
    const took = Date.now() - started;
    holder.release();
    await holder.done;

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("conflict");
    expect(took).toBeGreaterThan(2000);
    expect(took).toBeLessThan(8000);
    expect(await db.teamMember.count({ where: { teamId, userId: leaver.id } })).toBe(1);
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: mine.id } })).revokedAt).toBeNull();
    expect(await audit("team.member_removed", teamId)).toHaveLength(0);
  }, 20_000);
});

describe("a removal that drops claims also drops the grounding context built on them", () => {
  it("supersedes the active attempt of a released task and raises the context revision", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const claimed = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: new Date() });
    const untouched = await taskIn(p.id, { status: "in_progress" });
    const seed = async (taskId: string) => {
      await db.groundingBinding.create({
        data: { taskId, projectId: p.id, audience: "a", subjectMode: "TASK_SPEC", policyId: "p", policyRevision: "1", policySha256: "b".repeat(64), contextRevision: 1, contextDigest: "d" },
      });
      const attempt = await db.groundingAttempt.create({
        data: { taskId, contextRevision: 1, contextDigest: "d", contextBytes: Buffer.from("x"), target: {}, intent: "i", nonce: randomUUID(), actorType: "human", actorId: admin.id, createdAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) },
      });
      await db.groundingBinding.update({ where: { taskId }, data: { activeAttemptId: attempt.id } });
      return attempt.id;
    };
    const claimedAttempt = await seed(claimed.id);
    await seed(untouched.id);

    const res = await remove(admin, teamId, leaver.id);

    expect(res.status).toBe(200);
    expect(await db.groundingAttempt.findUniqueOrThrow({ where: { id: claimedAttempt } })).toMatchObject({ state: "SUPERSEDED" });
    expect(await db.groundingBinding.findUniqueOrThrow({ where: { taskId: claimed.id } })).toMatchObject({ activeAttemptId: null, contextRevision: 2 });
    // A task nobody released keeps its context.
    expect(await db.groundingBinding.findUniqueOrThrow({ where: { taskId: untouched.id } })).toMatchObject({ contextRevision: 1 });
    expect(await db.auditLog.count({ where: { action: "project.grounding.context_mutated", projectId: p.id } })).toBe(1);
  });

  it("writes no context audit row when the removal released no claim", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    await taskIn(p.id, { status: "in_progress" });

    expect((await remove(admin, teamId, leaver.id)).status).toBe(200);

    expect(await db.auditLog.count({ where: { action: "project.grounding.context_mutated", projectId: p.id } })).toBe(0);
  });
});

describe("the last admin under concurrent changes", () => {
  const ROUNDS = 12;

  it("two admins leaving at the same moment: one leaves, the other is the last admin and stays", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const first = await person("admin");
      const second = await person("admin2");
      const teamId = await team(first, [{ id: second.id, role: "ADMIN" }]);

      const results = await Promise.all([remove(first, teamId, first.id), remove(second, teamId, second.id)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await adminCount(teamId)).toBe(1);
    }
  });

  it("two admins removing or demoting each other at the same moment never leave the team without an admin", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const first = await person("admin");
      const second = await person("admin2");
      const teamId = await team(first, [{ id: second.id, role: "ADMIN" }]);

      const results = await Promise.all([
        remove(first, teamId, second.id),
        call(second, "POST", `/api/teams/${teamId}/members`, { userId: first.id, role: "HUMAN_MEMBER" }),
      ]);

      expect(results.every((r) => r.status < 500)).toBe(true);
      expect(await adminCount(teamId)).toBeGreaterThanOrEqual(1);
    }
  });

  /** Writes the demotion of `who` in a transaction that stays open until the returned `commit()`. */
  async function demotionInFlight(teamId: string, who: Person) {
    let pid = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const demotionWritten = new Promise<void>((resolve) => { written = resolve; });
    const holder = db.$transaction(
      async (tx) => {
        pid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
        await tx.teamMember.update({ where: { teamId_userId: { teamId, userId: who.id } }, data: { role: "HUMAN_MEMBER" } });
        written();
        await gate;
      },
      { timeout: 30_000 },
    );
    await demotionWritten;
    return {
      /** Waits until a statement hangs on the open demotion, then commits it. */
      async commitOnceBlocked() {
        await waitUntilBlockedBy(pid);
        release();
        await holder;
      },
    };
  }

  it("a removal that waits for a demotion of the acting admin reads the demotion and is refused", async () => {
    const first = await person("admin");
    const second = await person("admin2");
    const teamId = await team(first, [{ id: second.id, role: "ADMIN" }]);
    const demotion = await demotionInFlight(teamId, second);

    const pending = remove(second, teamId, first.id);
    await demotion.commitOnceBlocked();
    const res = await pending;

    expect(res.status).toBe(403);
    expect(await adminCount(teamId)).toBe(1);
    expect(await db.teamMember.count({ where: { teamId, userId: first.id } })).toBe(1);
  });

  it("a role change that waits for a demotion of the acting admin reads the demotion and is refused", async () => {
    const first = await person("admin");
    const second = await person("admin2");
    const teamId = await team(first, [{ id: second.id, role: "ADMIN" }]);
    const demotion = await demotionInFlight(teamId, second);

    const pending = call(second, "POST", `/api/teams/${teamId}/members`, { userId: first.id, role: "HUMAN_MEMBER" });
    await demotion.commitOnceBlocked();
    const res = await pending;

    expect(res.status).toBe(403);
    expect((await members(teamId)).find((m) => m.userId === first.id)!.role).toBe("ADMIN");
  });
});

describe("POST /teams/:id/members names the person by exact login", () => {
  it("invites by login like by user id, and answers 404 for any login that is not exactly a user's", async () => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);

    const byLogin = await call(admin, "POST", `/api/teams/${teamId}/members`, { login: target.login, role: "REVIEWER" });
    expect(byLogin.status).toBe(201);
    expect(await byLogin.json()).toMatchObject({ invite: { teamId, userId: target.id, role: "REVIEWER", invitedById: admin.id } });

    for (const login of [target.login.slice(0, -1), target.login.toUpperCase(), ` ${target.login}`, `${target.login}%`, "%"]) {
      expect((await call(admin, "POST", `/api/teams/${teamId}/members`, { login })).status).toBe(404);
    }
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(1);
  });

  it.each([
    { name: "both userId and login", body: (p: Person) => ({ userId: p.id, login: p.login }) },
    { name: "neither", body: () => ({ role: "ADMIN" }) },
    { name: "an empty login", body: () => ({ login: "" }) },
  ])("answers 400 for $name and writes nothing", async ({ body }) => {
    const admin = await person("admin");
    const target = await person("target");
    const teamId = await team(admin);

    const res = await call(admin, "POST", `/api/teams/${teamId}/members`, body(target));

    expect(res.status).toBe(400);
    expect(await db.teamInvite.count({ where: { teamId } })).toBe(0);
  });

  it("changes the role of a member named by login at once", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);

    const res = await call(admin, "POST", `/api/teams/${teamId}/members`, { login: member.login, role: "REVIEWER" });

    expect(res.status).toBe(201);
    expect((await members(teamId)).find((m) => m.userId === member.id)!.role).toBe("REVIEWER");
  });
});

describe("GET /teams/:id", () => {
  it("shows an admin how many agent tokens each member made for the team, and shows a plain member no token data", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const reviewer = await person("reviewer");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }, { id: reviewer.id, role: "REVIEWER" }]);
    await tokenOf(member, teamId);
    await tokenOf(member, teamId);
    const revoked = await tokenOf(member, teamId);
    await db.agentToken.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
    type View = { team: { members: { userId: string; agentTokenCount?: number; user: { login: string } }[] } };

    const asAdmin = (await (await call(admin, "GET", `/api/teams/${teamId}`)).json()) as View;
    const asMember = (await (await call(member, "GET", `/api/teams/${teamId}`)).json()) as View;

    const asReviewer = (await (await call(reviewer, "GET", `/api/teams/${teamId}`)).json()) as View;

    expect(Object.fromEntries(asAdmin.team.members.map((m) => [m.userId, m.agentTokenCount]))).toEqual({ [admin.id]: 0, [member.id]: 2, [reviewer.id]: 0 });
    expect(asMember.team.members.map((m) => m.user.login).sort()).toEqual([admin.login, member.login, reviewer.login].sort());
    // Only admins see token data, whatever else a role may do.
    for (const view of [asMember, asReviewer]) expect(view.team.members.every((m) => !("agentTokenCount" in m))).toBe(true);
  });
});

// The raw statements bind their timestamps independent of the session time zone
// of the connection: the columns are timestamp without time zone, which Prisma
// reads and writes as UTC, so a Date or now() bound raw is shifted by the zone
// offset on a connection that is not set to UTC.
describe.each(["America/Los_Angeles", "Pacific/Kiritimati", "Europe/Berlin"])(
  "on a connection whose session time zone is %s",
  (zone) => {
    let tzClient: PrismaClient;
    let appDb: PrismaClient | undefined;

    beforeAll(async () => {
      // One connection, so the SET holds for every statement of the test.
      tzClient = store!.connect(1);
      await tzClient.$executeRawUnsafe(`SET TIME ZONE '${zone}'`);
    });
    afterAll(async () => { await tzClient.$disconnect(); });
    beforeEach(() => { appDb = shared.db; shared.db = tzClient; });
    afterEach(() => { shared.db = appDb; });

    const near = (value: Date, expected: number) => Math.abs(value.getTime() - expected) < 5_000;

    it("creates, lists and accepts an invite with timestamps equal to what Prisma reads, and refuses one that expired an hour ago", async () => {
      const admin = await person("admin");
      const target = await person("target");
      const late = await person("late");
      const teamId = await team(admin);
      const before = Date.now();

      const created = (await (await invite(admin, teamId, target.id)).json()) as { invite: { id: string } };
      const stored = await db.teamInvite.findUniqueOrThrow({ where: { id: created.invite.id } });
      expect(near(stored.expiresAt, before + 7 * 24 * 60 * 60 * 1000)).toBe(true);
      expect(near(stored.createdAt, before)).toBe(true);
      expect(near(stored.updatedAt, before)).toBe(true);

      const listed = (await (await call(target, "GET", "/api/team-invites")).json()) as { invites: { id: string }[] };
      expect(listed.invites.map((i) => i.id)).toEqual([created.invite.id]);

      expect((await call(target, "POST", `/api/team-invites/${created.invite.id}/accept`)).status).toBe(200);
      const member = await db.teamMember.findFirstOrThrow({ where: { teamId, userId: target.id } });
      expect(near(member.createdAt, before)).toBe(true);

      const expired = await db.teamInvite.create({
        data: { teamId, userId: late.id, role: "HUMAN_MEMBER", invitedById: admin.id, expiresAt: new Date(Date.now() - 60 * 60 * 1000) },
      });
      expect((await (await call(late, "GET", "/api/team-invites")).json())).toEqual({ invites: [] });
      expect((await call(late, "POST", `/api/team-invites/${expired.id}/accept`)).status).toBe(404);
      expect(await db.teamMember.count({ where: { teamId, userId: late.id } })).toBe(0);
    });
  },
);

// ── Writers that meet the removal ──────────────────────────────────────────

type Tx = Prisma.TransactionClient;

/** A transaction of its own that takes `lock`, keeps it until `release()`, then runs `after` and commits. `pid` is its backend. */
async function holding(lock: (tx: Tx) => Promise<unknown>, after?: (tx: Tx) => Promise<unknown>) {
  let pid = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
  const done = db.$transaction(
    async (tx) => {
      pid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
      await lock(tx);
      locked();
      await gate;
      await after?.(tx);
    },
    { timeout: 30_000 },
  );
  await lockTaken;
  return { pid, release, done };
}

/** Polls until at least `n` statements wait for some lock, or until `done` says there is nothing left to wait for. */
async function waitUntilBlocked(n: number, done: () => boolean = () => false) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
    if (Number(rows[0]!.n) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} statements waited for a lock within 5 s`);
}

describe("a link redemption and the removal of its creator at the same moment, in either order", () => {
  it.each([
    { removal: "team", first: "redemption" },
    { removal: "project", first: "redemption" },
    { removal: "team", first: "removal" },
    { removal: "project", first: "removal" },
  ] as const)("$removal removal with the $first first: no failure, the later one reads what the earlier one left", async ({ removal, first }) => {
    const admin = await person("admin");
    const eve = await person("eve");
    const guest = await person("guest");
    const teamId = await team(admin, [{ id: eve.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    await db.projectMember.create({ data: { projectId: p.id, userId: eve.id, role: "PROJECT_ADMIN", invitedById: admin.id } });
    const token = await mintLink(eve, p.id, "PROJECT_CONTRIBUTOR");
    const link = await db.projectInvite.findFirstOrThrow({ where: { projectId: p.id } });
    const work = await taskIn(p.id, { status: "in_progress", claimedByUserId: eve.id, claimedAt: new Date() });
    const evesToken = await tokenOf(eve, teamId);
    const removeEve = () => (removal === "team" ? remove(admin, teamId, eve.id) : call(admin, "DELETE", `/api/projects/${p.id}/members/${eve.id}`));
    const redeemIt = () => redeem(guest, token);
    // The first request is held up at a lock the second one does not need;
    // the second then meets the locks the first one already holds. The team
    // removal is held at the last row its first step locks (a token of the
    // person), the project removal at a task.
    const holder = first === "redemption"
      ? await holding((tx) => tx.$queryRaw`SELECT id FROM project_invites WHERE id = ${link.id} FOR UPDATE`)
      : removal === "team"
        ? await holding((tx) => tx.$queryRaw`SELECT id FROM agent_tokens WHERE id = ${evesToken.id} FOR UPDATE`)
        : await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${work.id} FOR UPDATE`);

    const earlier = first === "redemption" ? redeemIt() : removeEve();
    await waitUntilBlockedBy(holder.pid);
    const later = first === "redemption" ? removeEve() : redeemIt();
    await waitUntilBlocked(2);
    holder.release();
    await holder.done;
    const [redemption, removed] = first === "redemption" ? [await earlier, await later] : [await later, await earlier];

    expect(removed.status).toBe(200);
    if (first === "redemption") {
      // The link was good when it was redeemed.
      expect(redemption.status).toBe(201);
      expect(await db.projectMember.count({ where: { projectId: p.id, userId: guest.id } })).toBe(1);
    } else {
      expect(redemption.status).toBe(400);
      expect(await redemption.json()).toEqual({ error: "expired", message: "Invite has expired" });
      expect(await db.projectMember.count({ where: { projectId: p.id, userId: guest.id } })).toBe(0);
    }
    expect(await db.projectMember.count({ where: { projectId: p.id, userId: eve.id } })).toBe(0);
    expect(await db.teamMember.count({ where: { teamId, userId: eve.id } })).toBe(removal === "team" ? 0 : 1);
  });

  it("two people redeeming one link at the same moment: one gets in, the other is told it was used", async () => {
    const admin = await person("admin");
    const first = await person("first");
    const second = await person("second");
    const teamId = await team(admin);
    const p = await project(teamId);
    const token = await mintLink(admin, p.id, "PROJECT_CONTRIBUTOR");
    const link = await db.projectInvite.findFirstOrThrow({ where: { projectId: p.id } });
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM project_invites WHERE id = ${link.id} FOR UPDATE`);

    const both = [redeem(first, token), redeem(second, token)];
    await waitUntilBlocked(2);
    holder.release();
    await holder.done;
    const results = await Promise.all(both);

    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    const refused = results.find((r) => r.status === 400)!;
    expect(await refused.json()).toEqual({ error: "consumed", message: "Invite already used" });
    expect(await db.projectMember.count({ where: { projectId: p.id, userId: { in: [first.id, second.id] } } })).toBe(1);
    const taken = await db.projectInvite.findUniqueOrThrow({ where: { id: link.id } });
    expect(taken.consumedById).toBe((await db.projectMember.findFirstOrThrow({ where: { projectId: p.id, userId: { in: [first.id, second.id] } } })).userId);
  });
});

describe("a removal waits for the writers it meets and then sees what they left", () => {
  const tokenBody = (teamId: string) => ({ teamId, name: "race", scopes: [] });

  it("a token creation that waits while its creator is demoted makes no token", async () => {
    const admin = await person("admin");
    const eve = await person("eve");
    const teamId = await team(admin, [{ id: eve.id, role: "ADMIN" }]);
    const holder = await holding(
      (tx) => tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${eve.id} FOR UPDATE`,
      (tx) => tx.teamMember.updateMany({ where: { teamId, userId: eve.id }, data: { role: "HUMAN_MEMBER" } }),
    );

    const pending = call(eve, "POST", "/api/agent-tokens", tokenBody(teamId));
    await waitUntilBlockedBy(holder.pid);
    holder.release();
    await holder.done;

    expect((await pending).status).toBe(403);
    expect(await db.agentToken.count({ where: { createdById: eve.id } })).toBe(0);
  });

  it.each([
    { writer: "an admin reassigns a work claim to the person", removal: "team", claim: "work", status: 409 },
    { writer: "an admin reassigns a review claim to the person", removal: "team", claim: "review", status: 409 },
    { writer: "an admin reassigns a work claim to a token of the person", removal: "team", claim: "token", status: 409 },
    { writer: "the person claims a task", removal: "team", claim: "own", status: 403 },
    { writer: "an admin reassigns a work claim to the person", removal: "project", claim: "work", status: 409 },
    { writer: "an admin reassigns a review claim to the person", removal: "project", claim: "review", status: 409 },
  ] as const)("$writer while the $removal removal is under way: $status, and the person holds no claim afterwards", async ({ removal, claim, status }) => {
    const admin = await person("admin");
    const colleague = await person("colleague");
    const leaver = await person("leaver");
    // Removed from the team, or (not a team member) from the one project they were let into.
    const teamId = await team(admin, [{ id: colleague.id, role: "HUMAN_MEMBER" }, ...(removal === "team" ? [{ id: leaver.id, role: "HUMAN_MEMBER" as const }] : [])]);
    const p = await project(teamId);
    if (removal === "project") await db.projectMember.create({ data: { projectId: p.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    const now = new Date();
    // The project removal stops at this task, with the project already locked;
    // the team removal stops at a token of the person, with their team row
    // already locked.
    const held = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: now });
    // Two tokens: the removal locks them in the order of their ids, takes the
    // first and stops at the second.
    const [firstToken, leaversToken] = removal === "team"
      ? [await tokenOf(leaver, teamId), await tokenOf(leaver, teamId)].sort((a, b) => (a.id < b.id ? -1 : 1))
      : [null, null];
    const wanted = await taskIn(p.id, {
      work: { status: "in_progress", claimedByUserId: colleague.id, claimedAt: now },
      review: { status: "review", claimedByUserId: admin.id, claimedAt: now, reviewClaimedByUserId: colleague.id, reviewClaimedAt: now },
      token: { status: "in_progress", claimedByUserId: colleague.id, claimedAt: now },
      own: { status: "open" },
    }[claim]);
    const holder = leaversToken
      ? await holding((tx) => tx.$queryRaw`SELECT id FROM agent_tokens WHERE id = ${leaversToken.id} FOR UPDATE`)
      : await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${held.id} FOR UPDATE`);

    const removing = removal === "team" ? remove(admin, teamId, leaver.id) : call(admin, "DELETE", `/api/projects/${p.id}/members/${leaver.id}`);
    await waitUntilBlockedBy(holder.pid);
    // The writer has checked the person (still there) and now waits for a row the removal holds.
    const writing = claim === "own"
      ? call(leaver, "POST", `/api/tasks/${wanted.id}/claim`)
      : claim === "token"
        ? call(admin, "POST", `/api/tasks/${wanted.id}/admin-reassign`, { claim: "work", target: { type: "agent", id: firstToken!.id } })
        : call(admin, "POST", `/api/tasks/${wanted.id}/admin-reassign`, { claim, target: { type: "human", id: leaver.id } });
    await waitUntilBlocked(2);
    holder.release();
    await holder.done;

    expect((await removing).status).toBe(200);
    expect((await writing).status).toBe(status);
    expect(await db.task.count({ where: { projectId: p.id, OR: [{ claimedByUserId: leaver.id }, { reviewClaimedByUserId: leaver.id }] } })).toBe(0);
    if (firstToken) expect(await db.task.count({ where: { claimedByAgentId: firstToken.id } })).toBe(0);
  });

  it("an admin reassign to a token of the person that waits for the task while the removal runs to its end: 409, and the token holds no claim", async () => {
    const admin = await person("admin");
    const colleague = await person("colleague");
    const leaver = await person("leaver");
    const teamId = await team(admin, [{ id: colleague.id, role: "HUMAN_MEMBER" }, { id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const token = await tokenOf(leaver, teamId);
    const wanted = await taskIn(p.id, { status: "in_progress", claimedByUserId: colleague.id, claimedAt: new Date() });
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${wanted.id} FOR UPDATE`);

    // The reassign has seen the token live and waits for the task.
    const writing = call(admin, "POST", `/api/tasks/${wanted.id}/admin-reassign`, { claim: "work", target: { type: "agent", id: token.id } });
    await waitUntilBlockedBy(holder.pid);
    const removed = await remove(admin, teamId, leaver.id);
    holder.release();
    await holder.done;

    expect(removed.status).toBe(200);
    expect((await writing).status).toBe(409);
    expect(await db.task.count({ where: { claimedByAgentId: token.id } })).toBe(0);
  });

  it.each([
    { via: "POST /projects", who: "the person being removed", waits: true, status: 403, made: 0 },
    { via: "POST /projects", who: "another member", waits: false, status: 201, made: 1 },
    { via: "the GitHub sync", who: "the person being removed", waits: true, status: 403, made: 0 },
  ] as const)("$via by $who while the removal is under way: $status, $made project made", async ({ via, who, waits, status, made }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const colleague = await person("colleague");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }, { id: colleague.id, role: "HUMAN_MEMBER" }]);
    await db.user.update({ where: { id: leaver.id }, data: { githubAccessToken: "gho_leaver" } });
    const bound = await db.project.create({ data: { teamId, name: "Bound", slug: `bound-${U()}`, githubRepo: `acme/bound-${U()}` } });
    // The removal stops at a token of the person, with their team row already locked.
    const leaversToken = await tokenOf(leaver, teamId);
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM agent_tokens WHERE id = ${leaversToken.id} FOR UPDATE`);

    const removal = remove(admin, teamId, leaver.id);
    await waitUntilBlockedBy(holder.pid);
    const creator = who === "another member" ? colleague : leaver;
    const fresh = `new-${U()}`;
    gh.listUserRepos.mockResolvedValue([{ id: 1, name: fresh, full_name: `acme/${fresh}`, description: null, archived: false, disabled: false }]);
    const creating = via === "POST /projects"
      ? call(creator, "POST", "/api/projects", { teamId, name: "Late", slug: `late-${U()}` })
      : call(creator, "POST", `/api/teams/${teamId}/sync`);
    // The person's own creation waits for their team row; nobody else's does.
    // That wait has a limit, so the creation may also have answered already.
    if (waits) {
      let answered = false;
      void Promise.resolve(creating).finally(() => { answered = true; }).catch(() => undefined);
      await waitUntilBlocked(2, () => answered);
    } else expect((await creating).status).toBe(status);
    holder.release();
    await holder.done;

    expect((await removal).status).toBe(200);
    const res = await creating;
    // The wait over its limit has an answer of its own: 409 to try again, or
    // for the sync a repository left for the next run.
    const busyStatus = via === "POST /projects" ? 409 : 200;
    if (waits && res.status === busyStatus) {
      if (via === "POST /projects") {
        expect(res.headers.get("retry-after")).toBe("1");
        expect(await res.json()).toMatchObject({ error: "conflict", retryAfterSeconds: 1 });
      } else {
        expect(await res.json()).toMatchObject({ created: 0, fenced: 1 });
      }
    } else expect(res.status).toBe(status);
    expect(await db.project.count({ where: { teamId, id: { not: bound.id } } })).toBe(made);
  });

  it.each([
    { via: "POST /projects", held: "their team row" },
    { via: "the GitHub sync", held: "their team row" },
    // The insert, not the read of the team row, is the statement that waits.
    { via: "POST /projects", held: "an uncommitted project of the same slug" },
  ] as const)("$via by a member while another writer holds $held beyond the wait: no project, told to come back", async ({ via, held }) => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);
    await db.user.update({ where: { id: member.id }, data: { githubAccessToken: "gho_member" } });
    const fresh = `new-${U()}`;
    gh.listUserRepos.mockResolvedValue([{ id: 1, name: fresh, full_name: `acme/${fresh}`, description: null, archived: false, disabled: false }]);
    const slug = `late-${U()}`;
    const holder = await holding((tx) => held === "their team row"
      ? tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${member.id} FOR UPDATE`
      : tx.project.create({ data: { teamId, name: "First", slug } }));

    const started = Date.now();
    const res = via === "POST /projects"
      ? await call(member, "POST", "/api/projects", { teamId, name: "Late", slug })
      : await call(member, "POST", `/api/teams/${teamId}/sync`);
    const took = Date.now() - started;
    holder.release();
    await holder.done;

    expect(took).toBeLessThan(4000);
    if (via === "POST /projects") {
      expect(res.status).toBe(409);
      expect(res.headers.get("retry-after")).toBe("1");
      expect(await res.json()).toMatchObject({ error: "conflict", retryAfterSeconds: 1 });
    } else {
      // The sync skips the repository like a fenced one and goes on.
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ created: 0, fenced: 1 });
    }
    expect(await db.project.count({ where: { teamId, name: { not: "First" } } })).toBe(0);
  });

  it("150 creations at once by a member whose team row is held: each is told to come back, none fails, and another team is still served", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const stranger = await person("stranger");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);
    const otherTeamId = await team(stranger);
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${member.id} FOR UPDATE`);

    // More creators than the pool can serve within the time a creator waits for a connection.
    const creating = Array.from({ length: 150 }, () => call(member, "POST", "/api/projects", { teamId, name: "Late", slug: `late-${U()}${U()}` }));
    const read = await call(stranger, "GET", `/api/teams/${otherTeamId}`);
    const answers = await Promise.all(creating);
    holder.release();
    await holder.done;

    expect(read.status).toBe(200);
    expect(answers.map((res) => res.status).filter((status) => status !== 409)).toEqual([]);
    expect(answers.every((res) => res.headers.get("retry-after") === "1")).toBe(true);
    expect(await db.project.count({ where: { teamId } })).toBe(0);
  }, 30_000);

  it("two creations of one slug at once: one project is made, the other creator gets the answer of a duplicate slug", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);

    // Both creators pass the check for a free slug before either has written, so
    // the loser meets the unique index. Several rounds, each on its own slug.
    for (let round = 0; round < 8; round++) {
      const slug = `twin-${round}-${U()}`;
      const answers = await Promise.all([1, 2].map(() => call(member, "POST", "/api/projects", { teamId, name: "Twin", slug })));
      expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);
      const loser = answers.find((res) => res.status === 409)!;
      expect(await loser.json()).toEqual({ error: "conflict", message: "Project slug already exists in this team" });
      expect(await db.project.count({ where: { teamId, slug } })).toBe(1);
    }
  });

  it("a unique violation of another column than the slug still fails the creation", async () => {
    const admin = await person("admin");
    const member = await person("member");
    const teamId = await team(admin, [{ id: member.id, role: "HUMAN_MEMBER" }]);
    const taken = await project(teamId);

    // Only the project id is unique besides (teamId, slug); the routes never name it.
    await expect(createProjectAsMember(member.id, { id: taken.id, teamId, name: "Again", slug: `again-${U()}` })).rejects.toMatchObject({ code: "P2002" });
    expect(await db.project.count({ where: { teamId } })).toBe(1);
  });

  it("claim and release loops of one person in parallel never end in a 500: a write that lost to the others is told to come back", async () => {
    const admin = await person("admin");
    const me = await person("me");
    const reviewer = await person("reviewer");
    const teamId = await team(admin, [{ id: me.id, role: "HUMAN_MEMBER" }, { id: reviewer.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    // Wide rather than long: the writes conflict most while all the loops are still in step.
    const LOOPS = 80;
    // One token per agent loop: an agent holds at most one claim at a time.
    const agents = await Promise.all(Array.from({ length: LOOPS / 2 }, () => tokenOf(me, teamId, { scopes: ["tasks:claim", "tasks:transition"] })));
    const worked = await Promise.all(Array.from({ length: LOOPS }, () => taskIn(p.id, { status: "open" })));
    const reviewed = await Promise.all(Array.from({ length: LOOPS }, () => taskIn(p.id, { status: "review" })));

    const seen: { path: string; status: number; retryAfter: string | null; error?: string }[] = [];
    /** One write, repeated the way a client does it: after a 409 with a Retry-After, until the write goes through. */
    async function write(who: Person | { agent: string }, taskId: string, step: string) {
      for (let attempt = 0; attempt < 200; attempt++) {
        const res = await call(who, "POST", `/api/tasks/${taskId}/${step}`);
        const body = (await res.json()) as { error?: string };
        seen.push({ path: step, status: res.status, retryAfter: res.headers.get("retry-after"), error: body.error });
        if (res.status === 200) return;
        if (res.status !== 409 || !res.headers.get("retry-after")) return;
        await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 100));
      }
    }
    await Promise.all([
      ...worked.map(async (t, i) => {
        for (const step of ["claim", "release"]) await write(i % 2 ? me : agents[i / 2]!, t.id, step);
      }),
      ...reviewed.map(async (t) => {
        for (const step of ["review/claim", "review/release"]) await write(reviewer, t.id, step);
      }),
    ]);

    // Only 200s and the retry answer: no 500, no refusal that has no way forward.
    expect(seen.filter((r) => r.status !== 200 && !(r.status === 409 && r.retryAfter === "1" && r.error === "claim_write_conflict"))).toEqual([]);
    expect(seen.filter((r) => r.status === 200)).toHaveLength(LOOPS * 4);
    // Every loop ended with its claim given back.
    expect(await db.task.count({ where: { projectId: p.id, OR: [{ claimedByUserId: { not: null } }, { claimedByAgentId: { not: null } }, { reviewClaimedByUserId: { not: null } }] } })).toBe(0);
  }, 120_000);

  type Who = { me: string; reviewer: string };
  it.each([
    { variant: "serialization failure 40001", step: "claim", as: "me", data: () => ({ status: "open" }) },
    { variant: "serialization failure 40001", step: "release", as: "me", data: (who: Who) => ({ status: "in_progress", claimedByUserId: who.me, claimedAt: new Date() }) },
    { variant: "serialization failure 40001", step: "review/claim", as: "reviewer", data: () => ({ status: "review" }) },
    { variant: "serialization failure 40001", step: "review/release", as: "reviewer", data: (who: Who) => ({ status: "review", reviewClaimedByUserId: who.reviewer, reviewClaimedAt: new Date() }) },
    { variant: "serialization failure 40001", step: "start", as: "me", data: () => ({ status: "open" }) },
    { variant: "serialization failure 40001", step: "start", as: "reviewer", data: () => ({ status: "review" }) },
    { variant: "serialization failure 40001", step: "admin-release", as: "admin", body: () => ({ releaseWorkClaim: true }), data: (who: Who) => ({ status: "in_progress", claimedByUserId: who.me, claimedAt: new Date() }) },
    { variant: "serialization failure 40001", step: "admin-reassign", as: "admin", body: (who: Who) => ({ claim: "work", target: { type: "human", id: who.reviewer } }), data: (who: Who) => ({ status: "in_progress", claimedByUserId: who.me, claimedAt: new Date() }) },
    // Not a grounding transaction: the raw database error is what the route has to recognise.
    { variant: "serialization failure 40001", step: "abandon", as: "me", data: (who: Who) => ({ status: "in_progress", claimedByUserId: who.me, claimedAt: new Date() }) },
    // Only the write that sets the claim is undone: the rows the route wrote before it must not survive the 409.
    { variant: "serialization failure 40001, only on the claim write", step: "start", as: "me", only: `NEW."claimedByUserId" IS NOT NULL`, data: () => ({ status: "open" }) },
    // A deadlock on a model query reaches the route without a Prisma code.
    { variant: "deadlock 40P01", step: "abandon", as: "me", errcode: "40P01", data: (who: Who) => ({ status: "in_progress", claimedByUserId: who.me, claimedAt: new Date() }) },
    { variant: "deadlock 40P01", step: "admin-release", as: "admin", errcode: "40P01", body: () => ({ releaseWorkClaim: true }), data: (who: Who) => ({ status: "in_progress", claimedByUserId: who.me, claimedAt: new Date() }) },
  ] as const)("$step as $as with the database undoing every attempt ($variant): 409 claim_write_conflict, nothing changed", async ({ step, data, as, ...rest }) => {
    const admin = await person("admin");
    const me = await person("me");
    const reviewer = await person("reviewer");
    const teamId = await team(admin, [{ id: me.id, role: "HUMAN_MEMBER" }, { id: reviewer.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const who = { me: me.id, reviewer: reviewer.id };
    const row = await taskIn(p.id, data(who));
    const before = await db.task.findUniqueOrThrow({ where: { id: row.id } });
    await db.$executeRawUnsafe(`CREATE FUNCTION refuse_task_update_as_conflict() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'undone' USING ERRCODE = '${(rest as { errcode?: string }).errcode ?? "40001"}'; END $$`);
    onTestFinished(async () => { await db.$executeRawUnsafe("DROP FUNCTION refuse_task_update_as_conflict() CASCADE"); });
    await db.$executeRawUnsafe(`CREATE TRIGGER refuse_task_update_as_conflict BEFORE UPDATE ON tasks FOR EACH ROW WHEN (NEW.id = '${row.id}' AND ${(rest as { only?: string }).only ?? "TRUE"}) EXECUTE FUNCTION refuse_task_update_as_conflict()`);

    const caller = { me, reviewer, admin }[as];
    const makeBody = (rest as { body?: (w: Who) => unknown }).body;
    const body = makeBody?.(who);
    const res = await call(caller, "POST", `/api/tasks/${row.id}/${step}`, body);

    expect(res.status).toBe(409);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(await res.json()).toMatchObject({ error: "claim_write_conflict", retryAfterSeconds: 1 });
    expect(await db.task.findUniqueOrThrow({ where: { id: row.id } })).toEqual(before);
  });

  it.each([
    { failure: "loses every attempt as a conflict", error: (P: typeof import("@prisma/client").Prisma) => new P.PrismaClientKnownRequestError("undone", { code: "P2034", clientVersion: "test" }), status: 200 },
    { failure: "fails with an error that is no conflict", error: () => new Error("storage gone"), status: 500 },
    // Only a Prisma error counts: a message that merely quotes a conflict code is no conflict.
    { failure: "fails with a plain error whose message quotes 40001", error: () => new Error("storage gone, last seen code 40001"), status: 500 },
  ])("start on a task in review: a presentation read that $failure after the review claim is written answers $status", async ({ error, status }) => {
    const admin = await person("admin");
    const reviewer = await person("reviewer");
    const teamId = await team(admin, [{ id: reviewer.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const row = await taskIn(p.id, { status: "review" });
    // The database undoes every transaction that starts once the claim is committed.
    const { Prisma } = await import("@prisma/client");
    const transaction = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const undoing = vi.spyOn(db, "$transaction");
    onTestFinished(() => undoing.mockRestore());
    undoing.mockImplementation((async (...args: unknown[]) => {
      const claimed = await db.task.findUniqueOrThrow({ where: { id: row.id } });
      if (claimed.reviewClaimedByUserId) throw error(Prisma);
      return transaction(...args);
    }) as never);

    const res = await call(reviewer, "POST", `/api/tasks/${row.id}/start`);

    expect(res.status).toBe(status);
    if (status === 200) expect(await res.json()).toMatchObject({ kind: "review", task: { id: row.id, reviewClaimedByUserId: reviewer.id } });
    expect(await db.task.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ reviewClaimedByUserId: reviewer.id });
  });

  it("a database failure that is not a conflict still ends a claim, its release and an abandon as a 500", async () => {
    const admin = await person("admin");
    const me = await person("me");
    const teamId = await team(admin, [{ id: me.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const open = await taskIn(p.id, { status: "open" });
    const held = await taskIn(p.id, { status: "in_progress", claimedByUserId: me.id, claimedAt: new Date() });
    const abandoned = await taskIn(p.id, { status: "in_progress", claimedByUserId: me.id, claimedAt: new Date() });
    await db.$executeRawUnsafe(`CREATE FUNCTION refuse_task_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    onTestFinished(async () => { await db.$executeRawUnsafe("DROP FUNCTION refuse_task_update() CASCADE"); });
    await db.$executeRawUnsafe(`CREATE TRIGGER refuse_task_update BEFORE UPDATE ON tasks FOR EACH ROW WHEN (NEW.id IN ('${open.id}', '${held.id}', '${abandoned.id}')) EXECUTE FUNCTION refuse_task_update()`);

    for (const [taskId, step] of [[open.id, "claim"], [held.id, "release"], [abandoned.id, "abandon"]]) {
      const res = await call(me, "POST", `/api/tasks/${taskId}/${step}`);
      expect(res.status).toBe(500);
      expect(res.headers.get("retry-after")).toBeNull();
      expect(await res.json()).toMatchObject({ error: "internal_error" });
    }
  });

  it("a claim one of the person's tokens gets in another team's project while the removal waits is released with the rest", async () => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const host = await person("host");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const foreign = await project(await team(host));
    await db.projectMember.create({ data: { projectId: foreign.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: host.id } });
    const mine = await tokenOf(leaver, teamId, { scopes: ["tasks:claim"] });
    const open = await taskIn(foreign.id, { status: "open" });
    // The removal stops at the membership row, before its first lock.
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM team_members WHERE "teamId" = ${teamId} AND "userId" = ${leaver.id} FOR UPDATE`);

    const removal = remove(admin, teamId, leaver.id);
    await waitUntilBlockedBy(holder.pid);
    expect((await call(mine, "POST", `/api/tasks/${open.id}/claim`)).status).toBe(200);
    holder.release();
    await holder.done;
    const res = await removal;

    expect(res.status).toBe(200);
    expect(((await res.json()) as { agentClaimsReleased: number }).agentClaimsReleased).toBe(1);
    expect(await db.task.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({ claimedByAgentId: null, claimedAt: null });
  });

  // A token of another team reaches this team's project only through its
  // creator's grant there; the token of the project's team reaches it as a
  // token of that team.
  it.each([
    { via: "the team", released: { own: true, projectTeamToken: true }, body: { claimsReleased: 1, agentClaimsReleased: 3 } },
    { via: "the project", released: { own: true, projectTeamToken: false }, body: { claimsReleased: 1, agentClaimsReleased: 2 } },
  ] as const)("removing the person from $via releases the claims their tokens of other teams got in the project through the grant, live or revoked", async ({ via, released, body }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const colleague = await person("colleague");
    const teamId = await team(admin, [{ id: leaver.id, role: "HUMAN_MEMBER" }]);
    const p = await project(teamId);
    const homeTeamId = await team(leaver, [{ id: colleague.id, role: "HUMAN_MEMBER" }]);
    for (const who of [leaver, colleague]) {
      await db.projectMember.create({ data: { projectId: p.id, userId: who.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    }
    const foreign = await tokenOf(leaver, homeTeamId, { scopes: ["tasks:claim"] });
    const foreignRevoked = await tokenOf(leaver, homeTeamId);
    await db.agentToken.update({ where: { id: foreignRevoked.id }, data: { revokedAt: new Date() } });
    const projectTeamToken = await tokenOf(leaver, teamId);
    const colleaguesForeign = await tokenOf(colleague, homeTeamId);
    const now = new Date();
    const byForeign = await taskIn(p.id, { status: "open" });
    expect((await call(foreign, "POST", `/api/tasks/${byForeign.id}/claim`)).status).toBe(200);
    const reviewedByRevoked = await taskIn(p.id, { status: "review", claimedByUserId: admin.id, claimedAt: now, reviewClaimedByAgentId: foreignRevoked.id, reviewClaimedAt: now });
    const byProjectTeamToken = await taskIn(p.id, { status: "in_progress", claimedByAgentId: projectTeamToken.id, claimedAt: now });
    const byColleaguesForeign = await taskIn(p.id, { status: "in_progress", claimedByAgentId: colleaguesForeign.id, claimedAt: now });
    const own = await taskIn(p.id, { status: "in_progress", claimedByUserId: leaver.id, claimedAt: now });

    const res = via === "the team" ? await remove(admin, teamId, leaver.id) : await call(admin, "DELETE", `/api/projects/${p.id}/members/${leaver.id}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(body);
    const after = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
    expect(await after(byForeign.id)).toMatchObject({ claimedByAgentId: null, claimedAt: null });
    expect(await after(reviewedByRevoked.id)).toMatchObject({ reviewClaimedByAgentId: null, reviewClaimedAt: null, claimedByUserId: admin.id });
    expect((await after(byProjectTeamToken.id)).claimedByAgentId).toBe(released.projectTeamToken ? null : projectTeamToken.id);
    expect((await after(own.id)).claimedByUserId).toBe(released.own ? null : leaver.id);
    // Another person's token of the same other team keeps its claim and its access.
    expect((await after(byColleaguesForeign.id)).claimedByAgentId).toBe(colleaguesForeign.id);
    expect((await call(colleaguesForeign, "GET", `/api/projects/${p.id}`)).status).toBe(200);
    // The person's token of the other team is not revoked, it only lost the way into this project.
    expect((await db.agentToken.findUniqueOrThrow({ where: { id: foreign.id } })).revokedAt).toBeNull();
    expect((await call(foreign, "GET", `/api/projects/${p.id}`)).status).toBe(403);
  });

  it.each([
    { case: "a task with the person's own work claim and their other-team token's review claim", reserved: false, status: 200 },
    { case: "a task of their other-team token that a merge holds", reserved: true, status: 409 },
  ] as const)("removing the person from the project: $case", async ({ reserved, status }) => {
    const admin = await person("admin");
    const leaver = await person("leaver");
    const teamId = await team(admin);
    const p = await project(teamId);
    await db.projectMember.create({ data: { projectId: p.id, userId: leaver.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
    const foreign = await tokenOf(leaver, await team(leaver));
    const now = new Date();
    const t = reserved
      ? await taskIn(p.id, { status: "in_progress", claimedByAgentId: foreign.id, claimedAt: now, mergeReservedAt: now, mergeReservedByUserId: admin.id })
      : await taskIn(p.id, { status: "review", claimedByUserId: leaver.id, claimedAt: now, reviewClaimedByAgentId: foreign.id, reviewClaimedAt: now });

    const res = await call(admin, "DELETE", `/api/projects/${p.id}/members/${leaver.id}`);

    expect(res.status).toBe(status);
    const after = await db.task.findUniqueOrThrow({ where: { id: t.id } });
    if (reserved) {
      // Refused as a whole: the member stays and the token keeps its claim.
      expect(await db.projectMember.count({ where: { projectId: p.id, userId: leaver.id } })).toBe(1);
      expect(after.claimedByAgentId).toBe(foreign.id);
    } else {
      // One task, counted once for the person and once for the token.
      expect(await res.json()).toEqual({ success: true, claimsReleased: 1, agentClaimsReleased: 1 });
      expect(after).toMatchObject({ claimedByUserId: null, reviewClaimedByAgentId: null });
      await eventually(async () => (await db.auditLog.count({ where: { action: "project.member_removed", projectId: p.id } })) === 1);
      expect((await db.auditLog.findFirstOrThrow({ where: { action: "project.member_removed", projectId: p.id } })).payload).toMatchObject({ claimsReleased: 1, agentClaimsReleased: 1 });
    }
  });

  it("an invitation the person sends while the removal is running is refused, not left behind", async () => {
    const admin = await person("admin");
    const eve = await person("eve");
    const guest = await person("guest");
    const teamId = await team(admin, [{ id: eve.id, role: "ADMIN" }]);
    const p = await project(teamId);
    await taskIn(p.id, { status: "in_progress", claimedByUserId: eve.id, claimedAt: new Date() });
    // The removal stops at a token of the person, with their team row already locked.
    const evesToken = await tokenOf(eve, teamId);
    const holder = await holding((tx) => tx.$queryRaw`SELECT id FROM agent_tokens WHERE id = ${evesToken.id} FOR UPDATE`);

    const removal = remove(admin, teamId, eve.id);
    await waitUntilBlockedBy(holder.pid);
    const sending = invite(eve, teamId, guest.id);
    await waitUntilBlocked(2);
    holder.release();
    await holder.done;

    expect((await removal).status).toBe(200);
    expect((await sending).status).toBe(403);
    expect(await db.teamInvite.count({ where: { teamId, invitedById: eve.id } })).toBe(0);
  });

  // The rounds are few so that the suite stays quick; a measurement runs the
  // same test with TEAM_REMOVAL_RACE_ROUNDS=80.
  const rounds = Number(process.env.TEAM_REMOVAL_RACE_ROUNDS ?? 3);
  it.each([
    { form: "the person makes tokens in four parallel loops", maker: "person", reader: false, projects: true, foreign: false },
    { form: "the person makes tokens in four parallel loops in a team without projects", maker: "person", reader: false, projects: false, foreign: false },
    { form: "a token of the person is used in a tight loop", maker: "none", reader: true, projects: true, foreign: false },
    { form: "another admin makes tokens in four parallel loops", maker: "other", reader: false, projects: true, foreign: false },
    { form: "the person creates projects in four parallel loops", maker: "projects", reader: false, projects: true, foreign: false },
    { form: "a token the person made for another team claims and releases a task of the team in a tight loop", maker: "none", reader: false, projects: true, foreign: true },
  ] as const)("removing a person while $form: 200, no live token of theirs and no access left", async ({ maker, reader, projects, foreign }) => {
    for (let round = 0; round < rounds; round++) {
      const admin = await person("admin");
      const other = await person("other");
      const eve = await person("eve");
      const teamId = await team(admin, [{ id: other.id, role: "ADMIN" }, { id: eve.id, role: "ADMIN" }]);
      const p = projects ? await project(teamId) : null;
      const existing = await tokenOf(eve, teamId);
      let stop = false;
      const statuses: number[] = [];
      const loop = async (run: () => Response | Promise<Response>) => {
        while (!stop) statuses.push((await run()).status);
      };
      const loops: Promise<void>[] = [];
      if (maker === "projects") {
        for (let i = 0; i < 4; i++) loops.push(loop(() => call(eve, "POST", "/api/projects", { teamId, name: "Loop", slug: `loop-${U()}${U()}` })));
      } else if (maker !== "none") {
        const who = maker === "person" ? eve : other;
        for (let i = 0; i < 4; i++) loops.push(loop(() => call(who, "POST", "/api/agent-tokens", tokenBody(teamId))));
      }
      if (reader && p) loops.push(loop(() => call(existing, "GET", `/api/projects/${p.id}`)));
      // It reaches the team's project only through the person's grant there.
      const outsider = foreign && p ? await tokenOf(eve, await team(eve), { scopes: ["tasks:claim"] }) : null;
      if (outsider && p) {
        await db.projectMember.create({ data: { projectId: p.id, userId: eve.id, role: "PROJECT_CONTRIBUTOR", invitedById: admin.id } });
        const wanted = await taskIn(p.id, { status: "open" });
        loops.push(loop(async () => {
          const claimed = await call(outsider, "POST", `/api/tasks/${wanted.id}/claim`);
          return claimed.status === 200 ? call(outsider, "POST", `/api/tasks/${wanted.id}/release`) : claimed;
        }));
      }
      await new Promise((resolve) => setTimeout(resolve, 40));

      const res = await remove(admin, teamId, eve.id);
      stop = true;
      await Promise.all(loops);

      expect(res.status).toBe(200);
      if (outsider && p) {
        // A claim the loop held when the access ended is released, in the call or by the tries after it.
        // The loop may hold none at that moment: the release itself is proved by the table
        // 'removing the person from $via releases the claims their tokens of other teams got ...'.
        await eventually(async () => (await db.task.count({ where: { projectId: p.id, claimedByAgentId: outsider.id } })) === 0, 10_000);
        expect((await call(outsider, "GET", `/api/projects/${p.id}`)).status).toBe(403);
      }
      expect(await db.agentToken.count({ where: { createdById: eve.id, teamId, revokedAt: null } })).toBe(0);
      expect(statuses.filter((status) => status >= 500)).toEqual([]);
      expect((await call(eve, "GET", `/api/teams/${teamId}`)).status).toBe(403);
      expect((await call(eve, "POST", "/api/projects", { teamId, name: "After", slug: `after-${U()}` })).status).toBe(403);
    }
  }, 120_000);
});
