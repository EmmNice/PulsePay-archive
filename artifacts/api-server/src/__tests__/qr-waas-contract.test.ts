import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const FIXED_CODE_URL =
  "0002010102111531**999166**999166****M000003380026370018NG.COM.NIBSSPLC.QR0111S0000104133" +
  "5204000053035665802NG5916Indaboski Agency6007Nigeria63041F92";

const MERCHANT_SUCCESS = {
  status: "SUCCESS",
  responseCode: "00",
  message: "Merchant Creation Successful",
  data: {
    name: "Indaboski Agency",
    merchantNo: "M0000033800",
    tin: "1234567891",
    accountNo: "1100030727",
    accountName: "John Doe",
    merchantBearsFee: false,
  },
};

const FIXED_SUCCESS = {
  status: "SUCCESS",
  responseCode: "00",
  message: "Fixed QRCode generated",
  data: {
    codeUrl: FIXED_CODE_URL,
    reference: "2024090516140001",
    merchantNo: "M0000033800",
    subMerchantNo: "S0000104133",
    name: "Indaboski Aba-2",
    email: "chukwuka.nwajiobi@gmail.com",
    phoneNo: "08134943416",
    type: "FIXED",
    createdAt: "2024-09-05 16:21:18",
  },
};

const DYNAMIC_SUCCESS = {
  status: "SUCCESS",
  responseCode: "00",
  message: "Dynamic QRCode generated",
  data: {
    codeUrl: "00020101021215319991662409051629365283433695695204000053035665404100" + "5802NG5916Indaboski Agency6007Nigeria6304DD29",
    reference: "2024090516140001",
    orderNo: "202409051629362390610420358587",
    orderSn: "999166240905162936528343369569",
    merchantNo: "M0000033800",
    subMerchantNo: "S0000104133",
    name: "Leo Panthera",
    email: "leopanthera64@gmail.com",
    phoneNo: "08134746418",
    type: "DYNAMIC",
    fixedAmount: 1000,
    createdAt: "2024-09-05 16:29:36",
  },
};

const BULK_MERCHANTS_ALL_FAILED = {
  status: "SUCCESS",
  responseCode: "00",
  message: "0 of 2 merchants created",
  data: {
    successful: [],
    failed: [
      { name: null, tin: null, reason: "name invalid" },
      { name: null, tin: null, reason: "name invalid" },
    ],
  },
};

const PROPERTIES_FIXED = {
  status: "SUCCESS",
  responseCode: "00",
  message: "QR Code properties retrieved",
  data: {
    type: "FIXED",
    amount: null,
    orderSn: null,
    merchantName: "Indaboski Agency",
    merchantNo: "M0000033800",
    subMerchantNo: "S0000104133",
    countryCode: "NG",
    countryName: "Nigeria",
    institutionNumber: "999166",
    forwardingNumber: "999166",
    crcCode: "1F92",
  },
};

