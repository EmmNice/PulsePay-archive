import { storage } from "./storage";
import { sendEmail, billPaidEmailHtml } from "./email";
import { checkDuplicateUtilityTx, DUPLICATE_RESPONSE } from "./security";
import { formatAmount, getUserEmailInfo, handleWalletError } from "./utils";

/**
 * Configuration for a bill payment route handler.
 * This eliminates the duplicated pattern across airtime, data, electricity, cable routes.
 */
export interface BillPaymentConfig {
  /** The type to record in the transaction (e.g. "airtime", "data", "electricity", "cable") */
  transactionType: string;
  /** Icon emoji for the email notification */
  emailIcon: string;
  /** Label for the email (e.g. "Airtime", "Data", "Electricity", "Cable TV") */
  emailLabel: string;
  /** Parse and validate request body, return the parsed input */
  parseInput: (body: any) => any;
  /** Compute the amount to debit (may differ from input amount, e.g. airtime 5% discount) */
  getDebitAmount: (input: any) => number;
  /** Get the unique identifier for duplicate detection (e.g. phone number, meter number) */
  getDuplicateKey: (input: any) => string;
  /** Build the transaction description/note */
  buildDescription: (input: any) => string;
  /** Fallback error message */
  fallbackError: string;
}

/**
 * Creates a reusable bill payment route handler.
 * All bill payment routes follow the same pattern:
 * 1. Get userId + wallet
 * 2. Check for duplicate transaction
 * 3. Debit wallet
 * 4. Send email notification
 * 5. Return transaction
 *
 * This factory extracts the ~30 lines duplicated across 4 routes into one function.
 */
export function createBillPaymentHandler(config: BillPaymentConfig) {
  return async (req: any, res: any) => {
    try {
      const userId = req.localUser?.id || req.session?.userId || req.user?.claims?.sub;
      const input = config.parseInput(req.body);
      const amount = config.getDebitAmount(input);

      const wallet = await getOrCreateWallet(userId);

      // Duplicate guard
      if (await checkDuplicateUtilityTx(wallet.id, amount, config.getDuplicateKey(input), config.transactionType)) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }

      const description = config.buildDescription(input);
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(
        wallet.id,
        amount,
        description,
        config.transactionType,
      );

      // Email notification (non-blocking)
      const { email, firstName } = await getUserEmailInfo(userId);
      if (email) {
        sendEmail({
          to: email,
          subject: `${config.emailIcon} ${config.emailLabel} Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({
            firstName: firstName || "there",
            icon: config.emailIcon,
            type: config.emailLabel,
            amount,
            description,
            newBalance: parseFloat(updatedWallet.balance),
          }),
        }).catch(() => {});
      }

      res.status(201).json(transaction);
    } catch (err: any) {
      handleWalletError(res, err, config.fallbackError);
    }
  };
}

/** Helper: get or create wallet for a user */
async function getOrCreateWallet(userId: string) {
  let wallet = await storage.getWallet(userId);
  if (!wallet) {
    wallet = await storage.createWallet(userId);
  }
  return wallet;
}
