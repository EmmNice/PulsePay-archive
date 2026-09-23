import { useState } from "react";
import { Loader2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";
import { useToast } from "@/hooks/use-toast";
import {
  enquiryReceivedMessage,
  PUBLIC_ENQUIRY_TYPES,
  submitPublicEnquiry,
} from "@/features/support/publicEnquiry";

/*
 * How each enquiry type is coloured on THIS page. The options themselves — and the taxonomy ids
 * they map to — are shared with the landing page's form in `features/support/publicEnquiry.ts`.
 *
 * The two forms tint their selected state differently (a 30% border here, full strength there),
 * which is why only the colours are local. What is shared is the part that was wrong when it
 * diverged: where the message goes and what it is called when it arrives.
 */
const TYPE_STYLES: Record<string, { color: string; bg: string; border: string }> = {
  question: { color: "text-info", bg: "bg-info-surface", border: "border-info/30" },
  feedback: { color: "text-success", bg: "bg-success-surface", border: "border-success/30" },
  account: { color: "text-warning", bg: "bg-warning-surface", border: "border-warning/30" },
  security: { color: "text-destructive", bg: "bg-destructive-surface", border: "border-destructive/30" },
};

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
      const result = await submitPublicEnquiry({
        name: form.name,
        email: form.email,
        type: form.type,
        subject: form.title,
        message: form.message,
      });

      if (!result.ok) {
        /*
         * The reason, not a shrug — and the classification lives in `submitPublicEnquiry` so this
         * page and the landing page cannot disagree about it. A transport failure, a rate limit, a
         * validation rejection and a server fault used to produce one identical toast here, which
         * is how a 404 on the other form went unnoticed for so long.
         */
        toast({ title: result.title, description: result.description, variant: "destructive" });
        return;
      }

      setReference(result.reference);
      toast({
        title: "Message received",
        description: enquiryReceivedMessage(result.reference),
        variant: "success",
      });
      // Cleared only on success, so a rate limit does not cost somebody their message.
      setForm({ name: "", email: "", type: "question", title: "", message: "" });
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
                {PUBLIC_ENQUIRY_TYPES.map((t) => {
                  const style = TYPE_STYLES[t.value]!;
                  return (
                    <button
                      key={t.value}
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, type: t.value }))}
                      className={`rounded-xl border px-4 py-3 text-sm font-medium transition-all ${form.type === t.value ? `${style.bg} ${style.border} ${style.color}` : "bg-card border-border text-muted-foreground"}`}
                      data-testid={`contact-type-${t.value}`}
                    >
                      {t.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              {/* Required by the unified support endpoint: a case with no name
                  attached cannot be answered like a person.

                  The placeholder is an instruction, not an invented person. It read "Ada Obi",
                  which was the odd one out on its own form — every other field here uses a
                  generic pattern ("you@example.com") or a prompt ("How can we help?", "Tell us
                  more…"). A fabricated full name reads as sample data left in by mistake, and a
                  name specific enough to belong to somebody invites the question of whose it is.
                  Matches the landing-page form, which had the same defect. */}
              <label className="block text-sm font-semibold text-foreground mb-2">Your name</label>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                className="w-full rounded-xl border border-border bg-card px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                placeholder="Your full name"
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
            {/*
              Three flex children on one line, and the email address cannot shrink.

              This was `flex items-center justify-center gap-2` with the icon, the words and the
              address as siblings. On a phone the address holds its width, so the only thing left
              to give is the label — which collapsed into a three-line stack reading "or / email /
              us at" beside a full-width address. It looked like a broken layout on the page whose
              job is to be contacted.

              Now: the row may wrap, the icon never shrinks, the label is kept whole so it can
              never split mid-phrase again, and the address is allowed to break so a narrow screen
              breaks the long token rather than squeezing everything around it.
            */}
            <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm text-muted-foreground pt-2">
              <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="whitespace-nowrap">or email us at</span>
              <a
                href="mailto:support@pulsepay.com.ng"
                className="break-all text-primary font-medium hover:underline"
              >
                support@pulsepay.com.ng
              </a>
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
