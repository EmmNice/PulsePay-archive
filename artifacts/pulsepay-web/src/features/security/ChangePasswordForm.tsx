import { useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { toUserMessage } from "@/lib/errors";

/**
 * Login password change. Moved out of pages/Settings.tsx: Security centre used
 * to advertise "Password" and then deep-link to a collapsed Settings page where
 * the form was hidden behind two more taps.
 */

const passwordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "At least 8 characters"),
  confirmPassword: z.string().min(1, "Please confirm"),
}).refine(d => d.newPassword === d.confirmPassword, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});
type PasswordForm = z.infer<typeof passwordSchema>;

export function ChangePasswordForm({ onDone }: { onDone: () => void }) {
  const { toast } = useToast();

  const passwordForm = useForm<PasswordForm>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" },
  });

  const passwordMutation = useMutation({
    mutationFn: async (data: PasswordForm) => {
      const res = await apiRequest("PATCH", "/api/auth/password", {
        currentPassword: data.currentPassword,
        newPassword: data.newPassword,
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Password changed", description: "Your password has been updated." });
      passwordForm.reset();
      onDone();
    },
    onError: (err: Error) => {
      toast({ title: "Failed", description: toUserMessage(err, "generic"), variant: "destructive" });
    },
  });

  return (
    <form
      onSubmit={passwordForm.handleSubmit(d => passwordMutation.mutate(d))}
      className="px-card pb-4 pt-1 space-y-3"
    >
      <div className="space-y-1">
        <Label className="text-xs">Current Password</Label>
        <Input
          type="password"
          {...passwordForm.register("currentPassword")}
          placeholder="Enter current password"
          className="rounded-xl h-10 text-sm"
          data-testid="input-current-password"
        />
        {passwordForm.formState.errors.currentPassword && (
          <p className="text-xs text-destructive">{passwordForm.formState.errors.currentPassword.message}</p>
        )}
      </div>
      <div className="space-y-1">
        <Label className="text-xs">New Password</Label>
        <Input
          type="password"
          {...passwordForm.register("newPassword")}
          placeholder="At least 8 characters"
          className="rounded-xl h-10 text-sm"
          data-testid="input-new-password"
        />
        {passwordForm.formState.errors.newPassword && (
          <p className="text-xs text-destructive">{passwordForm.formState.errors.newPassword.message}</p>
        )}
      </div>
      <div className="space-y-1">
        <Label className="text-xs">Confirm New Password</Label>
        <Input
          type="password"
          {...passwordForm.register("confirmPassword")}
          placeholder="Repeat new password"
          className="rounded-xl h-10 text-sm"
          data-testid="input-confirm-password"
        />
        {passwordForm.formState.errors.confirmPassword && (
          <p className="text-xs text-destructive">{passwordForm.formState.errors.confirmPassword.message}</p>
        )}
      </div>
      <Button
        type="submit"
        className="w-full rounded-xl h-10 text-sm font-semibold"
        disabled={passwordMutation.isPending}
        data-testid="button-change-password"
      >
        {passwordMutation.isPending ? "Updating..." : "Update Password"}
      </Button>
    </form>
  );
}
