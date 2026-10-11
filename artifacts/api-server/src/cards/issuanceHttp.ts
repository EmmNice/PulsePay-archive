import type { Request, Response, RequestHandler } from "express";
import * as issuance from "./issuance.js";

export type UserIdReader = (req: Request) => string;
export type ResolutionActorReader = (req: Request) => issuance.IssuanceResolutionActor;

export function sendAcceptedIssuance(res: Response, queued: { issuanceId: string } & Record<string, unknown>): Response {
  res.location(`/api/cards/issuances/${encodeURIComponent(String(queued.issuanceId))}`);
  return res.status(202).json(queued);
}

export function ownerIssuanceStatusHandler(getUserId: UserIdReader): RequestHandler {
  return async (req, res) => {
    try {
      const issuanceId = String(req.params.id);
      if (!issuance.isValidIssuanceId(issuanceId)) {
        res.status(400).json({ code: "INVALID_CARD_ISSUANCE_ID", message: "Card issuance ID must be a valid UUID." });
        return;
      }
      const result = await issuance.getIssuanceForOwner(issuanceId, getUserId(req));
      if (!result) {
        res.status(404).json({ code: "CARD_ISSUANCE_NOT_FOUND", message: "Card issuance not found." });
        return;
      }
      res.setHeader("Cache-Control", "private, no-store");
      res.json(result);
    } catch (error) {
      console.error("[CardIssuanceHttp] owner status failed", error);
      res.status(500).json({ message: "Could not load card issuance" });
    }
  };
}

export const issuanceReviewQueueHandler: RequestHandler = async (req, res) => {
  try {
    const attempts = await issuance.issuanceReviewQueue(Number(req.query?.limit ?? 200));
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ count: attempts.length, attempts });
  } catch (error) {
    console.error("[CardIssuanceHttp] review queue failed", error);
    res.status(500).json({ message: "Could not load issuance review queue" });
  }
};

function resolutionError(res: Response, error: unknown): boolean {
  if (!(error instanceof issuance.IssuanceResolutionError)) return false;
  res.status(error.httpStatus).json({ code: error.code, message: error.message });
  return true;
}

export function linkProviderCardHandler(actorFor: ResolutionActorReader): RequestHandler {
  return async (req, res) => {
    try {
      const result = await issuance.linkConfirmedProviderCard({
        issuanceId: String(req.params.issuanceId),
        providerCardId: String(req.body?.providerCardId ?? ""),
        provider: req.body?.provider == null ? undefined : String(req.body.provider),
        reason: String(req.body?.reason ?? ""),
        actor: actorFor(req),
      });
      res.json(result);
    } catch (error) {
      if (!resolutionError(res, error)) {
        console.error("[CardIssuanceHttp] link resolution failed", error);
        res.status(500).json({ message: "Could not resolve card issuance" });
      }
    }
  };
}

export function attestedRefundHandler(actorFor: ResolutionActorReader): RequestHandler {
  return async (req, res) => {
    try {
      const result = await issuance.approveAttestedIssuanceRefund({
        issuanceId: String(req.params.issuanceId),
        providerDidNotIssue: req.body?.providerDidNotIssue === true,
        reason: String(req.body?.reason ?? ""),
        actor: actorFor(req),
      });
      res.json(result);
    } catch (error) {
      if (!resolutionError(res, error)) {
        console.error("[CardIssuanceHttp] refund resolution failed", error);
        res.status(500).json({ message: "Could not resolve card issuance" });
      }
    }
  };
}
