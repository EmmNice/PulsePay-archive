import { describe, expect, it } from "vitest";
import { formatBillingAddress, readBillingAddress } from "../billingAddress";

/**
 * The address fields exactly as Swerv returned them for card_U8wCYK4WotDsTdgnNEGC on
 * 2026-09-07. Copied from the live response, not composed — this is the shape the
 * extraction has to handle, including the US locale for a Nigerian customer's card.
 */
const LIVE_CARD_ADDRESS = {
  address_city: "Cheyenne",
  address_state: "Wyoming",
  address_country: "US",
  address_postal_code: "82001",
  address_street: "1603 Capitol Avenue",
};

describe("readBillingAddress", () => {
  it("extracts the address Swerv actually returned", () => {
    expect(readBillingAddress(LIVE_CARD_ADDRESS)).toEqual({
      street: "1603 Capitol Avenue",
      postalCode: "82001",
      city: "Cheyenne",
      state: "Wyoming",
      country: "US",
    });
  });

  it("is undefined for null and undefined input", () => {
    expect(readBillingAddress(null)).toBeUndefined();
    expect(readBillingAddress(undefined)).toBeUndefined();
  });

  /*
   * The case that motivated the empty-string handling: the same live card object
   * carries card_number: "" and masked_pan: "". Swerv uses "" for unset, so a naive
   * presence check would report an address made entirely of empty strings.
   */
  it("treats Swerv's empty strings as absent, not as an address", () => {
    expect(
      readBillingAddress({
        address_street: "",
        address_city: "",
        address_state: "",
        address_postal_code: "",
        address_country: "",
      }),
    ).toBeUndefined();
  });

  it("treats whitespace-only fields as absent", () => {
    expect(
      readBillingAddress({ address_street: "   ", address_postal_code: "\t" }),
    ).toBeUndefined();
  });

  it("trims surrounding whitespace off the values it keeps", () => {
    expect(readBillingAddress({ address_street: " 1 Main St ", address_postal_code: " 90210 " })).toEqual(
      { street: "1 Main St", postalCode: "90210" },
    );
  });

  // AVS verifies the street and the postal code. Without both, the address cannot
  // complete a checkout, and a half-address invites the customer to guess the rest.
  it("withholds the whole address when the street is missing", () => {
    expect(
      readBillingAddress({
        address_postal_code: "82001",
        address_city: "Cheyenne",
        address_state: "Wyoming",
        address_country: "US",
      }),
    ).toBeUndefined();
  });

  it("withholds the whole address when the postal code is missing", () => {
    expect(
      readBillingAddress({
        address_street: "1603 Capitol Avenue",
        address_city: "Cheyenne",
        address_state: "Wyoming",
        address_country: "US",
      }),
    ).toBeUndefined();
  });

  // City/state/country are conveniences for filling a form. Their absence must not
  // suppress an address that AVS can still verify.
  it("keeps an address that has the two AVS fields but nothing else", () => {
    expect(
      readBillingAddress({ address_street: "1603 Capitol Avenue", address_postal_code: "82001" }),
    ).toEqual({ street: "1603 Capitol Avenue", postalCode: "82001" });
  });

  it("omits optional keys rather than setting them undefined", () => {
    const address = readBillingAddress({
      address_street: "1603 Capitol Avenue",
      address_postal_code: "82001",
    });
    // Object.keys, not toEqual: an explicit `city: undefined` would serialise as
    // "city": null through some JSON paths and render as an empty row.
    expect(Object.keys(address ?? {}).sort()).toEqual(["postalCode", "street"]);
  });

  it("ignores fields it does not model", () => {
    expect(
      readBillingAddress({
        address_street: "1603 Capitol Avenue",
        address_postal_code: "82001",
        // @ts-expect-error deliberately not part of SwervAddressFields
        address_apartment: "4B",
      }),
    ).toEqual({ street: "1603 Capitol Avenue", postalCode: "82001" });
  });
});

describe("formatBillingAddress", () => {
  it("writes the live address in conventional US order", () => {
    const address = readBillingAddress(LIVE_CARD_ADDRESS)!;
    expect(formatBillingAddress(address)).toBe(
      "1603 Capitol Avenue, Cheyenne, Wyoming, 82001, US",
    );
  });

  it("does not leave dangling separators when optional parts are absent", () => {
    expect(formatBillingAddress({ street: "1 Main St", postalCode: "90210" })).toBe(
      "1 Main St, 90210",
    );
  });

  it("skips a part that is present but blank", () => {
    expect(
      formatBillingAddress({ street: "1 Main St", postalCode: "90210", city: "   " }),
    ).toBe("1 Main St, 90210");
  });

  it("always contains the postal code, which is the field asked for alone", () => {
    const address = readBillingAddress(LIVE_CARD_ADDRESS)!;
    expect(formatBillingAddress(address)).toContain(address.postalCode);
  });
});
