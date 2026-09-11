import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, ClipPath, Defs, Path } from 'react-native-svg';
import { PulsePayMark } from '@/components/PulsePayMark';
import { Feather } from '@expo/vector-icons';
import { panGroups } from '@/lib/cardPan';
import type { Card, CardReveal } from '@/lib/types';

interface CardItemProps {
  card: Card;
  onPress?: () => void;
  /**
   * Full credentials, when the customer has just authorised a reveal. Absent
   * means the card renders masked — never a fabricated PAN.
   */
  reveal?: CardReveal | null;
  /** Show the masked number rather than the all-dots placeholder. */
  showMasked?: boolean;
}

/**
 * The card's white face of the PulsePay mark.
 *
 * The geometry moved to `components/PulsePayMark.tsx` when the full receipt needed the same
 * mark in ink rather than white — the alternative was a second hand-ported copy of the path
 * data, and this file's previous note ("kept in sync manually") was already the warning. This
 * wrapper keeps the call sites below reading as they did.
 */
function PulsePayMarkWhite({ size = 22, opacity = 1 }: { size?: number; opacity?: number }) {
  return <PulsePayMark size={size} color="#FFFFFF" opacity={opacity} />;
}

/**
 * The Mastercard symbol: two interlocking circles.
 *
 * ## What changed, and why the old one read as "two dots"
 *
 * The previous version drew both circles at `opacity: 0.95` and let them overlap.
 * That is not how the mark is built. In the real symbol the intersection is its own
 * shape in a THIRD colour — `#FF5F00` — and it is the interlock that makes the mark
 * legible as Mastercard rather than as two coincidental discs. Two translucent
 * circles instead produce a muddy blended band whose colour depends on whatever is
 * behind them, which on a gradient card changes across its own width.
 *
 * So: both circles fully opaque in their exact brand colours, and the lens drawn
 * explicitly on top. `clipPath` is used for the lens rather than approximating it
 * with a hand-written bezier, so the intersection is mathematically the overlap of
 * the two circles at any size.
 *
 * Geometry is proportional to `size`, so this is resolution-independent — no 2x/3x
 * raster set, and it stays sharp if the card is ever rendered larger.
 *
 * NOTE ON ARTWORK: this is a faithful vector reconstruction, not the licensed file.
 * Mastercard distribute approved SVGs through their brand centre, and for a Play
 * Store release those should be dropped in as assets to be exactly on-spec. The
 * geometry below is correct; only provenance differs.
 */
export function MastercardMark({ size = 26 }: { size?: number }) {
  const r = size / 2;
  /*
   * Centres 0.55 diameters apart, giving a total width:height of 1.55:1 — the
   * official symbol's own proportion — and a lens 45% of a diameter wide.
   *
   * Both numbers were arrived at by rendering the mark at 0.72, 0.62 and 0.55 and
   * comparing. At 0.72 (a 1.72:1 mark) the intersection is a thin sliver and the
   * thing reads as two circles grazing each other rather than as an interlock. The
   * overlap is the mark; getting it narrow is the difference between "Mastercard"
   * and "two dots".
   *
   * Written as `cx1 + gap` rather than as an absolute: the first attempt set
   * `cx2 = size * 0.72`, which is 1.44r from the origin and therefore only 0.44r
   * from cx1, so the circles very nearly coincided.
   */
  const cx1 = r;
  const cx2 = cx1 + size * 0.55;
  const width = cx2 + r;

  return (
    <View style={{ alignItems: 'center' }}>
      <Svg width={width} height={size} viewBox={`0 0 ${width} ${size}`}>
        <Defs>
          {/* The lens = left circle clipped by the right circle. */}
          <ClipPath id="mc-lens">
            <Circle cx={cx2} cy={r} r={r} />
          </ClipPath>
        </Defs>
        <Circle cx={cx1} cy={r} r={r} fill="#EB001B" />
        <Circle cx={cx2} cy={r} r={r} fill="#F79E1B" />
        {/*
          The interlock. Without this the mark is wrong in a way that is hard to
          name but immediately visible next to a real card.
        */}
        <Circle cx={cx1} cy={r} r={r} fill="#FF5F00" clipPath="url(#mc-lens)" />
      </Svg>
      <Text
        style={{
          fontFamily: 'PlusJakartaSans_600SemiBold',
          /*
           * Floored at 6px. At `size * 0.2` a 24px symbol gave a 4.8px wordmark,
           * which renders as a grey smudge rather than as a word — worse than
           * omitting it. 6px is the smallest that still resolves as letters.
           */
          fontSize: Math.max(6, size * 0.24),
          color: 'rgba(255,255,255,0.82)',
          letterSpacing: 0.1,
          marginTop: 2,
          includeFontPadding: false,
        }}
      >
        mastercard
      </Text>
    </View>
  );
}

/**
 * The Visa wordmark, as a single filled path.
 *
 * Source: `aaronfagan/svg-credit-card-payment-icons`, `flat/visa.svg`, Apache-2.0. Its
 * plate is 780×500 with the wordmark in white over Visa blue `#1434CB`; this is the
 * white path alone, so the caller supplies the colour and can put it on a card face or
 * on a light tile.
 *
 * Extracted verbatim. Not reformatted, not re-plotted, not "tidied" — the whole point
 * of taking real artwork is that nothing here is my interpretation of a curve.
 */
