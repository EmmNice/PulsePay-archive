import * as psbVas from "./psb-vas.js";
import { recordProviderFailure } from "./providerDiag.js";
import {
  isVtpassOnlyNetwork,
  vtpassDataPlans,
  vtpassMnoDataPlans,
} from "./billers/vtpassDataPlans.js";
import { detectNetwork } from "@workspace/nigeria";
import { providersFor } from "./payment/config/ProviderCapabilities.js";

export interface NormalisedDataPlan {
  planId: string;
  size: string;
  headline: string;
  detail: string | null;
  validity: string;
  days: number | null;
  price: number;
  cadence: DataPlanCadence;
  bucket: DataPlanBucketId;
  label: string;
}

export type DataPlanCadence = "daily" | "weekly" | "monthly" | "extended";

export type DataPlanBucketId = "day1" | "day2_3" | "weekly" | "monthly" | "extended";

export interface DataPlanBucket {
  id: DataPlanBucketId;
  label: string;
  hint: string;
  count: number;
}

const BUCKET_DEFS: readonly { id: DataPlanBucketId; label: string; hint: string }[] = [
  { id: "day1", label: "1 day", hint: "24 hours" },
  { id: "day2_3", label: "2–3 days", hint: "A couple of days" },
  { id: "weekly", label: "Weekly", hint: "4 to 10 days" },
  { id: "monthly", label: "Monthly", hint: "About a month" },
  { id: "extended", label: "Longer", hint: "Over two months" },
];

export interface DataPlanCatalogue {
  available: boolean;
  reason?: string;
  network: string | null;
  plans: NormalisedDataPlan[];
  buckets: DataPlanBucket[];
  source: "provider";
  fetchedAt: string;
}

export function parseValidityDays(validity: string): number | null {
  const v = String(validity ?? "").toLowerCase();

  const years = v.match(/(\d+)\s*(?:year|yr|annual)/);
  if (years) return Number(years[1]) * 365;

  const months = v.match(/(\d+)\s*month/);
  if (months) return Number(months[1]) * 30;
  if (/\bmonthly\b/.test(v)) return 30;

  const weeks = v.match(/(\d+)\s*week/);
  if (weeks) return Number(weeks[1]) * 7;
  if (/\bweek(ly)?\b/.test(v)) return 7;

  if (/m(?:th|nth)ly?/.test(v)) return 30;
  if (/wkly?|wks?\b/.test(v)) return 7;

  const days = v.match(/(\d+)\s*day/);
  if (days) return Number(days[1]);
  if (/\b(24\s*h(ou)?rs?|daily)\b/.test(v)) return 1;

  return null;
}

export function bucketForDays(days: number | null): DataPlanBucketId {
  if (days === null || !Number.isFinite(days)) return "monthly";
  if (days <= 1) return "day1";
  if (days <= 3) return "day2_3";
  if (days <= 10) return "weekly";
  if (days <= 62) return "monthly";
  return "extended";
}

export function splitBundleName(size: string): { headline: string; detail: string | null } {
  const raw = String(size ?? "").trim();
  if (!raw) return { headline: "Data", detail: null };

  const match = raw.match(/^(\d+(?:\.\d+)?\s*(?:kb|mb|gb|tb))\b/i);
  if (!match) return { headline: raw, detail: null };

  const headline = match[1]!.replace(/\s+/g, "").toUpperCase();
  const rest = raw
    .slice(match[0].length)
    .replace(/^[\s(]+/, "")
    .replace(/[\s)]+$/, "")
    .trim();
  return { headline, detail: rest || null };
}

export function bucketsFor(plans: NormalisedDataPlan[]): DataPlanBucket[] {
  return BUCKET_DEFS.map((def) => ({
    ...def,
    count: plans.filter((p) => p.bucket === def.id).length,
  })).filter((b) => b.count > 0);
}

