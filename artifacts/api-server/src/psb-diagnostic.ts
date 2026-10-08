type ConnectionResult = { ok: boolean; message: string };

type PsbDiagnosticInput = {
  waasConfigured: boolean;
  waasTestConnection: () => Promise<ConnectionResult>;
  vasRecoveryConfigured: boolean;
  vasNewVendsEnabled: boolean;
  vasTestConnection: () => Promise<ConnectionResult>;
  vasDebitAccountConfigured: boolean;
  vasDebitAccountIssue: string | null;
  vasReferenceEraConfigured: boolean;
  vasReferenceEraIssue: string | null;
};

const notConfigured = (): Promise<ConnectionResult> =>
  Promise.resolve({ ok: false, message: "not configured" });

/** Builds the admin diagnostic payload without conflating recovery auth with new-vend safety. */
export async function buildPsbDiagnostic(input: PsbDiagnosticInput) {
  const [waasAuth, vasAuth] = await Promise.all([
    input.waasConfigured ? input.waasTestConnection() : notConfigured(),
    input.vasRecoveryConfigured ? input.vasTestConnection() : notConfigured(),
  ]);

  return {
    waasConfigured: input.waasConfigured,
    waasAuthOk: waasAuth.ok,
    waasAuthMessage: waasAuth.message,
    // Preserve the existing field as the credential/recovery signal for API consumers.
    vasConfigured: input.vasRecoveryConfigured,
    vasRecoveryConfigured: input.vasRecoveryConfigured,
    vasNewVendsEnabled: input.vasNewVendsEnabled,
    vasAuthOk: vasAuth.ok,
    vasAuthMessage: vasAuth.message,
    vasDebitAccountConfigured: input.vasDebitAccountConfigured,
    vasReferenceEraConfigured: input.vasReferenceEraConfigured,
    ...(input.vasReferenceEraIssue
      ? { vasReferenceEraIssue: input.vasReferenceEraIssue }
      : {}),
    ...(input.vasDebitAccountIssue
      ? { vasDebitAccountIssue: input.vasDebitAccountIssue }
      : {}),
    billsReady:
      input.vasNewVendsEnabled &&
      vasAuth.ok &&
      input.vasDebitAccountConfigured &&
      !input.vasDebitAccountIssue,
    ...(input.vasDebitAccountConfigured
      ? {}
      : {
          vasDebitAccountHint:
            "Set PSB_VAS_DEBIT_ACCOUNT (falls back to PSB_WAAS_DEBIT_ACCOUNT). " +
            "Without it airtime, data, electricity and cable all fail at vend time.",
        }),
  };
}
