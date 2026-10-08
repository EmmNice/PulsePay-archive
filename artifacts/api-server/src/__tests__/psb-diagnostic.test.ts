import { describe, expect, it, vi } from "vitest";

import { buildPsbDiagnostic } from "../psb-diagnostic.js";

describe("9PSB diagnostics during reference-era incidents", () => {
  it("probes recovery credentials while keeping new vends disabled without an era", async () => {
    const vasTestConnection = vi.fn(async () => ({ ok: true, message: "authenticated" }));

    const result = await buildPsbDiagnostic({
      waasConfigured: false,
      waasTestConnection: vi.fn(),
      vasRecoveryConfigured: true,
      vasNewVendsEnabled: false,
      vasTestConnection,
      vasDebitAccountConfigured: true,
      vasDebitAccountIssue: null,
      vasReferenceEraConfigured: false,
      vasReferenceEraIssue: "PSB_VAS_REFERENCE_ERA is missing",
    });

    expect(vasTestConnection).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      vasConfigured: true,
      vasRecoveryConfigured: true,
      vasNewVendsEnabled: false,
      vasAuthOk: true,
      vasReferenceEraConfigured: false,
      billsReady: false,
    });
  });

  it("does not probe credentials that are absent", async () => {
    const vasTestConnection = vi.fn();

    const result = await buildPsbDiagnostic({
      waasConfigured: false,
      waasTestConnection: vi.fn(),
      vasRecoveryConfigured: false,
      vasNewVendsEnabled: false,
      vasTestConnection,
      vasDebitAccountConfigured: false,
      vasDebitAccountIssue: null,
      vasReferenceEraConfigured: false,
      vasReferenceEraIssue: null,
    });

    expect(vasTestConnection).not.toHaveBeenCalled();
    expect(result.vasAuthOk).toBe(false);
    expect(result.vasAuthMessage).toBe("not configured");
    expect(result.billsReady).toBe(false);
  });
});
