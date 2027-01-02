import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { zValidate } from "../lib/z-validate.js";
import { type Signal, type Prisma, type PrismaClient } from "@prisma/client";
import type { AppVariables } from "../types/hono.js";
import { maybeDeliverSignalWebhooks } from "../services/signal.js";
import { batchImportSchema, createTaskSchema, DELIVERABLE_REPO_CREATE_REFUSAL, deliverableReposRefusal, importRepositoryLimitRefusal, importTaskSchema, refuseUnstorableRef, takenExternalRefs } from "./tasks.js";
import { hasProjectAccess, hasProjectRole } from "../services/team-access.js";
import { forbidden } from "../middleware/error.js";
import { GroundingAccessError, groundingAuthority, groundingWorkflow, unavailable } from "../services/grounding-context.js";
import { groundingTransaction, lockGroundingProjects } from "../services/grounding-transaction.js";
import { createInitialStatus, createStatusVocabulary, statusInputError } from "../services/task-status-input.js";
import type { GroundingAttemptsService } from "../services/grounding-attempts.js";
import { isReviewState, isTerminalState } from "../services/default-workflow.js";
import { groundingRouteTaskInclude } from "../services/grounding-route-effects.js";
import { directConfidence } from "../services/grounding-direct-mutations.js";
import { GroundingReceiptVerificationError } from "../services/grounding-receipt.js";
import type { AuditAction } from "../services/audit.js";
import { unstorableTextResponse } from "../lib/error-handler.js";

