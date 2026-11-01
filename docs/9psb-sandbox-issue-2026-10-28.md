# 9PSB VAS sandbox: issue report, 2026-10-28

Send to the 9PSB integration team. Everything below was reproduced against
`http://102.216.128.75:9090` with PulsePay's sandbox VAS credentials.

---

Subject: VAS sandbox: data plans empty, network lookup NOT FOUND, top-ups stuck pending / V001

Hello 9PSB Integration Team,

Our VAS integration (PulsePay, ENICE Technology Limited) worked end to end on your sandbox until
about 12 October 2026. Since then three VAS endpoints behave differently, with no change on our side:

1. **Data plans are empty.** `GET /vas/api/v1/topup/dataPlans?phone=08031234567` returns
   `{"status":"success","responseCode":"200","message":"Data plans retrieved"}` with no `data`
   field, for every network and number we tried, including 08011111111.

2. **Network lookup fails for every number.** `GET /vas/api/v1/topup/network?phone=…` returns
   `"network":"NOT FOUND"` for MTN, Airtel, Glo and 9mobile numbers.

3. **Airtime top-ups do not complete.**
   - `POST /vas/api/v1/topup/airtime` returns `202 "Transaction in Progress."`, and
     `GET /vas/api/v1/topup/status` keeps returning `pending` for the same reference
     (for example `9PAZR1793178688247`, `9PAQMVRWFXO0000000000001`).
   - For one Glo number, two top-ups were refused with `responseCode 300` and message `V001`, and
     the status endpoint then reports the reference as not found
     (`9PAN7Q4K2X90000000000038`, `9PARE3QHW7W0000000000040`). An earlier top-up to the same number
     succeeded (`9PAN7Q4K2X90000000000037`).
   - We understand `V001` is an upstream (VTpass) code, so the upstream behind the sandbox appears
     to be refusing or not completing these requests.

The VAS debit wallet is funded and active, and authentication succeeds.

Could you check the sandbox VAS upstream and confirm whether these endpoints are expected to work
now, and which test numbers we should use? Please also confirm the production VAS base URL (HTTPS)
and the outbound IP addresses to allowlist for our new hosting:
100.59.165.186 and 32.199.15.154 (production), 3.83.227.50 (test).

Thank you,
ENICE Technology Limited (PulsePay)
