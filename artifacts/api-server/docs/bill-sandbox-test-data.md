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

## Primary provider (9PSB) — no electricity or cable test data at all

Every disco and every meter number probed against `/billspayment/validate` on the sandbox host
answers `400 "Invalid Account number"`. Same for cable smartcards. This is why the
validation-is-not-a-vend fall-through exists: a validation failure is reported `unconfigured` so the
chain reaches the provider that can actually serve the request. It is asked as an open question in
`docs/9psb-open-questions.md`; until they supply test meters, electricity and cable UAT run entirely
on the fallback provider.

## Fallback provider wallet

The fallback is **prepaid**: response code `018` (LOW WALLET BALANCE) takes the whole provider down
without warning, and it would present as every bill failing at once. Sandbox balance at the time of
writing was **₦1,994,979.25**, so it is not the constraint today. Check it before blaming the code.

## What is switched on

`bank_controls` has `airtime_enabled`, `data_enabled`, `electricity_enabled`, `cable_enabled` all
`true`, `vas_convenience_fee_enabled` `true`, and a ₦200 convenience fee configured for each cable
provider and each disco. So a UAT purchase is charged the retail price plus ₦200, as a single debit.
