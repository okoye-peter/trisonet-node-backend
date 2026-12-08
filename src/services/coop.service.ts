import { prisma, Prisma } from "../config/prisma.js";
import { ROLES, ACCOUNT_STATES, PAGA, WITHDRAWAL_STATUSES } from "../config/constants.js";
import { AppError } from "../utils/AppError.js";
import { pagaLogger } from "../utils/logger.js";
import { toPhpWallClock, fromPhpWallClock } from "../utils/phpClock.js";
import { getSetting } from "./setting.service.js";
import { PagaService } from "./paga.service.js";
import { WithdrawalService } from "./withdrawal.service.js";
import bcrypt from "bcryptjs";
import { employmentDetailSchemas, type EmploymentStatus } from "../validations/coop.validation.js";
import { CommissionLogService } from "./commission_log.service.js";

/**
 * Cooperative savings-lock loan, customer side. Not related to the GKWTH asset loan (loan.service.ts).
 *
 * Flow (the PHP migration 2026_11_25_100000_create_cooperative_loan_tables documents the whole thing):
 *  membership form (optionally naming the member who referred them) -> one-off membership fee via Paga -> active
 *  member as soon as the fee is confirmed; the referrer gets coop_referral_incentive_percent of it in their direct wallet
 *  -> joins one plan (no deposit needed; the saving period starts on joining) -> saves fresh Paga money any time
 *  until the period ends -> matured
 *  -> either withdraws the savings straight to their bank, or requests the loan, naming at least 2 guarantors:
 *     any active cooperative member other than themselves, by PIM ID (loan status awaiting_guarantors)
 *  -> 2 guarantors accept with their PIN: the request goes to admin (pending). The borrower can cancel before then.
 *  -> admin approves (PHP): the loan is sent straight to the member's bank (if Paga refuses, it waits in the
 *     loan's cooperative balance for the member to withdraw)
 *  -> repays in parts by bank transfer or card only (Paga); overdue adds a one-off late fee
 *  -> fully repaid: plan completed, the direct/GKWTH block lifts.
 *     admin rejects: nothing happens to the savings; back to matured (withdraw or request again).
 *
 * Every Paga payment has a coop_payments row whose reference starts with COOP. It is settled exactly once,
 * by whichever arrives first: the webhook, the customer's status poll, or the reconciliation cron.
 *
 * The bank-transfer webhook's signature isn't verified in production yet (see webhook.controller.ts), so
 * a bank-transfer payment is only credited after Paga's status API confirms it. Card webhooks are signed.
 */

export const COOP_REF_PREFIX = "COOP";
const REF_PREFIX = {
    membership_fee: "COOPFEE",
    lock_deposit: "COOPLOCK",
    lock_topup: "COOPTOPUP",
    loan_repayment: "COOPREPAY",
} as const;

type Channel = "bank_transfer" | "card";
type CoopPaymentRow = Prisma.CoopPaymentGetPayload<{}>;

// Reuse an unexpired virtual account rather than asking Paga for a new one every time the customer taps "pay".
const VIRTUAL_ACCOUNT_REUSE_MINUTES = 20;

const MEMBERSHIP_FEE_SETTING = "coop_membership_fee";
// Share of the membership fee paid to the member who referred the applicant (admin setting, percent).
const REFERRAL_INCENTIVE_SETTING = "coop_referral_incentive_percent";
// How many loans one person can guarantee at a time (admin setting).
const GUARANTOR_LIMIT_SETTING = "coop_guarantor_limit";
const DEFAULT_GUARANTOR_LIMIT = 3;
// Guarantors who must accept before a loan request goes to admin; a borrower can name up to MAX_GUARANTORS at once.
export const MIN_GUARANTORS = 2;
const MAX_GUARANTORS = 5;
// Applicants must have been activated at least this long.
const MIN_TENURE_MONTHS = 3;
// A guarantee that counts toward the limit: still being asked, or accepted on a loan that is still alive.
const LIVE_GUARANTOR_STATUSES = ["pending", "accepted"] as ("pending" | "accepted")[];
type LiveLoanStatus = "awaiting_guarantors" | "pending" | "active" | "overdue";
const LIVE_LOAN_STATUSES: LiveLoanStatus[] = ["awaiting_guarantors", "pending", "active", "overdue"];
/** What guaranteeing a loan means, told to the guarantor when they are asked. */
const GUARANTOR_TERMS =
    "You won't have to pay their loan, but if they fall behind on repaying it, withdrawals and transfers from your wallet are paused until they repay.";

// Virtual accounts expire in about 30 minutes; after this long an unpaid payment is marked failed.
const RECONCILE_WINDOW_HOURS = 6;
// failed = never confirmed in time. It is still accepted if Paga confirms it later.
const OPEN_PAYMENT_STATUSES = ["pending", "failed"] as ("pending" | "failed")[];
const isOpenPayment = (status: string) => (OPEN_PAYMENT_STATUSES as string[]).includes(status);

const toNumber = (v: Prisma.Decimal | number | string | null | undefined) => (v === null || v === undefined ? 0 : Number(v));
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface MembershipForm {
    employmentStatus: EmploymentStatus;
    employmentDetails: Record<string, unknown>;
    residentialAddress: string;
    /** PIM ID of the active member who encouraged them to join, if any. */
    referrerPim?: string | null;
}

/**
 * Turns the employment answers into the stored columns: occupation and employer_or_business stay filled in
 * (admin lists show them), and every detail goes into form_data with snake_case keys, which admin shows as labels.
 */
function employmentColumns(status: EmploymentStatus, rawDetails: Record<string, unknown>) {
    const parsed = employmentDetailSchemas[status].safeParse(rawDetails ?? {});
    if (!parsed.success) throw new AppError(parsed.error.issues.map((i) => i.message).join(", "), 400);
    const d = parsed.data as Record<string, string | number | null | undefined>;

    const summary: Record<EmploymentStatus, { occupation: string; employer: string | null }> = {
        employed: { occupation: String(d.jobTitle), employer: String(d.employerName) },
        self_employed: { occupation: `Business owner: ${d.natureOfBusiness}`, employer: String(d.businessName) },
        student: { occupation: `Student: ${d.courseOfStudy}`, employer: String(d.institution) },
        unemployed: { occupation: "Unemployed", employer: null },
        retired: { occupation: `Retired: ${d.previousOccupation}`, employer: (d.formerEmployer as string | null) ?? null },
    };

    const formData: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(d)) {
        if (value === null || value === undefined || value === "") continue;
        formData[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = value;
    }
    return {
        employmentStatus: status,
        occupation: summary[status].occupation.slice(0, 255),
        employerOrBusiness: summary[status].employer?.slice(0, 255) || null,
        formData,
    };
}

/**
 * When the account was activated, as a real instant. activated_at is PHP wall-clock time. Accounts activated
 * before that column was filled in have none, so their sign-up date stands in (they were activated after it).
 */
function activationDate(user: any): Date | null {
    const wall = user?.activatedAt ?? user?.createdAt;
    return wall ? fromPhpWallClock(new Date(wall)) : null;
}

/** The day this account has been activated for MIN_TENURE_MONTHS, or null if it has no dates at all. */
function tenureDate(user: any): Date | null {
    const activated = activationDate(user);
    if (!activated) return null;
    const date = new Date(activated);
    date.setMonth(date.getMonth() + MIN_TENURE_MONTHS);
    return date;
}

const formatDay = (d: Date) => d.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Lagos" });

function hasTenure(user: any) {
    const date = tenureDate(user);
    return !!date && date.getTime() <= Date.now();
}

/** "PIM/12345678", "pim12345678" or "12345678" -> "PIM/12345678"; null if it isn't a PIM ID. */
export function normalizePim(input: string): string | null {
    const match = String(input ?? "").replace(/\s+/g, "").toUpperCase().match(/^(?:PIM\/?)?(\d{8})$/);
    return match ? `PIM/${match[1]}` : null;
}

/**
 * Why `guarantor` can't guarantee a loan for `borrowerId`, or null if they can. Guarantors must be active
 * cooperative members (anyone in the cooperative, not only the borrower's referrals). A PIM ID that isn't a
 * member's gets a reply that doesn't name its owner, so the lookup can't be used to find out who owns a PIM ID.
 */
async function guarantorProblem(guarantor: any, borrowerId: bigint): Promise<string | null> {
    if (!guarantor) return "No account has this PIM ID.";
    if (BigInt(guarantor.id) === borrowerId) return "You can't be your own guarantor.";
    const membership = await prisma.coopMembership.findUnique({ where: { userId: BigInt(guarantor.id) }, select: { status: true } });
    if (membership?.status !== "active") return "This PIM ID doesn't belong to a cooperative member. Your guarantors must be cooperative members.";
    if (Number(guarantor.accountState) !== ACCOUNT_STATES.ACTIVE) return `${guarantor.name}'s account is suspended.`;
    return null;
}

async function guarantorLimit(): Promise<number> {
    const value = Number(await getSetting(GUARANTOR_LIMIT_SETTING));
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_GUARANTOR_LIMIT;
}

/** How many loans this person is guaranteeing now (asked or accepted, loan still alive), other than `exceptLoanId`. */
async function liveGuaranteeCount(db: Prisma.TransactionClient | typeof prisma, guarantorId: bigint, exceptLoanId?: bigint) {
    return db.coopLoanGuarantor.count({
        where: {
            guarantorId,
            status: { in: LIVE_GUARANTOR_STATUSES },
            loan: { status: { in: LIVE_LOAN_STATUSES } },
            ...(exceptLoanId ? { loanId: { not: exceptLoanId } } : {}),
        },
    });
}

/** Why this user can't use the cooperative, or null if they can. Adult, activated customer accounts only. */
export function ineligibilityReason(user: any): string | null {
    if (!user) return "Please log in.";
    if (Number(user.role) !== ROLES.CUSTOMER || user.isInfant) {
        return "The cooperative is only available to adult customer accounts.";
    }
    if (Number(user.accountState) !== ACCOUNT_STATES.ACTIVE) {
        return "Your account is suspended.";
    }
    if (!user.status) {
        return "Activate your account to join the cooperative.";
    }
    if (!hasTenure(user)) {
        const from = tenureDate(user);
        return `The cooperative opens to accounts activated at least ${MIN_TENURE_MONTHS} months ago.${from ? ` You can apply from ${formatDay(from)}.` : ""}`;
    }
    return null;
}

function assertEligible(user: any) {
    const reason = ineligibilityReason(user);
    if (reason) throw new AppError(reason, 403);
}

async function membershipFee(): Promise<number> {
    return round2(Number((await getSetting(MEMBERSHIP_FEE_SETTING)) ?? 0));
}

type GuarantorView = { id: bigint; name: string; pimId: string | null; status: string; declineReason: string | null; respondedAt: Date | null };

function serializeMembership(m: Prisma.CoopMembershipGetPayload<{}> | null, referrer: { name: string; pimId: string | null } | null = null) {
    if (!m) return null;
    return {
        id: m.id,
        status: m.status,
        referrer,
        occupation: m.occupation,
        employerOrBusiness: m.employerOrBusiness,
        employmentStatus: m.employmentStatus,
        // Saved as snake_case in form_data; sent back camelCase so the form can be refilled.
        employmentDetails: Object.fromEntries(Object.entries((m.formData as Record<string, unknown> | null) ?? {})
            .map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v])),
        residentialAddress: m.residentialAddress,
        rejectionReason: m.rejectionReason,
        reviewedAt: m.reviewedAt,
        feeAmount: m.feeAmount === null ? null : toNumber(m.feeAmount),
        feePaidAt: m.feePaidAt,
        submittedAt: m.updatedAt,
    };
}

