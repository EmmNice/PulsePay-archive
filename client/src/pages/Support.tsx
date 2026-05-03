import { useState } from "react";
import { Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { insertSupportMessageSchema } from "@shared/schema";
import { useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { HeadphonesIcon, Send, Wallet, ShieldAlert, CircleHelp, ExternalLink, Mail, MessageSquare, CheckCircle2 } from "lucide-react";

export default function Support() {
  const { toast } = useToast();
  const { user } = useAuth();
  const [submitted, setSubmitted] = useState(false);

  // Support form
  const form = useForm({
    resolver: zodResolver(insertSupportMessageSchema),
    defaultValues: {
      name: user?.firstName || "",
      email: user?.email || "",
      subject: "",
      message: "",
      userId: user?.id,
    },
  });

  const ticketMutation = useMutation({
    mutationFn: async (data: any) => {
      const payload: any = {
        name: data.name,
        email: data.email || user?.email || "",
        subject: data.subject,
        message: data.message,
      };
      if (user?.id) {
        payload.userId = user.id;
      }
      const res = await apiRequest("POST", "/api/support", payload);
      return res.json();
    },
    onSuccess: () => {
      setSubmitted(true);
      form.reset();
      setTimeout(() => setSubmitted(false), 5000);
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const policyItems = [
    { icon: Wallet, title: "Wallet usage", text: "Funds in your wallet are for in-app services only: airtime, data, electricity, and bills." },
    { icon: ShieldAlert, title: "Security notice", text: "Never share your password or OTP. PayPulse will never ask for your password." },
    { icon: CircleHelp, title: "Common issues", text: "If your wallet is not updating, refresh the app or check transaction history." },
  ];

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-2xl mx-auto space-y-6 px-4 py-8">
        {/* Header */}
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Customer Support</h1>
            <p className="text-muted-foreground">We're here to help. Reach out and we'll respond within 24–48 hours.</p>
          </div>
          <Link href="/">
            <Button variant="outline" data-testid="button-home-support">Home</Button>
          </Link>
        </div>

        {/* Contact form */}
        <Card className="border-none shadow-lg">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                <MessageSquare className="w-5 h-5" />
              </div>
              <div>
                <CardTitle>Send a Message</CardTitle>
                <CardDescription>Tell us how we can help</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {submitted ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center mb-4">
                  <CheckCircle2 className="w-8 h-8 text-green-600 dark:text-green-400" />
                </div>
                <h3 className="text-lg font-bold text-foreground mb-2">Message Sent!</h3>
                <p className="text-muted-foreground text-sm max-w-sm">
                  Your support message has been received. We'll review it and respond within 24–48 hours.
                </p>
              </div>
            ) : (
              <Form {...form}>
                <form onSubmit={form.handleSubmit((d) => ticketMutation.mutate(d))} className="space-y-4">
                  {/* Name field — only shown for non-logged-in users */}
                  {!user && (
                    <FormField control={form.control} name="name" render={({ field }) => (
                      <FormItem>
                        <FormLabel>Full Name</FormLabel>
                        <FormControl>
                          <Input
                            type="text"
                            placeholder="Your full name"
                            data-testid="input-support-name"
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )} />
                  )}

                  {/* Email field — only shown for non-logged-in users */}
                  {!user && (
                    <FormField control={form.control} name="email" render={({ field }) => (
                      <FormItem>
                        <FormLabel>Email Address</FormLabel>
                        <FormControl>
                          <Input
                            type="email"
                            placeholder="your@email.com"
                            data-testid="input-support-email"
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )} />
                  )}

                  {/* Subject dropdown */}
                  <FormField control={form.control} name="subject" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Subject</FormLabel>
                      <Select onValueChange={field.onChange} defaultValue={field.value}>
                        <FormControl>
                          <SelectTrigger data-testid="select-support-subject">
                            <SelectValue placeholder="Select a subject" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="Account Issue">Account Issue</SelectItem>
                          <SelectItem value="Wallet Problem">Wallet Problem</SelectItem>
                          <SelectItem value="Airtime Problem">Airtime Problem</SelectItem>
                          <SelectItem value="Data Problem">Data Problem</SelectItem>
                          <SelectItem value="Payment Issue">Payment Issue</SelectItem>
                          <SelectItem value="Other">Other</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )} />

                  {/* Message textarea */}
                  <FormField control={form.control} name="message" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Message</FormLabel>
                      <FormControl>
                        <Textarea
                          placeholder="Describe your issue in detail..."
                          className="min-h-[150px] resize-none"
                          data-testid="textarea-support-message"
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />

                  {/* Submit button */}
                  <Button
                    type="submit"
                    className="w-full h-12 text-base font-semibold"
                    disabled={ticketMutation.isPending}
                    data-testid="button-support-submit"
                  >
                    {ticketMutation.isPending ? "Sending..." : <><Send className="w-4 h-4 mr-2" />Send Message</>}
                  </Button>
                </form>
              </Form>
            )}
          </CardContent>
        </Card>

        {/* Quick contact options */}
        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Get in Touch</CardTitle>
            <CardDescription>Other ways to reach us</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2">
            <a href="mailto:support@paypulse.ng" className="block">
              <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-email-support">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
                    <Mail className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="font-semibold text-sm">Email</p>
                    <p className="text-xs text-muted-foreground">support@paypulse.ng</p>
                  </div>
                </div>
                <ExternalLink className="w-4 h-4 text-muted-foreground" />
              </button>
            </a>
            <a href="https://wa.me/2348100000000" target="_blank" rel="noopener noreferrer" className="block">
              <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-whatsapp-support">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-green-500/10 text-green-600 dark:text-green-400 flex items-center justify-center">
                    <MessageSquare className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="font-semibold text-sm">WhatsApp</p>
                    <p className="text-xs text-muted-foreground">Chat with us</p>
                  </div>
                </div>
                <ExternalLink className="w-4 h-4 text-muted-foreground" />
              </button>
            </a>
          </CardContent>
        </Card>

        {/* Key information */}
        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Important Information</CardTitle>
            <CardDescription>Important wallet and account details</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-2">
            {policyItems.map((item) => (
              <div key={item.title} className="rounded-2xl border border-border/60 bg-muted/20 p-4">
                <div className="flex items-center gap-2 mb-2">
                  <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
                    <item.icon className="w-4 h-4" />
                  </div>
                  <p className="font-semibold text-sm">{item.title}</p>
                </div>
                <p className="text-sm text-muted-foreground">{item.text}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Legal */}
        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Legal</CardTitle>
            <CardDescription>Review our policies</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2">
            <Link href="/terms" className="block">
              <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-open-terms">
                <div>
                  <p className="font-semibold text-sm">Terms of Service</p>
                  <p className="text-xs text-muted-foreground">Wallet use and restrictions</p>
                </div>
                <ExternalLink className="w-4 h-4 text-muted-foreground" />
              </button>
            </Link>
            <Link href="/privacy" className="block">
              <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-open-privacy">
                <div>
                  <p className="font-semibold text-sm">Privacy Policy</p>
                  <p className="text-xs text-muted-foreground">What we collect and how we use it</p>
                </div>
                <ExternalLink className="w-4 h-4 text-muted-foreground" />
              </button>
            </Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
