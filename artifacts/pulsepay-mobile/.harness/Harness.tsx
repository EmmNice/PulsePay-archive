import React from "react";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { CardItem } from "@/components/CardItem";
import { PinStepUp } from "@/components/PinStepUp";
import { AutoRenewToggle } from "@/components/AutoRenewToggle";
import { ScheduleResult } from "@/components/ScheduleResult";
import { ThemeProvider } from "@/context/ThemeContext";
import { useColors } from "@/hooks/useColors";
import { Feather } from "@expo/vector-icons";
import { computeScreenLayout } from "@/lib/layout";
import type { Card, CardReveal } from "@/lib/types";

/**
 * Fixtures chosen so each visually distinct card state is on screen at once.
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
  // Plain DOM node: harness chrome, not part of the component.
  return <div className="harness-label">{children}</div>;
}

function Row({ children }: { children: React.ReactNode }) {
  return <View style={{ paddingHorizontal: 20 }}>{children}</View>;
}

/**
 * Card-gate PIN sheet under a floating tab bar, in a full 390x844 phone frame.
 *
 * The tab bar is absolutely positioned over the panel, so the bottom keypad row (`'', '0', 'del'`)
 * must clear it or a PIN containing 0 cannot be entered. See `.harness/README.md` for screenshots.
 */
const PHONE = { width: 390, height: 844 };
const INSETS = { top: 47, bottom: 34, left: 0, right: 0 };
const FRAME = { insets: INSETS, frame: { x: 0, y: 0, ...PHONE } };