/** Today's date in Lagos, "YYYY-MM-DD". Registration dates are Lagos dates. */
const lagosToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
/** A DATE column comes back as UTC midnight of that day. */
const dateOnly = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const nairaText = (n: number) => `₦${n.toLocaleString("en-NG")}`;
/** Smallest saving payment (savingsAmount in coop.validation.ts). */
const MIN_SAVINGS_PAYMENT = 100;

type PlanRow = Prisma.CoopLoanPlanGetPayload<{}>;

/** Fixed-loan plan (client rule 2026-12-08): save savingsPercent of loanAmount in full to qualify. */
function requiredSavingsFor(p: { loanAmount: Prisma.Decimal | null; savingsPercent: Prisma.Decimal | null }) {
    if (p.loanAmount === null || p.savingsPercent === null) return null;
    return round2((toNumber(p.loanAmount) * toNumber(p.savingsPercent)) / 100);
}

function registrationState(p: PlanRow, today = lagosToday()): "upcoming" | "open" | "closed" {
    const opens = dateOnly(p.registrationOpensOn);
    const closes = dateOnly(p.registrationClosesOn);
    if (opens && opens > today) return "upcoming";
    if (closes && closes < today) return "closed";
    return "open";
}

function serializePlan(p: PlanRow) {
    return {
        id: p.id,
        name: p.name,
        description: p.description,
        lockDurationDays: p.lockDurationDays,
        loanMultiplier: toNumber(p.loanMultiplier),
        loanAmount: toNumber(p.loanAmount),
        savingsPercent: toNumber(p.savingsPercent),
        requiredSavings: requiredSavingsFor(p) ?? 0,
        repaymentDurationDays: p.repaymentDurationDays,
        lateFeePercent: toNumber(p.lateFeePercent),
        registrationOpensOn: dateOnly(p.registrationOpensOn),
        registrationClosesOn: dateOnly(p.registrationClosesOn),
        registrationState: registrationState(p),
    };
}

type LockRow = Prisma.CoopSavingsLockGetPayload<{}>;

function serializeLock(l: LockRow | null) {
    if (!l) return null;
    return {
        id: l.id,
        planId: l.planId,
        planName: l.planName,
        status: l.status,
        lockAmount: toNumber(l.lockAmount),
        lockDurationDays: l.lockDurationDays,
        loanMultiplier: toNumber(l.loanMultiplier),
        loanAmount: toNumber(l.loanAmount),
        // Fixed-loan plans only (null on older "x savings" plans): the loan on offer, and what must be saved for it.
        targetLoanAmount: l.targetLoanAmount === null ? null : toNumber(l.targetLoanAmount),
        savingsPercent: l.savingsPercent === null ? null : toNumber(l.savingsPercent),
        requiredSavings: l.requiredSavings === null ? null : toNumber(l.requiredSavings),
        /** Saved enough for the loan (always true on older plans that saved anything). */
        qualifies: l.requiredSavings === null ? toNumber(l.lockAmount) > 0 : toNumber(l.lockAmount) + 0.005 >= toNumber(l.requiredSavings),
        repaymentDurationDays: l.repaymentDurationDays,
        lateFeePercent: toNumber(l.lateFeePercent),
        // stored as Lagos wall-clock time; sent as real instants so the browser can count down
        lockedAt: l.lockedAt ? fromPhpWallClock(l.lockedAt) : null,
        maturesAt: l.maturesAt ? fromPhpWallClock(l.maturesAt) : null,
        withdrawnAt: l.withdrawnAt ? fromPhpWallClock(l.withdrawnAt) : null,
        closedAt: l.closedAt ? fromPhpWallClock(l.closedAt) : null,
        createdAt: l.createdAt,
    };
}

type LoanRow = Prisma.CoopLoanGetPayload<{}>;

function serializeLoan(l: LoanRow | null, guarantors: GuarantorView[] = []) {
    if (!l) return null;
    const totalDue = round2(toNumber(l.amount) + toNumber(l.lateFeeAmount));
    return {
        id: l.id,
        status: l.status,
        amount: toNumber(l.amount),
        lateFeePercent: toNumber(l.lateFeePercent),
        lateFeeAmount: toNumber(l.lateFeeAmount),
        amountRepaid: toNumber(l.amountRepaid),
        totalDue,
        outstanding: Math.max(0, round2(totalDue - toNumber(l.amountRepaid))),
        balance: toNumber(l.balance),
        rejectionReason: l.rejectionReason,
        guarantors,
        acceptedGuarantors: guarantors.filter((g) => g.status === "accepted").length,
        requestedAt: l.createdAt,
        disbursedAt: l.disbursedAt ? fromPhpWallClock(l.disbursedAt) : null,
        dueAt: l.dueAt ? fromPhpWallClock(l.dueAt) : null,
        repaidAt: l.repaidAt ? fromPhpWallClock(l.repaidAt) : null,
        lateFeeAppliedAt: l.lateFeeAppliedAt ? fromPhpWallClock(l.lateFeeAppliedAt) : null,
    };
}

const MIN_REPAYMENT = 100;

/**
 * Applies money to a loan. Locks the loan row first, so repayments arriving together (wallet + webhook)
 * can't double-count. Anything above what's owed goes to the loan's cooperative balance (withdrawable),
 * so the member never loses an overpayment. Returns null if the loan isn't owing any more.
 */
async function applyRepayment(
    tx: Prisma.TransactionClient,
    loanId: bigint,
    amount: number,
    method: "wallet" | "coop_balance" | "bank_transfer" | "card",
    paymentId: bigint | null
) {
    await tx.$queryRaw`SELECT id FROM coop_loans WHERE id = ${loanId} FOR UPDATE`;
    const loan = await tx.coopLoan.findUnique({ where: { id: loanId } });
    if (!loan || (loan.status !== "active" && loan.status !== "overdue")) return null;

    const totalDue = round2(toNumber(loan.amount) + toNumber(loan.lateFeeAmount));
    const outstanding = round2(totalDue - toNumber(loan.amountRepaid));
    const applied = Math.min(round2(amount), outstanding);
    const excess = round2(amount - applied);
    const newRepaid = round2(toNumber(loan.amountRepaid) + applied);
    const fullyRepaid = newRepaid + 0.005 >= totalDue;
    const now = toPhpWallClock();

    await tx.coopLoan.update({
        where: { id: loan.id },
        data: {
            amountRepaid: newRepaid,
            ...(fullyRepaid ? { status: "repaid", repaidAt: now } : {}),
            ...(excess > 0 ? { balance: { increment: excess } } : {}),
        },
    });
    await tx.coopLoanRepayment.create({ data: { loanId: loan.id, userId: loan.userId, amount: applied, method, paymentId } });

    if (fullyRepaid) {
        await tx.coopSavingsLock.updateMany({
            where: { id: loan.lockId, status: "loan_active" },
            data: { status: "completed", openUserId: null, closedAt: now },
        });
        await notify(tx, loan.userId, "Cooperative loan fully repaid",
            "You have fully repaid your cooperative loan. Withdrawals and transfers from your wallet and GKWTH are available again, and you can join a new plan.");
    } else {
        await notify(tx, loan.userId, "Cooperative loan repayment received",
            `We received ₦${applied.toLocaleString("en-NG")}. You have ₦${round2(outstanding - applied).toLocaleString("en-NG")} left to repay.`);
    }
    return { applied, excess, fullyRepaid, outstanding: round2(outstanding - applied) };
}

// Bank payouts of the cooperative balance. Their with_drawals row carries this reference prefix.
const LOAN_WITHDRAWAL_PREFIX = "COOPLOANWD";

// Plans that are over: loan repaid, savings taken back, or deposit never paid.
const PAST_LOCK_STATUSES: ("completed" | "withdrawn" | "abandoned")[] = ["completed", "withdrawn", "abandoned"];

export interface HistoryQuery {
    status?: "completed" | "withdrawn" | "abandoned" | undefined;
    q?: string | undefined;
    from?: string | undefined; // YYYY-MM-DD (Lagos)
    to?: string | undefined;   // YYYY-MM-DD (Lagos), inclusive
    sort?: "newest" | "oldest" | undefined;
    page?: number | undefined;
    limit?: number | undefined;
}

const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);

async function notify(tx: Prisma.TransactionClient, userId: bigint, title: string, body: string) {
    const notification = await tx.notification.create({ data: { title, body } });
    await tx.notificationUser.create({ data: { userId, notificationId: notification.id } });
}

/** What the card checkout is asked to charge: the base amount plus Paga's fee, which the payer covers. */
function cardChargeAmount(baseAmount: number) {
    return round2(baseAmount + new PagaService().calculateCharge(baseAmount));
}

/** The borrower's current guarantors on a loan (not those removed or released), with their names and PIM IDs. */
async function loanGuarantors(loanId: bigint): Promise<GuarantorView[]> {
    const rows = await prisma.coopLoanGuarantor.findMany({
        where: { loanId, status: { in: ["pending", "accepted", "declined"] } },
        orderBy: { id: "asc" },
    });
    const people = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.guarantorId) } }, select: { id: true, name: true, pimId: true } });
    return rows.map((r) => {
        const person = people.find((p) => p.id === r.guarantorId);
        return { id: r.id, name: person?.name ?? "Unknown", pimId: person?.pimId ?? null, status: r.status, declineReason: r.declineReason, respondedAt: r.respondedAt };
    });
}

/**
 * Pays the referral incentive when a membership fee is confirmed: coop_referral_incentive_percent of the fee, to
 * the direct wallet of the active member the applicant named. Dollar wallets (non-Nigerian members) get it
 * converted at commission_price. Skipped (and logged why) if there's no referrer, the setting is 0, or the
 * referrer is no longer an active member. Runs inside the settlement transaction, so it's paid exactly once.
 */
async function payReferralIncentive(tx: Prisma.TransactionClient, membershipId: bigint, applicantId: bigint, fee: number, reference: string) {
    const membership = await tx.coopMembership.findUnique({ where: { id: membershipId } });
    if (!membership?.referredBy || membership.referralIncentivePaidAt) return;
    const referrerId = membership.referredBy;
    const base = { tx, recipientId: referrerId, sourceUserId: applicantId, type: "coop_referral" as const, reference, processedVia: "coop_membership_fee", walletType: "direct" as const };

    const percent = Number(await getSetting(REFERRAL_INCENTIVE_SETTING));
    if (!Number.isFinite(percent) || percent <= 0) {
        await CommissionLogService.log({ ...base, status: "skipped", reason: "coop_referral_incentive_percent is 0" });
        return;
    }
    const referrerMembership = await tx.coopMembership.findUnique({ where: { userId: referrerId }, select: { status: true } });
    const referrer = await tx.user.findUnique({ where: { id: referrerId }, select: { name: true, country: true } });
    const wallet = await tx.wallet.findFirst({ where: { userId: referrerId, type: "direct" } });
    if (referrerMembership?.status !== "active" || !referrer || !wallet) {
        await CommissionLogService.log({ ...base, status: "skipped", reason: "Referrer is no longer an active cooperative member, or has no direct wallet" });
        return;
    }

    const naira = round2((fee * Math.min(percent, 100)) / 100);
    let credit = naira;
    const country = String(referrer.country ?? "").toLowerCase();
    if (country !== "" && country !== "nigeria") {
        const price = Number((await tx.setting.findUnique({ where: { key: "commission_price" } }))?.value ?? 0);
        if (!(price > 0)) {
            await CommissionLogService.log({ ...base, status: "failed", amount: naira, reason: "Dollar wallet but commission_price isn't set" });
            return;
        }
        credit = Math.round((naira / price) * 10000) / 10000;
    }
    if (credit <= 0) return;

    await tx.wallet.update({ where: { id: wallet.id }, data: { amount: { increment: credit } } });
    await tx.coopMembership.update({ where: { id: membershipId }, data: { referralIncentiveAmount: naira, referralIncentivePaidAt: toPhpWallClock() } });
    await CommissionLogService.success({ ...base, amount: credit, reason: `${percent}% of a ₦${fee.toLocaleString("en-NG")} cooperative membership fee`, metadata: { membershipId: membershipId.toString(), nairaAmount: naira } });
    const applicant = await tx.user.findUnique({ where: { id: applicantId }, select: { name: true } });
    await notify(tx, referrerId, "Cooperative referral reward",
        `${applicant?.name ?? "Someone you encouraged"} joined the cooperative and named you as their referrer. ` +
        `₦${naira.toLocaleString("en-NG")}${credit !== naira ? ` ($${credit})` : ""} has been added to your direct wallet.`);
}

