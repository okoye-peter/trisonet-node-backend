import { prisma, Prisma } from "../config/prisma.js";

/**
 * While a member owes a cooperative loan, money must not leave their direct or GKWTH (indirect) wallet:
 * no bank withdrawals and no transfers to other users. VTU and shopping still work.
 * The same block applies to a guarantor while someone they guarantee has an overdue loan. Guarantors never
 * pay the loan themselves; the block lifts once the loan is repaid.
 *
 * Kept separate from the GKWTH loan's users.can_withdraw / can_withdraw_gkwth flags on purpose:
 * repaying a GKWTH loan resets those flags, which would silently lift this block.
 * Separate module (not coop.service) so withdrawal/wallet services can import it without a cycle.
 * PHP mirrors this in User::hasActiveCoopLoan().
 */
export const COOP_BLOCKED_WALLET_TYPES = ["direct", "indirect"];

export const COOP_LOAN_BLOCK_MESSAGE =
    "You have an unpaid cooperative loan. Withdrawals and transfers from your wallet and GKWTH are paused until it is fully repaid.";

export async function hasActiveCoopLoan(userId: bigint | string | number, tx: Prisma.TransactionClient | typeof prisma = prisma) {
    const count = await tx.coopLoan.count({
        where: { userId: BigInt(userId), status: { in: ["active", "overdue"] } },
    });
    return count > 0;
}

export const COOP_GUARANTEE_BLOCK_MESSAGE =
    "Someone you guarantee in the cooperative is behind on their loan. Withdrawals and transfers from your wallet and GKWTH are paused until they repay it.";

/** True while a loan this user accepted to guarantee is overdue. */
export async function guaranteesOverdueCoopLoan(userId: bigint | string | number, tx: Prisma.TransactionClient | typeof prisma = prisma) {
    const count = await tx.coopLoanGuarantor.count({
        where: { guarantorId: BigInt(userId), status: "accepted", loan: { status: "overdue" } },
    });
    return count > 0;
}

/**
 * Why this wallet's money must stay put, or null if it may move: its owner owes a cooperative loan,
 * or guarantees someone whose loan is overdue.
 */
export async function coopWalletBlock(
    wallet: { userId: bigint; type: string | null },
    tx: Prisma.TransactionClient | typeof prisma = prisma
): Promise<{ reason: "own_loan" | "guarantee"; message: string } | null> {
    if (!wallet.type || !COOP_BLOCKED_WALLET_TYPES.includes(wallet.type)) return null;
    if (await hasActiveCoopLoan(wallet.userId, tx)) return { reason: "own_loan", message: COOP_LOAN_BLOCK_MESSAGE };
    if (await guaranteesOverdueCoopLoan(wallet.userId, tx)) return { reason: "guarantee", message: COOP_GUARANTEE_BLOCK_MESSAGE };
    return null;
}
