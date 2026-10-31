import type { Express } from "express";

import { db } from "../db";
import { getClientIp } from "../securityTelemetry";
import { authenticateStaffAdmin } from "./staffAdminBridge";
import { recordStaffAudit } from "./staffAudit";
import { createStepUpGate, createStepUpService, dbStepUpStore, registerStepUpRoutes } from "./stepUp";

/** Wires the step-up gate and its two routes into the live app. Call BEFORE registerRoutes. */
export function installStaffStepUp(app: Express): void {
  const service = createStepUpService({
    store: dbStepUpStore(db as any),
    audit: (e) => recordStaffAudit({ actorStaffId: e.staffId, action: e.action, metadata: e.metadata, ipAddress: e.ip ?? null }),
  });

  const authenticate = async (req: any, res: any) => {
    const s = await authenticateStaffAdmin(req, res);
    return s ? { id: s.id, staffId: s.staffId, email: s.email, fullName: s.fullName } : null;
  };

  registerStepUpRoutes(app, { service, authenticate, clientIp: (req) => getClientIp(req) ?? null });
  app.use(createStepUpGate({ service, authenticate }));
}
