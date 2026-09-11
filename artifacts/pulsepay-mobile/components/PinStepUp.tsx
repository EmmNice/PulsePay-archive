import React from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { SHEET_BOTTOM_BREATHING_ROOM } from '@/lib/layout';
import { usePinDigits } from '@/hooks/usePinDigits';
import { PinKeypad, PinPromptHeader } from '@/components/PinKeypad';
import { ProcessingOverlay } from '@/components/ProcessingOverlay';
import { useTxnBiometricStepUp, type TxnBiometricScope } from '@/hooks/useTxnBiometricStepUp';

/**
 * A transaction-PIN prompt that says WHY it is asking.
 *
 * ## Why this exists
 *
 * The PIN pad used to appear on the funding screen at the same time as the amount
 * field, with the bare label "Enter PIN to confirm". Two things went wrong with
 * that, and both were reported:
 *
 *   1. **It asked before it needed to.** A customer who had not yet typed an
 *      amount could enter their PIN, and the handler verified the PIN FIRST and
 *      checked the amount afterwards — so a missing amount surfaced as
 *      "Enter a valid amount" printed directly under the PIN dots. It reads as
 *      "your PIN is wrong". Worse, it had already spent a real attempt against a
 *      counter that pauses money-out for 24 hours after five failures. An amount
 *      typo could cost a customer a day of transfers.
 *
 *   2. **It never explained itself.** A PIN prompt with no stated reason trains
 *      people to type their PIN whenever something asks, which is exactly the
 *      habit that makes phishing work. If we want the PIN to mean something, the
 *      customer has to know what they are authorising.
 *
 * So this component is only ever rendered once the thing being authorised is
 * fully known and valid, and it always states what the PIN will do. `summary` is
 * the specific action in the customer's own terms — "Fund your card with ₦5,000
 * ($2.99)" — not a generic "confirm".
 *
 * ## What it does not do
 *
 * It does not verify anything. The PIN is handed to the caller, which sends it
 * with the operation itself so the SERVER verifies it exactly once, as part of the
 * debit. The previous flow called `/api/pin/verify` and then posted the debit
 * without the PIN, which meant two separate things happened: a client-side check
 * that proved nothing, and a server-side gate that was never satisfied — so
 * funding failed with PIN_REQUIRED even when the customer typed the right PIN.
 */
/**
 * The heading every money prompt uses, and the value an override is compared against.
 *
 * A named constant rather than a repeated literal because two places now depend on the exact string:
 * the default parameter, and the test that decides whether a caller has something different to say.
 * A typo between them would silently start drawing "Confirm with your transaction PIN" beneath a
 * header that already says ENTER PIN, on every screen.
 */
const DEFAULT_PIN_TITLE = 'Confirm with your transaction PIN';

