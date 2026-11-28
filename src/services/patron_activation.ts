import { prisma } from '../config/prisma';

/**
 * Whether a patron has a confirmed activation payment (status 1) that covers their plan's minimum.
 *
 * Every visit to /patron/payment adds a new pending payment + pivot row, and admin activations add
 * another one, so a patron can have several. Look across all of them: reading only the first pivot
 * kept patrons who abandoned an attempt and paid on a later one (or were activated by admin) locked out.
 */
export const hasPaidPatronActivation = async (userId: bigint | number, minAmount: unknown): Promise<boolean> => {
    if (!minAmount || !(Number(minAmount) > 0)) return false;

    const paid = await (prisma as any).userPatronActivationPivotTable.findFirst({
        where: {
            userId: BigInt(userId),
            patronActivationPayment: { status: 1, amount: { gte: Number(minAmount) } },
        },
        select: { patronActivationPaymentId: true },
    });
    return !!paid;
};
