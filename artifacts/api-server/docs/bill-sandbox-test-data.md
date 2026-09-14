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

## Primary provider (9PSB) electricity — WORKS. Test meter `12345678910`

Every disco validates. Verified 2026-09-14 against all eleven billers 9PSB publishes:

```
POST /vas/api/v1/billspayment/validate
{"billerId":"BP-IKEJA","customerId":"12345678910","itemId":"VT01","amount":"1000"}
  → 200 {"status":"success","message":"Validation successful",
         "data":{"customerName":"Ciroma Chukwuma Adekunle","amount":"1000",
                 "otherField":"Address: 012 Fake Cresent, Fake City, Fake State"}}
```

`BP-ABUJA`, `BP-EKO`, `BP-IKEJA`, `BP-IBADAN`, `BP-ENUGU`, `BP-PH`, `BP-JOS`, `BP-KADUNA`, `BP-KANO`,
`BP-BENIN`, `BP-YOLA` — all eleven, `VT01` prepaid, all validate with this meter.

It is a **simulator**, not the live disco: the same meter returns a different random name on each call
("Mohammed Abiola", "Lolade Joshua", "Ciroma Adekunle"), and the address is literally
`012 Fake Cresent, Fake City, Fake State`. So no real meter number is needed for UAT.

### Two electricity biller families, and do not mix them

9PSB publish the same discos twice, under two schemes with different item vocabularies:

| family | example | itemIds | notes |
|---|---|---|---|
| `BP-*` | `BP-IKEJA` (IKEDC) | `VT01` PREPAID, `VT02` POSTPAID | what our catalogue maps, and what we send |
| `CW-*` | `CW-01` (IKEDC) | `E01E` "Ikeja Prepaid", `E05E` Eko, `E07E` Abuja … | per-disco item codes |

Both validate. Crossing them does not: `{"billerId":"BP-IKEJA","itemId":"E01E"}` →
`400 "Invalid ItemId for Biller"`. Today's sandbox `GET /billspayment/billers/1` returns the `BP-*`
family only, while the collection's saved response lists both — so treat the live
`fields/{billerId}` response as authoritative for which itemIds a biller accepts, never the collection.

### Consequence: electricity has a second provider again

Electricity had been running on the fallback provider alone. That is exactly the single-provider
fragility behind the 14 September outage, where two declines on a bad meter shunned the only provider
that could vend and the next customer was refunded with `no eligible provider`.

### This section was wrong twice before this. Both times for the same reason

1. It first concluded **"9PSB has no electricity test data at all"** from the fact that every meter
   returned `Invalid Account number`. The observation was true; the conclusion was not.
2. When 9PSB said *"you don't need test credentials for electricity"*, it was corrected to
   **"untested, and we need a real meter number"**. Also wrong.

Both errors have one cause: **we only ever tried meter numbers borrowed from the FALLBACK provider's
sandbox.** `1111111111111` exists in VTpass's mock and nowhere else. Nobody held 9PSB's VAS
documentation, so nobody had their test meter, and a provider correctly rejecting a meter that does
not exist was read first as missing test data and then as needing production data.

The documentation existed. `docs/9psb-vas.postman.json` — 9PSB's "VAS API COLLECTION EXTERNAL",
committed verbatim — carries a saved `SUCCESS - ELECTRICITY VALIDATION` example with the meter in it.

**The lesson worth keeping: a provider rejecting our test fixture is not evidence about the provider.**
Two separate wrong conclusions were published from one unexamined fixture.

## Superseded: the original "no test data" reasoning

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


---

## A note on `docs/9psb-vas.postman.json`

It is 9PSB's export, committed for the endpoint shapes and the saved example payloads — including the
electricity test meter that resolved this whole question.

**It has been redacted.** Their export contained two bearer tokens and their own sandbox API key and
secret in the saved AUTHENTICATE examples. Those are replaced with `{{apiKey}}` / `{{secretKey}}` and
`<REDACTED-BEARER-TOKEN>`, matching how the live request in the same collection is already
parameterised. Nothing documentary was lost.

It was committed unredacted first, and `no-committed-credentials.test.ts` caught it on the next full
run. Redaction does not undo that: **git history keeps the original, and history is what gets cloned.**
The credentials are 9PSB's sandbox pair (`PK_TEST_…`) rather than ours, so the action is on them —
9PSB should rotate that key, and it is on the open-questions list to tell them.

The lesson for us is smaller and entirely ours: a third-party export is untrusted input, and the
credential scan is part of the definition of done for committing one, not something to discover
afterwards.
