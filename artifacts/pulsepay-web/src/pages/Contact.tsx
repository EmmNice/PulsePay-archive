import { useState } from "react";
import { Loader2, Mail } from "lucide-react";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";
import { COMPANY, PAGES } from "@/features/marketing/content";
import { useToast } from "@/hooks/use-toast";
import {
  enquiryReceivedMessage,
  PUBLIC_ENQUIRY_TYPES,
  submitPublicEnquiry,
} from "@/features/support/publicEnquiry";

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
        toast({ title: result.title, description: result.description, variant: "destructive" });
        return;
      }

      setReference(result.reference);
      toast({
        title: "Message received",
        description: enquiryReceivedMessage(result.reference),
        variant: "success",
      });
      setForm({ name: "", email: "", type: "question", title: "", message: "" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <MarketingPage>
      <MarketingHeader eyebrow={PAGES.contact.eyebrow} title={PAGES.contact.title} subtitle={PAGES.contact.lede} />
      <section className="mk-section bg-mk-page">
        <div className="mk-container max-w-3xl">
          <form onSubmit={handleSubmit} className="mk-panel space-y-5 bg-mk-subtle p-6 sm:p-8">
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
                      className={`min-h-tap rounded-full border-2 px-4 text-label font-semibold transition-colors ${form.type === t.value ? `${style.bg} ${style.border} ${style.color}` : "border-mk-line bg-mk-page text-muted-foreground hover:border-foreground"}`}
                      data-testid={`contact-type-${t.value}`}
                    >
                      {t.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              {}
              <label className="block text-sm font-semibold text-foreground mb-2">Your name</label>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                className="w-full rounded-xl border-2 border-mk-line bg-mk-page px-4 py-3 text-body text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none"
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
                className="w-full rounded-xl border-2 border-mk-line bg-mk-page px-4 py-3 text-body text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none"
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
                className="w-full rounded-xl border-2 border-mk-line bg-mk-page px-4 py-3 text-body text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none"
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
                className="w-full rounded-xl border-2 border-mk-line bg-mk-page px-4 py-3 text-body text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none resize-none"
                placeholder="Tell us more..."
                data-testid="input-contact-message"
              />
            </div>
            <button type="submit" disabled={submitting} className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 disabled:opacity-50" data-testid="button-contact-submit">
              {submitting ? <><Loader2 className="h-4 w-4 animate-spin" /> Sending…</> : "Send message"}
            </button>
            {}
            <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm text-muted-foreground pt-2">
              <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="whitespace-nowrap">or email us at</span>
              <a
                href={`mailto:${COMPANY.supportEmail}`}
                className="break-all font-semibold text-foreground underline underline-offset-4"
              >
                {COMPANY.supportEmail}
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
