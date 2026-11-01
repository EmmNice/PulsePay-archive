import { describe, it, expect } from "vitest";

const { isAwsCertUrl } = await import("../email/snsSignature.js");

describe("SNS signing certificate URL", () => {
  it("accepts SNS's own certificate hosts", () => {
    expect(isAwsCertUrl("https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem")).toBe(true);
    expect(isAwsCertUrl("https://sns.eu-west-2.amazonaws.com/SimpleNotificationService-abc.pem")).toBe(true);
    expect(isAwsCertUrl("https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-abc.pem")).toBe(true);
  });

  it("refuses other amazonaws.com hosts, which include buckets anyone can create", () => {
    expect(isAwsCertUrl("https://attacker-bucket.s3.amazonaws.com/cert.pem")).toBe(false);
    expect(isAwsCertUrl("https://s3.amazonaws.com/attacker-bucket/cert.pem")).toBe(false);
    expect(isAwsCertUrl("https://amazonaws.com/cert.pem")).toBe(false);
    expect(isAwsCertUrl("https://x.execute-api.us-east-1.amazonaws.com/cert.pem")).toBe(false);
  });

  it("refuses look-alikes and plain http", () => {
    expect(isAwsCertUrl("https://sns.us-east-1.amazonaws.com.evil.example/cert.pem")).toBe(false);
    expect(isAwsCertUrl("http://sns.us-east-1.amazonaws.com/cert.pem")).toBe(false);
    expect(isAwsCertUrl("not a url")).toBe(false);
  });
});
