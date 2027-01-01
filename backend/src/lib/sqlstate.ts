import { Prisma } from "@prisma/client";

/**
 * Whether the database refused a statement with this SQLSTATE. Prisma delivers
 * it either as `P2010` with `meta.code` (raw queries) or inside the message
 * text of an `UnknownRequestError` (model queries), which is the only carrier
 * for it. The message is matched on the quoted code, not on the bare number.
 */
export function hasSqlstate(err: unknown, sqlstate: string): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === "P2010" && err.meta?.code === sqlstate;
  }
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    return err.message.includes(`code: "${sqlstate}"`);
  }
  return false;
}
