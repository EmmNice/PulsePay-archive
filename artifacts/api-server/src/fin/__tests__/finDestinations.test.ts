// A screen Fin can offer to open, and why it is not an action.
//
// ## What this replaces
//
// Fin used to set up automatic saving itself, and a recurring TV or electricity bill. Both needed the
// transaction PIN, which made Fin the one place in the app raising a credential prompt inside a chat.
// Both are off its surface now.
//
// Removing a capability normally leaves the customer at a wall, and "go and find the Vaults section"
// is precisely the dead end this whole feature was built to remove — it is what Fin actually said
// before any of this existed. So a removed capability is replaced by a HANDOFF: one thing to tap that
// opens the screen where the rest is finished.
//
// ## The property that matters most here
//
// A destination is NOT executable. It has no endpoint, no method, no body, no payload and no id; it is
// never written to `fin_pending_actions`; and it never reaches `executeFinAction`. That is not a
// stylistic choice — app builds already on customers' phones POST `action.endpoint` for every element
// of the `actions` array, so a navigation suggestion smuggled in there would render as a confirm
// button and fire a request. The separation is the safety property, and the first describe pins it.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  FIN_DESTINATIONS,
  isFinDestination,
  autoFundDestination,
  vaultListDestination,
  subscriptionsDestination,
  proposeDestinations,
  buildDestinationInstruction,
} from "../destinations.js";

const RENT = { id: 7, name: "Rent" };
const RENT_SCHEDULED = { id: 7, name: "Rent", hasSchedule: true };

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

describe("a destination cannot do anything", () => {
  const every = [
    autoFundDestination(RENT),
    autoFundDestination(RENT_SCHEDULED),
    vaultListDestination("anything"),
    subscriptionsDestination("DStv"),
    subscriptionsDestination(null),
  ];

  it("carries no field a client could turn into a request", () => {
    for (const d of every) {
      for (const forbidden of ["endpoint", "method", "body", "payload", "id", "url", "path"]) {
        expect(Object.keys(d), `${d.destination} must not carry ${forbidden}`).not.toContain(
          forbidden,
        );
      }
    }
  });

  it("carries only the fields a card needs to render", () => {
    for (const d of every) {
      for (const key of Object.keys(d)) {
        expect(
          ["destination", "label", "summary", "vaultId", "vaultName"],
          `unexpected field ${key}`,
        ).toContain(key);
      }
    }
  });

  it("never names a route — the client resolves the id", () => {
    // A server that hands the client a path to follow is one that can be made to hand it any path.
    for (const d of every) {
      expect(JSON.stringify(d)).not.toMatch(/\/api\/|https?:|\/vault|\/subscriptions/);
    }
  });

  it("is unknown to the persistence layer, so it cannot become a pending action", () => {
    // The real invariant: `fin_pending_actions` has no concept of a destination at all. A destination
    // that cannot be stored cannot be confirmed, whatever a future route does.
    const pending = read("fin/pendingActions.ts");
    expect(pending.toLowerCase()).not.toContain("destination");
  });

  it("is never imported by the executor", () => {
    const executor = read("fin/actionExecutor.ts");
    expect(executor).not.toContain("./destinations");
    expect(executor).not.toContain("OfferedDestination");
    expect(executor).not.toContain("proposeDestinations");
  });

  it("is not on the action allowlist, so it cannot be confirmed", async () => {
    const { isSafeFinAction } = await import("../actionSafety.js");
    for (const id of FIN_DESTINATIONS) {
      expect(isSafeFinAction(id), id).toBe(false);
    }
  });
});

describe("the id list is a closed set", () => {
  it("is frozen", () => {
    expect(Object.isFrozen(FIN_DESTINATIONS)).toBe(true);
  });

  it("recognises exactly its own members", () => {
    for (const id of FIN_DESTINATIONS) expect(isFinDestination(id)).toBe(true);
    for (const id of ["", "home", "transfer", "send_bank", "settings", null, undefined]) {
      expect(isFinDestination(id), String(id)).toBe(false);
    }
  });

  it("offers nowhere money can be moved from", () => {
    for (const id of FIN_DESTINATIONS) {
      expect(id, id).not.toMatch(/transfer|send|withdraw|payout|card|topup|bill_pay/);
    }
  });
});

