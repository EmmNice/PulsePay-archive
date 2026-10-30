// Somewhere Fin can send the customer, when the thing they want is not Fin's to do.
//
// ## Why this exists
//
// Fin used to set up automatic saving itself. That meant holding a transaction PIN prompt inside a
// chat, for a standing instruction to take money every week — the widest thing Fin could arrange and
// the only one that needed a credential. It is off Fin's surface now: setting the amount, the day and
// the time happens on the Vault screen, which is where the product already does it, with its own
// confirmation.
//
// Removing a capability normally means a customer hits a wall. "I can't do that" is exactly the dead
// end this whole feature was built to remove — a customer asked to save automatically, Fin asked how
// often, then told them to go and find the Vaults section themselves.
//
// So a removed capability is replaced by a HANDOFF: Fin says what it did, and offers one thing to tap
// that opens the screen where the rest is finished. The customer never has to go looking.
//
// ## Why this is NOT an entry in the `actions` array
//
// An action in that array is executable. It is persisted in `fin_pending_actions`, its kind must pass
// `assertSafeFinAction`, and it carries the confirm endpoint for its own id. Both clients render a
// confirm button for every element and POST that endpoint when it is tapped.
//
// That last part is the decisive one. App builds already installed on customers' phones POST
// `action.endpoint` blindly for anything in `actions`. A navigation suggestion smuggled in there
// would, on those builds, render as a "Save" button and fire a request — so the safe shape is a
// SEPARATE field that old builds simply do not know about and therefore ignore.
//
// It also keeps the allowlist honest. `PROPOSABLE_ACTIONS = SAFE_FIN_ACTIONS` exists so the proposer
// and the executor cannot drift; adding a kind that has no executor to satisfy a UI need would break
// that on purpose.
//
// ## Why a symbolic id and not a path
//
// The server sends `vault_auto_fund`, not `/vault-detail?id=7&mode=auto-fund`. The client maps the id
// to a route against its own allowlist and ignores anything it does not recognise — the same shape as
// `bannerDestinations.ts` and `NOTIFICATION_ROUTES`, both of which already work this way in the app.
//
// A server that hands the client a path to follow is a server that can be made to hand it any path.
// `ProposedAction` was reshaped for exactly that reason and this follows it: there is no field here
// through which a route, an endpoint or a method could be supplied, so there is nothing to abuse.
//
// ## What a destination can never do
//
// It has no `endpoint`, no `method`, no `body`, no `payload` and no `id`. It is not written to
// `fin_pending_actions`, it is never passed to `executeFinAction`, and tapping it performs no request
// at all — it changes which screen the customer is looking at. `finDestinationSafety.test.ts` asserts
// the absence of every one of those fields.

/**
 * Every screen Fin may offer to open. Default-deny: a client ignores anything not on its own map.
 *
 * Deliberately tiny. These are the places a customer lands after Fin has done the part that is Fin's,
 * and each one is a screen the product already has — nothing here creates a route.
 */
