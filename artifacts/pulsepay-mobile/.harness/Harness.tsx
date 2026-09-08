import React from "react";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { CardItem } from "@/components/CardItem";
import { PinStepUp } from "@/components/PinStepUp";
import { ThemeProvider } from "@/context/ThemeContext";
import { computeScreenLayout } from "@/lib/layout";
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

/**
 * ── SCENE: the card-gate PIN sheet over a floating tab bar ────────────────────
 *
 * The reason this scene exists is that the same complaint was filed four times, and the fourth was a
 * LOCKOUT rather than a cosmetic clip: the panel carried a fixed `paddingBottom`, the tab bar is
 * `position: 'absolute'` and therefore floats over the panel, and the row it covered is
 * `['', '0', 'del']`. A PIN containing a zero could not be typed and a mistyped digit could not be
 * deleted, so the Cards tab could not be opened at all.
 *
 * Type-checking cannot see that and neither can a source-reading test beyond asserting which constant
 * is used. What settles it is measuring, in a real layout engine, whether the last keypad row clears
 * the bar. Hence a scene rather than a screenshot: `measure.mjs` reads the geometry out of it.
 *
 * The frame is a real phone size with a real inset pair, because the bug only appears at the bottom
 * edge of a full-height screen — a 390-wide strip of arbitrary height would not reproduce it.
 */
const PHONE = { width: 390, height: 844 };
const INSETS = { top: 47, bottom: 34, left: 0, right: 0 };
const FRAME = { insets: INSETS, frame: { x: 0, y: 0, ...PHONE } };

function PinGateScene() {
  // Android's 56dp row plus the gesture inset — the worst case for the row that was hidden.
  const { tabBarHeight } = computeScreenLayout('android', INSETS);

  return (
    <SafeAreaProvider initialMetrics={FRAME}>
      <ThemeProvider>
        <Label>Card gate PIN · sheet over a floating tab bar · 390×844, bottom inset 34</Label>
        <View
          dataSet={{ harness: 'phone-frame' }}
          style={{ width: PHONE.width, height: PHONE.height, position: 'relative', overflow: 'hidden' }}
        >
          {/* Exactly what `SectionPinGate` renders once it decides to ask. */}
          <View style={{ flex: 1 }}>
            <PinStepUp
              title="Your cards are protected"
              summary="Enter your transaction PIN to see your card numbers, balances and spending controls."
              onComplete={() => {}}
              presentation="sheet"
            />
          </View>

          {/*
            The tab bar, declared as `app/(tabs)/_layout.tsx` declares it — absolutely positioned, so
            it OVERLAYS the screen rather than sitting beneath it. Reproducing that here is the point;
            a bar laid out in flow would leave the bug invisible.
          */}
          <View
            dataSet={{ harness: 'tab-bar' }}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: tabBarHeight,
              paddingBottom: INSETS.bottom,
              backgroundColor: '#11161D',
              borderTopWidth: 1,
              borderTopColor: '#222A34',
            }}
          />
        </View>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

export function Harness() {
  /*
   * Scene selection, so adding this one did not remove the card scenes the harness was built for.
   * Defaults to `cards`, which keeps the existing invocation in the README behaving as documented.
   */
  if (process.env.HARNESS_SCENE === 'pin-gate') return <PinGateScene />;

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
