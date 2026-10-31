import type { Express } from "express";

import { db } from "../db";
import { isProduction } from "../env";
import { emailDeliverable, sendEmail } from "../email/send";
import { getClientIp } from "../securityTelemetry";
import { staffWebauthnDbStore } from "./staffAccounts";
import { authenticateStaffAdmin } from "./staffAdminBridge";
import { recordStaffAudit } from "./staffAudit";
import { createStaffWebauthnService } from "./staffWebauthn";
import { createStepUpGate, createStepUpService, dbStepUpStore, registerStepUpRoutes } from "./stepUp";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Wires the step-up gate and its two routes into the live app. Call BEFORE registerRoutes. */
export function installStaffStepUp(app: Express): void {
  const webauthn = createStaffWebauthnService({ store: staffWebauthnDbStore });
  const service = createStepUpService({
    store: dbStepUpStore(db as any),
    hasPasskey: (id) => webauthn.hasPasskey(id),
    beginPasskey: (id) => webauthn.beginAuthentication(id),
    completePasskey: (id, response) => webauthn.completeAuthentication(id, response as any),
    async sendCode(staff, code, actionLabel) {
      if (!emailDeliverable()) return false;
      const html = `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
          <h1 style="font-size:20px">PulsePay Staff — confirm an action</h1>
          <p>${escapeHtml(staff.fullName || staff.staffId)} (${escapeHtml(staff.staffId)}), someone signed in as you asked to:</p>
          <p style="font-weight:700">${escapeHtml(actionLabel)}</p>
          <p>Your confirmation code is:</p>
          <div style="font-size:32px;font-weight:800;letter-spacing:8px">${code}</div>
          <p style="color:#888;font-size:12px">Expires in 5 minutes. If this was not you, do not share it and tell your administrator now.</p>
        </div>`;
      const r = await sendEmail({ to: staff.email, subject: `PulsePay Staff confirmation code — ${code}`, html });
      return r.ok;
    },
    exposeDevCode: () => !isProduction,
    audit: (e) => recordStaffAudit({ actorStaffId: e.staffId, action: e.action, metadata: e.metadata, ipAddress: e.ip ?? null }),
  });

  const authenticate = async (req: any, res: any) => {
    const s = await authenticateStaffAdmin(req, res);
    return s ? { id: s.id, staffId: s.staffId, email: s.email, fullName: s.fullName } : null;
  };

  registerStepUpRoutes(app, { service, authenticate, clientIp: (req) => getClientIp(req) ?? null });
  app.use(createStepUpGate({ service, authenticate }));
}
