// Runs the fixtures of tests/unit/network-guard.test.ts under the real config.
import { defineConfig } from "vitest/config";
import base from "../../../vitest.config.js";

export default defineConfig({ test: { ...base.test, include: ["tests/fixtures/network-guard/*.fixture.ts"] } });
