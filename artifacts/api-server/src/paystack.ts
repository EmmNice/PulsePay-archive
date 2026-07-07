/**
 * Paystack module — re-exports the PaystackAdapter singleton from the Payment
 * Abstraction Layer. Import PaymentService or PaystackAdapter directly from
 * server/payment/ for all new code; this file exists for backward compatibility.
 */

export { PaystackAdapter } from "./payment/adapters/PaystackAdapter";
export { PaymentService as paystackService } from "./payment/PaymentService";
