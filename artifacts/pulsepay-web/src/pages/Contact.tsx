import { useState } from "react";
import { Loader2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";
import { useToast } from "@/hooks/use-toast";
import { API_BASE } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";

/*
 * Public enquiry types, mapped to the real support taxonomy.
 *
 * These used to be "info" / "success" / "warning" / "alert" — semantic colour
 * names posted to the server as the issue type. They carried no meaning the
 * support queue could act on, and they went to /api/support/public-ticket, a
 * legacy endpoint writing a table the unified case system does not read. A
 * complaint sent from this form therefore landed somewhere nobody looks.
 *
 * Each option now carries a real category and issue id from the server-side
 * taxonomy, so a public message becomes a case in the same queue as everything
 * else and gets a reference the sender can quote.
 */
const TICKET_TYPES = [
  { value: "question", category: "other",    issueType: "question",        label: "General Inquiry",   color: "text-info", bg: "bg-info-surface", border: "border-info/30" },
  { value: "feedback", category: "other",    issueType: "feedback",        label: "Positive Feedback", color: "text-success", bg: "bg-success-surface", border: "border-success/30" },
  { value: "account",  category: "account",  issueType: "other",           label: "Account Issue",     color: "text-warning", bg: "bg-warning-surface", border: "border-warning/30" },
  { value: "security", category: "security", issueType: "fraud",           label: "Urgent Matter",     color: "text-destructive", bg: "bg-destructive-surface", border: "border-destructive/30" },
];

export default function Contact() {
  const { toast } = useToast();
  const [form, setForm] = useState({ name: "", email: "", type: "question", title: "", message: "" });
  const [submitting, setSubmitting] = useState(false);
  // Shown after submission so the sender has something to quote back to us.
  const [reference, setReference] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name || !form.email || !form.title || !form.message) return;
    setSubmitting(true);
    try {
      const selected = TICKET_TYPES.find((t) => t.value === form.type) ?? TICKET_TYPES[0]!;

      /*
       * The fetch is wrapped on its own, because a rejected `fetch` and a failed response are
       * different problems and were being reported as the same one.
       *
       * `fetch` rejects ONLY for a transport failure — no connection, DNS, or a cross-origin
       * request the browser refused. It does not reject for 4xx or 5xx. The rejection is a
       * `TypeError: Failed to fetch`, which `toUserMessage` correctly classifies as internal and
       * replaces with a generic fallback — so "the form is failing" looked identical whether the
       * server had rejected the submission, rate-limited it, or never been reached at all. That is
       * the reason this was hard to diagnose from the outside, and it is fixed by not funnelling
       * the two through one catch.
       */
      let res: Response;
      try {
        res = await fetch(`${API_BASE}/api/support/contact`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: form.name,
            email: form.email,
            category: selected.category,
            issueType: selected.issueType,
            subject: form.title,
            message: form.message,
          }),
        });
      } catch (transport) {
        console.error("[Contact] could not reach the API", transport);
        toast({
          title: "We could not reach PulsePay",
          description:
            "Your message has not been sent. Check your connection and try again — nothing you typed has been lost.",
          variant: "destructive",
        });
        return;
      }

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        console.error(`[Contact] submission rejected with ${res.status}`, data);
        /*
         * The server's own sentence, when it wrote one for a person to read.
         *
         * A 429 from `publicSupportLimiter` explains that several messages have already been
         * received and asks the sender to wait — genuinely useful, and it was being thrown away
         * and replaced with "something went wrong on our side", which is both wrong (nothing went
         * wrong) and unactionable. A 400 carries the specific validation failure: which field is
         * too long, or that the email address was not accepted.
         *
         * A 5xx is the one case with no useful server sentence, so it keeps the `support` context
         * fallback — which is worded to make clear the enquiry was not half-created.
         */
        const serverSaid = typeof data?.message === "string" ? data.message.trim() : "";
        toast({
          title: res.status === 429 ? "Please wait a moment" : "Message not sent",
          description:
            res.status < 500 && serverSaid
              ? serverSaid
              : toUserMessage(serverSaid ? new Error(serverSaid) : null, "support"),
          variant: "destructive",
        });
        return;
      }

      const data = await res.json().catch(() => ({}));
      setReference(data.reference ?? null);
      toast({
        title: "Message received",
        description: data.reference
          ? `Your reference is ${data.reference}. Our support team will respond by email.`
          : "Our support team will respond to your email shortly.",
        variant: "success",
      });
      setForm({ name: "", email: "", type: "question", title: "", message: "" });
    } catch (err: any) {
      /*
       * Now only the unexpected reaches here — the transport failure and the rejected response are
       * both reported above, with the reason. `support` rather than `generic` because the fallback
       * is written for exactly this: it must not imply the enquiry was half-filed, or the sender
       * submits it again and the queue fills with duplicates of one question.
       */
      console.error("[Contact] unexpected failure", err);
      toast({ title: "Message not sent", description: toUserMessage(err, "support"), variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <MarketingPage>
      <MarketingHeader
        eyebrow="Contact"
        title={<>Let's talk.</>}
        subtitle="Have a question, some feedback, or need a hand? Send us a message and we'll get back to you by email."
      />
      <section className="py-8 lg:py-12">
        <div className="max-w-2xl mx-auto px-5">
          <form onSubmit={handleSubmit} className="bg-muted border border-border rounded-3xl p-8 space-y-5">
            <div>
              <label className="block text-sm font-semibold text-foreground mb-2">What's this about?</label>
              <div className="grid grid-cols-2 gap-2">
                {TICKET_TYPES.map((t) => (
                  <button
                    key={t.value}
                    type="button"
                    onClick={() => setForm((f) => ({ ...f, type: t.value }))}
                    className={`rounded-xl border px-4 py-3 text-sm font-medium transition-all ${form.type === t.value ? `${t.bg} ${t.border} ${t.color}` : "bg-card border-border text-muted-foreground"}`}
                    data-testid={`contact-type-${t.value}`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              {/* Required by the unified support endpoint: a case with no name
                  attached cannot be answered like a person. */}
              <label className="block text-sm font-semibold text-foreground mb-2">Your name</label>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                className="w-full rounded-xl border border-border bg-card px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                placeholder="Ada Obi"
                data-testid="input-contact-name"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold text-foreground mb-2">Your email</label>
              <input
                type="email"
                required
                value={form.email}
                onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                className="w-full rounded-xl border border-border bg-card px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                placeholder="you@example.com"
                data-testid="input-contact-email"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold text-foreground mb-2">Subject</label>
              <input
                type="text"
                required
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                className="w-full rounded-xl border border-border bg-card px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                placeholder="How can we help?"
                data-testid="input-contact-title"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold text-foreground mb-2">Message</label>
              <textarea
                required
                rows={5}
                value={form.message}
                onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))}
                className="w-full rounded-xl border border-border bg-card px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 resize-none"
                placeholder="Tell us more..."
                data-testid="input-contact-message"
              />
            </div>
            <Button type="submit" disabled={submitting} className="w-full rounded-full h-12 font-semibold" data-testid="button-contact-submit">
              {submitting ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Sending...</> : "Send message"}
            </Button>
            <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground pt-2">
              <Mail className="w-4 h-4" />
              or email us at{" "}
              <a href="mailto:support@pulsepay.com.ng" className="text-primary font-medium hover:underline">support@pulsepay.com.ng</a>
            </p>
            {reference && (
              <div className="rounded-xl border border-success/30 bg-success-surface p-4" data-testid="contact-reference">
                <p className="text-sm font-semibold text-success">Reference {reference}</p>
                <p className="mt-1 text-xs text-success/80">
                  Keep this reference. Quote it in any reply and we can find your message straight away.
                </p>
              </div>
            )}
          </form>
        </div>
      </section>
    </MarketingPage>
  );
}