const VISA_WORDMARK_PATH =
  'M489.823 143.111C442.988 143.111 401.134 167.393 401.134 212.256C401.134 263.706 ' +
  '475.364 267.259 475.364 293.106C475.364 303.989 462.895 313.731 441.6 313.731C411.377 ' +
  '313.731 388.789 300.119 388.789 300.119L379.123 345.391C379.123 345.391 405.145 ' +
  '356.889 439.692 356.889C490.898 356.889 531.19 331.415 531.19 285.784C531.19 231.419 ' +
  '456.652 227.971 456.652 203.981C456.652 195.455 466.887 186.114 488.122 186.114C512.081 ' +
  '186.114 531.628 196.014 531.628 196.014L541.087 152.289C541.087 152.289 519.818 143.111 ' +
  '489.823 143.111ZM61.3294 146.411L60.1953 153.011C60.1953 153.011 79.8988 156.618 ' +
  '97.645 163.814C120.495 172.064 122.122 176.868 125.971 191.786L167.905 353.486H224.118' +
  'L310.719 146.411H254.635L198.989 287.202L176.282 167.861C174.199 154.203 163.651 ' +
  '146.411 150.74 146.411H61.3294ZM333.271 146.411L289.275 353.486H342.756L386.598 ' +
  '146.411H333.271ZM631.554 146.411C618.658 146.411 611.825 153.318 606.811 165.386L528.458 ' +
  '353.486H584.542L595.393 322.136H663.72L670.318 353.486H719.805L676.633 146.411H631.554Z' +
  'M638.848 202.356L655.473 280.061H610.935L638.848 202.356Z';

/**
 * The Visa wordmark.
 *
 * ## Why this exists at all
 *
 * It did not. `NetworkMark` handled exactly one network — Mastercard — and rendered
 * everything else as the literal string in `card_type`. Since `virtual_cards.card_type`
 * DEFAULTS to `'VISA'`, that meant the common case, and the majority of cards on the
 * platform, showed the word "VISA" set in the app's UI font in the corner where a
 * customer expects the network's mark. Next to any real card it looks unfinished.
 *
 * ## The letterforms
 *
 * Drawn as filled vector paths on a 132×44 grid, obliqued to the right the way the
 * Visa logotype is, with the two features that make it read as Visa rather than as
 * italic text: the `A` has NO crossbar, and the terminals are cut square and
 * vertical rather than perpendicular to the stroke.
 *
 * White, because this only ever sits on the dark graphite or coral card faces —
 * both of which the brand's own reversed treatment is intended for.
 *
 * ## The letterforms are no longer mine
 *
 * Everything above described a hand-drawn reconstruction: four paths I plotted on a
 * 132×44 grid. Rendered side by side against the Mastercard symbol it was the weak
 * mark of the pair, and the report was specific — *"look at how Mastercard has logo
 * our card Mastercard and look how clean its"*. It was right. Hand-plotting a
 * logotype's curves gets the silhouette and misses the fit: my `S` went thin through
 * the lower bowl and the `A`'s counter was the wrong shape, both visible the moment
 * it was enlarged.
 *
 * So the geometry below is the REAL Visa wordmark, taken from
 * `aaronfagan/svg-credit-card-payment-icons` (Apache-2.0), which ships the marks as
 * proper vector artwork. One path instead of four, correct in every curve, and still
 * resolution-independent.
 *
 * `viewBox="60 143 660 214"` crops the source's 780×500 plate to the ink: the
 * wordmark occupies x 60.2→719.8 and y 143.1→356.9 inside it, so the untrimmed box
 * is mostly the blue background and would have rendered the mark tiny and
 * off-centre in its slot.
 */
export function VisaMark({ width = 46, color = '#FFFFFF' }: { width?: number; color?: string }) {
  /*
   * `color` exists because this mark is now shown in two places with opposite backgrounds.
   *
   * On a card face it sits on graphite or oxblood, so white is right and stays the default. On the
   * create-card picker it sits on a light tile, where a white wordmark is invisible — and an
   * invisible logo on the control that chooses between two networks is the one place it cannot be.
   * Visa's brand guidance allows a single-colour reversed OR positive treatment, so recolouring is
   * on-spec rather than a workaround.
   */
  /*
   * 660×214 is the wordmark's own bounding box, so `height` follows from `width` and
   * the mark can never be stretched by a caller passing a mismatched pair.
   */
  const height = (width * 214) / 660;
  return (
    <Svg width={width} height={height} viewBox="60 143 660 214" fill="none">
      <Path
        d={VISA_WORDMARK_PATH}
        fill={color}
        /*
         * evenodd, because the `A`'s counter is a subpath inside the same `d` rather than
         * a separate element. Under the default nonzero rule the hole only appears if the
         * inner contour happens to wind opposite to the outer one — a silent dependency on
         * the source file's point order, and the difference between an `A` and a blob.
         */
        fillRule="evenodd"
      />
    </Svg>
  );
}

/**
 * The Verve lockup: navy panel, red disc, white "Verve".
 *
 * ## Why this exists
 *
 * It did not, and `NetworkMark` said so in as many words: *"Anything we do not have
 * artwork for is still rendered as text — Verve is the live example."* So every naira
 * card — which is every Verve card, and the default product — carried the word VERVE
 * set in the app's own UI font in the corner where a customer looks for a scheme mark.
 * Beside a Mastercard card it did not look like a different network; it looked
 * unfinished. The report: *"I want both Verve and Visa to also have their standard
 * brand or logo on the card too so that customers can easily differentiate."*
 *
 * ## The proportions are measured, not guessed
 *
 * Taken off the reference artwork on Verve International's Wikipedia article, by
 * decoding the PNG and finding the actual pixel bounds of each element:
 *
 *   · panel        2038 × 795  → 2.564 : 1
 *   · navy         #00425F     (sampled, not eyeballed)
 *   · red disc     #EE312A, centred at 22.8% of the panel's width and 47.8% of its
 *                  height, radius 36.7% of the height
 *   · wordmark     starts at 11.5% of the width, cap height 51% of the panel
 *
 * Every number below is expressed as a fraction of `height`, so the lockup is correct
 * at any size and there is no second set of constants to keep in step.
 *
 * ## Why the wordmark is TYPE rather than paths
 *
 * Because hand-plotting five glyphs is exactly what went wrong with the Visa mark
 * above — the silhouette comes out right and the fit does not. Plus Jakarta Sans
 * ExtraBold is a real typeface, already in the bundle, and close to the reference's
 * geometric-sans letterforms. A professionally drawn approximation beats my own
 * bezier work, and the distinctive part of this lockup is the navy-panel-and-red-disc
 * construction rather than the precise shape of the `e`.
 *
 * NOTE ON ARTWORK: as with the two marks above, this is a faithful reconstruction and
 * not Interswitch's licensed file. It reproduces the lockup's structure, measured
 * proportions and exact brand colours; dropping in the official asset from Verve's
 * brand centre is still the right move before a store release. The reference used for
 * measurement is CC BY-SA and is deliberately NOT bundled — a share-alike asset has no
 * business inside a proprietary app, and it was only ever a ruler.
 */
