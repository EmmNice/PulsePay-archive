import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";
import {
  FIN_PROVIDER_BUDGET_MS,
  FIN_RESPONSE_WATCHDOG_MS,
  FIN_ROUTE_DEADLINE_MS,
} from "../finTimeouts.js";

const SRC = path.resolve(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("Fin and customer support remain separate products", () => {
  const routes = read("routes/routes.ts");
  const moneyChatStart = routes.indexOf('app.post("/api/ai/money-chat"');
  const moneyChatEnd = routes.indexOf('app.get("/api/money/summary"', moneyChatStart);
  const moneyChat = routes.slice(moneyChatStart, moneyChatEnd);

  it("routes money chat only through the financial analyzer", () => {
    expect(moneyChatStart).toBeGreaterThan(-1);
    expect(moneyChat).toContain("AIService.analyzeFinancialData");
    expect(moneyChat).toContain("buildFinancialContext");
    expect(moneyChat).toContain("getTransactionHistory");
    expect(moneyChat).not.toContain("askGeneralAssistant");
    expect(moneyChat).not.toContain("processSupportTurn");
  });

  it("keeps support entry points out of AIService financial analysis", () => {
    const service = read("ai/AIService.ts");
    const start = service.indexOf("async analyzeFinancialData");
    const end = service.indexOf("async assistWithTicket", start);
    const analyze = service.slice(start, end);
    expect(analyze).toContain('task: "fin"');
    expect(analyze).toContain("buildFinSystemPrompt");
    expect(analyze).not.toContain("buildGeneralSystemPrompt");
    expect(analyze).not.toContain("GENERAL_UNAVAILABLE_REPLY");
  });
});

describe("Fin's cross-layer response budget", () => {
  it("keeps two provider attempts below route, watchdog, and mobile deadlines", () => {
    const mobileTimeoutSource = fs.readFileSync(
      path.resolve(SRC, "..", "..", "pulsepay-mobile", "lib", "apiTimeouts.ts"),
      "utf8",
    );
    const mobileBudget = Number(
      mobileTimeoutSource.match(/FIN_REQUEST_TIMEOUT_MS\s*=\s*([\d_]+)/)?.[1]?.replaceAll("_", ""),
    );

    expect(FIN_PROVIDER_BUDGET_MS).toBeGreaterThanOrEqual(2 * 30_000 + 5_000);
    expect(FIN_ROUTE_DEADLINE_MS).toBeGreaterThan(FIN_PROVIDER_BUDGET_MS);
    expect(FIN_RESPONSE_WATCHDOG_MS).toBeGreaterThan(FIN_ROUTE_DEADLINE_MS);
    expect(mobileBudget).toBeGreaterThan(FIN_RESPONSE_WATCHDOG_MS);
  });
});