import { Router } from "express";
import { protect } from "../middlewares/auth";
import { isBlocked } from "../middlewares/isBlocked";
import { validate } from "../middlewares/validateRequest";
import { userRateLimiter } from "../middlewares/rateLimiter";
import { AppError } from "../utils/AppError";
import { canUseCoop } from "../utils/coopAccess";
import {
    getCoopOverview, getCoopGuarantorRequests,
    submitCoopMembership,
    payCoopMembershipFee,
    getCoopPaymentStatus,
    joinCoopPlan,
    topUpCoopLock,
    leaveCoopPlan,
    lookupCoopReferrer,
    withdrawCoopSavings,
    requestCoopLoan,
    cancelCoopLoanRequest,
    withdrawCoopLoanBalance,
    payCoopLoanRepayment,
    getCoopHistory,
    lookupCoopGuarantor,
    addCoopGuarantor,
    removeCoopGuarantor,
    acceptCoopGuarantee,
    declineCoopGuarantee,
} from "../controllers/coop.controller";
import { coopMembershipSchema, coopPaymentChannelSchema, coopPaymentReferenceSchema, coopJoinPlanSchema, coopWithdrawSavingsSchema, coopTopUpSchema, coopLoanWithdrawSchema, coopLoanRequestSchema, coopRepayPaymentSchema, coopHistorySchema, coopGuarantorLookupSchema, coopAddGuarantorSchema, coopRemoveGuarantorSchema, coopAcceptGuaranteeSchema, coopDeclineGuaranteeSchema } from "../validations/coop.validation";

// Cooperative savings-lock loan (customer side). Eligibility (adult, activated customer) is checked in CoopService.
const router = Router();

// Each call can create a Paga payment request.
const paymentStartLimiter = userRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    message: "Too many payment attempts. Please try again in a few minutes.",
    keyPrefix: "coop-payment-start",
});

// PIM lookups only ever name the applicant's own referrals; this just stops anyone hammering it.
const guarantorLookupLimiter = userRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 60,
    message: "Too many PIM checks. Please wait a few minutes.",
    keyPrefix: "coop-guarantor-lookup",
});

router.use(protect, isBlocked);
// Only the accounts in COOP_FEATURE_USERS can use it for now (see utils/coopAccess.ts).
router.use((req: any, _res, next) => {
    if (!canUseCoop(req.user)) return next(new AppError("The cooperative isn't available on your account yet.", 404));
    next();
});

router.get("/overview", getCoopOverview);
router.get("/history", validate(coopHistorySchema), getCoopHistory);
router.post("/membership", validate(coopMembershipSchema), submitCoopMembership);
router.get("/referrer/lookup", guarantorLookupLimiter, validate(coopGuarantorLookupSchema), lookupCoopReferrer);
router.get("/guarantors/lookup", guarantorLookupLimiter, validate(coopGuarantorLookupSchema), lookupCoopGuarantor);
router.post("/loan/guarantors", guarantorLookupLimiter, validate(coopAddGuarantorSchema), addCoopGuarantor);
router.delete("/loan/guarantors/:id", validate(coopRemoveGuarantorSchema), removeCoopGuarantor);
router.get("/guarantor-requests", getCoopGuarantorRequests);
router.post("/guarantor-requests/:id/accept", validate(coopAcceptGuaranteeSchema), acceptCoopGuarantee);
router.post("/guarantor-requests/:id/decline", validate(coopDeclineGuaranteeSchema), declineCoopGuarantee);
router.post("/membership/fee", paymentStartLimiter, validate(coopPaymentChannelSchema), payCoopMembershipFee);
router.get("/payments/:reference/status", validate(coopPaymentReferenceSchema), getCoopPaymentStatus);
router.post("/plans/:planId/join", paymentStartLimiter, validate(coopJoinPlanSchema), joinCoopPlan);
router.post("/lock/topup", paymentStartLimiter, validate(coopTopUpSchema), topUpCoopLock);
router.post("/plan/leave", leaveCoopPlan);
// Older clients still call this to drop an unpaid first deposit.
router.post("/lock/cancel-pending", leaveCoopPlan);
router.post("/lock/withdraw", paymentStartLimiter, validate(coopWithdrawSavingsSchema), withdrawCoopSavings);
router.post("/loan/request", guarantorLookupLimiter, validate(coopLoanRequestSchema), requestCoopLoan);
router.post("/loan/cancel", cancelCoopLoanRequest);
router.post("/loan/withdraw", paymentStartLimiter, validate(coopLoanWithdrawSchema), withdrawCoopLoanBalance);
router.post("/loan/repay/pay", paymentStartLimiter, validate(coopRepayPaymentSchema), payCoopLoanRepayment);

export default router;
