import { Duration } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as logs from "aws-cdk-lib/aws-logs";

export type EnvName = "dev" | "prod";

export interface EnvConfig {
  name: EnvName;
  vpcCidr: string;
  natGateways: number;
  db: {
    instanceIdentifier: string;
    instanceType: ec2.InstanceType;
    multiAz: boolean;
    allocatedStorageGb: number;
    maxAllocatedStorageGb: number;
    backupRetention: Duration;
    deletionProtection: boolean;
    /** Connections at which to alarm; ~80% of the instance class's max_connections. */
    connectionAlarm: number;
  };
  api: {
    cpu: number;
    memoryMiB: number;
    desiredCount: number;
  };
  logRetention: logs.RetentionDays;
  /** Who receives alarm emails. Each address must confirm the SNS subscription once. */
  alertEmails: string[];
  /** Custom hostnames, once DNS validation is possible. Empty = CloudFront default domain only. */
  apiDomains: string[];
  adminDomains: string[];
  /** Additional browser origins allowed by CORS (e.g. a legacy admin host during cutover). */
  extraCorsOrigins: string[];
  /** Import this bucket for KYC documents instead of creating one. */
  existingDocumentsBucket?: string;
  /**
   * Pre-launch only: let the bytID SANDBOX key run in this environment even though it is prod.
   * Sandbox face checks match almost any BVN/NIN, so they prove nothing. Remove at go-live.
   */
  bytidSandboxInProd?: boolean;
}

export const ACCOUNT = "359469026543";
export const REGION = "us-east-1";

export const ENVIRONMENTS: Record<EnvName, EnvConfig> = {
  dev: {
    name: "dev",
    vpcCidr: "10.60.0.0/16",
    natGateways: 1,
    db: {
      instanceIdentifier: "pulsepay-dev-postgres",
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      multiAz: false,
      allocatedStorageGb: 20,
      maxAllocatedStorageGb: 50,
      backupRetention: Duration.days(7),
      deletionProtection: false,
      connectionAlarm: 60,
    },
    api: { cpu: 512, memoryMiB: 1024, desiredCount: 1 },
    logRetention: logs.RetentionDays.TWO_WEEKS,
    alertEmails: ["alerts@pulsepay.com.ng"],
    apiDomains: [],
    adminDomains: [],
    extraCorsOrigins: [],
  },
  prod: {
    name: "prod",
    vpcCidr: "10.61.0.0/16",
    natGateways: 2,
    db: {
      instanceIdentifier: "pulsepay-prod-db",
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM),
      multiAz: true,
      allocatedStorageGb: 50,
      maxAllocatedStorageGb: 200,
      backupRetention: Duration.days(14),
      deletionProtection: true,
      connectionAlarm: 300,
    },
    // One task until the remaining bare setInterval jobs move onto scheduleJob (see the spec).
    api: { cpu: 1024, memoryMiB: 2048, desiredCount: 1 },
    logRetention: logs.RetentionDays.THREE_MONTHS,
    alertEmails: ["alerts@pulsepay.com.ng"],
    apiDomains: ["pulsepay.com.ng", "www.pulsepay.com.ng"],
    adminDomains: ["staff.pulsepay.com.ng"],
    // The old Vercel host is gone (DEPLOYMENT_NOT_FOUND). A credentialed CORS origin whose
    // name someone else could claim must not stay trusted.
    extraCorsOrigins: [],
    existingDocumentsBucket: "pulsepay-prod-documents-359469026543-use1",
    // Sandbox testing in production (owner's decision, Oct 2026). Set false with a uvk_live_ key.
    bytidSandboxInProd: true,
  },
};

/** Secret keys the API reads from Secrets Manager (`pulsepay/<env>/app`). Values never live in git. */
export const APP_SECRET_KEYS = [
  "DATABASE_URL",
  "SESSION_SECRET",
  "KYC_ENCRYPTION_KEY",
  "PSB_VAS_REFERENCE_ERA",
  "PSB_BASE_URL",
  "PSB_WAAS_CLIENT_ID",
  "PSB_WAAS_CLIENT_SECRET",
  "PSB_WAAS_USERNAME",
  "PSB_WAAS_PASSWORD",
  "PSB_WEBHOOK_USERNAME",
  "PSB_WEBHOOK_PASSWORD",
  "PSB_VAS_API_KEY",
  "PSB_VAS_SECRET_KEY",
  "PSB_VAS_DEBIT_ACCOUNT",
  "SWERV_BUSINESS_ID",
  "SWERV_PUBLIC_KEY",
  "SWERV_SECRET_KEY",
  "SWERV_WEBHOOK_SECRET",
  "FLW_SECRET_KEY",
  "FLW_SECRET_HASH",
  "RESEND_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "GEMINI_API_KEY",
  "BRANDFETCH_API_KEY",
  "BRANDFETCH_CLIENT_ID",
  "EXPO_ACCESS_TOKEN",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "STAFF_BOOTSTRAP_EMAIL",
  "STAFF_BOOTSTRAP_NAME",
  "STAFF_BOOTSTRAP_PASSWORD",
  "ADMIN_USER_ID",
  "SUPPORT_EMAIL",
  // Fixed phone OTP while SMS is not wired up (sandbox phase). Remove when TERMII_API_KEY is set.
  "SANDBOX_PHONE_OTP",
  // bytID liveness + face match (identity verification). Dev: sandbox key. Prod: the sandbox key
  // while bytidSandboxInProd is on (pre-launch testing), then a uvk_live_ key.
  "BYTID_API_KEY",
] as const;
