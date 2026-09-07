import { LogOut } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { NavGroupList } from "@/components/NavGroupList";
import { SERVICE_GROUPS } from "@/lib/navigation";
import { useAuth } from "@/hooks/use-auth";

/**
 * The Services hub — what PulsePay offers.
 *
 * Deliberately contains no identity card, no security controls and no
 * preferences: those belong to My account, reached from the header avatar. The
 * page this replaced ("More") held both, which is why account settings could be
 * reached two different ways.
 *
 * The "Requests" group is not an exception to that. A correction to the name or
 * date of birth on the account is not a setting a customer changes — it is a
 * request with a review, a waiting period and an outcome, which is the same
 * shape as a limit upgrade or a support case and nothing like a toggle. Personal
 * details still SHOWS those values and links here to change them.
 */
export default function Services() {
  const { logout } = useAuth();

  return (
    <Layout title="Services">
      <div className="mx-auto w-full max-w-lg space-y-5">
        <NavGroupList groups={SERVICE_GROUPS} testIdPrefix="services" />

        <Button
          variant="outline"
          block
          onClick={() => logout()}
          className="text-destructive"
          data-testid="button-logout"
        >
          <LogOut className="h-4 w-4" />
          Sign out
        </Button>

        {/*
          The regulatory point a customer needs is that their money sits with a
          licensed institution — not which one we contract with. Naming the partner
          here put a brand the customer has no relationship with on our own footer.
        */}
        <p className="pb-2 text-center text-caption text-muted-foreground">
          PulsePay · Powered by a licensed financial institution
        </p>
      </div>
    </Layout>
  );
}