describe("automatic saving on a Vault", () => {
  it("says set up when there is no schedule yet", () => {
    const d = autoFundDestination(RENT);
    expect(d.destination).toBe("vault_auto_fund");
    expect(d.label).toBe("Set up automatic saving");
    expect(d.vaultId).toBe(7);
    expect(d.summary).toContain("Rent");
  });

  it("says change when one already exists", () => {
    // Telling somebody who already saves automatically to "set one up" reads as though theirs had
    // been lost.
    const d = autoFundDestination(RENT_SCHEDULED);
    expect(d.label).toBe("Change automatic saving");
    expect(d.summary).toMatch(/change how much/i);
  });

  it("is offered for a request to save automatically", () => {
    for (const message of [
      "I want to save automatically",
      "can you set up auto fund for me",
      "save into my vault every week",
      "put 5000 aside monthly",
      "I want a standing order into my savings",
    ]) {
      const [d] = proposeDestinations({ message, vaults: [RENT] });
      expect(d, message).toBeTruthy();
      expect(d!.destination, message).toBe("vault_auto_fund");
    }
  });

  it("is NOT offered for a question that merely mentions saving", () => {
    // Offering "go to the Vault screen" to somebody asking what they had saved is the same unhelpful
    // redirection in a new costume.
    for (const message of [
      "how much have I saved",
      "what is in my vault",
      "how is my savings going",
      "did my vault mature",
    ]) {
      expect(proposeDestinations({ message, vaults: [RENT] }), message).toEqual([]);
    }
  });

  it("falls back to the Vault list when the Vaults could not be read", () => {
    const [d] = proposeDestinations({ message: "I want to save automatically", vaults: undefined });
    expect(d!.destination).toBe("vault_list");
    expect(d!.vaultId).toBeUndefined();
  });

  it("sends them to open a locked Vault when none can take automatic funding", () => {
    // `vaults` holds only Vaults that can take Auto Fund. Empty means none, or only Flexible ones —
    // and Auto Fund is for locked Vaults, whose lock is chosen on the create screen.
    const [d] = proposeDestinations({ message: "I want to save automatically", vaults: [] });
    expect(d!.destination).toBe("vault_create");
    expect(d!.vaultId).toBeUndefined();
    expect(d!.summary).toMatch(/locked/i);
  });

  it("sends a request for a NEW automatic saving to the create screen", () => {
    const [d] = proposeDestinations({
      message: "open a new vault and save 5000 every week",
      vaults: [RENT],
    });
    expect(d!.destination).toBe("vault_create");
  });

  it("does not guess between several Vaults", () => {
    const [d] = proposeDestinations({
      message: "I want to save automatically every month",
      vaults: [RENT, { id: 9, name: "Car" }],
    });
    expect(d!.destination).toBe("vault_list");
  });

  it("stands aside while a Vault is still being offered", () => {
    // The Vault does not exist yet, so there is nothing to open. The handoff comes back on the
    // confirmation instead.
    expect(
      proposeDestinations({
        message: "I want to save automatically",
        vaults: [],
        offeringVaultCreation: true,
      }),
    ).toEqual([]);
  });

  it("offers at most one screen", () => {
    const out = proposeDestinations({
      message: "set up automatic saving every month into my vault",
      vaults: [RENT, { id: 9, name: "Car", hasSchedule: true }],
    });
    expect(out.length).toBeLessThanOrEqual(1);
  });
});