export function classifyCadence(validity: string): DataPlanCadence {
  const v = validity.toLowerCase();

  const monthMatch = v.match(/(\d+)\s*month/);
  if (monthMatch) {
    const months = Number(monthMatch[1]);
    return months <= 1 ? "monthly" : "extended";
  }
  if (/\byear|annual\b/.test(v)) return "extended";
  if (/\bweek\b/.test(v)) {
    const weekMatch = v.match(/(\d+)\s*week/);
    const weeks = weekMatch ? Number(weekMatch[1]) : 1;
    return weeks <= 1 ? "weekly" : "monthly";
  }

  if (/m(?:th|nth)ly?/.test(v)) return "monthly";
  if (/wkly?|wks?\b/.test(v)) return "weekly";

  const dayMatch = v.match(/(\d+)\s*day/);
  const days = dayMatch ? Number(dayMatch[1]) : NaN;
  if (!Number.isFinite(days)) return "monthly";
  if (days <= 3) return "daily";
  if (days <= 10) return "weekly";
  if (days <= 62) return "monthly";
  return "extended";
}

function normalise(raw: psbVas.DataPlan): NormalisedDataPlan | null {
  const planId = String(raw.productId ?? "").trim();
  if (!planId) return null;

  const price = Number(String(raw.amount ?? "").replace(/[^\d.]/g, ""));
  if (!Number.isFinite(price) || price <= 0) return null;

  const size = String(raw.dataBundle ?? "").trim() || "Data";
  const validity = String(raw.validity ?? "").trim() || "—";
  const days = parseValidityDays(validity);
  const { headline, detail } = splitBundleName(size);

  return {
    planId,
    size,
    headline,
    detail,
    validity,
    days,
    price,
    cadence: classifyCadence(validity),
    bucket: bucketForDays(days),
    label: size,
  };
}

const CACHE_TTL_MS = 30 * 60 * 1000;

