/**
 * Global test setup — runs before every test file.
 * Silences expected console noise from provider initialization.
 */
import { vi, beforeAll, afterAll } from "vitest";

// Suppress expected startup warnings from providers during tests
beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
});
