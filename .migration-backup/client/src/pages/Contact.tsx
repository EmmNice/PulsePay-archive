import { useState } from "react";
import { Loader2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";
import { useToast } from "@/hooks/use-toast";
import { API_BASE } from "@/lib/queryClient";

const TICKET_TYPES = [
  { value: "info", label: "General Inquiry", color: "text-blue-600", bg: "bg-blue-50", border: "border-blue-200" },
  { value: "success", label: "Positive Feedback", color: "text-emerald-600", bg: "bg-emerald-50", border: "border-emerald-200" },
  { value: "warning", label: "Account Issue", color: "text-amber-600", bg: "bg-amber-50", border: "border-amber-200" },
  { value: "alert", label: "Urgent Matter", color: "text-red-600", bg: "bg-red-50", border: "border-red-200" },
];

export default function Contact() {
  const { toast } = useToast();
  const [form, setForm] = useState({ email: "", type: "info", title: "", message: "" });
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.email || !form.title || !form.message) return;
    setSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/api/support/public-ticket`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message || "Submission failed");
      }
      toast({ title: "Message received", description: "Our support team will respond to your email shortly.", variant: "success" });
      setForm({ email: "", type: "info", title: "", message: "" });
    } catch (err: any) {
      toast({ title: "Submission failed", description: err.message || "Please try again or email us directly.", variant: "destructive" });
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
          <form onSubmit={handleSubmit} className="bg-slate-50 border border-slate-200 rounded-3xl p-8 space-y-5">
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-2">What's this about?</label>
              <div className="grid grid-cols-2 gap-2">
                {TICKET_TYPES.map((t) => (
                  <button
                    key={t.value}
                    type="button"
                    onClick={() => setForm((f) => ({ ...f, type: t.value }))}
                    className={`rounded-xl border px-4 py-3 text-sm font-medium transition-all ${form.type === t.value ? `${t.bg} ${t.border} ${t.color}` : "bg-white border-slate-200 text-slate-500"}`}
                    data-testid={`contact-type-${t.value}`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-2">Your email</label>
              <input
                type="email"
                required
                value={form.email}
                onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                placeholder="you@example.com"
                data-testid="input-contact-email"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-2">Subject</label>
              <input
                type="text"
                required
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                placeholder="How can we help?"
                data-testid="input-contact-title"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-2">Message</label>
              <textarea
                required
                rows={5}
                value={form.message}
                onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))}
                className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 resize-none"
                placeholder="Tell us more..."
                data-testid="input-contact-message"
              />
            </div>
            <Button type="submit" disabled={submitting} className="w-full rounded-full h-12 font-semibold" data-testid="button-contact-submit">
              {submitting ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Sending...</> : "Send message"}
            </Button>
            <p className="flex items-center justify-center gap-2 text-sm text-slate-400 pt-2">
              <Mail className="w-4 h-4" />
              or email us at{" "}
              <a href="mailto:support@pulsepay.com.ng" className="text-primary font-medium hover:underline">support@pulsepay.com.ng</a>
            </p>
          </form>
        </div>
      </section>
    </MarketingPage>
  );
}