/** Server-owned, explicit selection. No environment, project flag, metadata or other-task inference. */
export type GroundingCreationPolicy = readonly { projectId: string; subjectMode: "TASK_SPEC" | "CODE_HEAD" }[];
const policySchema = z.array(z.object({ projectId: z.guid(), subjectMode: z.enum(["TASK_SPEC", "CODE_HEAD"]) }).strict());
/** The per-item error of a batch import for an item that would start past its initial state. */
const GROUNDING_REQUIRED_ITEM = "grounding_required: create an initial task, then obtain a direct attempt and complete it";
export function createGroundingCreationRouter(db: PrismaClient, attempts?: GroundingAttemptsService, policy: GroundingCreationPolicy = []) {
  const router = new Hono<{ Variables: AppVariables }>();
  for (const batch of [false, true]) {
    // The legacy creator's own body validation, reused so a caller without
    // project access gets exactly the legacy answer.
    const legacyValidation = zValidate("json", batch ? batchImportSchema : createTaskSchema) as unknown as MiddlewareHandler<{ Variables: AppVariables }>;
    router.post(`/projects/:projectId/tasks${batch ? "/import" : ""}`, async (c, next) => {
      // An empty selection leaves every project to the legacy creator.
      if (policy.length === 0) return next();
      const actor = c.get("actor");
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      // Access first, whatever the selection: a caller without access to the
      // project gets the legacy creator's answer (its body validation, then its
      // 403) from here, so whether the project is selected is not observable
      // and no such request is handed on.
      if (!await hasProjectAccess(actor, c.req.param("projectId"), db)) {
        const invalid = await legacyValidation(c, async () => {});
        return invalid ?? forbidden(c, "Access denied to this project");
      }
      try {
        const selected = policySchema.parse(policy).filter(entry => entry.projectId === c.req.param("projectId"));
        if (!selected.length) return next();
        if (selected.length !== 1 || !attempts) unavailable();
        const selection = selected[0]!;
        if ((actor.type === "agent" && !actor.scopes.includes("tasks:create")) || !await groundingAuthority.canWrite(actor, selection.projectId, db)) throw new GroundingAccessError("forbidden", 403);
        const raw: unknown = await c.req.json().catch(() => null);
        const items = batch ? z.object({ tasks: z.array(importTaskSchema).min(1).max(200) }).parse(raw).tasks : [createTaskSchema.parse(raw)];
        // deliverableRepo is a human-project-admin field (the legacy creator's rule): one item naming it from any
        // other caller refuses the whole batch before any transaction, whatever the value. Checked again under the
        // lock below, next to the write check, so authority revoked in between is not honoured.
        const namesDeliverableRepo = items.some(item => item.deliverableRepo !== undefined);
        if (namesDeliverableRepo && !await hasProjectRole(actor, selection.projectId, "ADMIN", db)) return forbidden(c, DELIVERABLE_REPO_CREATE_REFUSAL);
        // The status vocabulary is the workflow's, so the body schema cannot judge it: check every item
        // here, before any transaction, so one unknown name refuses the whole batch with nothing created.
        // The legacy creator answers the same way (its body-validation 400, in this router's own 400 shape).
        // A batch carries no workflowId, so one lookup of the project default serves all its items.
        let batchVocabulary: string[] | undefined;
        for (let index = 0; index < items.length; index++) {
          const item = items[index]!;
          if (item.status === undefined) continue;
          const allowed = batch
            ? (batchVocabulary ??= await createStatusVocabulary(db, selection.projectId, undefined))
            : await createStatusVocabulary(db, selection.projectId, (item as z.infer<typeof createTaskSchema>).workflowId);
          const statusError = statusInputError(allowed, item.status);
          if (statusError) throw new z.ZodError(statusError.issues.map(issue => ({ ...issue, path: [...(batch ? ["tasks", index] : []), ...issue.path] })));
        }
        if (actor.type === "agent" && items.some(item => item.status !== undefined && item.status !== "backlog")) return c.json({ error: "backlog_routing_enforced", message: "Agent-created tasks must enter backlog." }, 400);
        const checkReferences = async (client: Prisma.TransactionClient, body: z.infer<typeof createTaskSchema>) => {
          if (body.workflowId && !await client.workflow.findFirst({ where: { id: body.workflowId, projectId: selection.projectId } })) throw new GroundingAccessError("bad_state", 409);
          if (body.dependsOn?.length && await client.task.count({ where: { id: { in: [...new Set(body.dependsOn)] }, projectId: selection.projectId } }) !== new Set(body.dependsOn).size) throw new GroundingAccessError("bad_state", 409);
        };
        const limitRefusal = batch ? importRepositoryLimitRefusal(c, items) : null;
        if (limitRefusal) return limitRefusal;
        // The legacy creator's repository check, here ahead of the create transactions: no lock is held while
        // GitHub answers. What a transaction would refuse or skip on a plain read is read first, so GitHub is not
        // asked for it, and checked again under the lock. Only a single create carries references.
        const single = items[0] as z.infer<typeof createTaskSchema>;
        if (!batch && single.deliverableRepo !== undefined) await checkReferences(db, single);
        // Outside the create transaction, whose failure would answer 503: the catch below answers this one.
        if (!batch) await refuseUnstorableRef(db, selection.projectId, single.externalRef);
        const taken = await takenExternalRefs(db, selection.projectId, items);
        if (!batch && taken.size > 0) return c.json({ error: "conflict", message: "externalRef already exists" }, 409);
        const refs = new Set<string>();
        const inserted = items.filter(({ externalRef }) => {
          if (!externalRef) return true;
          if (taken.has(externalRef) || refs.has(externalRef)) return false;
          refs.add(externalRef);
          return true;
        });
        // A create that starts in a review or terminal state is refused as grounding_required. Judged here too, on
        // a plain read, so GitHub is not asked for it; such an item is then not created, whatever changes meanwhile.
        const ungrounded = new Set<unknown>();
        const named = inserted.filter(({ deliverableRepo }) => deliverableRepo !== undefined);
        if (named.length > 0) {
          const workflowId = batch ? undefined : single.workflowId;
          const { def } = await groundingWorkflow(db, { projectId: selection.projectId, workflowId: workflowId ?? null } as Parameters<typeof groundingWorkflow>[1]);
          const initialStatus = await createInitialStatus(db, selection.projectId, workflowId);
          for (const item of named) {
            const status = item.status ?? initialStatus;
            if (isReviewState(def, status) || isTerminalState(def, status)) ungrounded.add(item);
          }
          if (!batch && ungrounded.size > 0) throw new GroundingReceiptVerificationError("grounding_required");
        }
        const repoRefusal = await deliverableReposRefusal(c, actor.userId, inserted.filter(item => !ungrounded.has(item)));
        if (repoRefusal) return repoRefusal;
        const create = async (body: z.infer<typeof createTaskSchema>) => {
          const committed = await groundingTransaction(db, async tx => {
          await lockGroundingProjects(tx, [selection.projectId]);
          if (!await groundingAuthority.canWrite(actor, selection.projectId, tx)) throw new GroundingAccessError("forbidden", 403);
          if (body.deliverableRepo !== undefined && !await hasProjectRole(actor, selection.projectId, "ADMIN", tx)) throw new GroundingAccessError("forbidden", 403, DELIVERABLE_REPO_CREATE_REFUSAL);
          const project = await tx.project.findUniqueOrThrow({ where: { id: selection.projectId } });
          // A transaction-local provisional row supplies the exact same workflow resolver as completion.
          // Rejection rolls it back, including dependencies and the externalRef key.
          await checkReferences(tx, body);
          if (body.externalRef && await tx.task.findUnique({ where: { projectId_externalRef: { projectId: project.id, externalRef: body.externalRef } } })) return null;
          // No explicit status: the effective definition's initial state, read on the same
          // transaction as the state check below, so a workflow that does not start at `open`
          // is neither refused as bad_state nor left outside the workflow. Resolved after the
          // workflowId ownership check, so a foreign pin never reads another project's row.
          const initialStatus = await createInitialStatus(tx, project.id, body.workflowId);
          const task = await tx.task.create({ data: {
            projectId: project.id, title: body.title, description: body.description, status: actor.type === "agent" ? "backlog" : body.status ?? initialStatus, priority: body.priority,
            workflowId: body.workflowId, dueAt: body.dueAt ? new Date(body.dueAt) : null, templateData: body.templateData, externalRef: body.externalRef, labels: body.labels, deliverableRepo: body.deliverableRepo,
            ...(body.debugFlavor !== undefined ? { metadata: { debugFlavor: body.debugFlavor } } : {}),
            ...(body.dependsOn?.length ? { blockedBy: { connect: [...new Set(body.dependsOn)].map(id => ({ id })) } } : {}),
            createdByUserId: actor.type === "human" ? actor.userId : null, createdByAgentId: actor.type === "agent" ? actor.tokenId : null,
          }, include: { project: true } });
          const { def } = await groundingWorkflow(tx, task);
          if (isReviewState(def, task.status) || isTerminalState(def, task.status)) throw new GroundingReceiptVerificationError("grounding_required");
          if (task.status !== "backlog" && !def.states.some(state => state.name === task.status)) throw new GroundingAccessError("bad_state", 409);
          await attempts.provisionInTransaction(tx, { taskId: task.id, projectId: project.id, subjectMode: selection.subjectMode });
          await tx.auditLog.create({ data: { projectId: project.id, taskId: task.id, actorId: actor.type === "human" ? actor.userId : null, action: (batch ? "task.imported" : "task.created") satisfies AuditAction, payload: { externalRef: body.externalRef ?? null, groundingCreationPolicy: "explicit_external_v1", subjectMode: selection.subjectMode, actorType: actor.type } } });
          if (body.deliverableRepo) await tx.auditLog.create({ data: { projectId: project.id, taskId: task.id, actorId: actor.type === "human" ? actor.userId : null, action: "task.deliverable_repo_set" satisfies AuditAction, payload: { deliverableRepo: body.deliverableRepo, actorType: actor.type, via: batch ? "batch_import" : "create" } } });
          const signals: Signal[] = [];
          // Claimable start = the workflow's initial state, not the literal `open`; an agent's
          // forced `backlog` never equals it, so an agent create still signals nothing.
          if (task.status === initialStatus) {
            const agents = await tx.agentToken.findMany({ where: { teamId: project.teamId, revokedAt: null, scopes: { has: "tasks:claim" }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true }, orderBy: { id: "asc" } });
            const actorName = actor.type === "agent" ? (await tx.agentToken.findUnique({ where: { id: actor.tokenId }, select: { name: true } }))?.name ?? "Agent" : (await tx.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? "Human";
            const context = { taskTitle: task.title, taskStatus: task.status, projectSlug: project.slug, projectName: project.name, branchName: task.branchName, prUrl: task.prUrl, prNumber: task.prNumber, actor: { type: actor.type, name: actorName } };
            for (const agent of agents) signals.push(await tx.signal.create({ data: { type: "task_available", taskId: task.id, projectId: project.id, recipientAgentId: agent.id, context } }));
            if (agents.length) await tx.auditLog.create({ data: { projectId: project.id, taskId: task.id, action: "task.created" satisfies AuditAction, payload: { event: "task_available_signal", recipientCount: agents.length } } });
          }
          return { task: await tx.task.findUniqueOrThrow({ where: { id: task.id }, include: groundingRouteTaskInclude }), confidence: directConfidence(task), signals };
          });
          if (!committed) return null;
          void maybeDeliverSignalWebhooks(committed.signals, db).catch(() => {});
          return { task: committed.task, confidence: committed.confidence };
        };
        if (!batch) { const created = await create(items[0]!); return created ? c.json(created, 201) : c.json({ error: "conflict", message: "externalRef already exists" }, 409); }
        // A stored externalRef was left out of the repository check, so it is never inserted, even if that task is gone by now.
        const seen = new Set<string>(taken); const skipped: string[] = []; const created: { index: number; id: string }[] = []; const errors: { index: number; error: string }[] = [];
        for (let index = 0; index < items.length; index++) {
          const body = items[index]!;
          if (body.externalRef && seen.has(body.externalRef)) { skipped.push(body.externalRef); continue; }
          if (body.externalRef) seen.add(body.externalRef);
          if (ungrounded.has(body)) { errors.push({ index, error: GROUNDING_REQUIRED_ITEM }); continue; }
          try { const row = await create(body); if (row) created.push({ index, id: row.task.id }); else if (body.externalRef) skipped.push(body.externalRef); }
          catch (error) { errors.push({ index, error: error instanceof GroundingReceiptVerificationError && error.code === "grounding_required" ? GROUNDING_REQUIRED_ITEM : error instanceof GroundingAccessError ? error.code : "grounding_verification_unavailable" }); }
        }
        return c.json({ created: created.length, skipped: skipped.length, failed: errors.length, ids: created, skippedRefs: skipped, errors }, created.length > 0 ? 201 : errors.length > 0 ? 422 : 200);
      } catch (error) {
        if (error instanceof z.ZodError) return c.json({ error: "validation_error", details: error.issues }, 400);
        if (error instanceof GroundingAccessError) return c.json({ error: error.code, ...(error.detail ? { message: error.detail } : {}) }, error.status);
        if (error instanceof GroundingReceiptVerificationError && error.code === "grounding_required") return c.json({ error: error.code, message: "Create an initial task first, then obtain a fresh direct attempt and complete it." }, 409);
        const unstorable = error instanceof Error ? unstorableTextResponse(error, c) : null;
        if (unstorable) return unstorable;
        return c.json({ error: "grounding_verification_unavailable" }, 503);
      }
    });
  }
  return router;
}