export function VerveMark({ height = 26 }: { height?: number }) {
  const width = height * 2.564;
  const discR = height * 0.3673;
  return (
    <View
      style={{
        width,
        height,
        backgroundColor: '#00425F',
        borderRadius: height * 0.06,
        /*
         * The disc is positioned from the panel's own edges and would otherwise paint
         * outside the rounded corners on Android, which does not clip children to a
         * parent's border radius unless told to.
         */
        overflow: 'hidden',
        justifyContent: 'center',
      }}
    >
      <View
        style={{
          position: 'absolute',
          left: width * 0.2282 - discR,
          top: height * 0.478 - discR,
          width: discR * 2,
          height: discR * 2,
          borderRadius: discR,
          backgroundColor: '#EE312A',
        }}
      />
      <Text
        style={{
          fontFamily: 'PlusJakartaSans_800ExtraBold',
          fontSize: height * 0.7,
          lineHeight: height,
          color: '#FFFFFF',
          marginLeft: width * 0.115,
          letterSpacing: -height * 0.02,
          /*
           * Android adds vertical padding inside a Text box from the font's own metrics,
           * which pushes the baseline down and knocks the wordmark off the disc's centre —
           * on a mark this small that reads as a misprint rather than as a few pixels.
           */
          includeFontPadding: false,
        }}
      >
        Verve
      </Text>
    </View>
  );
}

/**
 * The network mark, or the provider's own name.
 *
 * Deliberately does NOT default to any network's artwork. Printing a network logo on
 * a card issued by a different network is a factual claim about where the card is
 * accepted, and getting it wrong sends a customer to a checkout that declines them.
 * So the text fallback stays for anything unrecognised — it is now genuinely a
 * fallback rather than, as it was, the branch every naira card took.
 */
function NetworkMark({ cardType }: { cardType?: string | null }) {
  const network = (cardType ?? '').trim().toUpperCase();
  /*
   * Sized so all three marks carry comparable visual weight, which is the substance of
   * the report rather than a detail of it: three cards in one list must not look like
   * one finished product and two drafts.
   *
   *   Mastercard  1.55 × 24            ≈ 37 × 24, plus the wordmark beneath  ≈ 37 × 32
   *   Visa        48 wide, 660:214     ≈ 48 × 16
   *   Verve       26 tall, 2.564:1     ≈ 67 × 26
   *
   * Visa went from 38 to 48 because a 12px-tall wordmark beside a 32px Mastercard mark
   * read as half the brand — the marks were width-matched, and width is the wrong axis
   * when one mark is a two-line stack and the other a single line of type.
   */
  if (network === 'MASTERCARD') return <MastercardMark size={24} />;
  if (network === 'VISA') return <VisaMark width={48} />;
  if (network === 'VERVE') return <VerveMark height={26} />;
  return (
    <Text
      style={{
        fontFamily: 'PlusJakartaSans_700Bold',
        fontSize: 10,
        letterSpacing: 1.2,
        color: 'rgba(255,255,255,0.85)',
        textTransform: 'uppercase',
        includeFontPadding: false,
      }}
    >
      {cardType?.trim() || 'CARD'}
    </Text>
  );
}

/**
 * The EMV contact plate.
 *
 * The single detail that most makes a rendered rectangle read as a payment card,
 * which is why web draws it and why it is reproduced here rather than dropped:
 * without it the mobile card looked like a coloured panel with text on it while
 * the web card looked like a card. Gold for the graphite colourway, silver for
 * coral — matching web's `EMVChip variant`.
 */
function EmvChip({ variant }: { variant: 'gold' | 'silver' }) {
  const stops =
    variant === 'gold'
      ? (['#f0d78a', '#d9b654', '#c8970a', '#f5e47a', '#b8860b', '#e8c84a'] as const)
      : (['#fafafa', '#dcdcdc', '#b8b8b8', '#f0f0f0', '#a8a8a8', '#e0e0e0'] as const);

  return (
    <View style={styles.chipOuter}>
      <LinearGradient
        colors={stops}
        locations={[0, 0.22, 0.42, 0.58, 0.78, 1]}
        start={{ x: 0.15, y: 0 }}
        end={{ x: 0.85, y: 1 }}
        style={styles.chip}
      >
        {/* Three contact lines and a vertical divider, as on a real contact plate. */}
        <View style={styles.chipLines}>
          <View style={styles.chipLine} />
          <View style={styles.chipLine} />
          <View style={styles.chipLine} />
        </View>
        <View style={styles.chipDivider} pointerEvents="none" />
        <View style={styles.chipPad} pointerEvents="none" />
      </LinearGradient>
    </View>
  );
}

/*
 * Tuples, not arrays — `LinearGradient` requires at least two colour stops at the
 * TYPE level, so it can catch a single-colour gradient at compile time. Casting
 * the stop lists to `string[]` throws that guarantee away silently.
 */