export function PinStepUp({
  title = DEFAULT_PIN_TITLE,
  summary,
  onComplete,
  error,
  loading,
  attemptsLeft,
  note,
  footer,
  biometricScope,
  onBiometricAuthorized,
  sheetContext = 'payment',
  onBack,
  belowKeypad,
}: {
  /**
   * Which PIN is being asked for.
   *
   * There are TWO four-digit PINs in PulsePay and they do different jobs, so the
   * heading has to name the right one or the customer will type the wrong secret:
   *
   *   • **Transaction PIN** — one per account. Authorises money leaving the
   *     wallet: transfers, card funding, revealing card credentials, terminating
   *     a card. This is the default.
   *   • **Card PIN** — one per card. Authorises payments made WITH the card at an
   *     ATM, a POS terminal, or online. It never authorises anything inside the
   *     app.
   *
   * Getting this wrong is not cosmetic: a customer who types their transaction PIN
   * into a card-PIN prompt has spent an attempt on the counter that pauses
   * money-out for 24 hours, and has probably also just set their wallet PIN as
   * their card PIN.
   */
  title?: string;
  /** What the PIN authorises, stated concretely. */
  summary: string;
  onComplete: (pin: string) => void;
  error?: string;
  loading?: boolean;
  /** Remaining attempts, when the server has told us. */
  attemptsLeft?: number | null;
  /** Extra reassurance under the summary, e.g. where the money goes. */
  note?: string;
  /** Replaces the standing anti-phishing line when a different one fits better. */
  footer?: string;
  /**
   * Which action this authorises, for biometric approval.
   *
   * When set, this component tries Face ID / fingerprint automatically before
   * showing the keypad — see `useTxnBiometricStepUp` for why that has to happen
   * once, on mount, rather than behind a button. Omitted entirely means the
   * screen behaves exactly as before this feature existed: keypad only.
   */
  biometricScope?: TxnBiometricScope;
  /**
   * Called with the grant nonce on a successful biometric approval, INSTEAD of
   * `onComplete`. The caller sends this nonce as `biometricAuthorization`
   * alongside the same request it would otherwise send `pin` on — the server's
   * `checkPinForDebit` accepts either. Required whenever `biometricScope` is set.
   */
  onBiometricAuthorized?: (nonce: string) => void;
  /**
   * What this prompt is standing in front of.
   *
   * ## There is no longer a `presentation` prop
   *
   * There was: `'inline' | 'sheet'`, defaulting to `inline` — a top-aligned version in the
   * caller's scroll view, and a bottom-anchored panel in `CheckoutSheet`'s chrome. The same
   * complaint has now been filed six times, and the last one settles it:
   *
   * > "The pin is still inconsistent use the one thats on transfer for all pin on the platform"
   *
   * Every previous fix moved ONE caller onto `sheet` and left the default alone: the card gate,
   * then the bill schedule. So the six PIN prompts in `app/card-detail.tsx` — fund, reveal,
   * withdraw, card controls, card PIN and terminate — were all still `inline`, which is the
   * screenshot that came back: a title card at the top, the keypad ending around 60% down, and a
   * void beneath it. Fixing them one at a time had already failed five times, and a default that
   * is wrong for every caller is not a default.
   *
   * So the option is gone rather than re-pointed. `sheet` is not the default now — it is the only
   * layout, and the old appearance is unreachable rather than merely unused. An enum with one
   * legitimate value is a prop that exists to be set wrongly.
   *
   * `sheetContext` remains, because it distinguishes two things that genuinely differ (see below).
   * It does not reintroduce a choice about the SHAPE of the prompt.
   *
   * ## What the sheet is
   *
   * The keys sit at the bottom of the screen under the customer's thumb, in a rounded panel that
   * reads as a distinct surface — the same chrome, radius, grabber and padding `CheckoutSheet`
   * draws for a transfer or a bill. `pinPromptsAreIdentical.test.ts` compares them value by value
   * rather than by eye, because "similar" is how this survived five fixes.
   *
   * It is deliberately NOT a `Modal`. A gate has to leave the tab bar tappable so a customer who
   * cannot remember their PIN can navigate away instead of being trapped.
   *
   * ## Callers must give it height
   *
   * The panel is anchored by `flexGrow` on the space above it, so the prompt needs a parent with
   * real height. Inside a `ScrollView` that means `contentContainerStyle` needs `flexGrow: 1`, or
   * the container collapses to content height and the panel floats mid-screen — which is the old
   * `inline` bug arriving through the back door. `app/card-detail.tsx` and `app/vault-detail.tsx`
   * do exactly that for their PIN steps; `pinPromptsAreIdentical.test.ts` asserts it.
   *
   * ## Why a second axis instead of a second look
   *
   * Reported a FOURTH time, and this one is my fault rather than an inherited one:
   *
   * > "cant my payment keyboard just be consistent why is bill payment different this one
   * > different and card different"
   *
   * All three prompts already draw the same boxes, the same keys and the same panel — the parity
   * assertions below this in `pinPromptsAreIdentical.test.ts` prove it. Two details still made
   * them read as three different screens, and both came from the `sheet` presentation being
   * written for the card gate and then reused, unchanged, by the schedule flow:
   *
   *   1. **The lock mark.** A 56pt circled padlock floating in the space above the panel. It is
   *      there because the gate has nothing behind it by design — it is hiding the cards — so
   *      without a mark that area read as a screen that failed to load. A bill schedule is a
   *      pushed screen the customer walked into on purpose; the padlock there is chrome with
   *      nothing to explain, and it is the single most visible difference from the checkout PIN.
   *   2. **The bottom padding.** `tabBarClearance` (~106pt) is right in the Cards TAB, where the
   *      floating bar would otherwise cover the `['', '0', 'del']` row. `app/cable.tsx` and
   *      `app/electricity.tsx` are pushed routes with no tab bar at all, so the same number left
   *      a 100pt band of dead space under the keypad and lifted it away from the thumb — the
   *      keypad landed in a visibly different place from the one in `CheckoutSheet`.
   *
   * So the fix is not a third appearance but a declaration of context. `'payment'` (the default,
   * because that is the common case) renders exactly what a checkout PIN renders. `'gate'` adds
   * back the two things a gate genuinely needs. Defaulting this way also means any future caller
   * that forgets the prop gets the consistent surface rather than the special one.
   */
  sheetContext?: 'payment' | 'gate';
  /**
   * Return to the step before this one. Draws the back arrow in the header when supplied.
   *
   * Optional because a gate has nowhere to go back TO — `SectionPinGate` is the first thing a
   * customer meets on entering the Cards tab, and its escape is the tab bar, which is why that
   * prompt is deliberately not a modal. Drawing an arrow there would be a control that does nothing
   * on the one screen whose entire message is "you cannot pass yet".
   *
   * `CheckoutSheet`'s equivalent always has one, because its PIN step is always preceded by a review
   * step. Where a caller here has the same relationship — a screen with an earlier step it can
   * return to — passing this makes the two prompts behave identically as well as look it.
   */
  onBack?: () => void;
  /**
   * A caller's own control, drawn under the keypad and INSIDE the sheet panel.
   *
   * For the alternative route into whatever this prompt is guarding — the card gate's
   * "use your fingerprint instead". It has to be a slot rather than the caller rendering it
   * next to this component, because this component's root is `flex: 1`: a sibling placed
   * after it lands in the strip the absolutely-positioned tab bar floats over, where it is
   * invisible and untappable. See the note at the render site.
   */
  belowKeypad?: React.ReactNode;
}) {
  const colors = useColors();
  /*
   * `tabBarClearance` for `sheetContext="gate"` and `bottomPad` for `"payment"`. Which one is
   * correct depends entirely on whether a tab bar is floating over the panel — see the
   * `sheetBottomInset` comment below, and the lockout that came of getting it wrong.
   */
  const { tabBarClearance, bottomPad } = useScreenLayout();

  /*
   * The digits live here, because `PinKeypad` is controlled: the caller's `error` prop is what
   * tells us a PIN was rejected, so clearing the boxes is this component's business.
   *
   * The rule about WHEN to clear was written out here, and again in `CheckoutSheet`, and a third
   * time — wrongly — in `PinSheet`. It now lives in `usePinDigits` and that hook carries the full
   * history: keyed on the attempt rather than on the error string, because a wrong PIN is one
   * constant sentence and `[error]` alone leaves four filled boxes on the second try, which reads
   * as the app hanging.
   */
  const { pin, setPin } = usePinDigits({ busy: loading, error });

  /*
   * ── THE BIOMETRIC ONLY FIRES WHEN THIS PROMPT ACTUALLY OPTED IN ──────────────
   *
   * This is a reusable PIN pad. Most callers use it as a transaction step-up and pass BOTH a
   * `biometricScope` and an `onBiometricAuthorized` handler — for those, Face ID / fingerprint
   * is offered automatically, as designed. But some callers render it as a plain PIN pad with
   * neither prop: the card-section gate (`SectionPinGate`), and a few vault/card prompts. For
   * those it must be keypad-only, which is exactly what this component's own prop docs promise
   * ("Omitted entirely means … keypad only").
   *
   * `useTxnBiometricStepUp` defaults `enabled` to true, so without this guard it auto-fired the
   * transaction biometric on mount for the gate too. Because the Cards subtree is force-remounted
   * every time the customer LEAVES the section (see useScreenInstance), that fresh mount re-fired
   * the sheet behind the Home screen — the reported "fingerprint keeps appearing on Home" bug.
   * Gating on the two props the step-up actually needs makes the prompt fire only where a caller
   * genuinely wired biometric approval, and never on the bare PIN gate. `CheckoutSheet` gates the
   * same hook the same way.
   */
  const biometricEnabled = !!biometricScope && !!onBiometricAuthorized;
  const biometric = useTxnBiometricStepUp(
    biometricScope ?? 'transfer',
    title !== 'Confirm with your transaction PIN' ? title : summary,
    onBiometricAuthorized,
    { enabled: biometricEnabled },
  );

  const showRetry = biometricEnabled && biometric.state === 'failed';

  /*
   * ── ONE SET OF PARTS, TWO LAYOUTS ───────────────────────────────────────────
   *
   * Every element below is built once and placed by whichever presentation is asked for. That is
   * the whole point: the last two attempts at "make the card PIN look like the transfer PIN"
   * produced a second and then a third near-copy of the same parts, and each time the copies
   * drifted in the one detail a customer could see. There is nothing to drift here — `sheet` and
   * `inline` render the identical nodes in a different container.
   */
  /*
   * ── THE HEADER, COPIED FROM CheckoutSheet's PinStep ──────────────────────────
   *
   * Reported a seventh time, and this time with the comparison made explicit: *"the pin still
   * differs, look at how airtime pin is like standard"*.
   *
   * By this point the panel, the radius, the grabber, the boxes, the keypad, the pressed state and
   * the bottom inset were all identical and asserted — and the two prompts still did not look the
   * same, because of the one part no assertion covered: what sits ABOVE the boxes.
   *
   *   • Airtime and data (`CheckoutSheet`): a plain row — a back arrow, the word ENTER PIN in
   *     uppercase muted 13pt, and a spacer to keep it centred. Nothing else.
   *   • Everything else (`PinStepUp`): a tinted, bordered card with a circled shield icon, a bold
   *     title and two lines of body.
   *
   * A shield in a coloured box is not a small difference. It was the most visually prominent
   * element on the screen, and it is why these read as two different products no matter how exactly
   * the keypad below it matched.
   *
   * So the header is now `CheckoutSheet`'s, value for value, and the parity test compares it —
   * which is what the previous six rounds were missing. The summary survives as a plain centred
   * line, because `CheckoutSheet` can omit it (its review step showed the amount a moment earlier)
   * and these callers cannot: a card withdrawal PIN has to say which card and how much, or the
   * customer is authorising a figure they last saw on a different screen.
   */
  const reason = (
    <>
      {/*
        The header comes from the keypad's own module now, rather than being drawn here.

        This row and `CheckoutSheet`'s were the same idea typed twice, and the difference between
        them was the seventh "the PIN still differs" report: the arrow was `hitSlop={12}` here and
        `12` there, the title took `styles.pinHeaderTitle` here and `styles.title` there, and the two
        drifted because nothing tied them together. `PinPromptHeader` owns the arrow, the spacer and
        the words, so a prompt cannot get the keys without also getting the header that belongs to
        them.
      */}
      <PinPromptHeader onBack={onBack} testID="stepup-pin-back" />

      {/*
        What is being authorised, as one quiet line rather than a card.

        Kept because these prompts are the only sight of the figure — but demoted to muted body text
        so the prompt reads as the same object as a checkout PIN. `title` is deliberately NOT drawn
        any more: the header says ENTER PIN, and "Confirm with your transaction PIN" above it was the
        same sentence twice.
      */}
      <View style={styles.reason}>
        {/*
          `minWidth: 0` so the text block can never push the row wider than the panel.

          A `flex: 1` child in a row still refuses to go below its content's intrinsic width unless
          told it may, and a long single line — "Withdraw ₦1,001.00 from ••0296 to your wallet." — is
          exactly that kind of content. Without this the row can overflow horizontally instead of the
          text wrapping, which is the reported amount running off the right edge. Same fix, and the
          same reason, as the card statement row.
        */}
        <View style={{ flex: 1, minWidth: 0 }}>
          {/*
            ── THE OVERRIDDEN TITLE, WHICH IS NOT DECORATION ──────────────────────
            
            Drawn only when a caller passed something other than the default, and that condition is
            doing real work rather than saving a line.
            
            Standardising the header on ENTER PIN first removed this outright, and a test caught it:
            `cardPinSeparation.test.ts` exists because `app/card-detail.tsx`'s card-PIN flow asks for
            TWO different four-digit secrets back to back — the customer chooses a new card PIN for
            ATMs and POS, and then authorises that change with their PulsePay transaction PIN. That
            second step passes `title="Now confirm with your transaction PIN"`, and it is the only
            thing on the screen that tells them to stop typing the PIN they just invented. Typing the
            wrong one there stores the secret that moves their money as their POS PIN, silently.
            
            So the rule is: the header is always ENTER PIN, which is what makes every prompt look the
            same; and a caller who has something genuinely different to say still gets to say it. For
            the default title nothing is drawn, because "Confirm with your transaction PIN" directly
            beneath a header reading ENTER PIN is the same sentence twice — which is what made this
            prompt look like a different product in the first place.
          */}
          {title !== DEFAULT_PIN_TITLE ? (
            <Text style={[styles.reasonTitle, { color: colors.foreground }]}>{title}</Text>
          ) : null}
          <Text style={[styles.reasonBody, { color: colors.mutedForeground }]}>{summary}</Text>
          {note ? (
            <Text style={[styles.reasonNote, { color: colors.mutedForeground }]}>{note}</Text>
          ) : null}
        </View>
      </View>
    </>
  );

  const biometricRow = (
    <>
      {/*
        Biometric-first. Shown only while there is something happening or worth
        retrying — "unavailable" renders NOTHING here, so an account that never
        enrolled sees exactly the keypad it always saw, with no dead chrome above
        it advertising a feature it cannot use.
      */}
      {biometricScope && biometric.state === 'checking' ? (
        <View style={styles.biometricRow}>
          <ActivityIndicator size="small" color={colors.mutedForeground} />
          <Text style={[styles.biometricText, { color: colors.mutedForeground }]}>Checking Face ID…</Text>
        </View>
      ) : biometricScope && biometric.state === 'prompting' ? (
        <View style={styles.biometricRow}>
          <ActivityIndicator size="small" color={colors.primary} />
          <Text style={[styles.biometricText, { color: colors.foreground }]}>
            Confirm with {biometric.label}…
          </Text>
        </View>
      ) : showRetry ? (
        <TouchableOpacity
          style={[styles.biometricRetry, { borderColor: colors.border, backgroundColor: colors.card }]}
          onPress={biometric.retry}
          accessibilityRole="button"
        >
          <Feather name="smartphone" size={15} color={colors.primary} />
          <Text style={[styles.biometricRetryText, { color: colors.primary }]}>
            Try {biometric.label} again, or enter your PIN below
          </Text>
        </TouchableOpacity>
      ) : null}
    </>
  );

  const body = (
    <>
      {/*
        ── A drawn keypad, not the OS keyboard ────────────────────────────────
        
        This was `<PinPad>`, which focuses a real hidden `TextInput` and raises the system
        keyboard. `PinKeypad`'s own docblock argued that was "still correct where it is used
        FULL-SCREEN: there the keyboard has room, and a real focused input is better for
        accessibility and for password managers." That reasoning does not survive contact with
        the actual screen, and a customer reported it plainly: Send-to-PulsePay did not look
        like a bank when it asked for a PIN, while Bank Transfer — which goes through
        `CheckoutSheet` and therefore `PinKeypad` — did.
        
        Four reasons the trade goes the other way for a TRANSACTION PIN:
        
        CORRECTION to the sentence above: Bank Transfer goes through `CheckoutSheet`, which
        carries its OWN private copy of the keypad — not `PinKeypad`. The two were identical in
        behaviour but drew different PIN indicators (circles here, filled boxes there), so this
        change delivered the argument's reasoning and not its conclusion: the flows still did not
        match, and it was reported as the card PIN looking "static" next to the normal one.
        `PinKeypad` now draws `CheckoutSheet`'s boxes, which is what actually closes the gap.
        
         1. **No password manager fills a 4-digit transaction PIN.** The accessibility argument
            was about text entry in general; this is four digits with a fixed length, and
            `PinKeypad` carries `accessibilityRole="button"` and a label on every key.
         2. **The OS keyboard puts a clipboard button next to a secret.** On the reported
            device that row also had a mic and an emoji picker. Samsung's keyboard offers
            clipboard HISTORY. None of that belongs beside a PIN that authorises a debit.
         3. **It looked broken.** The keyboard took ~45% of the screen for four digits, leaving
            a large void between the "Send ₦2,000.00 to …" summary and the keys. Every Nigerian
            banking app draws its own keypad, full-screen included.
         4. **Consistency.** Two PIN experiences for the same action in one app is the kind of
            inconsistency that makes a customer wonder which screen is the real one.
        
        `PinPad` stays exactly as it is, and is still the right control where a PIN is being
        SET or where the surface is a genuine text field — pin-setup, security, vault-detail and
        PinSheet all keep it. This changes the six PIN-authorised MONEY flows that render
        `PinStepUp`.
      */}
      <PinKeypad
        value={pin}
        onChange={setPin}
        onComplete={onComplete}
        /*
         * Disabled rather than unmounted while the request is in flight, so the dots stay
         * visible under `ProcessingOverlay` and a second tap cannot queue a fifth digit.
         */
        disabled={!!loading}
        error={error}
        testIDPrefix="stepup-pin"
      />

      {/*
        The processing screen, mounted HERE rather than in each flow.

        All six PIN-authorised screens — airtime, data, electricity, cable, and both transfer
        paths — already render this component and already pass `loading`, so putting the
        overlay here gives every one of them the same state with no per-screen change, and no
        flow added later can forget it. A convention that relies on six callers remembering is
        a convention that decays.

        It reuses `summary`, so the customer is told what is being authorised while they wait
        rather than watching an anonymous spinner.
      */}
      <ProcessingOverlay visible={!!loading} summary={summary} />

      {/*
        The attempt budget, only once the server has actually reported it.
        Never guessed — a made-up count either alarms a customer who has plenty of
        attempts left or reassures one who has none.

        The LAST attempt is escalated deliberately. The consequence of getting it wrong
        is not another error message, it is losing every money-out action for 24 hours
        — and a customer three digits into a fourth guess has no way to know they are
        one keystroke from that unless it is said plainly. A quiet grey line reading
        "1 attempt remaining" is not proportionate to what is about to happen.
      */}
      {typeof attemptsLeft === 'number' && attemptsLeft > 0 ? (
        attemptsLeft === 1 ? (
          <View
            style={[
              styles.lastAttempt,
              { backgroundColor: `${colors.destructive}14`, borderColor: `${colors.destructive}3D` },
            ]}
          >
            <Feather name="alert-triangle" size={15} color={colors.destructive} />
            <Text style={[styles.lastAttemptText, { color: colors.destructive }]}>
              This is your last attempt. One more incorrect PIN pauses transfers, card funding
              and withdrawals for 24 hours. Use “Forgot PIN” instead if you are unsure.
            </Text>
          </View>
        ) : (
          <Text style={[styles.attempts, { color: colors.mutedForeground }]}>
            {attemptsLeft} attempts remaining before money-out is paused for 24 hours.
          </Text>
        )
      ) : null}

      {/*
        No standing anti-phishing footer on the payment confirm — a line of fine
        print on every purchase is the kind of "inner-workings" copy that makes the
        flow read as busy rather than premium. It is still shown where it actually
        matters: when a PIN is first SET (PinSheet) and in Support. Only rendered
        here if a caller explicitly passes one.
      */}
      {footer ? (
        <Text style={[styles.footer, { color: colors.mutedForeground }]}>{footer}</Text>
      ) : null}
    </>
  );

  /*
   * ── SHEET: the transfer and bill presentation ───────────────────────────────
   *
   * A bottom-anchored panel in `CheckoutSheet`'s chrome. `flexGrow` on the space above it is what
   * pushes it down — the panel sizes to its content, so the keypad lands under the thumb on any
   * screen height instead of wherever a top-aligned scroll view happens to end it.
   *
   * Deliberately not a `Modal`. `CheckoutSheet` is one because it interrupts a payment the
   * customer started; this gate is the first thing they meet on entering a tab, and a modal scrim
   * over the tab bar would leave somebody who cannot remember their PIN with no way out but the
   * back gesture.
   */
  /*
   * ── WHAT IS UNDER THE LAST KEYPAD ROW, AND WHY `16` WAS A LOCKOUT ───────────
   *
   * This once read `paddingBottom: 16`, reasoning that "the tab bar — not the window — is the
   * floor, so a safe-area inset here would double the clearance". Both halves of that are wrong,
   * and the second follows from the first.
   *
   * The tab bar is `position: 'absolute'` (see `app/(tabs)/_layout.tsx`). It is not the floor under
   * this panel — it FLOATS OVER IT. So the panel drew to the bottom of the window and the bar
   * covered its last ~80pt, which is exactly the row `['', '0', 'del']`. That is not cosmetic: a
   * customer whose transaction PIN contains a 0 could not enter it at all, and nobody could correct
   * a mistyped digit, because delete is on the same hidden row — the Cards tab was unopenable for
   * anybody in either case.
   *
   * `tabBarClearance` is `tabBarHeight + TAB_CONTENT_BREATHING_ROOM`, and its docblock in
   * `lib/layout.ts` states this exact rule. It already includes the bottom inset, so nothing is
   * added to it.
   *
   * ── But only a GATE has a tab bar over it ───────────────────────────────────
   *
   * `SectionPinGate` renders inside `app/(tabs)/cards.tsx`, so the bar is there. The schedule PIN
   * in `app/cable.tsx` and `app/electricity.tsx` is a pushed route with NO tab bar, and reserving
   * ~106pt there left a band of dead space under the keypad and lifted it away from the thumb. Same
   * class of error as the original, arriving from the other direction: the number was borrowed from
   * a context instead of derived from this one.
   *
   * With no bar in the way the only thing to clear is the system navigation, which is
   * `bottomPad + SHEET_BOTTOM_BREATHING_ROOM` — the same expression `CheckoutSheet` now uses (it
   * held a bare `+ 16`, close enough to look right and different enough to keep the prompts from
   * matching). One constant, both sheets, so the last keypad row lands at the same height whether
   * the PIN is asked inside a checkout or on the schedule screen. That is the whole of the
   * complaint being fixed here.
   */
  const sheetBottomInset =
    sheetContext === 'gate' ? tabBarClearance : bottomPad + SHEET_BOTTOM_BREATHING_ROOM;

  return (
    <View style={styles.sheetFill}>
        {/*
          ── The space above the panel ────────────────────────────────────────────

          A bottom sheet normally sits over the screen it interrupted, so the area above it shows
          dimmed content. A GATE has nothing behind it by design — it is hiding the cards — so that
          area was plain background, and it read as a screen that had failed to load rather than as
          a section that is locked.

          One quiet lock mark fixes that, and it is deliberately WITHOUT words: the panel directly
          below already carries the title and the summary, and repeating them here would be the same
          copy twice on one screen.

          It is drawn ONLY for a gate. In a payment context the customer arrived from a screen they
          were already filling in, so there is no "failed to load" impression to correct, and the
          padlock was the loudest of the differences that made the schedule PIN look like a third
          design. `sheetSpacer` still renders either way, because it is what pushes the panel to the
          bottom.
        */}
        {/*
          ── THE LOCK MARK IS GONE, AND THAT FOLLOWS FROM THE SPACER CHANGE ────────
          
          It existed because a gate has nothing behind it by design — it is hiding the cards — so the
          area above the panel read as a screen that had failed to load, and one quiet mark fixed that.
          
          That reasoning stopped applying when `sheetSpacer` became `flexBasis: 0`. The spacer now
          collapses to almost nothing, so there is no empty region left to explain — and a 56pt circle
          in a 20pt gap is exactly what the screenshot showed: a padlock sliced off by the top of the
          display, reported as "the one that looks like padlock is almost cut at the top".
          
          Removing it also gives the panel back the height, which is what stopped the lockout message
          pushing the biometric link under the tab bar.
        */}
        <View style={styles.sheetSpacer} />
        <View
          style={[
            styles.sheetPanel,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              paddingBottom: sheetBottomInset,
            },
          ]}
        >
        <View style={[styles.grabber, { backgroundColor: colors.border }]} />
        {/*
          ── THE KEYPAD IS NEVER PUSHED OFF THE SCREEN ──────────────────────────────
          
          Reported with a screenshot: the final step of the card-PIN flow rendered rows 1–6 and then a
          strip of unreadable glyph fragments where 7-8-9 should be. Those fragments were the TOP EDGE
          of the last keypad row, sliced by the bottom of the display — the panel had overflowed and
          the row was half off-screen.
          
          The cause is in the styles rather than the keypad. `sheetSpacer` shrinks (`flexShrink: 1`),
          so the panel is pushed down correctly, but `sheetPanel` had no `flexShrink` and no
          `maxHeight` — so once the spacer reached zero the panel simply kept its intrinsic height and
          ran past the edge. Any caller with enough copy above the dots triggered it, and that step is
          the wordiest in the app: a title, a summary, a note, and on the card screen two explanatory
          panels above all of it.
          
          The fix separates what MAY be lost from what MUST NOT. The explanatory block scrolls and is
          allowed to shrink; the dots and the keypad never do. That ordering is the whole point — copy
          the customer has already read is worth sacrificing, and the control they are trying to use
          is not. Trimming the copy (done separately on the card screen) makes it rarer; this makes it
          impossible, including on a small display, at a large system font size, or in a language with
          longer words.
          
          `scrollEnabled` is driven by nothing — the ScrollView only scrolls when its content exceeds
          the space it was given, which is exactly the condition being handled.
        */}
        <ScrollView
          style={styles.sheetCopy}
          contentContainerStyle={styles.sheetCopyContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {reason}
          {biometricRow}
        </ScrollView>
        {body}
        {/*
          ── A CALLER'S OWN AFFORDANCE, INSIDE THE PANEL ────────────────────────────
          
          Rendered here, within `sheetPanel` and therefore ABOVE `paddingBottom: sheetBottomInset`,
          because outside it there is nowhere safe to put anything.
          
          Reported as "there is no fingerprint or face ID when I go to card tap". The button existed
          and was even correctly gated on the device having an enrolled biometric — `SectionPinGate`
          simply rendered it as a SIBLING after this component. This root is `flex: 1`, so the sibling
          got the last ~44pt of the screen, which is exactly the strip the tab bar occupies:
          `(tabs)/_layout.tsx` sets `tabBarStyle: { position: 'absolute' }`, so the bar floats OVER
          content rather than sitting beside it. The button was drawn underneath it — invisible and
          untappable, on the one screen whose fallback it is.
          
          A slot inside the panel makes that impossible for any caller: `sheetBottomInset` already
          reserves the bar's height, so anything placed here clears it by construction.
        */}
        {belowKeypad}
      </View>
    </View>
  );
}

