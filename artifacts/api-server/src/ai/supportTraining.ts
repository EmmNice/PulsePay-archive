/**
 * The support assistant's training document: how to write and how to handle common questions.
 *
 * It lives in `artifacts/api-server/docs/support-assistant-training.md` so the team edits plain text,
 * not code. Read once per process (and again if the file changes), capped in size, and never fatal:
 * a missing or unreadable file means the assistant runs on its built-in rules alone.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPORT_TRAINING_MAX_CHARS = 20_000;

function candidatePaths(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [
    process.env.SUPPORT_TRAINING_PATH ?? "",
    // dist/index.mjs → ../docs ; src/ai/supportTraining.ts → ../../docs
    path.resolve(here, "..", "docs", "support-assistant-training.md"),
    path.resolve(here, "..", "..", "docs", "support-assistant-training.md"),
    path.resolve(process.cwd(), "artifacts", "api-server", "docs", "support-assistant-training.md"),
    path.resolve(process.cwd(), "docs", "support-assistant-training.md"),
  ].filter(Boolean);
}

let cache: { file: string; mtimeMs: number; text: string } | null = null;

export function supportTrainingText(): string {
  for (const file of candidatePaths()) {
    try {
      const stat = fs.statSync(file);
      if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs) return cache.text;
      const text = fs.readFileSync(file, "utf8").trim().slice(0, SUPPORT_TRAINING_MAX_CHARS);
      cache = { file, mtimeMs: stat.mtimeMs, text };
      return text;
    } catch {
      continue;
    }
  }
  return "";
}
