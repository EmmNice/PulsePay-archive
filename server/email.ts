/**
 * Email service wrapper with timeout guards and error handling.
 * Prevents hanging promises from blocking the event loop.
 */

import nodemailer from "nodemailer";

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || "587"),
  secure: process.env.SMTP_SECURE === "true",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

/**
 * Send email with timeout guard.
 * CRITICAL: Never hangs — always completes within 10 seconds.
 * Logs errors but doesn't throw (fire-and-forget).
 */
export async function sendEmailSafe(
  to: string,
  subject: string,
  html: string
): Promise<void> {
  return new Promise<void>((resolve) => {
    // 10-second timeout to prevent event loop blocking
    const timeout = setTimeout(() => {
      console.warn(`[Email] Timeout sending to ${to} — resolving anyway to free event loop`);
      resolve();
    }, 10_000);

    transporter.sendMail({ from: process.env.SMTP_FROM, to, subject, html })
      .then(() => {
        clearTimeout(timeout);
        console.log(`[Email] ✅ Sent to ${to}`);
        resolve();
      })
      .catch((err: any) => {
        clearTimeout(timeout);
        console.error(`[Email] ⚠️ Failed to send to ${to}: ${err.message}`);
        resolve(); // Still resolve to prevent hanging
      });
  });
}

/**
 * Fire-and-forget email (async task queued, doesn't block).
 * Use this in cron jobs to prevent event loop blocking.
 */
export function sendEmailAsync(
  to: string,
  subject: string,
  html: string
): void {
  setImmediate(() => {
    sendEmailSafe(to, subject, html).catch((err) => {
      console.error(`[Email] Async send failed: ${err.message}`);
    });
  });
}