const calls: { url: string; method: string; body: any }[] = [];
let reply: any = MERCHANT_SUCCESS;

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (/authenticate|token/i.test(url)) {
      return new Response(
        JSON.stringify({ accessToken: "stub", access_token: "stub", expiresIn: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    let body: any;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = String(init?.body ?? "");
    }
    calls.push({ url, method: String(init?.method ?? "GET"), body });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => vi.unstubAllGlobals());

const lastCall = (fragment: string) => [...calls].reverse().find((c) => c.url.includes(fragment));

describe("merchant registration", () => {
  it("posts the documented body and returns the merchantNo", async () => {
    reply = MERCHANT_SUCCESS;
    const waas = await import("../psb-waas");
    const out = await waas.createQrMerchant({
      name: "Indaboski Agency",
      email: "user.name@tmail.com",
      address: "Plot 56, Onitsha",
      tin: "1234567891",
      accountNo: "1100030727",
      merchantBearsFee: false,
    });

    const call = lastCall("/qr/merchant")!;
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({
      name: "Indaboski Agency",
      email: "user.name@tmail.com",
      address: "Plot 56, Onitsha",
      tin: "1234567891",
      accountNo: "1100030727",
      merchantBearsFee: false,
    });
    expect(out.merchantNo).toBe("M0000033800");
    expect(out.accountName).toBe("John Doe");
  });

  it("reads merchantBearsFee back from the response, not from the request", async () => {
    reply = { ...MERCHANT_SUCCESS, data: { ...MERCHANT_SUCCESS.data, merchantBearsFee: false } };
    const waas = await import("../psb-waas");
    const out = await waas.createQrMerchant({
      name: "X", email: "", address: "", tin: "1", accountNo: "1100030727", merchantBearsFee: true,
    });
    expect(out.merchantBearsFee).toBe(false);
  });

  it("refuses a success envelope with no merchantNo", async () => {
    reply = { status: "SUCCESS", responseCode: "00", message: "ok", data: { name: "X" } };
    const waas = await import("../psb-waas");
    await expect(
      waas.createQrMerchant({
        name: "X", email: "", address: "", tin: "1", accountNo: "1100030727", merchantBearsFee: true,
      }),
    ).rejects.toThrow(/no merchantNo/i);
  });

  it("refuses a settlement account that is not 10 digits, before calling the provider", async () => {
    const waas = await import("../psb-waas");
    for (const bad of ["123456789", "12345678901", "11000307a7", ""]) {
      await expect(
        waas.createQrMerchant({
          name: "X", email: "", address: "", tin: "1", accountNo: bad, merchantBearsFee: true,
        }),
      ).rejects.toThrow(/10-digit/);
    }
    expect(lastCall("/qr/merchant")).toBeUndefined();
  });
});

describe("code creation", () => {
  it("creates a fixed code and keeps the payload and subMerchantNo", async () => {
    reply = FIXED_SUCCESS;
    const waas = await import("../psb-waas");
    const out = await waas.createFixedQrCode({
      reference: "PP-QR-FIX-1",
      merchantNo: "M0000033800",
      subMerchantName: "Indaboski Aba-2",
      isFixedAmount: false,
    });

    expect(lastCall("/qr/fixed")!.body).toMatchObject({
      reference: "PP-QR-FIX-1",
      merchantNo: "M0000033800",
      subMerchantName: "Indaboski Aba-2",
      isFixedAmount: false,
      fixedAmount: 0,
    });
    expect(out.codeUrl).toBe(FIXED_CODE_URL);
    expect(out.subMerchantNo).toBe("S0000104133");
    expect(out.fixedAmount).toBeNull();
  });

  it("surfaces the echoed reference separately from ours", async () => {
    reply = DYNAMIC_SUCCESS;
    const waas = await import("../psb-waas");
    const out = await waas.createDynamicQrCode({
      reference: "PP-QR-DYN-OURS",
      amount: 1000,
      subMerchantNo: "S0000104133",
    });
    expect(out.providerReference).toBe("2024090516140001");
    expect(lastCall("/qr/dynamic")!.body.reference).toBe("PP-QR-DYN-OURS");
    expect(out.orderSn).toBe("999166240905162936528343369569");
    expect(out.fixedAmount).toBe(1000);
  });

  it("refuses a code with no payload", async () => {
    reply = { status: "SUCCESS", responseCode: "00", message: "Fixed QRCode generated", data: { subMerchantNo: "S1" } };
    const waas = await import("../psb-waas");
    await expect(
      waas.createFixedQrCode({ reference: "r", merchantNo: "m", subMerchantName: "n" }),
    ).rejects.toThrow(/no codeUrl/i);
  });

  it("refuses a dynamic code with no amount or no parent", async () => {
    const waas = await import("../psb-waas");
    await expect(
      waas.createDynamicQrCode({ reference: "r", amount: 0, subMerchantNo: "S1" }),
    ).rejects.toThrow(/positive amount/);
    await expect(
      waas.createDynamicQrCode({ reference: "r", amount: 100, subMerchantNo: "" }),
    ).rejects.toThrow(/subMerchantNo/);
  });
});

describe("decoding a code", () => {
  it("URL-ENCODES the codeUrl — it contains a space", async () => {
    reply = PROPERTIES_FIXED;
    const waas = await import("../psb-waas");
    await waas.getQrCodeProperties(FIXED_CODE_URL);

    const call = lastCall("/qr/properties")!;
    expect(call.url).toContain("Indaboski%20Agency");
    expect(call.url.split("?")[1]).not.toContain(" ");
    const sent = decodeURIComponent(new URL(call.url).searchParams.get("codeUrl") ?? "");
    expect(sent).toBe(FIXED_CODE_URL);
  });

  it("keeps a fixed code's absent amount as null", async () => {
    reply = PROPERTIES_FIXED;
    const waas = await import("../psb-waas");
    const out = await waas.getQrCodeProperties(FIXED_CODE_URL);
    expect(out.amount).toBeNull();
    expect(out.subMerchantNo).toBe("S0000104133");
    expect(out.merchantName).toBe("Indaboski Agency");
  });

  it("refuses an empty codeUrl without calling the provider", async () => {
    const waas = await import("../psb-waas");
    await expect(waas.getQrCodeProperties("   ")).rejects.toThrow(/codeUrl/);
    expect(lastCall("/qr/properties")).toBeUndefined();
  });
});

describe("bulk: a 00 response that created nothing", () => {
  it("reports the failures instead of claiming success", async () => {
    reply = BULK_MERCHANTS_ALL_FAILED;
    const waas = await import("../psb-waas");
    const out = await waas.createQrMerchantsBulk([
      { name: "Abidosheka Corp", email: "a@e.com", address: "Plot 77", tin: "1234567890", accountNo: "1100030844", merchantBearsFee: false },
      { name: "Lepre Lamande", email: "l@e.com", address: "Plot 57", tin: "1234567890", accountNo: "1100030844", merchantBearsFee: false },
    ]);

    expect(out.successful).toHaveLength(0);
    expect(out.failed).toHaveLength(2);
    expect(out.failed[0].reason).toBe("name invalid");
    expect(out.message).toBe("0 of 2 merchants created");
  });

  it("sends a bare JSON array, as documented", async () => {
    reply = BULK_MERCHANTS_ALL_FAILED;
    const waas = await import("../psb-waas");
    await waas.createQrMerchantsBulk([
      { name: "A", email: "", address: "", tin: "1", accountNo: "1100030844", merchantBearsFee: false },
    ]);
    expect(Array.isArray(lastCall("/qr/bulk-merchants")!.body)).toBe(true);
  });

  it("drops a 'successful' merchant that has no merchantNo", async () => {
    reply = {
      status: "SUCCESS",
      responseCode: "00",
      message: "1 of 1 merchants created",
      data: { successful: [{ name: "Ghost", tin: "1" }], failed: [] },
    };
    const waas = await import("../psb-waas");
    const out = await waas.createQrMerchantsBulk([
      { name: "Ghost", email: "", address: "", tin: "1", accountNo: "1100030844", merchantBearsFee: false },
    ]);
    expect(out.successful).toHaveLength(0);
  });

  it("counts bulk-fixed codes that arrived without a payload as rejected", async () => {
    reply = {
      status: "SUCCESS",
      responseCode: "00",
      message: "Fixed QR Codes generated",
      data: [
        { codeUrl: FIXED_CODE_URL, subMerchantNo: "S0000104134", type: "FIXED", fixedAmount: 1000 },
        { codeUrl: "", subMerchantNo: "S0000104135", type: "FIXED", fixedAmount: 1000 },
      ],
    };
    const waas = await import("../psb-waas");
    const out = await waas.createFixedQrCodesBulk({
      merchantNo: "M0000033800",
      reference: "batch-1",
      batchList: [{ name: "Ganduga" }, { name: "Gandusa" }],
    });
    expect(out.codes).toHaveLength(1);
    expect(out.rejected).toBe(1);
  });
});