/*
 * ── THE TWO FINISHES ──────────────────────────────────────────────────────────
 *
 * Both are the SAME five-stop recipe, one tinted. That is what makes the pair read
 * as one product in two metals rather than two different cards: a bright band near
 * the top-left where light catches, a deep core, and a slight lift again at the
 * bottom-right so the face is never flat.
 *
 * `GRAPHITE` (NGN) is warmed very slightly off neutral — a pure grey ramp reads as
 * plastic, a hint of blue-black reads as anodised metal.
 *
 * `BURGUNDY` (USD) replaced a bright coral ramp that started at #F0563A. That was
 * the brand's UI accent used as a card finish, and at full saturation it looked
 * flat and printed — the opposite of premium — and it also fought the coral app
 * chrome around it. This is a deep oxblood: dark enough that white type and the
 * metallic chip carry the contrast, saturated enough to still be unmistakably red.
 */
const GRAPHITE_STOPS = ['#26262B', '#131316', '#08080A', '#101013', '#1C1C21'] as const;
const GRAPHITE_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;
const BURGUNDY_STOPS = ['#7E1F2A', '#5E1520', '#3D0C15', '#4A1019', '#651822'] as const;
const BURGUNDY_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;
/**
 * ── MASTERCARD AND VERVE GET THEIR OWN FACES TOO ──────────────────────────────────
 *
 * ## Why this was necessary, measured rather than assumed
 *
 * Giving Visa its own blue face was supposed to end "every card looks the same". It did not,
 * and a query against production says exactly why: **there is not one Visa card in
 * existence.** Every live card is `MASTERCARD/USD` or `VERVE/NGN`. So the blue face is
 * invisible to every customer, and what people actually hold is:
 *
 *   • Mastercard USD → burgundy, mid-tone `#3D0C15`
 *   • Verve NGN      → graphite, mid-tone `#08080A`
 *
 * Both are nearly black. Nominally two colourways; at card size in a carousel, two dark
 * rectangles. The instruction — every card a separate colour so you can tell one from the
 * next — was not satisfied by adding a third dark face nobody has.
 *
 * ## The two things that had to change
 *
 * **1. The face comes from the NETWORK, not the currency.** Currency-driven meant a
 * Mastercard and a Verve of the same currency were identical by construction, which is the
 * bug. A card's scheme is what it is; the currency is what it holds.
 *
 * **2. The faces separate in LIGHTNESS as well as hue.** This is the part the first attempt
 * missed. Three ramps can have different hex values and still read as one colour when all
 * three sit at ~5% lightness — hue is barely perceptible in near-black, especially on an OLED
 * panel at an angle. So the families are blue / warm red / steel, and the steel one is
 * deliberately much lighter, because a light card beside a dark card is distinguishable
 * across a room and two dark cards are not.
 */

/*
 * ── THE THREE FACES, ASSIGNED ON INSTRUCTION ───────────────────────────────────────
 *
 * Reassigned deliberately, and the reasoning is the owner's rather than derived:
 *
 *   Mastercard → the dashboard colour (Pulse Coral)
 *   Visa       → what Mastercard used to be (oxblood into orange)
 *   Verve      → a better dark than the brushed steel that preceded it
 *
 * Two things carried over from the previous pass, because they are what made the faces
 * legible rather than merely different:
 *
 *   1. **The face comes from the SCHEME, not the currency.** Currency-driven meant two cards
 *      of the same currency were identical by construction.
 *   2. **They separate in LIGHTNESS as well as hue.** Three ramps can hold entirely different
 *      hex values and still read as one colour when all three sit near black. Coral is bright,
 *      oxblood is mid, obsidian is dark — that ladder is what makes a carousel readable at a
 *      glance, and a test enforces the spread rather than trusting the eye.
 */

/*
 * Mastercard: the dashboard's own Pulse Coral ramp.
 *
 * `#D86552 → #C34430 → #9F3724` is lifted verbatim from `BalanceCard`, so the card and the
 * balance it spends from are the same colour. Five stops rather than three because three band
 * visibly across a card-sized area; the two additions sit BETWEEN the dashboard's values, so
 * the identity is unchanged and only the banding is fixed.
 *
 * Deepens toward the corner rather than brightening, matching the dashboard's note on the same
 * ramp: the white PAN and holder name keep climbing in contrast across the face.
 */
const MASTERCARD_STOPS = ['#D86552', '#CE5340', '#C34430', '#B03D2A', '#9F3724'] as const;
const MASTERCARD_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;

/*
 * Visa: the oxblood-into-orange face Mastercard used to wear.
 *
 * Moved across intact — same stops, same late weighting — so the look that was approved is the
 * look that ships, just on the other scheme. `#FF5F00` lights the bottom-right corner under the
 * network mark; held there rather than spread, because as a corner light it reads as metal
 * catching light and across the face it reads as plastic.
 *
 * The midnight-blue-into-cobalt ramp that lived here is gone. It was specified for Visa and then
 * measured to be invisible: production held no Visa cards at all, so the one face nobody could
 * see was the only one that had been designed for a scheme.
 */
const VISA_STOPS = ['#8E2836', '#6B1A26', '#4A1019', '#A83218', '#FF5F00'] as const;
const VISA_LOCATIONS = [0, 0.34, 0.62, 0.88, 1] as const;

/*
 * Verve: obsidian. Black, with a graphite sheen rather than a blue one.
 *
 * ## Two rejections, and what each one taught
 *
 * The brushed steel (`#525A64 → #7C8A99`) was rejected for reading as grey plastic: a mid-grey
 * has no depth to catch. The reply to that was `#2B3245 → #10131C → #3D4A6B` — "obsidian with a
 * blue-violet lift" — and that was rejected too, reported simply as *"I think this verve card
 * should be black colour"*.
 *
 * It was right. The intent had been near-black with a highlight, but the ramp does not spend its
 * area at the middle stop: `#2B3245` occupies the top-left where most of the face is read, and
 * `#3D4A6B` lights the whole corner. Both are unmistakably blue — B is 46 higher than R in the
 * corner stop — so the face read as navy and the "obsidian" only existed at one interior stop
 * nobody looks at. Naming a colour in a comment does not make the gradient that colour.
 *
 * ## What black needs in order not to look broken
 *
 * Flat `#000000` reads as a switched-off screen, which is the failure the steel was reaching past.
 * So this keeps the structure that made the previous ramp feel like metal and drops the hue: every
 * stop is a NEUTRAL graphite, and the corner lift is `#2A2E34`, where blue sits only 10 above red.
 * Enough to catch light and read as brushed black metal; not enough to read as a colour.
 *
 * It is still the coolest face in the set — both scheme faces are warm — so the silver chip plate
 * keyed to `isVerve` remains correct.
 */