describe("a recurring bill goes to Subscriptions", () => {
  it("is offered for a bill PulsePay can actually collect", () => {
    for (const [message, expected] of [
      ["set up my dstv to renew every month", "DStv"],
      ["can you add my gotv subscription", "GOtv"],
      ["I want my electricity bill paid automatically each month", "electricity bill"],
      ["schedule my startimes monthly", "StarTimes"],
    ] as const) {
      const [d] = proposeDestinations({ message, vaults: [RENT] });
      expect(d, message).toBeTruthy();
      expect(d!.destination, message).toBe("subscriptions");
      expect(d!.summary, message).toContain(expected);
    }
  });

  it("is offered when they say subscription without naming a bill", () => {
    const [d] = proposeDestinations({ message: "I want to add a subscription", vaults: [RENT] });
    expect(d!.destination).toBe("subscriptions");
    expect(d!.summary).toMatch(/TV or electricity/i);
  });

  it("does not point at Subscriptions for a card charge", () => {
    // Netflix and Spotify bill the card directly. Sending a customer to Subscriptions to set one up
    // would send them to create something that cannot exist there.
    for (const message of [
      "set up my netflix to renew monthly",
      "add my spotify subscription every month",
    ]) {
      const out = proposeDestinations({ message, vaults: [RENT] });
      expect(out.every((d) => d.destination !== "subscriptions"), message).toBe(true);
    }
  });

  it("does not point at Subscriptions for airtime or data", () => {
    // Those are one-off purchases in this product. There is no screen to send them to.
    for (const message of [
      "set up my airtime to renew every week",
      "schedule my data bundle monthly",
    ]) {
      expect(proposeDestinations({ message, vaults: [RENT] }), message).toEqual([]);
    }
  });

  it("is not offered for a question about a bill", () => {
    for (const message of ["how much is my dstv", "when is my electricity due"]) {
      expect(proposeDestinations({ message, vaults: [RENT] }), message).toEqual([]);
    }
  });
});

describe("nothing at all for an ordinary question", () => {
  it("offers no screen", () => {
    for (const message of [
      "",
      "   ",
      "what did I spend last month",
      "how much is my balance",
      "send 5000 to my brother",
      "what are my fees",
    ]) {
      expect(proposeDestinations({ message, vaults: [RENT] }), message).toEqual([]);
    }
  });
});

describe("what the model is told about it", () => {
  it("says nothing when nothing is offered", () => {
    expect(buildDestinationInstruction([])).toBeNull();
  });

  it("forbids the questions Fin cannot act on", () => {
    // The reported failure: Fin asked "how often should the ₦2,000 run — weekly, monthly, or another
    // frequency?", the customer answered, and nothing was ever scheduled.
    const text = buildDestinationInstruction([autoFundDestination(RENT)])!;
    expect(text).toMatch(/do NOT ask them how often/i);
    expect(text).toMatch(/do NOT ask which day/i);
    expect(text).toMatch(/collects answers you cannot use/i);
  });

  it("forbids claiming the saving is arranged", () => {
    const text = buildDestinationInstruction([autoFundDestination(RENT)])!;
    expect(text).toMatch(/Never claim the automatic saving is set up/i);
    expect(text).toMatch(/opening a Vault schedules nothing/i);
  });

  it("forbids claiming a subscription was created", () => {
    const text = buildDestinationInstruction([subscriptionsDestination("DStv")])!;
    expect(text).toMatch(/Never/i);
    expect(text).toMatch(/you cannot/i);
    expect(text).toContain("Subscriptions screen");
  });

  it("does not talk about Vaults when the offer is a subscription", () => {
    const text = buildDestinationInstruction([subscriptionsDestination("DStv")])!;
    expect(text).not.toMatch(/automatic saving is set up/i);
  });

  it("does not talk about subscriptions when the offer is a Vault", () => {
    const text = buildDestinationInstruction([autoFundDestination(RENT)])!;
    expect(text).not.toMatch(/Subscriptions screen/i);
  });

  it("explains why it is not done in the chat", () => {
    const text = buildDestinationInstruction([autoFundDestination(RENT)])!;
    expect(text).toMatch(/transaction PIN/i);
    expect(text).toMatch(/A PIN is never handled in this conversation/i);
  });

  it("tells Fin to name it once and stop, not to narrate the screen", () => {
    const text = buildDestinationInstruction([autoFundDestination(RENT)])!;
    expect(text).toMatch(/one short sentence/i);
    expect(text).toMatch(/Do not describe the steps/i);
    expect(text).toMatch(/never tell them to go and hunt for a section of the app/i);
  });

  it("carries the label and summary the customer can see", () => {
    const d = autoFundDestination(RENT);
    const text = buildDestinationInstruction([d])!;
    expect(text).toContain(d.label);
    expect(text).toContain(d.summary);
  });
});