interface CacheEntry {
  plans: NormalisedDataPlan[];
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();

export function resetDataPlanCache(): void {
  cache.clear();
}

function sortPlans(plans: NormalisedDataPlan[]): NormalisedDataPlan[] {
  const order: Record<DataPlanBucketId, number> = {
    day1: 0,
    day2_3: 1,
    weekly: 2,
    monthly: 3,
    extended: 4,
  };
  return [...plans].sort(
    (a, b) => order[a.bucket] - order[b.bucket] || a.price - b.price,
  );
}

export async function getDataPlanCatalogue(phone: string): Promise<DataPlanCatalogue> {
  const now = new Date();
  const base = { source: "provider" as const, fetchedAt: now.toISOString() };

  const chain = providersFor("bills");
  const psbInChain = chain.includes("psb");

  if (!psbInChain) {
    const routed = networkForFallback(await networkNameFor(phone), phone);
    const plans = routed
      ? await vtpassMnoDataPlans(routed).catch((e: any) => {
          console.warn(`[DataPlans] VTpass catalogue failed for ${routed}: ${e?.message}`);
          return [] as NormalisedDataPlan[];
        })
      : [];
    if (plans.length) {
      console.log(
        `[DataPlans] bills chain is [${chain.join(" → ")}] — 9PSB is not in it, ` +
          `so ${routed} bundles come from VTpass (${plans.length}).`,
      );
      cache.set(routed ?? `phone:${phone}`, { plans, fetchedAt: Date.now() });
      return { ...base, available: true, network: routed, plans, buckets: bucketsFor(plans) };
    }
    return {
      ...base,
      available: false,
      reason: routed
        ? `We do not sell data bundles for ${routed} yet.`
        : "We could not load data bundles just now. Please try again shortly.",
      network: routed,
      plans: [],
      buckets: [],
    };
  }

  if (!psbVas.psbVasEnabled) {
    return {
      ...base,
      available: false,
      reason:
        "Data bundles are unavailable right now. Please try again shortly.",
      network: null,
      plans: [],
      buckets: [],
    };
  }

  const network = await networkNameFor(phone);

  const cacheKey = network ?? `phone:${phone}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return {
      ...base,
      available: true,
      network,
      plans: cached.plans,
      buckets: bucketsFor(cached.plans),
      fetchedAt: new Date(cached.fetchedAt).toISOString(),
    };
  }

  try {
    const raw = await psbVas.getDataPlans(phone);
    const plans = sortPlans(raw.map(normalise).filter((p): p is NormalisedDataPlan => p !== null));

    if (!plans.length) {
      const shape = Array.isArray(raw)
        ? raw.length === 0
          ? "empty array"
          : `array[${raw.length}] with keys: ${Object.keys(raw[0] ?? {}).join(", ") || "(none)"}`
        : `not an array: ${typeof raw}`;
      console.warn(
        `[DataPlans] Provider returned no USABLE bundles (network=${network ?? "unknown"}). ` +
        `Raw payload ${shape}. If keys are present but unrecognised, normalise() is ` +
        `dropping them — compare against productId/amount/validity.`,
      );

      const supported = ["MTN", "AIRTEL", "GLO", "9MOBILE"];
      const named = typeof network === "string" ? network.trim() : "";
      const unsupportedNetwork = named !== "" && !supported.includes(named.toUpperCase());

      if (isVtpassOnlyNetwork(named)) {
        const vtplans = await vtpassDataPlans(named).catch((e: any) => {
          console.warn(`[DataPlans] VTpass fallback failed for ${named}: ${e?.message}`);
          return [] as NormalisedDataPlan[];
        });
        if (vtplans.length) {
          cache.set(cacheKey, { plans: vtplans, fetchedAt: Date.now() });
          return { ...base, available: true, network, plans: vtplans, buckets: bucketsFor(vtplans) };
        }
      }

      return {
        ...base,
        available: false,
        reason: unsupportedNetwork
          ? `We do not sell data bundles for ${named} yet.`
          : "We could not load data bundles for this number just now. Please try again shortly.",
        network,
        plans: [],
        buckets: [],
      };
    }

    cache.set(cacheKey, { plans, fetchedAt: Date.now() });
    return { ...base, available: true, network, plans, buckets: bucketsFor(plans) };
  } catch (err: any) {
    recordProviderFailure("psb-vas", "getDataPlans", err);

    const fallbackNetwork = networkForFallback(network, phone);
    if (fallbackNetwork) {
      const vtplans = await vtpassMnoDataPlans(fallbackNetwork).catch((e: any) => {
        console.warn(`[DataPlans] VTpass MNO fallback failed for ${fallbackNetwork}: ${e?.message}`);
        return [] as NormalisedDataPlan[];
      });
      if (vtplans.length) {
        console.warn(
          `[DataPlans] 9PSB could not supply a catalogue for ${fallbackNetwork} ` +
            `(${err?.message ?? "unknown error"}) — serving ${vtplans.length} VTpass bundle(s) instead.`,
        );
        cache.set(cacheKey, { plans: vtplans, fetchedAt: Date.now() });
        return {
          ...base,
          available: true,
          network: network ?? fallbackNetwork,
          plans: vtplans,
          buckets: bucketsFor(vtplans),
        };
      }
    }

    return {
      ...base,
      available: false,
      reason: "We could not load data bundles just now. Please try again shortly.",
      network,
      plans: [],
      buckets: [],
    };
  }
}

async function networkNameFor(phone: string): Promise<string | null> {
  if (!psbVas.psbVasEnabled) return null;
  try {
    return await psbVas.getPhoneNetwork(phone);
  } catch {
    return null;
  }
}

function networkForFallback(network: string | null, phone: string): string | null {
  const named = typeof network === "string" ? network.trim() : "";
  if (named) return isVtpassOnlyNetwork(named) ? null : named;

  const detected = detectNetwork(phone);
  if (!detected) return null;
  console.warn(
    `[DataPlans] 9PSB could not name the network for this line either — falling back to the ` +
      `dialling prefix, which reads ${detected}. A ported number will be refused by VTpass and ` +
      `refunded rather than mis-vended.`,
  );
  return detected;
}

export async function resolveDataPlan(
  phone: string,
  planId: string,
): Promise<{ plan: NormalisedDataPlan } | { error: string }> {
  const catalogue = await getDataPlanCatalogue(phone);
  if (!catalogue.available) {
    return { error: catalogue.reason ?? "Data bundles are unavailable right now." };
  }
  const plan = catalogue.plans.find((p) => p.planId === planId);
  if (!plan) {
    return {
      error:
        "That data plan is no longer available for this number. Please choose a plan from the current list.",
    };
  }
  return { plan };
}