const VERVE_STOPS = ['#1A1C1F', '#121417', '#0A0B0D', '#15171A', '#2A2E34'] as const;
const VERVE_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;

const TERMINATED_STOPS = ['#2E2A29', '#262322', '#1F1D1C'] as const;
const TERMINATED_LOCATIONS = [0, 0.5, 1] as const;
const FROZEN_STOPS = ['#241A1B', '#2E2124', '#1D1617'] as const;
const FROZEN_LOCATIONS = [0, 0.5, 1] as const;

/**
 * CURRENCY → COLOURWAY: NGN carries coral/espresso, USD carries brushed graphite.
 *
 * `getCardTheme` is the one place that mapping lives — mirrored by the
 * `coralTheme` flag in web's `CardVisual`. (The fix for the coral-card-on-coral-
 * dashboard clash lives in the Cards page's own hero colour, not here.)
 */
function getCardTheme(
  currency: string | undefined,
  status: Card['status'],
  /**
   * The card's payment SCHEME — "VISA", "MASTERCARD", "VERVE".
   *
   * Deliberately named `network`, not `brand`: the distinction matters and is asserted in
   * `cardVisualBoundaries.test.ts`. A network is what the card itself is, printed on the
   * plastic and chosen at creation. A brand would be whoever the customer last paid, and
   * that must never reach the card face.
   */
  network?: string | null,
) {
  /*
   * NGN = graphite (dark metal). USD = burgundy (deep oxblood).
   *
   * This is the reverse of what it was — USD used to take graphite and NGN the bright
   * coral — and the swap was specified deliberately: the naira card is the everyday
   * card and reads as the flagship in black, and the dollar card is the one that wants
   * distinguishing at a glance. Only the colourway swapped; the structure, the chip,
   * the contactless mark, the watermark and the type are untouched.
   */
  /*
   * USD takes the graphite (dark) face; NGN takes the burgundy.
   *
   * `tinted` is the burgundy face, so it is the NGN card. This is the second pass at
   * the mapping — it was briefly the other way round — and it is now settled: the
   * dollar card is the dark metal one, the naira card is the oxblood one.
   */
  const isUsd = (currency ?? 'USD').toUpperCase() === 'USD';
  const tinted = !isUsd;
  /*
   * ── VISA GETS ITS OWN FACE ──────────────────────────────────────────────────────
   *
   * The first colourway rule in this file was "currency and status, nothing else", and it
   * was written to stop a card taking its appearance from a MERCHANT the customer had paid
   * — a Netflix-red debit card. That rule stands, and this does not weaken it: a card's own
   * payment scheme is not a merchant. It is printed on the plastic, the customer chose it
   * when they created the card, and it is the one piece of branding a real card always
   * carries.
   *
   * It also fixes a genuine collision. Before this, a Visa USD card and a Mastercard USD
   * card were the SAME burgundy, distinguishable only by a 38px mark in the corner — so the
   * two cards in a carousel could look identical while behaving differently at a terminal.
   *
   * Midnight blue to cobalt is Visa's own territory and sits well apart from both existing
   * faces: graphite (NGN) and burgundy (USD Mastercard).
   */
  const scheme = (network ?? '').trim().toUpperCase();
  const isVisa = scheme === 'VISA';
  const isMastercard = scheme === 'MASTERCARD';
  const isVerve = scheme === 'VERVE';
  /*
   * The currency fallback is kept, and it is not dead code.
   *
   * `virtual_cards.card_type` is nullable, and cards issued before the network was recorded
   * have no scheme at all. Those still need a face, and currency is the only thing left to
   * derive one from — so `GRAPHITE_STOPS` and `BURGUNDY_STOPS` remain as the fallback rather
   * than being deleted. A card with no recorded scheme is the one case where two cards can
   * still share a face, and that is honest: we genuinely do not know what they are.
   */
  const schemeKnown = isVisa || isMastercard || isVerve;
  const terminated = status === 'terminated';
  const frozen = status === 'frozen';

  return {
    /*
     * Kept under its original name so every call site below is unchanged. It means
     * "this is the tinted (red) face", which is now the USD card.
     */
    /*
     * Means "this is the WARM face", and it drives one thing: the watermark opacity, which
     * needs a touch more presence on a red ground than on a dark neutral one.
     *
     * Now derived from the scheme rather than the currency, so it follows the face it is
     * describing. Mastercard is the warm face; Visa and Verve are cool. A card with no
     * recorded scheme falls back to the currency rule, as its face does.
     */
    coralTheme: schemeKnown ? isMastercard || isVisa : isUsd,
    terminated,
    frozen,
    /*
     * Visa is checked BEFORE currency, and after the two state faces.
     *
     * Order matters and is deliberate: a terminated or frozen card keeps its state face
     * whatever scheme issued it, because "this card does not work" has to be the loudest
     * thing about it. Below that, the scheme wins over the currency — a Visa card is blue
     * whether it holds naira or dollars, which is what makes it recognisable at a glance in
     * a carousel.
     */
    stops: terminated
      ? TERMINATED_STOPS
      : frozen
        ? FROZEN_STOPS
        : isVisa
          ? VISA_STOPS
          : isMastercard
            ? MASTERCARD_STOPS
            : isVerve
              ? VERVE_STOPS
              : isUsd
                ? BURGUNDY_STOPS
                : GRAPHITE_STOPS,
    locations: terminated
      ? TERMINATED_LOCATIONS
      : frozen
        ? FROZEN_LOCATIONS
        : isVisa
          ? VISA_LOCATIONS
          : isMastercard
            ? MASTERCARD_LOCATIONS
            : isVerve
              ? VERVE_LOCATIONS
              : isUsd
                ? BURGUNDY_LOCATIONS
                : GRAPHITE_LOCATIONS,
    /*
     * The chip plate follows the face's TEMPERATURE, not the currency and not the scheme.
     *
     * Gold belongs on a warm face and silver on a cool one. The opposite pairing — gold on a
     * dark cool ground — is the one combination that reads as costume jewellery rather than a
     * contact plate: the two sit close in value and warm-against-cool is exactly what cheap
     * card artwork does.
     *
     * Both card schemes are warm now (coral and oxblood), so both take gold; Verve's obsidian
     * is the only cool face and takes silver. That also matches the reference the coral face
     * was taken from, which carries a gold chip.
     *
     * Written as a temperature test rather than `isMastercard ? 'gold' : 'silver'`, because the
     * rule is about the ramp and not about the brand — the previous version was keyed to the
     * scheme and silently became wrong the moment Visa stopped being blue.
     */
    chipVariant: (schemeKnown
      ? isVerve
        ? 'silver'
        : 'gold'
      : isUsd
        ? 'silver'
        : 'gold') as 'silver' | 'gold',
    /*
     * Label legibility, raised on both faces.
     *
     * Graphite's captions sat at 0.42 alpha, which is under the readable floor for
     * 11px uppercase on a near-black ground — "CARD HOLDER" and "EXPIRES" were guesses
     * rather than labels. Burgundy is darker than the old coral, so it carries the
     * same value comfortably. One number for both keeps the pair consistent.
     */
    labelColor: 'rgba(255,255,255,0.62)',
    borderColor: terminated
      ? 'rgba(255,255,255,0.06)'
      : // A brighter hairline reads as the bevelled edge of a metal card.
        'rgba(255,255,255,0.15)',
    // The contactless mark stays white on both, at the same weight — on burgundy a
    // coral-tinted mark disappeared into the face.
    contactlessColor: 'rgba(255,255,255,0.55)',
  };
}

