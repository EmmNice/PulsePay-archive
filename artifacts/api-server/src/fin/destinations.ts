// Screens Fin can offer to open when the rest of a task needs the transaction PIN, such as setting
// up automatic saving or a recurring bill, which Fin does not do in chat.
//
// Destinations are a separate field from `actions`: installed app builds POST `action.endpoint` for
// anything in `actions`, and they ignore this field. The server sends a symbolic id, and each client
// maps it to a route through its own allowlist (as with `bannerDestinations.ts`), so no route,
// endpoint or method can be supplied. Tapping one makes no request; `finDestinationSafety.test.ts`
// checks a destination has no `endpoint`, `method`, `body`, `payload` or `id`.

/**
 * Every screen Fin may offer to open, all existing screens. Clients ignore any id not on
 * their own map.
 */
export const FIN_DESTINATIONS = Object.freeze([
  /** The Vault list, used when no single Vault is meant. */
  "vault_list",
  /** The create-a-Vault screen, for a customer with none who wants to start. */
  "vault_create",
  /** A specific Vault's automatic-saving setup. The only destination that carries a Vault id. */
  "vault_auto_fund",
  /**
   * The Subscriptions screen, for a recurring TV or electricity bill. That needs the PIN and the
   * KYC, compliance and fraud checks the screen runs, which Fin does not.
   */
  "subscriptions",
  /**
   * Money Manager's salary screen, where the split is planned and automatic splitting is turned on
   * with the PIN. Fin explains the plan; switching it on happens there.
   */
  "money_manager_salary",
] as const);

export type FinDestination = (typeof FIN_DESTINATIONS)[number];

export function isFinDestination(value: unknown): value is FinDestination {
  return (FIN_DESTINATIONS as readonly string[]).includes(String(value));
}

/**
 * A screen Fin is offering to open. `label` is the button text and `summary` the line
 * above it, as in `ProposedAction`.
 */
export interface OfferedDestination {
  destination: FinDestination;
  label: string;
  summary: string;
  /** Required for `vault_auto_fund`, absent for everything else. */
  vaultId?: number;
  /** The Vault's name, so the prompt and card can name it without another lookup. */
  vaultName?: string;
}

/** The Vault whose automatic saving the customer would be setting up. */
export interface DestinationVault {
  id: number;
  name: string;
  /** True when this Vault already has a live schedule. */
  hasSchedule?: boolean;
}

// Callers pass only Vaults that can take Auto Fund: locked ones, plus Flexible ones that already had a
// schedule before Auto Fund became locked-only (so "change my auto fund" still reaches them).

/**
 * Offer to finish setting up, or change, automatic saving on a particular Vault.
 */
export function autoFundDestination(vault: DestinationVault): OfferedDestination {
  const changing = Boolean(vault.hasSchedule);
  return {
    destination: "vault_auto_fund",
    label: changing ? "Change automatic saving" : "Set up automatic saving",
    summary: changing
      ? `Open ${vault.name} to change how much goes in automatically, and on which day.`
      : `Open ${vault.name} to set how much goes in automatically, and on which day.`,
    vaultId: vault.id,
    vaultName: vault.name,
  };
}

/** Offer the create screen, for automatic saving when no locked Vault exists to attach it to. */
export function lockedVaultCreateDestination(): OfferedDestination {
  return {
    destination: "vault_create",
    label: "Open a locked Vault",
    summary:
      "Automatic funding is for locked Vaults. Open one, choose how long to lock it, then set the amount that goes in automatically.",
  };
}

/** Offer the Vault list, when more than one Vault could be meant or none is named. */
export function vaultListDestination(summary: string): OfferedDestination {
  return { destination: "vault_list", label: "Open Vaults", summary };
}

/**
 * Offer the Subscriptions screen for a recurring bill Fin cannot create. Names the bill
 * only when the customer named it.
 */
export function subscriptionsDestination(billLabel?: string | null): OfferedDestination {
  const what = String(billLabel ?? "").trim();
  return {
    destination: "subscriptions",
    label: "Open Subscriptions",
    summary: what
      ? `Open Subscriptions to set up your ${what} to be paid automatically each time it is due.`
      : `Open Subscriptions to set up a TV or electricity bill to be paid automatically each time it is due.`,
  };
}

export interface DestinationInput {
  message: string;
  /**
   * The customer's Vaults. Omitted means the lookup failed (not that they have none), so the
   * list screen is offered.
   */
  vaults?: readonly DestinationVault[];
  /** True when this turn already offers to create a Vault; the handoff waits until it exists. */
  offeringVaultCreation?: boolean;
}

/**
 * Intent to save automatically and repeatedly. Narrower than the proposer's
 * `AUTO_SAVE_INTENT`, which matches the bare word "save".
 */