/*
 * The `inline` branch that used to follow is gone: a `ScrollView` with `contentContainerStyle`
 * `{ gap: 24, paddingBottom: 24 }` that laid the same parts out top-aligned. It was the DEFAULT, so
 * every caller that did not opt into `sheet` got it — which after five rounds of fixing individual
 * callers still meant all six PIN prompts in `app/card-detail.tsx`.
 *
 * Deleted rather than left unreferenced. An unused layout that the whole app used to render is the
 * most likely thing in this file to come back by accident, and its `wrap` style went with it for the
 * same reason.
 */

const styles = StyleSheet.create({
  /*
   * ── SHEET CHROME, COPIED FROM CheckoutSheet ─────────────────────────────────
   *
   * `borderTopLeftRadius`/`Right` 26, `paddingHorizontal` 20, `paddingTop` 10 and the 40×4
   * grabber are `CheckoutSheet`'s exact values, not similar ones. `pinPromptsAreIdentical.test.ts`
   * reads both files and compares them, because "similar" is how this ended up needing fixing
   * three times.
   *
   * The one deliberate difference is that there is no scrim and no `position: absolute` — this
   * panel is a child of the tab screen rather than a modal over the window, so the tab bar stays
   * tappable. See the `presentation` docblock.
   */
  sheetFill: { flex: 1 },
  /*
   * Pushes the panel to the bottom, and centres the lock mark in whatever is left.
   *
   * `flexShrink: 1` matters: without it this keeps its content height and the PANEL is what gets
   * squeezed on a short screen — which is the class of bug that hid the last keypad row in the first
   * place. The keypad must never be the thing that gives way, so the spacer yields instead.
   */
  /*
   * `flexBasis: 0` is what makes the spacer yield BEFORE the panel, and its absence was the bug.
   *
   * Reported twice with a screenshot: the summary line sliced through the middle of the letters while
   * the lock mark above it still sat in generous space. That combination is the whole diagnosis — the
   * panel was being squeezed while the spacer was not.
   *
   * Flexbox distributes shrinkage in proportion to each item's flex BASIS. With the basis left as
   * content, this spacer's basis was its 56pt lock mark and the panel's was several hundred points,
   * so the panel absorbed almost all of the reduction and the spacer kept its space. The panel's only
   * shrinkable child is the copy ScrollView, so the text was what gave way — the exact opposite of
   * the intended order, in which empty space goes first and content goes last.
   *
   * `flexBasis: 0` means this occupies FREE space only. Under pressure it collapses to nothing before
   * the panel loses a single point, which is what "the keypad must never be the thing that gives way"
   * requires — and, now, the copy too.
   */
  sheetSpacer: { flexGrow: 1, flexShrink: 1, flexBasis: 0, alignItems: 'center', justifyContent: 'center' },
  /*
   * `lockMark` is GONE, and the style went with the element on purpose.
   *
   * It was a 56pt circled padlock centred in the space above the panel, there because a gate has
   * nothing behind it and that area otherwise read as a screen that had failed to load. Once
   * `sheetSpacer` became `flexBasis: 0` that space collapsed, and a 56pt circle in a ~20pt gap is
   * what the screenshot showed: a padlock sliced off by the top of the display.
   *
   * Leaving the style behind would be an invitation to render it again — the same reasoning the note
   * above gives for deleting `pinHeader` and `shield` rather than orphaning them.
   */
  sheetPanel: {
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    paddingHorizontal: 20,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 18,
    /*
     * `flexShrink: 1` is the fix for the clipped keypad, and its absence was the bug.
     *
     * `sheetSpacer` above already shrinks, so the panel gets pushed to the bottom correctly — but
     * with no `flexShrink` here the panel kept its full intrinsic height once the spacer hit zero
     * and simply ran off the bottom of the display, taking the last keypad row with it. Allowing the
     * panel to shrink is what makes the ScrollView around the copy able to give ground.
     */
    flexShrink: 1,
  },
  /*
   * The explanatory copy: allowed to shrink and scroll, so the keypad below it cannot be displaced.
   * `flexGrow: 0` so it never claims space the keypad needs when the copy is short.
   */
  /*
   * A scroll BOUNDARY, not a clip floor — and that distinction is the fix.
   *
   * The previous attempt gave this `flexShrink: 1` with `minHeight: 44`, reasoning that a floor would
   * stop the copy being squeezed away. It did the opposite of what was wanted: `minHeight` is where
   * shrinking STOPS, not where clipping stops, so the ScrollView settled at exactly 44pt and sliced
   * the summary through the middle of the letters. A second screenshot came back showing precisely
   * that. `minHeight` was the wrong instrument.
   *
   * `flexShrink: 0` says this content is not negotiable: it is two short lines that tell the customer
   * what they are authorising, and the anti-phishing case for showing them does not survive showing
   * half of them. `maxHeight` then bounds the panel's intrinsic height so the keypad still cannot be
   * pushed off the bottom — if a caller ever passes copy longer than ~7 lines it scrolls INSIDE this
   * box, which is what a ScrollView is for and what the old comment claimed was happening.
   *
   * With `sheetSpacer` now at `flexBasis: 0`, empty space is what absorbs a short screen. This box
   * only reaches its cap when the copy itself is genuinely long.
   */
  sheetCopy: { flexGrow: 0, flexShrink: 0, maxHeight: 140 },
  /*
   * `width: '100%'` pins the content container to the ScrollView's own width.
   *
   * A ScrollView's content container is sized by its CONTENT on the scrolling axis, and left to itself
   * it can also stretch on the cross axis to fit an unbreakable child — at which point a long line of
   * copy widens the container instead of wrapping inside it, and the overflow is simply not visible.
   * Stating the width removes that possibility: the text has a fixed box to wrap in.
   */
  sheetCopyContent: { gap: 18, width: '100%' },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 10 },
  biometricRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    marginTop: -6,
  },
  biometricText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
  },
  biometricRetry: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: -6,
  },
  biometricRetryText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
  },
  /*
   * No border, no fill, no padding — this is a line of text now, not a card.
   *
   * It kept `borderWidth`, `padding: 14` and a tinted background while it held the shield. Leaving
   * those behind would have drawn an empty bordered box around the summary, which is the same
   * "second surface above the boxes" the complaint was about, just paler.
   */
  reason: { flexDirection: 'row', marginTop: 2 },
  /*
   * `pinHeader` and `pinHeaderTitle` are GONE, along with the row they styled. They were
   * `CheckoutSheet`'s two header styles copied here value for value, and the previous version of
   * this comment described a test that "reads both files and compares these" — which is the
   * workaround, not the fix. `PinPromptHeader` owns those values once, so there is nothing left to
   * compare. Leaving the blocks behind would have been the next divergence already written: an
   * unused `pinHeader: { ... }` in the file that historically diverged is an invitation.
   */
  /*
   * `shield` was removed with the card it belonged to — a 34pt tinted rounded square holding an
   * icon, and the single most prominent thing on the screen. It is the reason a card PIN and a
   * checkout PIN read as two different products however exactly the keypad matched.
   *
   * `reasonTitle` survives, for overridden titles only. See the note at its call site: the card-PIN
   * flow asks for two different four-digit secrets in succession, and this line is what stops the
   * customer storing the PIN that moves their money as their POS PIN.
   */
  reasonTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14.5, marginBottom: 3 },
  reasonBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  reasonNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17, marginTop: 6 },
  attempts: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
    textAlign: 'center',
    marginTop: -6,
  },
  lastAttempt: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: -6,
  },
  lastAttemptText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
    lineHeight: 18,
    flex: 1,
  },
  footer: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    textAlign: 'center',
    lineHeight: 17,
  },
});
