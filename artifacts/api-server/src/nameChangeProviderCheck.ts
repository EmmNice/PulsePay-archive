import type { NameTriple } from "./nameChangeSchedule";

const BRAND_TOKENS = new Set(["PULSEPAY", "PP"]);

export function nameTokens(value: string | null | undefined): string[] {
  const flattened = (value ?? "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toUpperCase()
    .replace(/['’.\-]/g, "")
    .replace(/[^\p{L}\s/]+/gu, " ")
    .split(/[\s/]+/)
    .filter(Boolean);

  let start = 0;
  while (start < flattened.length && BRAND_TOKENS.has(flattened[start])) start += 1;
  return flattened.slice(start);
}

function intendedTokens(name: NameTriple): string[] {
  return [name.firstName, name.middleName, name.lastName].flatMap((part) => nameTokens(part));
}

export function expectedProviderName(name: NameTriple): string {
  return nameTokens([name.lastName, name.firstName, name.middleName].filter(Boolean).join(" ")).join(
    " ",
  );
}

export type ProviderNameCheck =
  | { ok: true; heldName: string; expected: string }
  | {
      ok: false;
      code: "NO_PROVIDER_NAME" | "NOT_RENAMED" | "INCOMPLETE";
      heldName: string;
      expected: string;
    };

export function checkProviderHoldsName(
  heldName: string | null | undefined,
  intended: NameTriple,
): ProviderNameCheck {
  const expected = expectedProviderName(intended);
  const held = (heldName ?? "").trim();
  const heldTokens = nameTokens(held);

  if (heldTokens.length === 0) {
    return { ok: false, code: "NO_PROVIDER_NAME", heldName: held, expected };
  }

  const wanted = new Set(intendedTokens(intended));

  for (const token of heldTokens) {
    if (!wanted.has(token)) {
      return { ok: false, code: "NOT_RENAMED", heldName: held, expected };
    }
  }

  const required = [...nameTokens(intended.firstName), ...nameTokens(intended.lastName)];
  const holds = new Set(heldTokens);
  for (const token of required) {
    if (!holds.has(token)) {
      return { ok: false, code: "INCOMPLETE", heldName: held, expected };
    }
  }

  return { ok: true, heldName: held, expected };
}

export function describeProviderNameCheck(check: ProviderNameCheck): string {
  if (check.ok) return `9PSB hold "${check.heldName}".`;
  switch (check.code) {
    case "NO_PROVIDER_NAME":
      return "The bank did not return a name for this wallet, so the amendment cannot be confirmed. Try again, and approve once the name can be read.";
    case "INCOMPLETE":
      return `The bank holds "${check.heldName}", which is only part of the new name. Expected "${check.expected}". Ask them to complete the amendment before approving.`;
    case "NOT_RENAMED":
    default:
      return `The bank still holds "${check.heldName}". Expected "${check.expected}". Send the ID and signed authorisation letter to the bank, and approve once they confirm the amendment.`;
  }
}
