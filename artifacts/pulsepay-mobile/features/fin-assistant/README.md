# Fin payment assistant

The payment assistant UI is adapter-driven so it can be reused outside PulsePay. Copy
`FinPaymentAssistant.tsx`, `commandParser.ts`, and `types.ts` into the target mobile app, then provide:

- A `FinPaymentAdapter` that loads recipient and biller details, quotes the total, creates
  idempotency keys, and submits each supported payment through that app's existing secured APIs.
- A `FinAssistantPalette` from the target app's theme.
- A `renderPinStep` implementation backed by the target app's secure transaction-PIN screen.
- An `onPaymentComplete` callback to refresh wallet and transaction data.

The PulsePay-specific API bindings and app integration are separate:
`pulsePayAdapter.ts` calls PulsePay's existing payment endpoints, while
`PulsePayFinPaymentAssistant.tsx` supplies the theme, existing `PinStepUp`, and cache refresh.
Mount that wrapper in the authenticated root layout, inside the app-lock gate. Do not copy the
PulsePay adapter into another app without replacing its API bindings and endpoint contracts.

The reusable UI accepts common plain-language requests through `commandParser.ts` and fills the
existing payment form. Parsing runs locally; account and payment details are not sent to an AI
service for interpretation. Unclear requests are not guessed, and missing details still have to
be entered and verified in the form.

Each approval covers exactly one reviewed payment and one submission. The PIN is not saved or
reused: it is passed with that payment request, and the server validates it while processing the
payment. Closing or completing the flow clears the draft; another payment requires a new review
and PIN entry. The server remains responsible for enforcing payment limits and other transaction
controls.