export const FIN_DESTINATIONS = Object.freeze([
  /** The Vault list. The safe general answer, and the fallback when no single vault is meant. */
  "vault_list",
  /** The create-a-Vault screen, for a customer with none who wants to start. */
  "vault_create",
  /**
   * A specific Vault, at its automatic-saving setup.
   *
   * The one destination that carries an id, because "set up the automatic part" is meaningless
   * without saying on which Vault.
   */
  "vault_auto_fund",
  /**
   * The Subscriptions screen, where a recurring TV or electricity bill is set up.
   *
   * Here for the same reason as the Vault ones. A recurring bill is a standing instruction to pay a
   * third party: it needs the transaction PIN, and it needs the KYC, compliance and fraud checks the
   * Subscriptions screen runs and Fin does not reproduce. Fin was briefly able to create one and it
   * was taken off its surface; this is what stops that removal being a dead end.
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
 * A screen Fin is offering to open, and the words to put on it.
 *
 * `label` is what the customer taps. `summary` is the one line above it explaining why — the same
 * division as `ProposedAction`, so the two render alike even though only one of them does anything.
 */
export interface OfferedDestination {
  destination: FinDestination;
  label: string;
  summary: string;
  /** Required for `vault_auto_fund`, absent for everything else. */
  vaultId?: number;
  /** The Vault's name, so the prompt and the card can say which one without a second lookup. */
  vaultName?: string;
}

/** The Vault whose automatic saving the customer would be setting up. */
export interface DestinationVault {
  id: number;
  name: string;
  /** True when this Vault already has a live schedule — changing it rather than starting one. */
  hasSchedule?: boolean;
}

// Callers pass only Vaults that can take Auto Fund: locked ones, plus Flexible ones that already had a
// schedule before Auto Fund became locked-only (so "change my auto fund" still reaches them).

/**
 * Offer to finish setting up automatic saving on a particular Vault.
 *
 * Used in two places: straight after Fin creates a Vault, and when a customer asks to start or change
 * automatic saving on one they already have. The wording differs because "set up" and "change" are
 * different requests and a customer who asked to change theirs should not be told to set one up.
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

/** Offer the Vault list. For when more than one Vault could be meant, or none is named. */
export function vaultListDestination(summary: string): OfferedDestination {
  return { destination: "vault_list", label: "Open Vaults", summary };
}

/**
 * Offer the Subscriptions screen, for a recurring bill Fin cannot create.
 *
 * The bill kind is named when the customer named one, because "open Subscriptions to set up your
 * DStv" is a better handoff than "open Subscriptions" — but it is only ever their own word echoed
 * back, never a guess at what they meant.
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
   * The customer's Vaults, when they could be read.
   *
   * Omitted means the lookup failed, which is different from having none — with no list there is no
   * single Vault to name, so the list screen is offered instead of guessing an id.
   */
  vaults?: readonly DestinationVault[];
  /** True when this turn already offers to create a Vault, so the handoff waits for it to be made. */
  offeringVaultCreation?: boolean;
}

/**
 * Intent to arrange money moving into savings on its own, repeatedly.
 *
 * Narrower than the proposer's `AUTO_SAVE_INTENT`, which fires on the bare word "save". This has to
 * mean the AUTOMATIC part specifically, because offering "go to the Vault screen" to somebody who
 * merely asked what they had saved would be the same unhelpful redirection in a new costume.
 */
const AUTOMATIC_SAVING_INTENT =
  /\b(?:auto\s*-?\s*fund|autofund|automatic(?:ally)?|standing\s+order|direct\s+debit|every\s+(?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|each\s+(?:day|week|month)|(?:a|per)\s+(?:day|week|month)|daily|weekly|monthly|recurring|schedule[sd]?|scheduling)\b/i;

/**
 * The words that make it about saving rather than about a bill or a subscription.
 *
 * "Auto fund" counts on its own: it is the product's own name for money moving into a Vault, so
 * "can you set up auto fund for me" needs no second saving word to be unambiguous.
 */
const SAVING_CONTEXT =
  /\b(save|saving|savings|vault|put\s+aside|set\s+aside|aside|auto\s*-?\s*fund|autofund)\b/i;

/** Asking for a separate Vault, not the one they have — so the create screen, not an existing Vault. */
const NEW_VAULT_INTENT =
  /\b(?:new|another|separate|additional|extra|second)\s+(?:save|saving|savings|vault|pot)\b|\b(?:start|open|create|set\s+up)\s+(?:a|another)\s+(?:new\s+)?(?:save|saving|savings|vault)\b/i;

/** Asking to stop or pause is a change to a live mandate, and still belongs on the Vault screen. */
const SCHEDULE_CHANGE_INTENT =
  /\b(change|update|edit|adjust|increase|reduce|raise|lower|modify|stop|pause|cancel|resume|restart)\b/i;

/**
 * The bills PulsePay can actually collect on a schedule, and the words customers use for them.
 *
 * Only TV and electricity. Airtime and data are one-off purchases in this product, so "set up my
 * airtime to renew monthly" has no screen to be sent to and must not be answered with one — the
 * honest reply is that PulsePay does not schedule those, which the prompt handles.
 *
 * Netflix and Spotify are deliberately absent. They are card charges from those companies, not
 * PulsePay subscriptions, and pointing a customer at the Subscriptions screen for one would send them
 * to set up something that cannot exist there.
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
 * Wanting to arrange or alter one, rather than merely asking what they have.
 *
 * "want", "paid" and "pay" are in here because that is how the request is usually phrased — "I want my
 * electricity bill paid automatically each month". They are broad on their own, which is why this is
 * only ever checked ALONGSIDE a named bill and a recurring word; "how much is my DStv" has the bill but
 * neither of the other two.
 */
const ARRANGE_INTENT =
  /\b(set\s+up|setup|add|create|start|arrange|make|put|schedule|enable|turn\s+on|change|update|edit|stop|pause|cancel|remove|want|wants|paid|pay|need)\b/i;

/**
 * Companies that bill the customer's CARD, not PulsePay.
 *
 * Netflix and Spotify are not PulsePay subscriptions and cannot be created on the Subscriptions
 * screen — they are card charges from those companies. Pointing a customer there for one would send
 * them to set up something that cannot exist, which is a worse answer than saying so plainly.
 *
 * A customer reported Fin discussing Netflix as though PulsePay sold it. This is the guard.
 */
const CARD_MERCHANTS =
  /\b(netflix|spotify|apple\s*(?:music|tv)?|itunes|youtube|amazon(?:\s+prime)?|prime\s+video|disney\+?|hulu|deezer|audiomack|tidal|canva|adobe|chatgpt|openai|microsoft|google\s+one)\b/i;

/**
 * At most one screen to offer, for this message.
 *
 * One, not several: a handoff is a way out of a dead end, and three of them is a menu. Where the
 * customer has more than one Vault and has not said which, the list is offered rather than a guess —
 * landing somebody in the wrong Vault's schedule is worse than one extra tap.
 */
/** Planning what happens to a salary: splitting it, allocating it, saving part of it on payday. */
const SALARY_PLAN_INTENT =
  /\b(?:salary|pay\s*day|payday|paycheck|pay\s+cheque)\b.*\b(?:split|allocat\w*|plan|share|divide|budget|save|saving|automatic(?:ally)?|set\s+aside|put\s+aside)\b|\b(?:split|allocat\w*|plan|divide|share)\b.*\b(?:salary|pay\s*day|payday)\b/i;

export function salaryPlanDestination(): OfferedDestination {
  return {
    destination: "money_manager_salary",
    label: "Plan my salary",
    summary: "Open Money Manager to set how your salary is split, and whether it happens automatically on payday.",
  };
}

export function proposeDestinations(input: DestinationInput): OfferedDestination[] {
  const message = String(input.message ?? "");
  if (SALARY_PLAN_INTENT.test(message)) return [salaryPlanDestination()];
  if (!message.trim()) return [];

  const wantsAutomatic = AUTOMATIC_SAVING_INTENT.test(message) && SAVING_CONTEXT.test(message);

  /*
   * A recurring TV or electricity bill, which Fin cannot create either.
   *
   * Checked before the savings branch only when the message actually names one of those bills, so the
   * two intents cannot be confused: "save into my vault every month" has no bill in it, and "pay my
   * DStv every month" has no saving in it.
   */
  if (!wantsAutomatic || !SAVING_CONTEXT.test(message)) {
    const bill = SCHEDULABLE_BILL_WORDS.find(([pattern]) => pattern.test(message));

    // A named card merchant settles it: whatever else the sentence says, the Subscriptions screen is
    // not where that charge lives.
    const isCardCharge = CARD_MERCHANTS.test(message) && !bill;

    if (!isCardCharge) {
      if (bill && RECURRING_BILL_INTENT.test(message) && ARRANGE_INTENT.test(message)) {
        return [subscriptionsDestination(bill[1])];
      }
      // "Add a subscription" with no bill named is still a real request, and the screen is still the
      // answer — it is where they choose which bill.
      if (!bill && /\bsubscriptions?\b/i.test(message) && ARRANGE_INTENT.test(message)) {
        return [subscriptionsDestination(null)];
      }
    }
  }

  if (!wantsAutomatic) return [];

  /*
   * A Vault is being offered this turn, so there is nothing to hand off to yet.
   *
   * The button has not been tapped and the Vault does not exist; a destination alongside it would
   * offer to open something that is not there. The handoff comes back on the confirmation instead,
   * which is the moment there is a real Vault to open.
   */
  if (input.offeringVaultCreation) return [];

  // The lookup failed. No single Vault can be named, and the list is the honest destination — it is
  // also where the create button lives.
  if (!input.vaults) {
    return [
      vaultListDestination(
        "Open your Vaults to set up saving that happens automatically, without you doing it each time.",
      ),
    ];
  }

  // No Vault that can take Auto Fund — they have none, or only Flexible ones. Automatic funding is for
  // locked vaults, and the lock is chosen on the create screen with its terms in view, so that is
  // where they go. Fin never picks a lock for them: a lock carries the early-break penalty.
  if (input.vaults.length === 0 || NEW_VAULT_INTENT.test(message)) {
    return [lockedVaultCreateDestination()];
  }

  if (input.vaults.length === 1) return [autoFundDestination(input.vaults[0]!)];

  /*
   * Several Vaults. Prefer the one they already save into when the words ask for a CHANGE, because a
   * change has an existing arrangement as its subject and exactly one candidate is unambiguous.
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
 * What to tell the model about the screen being offered.
 *
 * The parallel of `buildActionInstruction`, and deliberately not the same words. That one says
 * "confirm" and forbids claiming the thing is done. This one is about something the customer has not
 * been given and cannot be given here — so the instruction is to name it once and stop, rather than
 * to explain the Vault screen or walk them through it.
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
