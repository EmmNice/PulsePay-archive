const RESEND_API_KEY = process.env.RESEND_API_KEY;
// Use onboarding@resend.dev until a custom domain is verified in Resend dashboard
const FROM = process.env.EMAIL_FROM || "PulsePay <onboarding@resend.dev>";

interface EmailPayload {
  to: string;
  subject: string;
  html: string;
}

export async function sendEmail({ to, subject, html }: EmailPayload): Promise<void> {
  if (!RESEND_API_KEY) {
    console.log(`[email] RESEND_API_KEY not set — skipping send to ${to} (subject: "${subject}")`);
    return;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({ from: FROM, to: [to], subject, html }),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error(`[email] Resend error ${res.status}: ${body}`);
    } else {
      console.log(`[email] Sent "${subject}" → ${to}`);
    }
  } catch (err) {
    console.error("[email] Failed to send email:", err);
  }
}

export function welcomeEmailHtml(firstName: string): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:40px 0;">
    <tr><td align="center">
      <table width="540" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.07);">

        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,#1d4ed8 0%,#3b82f6 100%);padding:40px 48px 32px;text-align:center;">
            <div style="display:inline-flex;align-items:center;gap:10px;background:rgba(255,255,255,0.15);border-radius:12px;padding:10px 20px;">
              <span style="font-size:22px;">⚡</span>
              <span style="color:#ffffff;font-size:22px;font-weight:700;letter-spacing:-0.5px;">PulsePay</span>
            </div>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="padding:48px 48px 32px;">
            <h1 style="margin:0 0 8px;font-size:26px;font-weight:700;color:#111827;">Welcome aboard, ${firstName}! 🎉</h1>
            <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">
              Your PulsePay account is ready. You now have access to Nigeria's smartest digital wallet — pay bills, buy airtime, send money, and save towards your goals.
            </p>

            <!-- Feature list -->
            <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 32px;">
              ${[
                ["⚡", "Airtime & Data", "Instant top-up with up to 5% discount"],
                ["💡", "Pay Utility Bills", "Electricity, cable TV and more"],
                ["💸", "Send Money", "Free transfers to other PulsePay users"],
                ["🐷", "Pulse Vault", "Save towards goals and earn 7% p.a."],
              ].map(([icon, title, desc]) => `
              <tr>
                <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;">
                  <table cellpadding="0" cellspacing="0">
                    <tr>
                      <td style="width:40px;font-size:20px;vertical-align:middle;">${icon}</td>
                      <td style="vertical-align:middle;">
                        <div style="font-size:14px;font-weight:600;color:#111827;">${title}</div>
                        <div style="font-size:13px;color:#9ca3af;">${desc}</div>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>`).join("")}
            </table>

            <!-- CTA -->
            <div style="text-align:center;margin-bottom:32px;">
              <a href="https://pulsepay.app/dashboard" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;letter-spacing:0.2px;">
                Go to my Dashboard →
              </a>
            </div>

            <!-- KYC nudge -->
            <div style="background:#fef9ec;border:1px solid #fde68a;border-radius:10px;padding:16px 20px;margin-bottom:8px;">
              <p style="margin:0;font-size:13px;color:#92400e;line-height:1.5;">
                🔐 <strong>Verify your BVN</strong> to unlock transfers, bank withdrawals, and virtual USD cards. It only takes 2 minutes.
              </p>
            </div>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#f9fafb;padding:24px 48px;border-top:1px solid #f3f4f6;text-align:center;">
            <p style="margin:0;font-size:12px;color:#9ca3af;line-height:1.6;">
              You're receiving this because you signed up for PulsePay.<br>
              Questions? Reply to this email or visit <a href="https://pulsepay.app/support" style="color:#1d4ed8;text-decoration:none;">our support page</a>.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export function passwordResetEmailHtml(firstName: string, resetLink: string): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:40px 0;">
    <tr><td align="center">
      <table width="540" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.07);">
        <tr>
          <td style="background:linear-gradient(135deg,#1d4ed8 0%,#3b82f6 100%);padding:40px 48px 32px;text-align:center;">
            <div style="display:inline-flex;align-items:center;gap:10px;background:rgba(255,255,255,0.15);border-radius:12px;padding:10px 20px;">
              <span style="font-size:22px;">⚡</span>
              <span style="color:#ffffff;font-size:22px;font-weight:700;">PulsePay</span>
            </div>
          </td>
        </tr>
        <tr>
          <td style="padding:48px 48px 40px;">
            <h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#111827;">Reset your password</h1>
            <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">
              Hi ${firstName || "there"}, we received a request to reset your PulsePay password. Click the button below — this link expires in <strong>1 hour</strong>.
            </p>
            <div style="text-align:center;margin:32px 0;">
              <a href="${resetLink}" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
                Reset Password →
              </a>
            </div>
            <p style="margin:0;font-size:13px;color:#9ca3af;line-height:1.6;">
              If you didn't request this, you can safely ignore this email. Your password won't change.
            </p>
          </td>
        </tr>
        <tr>
          <td style="background:#f9fafb;padding:24px 48px;border-top:1px solid #f3f4f6;text-align:center;">
            <p style="margin:0;font-size:12px;color:#9ca3af;">
              Questions? Visit <a href="https://pulsepay.app/support" style="color:#1d4ed8;text-decoration:none;">our support page</a>.
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
