import React from "react";
import { View } from "react-native";
import { CardItem } from "@/components/CardItem";
import { ThemeProvider } from "@/context/ThemeContext";
import type { Card, CardReveal } from "@/lib/types";

/**
 * The fixtures, chosen so each visually distinct state is on screen at once.
 *
 * Every one of these could be wrong independently: the two colourways use different
 * gradients AND different chip metals, the revealed state replaces three fields at
 * once, and the overlays sit on top of everything.
 */

const base: Card = {
  id: 1,
  cardId: "harness-1",
  maskedNumber: "•••• •••• •••• 5647",
  expiryMonth: "12",
  expiryYear: "2028",
  currency: "USD",
  balance: "2.18",
  status: "active",
  nameOnCard: "GODSON CHUKWUEMEKA",
  cardType: "MASTERCARD",
  alertsEnabled: true,
};

const revealed: CardReveal = {
  fullCardNumber: "5399 8312 4471 5647",
  cvv: "412",
  expiryMonth: "12",
  expiryYear: "2028",
};

function Label({ children }: { children: React.ReactNode }) {
  // A plain DOM node, not a Text — it is harness chrome, not part of the component.
  return <div className="harness-label">{children}</div>;
}

function Row({ children }: { children: React.ReactNode }) {
  return <View style={{ paddingHorizontal: 20 }}>{children}</View>;
}

export function Harness() {
  return (
    <ThemeProvider>
      <View style={{ paddingBottom: 40 }}>
        <Label>USD · graphite · masked</Label>
        <Row>
          <CardItem card={base} />
        </Row>

        <Label>USD · graphite · revealed · long holder name</Label>
        <Row>
          <CardItem card={base} reveal={revealed} />
        </Row>

        <Label>NGN · coral · masked</Label>
        <Row>
          <CardItem
            card={{
              ...base,
              currency: "NGN",
              balance: "45200.00",
              maskedNumber: "•••• •••• •••• 1204",
            }}
          />
        </Row>

        <Label>NGN · coral · frozen overlay</Label>
        <Row>
          <CardItem card={{ ...base, currency: "NGN", status: "frozen" }} />
        </Row>

        <Label>USD · terminated — no chip, no contactless</Label>
        <Row>
          <CardItem card={{ ...base, status: "terminated" }} />
        </Row>

        <Label>Short holder name · non-Mastercard network</Label>
        <Row>
          <CardItem card={{ ...base, nameOnCard: "ADA O", cardType: "VERVE" }} reveal={revealed} />
        </Row>
      </View>
    </ThemeProvider>
  );
}
