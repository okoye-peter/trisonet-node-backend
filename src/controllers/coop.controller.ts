import { Request, Response } from "express";
import { asyncHandler } from "../middlewares/asyncHandler";
import { sendSuccess } from "../utils/responseWrapper";
import { CoopService } from "../services/coop.service";

export const getCoopOverview = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.overview((req as any).user);
    sendSuccess(res, 200, "Cooperative overview fetched", data);
});

export const getCoopGuarantorRequests = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.pendingGuarantorRequests((req as any).user);
    sendSuccess(res, 200, "Guarantor requests fetched", data);
});

export const submitCoopMembership = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.submitMembership((req as any).user, req.body);
    sendSuccess(res, 200, "Application saved. Pay the membership fee to send it to your guarantors.", data);
});

export const lookupCoopGuarantor = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.lookupGuarantor((req as any).user, String(req.query.pim ?? ""));
    sendSuccess(res, 200, "Guarantor checked", data);
});

export const addCoopGuarantor = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.addGuarantor((req as any).user, req.body.pim);
    sendSuccess(res, 200, "Guarantor added and asked to confirm", data);
});

export const removeCoopGuarantor = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.removeGuarantor((req as any).user, BigInt(req.params.id as string));
    sendSuccess(res, 200, "Guarantor removed", data);
});

export const acceptCoopGuarantee = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.respondAsGuarantor((req as any).user, BigInt(req.params.id as string), true, req.body.pin);
    sendSuccess(res, 200, "You are now a guarantor for this application", data);
});

export const declineCoopGuarantee = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.respondAsGuarantor((req as any).user, BigInt(req.params.id as string), false, undefined, req.body.reason);
    sendSuccess(res, 200, "Guarantor request declined", data);
});

export const payCoopMembershipFee = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.initiateMembershipFee((req as any).user, req.body.channel);
    sendSuccess(res, 200, "Membership fee payment started", data);
});

export const getCoopPaymentStatus = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.paymentStatus((req as any).user, req.params.reference as string);
    sendSuccess(res, 200, "Payment status fetched", data);
});

export const joinCoopPlan = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.joinPlan((req as any).user, BigInt(req.params.planId as string));
    sendSuccess(res, 200, "You've joined the plan. Add money any time before the saving period ends.", data);
});

export const topUpCoopLock = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.topUpLock((req as any).user, Number(req.body.amount), req.body.channel);
    sendSuccess(res, 200, "Payment started", data);
});

export const leaveCoopPlan = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.leavePlan((req as any).user);
    sendSuccess(res, 200, "You've left the plan. You can join another one.", data);
});

export const lookupCoopReferrer = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.lookupReferrer((req as any).user, String(req.query.pim ?? ""));
    sendSuccess(res, 200, "Referrer checked", data);
});

export const withdrawCoopSavings = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.withdrawSavings((req as any).user, req.body?.pin);
    sendSuccess(res, 200, data.status === "closed" ? "Plan closed" : data.status === "sent"
        ? "Your savings have been sent to your bank account"
        : "Your savings are on their way to your bank account", data);
});

export const requestCoopLoan = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.requestLoan((req as any).user, req.body.guarantorPims);
    sendSuccess(res, 200, "Loan requested. We've asked your guarantors to confirm.", data);
});

export const cancelCoopLoanRequest = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.cancelLoanRequest((req as any).user);
    sendSuccess(res, 200, "Loan request cancelled. Your savings are available again.", data);
});

export const withdrawCoopLoanBalance = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.withdrawLoanBalance((req as any).user, req.body.amount, req.body.pin);
    sendSuccess(res, 200, data.status === "sent" ? "Money sent to your bank account" : "Your withdrawal is being processed", data);
});

export const payCoopLoanRepayment = asyncHandler(async (req: Request, res: Response) => {
    const data = await CoopService.startRepaymentPayment((req as any).user, req.body.amount, req.body.channel);
    sendSuccess(res, 200, "Repayment payment started", data);
});

export const getCoopHistory = asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await CoopService.history((req as any).user, {
        status: (q.status || undefined) as any,
        q: q.q?.trim() || undefined,
        from: q.from || undefined,
        to: q.to || undefined,
        sort: (q.sort as any) || "newest",
        page: q.page ? Number(q.page) : 1,
        limit: q.limit ? Number(q.limit) : 10,
    });
    sendSuccess(res, 200, "Cooperative history fetched", data);
});
