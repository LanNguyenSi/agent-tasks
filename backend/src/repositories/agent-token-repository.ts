import { prisma } from "../lib/prisma.js";

export function findActiveTokensByTeamId(teamId: string) {
  return prisma.agentToken.findMany({
    where: { teamId, revokedAt: null },
    select: {
      id: true,
      name: true,
      scopes: true,
      expiresAt: true,
      lastUsedAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
}

export function findTokenById(id: string) {
  return prisma.agentToken.findUnique({
    where: { id },
    // `name` is selected so callers (renameAgentToken) can capture the
    // pre-rename value for the `token.renamed` audit event's `from` field.
    select: { id: true, teamId: true, name: true, revokedAt: true },
  });
}

/**
 * Creates the token only while its creator is still an admin of the team.
 * The creator's admin row is locked in share mode before the insert (the
 * lock order in services/team-member-removal.ts): a removal or demotion of
 * that admin running at the same moment waits until the token exists, then
 * finds and revokes it; one that got there first makes the row disappear or
 * lose its role, and no token is made. Returns null when the creator is no
 * longer a team admin.
 */
export async function createToken(params: {
  teamId: string;
  createdById: string;
  name: string;
  tokenHash: string;
  scopes: string[];
  expiresAt: Date | null;
}) {
  return prisma.$transaction(async (tx) => {
    const stillAdmin = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM team_members
      WHERE "teamId" = ${params.teamId} AND "userId" = ${params.createdById} AND role = 'ADMIN'
      FOR SHARE`;
    if (stillAdmin.length === 0) return null;
    return tx.agentToken.create({
      data: params,
      select: {
        id: true,
        name: true,
        scopes: true,
        expiresAt: true,
        createdAt: true,
      },
    });
  });
}

export function revokeToken(id: string) {
  return prisma.agentToken.update({
    where: { id },
    data: { revokedAt: new Date() },
  });
}

export function updateTokenName(id: string, name: string) {
  return prisma.agentToken.update({
    where: { id },
    data: { name },
    // Field-identical to findActiveTokensByTeamId's list-row select (no
    // `revokedAt`) so a rename response has the same shape as a list row.
    select: {
      id: true,
      name: true,
      scopes: true,
      expiresAt: true,
      lastUsedAt: true,
      createdAt: true,
    },
  });
}

