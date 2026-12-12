/**
 * The timer of the periodic orphaned-claim release (services/orphaned-claim-sweep.ts):
 * the switch that turns it off and the rule that two ticks never overlap. A file
 * of its own, like idempotency-sweep.test.ts, because fake timers and a mocked
 * database cannot share the real-database harness of team-invites-db.test.ts,
 * which proves what a run releases.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    DATABASE_URL: "postgresql://test:test@localhost/test",
  },
}));

const { mockTaskFindMany, mockWorkflowFindMany } = vi.hoisted(() => ({
  mockTaskFindMany: vi.fn(),
  mockWorkflowFindMany: vi.fn(),
}));

// The database is the outer boundary: a run's first read is the list of tasks with a live claim.
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { task: { findMany: mockTaskFindMany }, workflow: { findMany: mockWorkflowFindMany } },
}));

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ORPHANED_CLAIM_SWEEP_INTERVAL_MS, scheduleOrphanedClaimSweep } from "../../src/services/orphaned-claim-sweep.js";
import { logger } from "../../src/lib/logger.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockTaskFindMany.mockResolvedValue([]);
  mockWorkflowFindMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("scheduleOrphanedClaimSweep", () => {
  it("runs a sweep every 15 minutes by default, and not before", async () => {
    vi.useFakeTimers();
    const handle = scheduleOrphanedClaimSweep(undefined, {});

    // An unref'd timer never keeps the process alive on its own.
    expect(handle!.hasRef()).toBe(false);
    expect(ORPHANED_CLAIM_SWEEP_INTERVAL_MS).toBe(15 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000 - 1);
    expect(mockTaskFindMany).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockTaskFindMany).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(mockTaskFindMany).toHaveBeenCalledTimes(2);

    clearInterval(handle!);
  });

  it.each([
    { name: "unset", value: undefined, on: true, warns: false },
    { name: "empty", value: "", on: true, warns: false },
    { name: "whitespace only", value: "   ", on: true, warns: false },
    { name: "true", value: "true", on: true, warns: false },
    { name: "TRUE", value: "TRUE", on: true, warns: false },
    { name: "false", value: "false", on: false, warns: false },
    { name: "False with spaces", value: " False ", on: false, warns: false },
    // A typo must not stop the cleanup, and must be visible.
    { name: "an unknown word", value: "no", on: true, warns: true },
  ])("ORPHANED_CLAIM_SWEEP_ENABLED $name: timer on is $on", async ({ value, on, warns }) => {
    vi.useFakeTimers();
    const handle = scheduleOrphanedClaimSweep(1_000, { ORPHANED_CLAIM_SWEEP_ENABLED: value });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(handle !== null).toBe(on);
    expect(mockTaskFindMany.mock.calls.length > 0).toBe(on);
    expect(vi.mocked(logger.warn).mock.calls.length > 0).toBe(warns);
    if (handle) clearInterval(handle);
  });

  it("skips an overlapping tick while the previous sweep is still running, and runs again after it", async () => {
    vi.useFakeTimers();
    let finish!: (rows: unknown[]) => void;
    mockTaskFindMany.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const handle = scheduleOrphanedClaimSweep(1_000, {});

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockTaskFindMany).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mockTaskFindMany).toHaveBeenCalledTimes(1);

    finish([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockTaskFindMany).toHaveBeenCalledTimes(2);

    clearInterval(handle!);
  });

  it("logs and does not throw when a sweep fails, and the next tick runs", async () => {
    vi.useFakeTimers();
    mockTaskFindMany.mockRejectedValueOnce(new Error("db down"));
    const handle = scheduleOrphanedClaimSweep(1_000, {});

    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.error).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockTaskFindMany).toHaveBeenCalledTimes(2);

    clearInterval(handle!);
  });
});
