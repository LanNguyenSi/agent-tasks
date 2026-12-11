/**
 * Team membership by consent, against a real Postgres and the real app (the
 * actor comes from authMiddleware through a session token, so a missing auth
 * mount for /api/team-invites shows up here too). A new file because no
 * existing integration suite drives the team routes through createApp().
 */
import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
const SECRET = "test-secret-which-is-long-enough-1234";
vi.mock("../../src/config/index.js", () => ({ config: { NODE_ENV: "test", SESSION_SECRET: "test-secret-which-is-long-enough-1234", TRUSTED_PROXY_HOPS: 0 } }));

import { createApp } from "../../src/app.js";
import { createSessionToken } from "../../src/services/session.js";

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
