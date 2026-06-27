import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient, ApiError } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useLocation } from "wouter";

interface UseBillPaymentOptions {
  /** API endpoint to POST to (e.g. "/api/airtime/topup") */
  endpoint: string;
  /** Transform form values before sending to the API */
  transformPayload?: (values: any) => any;
  /** Success message to show in toast */
  successMessage: (values: any) => string;
  /** Called after a successful payment (e.g. to reset form) */
  onSuccess?: (data: any) => void;
}

/**
 * Shared hook for bill payment mutations (airtime, data, electricity, cable).
 * Encapsulates the duplicated pattern of:
 * - Making the API call
 * - Handling duplicate transaction errors (showing modal)
 * - Showing success/error toasts
 * - Invalidating wallet + transaction queries
 */
export function useBillPayment({ endpoint, transformPayload, successMessage, onSuccess }: UseBillPaymentOptions) {
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  const mutation = useMutation({
    mutationFn: async (values: any) => {
      const payload = transformPayload ? transformPayload(values) : values;
      const res = await apiRequest("POST", endpoint, payload);
      return res.json();
    },
    onSuccess: (data: any, variables: any) => {
      toast({
        title: "Success",
        description: successMessage(variables),
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      onSuccess?.(data);
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        return;
      }
      toast({
        title: "Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const closeDuplicateModal = () => setShowDuplicateModal(false);
  const viewHistory = () => {
    setShowDuplicateModal(false);
    navigate("/transactions");
  };

  return {
    mutation,
    showDuplicateModal,
    closeDuplicateModal,
    viewHistory,
  };
}