/** "•••• •••• •••• ••••" — the placeholder when nothing has been revealed. */
const PAN_PLACEHOLDER = '••••  ••••  ••••  ••••';

/**
 * The virtual card, drawn to match web's `CardVisual`.
 *
 * ## Why it is a close port rather than an interpretation
 *
 * The same account's card looked like two different products depending on which
 * app you opened: web drew a realistic card — EMV chip, contactless mark, embossed
 * holder name, expiry and CVV fields, network logo — and mobile drew a coloured
 * rectangle with a balance on it. A payment card is a thing customers already know
 * the shape of, and the mobile version not looking like one made the product feel
 * like a different, lesser app.
 *
 * `expo-linear-gradient` takes flat colour stops only — no CSS radial layering or
 * `mix-blend-mode: screen` — so web's brushed-metal hairlines and diagonal sheen
 * are approximated with a diagonal gradient across the same stops. NOT verified on
 * a physical device; if it reads flat on real hardware, revisit with a noise
 * overlay.
 */
export function CardItem({ card, onPress, reveal, showMasked = true }: CardItemProps) {
  const theme = getCardTheme(card.currency, card.status, card.cardType);
  const currency = (card.currency ?? 'USD').toUpperCase();

  /*
   * PAN display, in the same precedence as web: revealed digits, else the masked
   * form, else all dots. There is deliberately no branch that invents digits — the
   * server refuses to fabricate a PAN and so does this.
   */
  const pan = reveal?.fullCardNumber
    ? reveal.fullCardNumber
    : showMasked && card.maskedNumber
      ? card.maskedNumber
      : PAN_PLACEHOLDER;

  const expiry = reveal
    ? `${reveal.expiryMonth}/${String(reveal.expiryYear).slice(-2)}`
    : 'MM/YY';
  // Dots when the issuer did not supply a CVV, never a fabricated one.
  const cvv = reveal?.cvv ?? '•••';

  // Null for any PAN that is not sixteen characters; those render ungridded.
  const panBlocks = panGroups(pan);

  const body = (
    <LinearGradient
      colors={theme.stops}
      locations={theme.locations}
      start={{ x: 0.1, y: 0 }}
      end={{ x: 0.95, y: 1 }}
      style={[styles.card, { borderColor: theme.borderColor }]}
    >
      {/*
        ── DEPTH, WITHOUT TOUCHING THE PALETTE ──────────────────────────────────
        Every overlay below is neutral — white or black at low alpha — so it darkens
        or lightens the existing colourway and never shifts its hue. The coral stays
        exactly the coral in `CORAL_STOPS` and the graphite exactly the graphite.
        That is deliberate: the brand colours are the brand, and "make it look
        premium" must not become "make it a different colour".

        Ordered back to front: sheen, then watermark, then content.
      */}

      {/*
        A diagonal sheen, running the opposite way to the base gradient.
        `expo-linear-gradient` has no blend modes, so a light band crossing the fill
        is what stands in for web's brushed-metal highlight. Peaks at 7% white and
        is transparent at both ends, so it reads as a glance of light rather than as
        a grey stripe.
      */}
      <LinearGradient
        colors={['rgba(255,255,255,0)', 'rgba(255,255,255,0.07)', 'rgba(255,255,255,0)']}
        locations={[0.15, 0.5, 0.85]}
        start={{ x: 0, y: 1 }}
        end={{ x: 1, y: 0 }}
        style={StyleSheet.absoluteFillObject}
        pointerEvents="none"
      />

      {/*
        A vignette weighting the lower edge. Physical cards are photographed with
        the light above, and without this the flat bottom corner is what makes a
        rendered rectangle look flat.
      */}
      <LinearGradient
        colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.16)']}
        locations={[0.55, 1]}
        start={{ x: 0.3, y: 0 }}
        end={{ x: 0.7, y: 1 }}
        style={StyleSheet.absoluteFillObject}
        pointerEvents="none"
      />

      {/* A one-pixel catch-light along the top edge — the lip of a real card. */}
      <View style={styles.topEdgeHighlight} pointerEvents="none" />

      {/*
        Brand watermark, bled off the trailing edge, behind the content.

        Two marks rather than one: a large one off the right edge as before, plus a
        much fainter oversized one bleeding off the bottom-left. The pair gives the
        surface something to catch the eye at two scales, which is what stops the
        large flat middle of the card from looking empty. Both are the existing
        `PulsePayMarkWhite` — no new artwork, and nothing but our own mark.
      */}
      <View style={styles.watermarkFaint} pointerEvents="none">
        <PulsePayMarkWhite size={230} opacity={theme.terminated ? 0.02 : 0.032} />
      </View>
      <View style={styles.watermark} pointerEvents="none">
        <PulsePayMarkWhite
          size={168}
          opacity={theme.terminated ? 0.05 : theme.coralTheme ? 0.11 : 0.075}
        />
      </View>

      {/* Row 1 — brand and the contactless mark. */}
      <View style={styles.top}>
        <View style={styles.brand}>
          <PulsePayMarkWhite size={22} />
          <View style={styles.brandText}>
            <Text style={styles.name}>PulsePay</Text>
            {/*
              "USD CARD" / "NGN CARD". Web said "USD · VIRTUAL"; both now say the
              same thing, and it names the currency rather than restating that a
              card in the virtual-cards section is virtual.
            */}
            <Text style={[styles.sublabel, { color: theme.labelColor }]}>{currency} CARD</Text>
          </View>
        </View>
        {!theme.terminated && (
          // The contactless arcs: a rotated wifi glyph, as on web.
          <View style={styles.contactless}>
            <Feather name="wifi" size={18} color={theme.contactlessColor} />
          </View>
        )}
      </View>

      {/* Row 2 — the contact plate. Silver on coral, gold on graphite. */}
      {!theme.terminated && <EmvChip variant={theme.chipVariant} />}

      {/*
        Row 3 — the number, on a four-group grid.

        Each block is its own element on a spaced row so the groups hold their
        positions when the card is revealed. As one letter-spaced string the blocks
        drifted sideways as dots became digits.
      */}
      {panBlocks ? (
        <View
          style={styles.panRow}
          accessible
          accessibilityLabel={reveal ? 'Card number revealed' : 'Card number hidden'}
        >
          {panBlocks.map((block, i) => (
            <Text key={i} style={styles.pan}>
              {block}
            </Text>
          ))}
        </View>
      ) : (
        <Text
          style={[styles.pan, styles.panUngridded]}
          accessibilityLabel={reveal ? 'Card number revealed' : 'Card number hidden'}
        >
          {pan}
        </Text>
      )}

      {/* Row 4 — embossed fields and the network mark. */}
      <View style={styles.bottom}>
        {/*
          The holder field takes the remaining width instead of a fixed cap.

          It previously had `maxWidth: 96`, which truncated a perfectly ordinary
          Nigerian name — "GODSON CHUKWUEMEKA" rendered as "GODSON CHUK…" — while
          leaving empty space to its right. Found by rendering it, not by reading it.
          `flex: 1` here is also what pushes the network mark to the trailing edge, so
          the old `marginLeft: 'auto'` on that is no longer needed.
        */}
        <View style={styles.holderField}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>CARD HOLDER</Text>
          {/*
            The name SHRINKS rather than truncating.

            Giving the field `flex: 1` recovered the empty space to its right and
            fixed the common case, but it could only ever move the cliff: past some
            length the name still hit the edge and still lost its tail. A truncated
            name on a card face is a specific kind of wrong — it is the one field a
            merchant's 3-D Secure check asks the customer to confirm, and
            "GODSON CHUKWUEME…" is not something you can confirm.

            `adjustsFontSizeToFit` makes the type give way instead of the text.
            `minimumFontScale` bounds it at 0.7 — 8pt of the 11.5pt base — because
            below that the embossed weight stops resolving and it reads as a smudge
            rather than as a name; a name long enough to need less than that keeps
            `ellipsizeMode` as the last resort. Both props require `numberOfLines`,
            so that stays.
          */}
          <Text
            style={styles.fieldValue}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.7}
            ellipsizeMode="tail"
          >
            {card.nameOnCard?.trim() || '—'}
          </Text>
        </View>
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>EXPIRES</Text>
          <Text style={styles.fieldValueMono}>{expiry}</Text>
        </View>
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>CVV</Text>
          <Text style={styles.fieldValueMono}>{cvv}</Text>
        </View>
        <View style={styles.network}>
          <NetworkMark cardType={card.cardType} />
        </View>
      </View>

      {/*
        Frozen and pending states are stated ON the card.
        A frozen card that looks identical to a working one is why customers call
        support to ask why a payment declined.
      */}
      {(theme.frozen || card.status === 'pending') && (
        /*
          The status sits in its OWN pill, on a heavier scrim.

          The first version put the icon and the words directly on a 42%-black
          overlay, and at the vertical centre of the card that is exactly where the
          card number is — so "CARD FROZEN" rendered straight through
          "•••• •••• •••• 5647" and neither could be read. A frozen card that cannot
          be identified as frozen is the specific confusion this overlay exists to
          prevent, so it was worse than having nothing.

          The scrim is now heavy enough to push the card content back, and the label
          carries its own background so it stays legible over whatever is beneath it.
        */
        <View style={styles.stateOverlay} pointerEvents="none">
          <View style={styles.statePill}>
            <Feather
              name={theme.frozen ? 'pause-circle' : 'clock'}
              size={16}
              color="#FFFFFF"
            />
            <Text style={styles.stateText}>{theme.frozen ? 'CARD FROZEN' : 'ACTIVATING…'}</Text>
          </View>
        </View>
      )}
    </LinearGradient>
  );

  if (!onPress) return body;
  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.9} accessibilityRole="button">
      {body}
    </TouchableOpacity>
  );
}

