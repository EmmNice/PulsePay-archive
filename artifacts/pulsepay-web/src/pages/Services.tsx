import { LogOut } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { NavGroupList } from "@/components/NavGroupList";
import { SERVICE_GROUPS } from "@/lib/navigation";
import { useAuth } from "@/hooks/use-auth";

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

        {}
        <p className="pb-2 text-center text-caption text-muted-foreground">
          PulsePay · Powered by a licensed financial institution
        </p>
      </div>
    </Layout>
  );
}