/** One deposit into a savings plan. channel: how it was paid; status pending = Paga hasn't confirmed it yet. */
function serializeDeposit(d: CoopPaymentRow) {
    const amount = toNumber(d.amount);
    // What the partner was asked to pay on top of their savings: Paga's card fee, or whatever the
    // virtual account added for a bank transfer.
    const init = (d.payload as any)?.init;
    const asked = Number(d.channel === "card" ? init?.chargeAmount : init?.accountDetail?.amount);
    const processingFee = Number.isFinite(asked) && asked > amount ? round2(asked - amount) : 0;
    const totalPaid = d.status === "paid" && d.amountReceived !== null ? toNumber(d.amountReceived) : round2(amount + processingFee);
    return {
        id: d.id,
        amount,
        processingFee,
        totalPaid,
        type: d.purpose === "lock_topup" ? "topup" : "deposit",
        channel: d.channel,
        status: d.status === "paid" ? "paid" : "pending",
        reference: d.reference,
        paidAt: d.paidAt ? fromPhpWallClock(d.paidAt) : null,
        createdAt: d.createdAt,
    };
}

// Bank payouts of matured savings. Their with_drawals row carries this reference prefix.
const SAVINGS_WITHDRAWAL_PREFIX = "COOPSAVINGS";

export class CoopService {
    /** Requests waiting for this user's answer as a guarantor. The dashboard shows them in a popup after login. */
    static async pendingGuarantorRequests(user: any) {
        return (await this.guarantorDashboard(BigInt(user.id))).requests;
    }

    /** Everything the Cooperative page needs in one call. */
    static async overview(user: any) {
        const reason = ineligibilityReason(user);
        const [membership, fee, limit, asGuarantor] = await Promise.all([
            prisma.coopMembership.findUnique({ where: { userId: BigInt(user.id) } }),
            membershipFee(),
            guarantorLimit(),
            // Shown whether or not this user is a member themselves.
            this.guarantorDashboard(BigInt(user.id)),
        ]);
        const userId = BigInt(user.id);
        const isMember = membership?.status === "active";
        // Past plans are loaded separately and paginated (history()); here we only say whether there are any.
        const [plans, openLock, pastPlanCount] = isMember
            ? await Promise.all([
                // Joinable now or later: fixed-loan plans whose registration hasn't closed. Upcoming ones show their opening date.
                prisma.coopLoanPlan.findMany({
                    where: {
                        isActive: true, deletedAt: null, loanAmount: { not: null }, savingsPercent: { not: null },
                        OR: [{ registrationClosesOn: null }, { registrationClosesOn: { gte: new Date(`${lagosToday()}T00:00:00Z`) } }],
                    },
                    orderBy: [{ lockDurationDays: "asc" }, { loanAmount: "asc" }],
                }),
                prisma.coopSavingsLock.findUnique({ where: { openUserId: userId } }),
                prisma.coopSavingsLock.count({ where: { userId, status: { in: PAST_LOCK_STATUSES } } }),
            ])
            : [[], null, 0];

        // The open lock's latest loan request (and, after a rejection, its reason). With no open plan: a finished
        // loan that still has money in its cooperative balance, so the member can still withdraw it.
        const loan = openLock
            ? await prisma.coopLoan.findFirst({ where: { lockId: openLock.id }, orderBy: { id: "desc" } })
            : isMember
                ? await prisma.coopLoan.findFirst({ where: { userId, balance: { gt: 0 } }, orderBy: { id: "desc" } })
                : null;
        const guarantors = loan ? await loanGuarantors(loan.id) : [];
        const referrer = membership?.referredBy
            ? await prisma.user.findUnique({ where: { id: membership.referredBy }, select: { name: true, pimId: true } })
            : null;
        const repayments = loan
            ? await prisma.coopLoanRepayment.findMany({ where: { loanId: loan.id }, orderBy: { id: "desc" }, take: 20 })
            : [];
        const pendingBankPayouts = loan
            ? await prisma.withDrawal.count({
                where: { userId, reference: { startsWith: `${LOAN_WITHDRAWAL_PREFIX}-${loan.id}-` }, isPaid: WITHDRAWAL_STATUSES.PENDING },
            })
            : 0;

        // Every deposit into the open plan, plus any still being confirmed by Paga (shown as such).
        const deposits = openLock
            ? await prisma.coopPayment.findMany({
                where: {
                    lockId: openLock.id,
                    purpose: { in: ["lock_deposit", "lock_topup"] },
                    OR: [{ status: "paid" }, { status: "pending", createdAt: { gte: new Date(Date.now() - RECONCILE_WINDOW_HOURS * 3_600_000) } }],
                },
                orderBy: { id: "desc" },
                take: 200,
            })
            : [];

        return {
            eligible: reason === null,
            ineligibleReason: reason,
            membershipFee: fee,
            membership: serializeMembership(membership, referrer),
            guarantorRules: {
                min: MIN_GUARANTORS,
                max: MAX_GUARANTORS,
                limitPerGuarantor: limit,
            },
            guarantorRequests: asGuarantor.requests,
            guaranteeing: asGuarantor.guaranteeing,
            plans: plans.map(serializePlan),
            openLock: serializeLock(openLock),
            deposits: deposits.map(serializeDeposit),
            loan: serializeLoan(loan, guarantors),
            repayments: repayments.map((r) => ({ id: r.id, amount: toNumber(r.amount), method: r.method, createdAt: r.createdAt })),
            pendingBankPayouts,
            hasBankDetails: !!(user.bank && user.accountNumber),
            bankName: user.bank ?? null,
            accountNumberLast4: user.accountNumber ? String(user.accountNumber).slice(-4) : null,
            pastPlanCount,
        };
    }

    /**
     * The member's finished plans, filtered and paginated on the server so it stays quick however many there are.
     * Filters: status, plan name search, joined-date range (Lagos dates, inclusive), sort. Each plan comes with its
     * loan requests and their repayments. `summary` covers all finished plans; `counts` feed the status chips.
     */
    static async history(user: any, query: HistoryQuery) {
        const userId = BigInt(user.id);
        const page = Math.max(1, query.page ?? 1);
        const limit = Math.min(50, Math.max(1, query.limit ?? 10));

        const where: Prisma.CoopSavingsLockWhereInput = {
            userId,
            status: query.status ? query.status : { in: PAST_LOCK_STATUSES },
            ...(query.q ? { planName: { contains: query.q } } : {}),
            ...(query.from || query.to
                ? {
                    createdAt: {
                        // createdAt is a real UTC instant; the dates are Lagos calendar days (UTC+1, no DST)
                        ...(query.from ? { gte: new Date(`${query.from}T00:00:00+01:00`) } : {}),
                        ...(query.to ? { lt: new Date(new Date(`${query.to}T00:00:00+01:00`).getTime() + 86_400_000) } : {}),
                    },
                }
                : {}),
        };

        const allPast = { userId, status: { in: PAST_LOCK_STATUSES } };
        const [total, rows, byStatus, loanTotals, withdrawnTotal] = await Promise.all([
            prisma.coopSavingsLock.count({ where }),
            prisma.coopSavingsLock.findMany({
                where,
                orderBy: { id: query.sort === "oldest" ? "asc" : "desc" },
                skip: (page - 1) * limit,
                take: limit,
                include: {
                    loans: { orderBy: { id: "asc" }, include: { repayments: { orderBy: { id: "asc" } } } },
                    payments: { where: { status: "paid", purpose: { in: ["lock_deposit", "lock_topup"] } }, orderBy: { id: "asc" } },
                },
            }),
            prisma.coopSavingsLock.groupBy({ by: ["status"], where: allPast, _count: { _all: true } }),
            prisma.coopLoan.aggregate({
                where: { userId, status: { in: ["repaid", "active", "overdue"] }, lock: { status: { in: PAST_LOCK_STATUSES } } },
                _sum: { amount: true, amountRepaid: true, lateFeeAmount: true },
            }),
            prisma.coopSavingsLock.aggregate({ where: { userId, status: "withdrawn" }, _sum: { lockAmount: true } }),
        ]);

        const counts: Record<string, number> = {};
        let all = 0;
        for (const g of byStatus) {
            counts[g.status] = g._count._all;
            all += g._count._all;
        }
        counts.all = all;

        return {
            items: rows.map((l) => ({
                ...serializeLock(l),
                deposits: l.payments.map(serializeDeposit),
                loans: l.loans.map((loan) => ({
                    ...serializeLoan(loan),
                    repayments: loan.repayments.map((r) => ({ id: r.id, amount: toNumber(r.amount), method: r.method, createdAt: r.createdAt })),
                })),
            })),
            meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            counts,
            summary: {
                plansFinished: counts.completed ?? 0,
                totalBorrowed: toNumber(loanTotals._sum.amount),
                totalRepaid: toNumber(loanTotals._sum.amountRepaid),
                totalLateFees: toNumber(loanTotals._sum.lateFeeAmount),
                savingsWithdrawn: toNumber(withdrawnTotal._sum.lockAmount),
            },
        };
    }

    /**
     * Checks the PIM IDs a borrower typed and returns the people behind them. Throws on the first problem:
     * a bad PIM, a repeat, too few or too many, someone who can't guarantee, or someone at the guarantee limit.
     */
    private static async validateGuarantorPims(borrowerId: bigint, pims: string[]) {
        const normalized = pims.map((pim) => {
            const n = normalizePim(pim);
            if (!n) throw new AppError(`"${pim}" isn't a valid PIM ID. It looks like PIM/12345678.`, 400);
            return n;
        });
        const unique = [...new Set(normalized)];
        if (unique.length !== normalized.length) throw new AppError("You entered the same guarantor twice.", 400);
        if (unique.length < MIN_GUARANTORS) throw new AppError(`Add at least ${MIN_GUARANTORS} guarantors.`, 400);
        if (unique.length > MAX_GUARANTORS) throw new AppError(`You can add up to ${MAX_GUARANTORS} guarantors.`, 400);

        const people = await prisma.user.findMany({ where: { pimId: { in: unique } } });
        const ordered = [];
        for (const pim of unique) {
            ordered.push(await this.checkGuarantor(borrowerId, people.find((u) => String(u.pimId).toUpperCase() === pim), pim));
        }
        return ordered;
    }

    /** Throws if this person can't guarantee a loan for `borrowerId` right now; returns them otherwise. */
    private static async checkGuarantor(borrowerId: bigint, person: any, pim: string, exceptLoanId?: bigint) {
        const problem = await guarantorProblem(person, borrowerId);
        if (problem) throw new AppError(`${pim}: ${problem}`, 400);
        const limit = await guarantorLimit();
        if ((await liveGuaranteeCount(prisma, BigInt(person.id), exceptLoanId)) >= limit) {
            throw new AppError(`${person.name} is already guaranteeing ${limit} loans, the most allowed. Choose someone else.`, 400);
        }
        return person;
    }