function PinGateScene() {
  // Android's 56dp row plus the gesture inset, the tallest tab bar.
  const { tabBarHeight } = computeScreenLayout('android', INSETS);

  return (
    <SafeAreaProvider initialMetrics={FRAME}>
      <ThemeProvider>
        <Label>Card gate PIN · sheet over a floating tab bar · 390×844, bottom inset 34</Label>
        <View
          dataSet={{ harness: 'phone-frame' }}
          style={{ width: PHONE.width, height: PHONE.height, position: 'relative', overflow: 'hidden' }}
        >
          {/* What `SectionPinGate` renders when it asks for the PIN. */}
          <View style={{ flex: 1 }}>
            <PinStepUp
              title="Your cards are protected"
              summary="Enter your transaction PIN to see your card numbers, balances and spending controls."
              onComplete={() => {}}
              sheetContext="gate"
            />
          </View>

          {/*
            Absolutely positioned like the bar in `app/(tabs)/_layout.tsx`, so it overlays the screen.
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

/**
 * Card-detail PIN step inside its ScrollView.
 *
 * A ScrollView content container collapses to its children, so the bottom sheet only anchors to the
 * bottom with `contentContainerStyle: { flexGrow: 1 }`. Mirrors card-detail's header, ScrollView
 * and `pinStepContent` styling.
 */
function CardPinStepScene() {
  return (
    <SafeAreaProvider initialMetrics={FRAME}>
      <ThemeProvider>
        <Label>Card withdraw PIN · inside card-detail&apos;s ScrollView · the sixth report</Label>
        {/*
          Separate component because `useColors` must be called below ThemeProvider.
        */}
        <CardPinStepBody />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function CardPinStepBody() {
  const colors = useColors();
  return (
        <View
          dataSet={{ harness: 'phone-frame' }}
          style={{ width: PHONE.width, height: PHONE.height, position: 'relative', overflow: 'hidden' }}
        >
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            {/* card-detail's header. */}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingTop: INSETS.top + 12,
                paddingHorizontal: 16,
                paddingBottom: 12,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
              }}
            >
              <Feather name="arrow-left" size={22} color={colors.foreground} />
              <Text style={{ fontFamily: 'Outfit_600SemiBold', fontSize: 16, color: colors.foreground }}>
                Withdraw to Wallet
              </Text>
              <View style={{ width: 32 }} />
            </View>

            {/*
              card-detail's `styles.content` then `styles.pinStepContent`, values copied because the
              screen's StyleSheet is private.
            */}
            <ScrollView
              contentContainerStyle={[
                { padding: 20, gap: 14, paddingBottom: INSETS.bottom + 32 },
                { flexGrow: 1, padding: 0, paddingBottom: 0, gap: 0 },
              ]}
              showsVerticalScrollIndicator={false}
            >
              {/* Mirrors card-detail's `goBack`. */}
              <PinStepUp
                summary="Move $1.00 from your card ending 6637 to your wallet — ₦1,379.00."
                onComplete={() => {}}
                onBack={() => {}}
                biometricScope="card_withdraw"
              />
            </ScrollView>
          </View>
        </View>
  );
}

/**
 * The PIN prompt in a payment context: a pushed route with no tab bar, as in `app/cable.tsx`
 * and `app/electricity.tsx`. No padlock and no tab-bar clearance, unlike the gate scene.
 */
function PinPaymentScene() {
  return (
    <SafeAreaProvider initialMetrics={FRAME}>
      <ThemeProvider>
        <Label>Schedule PIN · payment context · pushed route, no tab bar · 390×844, inset 34</Label>
        <View
          dataSet={{ harness: 'phone-frame' }}
          style={{ width: PHONE.width, height: PHONE.height, position: 'relative', overflow: 'hidden' }}
        >
          <View style={{ flex: 1 }}>
            {/*
              The props app/cable.tsx passes at `scheduleStep === 'pin'`, including `onBack`.
            */}
            <PinStepUp
              summary="Repeat DStv DStv Padi every 2 weeks"
              note="First payment 23 September. Nothing is charged today."
              onComplete={() => {}}
              onBack={() => {}}
            />
          </View>
        </View>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

/**
 * Auto-renew toggle and schedule confirmation, which must state clearly whether money moves today.
 * Rendered in both start modes side by side.
 */
/**
 * The automate banner, copied from app/cable.tsx.
 *
 * Copied because it is inline JSX in a screen that pulls in the whole bill stack. If the screen's
 * copy changes, the screen is the source of truth.
 */
function AutomateBannerPreview() {
  const colors = useColors();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
        padding: 14,
        borderWidth: 1.5,
        backgroundColor: `${colors.primary}14`,
        borderColor: colors.primary,
        borderRadius: colors.radius,
      }}
    >
      <Feather name="repeat" size={16} color={colors.primary} />
      <View style={{ flex: 1 }}>
        <Text style={{ fontFamily: 'Outfit_600SemiBold', fontSize: 14, color: colors.foreground }}>
          Setting up a repeat payment
        </Text>
        <Text
          style={{
            fontFamily: 'PlusJakartaSans_400Regular',
            fontSize: 12,
            lineHeight: 17,
            marginTop: 2,
            color: colors.mutedForeground,
          }}
        >
          Choose the provider, enter the smartcard number and pick a package. Nothing is charged
          today — the first payment is next month, and you can switch it to today lower down.
        </Text>
      </View>
    </View>
  );
}

function ScheduleScene() {
  const [now, later] = ['now', 'later'] as const;

  return (
    <SafeAreaProvider initialMetrics={FRAME}>
      <ThemeProvider>
        <Label>Auto-renew · first payment TODAY (rides on the purchase)</Label>
        <Row>
          <AutoRenewToggle
            enabled
            onToggle={() => {}}
            frequency="monthly"
            onFrequencyChange={() => {}}
            amount={4600}
            firstRenewal="8 October"
            startMode={now}
            onStartModeChange={() => {}}
            summary="DStv · DStv Padi on 12121213333"
          />
        </Row>

        <Label>Auto-renew · first payment NEXT MONTH (nothing charged today)</Label>
        <Row>
          <AutoRenewToggle
            enabled
            onToggle={() => {}}
            frequency="monthly"
            onFrequencyChange={() => {}}
            amount={4600}
            firstRenewal="8 October"
            startMode={later}
            onStartModeChange={() => {}}
            summary="DStv · DStv Padi on 12121213333"
          />
        </Row>

        <Label>Schedule confirmation · the entire receipt for a standing instruction</Label>
        <View
          dataSet={{ harness: 'phone-frame' }}
          style={{ width: PHONE.width, height: 620, position: 'relative', overflow: 'hidden' }}
        >
          <ScheduleResult
            summary="DStv Padi on 12121213333"
            amount={4600}
            firstPayment="8 October"
            cadence="monthly"
          />
        </View>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

export function Harness() {
  if (process.env.HARNESS_SCENE === 'schedule') return <ScheduleScene />;
  /*
   * The confirmation on its own: the combined scene is about 33KB of markup, and browsers truncate
   * `data:` URLs that long. See .harness/README.md.
   */
  /*
   * The "automate a bill" banner on its own.
   */
  if (process.env.HARNESS_SCENE === 'automate-banner') {
    return (
      <SafeAreaProvider initialMetrics={FRAME}>
        <ThemeProvider>
          <View style={{ width: PHONE.width, padding: 20, gap: 12 }}>
            <AutomateBannerPreview />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>
    );
  }

  if (process.env.HARNESS_SCENE === 'schedule-result') {
    return (
      <SafeAreaProvider initialMetrics={FRAME}>
        <ThemeProvider>
          <View
            dataSet={{ harness: 'phone-frame' }}
            style={{ width: PHONE.width, height: PHONE.height, position: 'relative', overflow: 'hidden' }}
          >
            <ScheduleResult
              summary="DStv Padi on 12121213333"
              amount={4600}
              firstPayment="8 October"
              cadence="monthly"
            />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>
    );
  }
  /*
   * Scene selection; the default is the card scenes, as documented in the README.
   */
  if (process.env.HARNESS_SCENE === 'pin-gate') return <PinGateScene />;
  if (process.env.HARNESS_SCENE === 'pin-payment') return <PinPaymentScene />;
  /*
   * Both PIN contexts side by side, so they can be compared.
   */
  if (process.env.HARNESS_SCENE === 'pin-compare') {
    return (
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start' }}>
        <PinPaymentScene />
        <PinGateScene />
      </div>
    );
  }
  /*
   * The card PIN in its ScrollView next to the payment PIN. If the ScrollView fix is wrong, the left
   * panel sits mid-screen.
   */
  if (process.env.HARNESS_SCENE === 'pin-scrollview') {
    return (
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start' }}>
        <CardPinStepScene />
        <PinPaymentScene />
      </div>
    );
  }

  return (
    <ThemeProvider>
      {/*
        Labelled by card scheme, which sets the card face, not by currency. The three scheme faces come
        first and adjacent so their lightness (coral, oxblood, obsidian) can be compared.
      */}
      <View style={{ paddingBottom: 40 }}>
        <Label>Mastercard · coral — the dashboard ramp</Label>
        <Row>
          <CardItem card={{ ...base, cardType: "MASTERCARD" }} />
        </Row>

        <Label>Visa · oxblood into a corner light</Label>
        <Row>
          <CardItem card={{ ...base, cardType: "VISA" }} />
        </Row>

        <Label>Verve · obsidian — must read BLACK, not navy</Label>
        <Row>
          <CardItem
            card={{
              ...base,
              cardType: "VERVE",
              currency: "NGN",
              balance: "45200.00",
              maskedNumber: "•••• •••• •••• 1204",
            }}
          />
        </Row>

        <Label>Verve · revealed — white type on obsidian</Label>
        <Row>
          <CardItem
            card={{ ...base, cardType: "VERVE", currency: "NGN" }}
            reveal={revealed}
          />
        </Row>

        <Label>Mastercard · revealed · long holder name</Label>
        <Row>
          <CardItem card={base} reveal={revealed} />
        </Row>

        <Label>Frozen overlay — state beats scheme</Label>
        <Row>
          <CardItem card={{ ...base, currency: "NGN", status: "frozen" }} />
        </Row>

        <Label>Terminated — no chip, no contactless</Label>
        <Row>
          <CardItem card={{ ...base, status: "terminated" }} />
        </Row>

        <Label>Short holder name · Verve</Label>
        <Row>
          <CardItem card={{ ...base, nameOnCard: "ADA O", cardType: "VERVE" }} reveal={revealed} />
        </Row>
      </View>
    </ThemeProvider>
  );
}