/*
 * `includeFontPadding: false` appears on every text style below.
 *
 * It is Android-only and it is the single largest contributor to this card looking
 * crisp rather than approximately right. Android reserves extra vertical space
 * inside a Text box for the tallest possible ascender and lowest descender of the
 * font, whether or not the string uses them — so an all-caps label like "CARD
 * HOLDER" sits with invisible padding above and below it, and every gap specified
 * here was actually rendering larger and off-centre. iOS has no such padding, which
 * is why the two platforms did not agree on the card's vertical rhythm.
 */
const styles = StyleSheet.create({
  card: {
    // 20 to match the slightly larger padding; a tighter radius on a roomier card
    // reads as a cheap rounded box.
    borderRadius: 20,
    // 1.586:1 is the ISO/IEC 7810 ID-1 ratio every physical bank card uses.
    aspectRatio: 1.586,
    padding: 20,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'space-between',
  },
  watermark: { position: 'absolute', right: -34, top: 4 },
  // Bled off the bottom-left, opposite the main mark, so the two do not stack.
  watermarkFaint: { position: 'absolute', left: -76, bottom: -70 },
  topEdgeHighlight: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  top: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  brandText: { gap: 2 },
  name: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11.5,
    letterSpacing: 1.4,
    color: '#FFFFFF',
    includeFontPadding: false,
  },
  sublabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 8.5,
    letterSpacing: 1.5,
    includeFontPadding: false,
  },
  contactless: { transform: [{ rotate: '90deg' }] },

  chipOuter: { marginTop: 2 },
  chip: {
    width: 44,
    height: 34,
    borderRadius: 6,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  chipLines: { justifyContent: 'space-around', paddingVertical: 5, paddingHorizontal: 7, flex: 1 },
  chipLine: { height: StyleSheet.hairlineWidth, backgroundColor: 'rgba(0,0,0,0.28)' },
  chipDivider: {
    position: 'absolute',
    left: '50%',
    top: '15%',
    bottom: '15%',
    width: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(0,0,0,0.28)',
  },
  chipPad: {
    position: 'absolute',
    left: '26%',
    right: '26%',
    top: '30%',
    bottom: '30%',
    backgroundColor: 'rgba(0,0,0,0.12)',
    borderRadius: 2,
  },

  /*
   * Four blocks with a FIXED gap, left-aligned.
   *
   * Not `space-between`. That was tried and rendered: with ~168px of digits in 300px
   * of content width it left a 44px void between each group, so the number read as
   * four unrelated four-digit numbers rather than as one PAN. A single character's
   * width between groups is what a physical card uses, and 14 is that at 17px.
   */
  panRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  pan: {
    fontFamily: 'Outfit_600SemiBold',
    // Larger than before. 15 was timid for the most important thing on the card;
    // the grouped layout makes room for 17 without crowding.
    fontSize: 17,
    /*
     * Tracking dropped from 2.4 to 1.1. The old value was doing two jobs — separating
     * digits AND spacing the groups — and it did the second badly. The row handles
     * grouping now, so this only has to keep adjacent digits from touching, and a
     * tighter figure reads as engraved rather than as stretched.
     */
    letterSpacing: 1.1,
    color: '#FFFFFF',
    includeFontPadding: false,
    // Keeps the digits legible over the lightest part of the coral gradient.
    textShadowColor: 'rgba(0,0,0,0.55)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },
  // A PAN we could not group keeps its own spacing rather than being stretched.
  panUngridded: { letterSpacing: 2 },

  /*
   * gap 12, not 14.
   *
   * The bottom row is the tightest space on the card: holder name, expiry, CVV and a
   * network mark. Widening the gap to 14 AND replacing a ~30px text network label
   * with a 46px Visa wordmark re-broke the exact bug a previous fix had cleared —
   * "GODSON CHUKWUEMEKA" came back as "GODSON CHUKWUEME…". Caught by rendering it.
   */
  bottom: { flexDirection: 'row', alignItems: 'flex-end', gap: 12 },
  // Takes the slack, so a long name uses the space that was previously left empty.
  holderField: { gap: 3, flex: 1, minWidth: 0 },
  field: { gap: 3, flexShrink: 0 },
  fieldLabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    // 8, up from 7.5. Below about 8 these labels stop resolving cleanly at 1x
    // density and read as grey smudges rather than as words.
    fontSize: 8,
    letterSpacing: 1.2,
    includeFontPadding: false,
  },
  fieldValue: {
    // 11.5 rather than 12: half a point back, to buy the holder name the width the
    // network wordmark took. A full Nigerian name fitting matters more here than
    // half a point of size.
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    color: '#FFFFFF',
    includeFontPadding: false,
  },
  fieldValueMono: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 11.5,
    color: '#FFFFFF',
    letterSpacing: 0.4,
    includeFontPadding: false,
  },
  network: { alignItems: 'flex-end', justifyContent: 'flex-end', flexShrink: 0 },

  stateOverlay: {
    ...StyleSheet.absoluteFillObject,
    // Heavy enough that the card content reads as "behind glass" rather than
    // competing with the label. 0.42 was not.
    backgroundColor: 'rgba(0,0,0,0.62)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  statePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  stateText: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11,
    letterSpacing: 1.4,
    color: '#FFFFFF',
  },
});
