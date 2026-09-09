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
 * is used. What settles it is looking at whether the last keypad row clears the bar in a real layout
 * engine, which is what this scene is for — render it and screenshot it per `.harness/README.md`.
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
              sheetContext="gate"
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

/**
 * ── SCENE: the card-detail PIN step, inside its ScrollView ────────────────────
 *
 * The one scene that reproduces the SIXTH filing of the PIN complaint: "use the one thats on
 * transfer for all pin on the platform". All six PIN prompts in `app/card-detail.tsx` were the
 * top-aligned layout, because it was `PinStepUp`'s DEFAULT and the five previous fixes each moved
 * one caller instead of the default.
 *
 * Removing the default is only half the fix, and this scene exists for the other half. `card-detail`
 * renders inside a `ScrollView`, and a ScrollView's content container has no height of its own — it
 * collapses to its children. A bottom sheet that anchors itself with `flexGrow` therefore does
 * NOTHING in there: the panel sits directly beneath the summary, mid-screen, which is visually the
 * very layout being removed. `contentContainerStyle: { flexGrow: 1 }` is what fixes it.
 *
 * That is a claim about a layout engine, not about source text, so it is rendered and measured
 * rather than asserted. The scene mirrors card-detail exactly: a real header, the real ScrollView,
 * and `pinStepContent` applied on top of the page padding the way the screen applies it.
 */
function CardPinStepScene() {
  return (
    <SafeAreaProvider initialMetrics={FRAME}>
      <ThemeProvider>
        <Label>Card withdraw PIN · inside card-detail&apos;s ScrollView · the sixth report</Label>
        {/*
          The body is a separate component because `useColors` reads `ThemeContext`, so it has to be
          called BELOW the provider rather than in the scene that renders it.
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
            {/* card-detail's header, so the space the sheet has to fill is the real one. */}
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
              `styles.content` then `styles.pinStepContent`, in the order card-detail composes them.
              Written out rather than imported because a screen's StyleSheet is private to it; the
              VALUES are what matter and they are copied verbatim.
            */}
            <ScrollView
              contentContainerStyle={[
                { padding: 20, gap: 14, paddingBottom: INSETS.bottom + 32 },
                { flexGrow: 1, padding: 0, paddingBottom: 0, gap: 0 },
              ]}
              showsVerticalScrollIndicator={false}
            >
              {/* `onBack` mirrors card-detail's `goBack`, which every one of its six sites passes. */}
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
 * ── SCENE: the same PIN prompt in a PAYMENT context ───────────────────────────
 *
 * The fifth filing of the same complaint — "cant my payment keyboard just be consistent" — was about
 * this prompt looking like a third design next to the checkout PIN. It was, in two ways, and both
 * were things the gate scene above needs and this one does not: the circled padlock above the panel,
 * and ~106pt of tab-bar clearance under a keypad with no tab bar anywhere near it.
 *
 * Rendered in a frame with NO tab bar, because that is what `app/cable.tsx` and `app/electricity.tsx`
 * are — pushed routes. Put next to the gate scene, the difference between the two is now exactly the
 * difference that is justified, and nothing else. A source-reading test can say which constant is
 * referenced; only a render says whether the two prompts read as one object.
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
              Exactly the props app/cable.tsx passes at `scheduleStep === 'pin'` — including
              `onBack`, which it now does. The scene omitted it while the screen omitted it too, so
              the render showed a header with no arrow and that looked like the intended design. It
              is the reported defect, and a scene that quietly disagrees with its screen is how a
              render stops being evidence.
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
 * ── SCENE: the auto-renew toggle and the schedule confirmation ────────────────
 *
 * These two are what a customer sees when they set up a subscription WITHOUT paying today, which is
 * the flow the whole "it doesn't work, instead I pay immediately" report was asking for. Both are
 * pure copy-and-layout surfaces: their entire job is to state, unambiguously, whether money is about
 * to move. That is precisely the kind of thing a passing test can be blind to — the previous copy
 * ("We'll debit ₦X every month") was perfectly valid code that misled people.
 *
 * Rendered in both start modes side by side, because the point is that they read differently.
 */
/**
 * The automate banner, copied from app/cable.tsx.
 *
 * Duplicated rather than imported because it is inline JSX inside a screen that pulls in the whole
 * bill stack — the catalogue query, the fee hook, CheckoutSheet. Extracting it into a component
 * purely so a harness could render it would be the harness dictating the shape of the app. The
 * strings and the styles are what is under inspection and they are copied verbatim; if the screen's
 * copy changes and this does not, the screen is still the one that ships.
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
   * The confirmation on its own. Kept separate because the combined scene renders to ~33KB of
   * markup, and a `data:` URL that long is truncated by the browser — which silently drops
   * whatever is last on the page. See .harness/README.md.
   */
  /*
   * The "you came here to automate a bill" banner, on its own.
   *
   * Pure copy and layout, which is exactly the category a passing test cannot vouch for — and this
   * one exists because a customer could not tell what the screen was for.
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
   * Scene selection, so adding this one did not remove the card scenes the harness was built for.
   * Defaults to `cards`, which keeps the existing invocation in the README behaving as documented.
   */
  if (process.env.HARNESS_SCENE === 'pin-gate') return <PinGateScene />;
  if (process.env.HARNESS_SCENE === 'pin-payment') return <PinPaymentScene />;
  /*
   * Both PIN contexts on one page, because the complaint is a COMPARISON — "why is bill payment
   * different this one different and card different". Looking at either scene alone is how three
   * near-copies of the same prompt got signed off individually.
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
   * The card PIN inside its ScrollView, next to the pushed-route payment PIN it must now match.
   * If the ScrollView fix is wrong, the left frame's panel sits mid-screen and the right one does
   * not — which is the entire complaint, visible in one image.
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
        ── LABELLED BY SCHEME, NOT CURRENCY ──────────────────────────────────────
        
        These read "USD · graphite" and "NGN · coral" and were wrong: the face stopped being
        currency-derived when each scheme got its own, so both of those fixtures are Mastercard and
        both render coral. A label that names a colour the scene does not show is worse than none —
        it was read as evidence the Verve face had been checked when no scene rendered one visibly.
        
        The three scheme faces are now adjacent and first, because the argument for them is a
        LIGHTNESS LADDER (coral bright, oxblood mid, obsidian dark) and a ladder can only be judged
        side by side.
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