    /**
     * Checks one PIM ID while the borrower types it, so they see the guarantor's name before submitting.
     * Only cooperative members are ever named.
     */
    static async lookupGuarantor(user: any, pim: string) {
        assertEligible(user);
        const userId = BigInt(user.id);
        const normalized = normalizePim(pim);
        if (!normalized) return { pimId: pim, ok: false, name: null, reason: "That isn't a valid PIM ID. It looks like PIM/12345678." };

        const person = await prisma.user.findUnique({ where: { pimId: normalized } });
        const problem = await guarantorProblem(person, userId);
        const isMember = !!person && !problem?.includes("doesn't belong to a cooperative member") && BigInt(person.id) !== userId;
        const name = isMember ? person!.name : null;
        if (problem) return { pimId: normalized, ok: false, name, reason: problem };

        const limit = await guarantorLimit();
        const openLoan = await prisma.coopLoan.findFirst({ where: { userId, status: "awaiting_guarantors" }, select: { id: true } });
        if ((await liveGuaranteeCount(prisma, BigInt(person!.id), openLoan?.id)) >= limit) {
            return { pimId: normalized, ok: false, name, reason: `${name} is already guaranteeing ${limit} loans, the most allowed.` };
        }
        return { pimId: normalized, ok: true, name, reason: null };
    }

    /**
     * The member a PIM ID belongs to, if they can be named as the applicant's referrer: an active cooperative
     * member other than the applicant. Non-members aren't named, so this can't be used to look up who owns a PIM ID.
     */
    private static async referrerProblem(applicantId: bigint, pim: string) {
        const normalized = normalizePim(pim);
        if (!normalized) return { person: null, normalized: pim, reason: "That isn't a valid PIM ID. It looks like PIM/12345678." };
        const person = await prisma.user.findUnique({ where: { pimId: normalized }, select: { id: true, name: true, accountState: true } });
        if (!person) return { person: null, normalized, reason: "No account has this PIM ID." };
        if (person.id === applicantId) return { person: null, normalized, reason: "You can't name yourself." };
        const membership = await prisma.coopMembership.findUnique({ where: { userId: person.id }, select: { status: true } });
        if (membership?.status !== "active") return { person: null, normalized, reason: "This PIM ID doesn't belong to a cooperative member." };
        return { person, normalized, reason: null };
    }

    /** Checks the referrer's PIM ID while the applicant types it, so they see the name before submitting. */
    static async lookupReferrer(user: any, pim: string) {
        assertEligible(user);
        const { person, normalized, reason } = await this.referrerProblem(BigInt(user.id), pim);
        return { pimId: normalized, ok: !reason, name: person?.name ?? null, reason };
    }

