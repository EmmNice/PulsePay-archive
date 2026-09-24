import { API_BASE } from "@/lib/apiBase";
import { toUserMessage } from "@/lib/errors";

export const PUBLIC_ENQUIRY_TYPES = [
  { value: "question", category: "other", issueType: "question", label: "General Inquiry" },
  { value: "feedback", category: "other", issueType: "feedback", label: "Positive Feedback" },
  { value: "account", category: "account", issueType: "other", label: "Account Issue" },
  { value: "security", category: "security", issueType: "fraud", label: "Urgent Matter" },
] as const;

export type PublicEnquiryType = (typeof PUBLIC_ENQUIRY_TYPES)[number]["value"];

export interface PublicEnquiryInput {
  name: string;
  email: string;
  type: string;
  subject: string;
  message: string;
}

export type PublicEnquiryResult =
  | { ok: true; reference: string | null }
  | { ok: false; title: string; description: string };

export async function submitPublicEnquiry(
  input: PublicEnquiryInput,
): Promise<PublicEnquiryResult> {
  const selected =
    PUBLIC_ENQUIRY_TYPES.find((t) => t.value === input.type) ?? PUBLIC_ENQUIRY_TYPES[0];

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/support/contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        category: selected.category,
        issueType: selected.issueType,
        subject: input.subject,
        message: input.message,
      }),
    });
  } catch (transport) {
    console.error("[PublicEnquiry] could not reach the API", transport);
    return {
      ok: false,
      title: "We could not reach PulsePay",
      description:
        "Your message has not been sent. Check your connection and try again — nothing you typed has been lost.",
    };
  }

  if (!res.ok) {
    const data = await res.json().catch(() => ({}) as { message?: unknown });
    console.error(`[PublicEnquiry] submission rejected with ${res.status}`, data);
    const serverSaid = typeof data?.message === "string" ? data.message.trim() : "";
    return {
      ok: false,
      title: res.status === 429 ? "Please wait a moment" : "Message not sent",
      description:
        res.status < 500 && serverSaid
          ? serverSaid
          : toUserMessage(serverSaid ? new Error(serverSaid) : null, "support"),
    };
  }

  const data = await res.json().catch(() => ({}) as { reference?: unknown });
  return { ok: true, reference: typeof data?.reference === "string" ? data.reference : null };
}

export function enquiryReceivedMessage(reference: string | null): string {
  return reference
    ? `Your reference is ${reference}. Our support team will respond by email.`
    : "Our support team will respond to your email shortly.";
}