const AUTOMATIC_SAVING_INTENT =
  /\b(?:auto\s*-?\s*fund|autofund|automatic(?:ally)?|standing\s+order|direct\s+debit|every\s+(?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|each\s+(?:day|week|month)|(?:a|per)\s+(?:day|week|month)|daily|weekly|monthly|recurring|schedule[sd]?|scheduling)\b/i;

/**
 * Words that make it about saving rather than a bill. "Auto fund" counts on its own, as
 * it is the product's name for automatic Vault funding.
 */
const SAVING_CONTEXT =
  /\b(save|saving|savings|vault|put\s+aside|set\s+aside|aside|auto\s*-?\s*fund|autofund)\b/i;

/** Asking for a new Vault, so the create screen is offered. */
const NEW_VAULT_INTENT =
  /\b(?:new|another|separate|additional|extra|second)\s+(?:save|saving|savings|vault|pot)\b|\b(?:start|open|create|set\s+up)\s+(?:a|another)\s+(?:new\s+)?(?:save|saving|savings|vault)\b/i;

/** Changes to a live schedule, including stop and pause, which also happen on the Vault screen. */
const SCHEDULE_CHANGE_INTENT =
  /\b(change|update|edit|adjust|increase|reduce|raise|lower|modify|stop|pause|cancel|resume|restart)\b/i;

/**
 * Bills PulsePay can collect on a schedule, and the words customers use for them. Only TV
 * and electricity: airtime and data are one-off, and Netflix or Spotify are card charges.
 */
const SCHEDULABLE_BILL_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(dstv|d\s*stv)\b/i, "DStv"],
  [/\b(gotv|go\s*tv)\b/i, "GOtv"],
  [/\b(startimes|star\s*times)\b/i, "StarTimes"],
  [/\b(showmax)\b/i, "Showmax"],
  [/\b(cable|decoder|tv\s+subscription|tv\s+bill)\b/i, "TV subscription"],
  [/\b(electricity|nepa|power\s+bill|prepaid\s+meter|meter\s+token|phcn|ikedc|ekedc|aedc|eedc|kedco|ibedc|jed|bedc)\b/i, "electricity bill"],
];

/** Intent to have a bill paid again and again without doing it each time. */
const RECURRING_BILL_INTENT =
  /\b(subscription|subscriptions|subscribe|recurring|renew|renewal|auto\s*-?\s*(?:pay|renew|debit)|automatic(?:ally)?|standing\s+order|direct\s+debit|every\s+month|each\s+month|monthly|schedule[sd]?)\b/i;

/**
 * Wanting to arrange or change one. "want", "pay" and "paid" are broad, so this is only
 * checked together with a bill word and a recurring word.
 */
const ARRANGE_INTENT =
  /\b(set\s+up|setup|add|create|start|arrange|make|put|schedule|enable|turn\s+on|change|update|edit|stop|pause|cancel|remove|want|wants|paid|pay|need)\b/i;

/**
 * Companies that charge the customer's card directly. They are not PulsePay subscriptions,
 * so the Subscriptions screen is never offered for them.
 */
const CARD_MERCHANTS =
  /\b(netflix|spotify|apple\s*(?:music|tv)?|itunes|youtube|amazon(?:\s+prime)?|prime\s+video|disney\+?|hulu|deezer|audiomack|tidal|canva|adobe|chatgpt|openai|microsoft|google\s+one)\b/i;

/**
 * At most one screen to offer for this message. With several Vaults and none named, the
 * list is offered rather than a guess.
 */
/** Planning what happens to a salary: splitting it, allocating it, saving part of it on payday. */
const SALARY_PLAN_INTENT =
  /\b(?:salary|pay\s*day|payday|paycheck|pay\s+cheque)\b.*\b(?:split|allocat\w*|plan|share|divide|budget|save|saving|automatic(?:ally)?|set\s+aside|put\s+aside)\b|\b(?:split|allocat\w*|plan|divide|share)\b.*\b(?:salary|pay\s*day|payday)\b/i;

/**
 * Setting up Money Manager, or planning how income is shared between saving and spending. Kept to
 * planning wording: "what percent did I spend on food" is a question about the past, not this.
 */
const MONEY_MANAGER_SETUP_INTENT =
  /\bmoney\s*manager\b.*\b(?:set\s*(?:it\s*)?up|setup|start|use|using|plan|explain|work|works|configure)\b|\b(?:set\s*up|setup|start|use|plan|explain|configure)\b.*\bmoney\s*manager\b|\b(?:percent\w*|%|split|share|divide)\b.*\b(?:income|money|pay)\b.*\b(?:sav\w*)\b.*\bspend\w*\b|\b(?:percent\w*|%|split|share|divide)\b.*\bspend\w*\b.*\bsav\w*\b|\bsav\w*\b.*\bspend\w*\b.*\b(?:percent\w*|%)\b/i;