    /**
     * Saves the membership form (status awaiting_payment). The fee is paid next; once it's confirmed they are a
     * member. Before paying, the applicant can change the form by submitting again.
     * After a rejection, submitting again starts a new application, which needs a new fee.
     */
    static async submitMembership(user: any, form: MembershipForm) {
        assertEligible(user);
        const userId = BigInt(user.id);

        const existing = await prisma.coopMembership.findUnique({ where: { userId } });
        if (existing && existing.status !== "awaiting_payment" && existing.status !== "rejected") {
            throw new AppError(existing.status === "active"
                ? "You are already a cooperative member."
                : "Your application has been paid for and can't be changed now.", 400);
        }

        let referredBy: bigint | null = null;
        if (form.referrerPim?.trim()) {
            const { person, normalized, reason } = await this.referrerProblem(userId, form.referrerPim);
            if (reason) throw new AppError(`Referrer ${normalized}: ${reason}`, 400);
            referredBy = person!.id;
        }

        const data = {
            ...employmentColumns(form.employmentStatus, form.employmentDetails),
            referredBy,
            // No longer asked; cleared so an old figure isn't shown against new answers.
            monthlyIncome: null,
            residentialAddress: form.residentialAddress.trim(),
        };

        let membershipId: bigint;
        try {
            membershipId = await prisma.$transaction(async (tx) => {
                let id: bigint;
                if (!existing) {
                    id = (await tx.coopMembership.create({ data: { ...data, userId } })).id;
                } else {
                    // Conditional on the status we read, so it can't undo a payment or review that lands at the same moment.
                    const { count } = await tx.coopMembership.updateMany({
                        where: { id: existing.id, status: existing.status },
                        data: {
                            ...data, status: "awaiting_payment", rejectionReason: null, reviewedBy: null, reviewedAt: null,
                            feeAmount: null, feePaidAt: null,
                        },
                    });
                    if (!count) throw new AppError("Your application just changed. Refresh the page.", 409);
                    id = existing.id;
                }
                return id;
            });
        } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
                throw new AppError("You have already submitted an application. Refresh the page.", 409);
            }
            throw e;
        }

        const membership = await prisma.coopMembership.findUnique({ where: { id: membershipId } });
        const referrer = membership?.referredBy
            ? await prisma.user.findUnique({ where: { id: membership.referredBy }, select: { name: true, pimId: true } })
            : null;
        return serializeMembership(membership, referrer);
    }

    /** Starts the one-off membership fee payment, due as soon as the form is saved. Confirmed = member. Not refundable. */
    static async initiateMembershipFee(user: any, channel: Channel) {
        assertEligible(user);
        const userId = BigInt(user.id);

        const membership = await prisma.coopMembership.findUnique({ where: { userId } });
        if (!membership) throw new AppError("Fill the membership form first.", 400);
        if (membership.status === "active") throw new AppError("You are already a cooperative member.", 400);
        if (membership.status === "rejected") throw new AppError("Fill the membership form again to start a new application.", 400);
        if (membership.status !== "awaiting_payment") throw new AppError("You have already paid the membership fee for this application.", 400);

        const fee = await membershipFee();
        if (fee <= 0) {
            throw new AppError("The membership fee hasn't been set yet. Please try again later.", 400);
        }

        return this.startPayment(user, "membership_fee", fee, channel, { membershipId: membership.id });
    }

    /** The borrower's loan request that is still waiting for guarantors, or null. */
    private static async loanAwaitingGuarantors(userId: bigint) {
        return prisma.coopLoan.findFirst({ where: { userId, status: "awaiting_guarantors" }, orderBy: { id: "desc" } });
    }

    private static async loanWithGuarantors(loanId: bigint) {
        return serializeLoan(await prisma.coopLoan.findUnique({ where: { id: loanId } }), await loanGuarantors(loanId));
    }

    /** Adds a guarantor while the loan request waits for answers, e.g. to replace one who declined. */
    static async addGuarantor(user: any, pim: string) {
        assertEligible(user);
        const userId = BigInt(user.id);
        const loan = await this.loanAwaitingGuarantors(userId);
        if (!loan) throw new AppError("You can add guarantors while your loan request is waiting for them.", 400);

        const normalized = normalizePim(pim);
        if (!normalized) throw new AppError(`"${pim}" isn't a valid PIM ID. It looks like PIM/12345678.`, 400);
        const person = await this.checkGuarantor(userId, await prisma.user.findUnique({ where: { pimId: normalized } }), normalized, loan.id);

        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM coop_loans WHERE id = ${loan.id} FOR UPDATE`;
            const fresh = await tx.coopLoan.findUnique({ where: { id: loan.id }, select: { status: true } });
            if (fresh?.status !== "awaiting_guarantors") throw new AppError("Your loan request just changed. Refresh the page.", 409);

            const live = await tx.coopLoanGuarantor.findMany({ where: { loanId: loan.id, status: { in: LIVE_GUARANTOR_STATUSES } } });
            if (live.some((g) => g.guarantorId === BigInt(person.id))) throw new AppError(`${person.name} is already one of your guarantors.`, 400);
            if (live.length >= MAX_GUARANTORS) {
                throw new AppError(`You can have up to ${MAX_GUARANTORS} guarantors at once. Remove one who hasn't answered first.`, 400);
            }
            await tx.coopLoanGuarantor.create({
                data: { loanId: loan.id, borrowerId: userId, guarantorId: BigInt(person.id), status: "pending" },
            });
            await notify(tx, BigInt(person.id), "Guarantor request",
                `${user.name} has asked you to guarantee their ₦${toNumber(loan.amount).toLocaleString("en-NG")} cooperative loan. ${GUARANTOR_TERMS} Open the Cooperative page to accept or decline.`);
        });

        return this.loanWithGuarantors(loan.id);
    }

    /** Takes off a guarantor who hasn't answered or who declined. Accepted guarantors stay. */
    static async removeGuarantor(user: any, guarantorRowId: bigint) {
        assertEligible(user);
        const loan = await this.loanAwaitingGuarantors(BigInt(user.id));
        if (!loan) throw new AppError("Guarantors can't be changed now.", 400);

        const { count } = await prisma.coopLoanGuarantor.updateMany({
            where: { id: guarantorRowId, loanId: loan.id, status: { in: ["pending", "declined"] } },
            data: { status: "removed" },
        });
        if (!count) throw new AppError("That guarantor can't be removed. They may have just accepted. Refresh the page.", 409);

        return this.loanWithGuarantors(loan.id);
    }

    /**
     * A guarantor's answer. Accepting needs their transaction PIN, and re-checks that they can still guarantee.
     * When the second guarantor accepts, the loan request goes to admin and anyone else still asked is released.
     */
    static async respondAsGuarantor(user: any, guarantorRowId: bigint, accept: boolean, pin?: string, reason?: string | null) {
        const userId = BigInt(user.id);
        const row = await prisma.coopLoanGuarantor.findFirst({ where: { id: guarantorRowId, guarantorId: userId } });
        if (!row) throw new AppError("Guarantor request not found.", 404);
        if (row.status !== "pending") {
            throw new AppError(row.status === "released" || row.status === "removed"
                ? "This request is no longer needed."
                : "You have already answered this request.", 400);
        }

        if (accept) {
            if (!user.withdrawalPin) throw new AppError("Set your transaction PIN on your profile first.", 400);
            if (!(await bcrypt.compare(String(pin ?? ""), user.withdrawalPin))) throw new AppError("Invalid transaction PIN.", 400);
            const problem = await guarantorProblem(user, row.borrowerId);
            if (problem) {
                throw new AppError(problem.includes("doesn't belong to a cooperative member")
                    ? "Only cooperative members can be guarantors, and your membership isn't active."
                    : problem.replace(`${user.name}'s`, "Your"), 400);
            }
            const limit = await guarantorLimit();
            if ((await liveGuaranteeCount(prisma, userId, row.loanId)) >= limit) {
                throw new AppError(`You are already guaranteeing ${limit} loans, the most allowed. You can't take on another for now.`, 400);
            }
        }

        const borrower = await prisma.user.findUnique({ where: { id: row.borrowerId }, select: { name: true } });

        return prisma.$transaction(async (tx) => {
            // Serialises answers on one loan, so two guarantors accepting at once both get counted.
            await tx.$queryRaw`SELECT id FROM coop_loans WHERE id = ${row.loanId} FOR UPDATE`;
            const loan = await tx.coopLoan.findUnique({ where: { id: row.loanId }, select: { status: true } });
            if (loan?.status !== "awaiting_guarantors") throw new AppError("This loan request no longer needs your answer.", 409);

            const { count } = await tx.coopLoanGuarantor.updateMany({
                where: { id: row.id, status: "pending" },
                data: { status: accept ? "accepted" : "declined", declineReason: accept ? null : reason?.trim() || null, respondedAt: toPhpWallClock() },
            });
            if (!count) throw new AppError("You have already answered this request.", 409);

            if (!accept) {
                await notify(tx, row.borrowerId, "Guarantor declined",
                    `${user.name} declined to guarantee your cooperative loan${reason?.trim() ? ` ("${reason.trim()}")` : ""}. Add another guarantor on the Cooperative page.`);
                return { status: "declined", applicationComplete: false };
            }

            const accepted = await tx.coopLoanGuarantor.count({ where: { loanId: row.loanId, status: "accepted" } });
            if (accepted < MIN_GUARANTORS) {
                await notify(tx, row.borrowerId, "Guarantor accepted",
                    `${user.name} has agreed to guarantee your cooperative loan (${accepted} of ${MIN_GUARANTORS}).`);
                return { status: "accepted", applicationComplete: false };
            }

            await tx.coopLoan.update({ where: { id: row.loanId }, data: { status: "pending" } });
            await tx.coopLoanGuarantor.updateMany({ where: { loanId: row.loanId, status: "pending" }, data: { status: "released" } });
            await notify(tx, row.borrowerId, "Guarantors confirmed",
                "Your guarantors have accepted. Your cooperative loan request is now waiting for admin approval.");
            pagaLogger.info(`[coop] loan ${row.loanId} (${borrower?.name ?? row.borrowerId}) has ${accepted} guarantors; sent for approval`);
            return { status: "accepted", applicationComplete: true };
        });
    }

    /** Loan requests waiting for this user's answer, and the borrowers they currently guarantee. */
    static async guarantorDashboard(userId: bigint) {
        const rows = await prisma.coopLoanGuarantor.findMany({
            where: {
                guarantorId: userId,
                OR: [
                    { status: "pending", loan: { status: "awaiting_guarantors" } },
                    { status: "accepted", loan: { status: { in: LIVE_LOAN_STATUSES } } },
                ],
            },
            include: { loan: { select: { status: true, amount: true } } },
            orderBy: { id: "desc" },
            take: 50,
        });
        const borrowers = await prisma.user.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.borrowerId))] } },
            select: { id: true, name: true, username: true, pimId: true },
        });
        const view = (r: (typeof rows)[number]) => {
            const b = borrowers.find((u) => u.id === r.borrowerId);
            return {
                id: r.id,
                applicantName: b?.name ?? "Unknown",
                applicantUsername: b?.username ?? null,
                applicantPimId: b?.pimId ?? null,
                loanStatus: r.loan.status,
                loanAmount: toNumber(r.loan.amount),
                askedAt: r.createdAt,
                respondedAt: r.respondedAt,
            };
        };
        return {
            requests: rows.filter((r) => r.status === "pending").map(view),
            guaranteeing: rows.filter((r) => r.status === "accepted").map(view),
        };
    }

    /**
     * Joins a plan without any deposit. The plan's terms are copied onto the member's savings plan and its saving
     * period starts now. They can then add fresh Paga money any time until it ends (topUpLock), up to the plan's
     * required savings. All or nothing: only a member who saved it in full can request the plan's fixed loan.
     * Only while the plan's registration window is open. One plan at a time.
     */
    static async joinPlan(user: any, planId: bigint) {
        assertEligible(user);
        const userId = BigInt(user.id);

        const membership = await prisma.coopMembership.findUnique({ where: { userId } });
        if (membership?.status !== "active") throw new AppError("Only cooperative members can join a plan.", 403);

        const plan = await prisma.coopLoanPlan.findFirst({ where: { id: planId, isActive: true, deletedAt: null } });
        const requiredSavings = plan ? requiredSavingsFor(plan) : null;
        // Older "x savings" plans take no new partners until an admin gives them a loan amount.
        if (!plan || requiredSavings === null) throw new AppError("This plan is not available.", 404);
        const registration = registrationState(plan);
        if (registration === "upcoming") {
            throw new AppError(`Registration for this plan opens on ${formatDay(plan.registrationOpensOn!)}.`, 400);
        }
        if (registration === "closed") throw new AppError("Registration for this plan has closed.", 400);

        const current = await prisma.coopSavingsLock.findUnique({ where: { openUserId: userId } });
        if (current && current.status !== "pending_deposit") {
            throw new AppError("You are already on a plan. You can join another one after you finish it.", 400);
        }
        if (current) {
            // An unpaid first deposit from before plans could be joined without one: drop it. settle() still handles it if paid.
            await prisma.coopSavingsLock.updateMany({
                where: { id: current.id, status: "pending_deposit" },
                data: { status: "abandoned", openUserId: null, closedAt: toPhpWallClock() },
            });
        }

        const now = toPhpWallClock();
        const maturesAt = addDays(now, plan.lockDurationDays);
        let lock: LockRow;
        try {
            lock = await prisma.coopSavingsLock.create({
                data: {
                    userId,
                    membershipId: membership.id,
                    planId: plan.id,
                    openUserId: userId,
                    status: "locked",
                    planName: plan.name,
                    lockAmount: 0,
                    lockDurationDays: plan.lockDurationDays,
                    loanMultiplier: plan.loanMultiplier,
                    // Becomes targetLoanAmount once they've saved requiredSavings (see settle).
                    loanAmount: 0,
                    targetLoanAmount: plan.loanAmount,
                    savingsPercent: plan.savingsPercent,
                    requiredSavings,
                    repaymentDurationDays: plan.repaymentDurationDays,
                    lateFeePercent: plan.lateFeePercent,
                    lockedAt: now,
                    maturesAt,
                },
            });
        } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
                throw new AppError("You are already on a plan.", 409);
            }
            throw e;
        }

        await prisma.$transaction(async (tx) => {
            await notify(tx, userId, "Cooperative plan joined",
                `You've joined the ${plan.name} plan. Save ${nairaText(requiredSavings)} in total, in as many payments as you like, by ${fromPhpWallClock(maturesAt).toLocaleDateString("en-NG", { dateStyle: "medium", timeZone: "Africa/Lagos" })}. ` +
                `If you save the full amount, you could be eligible for a loan of up to ${nairaText(toNumber(plan.loanAmount))}. Otherwise you can withdraw your savings to your bank.`);
        });
        return { lock: serializeLock(lock) };
    }

    /**
     * Adds fresh Paga money to the member's savings, as often as they like until the saving period ends.
     * It doesn't move the end date. The money is added (and the loan raised) in settle().
     */
    static async topUpLock(user: any, amount: number, channel: Channel) {
        assertEligible(user);
        const lock = await prisma.coopSavingsLock.findUnique({ where: { openUserId: BigInt(user.id) } });
        if (!lock || lock.status === "pending_deposit") throw new AppError("Join a plan first.", 400);
        if (lock.status !== "locked" || !lock.maturesAt || lock.maturesAt <= toPhpWallClock()) {
            throw new AppError("This plan's saving period has ended, so you can't add money to it any more.", 400);
        }
        if (lock.requiredSavings !== null) {
            // Fixed-loan plan: no point saving past what the loan needs. Checked against confirmed savings only, since
            // most unfinished payments are just abandoned; one confirmed after the target is reached is still kept.
            const remaining = round2(toNumber(lock.requiredSavings) - toNumber(lock.lockAmount));
            if (remaining <= 0) throw new AppError(`You've already saved the full ${nairaText(toNumber(lock.requiredSavings))} for this plan.`, 400);
            // Payments start at ₦100, so someone short by less than that may pay ₦100 to finish.
            const most = Math.max(remaining, MIN_SAVINGS_PAYMENT);
            if (round2(amount) > most) throw new AppError(`You only need to save ${nairaText(remaining)} more on this plan.`, 400);
        }
        return this.startPayment(user, "lock_topup", round2(amount), channel, { membershipId: lock.membershipId, lockId: lock.id });
    }

    /**
     * Drops a leftover plan from the old flow that was still waiting for its first deposit (never paid, so never
     * really joined). A joined plan can't be left: partners stay on it until the saving period ends (client rule,
     * 2026-12-05). After that, a plan with nothing saved is closed through withdrawSavings instead.
     */
    static async leavePlan(user: any) {
        const userId = BigInt(user.id);
        return prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM coop_savings_locks WHERE open_user_id = ${userId} FOR UPDATE`;
            const lock = await tx.coopSavingsLock.findUnique({ where: { openUserId: userId } });
            if (lock?.status === "locked") {
                throw new AppError("You can't leave a plan before its saving period ends.", 400);
            }
            if (lock?.status === "matured" && toNumber(lock.lockAmount) <= 0) {
                throw new AppError("Your saving period has ended. Use Close plan to finish it.", 400);
            }
            if (lock?.status !== "pending_deposit") throw new AppError("You have no plan you can leave.", 400);
            await tx.coopSavingsLock.update({ where: { id: lock.id }, data: { status: "abandoned", openUserId: null, closedAt: toPhpWallClock() } });
            return { left: true };
        });
    }

    /**
     * After the saving period ends, the member can take their savings instead of a loan. They are sent straight to
     * the member's saved bank account (less the usual transfer charge), and the plan is finished.
     * The plan is marked withdrawn before Paga is called, so a double tap can't pay twice; a clear refusal from Paga
     * puts it back to matured. No answer at all leaves the payout pending for the cron and admin.
     * A plan with nothing saved is simply closed.
     */
    static async withdrawSavings(user: any, pin?: string) {
        assertEligible(user);
        const userId = BigInt(user.id);

        const current = await prisma.coopSavingsLock.findUnique({ where: { openUserId: userId } });
        if (!current) throw new AppError("You are not on a plan.", 400);
        if (current.status === "locked") throw new AppError("Your saving period hasn't ended yet. You can withdraw your savings when it does.", 400);
        if (current.status !== "matured") throw new AppError("Your savings can't be withdrawn right now.", 400);

        if (toNumber(current.lockAmount) <= 0) {
            const now = toPhpWallClock();
            const { count } = await prisma.coopSavingsLock.updateMany({
                where: { id: current.id, status: "matured", lockAmount: 0 },
                data: { status: "withdrawn", openUserId: null, withdrawnAt: now, closedAt: now },
            });
            if (!count) throw new AppError("Your plan just changed. Refresh the page.", 409);
            return { status: "closed", amount: 0, charges: 0, sent: 0 };
        }

        if ((await getSetting("lock_withdrawal")) === "1") throw new AppError("Withdrawal currently not available, try again later.", 400);
        if (!user.bank || !user.accountNumber) throw new AppError("Add your bank details on your profile first.", 400);
        if (!user.withdrawalPin) throw new AppError("Set your transaction PIN on your profile first.", 400);
        if (!(await bcrypt.compare(String(pin ?? ""), user.withdrawalPin))) throw new AppError("Invalid transaction PIN.", 400);

        const pagaService = new PagaService();
        const bank = await pagaService.getBankByName(user.bank);
        if (!bank?.uuid) throw new AppError("We couldn't find your bank. Please update your bank details.", 400);
        const pagaRef = pagaService.generateReference(SAVINGS_WITHDRAWAL_PREFIX);

        const prepared = await prisma.$transaction(async (tx) => {
            // First statement, so the amount read below includes a deposit that settled a moment ago.
            await tx.$queryRaw`SELECT id FROM coop_savings_locks WHERE open_user_id = ${userId} FOR UPDATE`;
            const lock = await tx.coopSavingsLock.findUnique({ where: { openUserId: userId } });
            if (!lock || lock.status !== "matured") throw new AppError("Your savings can't be withdrawn right now. Refresh the page.", 409);

            const amount = toNumber(lock.lockAmount);
            const charges = WithdrawalService.getWithdrawalCharges(amount);
            const toSend = round2(amount - charges);
            if (toSend <= 0) throw new AppError("Your savings are too small to cover the bank transfer charge.", 400);

            // open_user_id stays set until Paga answers, so they can't join another plan before we know.
            await tx.coopSavingsLock.update({ where: { id: lock.id }, data: { status: "withdrawn", withdrawnAt: toPhpWallClock() } });
            const logRow = await tx.withDrawal.create({
                data: {
                    userId,
                    amount: amount.toString(),
                    bankName: user.bank,
                    accountNumber: user.accountNumber,
                    isPaid: WITHDRAWAL_STATUSES.PENDING,
                    oldBalance: amount.toString(),
                    newBalance: "0",
                    userType: "customer",
                    reference: `${SAVINGS_WITHDRAWAL_PREFIX}-${lock.id}-${pagaRef}`,
                    pagaRef,
                },
            });
            return { lock, logRow, amount, charges, toSend };
        });
        const { lock, logRow, amount, charges, toSend } = prepared;

        const payout = await pagaService.withdrawToBank(toSend, bank.uuid, user.accountNumber, pagaRef, {
            remarks: `Trisonet cooperative savings`,
        });

        if (!payout.success && payout.full_response) {
            // Paga answered and refused: nothing was sent, so the savings go back to waiting for a decision.
            await prisma.$transaction(async (tx) => {
                await tx.coopSavingsLock.update({ where: { id: lock.id }, data: { status: "matured", withdrawnAt: null } });
                await tx.withDrawal.update({ where: { id: logRow.id }, data: { isPaid: WITHDRAWAL_STATUSES.FAILED } });
            });
            throw new AppError(payout.message || "The bank transfer failed. Your savings are still in your plan.", 502);
        }

        const accepted = payout.success && String(payout.message ?? "").toLowerCase() !== "pending";
        await prisma.$transaction(async (tx) => {
            await tx.coopSavingsLock.update({ where: { id: lock.id }, data: { openUserId: null, closedAt: toPhpWallClock() } });
            await tx.withDrawal.update({
                where: { id: logRow.id },
                data: { isPaid: accepted ? WITHDRAWAL_STATUSES.SUCCESS : WITHDRAWAL_STATUSES.PENDING, pagaTransactionId: payout.transaction_id ?? null },
            });
            await notify(tx, userId, "Cooperative savings withdrawn",
                `Your ₦${amount.toLocaleString("en-NG")} savings from the ${lock.planName} plan ${accepted ? "have been sent" : "are on their way"} to your bank account ` +
                `(₦${toSend.toLocaleString("en-NG")} after the ₦${charges.toLocaleString("en-NG")} transfer charge).`);
        });
        if (!payout.success) pagaLogger.error(`[coop] savings withdrawal ${pagaRef}: no answer from Paga (${payout.error}); left pending`);
        return { status: accepted ? "sent" : "processing", amount, charges, sent: toSend };
    }

    /**
     * Requests the plan's loan once the lock period has ended, naming at least 2 guarantors (cooperative members).
     * The loan waits for them (awaiting_guarantors); when 2 accept it goes to admin, who approves or rejects on PHP.
     * A rejection or cancellation leaves the savings untouched and the lock goes back to matured, so they can ask again.
     */
    static async requestLoan(user: any, guarantorPims: string[]) {
        assertEligible(user);
        const userId = BigInt(user.id);
        // Approved loans are sent straight to this account.
        if (!user.bank || !user.accountNumber) throw new AppError("Add your bank details on your profile first. Your loan is sent to that account.", 400);
        const guarantors = await this.validateGuarantorPims(userId, guarantorPims ?? []);

        const loan = await prisma.$transaction(async (tx) => {
            // First statement, so the amounts read below include a top-up that settled a moment ago.
            await tx.$queryRaw`SELECT id FROM coop_savings_locks WHERE open_user_id = ${userId} FOR UPDATE`;
            const lock = await tx.coopSavingsLock.findUnique({ where: { openUserId: userId } });
            if (!lock) throw new AppError("You are not on a plan.", 400);
            if (lock.status === "locked") throw new AppError("You can request the loan when your saving period ends.", 400);
            if (lock.status === "loan_requested") throw new AppError("You have already requested this loan.", 400);
            if (lock.status !== "matured") throw new AppError("You can't request a loan right now.", 400);
            // Joining needs no deposit, so a plan can end with nothing saved: there is no loan to give.
            if (lock.requiredSavings !== null && toNumber(lock.lockAmount) + 0.005 < toNumber(lock.requiredSavings)) {
                throw new AppError(
                    `This plan's loan needs ${nairaText(toNumber(lock.requiredSavings))} saved, and you saved ${nairaText(toNumber(lock.lockAmount))}, so you can't request it. ` +
                    `You can withdraw your savings to your bank instead.`, 400);
            }
            if (toNumber(lock.loanAmount) <= 0) throw new AppError("You didn't save anything on this plan, so there's no loan to request. Close it and join a plan again.", 400);

            const { count } = await tx.coopSavingsLock.updateMany({
                where: { id: lock.id, status: "matured" },
                data: { status: "loan_requested" },
            });
            if (!count) throw new AppError("Your plan changed. Refresh the page.", 409);

            const loan = await tx.coopLoan.create({
                data: {
                    lockId: lock.id,
                    userId,
                    amount: lock.loanAmount,
                    lateFeePercent: lock.lateFeePercent,
                    status: "awaiting_guarantors",
                },
            });
            await tx.coopLoanGuarantor.createMany({
                data: guarantors.map((g) => ({ loanId: loan.id, borrowerId: userId, guarantorId: BigInt(g.id), status: "pending" as const })),
            });
            const amount = toNumber(lock.loanAmount).toLocaleString("en-NG");
            for (const g of guarantors) {
                await notify(tx, BigInt(g.id), "Guarantor request",
                    `${user.name} has asked you to guarantee their ₦${amount} cooperative loan. ${GUARANTOR_TERMS} Open the Cooperative page to accept or decline.`);
            }
            await notify(tx, userId, "Cooperative loan requested",
                `Your request for a ₦${amount} loan has been sent to your guarantors. Once ${MIN_GUARANTORS} of them accept, it goes to admin for approval.`);
            return loan;
        });
        return this.loanWithGuarantors(loan.id);
    }

    /**
     * Withdraws a loan request that admin hasn't decided yet. The savings go back to matured (withdraw them or
     * request again) and anyone still asked to guarantee is released.
     */
    static async cancelLoanRequest(user: any) {
        const userId = BigInt(user.id);
        return prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM coop_savings_locks WHERE open_user_id = ${userId} FOR UPDATE`;
            const lock = await tx.coopSavingsLock.findUnique({ where: { openUserId: userId } });
            if (lock?.status !== "loan_requested") throw new AppError("You have no loan request to cancel.", 400);

            const loan = await tx.coopLoan.findFirst({ where: { lockId: lock.id, status: { in: ["awaiting_guarantors", "pending"] } }, orderBy: { id: "desc" } });
            if (!loan) throw new AppError("You have no loan request to cancel.", 400);
            // Same row lock admin's approve takes, so a cancel and an approval can't both happen.
            await tx.$queryRaw`SELECT id FROM coop_loans WHERE id = ${loan.id} FOR UPDATE`;
            const { count } = await tx.coopLoan.updateMany({ where: { id: loan.id, status: loan.status }, data: { status: "cancelled" } });
            if (!count) throw new AppError("Your loan request was just decided. Refresh the page.", 409);
            await tx.coopSavingsLock.updateMany({ where: { id: lock.id, status: "loan_requested" }, data: { status: "matured" } });

            const asked = await tx.coopLoanGuarantor.findMany({ where: { loanId: loan.id, status: { in: LIVE_GUARANTOR_STATUSES } }, select: { guarantorId: true } });
            await tx.coopLoanGuarantor.updateMany({ where: { loanId: loan.id, status: "pending" }, data: { status: "released" } });
            for (const g of asked) {
                await notify(tx, g.guarantorId, "Loan request cancelled",
                    `${user.name} cancelled their cooperative loan request, so you are no longer needed as their guarantor for it.`);
            }
            return { cancelled: true };
        });
    }

    /**
     * Sends money from the loan's cooperative balance to the member's saved bank account.
     * The balance is deducted (and logged as pending) before Paga is called, so a double tap can't pay twice.
     * A clear refusal from Paga puts the money back; no answer at all leaves it pending for the cron/admin.
     */
    static async withdrawLoanBalance(user: any, amount: number, pin: string) {
        assertEligible(user);
        const userId = BigInt(user.id);

        // Same global switch admin uses to pause every withdrawal.
        if ((await getSetting("lock_withdrawal")) === "1") throw new AppError("Withdrawal currently not available, try again later.", 400);
        if (!user.bank || !user.accountNumber) throw new AppError("Add your bank details on your profile first.", 400);
        if (!user.withdrawalPin) throw new AppError("Set your transaction PIN on your profile first.", 400);
        if (!(await bcrypt.compare(String(pin), user.withdrawalPin))) throw new AppError("Invalid transaction PIN.", 400);

        const loan = await prisma.coopLoan.findFirst({ where: { userId, status: { in: ["active", "overdue", "repaid"] }, balance: { gt: 0 } }, orderBy: { id: "desc" } });
        if (!loan) throw new AppError("You have no cooperative balance to withdraw.", 400);

        amount = round2(amount);
        const balance = toNumber(loan.balance);
        if (amount > balance) throw new AppError(`You can withdraw up to ₦${balance.toLocaleString("en-NG")}.`, 400);

        const charges = WithdrawalService.getWithdrawalCharges(amount);
        const toSend = round2(amount - charges);
        if (toSend <= 0) throw new AppError("The amount is too small to cover the transfer charge.", 400);

        const pagaService = new PagaService();
        const bank = await pagaService.getBankByName(user.bank);
        if (!bank?.uuid) throw new AppError("We couldn't find your bank. Please update your bank details.", 400);

        const pagaRef = pagaService.generateReference(LOAN_WITHDRAWAL_PREFIX);
        const reference = `${LOAN_WITHDRAWAL_PREFIX}-${loan.id}-${pagaRef}`;

        const logRow = await prisma.$transaction(async (tx) => {
            const { count } = await tx.coopLoan.updateMany({
                where: { id: loan.id, balance: { gte: amount } },
                data: { balance: { decrement: amount } },
            });
            if (!count) throw new AppError("Insufficient cooperative balance. Refresh the page.", 409);
            return tx.withDrawal.create({
                data: {
                    userId,
                    amount: amount.toString(),
                    bankName: user.bank,
                    accountNumber: user.accountNumber,
                    isPaid: WITHDRAWAL_STATUSES.PENDING,
                    oldBalance: balance.toString(),
                    newBalance: round2(balance - amount).toString(),
                    userType: "customer",
                    reference,
                    pagaRef,
                },
            });
        });

        const payout = await pagaService.withdrawToBank(toSend, bank.uuid, user.accountNumber, pagaRef, {
            remarks: `Trisonet cooperative loan`,
        });

        if (payout.success) {
            const accepted = String(payout.message ?? "").toLowerCase() !== "pending";
            await prisma.$transaction(async (tx) => {
                await tx.withDrawal.update({
                    where: { id: logRow.id },
                    data: { isPaid: accepted ? WITHDRAWAL_STATUSES.SUCCESS : WITHDRAWAL_STATUSES.PENDING, pagaTransactionId: payout.transaction_id ?? null },
                });
                await notify(tx, userId, "Cooperative loan withdrawal",
                    `₦${toSend.toLocaleString("en-NG")} (after the ₦${charges.toLocaleString("en-NG")} transfer charge) ${accepted ? "has been sent" : "is on its way"} to your bank account.`);
            });
            return { status: accepted ? "sent" : "processing", amount, charges, sent: toSend };
        }

        if (payout.full_response) {
            // Paga answered and refused: nothing was sent, so put the money back.
            await prisma.$transaction(async (tx) => {
                await tx.coopLoan.update({ where: { id: loan.id }, data: { balance: { increment: amount } } });
                await tx.withDrawal.update({ where: { id: logRow.id }, data: { isPaid: WITHDRAWAL_STATUSES.FAILED } });
            });
            throw new AppError(payout.message || "The bank transfer failed. Your balance has not been charged.", 502);
        }

        // No answer (timeout/network): it may or may not have gone through. Leave it pending.
        pagaLogger.error(`[coop] loan withdrawal ${pagaRef}: no answer from Paga (${payout.error}); left pending`);
        return { status: "processing", amount, charges, sent: toSend };
    }

    /** The member's loan that is still owed, or an error. */
    private static async owingLoan(userId: bigint) {
        const loan = await prisma.coopLoan.findFirst({ where: { userId, status: { in: ["active", "overdue"] } }, orderBy: { id: "desc" } });
        if (!loan) throw new AppError("You have no cooperative loan to repay.", 400);
        return loan;
    }

    private static validateRepaymentAmount(amount: number, outstanding: number) {
        amount = round2(amount);
        if (!(amount > 0)) throw new AppError("Enter an amount to repay.", 400);
        if (amount > outstanding + 0.005) throw new AppError(`You only owe ₦${outstanding.toLocaleString("en-NG")}.`, 400);
        if (amount < Math.min(MIN_REPAYMENT, outstanding)) throw new AppError(`The minimum repayment is ₦${MIN_REPAYMENT}.`, 400);
        return amount;
    }

    /** Repays from the direct wallet or from the loan's cooperative balance. PIN required, like any wallet debit. */
    static async startRepaymentPayment(user: any, amount: number, channel: Channel) {
        assertEligible(user);
        const loan = await this.owingLoan(BigInt(user.id));
        const outstanding = round2(toNumber(loan.amount) + toNumber(loan.lateFeeAmount) - toNumber(loan.amountRepaid));
        amount = this.validateRepaymentAmount(amount, outstanding);
        return this.startPayment(user, "loan_repayment", amount, channel, { loanId: loan.id, lockId: loan.lockId });
    }

    /**
     * Cron: a loan past its due date becomes overdue, and the plan's late fee is added once,
     * as a percentage of what's still unpaid at that moment.
     */
    static async applyLateFees(limit = 200) {
        const due = await prisma.coopLoan.findMany({
            where: { status: "active", dueAt: { lte: toPhpWallClock() }, lateFeeAppliedAt: null },
            take: limit,
        });
        for (const row of due) {
            await prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT id FROM coop_loans WHERE id = ${row.id} FOR UPDATE`;
                const loan = await tx.coopLoan.findUnique({ where: { id: row.id } });
                if (!loan || loan.status !== "active" || loan.lateFeeAppliedAt) return;
                const outstanding = round2(toNumber(loan.amount) - toNumber(loan.amountRepaid));
                const fee = round2((outstanding * toNumber(loan.lateFeePercent)) / 100);
                await tx.coopLoan.update({
                    where: { id: loan.id },
                    data: { status: "overdue", lateFeeAmount: fee, lateFeeAppliedAt: toPhpWallClock() },
                });
                await notify(tx, loan.userId, "Cooperative loan overdue",
                    `Your cooperative loan is past its due date. ` +
                    (fee > 0 ? `A late fee of ₦${fee.toLocaleString("en-NG")} has been added. ` : "") +
                    `You now owe ₦${round2(outstanding + fee).toLocaleString("en-NG")}. Please repay as soon as possible. ` +
                    `Until you do, your guarantors can't withdraw or transfer from their wallets.`);

                // Their guarantors' withdrawals are now paused (coop_loan_guard), so tell them why.
                const borrower = await tx.user.findUnique({ where: { id: loan.userId }, select: { name: true } });
                const guarantors = await tx.coopLoanGuarantor.findMany({
                    where: { loanId: loan.id, status: "accepted" },
                    select: { guarantorId: true },
                });
                for (const g of guarantors) {
                    await notify(tx, g.guarantorId, "Guaranteed loan overdue",
                        `${borrower?.name ?? "Someone you guarantee"} is behind on their cooperative loan. You don't have to pay it, ` +
                        `but withdrawals and transfers from your wallet and GKWTH are paused until they repay.`);
                }
            });
        }
        return due.length;
    }

    /** Cron: confirms bank payouts of the cooperative balance that were left pending. Failures are left to admin. */
    static async confirmPendingLoanWithdrawals(limit = 20) {
        const pending = await prisma.withDrawal.findMany({
            where: {
                OR: [
                    { reference: { startsWith: `${LOAN_WITHDRAWAL_PREFIX}-` } },
                    { reference: { startsWith: `${SAVINGS_WITHDRAWAL_PREFIX}-` } },
                ],
                pagaRef: { not: null },
                isPaid: WITHDRAWAL_STATUSES.PENDING,
                createdAt: { lte: new Date(Date.now() - 5 * 60_000) },
            },
            take: limit,
        });
        const pagaService = new PagaService();
        for (const row of pending) {
            try {
                const v = await pagaService.verifyWithdrawal(row.pagaRef!);
                if (v.success && v.is_completed) {
                    await prisma.withDrawal.update({ where: { id: row.id }, data: { isPaid: WITHDRAWAL_STATUSES.SUCCESS, pagaTransactionId: v.transaction_id ?? row.pagaTransactionId } });
                    pagaLogger.info(`[coop-cron] loan withdrawal ${row.pagaRef} confirmed`);
                }
            } catch (err: any) {
                pagaLogger.error(`[coop-cron] loan withdrawal ${row.pagaRef}: ${err.message}`);
            }
        }
    }

    /** Cron: savings plans whose period has ended become matured; the member can then withdraw or request the loan. */
    static async matureDueLocks(limit = 200) {
        const due = await prisma.coopSavingsLock.findMany({
            where: { status: "locked", maturesAt: { lte: toPhpWallClock() } },
            take: limit,
        });
        for (const lock of due) {
            await prisma.$transaction(async (tx) => {
                const { count } = await tx.coopSavingsLock.updateMany({ where: { id: lock.id, status: "locked" }, data: { status: "matured" } });
                if (!count) return;
                const fresh = await tx.coopSavingsLock.findUniqueOrThrow({ where: { id: lock.id } }); // may have had money added since
                if (toNumber(fresh.lockAmount) <= 0) {
                    await notify(tx, lock.userId, "Cooperative saving period ended",
                        `The saving period of your ${lock.planName} plan has ended, but nothing was saved in it. Close it on the Cooperative page to join another plan.`);
                    return;
                }
                if (fresh.requiredSavings !== null && toNumber(fresh.lockAmount) + 0.005 < toNumber(fresh.requiredSavings)) {
                    await notify(tx, lock.userId, "Cooperative saving period ended",
                        `The saving period of your ${lock.planName} plan has ended. You saved ${nairaText(toNumber(fresh.lockAmount))} of the ${nairaText(toNumber(fresh.requiredSavings))} ` +
                        `needed for its loan, so you can't request the loan. You can withdraw your savings to your bank on the Cooperative page.`);
                    return;
                }
                await notify(tx, lock.userId, "Cooperative saving period ended",
                    `The saving period of your ${lock.planName} plan has ended. You can now request your ₦${toNumber(fresh.loanAmount).toLocaleString("en-NG")} loan ` +
                    `(you'll need ${MIN_GUARANTORS} cooperative members to guarantee it), or withdraw your ₦${toNumber(fresh.lockAmount).toLocaleString("en-NG")} savings to your bank.`);
            });
        }
        return due.length;
    }

    /**
     * Creates the coop_payments row and the Paga payment request. Bank transfer returns virtual account details;
     * card returns what the Paga inline checkout needs.
     */
    private static async startPayment(
        user: any,
        purpose: keyof typeof REF_PREFIX,
        amount: number,
        channel: Channel,
        links: { membershipId?: bigint; lockId?: bigint; loanId?: bigint }
    ) {
        const userId = BigInt(user.id);
        const pagaService = new PagaService();

        if (channel === "bank_transfer") {
            // A recent unpaid virtual account for the same thing and amount is still valid, so hand it back.
            const recent = await prisma.coopPayment.findFirst({
                where: {
                    userId, purpose, channel, status: "pending", amount,
                    membershipId: links.membershipId ?? null, lockId: links.lockId ?? null, loanId: links.loanId ?? null,
                    createdAt: { gte: new Date(Date.now() - VIRTUAL_ACCOUNT_REUSE_MINUTES * 60_000) },
                },
                orderBy: { id: "desc" },
            });
            const reusable = (recent?.payload as any)?.init?.accountDetail;
            if (recent && reusable) {
                return { reference: recent.reference, channel, accountDetail: reusable };
            }

            const reference = pagaService.generateReference(REF_PREFIX[purpose]);
            const response = await pagaService.generateVirtualAccount(amount, user.name, user.phone, reference, user.email);
            if (!response.success) {
                throw new AppError(response.error || "We couldn't generate payment details. Please try again.", 400);
            }

            const accountDetail = {
                accountName: response.data.account_name,
                bankName: response.data.bank_name,
                accountNumber: response.data.virtual_account,
                amount: Number(response.data.amount ?? amount),
                expiresAt: response.data.expiry_date_full ?? null,
            };

            await prisma.coopPayment.create({
                data: {
                    userId, purpose, channel, amount, reference,
                    membershipId: links.membershipId ?? null, lockId: links.lockId ?? null, loanId: links.loanId ?? null,
                    payload: { init: { accountDetail } },
                },
            });

            return { reference, channel, accountDetail };
        }

        const reference = pagaService.generateReference(REF_PREFIX[purpose]);
        const chargeAmount = cardChargeAmount(amount);
        await prisma.coopPayment.create({
            data: {
                userId, purpose, channel, amount, reference,
                membershipId: links.membershipId ?? null, lockId: links.lockId ?? null, loanId: links.loanId ?? null,
                payload: { init: { chargeAmount } },
            },
        });

        return {
            reference,
            channel,
            checkout: {
                publicKey: PAGA.USERNAME,
                amount: chargeAmount,
                email: user.email,
                phoneNumber: user.phone || "",
            },
        };
    }

    /**
     * Status poll from the customer's screen. If the payment is still pending, ask Paga directly, so the
     * customer isn't left waiting on a late or missed webhook.
     */
    static async paymentStatus(user: any, reference: string) {
        const payment = await prisma.coopPayment.findUnique({ where: { reference } });
        if (!payment || payment.userId !== BigInt(user.id)) throw new AppError("Payment not found.", 404);

        if (isOpenPayment(payment.status)) {
            await this.verifyWithPaga(payment, "status_poll");
        }

        const fresh = await prisma.coopPayment.findUnique({ where: { id: payment.id } });
        return {
            reference,
            purpose: fresh!.purpose,
            status: fresh!.status,
            amount: toNumber(fresh!.amount),
            paidAt: fresh!.paidAt,
        };
    }

    /**
     * Confirms a pending payment with Paga's own API and settles it if paid. Used by the bank-transfer webhook
     * (whose signature isn't checked), the status poll and the cron. Never trusts an amount from the caller.
     */
    static async verifyWithPaga(payment: CoopPaymentRow, source: string) {
        const pagaService = new PagaService();

        if (payment.channel === "bank_transfer") {
            const verification = await pagaService.verifyPayment(payment.reference);
            const inner = verification.full_response?.data;
            const innerStatus = String(inner?.statusMessage ?? "").toLowerCase();
            if (!verification.success || innerStatus !== "success") {
                return { status: "not_paid_yet" };
            }
            const paid = Number(inner?.totalPaymentAmount ?? inner?.requestAmount ?? verification.amount ?? 0);
            return this.settle(payment.reference, paid, source, { paga_status: inner ?? null });
        }

        const chargeAmount = (payment.payload as any)?.init?.chargeAmount ?? cardChargeAmount(toNumber(payment.amount));
        const verification = await pagaService.verifyCardCharge(payment.reference, Number(chargeAmount));
        if (!verification.success || !verification.is_paid) {
            return { status: "not_paid_yet" };
        }
        return this.settle(payment.reference, Number(verification.amount ?? 0), source, { paga_status: verification.full_response ?? null });
    }

    /** Bank-transfer webhook entry point (payload is untrusted: only the reference is used). */
    static async handleTransferWebhook(payload: any) {
        const reference = payload?.externalReferenceNumber as string;
        const payment = await prisma.coopPayment.findUnique({ where: { reference } });
        if (!payment) {
            pagaLogger.error(`[coop] Transfer webhook for unknown reference ${reference}`);
            return { status: "not_found" };
        }
        if (!isOpenPayment(payment.status)) return { status: "already_processed" };
        return this.verifyWithPaga(payment, "transfer_webhook");
    }

    /** Card webhook entry point. The caller has already verified Paga's signature, so the amount is trusted. */
    static async handleCardWebhook(reference: string, amountPaid: number, payload: any) {
        return this.settle(reference, amountPaid, "card_webhook", { webhook: payload });
    }

    /**
     * Settles a confirmed Paga payment exactly once. Paying less than the expected amount, or paying for
     * something that no longer needs paying (e.g. a second fee payment), marks it `mismatch` for admin to sort out.
     */
    static async settle(reference: string, amountPaid: number, source: string, extra: Record<string, unknown> = {}) {
        return prisma.$transaction(async (tx) => {
            const payment = await tx.coopPayment.findUnique({ where: { reference } });
            if (!payment) {
                pagaLogger.error(`[coop] settle: unknown reference ${reference} (${source})`);
                return { status: "not_found" };
            }
            if (!isOpenPayment(payment.status)) return { status: "already_processed" };

            const expected = toNumber(payment.amount);
            const payload = { ...((payment.payload as object) ?? {}), settlement: { source, amountPaid, ...extra } } as Prisma.InputJsonValue;
            const now = toPhpWallClock();

            const finish = async (status: "paid" | "mismatch", note?: string) => {
                // Conditional on still being open, so a webhook and a poll racing each other can't both settle it.
                const { count } = await tx.coopPayment.updateMany({
                    where: { id: payment.id, status: { in: OPEN_PAYMENT_STATUSES } },
                    data: {
                        status,
                        amountReceived: amountPaid,
                        paidAt: now,
                        payload: note ? ({ ...(payload as object), note } as Prisma.InputJsonValue) : payload,
                    },
                });
                return count > 0;
            };

            if (amountPaid + 0.005 < expected) {
                await finish("mismatch", `Paid ${amountPaid}, expected ${expected}`);
                pagaLogger.error(`[coop] ${reference}: paid ${amountPaid}, expected ${expected} (${source})`);
                return { status: "amount_mismatch" };
            }

            switch (payment.purpose) {
                case "membership_fee": {
                    // No guarantors or admin review for membership: a confirmed fee makes them a member.
                    const paid = await tx.coopMembership.updateMany({
                        where: { id: payment.membershipId!, status: "awaiting_payment" },
                        data: { status: "active", feeAmount: expected, feePaidAt: now, reviewedBy: null, reviewedAt: now, rejectionReason: null },
                    });
                    if (!paid.count) {
                        // e.g. they paid twice; the first payment already covered this application
                        await finish("mismatch", "Application was not awaiting its fee (already paid?). Refund manually.");
                        pagaLogger.error(`[coop] ${reference}: membership ${payment.membershipId} not awaiting fee (${source})`);
                        return { status: "not_awaiting_payment" };
                    }
                    if (!(await finish("paid"))) throw new Error(`[coop] ${reference} was already settled`);

                    await notify(tx, payment.userId, "Welcome to the cooperative",
                        "Your membership fee has been received and you are now a cooperative member. Choose a plan on the Cooperative page to start saving.");
                    await payReferralIncentive(tx, payment.membershipId!, payment.userId, expected, reference);
                    pagaLogger.info(`[coop] ${reference}: membership ${payment.membershipId} fee paid; member is active (${source})`);
                    return { status: "ok" };
                }
                case "lock_deposit": {
                    const lock = await tx.coopSavingsLock.findUnique({ where: { id: payment.lockId! } });
                    let reopen = false;
                    if (lock?.status === "abandoned") {
                        // They dropped this deposit, then paid it anyway. Lock it if they aren't on another plan.
                        const other = await tx.coopSavingsLock.findUnique({ where: { openUserId: payment.userId } });
                        reopen = !other;
                    }
                    if (!lock || (lock.status !== "pending_deposit" && !reopen)) {
                        await finish("mismatch", `Lock ${payment.lockId} was not awaiting a deposit (status ${lock?.status}). Refund manually.`);
                        pagaLogger.error(`[coop] ${reference}: lock ${payment.lockId} not awaiting deposit (${source})`);
                        return { status: "not_awaiting_payment" };
                    }

                    const maturesAt = addDays(now, lock.lockDurationDays);
                    const locked = await tx.coopSavingsLock.updateMany({
                        where: { id: lock.id, status: lock.status },
                        data: {
                            status: "locked", openUserId: payment.userId, lockedAt: now, maturesAt, closedAt: null,
                            // the amount paid, which may not be the last amount they typed
                            lockAmount: expected,
                            loanAmount: lock.requiredSavings === null
                                ? round2(expected * toNumber(lock.loanMultiplier))
                                : expected + 0.005 >= toNumber(lock.requiredSavings) ? lock.targetLoanAmount! : 0,
                        },
                    });
                    if (!locked.count || !(await finish("paid"))) return { status: "already_processed" };

                    await notify(tx, payment.userId, "Cooperative savings received",
                        `Your ₦${expected.toLocaleString("en-NG")} for the ${lock.planName} plan has been saved for ${lock.lockDurationDays} days. You can add more any time before then. ` +
                        `When the period ends you can request a loan of ${toNumber(lock.loanMultiplier)} times your savings, now ₦${round2(expected * toNumber(lock.loanMultiplier)).toLocaleString("en-NG")}.`);
                    pagaLogger.info(`[coop] ${reference}: lock ${lock.id} locked until ${maturesAt.toISOString()} wall (${source})`);
                    return { status: "ok" };
                }
                case "lock_topup": {
                    // Top-ups can only be started before the lock ends, so one confirmed just after still counts, as long as
                    // the savings haven't been withdrawn or used for a loan request. One atomic statement, so top-ups that
                    // settle together all count (MySQL assigns left to right: the loan is worked out from the old total).
                    const added = await tx.$executeRaw`
                        UPDATE coop_savings_locks
                        SET loan_amount = CASE
                                WHEN required_savings IS NULL THEN ROUND((lock_amount + ${payment.amount}) * loan_multiplier, 2)
                                WHEN lock_amount + ${payment.amount} + 0.005 >= required_savings THEN target_loan_amount
                                ELSE 0 END,
                            lock_amount = lock_amount + ${payment.amount}
                        WHERE id = ${payment.lockId} AND status IN ('locked', 'matured')`;
                    if (!added) {
                        await finish("mismatch", `Top-up arrived after lock ${payment.lockId} could take it. Refund manually.`);
                        pagaLogger.error(`[coop] ${reference}: lock ${payment.lockId} can't take a top-up (${source})`);
                        return { status: "not_awaiting_payment" };
                    }
                    // Thrown, not returned: another process settled it first, so the amount just added must roll back.
                    if (!(await finish("paid"))) throw new Error(`[coop] ${reference} was already settled`);

                    const lock = await tx.coopSavingsLock.findUniqueOrThrow({ where: { id: payment.lockId! } });
                    await notify(tx, payment.userId, "Cooperative savings received",
                        `₦${expected.toLocaleString("en-NG")} has been added to your ${lock.planName} plan. You've now saved ₦${toNumber(lock.lockAmount).toLocaleString("en-NG")}` +
                        (lock.requiredSavings === null
                            ? `, and can request a ₦${toNumber(lock.loanAmount).toLocaleString("en-NG")} loan when the saving period ends.`
                            : toNumber(lock.loanAmount) > 0
                                ? `, the full amount for this plan. When the saving period ends you could be eligible for a loan of up to ${nairaText(toNumber(lock.loanAmount))}.`
                                : ` of the ${nairaText(toNumber(lock.requiredSavings))} needed for this plan's loan.`));
                    pagaLogger.info(`[coop] ${reference}: lock ${lock.id} topped up by ${expected} to ${lock.lockAmount} (${source})`);
                    return { status: "ok" };
                }
                case "loan_repayment": {
                    if (!(await finish("paid"))) return { status: "already_processed" };
                    const applied = await applyRepayment(tx, payment.loanId!, expected, payment.channel, payment.id);
                    if (!applied) {
                        // Loan already repaid (e.g. they paid from the wallet meanwhile): keep the money withdrawable.
                        await tx.coopLoan.update({ where: { id: payment.loanId! }, data: { balance: { increment: expected } } });
                        await notify(tx, payment.userId, "Cooperative payment added to your balance",
                            `Your loan was already repaid, so your ₦${expected.toLocaleString("en-NG")} payment was added to your cooperative balance. You can withdraw it to your bank.`);
                        pagaLogger.info(`[coop] ${reference}: loan ${payment.loanId} already repaid; credited to coop balance (${source})`);
                        return { status: "ok_credited_balance" };
                    }
                    pagaLogger.info(`[coop] ${reference}: repayment ${JSON.stringify(applied)} (${source})`);
                    return { status: "ok" };
                }
                default:
                    pagaLogger.error(`[coop] ${reference}: purpose ${payment.purpose} not handled yet (${source})`);
                    return { status: "unhandled_purpose" };
            }
        });
    }

    /**
     * Cron: re-check recent pending payments with Paga in case the webhook never came, and mark ones that were
     * never paid as failed so they stop being checked. A failed payment can still be settled if Paga later
     * confirms it (webhook or status poll).
     */
    static async reconcilePending(limit = 20) {
        const now = Date.now();
        const cutoff = new Date(now - RECONCILE_WINDOW_HOURS * 3600_000);

        await prisma.coopPayment.updateMany({
            where: { status: "pending", createdAt: { lt: cutoff } },
            data: { status: "failed" },
        });

        const pending = await prisma.coopPayment.findMany({
            where: {
                status: "pending",
                createdAt: { gte: cutoff, lte: new Date(now - 3 * 60_000) },
            },
            orderBy: { id: "asc" },
            take: limit,
        });

        for (const payment of pending) {
            try {
                const result = await this.verifyWithPaga(payment, "cron");
                if (result.status !== "not_paid_yet") {
                    pagaLogger.info(`[coop-cron] ${payment.reference}: ${JSON.stringify(result)}`);
                }
            } catch (err: any) {
                pagaLogger.error(`[coop-cron] ${payment.reference}: ${err.message}`);
            }
        }
    }
}
