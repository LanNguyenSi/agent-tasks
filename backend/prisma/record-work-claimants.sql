-- Data repair, safe to run on every deploy: puts the holder of every live work
-- claim (user or agent) on the task's list of work actors when that holder's
-- entry is missing there, also when the list already holds other entries.
--
-- The app records a holder in the write that takes the claim (recordWorkActors
-- in backend/src/services/review-gate.ts). A claim taken by a version without
-- the list has no entry, and its holder would be unknown as soon as the claim
-- is cleared. Runs before clear-terminal-claims.sql, so the holder of a claim
-- that script clears is on the list first.
--
-- Idempotent: after one run every live work claimant is on the list, so a
-- second run matches no row and changes nothing. Only "workActors" is written
-- (no status, no status version, no updatedAt), and no entry is removed.
--
-- A task the Grounding hold or an active GitHub repository fence refuses to
-- write (SQLSTATE 55000 from the task triggers) is skipped with a notice, and
-- the next run picks it up; one refused row must not fail the whole deploy.
DO $$
DECLARE
  t record;
  recorded integer := 0;
  skipped integer := 0;
BEGIN
  FOR t IN
    SELECT tk.id, holder.entry
    FROM tasks tk
    CROSS JOIN LATERAL (
      VALUES ('user:' || tk."claimedByUserId"), ('agent:' || tk."claimedByAgentId")
    ) AS holder(entry)
    WHERE holder.entry IS NOT NULL
      AND NOT (holder.entry = ANY (tk."workActors"))
  LOOP
    BEGIN
      UPDATE tasks
      SET "workActors" = array_append("workActors", t.entry)
      WHERE id = t.id;
      recorded := recorded + 1;
    EXCEPTION WHEN SQLSTATE '55000' THEN
      skipped := skipped + 1;
      RAISE NOTICE 'record-work-claimants: task % skipped (%)', t.id, SQLERRM;
    END;
  END LOOP;
  RAISE NOTICE 'record-work-claimants: % claimant(s) recorded, % skipped', recorded, skipped;
END
$$;
