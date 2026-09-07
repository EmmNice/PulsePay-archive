/** Throwaway: render the redesigned receipts to HTML so they can be looked at. */
import { writeFileSync } from "node:fs";
import {
  bankTransferEmailHtml,
  transferReceivedEmailHtml,
  welcomeEmailHtml,
  customerReference,
} from "../src/email.js";

const OUT = "/projects/sandbox/.kiro/artifacts/screenshots";

writeFileSync(
  `${OUT}/preview-bank-transfer.html`,
  bankTransferEmailHtml({
    firstName: "Godson",
    amount: 45000,
    fee: 25,
    accountName: "Chinaza Blessing Okeke",
    bankName: "Guaranty Trust Bank",
    accountNumber: "0123456789",
    narration: "Rent balance for September",
    newBalance: 128_450.75,
    transactionId: 8920,
    reference: null,
  }),
);

writeFileSync(
  `${OUT}/preview-received.html`,
  transferReceivedEmailHtml({
    firstName: "Godson",
    amount: 12_500,
    senderName: "Adaeze Nwosu",
    note: "For the tickets",
    newBalance: 140_950.75,
    transactionId: 8921,
    reference: "PP-XFER-90218",
  }),
);

writeFileSync(`${OUT}/preview-welcome.html`, welcomeEmailHtml("Godson"));

console.log("reference with no provider ref :", customerReference({ transactionId: 8920 }));
console.log("reference with a provider ref  :", customerReference({ reference: "PP-XFER-90218", transactionId: 8921 }));
console.log("reference with neither         :", customerReference({}));
console.log("written to", OUT);