export function salaryPlanDestination(): OfferedDestination {
  return {
    destination: "money_manager_salary",
    label: "Plan my salary",
    summary: "Open Money Manager to set how your salary is split, and whether it happens automatically on payday.",
  };
}

export function proposeDestinations(input: DestinationInput): OfferedDestination[] {
  const message = String(input.message ?? "");
  if (SALARY_PLAN_INTENT.test(message) || MONEY_MANAGER_SETUP_INTENT.test(message)) return [salaryPlanDestination()];
  if (!message.trim()) return [];

  const wantsAutomatic = AUTOMATIC_SAVING_INTENT.test(message) && SAVING_CONTEXT.test(message);

  /*
   * A recurring TV or electricity bill, which Fin cannot create. Only matched when the message
   * names a bill, so it is not confused with automatic saving.
   */
  if (!wantsAutomatic || !SAVING_CONTEXT.test(message)) {
    const bill = SCHEDULABLE_BILL_WORDS.find(([pattern]) => pattern.test(message));

    // Card merchant charges never belong on the Subscriptions screen.
    const isCardCharge = CARD_MERCHANTS.test(message) && !bill;

    if (!isCardCharge) {
      if (bill && RECURRING_BILL_INTENT.test(message) && ARRANGE_INTENT.test(message)) {
        return [subscriptionsDestination(bill[1])];
      }
      // With no bill named, the Subscriptions screen is where they choose one.
      if (!bill && /\bsubscriptions?\b/i.test(message) && ARRANGE_INTENT.test(message)) {
        return [subscriptionsDestination(null)];
      }
    }
  }

  if (!wantsAutomatic) return [];

  /*
   * The Vault offered this turn does not exist yet, so the handoff comes with its
   * confirmation instead.
   */
  if (input.offeringVaultCreation) return [];

  // The lookup failed, so offer the list, which also has the create button.
  if (!input.vaults) {
    return [
      vaultListDestination(
        "Open your Vaults to set up saving that happens automatically, without you doing it each time.",
      ),
    ];
  }

  // No Vault can take Auto Fund, which is for locked Vaults only. The customer picks the lock on the
  // create screen; Fin never chooses one because a lock carries an early-break penalty.
  if (input.vaults.length === 0 || NEW_VAULT_INTENT.test(message)) {
    return [lockedVaultCreateDestination()];
  }

  if (input.vaults.length === 1) return [autoFundDestination(input.vaults[0]!)];

  /*
   * Several Vaults. For a change request, use the one Vault with a schedule if there is
   * exactly one.
   */
  if (SCHEDULE_CHANGE_INTENT.test(message)) {
    const scheduled = input.vaults.filter((v) => v.hasSchedule);
    if (scheduled.length === 1) return [autoFundDestination(scheduled[0]!)];
  }

  return [
    vaultListDestination(
      "Open your Vaults and pick the one you want money going into automatically.",
    ),
  ];
}

/**
 * Prompt text telling the model about the offered screen: mention it once and do not ask
 * the questions that screen asks. Counterpart of `buildActionInstruction`.
 */
export function buildDestinationInstruction(
  destinations: readonly OfferedDestination[],
): string | null {
  if (destinations.length === 0) return null;

  const lines = destinations.map((d) => `- ${d.label}: ${d.summary}`).join("\n");
  const aboutSaving = destinations.some((d) => d.destination !== "subscriptions");
  const aboutBills = destinations.some((d) => d.destination === "subscriptions");

  const specifics = [
    aboutSaving
      ? `Setting how much goes into a Vault automatically, on which day and at what time is done on` +
        ` the Vault screen. Never claim the automatic saving is set up — opening a Vault schedules` +
        ` nothing, and nothing is scheduled until they finish on that screen.`
      : null,
    aboutBills
      ? `Setting up a recurring TV or electricity bill is done on the Subscriptions screen. Never` +
        ` claim the subscription is created, active or scheduled — you have not created one and you` +
        ` cannot.`
      : null,
  ].filter(Boolean);

  return (
    `## A SCREEN THE CUSTOMER CAN OPEN FROM HERE\n` +
    `Alongside your reply the app is showing this, and tapping it takes them straight there:\n` +
    `${lines}\n` +
    `${specifics.join("\n")}\n` +
    `That screen needs their transaction PIN, which is why it is not done here. A PIN is never` +
    ` handled in this conversation.\n` +
    `So do NOT ask them how often they want it to run, do NOT ask which day, and do NOT ask for a` +
    ` time or an amount for the schedule. Those are the questions that screen asks. Asking them here` +
    ` collects answers you cannot use and leaves the customer believing it was arranged.\n` +
    `Say in one short sentence that the rest is set there and that the link beside your reply opens` +
    ` it. Then stop. Do not describe the steps, do not list what they will see, and never tell them` +
    ` to go and hunt for a section of the app — the link is right there.`
  );
}
