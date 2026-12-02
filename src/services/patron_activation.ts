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

export interface GroupPatronStatus {
    /** in an organization that isn't an individual one (PHP-created organizations have a NULL type, so NULL counts as a group) */
    isGroupPatron: boolean;
    isOrganizationLeader: boolean;
    /** the organization has a successful credit covering its plan's minimum (any successful credit when it has no plan) */
    organizationFunded: boolean;
}

/**
 * Group patrons never fund their own patronage wallet: the leader funds the organization balance and credits
 * patronage wallets from it. So a group patron counts as activated once their organization is funded.
 */
export const getGroupPatronStatus = async (user: { id: bigint | number; patronGroupId?: bigint | number | null }): Promise<GroupPatronStatus> => {
    const none = { isGroupPatron: false, isOrganizationLeader: false, organizationFunded: false };
    if (!user.patronGroupId) return none;

    const group = await prisma.patronGroup.findUnique({
        where: { id: BigInt(user.patronGroupId) },
        select: { id: true, type: true, userId: true, plan: { select: { minAmount: true } } },
    });
    if (!group || group.type === 'individual') return none;

    const minAmount = Number((group as any).plan?.minAmount) || 0;
    const funded = await prisma.patronGroupTransaction.findFirst({
        where: { patronGroupId: group.id, type: 'credit', status: 'success', ...(minAmount > 0 ? { amount: { gte: minAmount } } : {}) },
        select: { id: true },
    });

    return {
        isGroupPatron: true,
        isOrganizationLeader: String(group.userId) === String(user.id),
        organizationFunded: !!funded,
    };
};
