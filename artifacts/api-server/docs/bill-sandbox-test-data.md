# Bill sandbox test data — verified, not documented-and-hoped

Every value here was probed against the live sandbox on **2026-09-13** and the response recorded.
Re-probe before trusting it: provider sandboxes change test data without telling anyone, which is
exactly how the wrong meter number below survived in our code.

## The correction that prompted this file

`psb-bills.ts` and `__tests__/psbBillsItemId.test.ts` both carried the meter number
**`1111111111113`**, described in a comment as validating on the fallback provider and returning
`TESTMETER1`. It does not. It is rejected:

```
{"code":"000","content":{"error":"This meter is not correct or is not a valid Ikeja Electric
prepaid meter. Please check and try again","WrongBillersCode":true}}
```

The number that works ends in **1**, not 3. One digit, and it invalidated the whole electricity test
path: the primary provider's sandbox has no meter data at all, so if the fallback is also given a bad
meter then nothing can validate and electricity looks broken end to end when the code is correct.

## Electricity — verified working

Meter **`1111111111111`** (thirteen ones), `type: prepaid`:

| serviceID | Response |
|---|---|
| `ikeja-electric` | valid, `TESTMETER1` |
| `eko-electric` | valid, `Eko Electric Customer` |
| `abuja-electric` | valid, `TEST METER .` |
| `kano-electric` | valid, `TEST METER` |

Rejected on `ikeja-electric` prepaid: `1111111111113`, `0123456789`, `1234567890`, `04124621588`,
`12345678901`.

## Cable — verified working

| serviceID | billersCode | Response |
|---|---|---|
| `dstv` | `1212121212` | valid, `TEST METER` |
| `dstv` | `2222222222` | **rejected** |

`2222222222` matters because it is the smartcard a real customer used in the failed production
attempt (transaction 186). No sandbox provider accepts it, so that purchase could never have
succeeded on sandbox whatever our code did.

## Primary provider (9PSB) — CORRECTED 2026-09-14: not a missing-test-data problem

This section previously concluded "no electricity or cable test data at all", on the evidence that
every disco and every meter probed against `/billspayment/validate` answers
`400 "Invalid Account number"`. That observation is right. **The conclusion drawn from it was wrong.**

9PSB told us on 2026-09-14: *"You don't need test credentials for electricity."* Re-probing with
controls shows our request is correct and only the meter number is being rejected — see
`docs/9psb-reply-2026-09-14.md` for the verbatim exchange. Briefly:

| request | response |
|---|---|
| valid biller, our meter | `Invalid Account number` |
| same, `itemId` omitted | `itemId is required` |
| same, `amount` omitted | `amount is required` |
| `billerId: BP-NOWHERE` | `Biller Not Found` |

Their validator is reading every field we send and accepting all of them. `billerId` resolves,
`itemId` (`VT01` prepaid / `VT02` postpaid) is accepted, `amount` is accepted.

**Every meter we ever tested against 9PSB was borrowed from the FALLBACK provider's sandbox** —
`1111111111111` and friends are synthetic values that exist only in that provider's mock. 9PSB's
sandbox appears to reach the real disco, so a meter that does not exist is correctly rejected. We
have never once given 9PSB a real meter number.

So: electricity on the primary provider is **untested, not unavailable**, and the fix is one real
meter number rather than anything in our code. Until that test happens, electricity still runs on the
fallback provider — which is exactly the single-provider fragility that produced the 14 September
outage, so this is worth closing.

Open with them: whether sandbox `validate` reaches the live disco, and whether `customerPhone`
(marked `validation: "Y"` in their `fields` response) is required on `validate` as well as on `pay`.

## Fallback provider wallet

The fallback is **prepaid**: response code `018` (LOW WALLET BALANCE) takes the whole provider down
without warning, and it would present as every bill failing at once. Sandbox balance at the time of
writing was **₦1,994,979.25**, so it is not the constraint today. Check it before blaming the code.

## What is switched on

`bank_controls` has `airtime_enabled`, `data_enabled`, `electricity_enabled`, `cable_enabled` all
`true`, `vas_convenience_fee_enabled` `true`, and a ₦200 convenience fee configured for each cable
provider and each disco. So a UAT purchase is charged the retail price plus ₦200, as a single debit.
