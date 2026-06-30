import { useState } from "react";
import { Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Mail, ArrowLeft, CheckCircle } from "lucide-react";

const schema = z.object({
  email: z.string().email("Enter a valid email address"),
});

type FormData = z.infer<typeof schema>;

export default function ForgotPassword() {
  const [sent, setSent] = useState(false);
  const [devLink, setDevLink] = useState<string | null>(null);

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: { email: "" },
  });

  const mutation = useMutation({
    mutationFn: async (data: FormData) => {
      const res = await apiRequest("POST", "/api/auth/forgot-password", data);
      return res.json();
    },
    onSuccess: (data) => {
      setSent(true);
      if (data.dev_link) setDevLink(data.dev_link);
    },
  });

  return (
    <div className="min-h-screen bg-background flex flex-col overflow-x-hidden">
      <div className="fixed top-0 right-0 -mr-40 -mt-40 w-[500px] h-[500px] bg-primary/10 rounded-full blur-3xl pointer-events-none" />
      <div className="fixed bottom-0 left-0 -ml-40 -mb-40 w-[400px] h-[400px] bg-accent/10 rounded-full blur-3xl pointer-events-none" />

      <header className="border-b border-border/40 backdrop-blur-md bg-background/70 sticky top-0 z-50">
        <div className="container mx-auto px-4 h-16 flex items-center justify-between">
          <Logo />
          <ThemeToggle />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-16 relative z-10">
        <div className="w-full max-w-md">
          {!sent ? (
            <>
              <div className="text-center mb-8">
                <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-4">
                  <Mail className="w-7 h-7 text-primary" />
                </div>
                <h1 className="text-3xl font-display font-bold text-foreground">Forgot password?</h1>
                <p className="text-muted-foreground mt-2">Enter your email and we'll send you a reset link.</p>
              </div>

              <div className="bg-card border border-border/50 rounded-3xl shadow-sm p-8">
                <Form {...form}>
                  <form onSubmit={form.handleSubmit((d) => mutation.mutate(d))} className="space-y-5">
                    <FormField
                      control={form.control}
                      name="email"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Email address</FormLabel>
                          <FormControl>
                            <Input
                              data-testid="input-forgot-email"
                              type="email"
                              placeholder="you@example.com"
                              autoComplete="email"
                              {...field}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    <Button
                      data-testid="button-send-reset"
                      type="submit"
                      className="w-full rounded-full font-semibold"
                      disabled={mutation.isPending}
                    >
                      {mutation.isPending ? "Sending..." : "Send reset link"}
                    </Button>
                  </form>
                </Form>
              </div>
            </>
          ) : (
            <div className="bg-card border border-border/50 rounded-3xl shadow-sm p-8 text-center">
              <div className="w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center mx-auto mb-4">
                <CheckCircle className="w-8 h-8 text-green-600 dark:text-green-400" />
              </div>
              <h2 className="text-2xl font-display font-bold mb-2">Check your email</h2>
              <p className="text-muted-foreground text-sm mb-6">
                If an account with that email exists, we've sent a password reset link. It expires in 1 hour.
              </p>

              {devLink && (
                <div className="mb-6 p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 text-left">
                  <p className="text-xs font-semibold text-amber-700 dark:text-amber-400 mb-2">Dev mode — no email service configured</p>
                  <a href={devLink} className="text-xs text-primary underline break-all hover:opacity-80 transition-opacity">
                    Click here to reset password
                  </a>
                </div>
              )}

              <Link href="/login">
                <Button variant="outline" className="rounded-full w-full" data-testid="button-back-to-login">
                  <ArrowLeft className="w-4 h-4 mr-2" />
                  Back to sign in
                </Button>
              </Link>
            </div>
          )}

          {!sent && (
            <p className="text-center text-sm text-muted-foreground mt-6">
              <Link href="/login" className="text-primary font-semibold hover:underline inline-flex items-center gap-1">
                <ArrowLeft className="w-3 h-3" />
                Back to sign in
              </Link>
            </p>
          )}
        </div>
      </main>
    </div>
  );
}
