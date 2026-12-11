import { Request, Response, NextFunction } from 'express';
import { WalletType, prisma, Prisma } from '../config/prisma';
import { asyncHandler } from '../middlewares/asyncHandler';
import { AppError } from '../utils/AppError';
import { sendSuccess, sendPaginated } from '../utils/responseWrapper';
import { ROLES, MAX_PATRONS_PER_GROUP } from '../config/constants';
import { PagaService } from '../services/paga.service';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import WalletService from '../services/wallet.service';
import { PaymentService } from '../services/payment.service';
import { addWelcomeEmailJob, addOtpEmailJob } from '../queue/mail.queue';
import { addSmsJob } from '../queue/sms.queue';
import { PatronAdminLinkService } from '../services/patron_admin_link.service';

const pagaService = new PagaService();

/**
 * Get Patron Dashboard Data
 * Returns organization details, members, and transactions
 */
export const getDashboard = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    let patronGroup = null;
    let balance = 0;
    let transactions: any[] = [];
    let totalTransactions = 0;

    const page = Number(req.query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;
    // The activity log pages on its own (txPage) so paging it doesn't also page the members list.
    const txPage = Number(req.query.txPage) || page;
    const txSkip = (txPage - 1) * limit;

    let isFunded = false;
    let minRequirement = 0;
    // The organization's first credit and how much of it has been credited out: the admin may only use
    // (half of) first-funding money, so the leader sees how much of it is still to be shared out.
    let firstFunding: { amount: number; distributed: number } | null = null;
    // Client rule 2026-12-11: in an organization only the leader sees organization-level data (balance,
    // transactions, other sub-patrons, group totals). Sub-patrons only see what relates to them.
    // Individual patrons' groups are their own, so they count as the leader.
    const isSubPatron = !!user.isGroupPatron && !user.isOrganizationLeader;

    if (user.patronGroupId) {
        if (!isSubPatron) {
            const shares = await PatronAdminLinkService.organizationFirstFundingShares([BigInt(user.patronGroupId)]);
            const g = shares.byGroup.get(String(user.patronGroupId));
            firstFunding = g ? { amount: g.firstFunding, distributed: g.distributed } : null;
        }

        patronGroup = await prisma.patronGroup.findUnique({
            where: { id: user.patronGroupId },
            include: {
                owner: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        phone: true,
                    }
                },
                plan: true,
                _count: {
                    select: {
                        users: true,
                    }
                }
            }
        });

        if (patronGroup) {
            // Get group balance
            const credits = await prisma.patronGroupTransaction.aggregate({
                where: { patronGroupId: patronGroup.id, type: 'credit', status: 'success' },
                _sum: { amount: true }
            });
            const debits = await prisma.patronGroupTransaction.aggregate({
                where: { patronGroupId: patronGroup.id, type: 'debit', status: 'success' },
                _sum: { amount: true }
            });
            balance = (Number(credits._sum?.amount) || 0) - (Number(debits._sum?.amount) || 0);

            // Check if funded based on min amount of plan
            const plan = (patronGroup as any).plan;
            if (plan) {
                minRequirement = plan.minAmount;
                const qualifyingTransaction = await prisma.patronGroupTransaction.findFirst({
                    where: {
                        patronGroupId: patronGroup.id,
                        type: 'credit',
                        status: 'success',
                        amount: { gte: plan.minAmount }
                    }
                });
                isFunded = !!qualifyingTransaction;
            }

            // Leader: every organization transaction. Sub-patron: only the leader's credits into their own patron wallet.
            const txWhere: Prisma.PatronGroupTransactionWhereInput = isSubPatron
                ? { patronGroupId: patronGroup.id, status: 'success', wallet: { userId: user.id } }
                : { patronGroupId: patronGroup.id, status: 'success' };
            [transactions, totalTransactions] = await Promise.all([
                prisma.patronGroupTransaction.findMany({
                    where: txWhere,
                    include: {
                        user: { select: { id: true, name: true } },
                        wallet: { select: { id: true, user: { select: { id: true, name: true } } } }
                    },
                    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                    skip: txSkip,
                    take: limit,
                }),
                // Same filter as the list, or pending/failed attempts inflate the page count.
                prisma.patronGroupTransaction.count({ where: txWhere })
            ]);
        }
    }

    // Get members / patron facilitators (patrons directly recruited by this user); deleted ones are hidden
    const [members, totalMembers] = await Promise.all([
        prisma.user.findMany({
            where: { patronId: user.id, role: ROLES.PATRON, deletedAt: null },
            select: {
                id: true,
                name: true,
                email: true,
                phone: true,
                patronId: true,
                isDeactivated: true,
                createdAt: true,
                _count: {
                    select: { patronees: true } // Beneficiaries
                }
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.user.count({ where: { patronId: user.id, role: ROLES.PATRON, deletedAt: null } })
    ]);

    // Get co-patrons (users in the same group with no patronId, excluding current user) - leader only
    const coPatrons = isSubPatron ? [] : await prisma.user.findMany({
        where: { 
            patronGroupId: user.patronGroupId, 
            role: ROLES.PATRON, 
            patronId: null,
            id: { not: user.id }
        },
        select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            createdAt: true
        },
        orderBy: { name: 'asc' }
    });

    // Get total patrons in the group (including logged in user). Sub-patrons: themselves and their own facilitators.
    const ownPatronScope = { OR: [{ id: user.id }, { patronId: user.id }], role: ROLES.PATRON, deletedAt: null };
    const totalPatrons = await prisma.user.count({
        where: isSubPatron ? ownPatronScope : { patronGroupId: user.patronGroupId, role: ROLES.PATRON }
    });

    // Get total beneficiaries for all patrons in the group (sub-patrons: only their own and their facilitators')
    // First get all patron IDs in the group
    const allPatronInGroup = await prisma.user.findMany({
        where: isSubPatron ? ownPatronScope : { patronGroupId: user.patronGroupId, role: ROLES.PATRON },
        select: { id: true }
    });
    const allPatronIds = allPatronInGroup.map(p => p.id);
    const totalBeneficiaries = await prisma.user.count({
        where: { patronId: { in: allPatronIds }, role: ROLES.CUSTOMER }
    });

    return sendSuccess(res, 200, 'Dashboard data retrieved successfully', {
        patronGroup: patronGroup ? (isSubPatron ? {
            // sub-patrons: just which organization they belong to - no balance, owner or plan details
            id: patronGroup.id,
            name: patronGroup.name,
            type: patronGroup.type,
            planName: (patronGroup as any).plan?.name || 'Organization',
            isFunded,
            isLeader: false,
        } : {
            ...patronGroup,
            planName: (patronGroup as any).plan?.name || 'Organization',
            balance,
            isFunded,
            minRequirement,
            firstFunding,
            isLeader: true,
        }) : null,
        members,
        coPatrons,
        transactions,
        meta: {
            totalMembers: totalMembers,
            totalPatrons,
            maxPatrons: MAX_PATRONS_PER_GROUP,
            totalBeneficiaries,
            walletBalance: isSubPatron ? null : balance,
            members: {
                total: totalMembers,
                page,
                totalPages: Math.ceil(totalMembers / limit)
            },
            beneficiaries: {
                total: totalBeneficiaries
            },
            transactions: {
                total: totalTransactions,
                page: txPage,
                totalPages: Math.ceil(totalTransactions / limit)
            }
        }
    });
});

/**
 * Get Patron Members
 * Returns a searchable list of members in the organization
 */
export const getMembers = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const search = req.query.search as string;

    const page = Number(req.query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    const where: any = {
        patronId: user.id, // Members (patron facilitators) are those directly recruited by the user
        role: ROLES.PATRON,
        deletedAt: null,
    };

    if (search) {
        where.OR = [
            { name: { contains: search } },
            { email: { contains: search } },
        ];
    }

    const [members, total] = await Promise.all([
        prisma.user.findMany({
            where,
            select: {
                id: true,
                name: true,
                email: true,
                phone: true,
                patronId: true,
                createdAt: true,
                _count: {
                    select: { patronees: true }
                }
            },
            orderBy: { name: 'asc' },
            skip,
            take: limit,
        }),
        prisma.user.count({ where })
    ]);

    return sendSuccess(res, 200, 'Members retrieved successfully', {
        members,
        meta: {
            total,
            page,
            totalPages: Math.ceil(total / limit)
        }
    });
});

/**
 * Get Patron Group Members
 * Returns a searchable list of all patrons in the current user's organization (patron group),
 * regardless of who directly recruited them. Used for org-wide actions like crediting a member's wallet.
 */
export const getGroupMembers = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const search = req.query.search as string;

    const page = Number(req.query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    // Only the organization leader sees the organization's patrons (client rule 2026-12-11)
    if (!user.patronGroupId || (user.isGroupPatron && !user.isOrganizationLeader)) {
        return sendSuccess(res, 200, 'Members retrieved successfully', {
            members: [],
            meta: { total: 0, page, totalPages: 0 }
        });
    }

    // Includes the leader: group patrons can't fund their own patronage wallet, so the leader credits
    // themselves from the organization balance too (used by the Credit Member modal).
    const where: any = {
        patronGroupId: user.patronGroupId,
        role: ROLES.PATRON,
    };

    if (search) {
        where.OR = [
            { name: { contains: search } },
            { email: { contains: search } },
        ];
    }

    const [members, total] = await Promise.all([
        prisma.user.findMany({
            where,
            select: {
                id: true,
                name: true,
                email: true,
                phone: true,
                patronId: true,
                createdAt: true,
                _count: {
                    select: { patronees: true }
                }
            },
            orderBy: { name: 'asc' },
            skip,
            take: limit,
        }),
        prisma.user.count({ where })
    ]);

    return sendSuccess(res, 200, 'Members retrieved successfully', {
        members,
        meta: {
            total,
            page,
            totalPages: Math.ceil(total / limit)
        }
    });
});

/**
 * Get Patron Beneficiaries
 * Returns all beneficiaries linked to patrons in the current organization
 */
export const getBeneficiaries = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;

    const page = Number(req.query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    let beneficiaryFilter: any = {
        role: ROLES.CUSTOMER,
        status: true // Only activated customers
    };

    if (!user.patronId) {
        // Top-level patron: see own beneficiaries + all members' beneficiaries
        // Members are people where patronId is the current user.id and role is PATRON
        const members = await prisma.user.findMany({
            where: { patronId: user.id, role: ROLES.PATRON },
            select: { id: true }
        });
        const memberIds = members.map(m => m.id);
        beneficiaryFilter.patronId = { in: [...memberIds, user.id] };
    } else {
        // Member patron: see only own direct beneficiaries
        beneficiaryFilter.patronId = user.id;
    }

    const [beneficiaries, total] = await Promise.all([
        prisma.user.findMany({
            where: beneficiaryFilter,
            select: {
                id: true,
                name: true,
                username: true,
                email: true,
                phone: true,
                createdAt: true,
                patron: {
                    select: {
                        id: true,
                        name: true
                    }
                }
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.user.count({ where: beneficiaryFilter })
    ]);

    return sendSuccess(res, 200, 'Beneficiaries retrieved successfully', {
        beneficiaries,
        meta: {
            total,
            page,
            totalPages: Math.ceil(total / limit)
        }
    });
});

/**
 * Create a new Patron Group
 */
export const createGroup = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    // Currently disabled in PHP, but implemented here for completeness
    // return next(new AppError('This feature is currently unavailable', 400));

    const user = (req as any).user;
    const { name, amount, type, plan } = req.body;

    if (user.role !== ROLES.PATRON) {
        return next(new AppError('Unauthorized. Only patrons can manage organizations.', 403));
    }

    // If they have a group, check if it's funded
    if (user.patronGroupId) {
        const qualifyingTransaction = await prisma.patronGroupTransaction.findFirst({
            where: {
                patronGroupId: user.patronGroupId,
                type: 'credit',
                status: 'success',
                // We don't check amount here, if they have ANY success activation credit, they are funded
            }
        });

        if (qualifyingTransaction) {
            return next(new AppError('Your organization is already established and funded.', 400));
        }
    }

    const patronType = type || user.pendingPatronType || 'individual';
    const patronPlan = plan || 'bronze';
    let planConfig: any = null;

    if (patronType === 'group') {
        planConfig = await (prisma as any).patronPlan.findUnique({
            where: { name: patronPlan as string }
        });

        if (!planConfig) {
            return next(new AppError('Invalid patron plan selected', 400));
        }

        if (amount < planConfig.minAmount || amount > planConfig.maxAmount) {
            return next(new AppError(`Amount for ${patronPlan} plan must be between ₦${planConfig.minAmount.toLocaleString()} and ₦${planConfig.maxAmount.toLocaleString()}`, 400));
        }
    } else {
        if (amount < 1000000) {
            return next(new AppError('Amount must be at least 1,000,000 for individual patrons', 400));
        }
    }

    // Logic for card debit or virtual account generation would go here
    // For now, following PHP logic but creating the group directly as if payment succeeded
    
    const paga = new PagaService();
    const charge = paga.calculateCharge(amount);
    const totalAmount = amount + charge;
    const reference = paga.generateReference('PG_FUND');

    const result = await paga.generateVirtualAccount(
        totalAmount,
        name,
        user.phone || '',
        reference,
        user.email
    );

    if (!result.success) {
        return next(new AppError(result.error || 'Failed to generate payment details. Please try again.', 500));
    }

    const paymentData = result.data;

    const response = await prisma.$transaction(async (tx) => {
        let group;
        if (user.patronGroupId) {
            // Update existing unfunded group
            group = await tx.patronGroup.update({
                where: { id: user.patronGroupId },
                data: {
                    name: name.toLowerCase(),
                    ...(planConfig ? { plan: { connect: { id: planConfig.id } } } : {}),
                }
            });
        } else {
            // Create new group
            group = await tx.patronGroup.create({
                data: {
                    name: name.toLowerCase(),
                    owner: { connect: { id: BigInt(user.id) } },
                    type: patronType,
                    ...(planConfig ? { plan: { connect: { id: planConfig.id } } } : {}),
                }
            });

            await tx.user.update({
                where: { id: user.id },
                data: { 
                    patronGroupId: group.id,
                    pending_patron_type: null
                }
            });
        }

        // Cancel previous pending transactions for this group (to avoid confusion)
        await tx.patronGroupTransaction.updateMany({
            where: {
                patronGroupId: group.id,
                status: 'pending',
                type: 'credit'
            },
            data: { status: 'failed' } // Mark as failed/cancelled
        });

        // Create new pending transaction with new amount/charge
        await tx.patronGroupTransaction.create({
            data: {
                patronGroupId: group.id,
                amount: amount,
                charge: charge,
                reference: reference,
                type: 'credit',
                status: 'pending',
                description: `Organization activation funding for ${name} (${planConfig?.name || 'Standard'} Plan)`
            }
        });

        return {
            group,
            payment: {
                bank_name: paymentData.bank_name,
                account_number: paymentData.virtual_account,
                account_name: paymentData.account_name,
                amount: totalAmount,
                subtotal: amount,
                charge: charge,
                reference: reference,
                expires_at: paymentData.expires_at,
                // FundOrganizationModal reads the bank details from here
                account_detail: {
                    bank_name: paymentData.bank_name,
                    account_name: paymentData.account_name,
                    account_number: paymentData.virtual_account,
                    expiry_date: paymentData.expires_at,
                }
            }
        };
    });

    return sendSuccess(res, 201, 'Organization created. Please fund to activate.', response);
});

/**
 * Top up an already funded organization's balance.
 *
 * Only the organization owner can do this. It creates a pending group credit with a PG_FUND reference and
 * a Paga virtual account; the existing Paga webhook (processPatronGroupFunding) marks it successful once the
 * transfer lands, which adds it to the organization balance. The plan is left unchanged.
 */
export const topUpGroup = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const amount = Number(req.body.amount);

    if (user.role !== ROLES.PATRON || !user.patronGroupId) {
        return next(new AppError('You need an organization to top up.', 403));
    }

    const group = await prisma.patronGroup.findUnique({ where: { id: user.patronGroupId } });

    if (!group || group.userId !== user.id) {
        return next(new AppError('Only the organization leader can top up the organization balance.', 403));
    }

    // PHP-created organizations have a NULL type, so only an explicit 'individual' is excluded.
    if (group.type === 'individual') {
        return next(new AppError('Only group organizations have an organization balance to top up.', 400));
    }

    const activated = await prisma.patronGroupTransaction.findFirst({
        where: { patronGroupId: group.id, type: 'credit', status: 'success' }
    });

    if (!activated) {
        return next(new AppError('Complete your organization activation funding before topping up.', 400));
    }

    const paga = new PagaService();
    const charge = paga.calculateCharge(amount);
    const totalAmount = amount + charge;
    const reference = paga.generateReference('PG_FUND'); // PG_FUND prefix routes the webhook to processPatronGroupFunding

    const result = await paga.generateVirtualAccount(totalAmount, group.name || user.name, user.phone || '', reference, user.email);

    if (!result.success) {
        return next(new AppError(result.error || 'Failed to generate payment details. Please try again.', 500));
    }

    await prisma.patronGroupTransaction.create({
        data: {
            patronGroupId: group.id,
            userId: user.id,
            amount,
            charge,
            reference,
            type: 'credit',
            status: 'pending',
            description: 'Organization top-up'
        }
    });

    return sendSuccess(res, 201, 'Top-up initiated. Transfer the amount to the account below.', {
        reference,
        amount: totalAmount,
        subtotal: amount,
        charge,
        account_detail: {
            bank_name: result.data.bank_name,
            account_name: result.data.account_name,
            account_number: result.data.virtual_account,
            expiry_date: result.data.expires_at,
        }
    });
});

/**
 * Add a new patron member to the group
 */
export const addMember = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const { name, email, phone, password: providedPassword } = req.body;

    // Only top-level patrons (those without a patronId) can add members
    if (user.role !== ROLES.PATRON || (user.patronId)) {
        return next(new AppError('Unauthorized. Only individual patrons or patrons with an organization can add members.', 403));
    }

    const existingUser = await prisma.user.findFirst({
        where: { OR: [{ email }, { phone }] }
    });

    if (existingUser) {
        return next(new AppError('User with this email or phone already exists', 400));
    }

    // Generate unique username
    let username = '';
    let usernameExists = true;
    while (usernameExists) {
        username = crypto.randomBytes(5).toString('hex'); // 10 chars
        const count = await prisma.user.count({ where: { username } });
        if (count === 0) usernameExists = false;
    }

    const password = providedPassword || Math.random().toString(36).slice(-8);
    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = await prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
            data: {
                name,
                email,
                phone,
                username,
                role: ROLES.PATRON,
                patronId: user.id,
                password: hashedPassword,
                status: true,
                accountState: 1
            }
        });

        // Create wallets for the member (direct and patronage)
        await WalletService.createWallets(createdUser.id, ROLES.PATRON, tx, [WalletType.direct]);

        return createdUser;
    });

    // Send SMS and login details email
    if (process.env.NODE_ENV === 'production') {
        await addSmsJob(phone, `Your patron account has been created. Email: ${email} Password: ${password}`);
        await addWelcomeEmailJob(
            email,
            name,
            password,
            `You've been added as a member on Trisonet. Use the credentials below to log in and get started.`
        );
    }

    return sendSuccess(res, 201, 'Patron member created successfully', {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        password // Returning temporary password for convenience in development
    });
});

/** A patron facilitator (member patron) recruited by the logged-in patron, or null. */
const findOwnFacilitator = async (leaderId: bigint, facilitatorId: string) => {
    let id: bigint;
    try { id = BigInt(facilitatorId); } catch { return null; }
    return prisma.user.findFirst({
        where: { id, patronId: leaderId, role: ROLES.PATRON, deletedAt: null },
        select: { id: true, name: true, isDeactivated: true },
    });
};

/**
 * Deactivate or reactivate a patron facilitator. A deactivated facilitator can't log in (open sessions end
 * on their next request) and their referral link can't register customers on the leader's wallet.
 * Uses users.is_deactivated, the same suspension flag the PHP admin uses.
 */
export const setFacilitatorStatus = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const facilitator = await findOwnFacilitator(user.id, req.params.id as string);
    if (!facilitator) {
        return next(new AppError('Patron facilitator not found', 404));
    }

    const deactivate = !req.body.active;
    await prisma.user.update({
        where: { id: facilitator.id },
        // clearing the refresh token ends their session straight away instead of at token expiry
        data: deactivate ? { isDeactivated: true, refreshToken: null } : { isDeactivated: false },
    });

    return sendSuccess(res, 200, deactivate
        ? `${facilitator.name} has been deactivated. They can no longer log in or register customers.`
        : `${facilitator.name} has been reactivated.`, { id: facilitator.id, isDeactivated: deactivate });
});

/**
 * Delete a patron facilitator (soft delete, like every other account deletion). Customers they brought in
 * stay in the leader's network. Refused while they still have commission in their wallet, so nobody's
 * money disappears: they withdraw first, or the leader deactivates them instead.
 */
export const deleteFacilitator = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const facilitator = await findOwnFacilitator(user.id, req.params.id as string);
    if (!facilitator) {
        return next(new AppError('Patron facilitator not found', 404));
    }

    const balances = await prisma.wallet.findMany({
        where: { userId: facilitator.id, amount: { gt: 0 } },
        select: { type: true, amount: true },
    });
    if (balances.length > 0) {
        const total = balances.reduce((sum, w) => sum + Number(w.amount), 0);
        return next(new AppError(
            `${facilitator.name} still has ₦${total.toLocaleString()} in their wallet. Ask them to withdraw it first, or deactivate them instead.`,
            400,
        ));
    }

    await prisma.user.update({
        where: { id: facilitator.id },
        data: { deletedAt: new Date(), isDeactivated: true, refreshToken: null },
    });

    return sendSuccess(res, 200, `${facilitator.name} has been deleted.`, { id: facilitator.id });
});

export const createOrganizationCoPatron = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const { name, email, phone, password: providedPassword } = req.body;

    // Only top-level patrons (those without a patronId) can add members
    if (user.role !== ROLES.PATRON || !user.patronGroupId) {
        return next(new AppError('Unauthorized. Only patron organization leader can add sub-patrons', 403));
    }

    const patronGroup = await prisma.patronGroup.findUnique({
        where: { id: user.patronGroupId }
    });

    if (patronGroup?.userId !== user.id) {
        return next(new AppError('Unauthorized. Only organization leader can add sub-patrons', 403));
    }

    // An organization holds at most MAX_PATRONS_PER_GROUP patrons, the leader included (same rule as PHP createPatron).
    const patronCount = await prisma.user.count({
        where: { patronGroupId: user.patronGroupId, role: ROLES.PATRON }
    });
    if (patronCount >= MAX_PATRONS_PER_GROUP) {
        return next(new AppError(`Your organization is full: you can add up to ${MAX_PATRONS_PER_GROUP - 1} patrons (${MAX_PATRONS_PER_GROUP} in total with you as leader).`, 400));
    }

    const existingUser = await prisma.user.findFirst({
        where: { OR: [{ email }, { phone }] }
    });

    if (existingUser) {
        return next(new AppError('User with this email or phone already exists', 400));
    }

    // Generate unique username
    let username = '';
    let usernameExists = true;
    while (usernameExists) {
        username = crypto.randomBytes(5).toString('hex'); // 10 chars
        const count = await prisma.user.count({ where: { username } });
        if (count === 0) usernameExists = false;
    }

    const password = providedPassword || Math.random().toString(36).slice(-8);
    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = await prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
            data: {
                name,
                email,
                phone,
                username,
                role: ROLES.PATRON,
                patronId: null,
                patronGroupId: user.patronGroupId,
                password: hashedPassword,
                status: true,
                accountState: 1
            }
        });

        // Create wallets for the member (direct and patronage)
        await WalletService.createWallets(createdUser.id, ROLES.PATRON, tx, [WalletType.indirect, WalletType.patronage, WalletType.earning]);

        return createdUser;
    });

    // Send SMS and login details email
    if (process.env.NODE_ENV === 'production') {
        await addSmsJob(phone, `Your patron account has been created. Email: ${email} Password: ${password}`);
        await addWelcomeEmailJob(
            email,
            name,
            password,
            `You've been added as a sub-patron to ${patronGroup?.name || 'your organization'} on Trisonet. You now have full leadership access to help manage members, funds, and growth alongside the rest of your team. Use the credentials below to log in and get started.`
        );
    }

    return sendSuccess(res, 201, 'Patron member created successfully', {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        password // Returning temporary password for convenience in development
    });

});

/**
 * Credit a patron member's wallet from organization balance
 */
export const creditMember = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const { amount, member_id } = req.body;
    const memberId = BigInt(member_id);

    if (!user.patronGroupId || user.role !== ROLES.PATRON) {
        return next(new AppError('Unauthorized', 403));
    }

    const patronGroup = await prisma.patronGroup.findUnique({
        where: { id: user.patronGroupId }
    });

    if (!patronGroup || patronGroup.userId !== user.id) {
        return next(new AppError('Unauthorized to manage this group', 403));
    }

    // Get group balance
    const [credits, debits] = await Promise.all([
        prisma.patronGroupTransaction.aggregate({
            where: { patronGroupId: patronGroup.id, type: 'credit', status: 'success' },
            _sum: { amount: true }
        }),
        prisma.patronGroupTransaction.aggregate({
            where: { patronGroupId: patronGroup.id, type: 'debit', status: 'success' },
            _sum: { amount: true }
        })
    ]);
    const groupBalance = (Number(credits._sum.amount) || 0) - (Number(debits._sum.amount) || 0);

    if (amount > groupBalance) {
        return next(new AppError('Insufficient organization wallet balance', 400));
    }

    const member = await prisma.user.findFirst({
        where: { id: memberId, patronGroupId: patronGroup.id, role: ROLES.PATRON }
    });

    if (!member) {
        return next(new AppError('Sub-patron not found in your organization', 404));
    }

    const transaction = await prisma.$transaction(async (tx) => {
        // Find or create patronage wallet for member
        let wallet = await tx.wallet.findFirst({
            where: { userId: memberId, type: 'patronage' }
        });

        if (!wallet) {
            wallet = await tx.wallet.create({
                data: { userId: memberId, type: 'patronage', amount: 0 }
            });
        }

        // Increment member wallet
        await tx.wallet.update({
            where: { id: wallet.id },
            data: { amount: { increment: amount } }
        });

        // Create group transaction record (debit)
        const groupTx = await tx.patronGroupTransaction.create({
            data: {
                patronGroupId: patronGroup.id,
                amount: amount,
                charge: 0,
                type: 'debit',
                userId: user.id,
                reference: `PATRON-CREDIT-${crypto.randomUUID()}`,
                description: `Credited patron NAME: ${member.name}, Email: ${member.email} with amount ${amount}`,
                walletId: wallet.id,
                status: 'success'
            }
        });

        return groupTx;
    });

    return sendSuccess(res, 200, 'Member credited successfully', transaction);
});

/**
 * Initiate patronage wallet funding (individual patrons). For a group leader this funds the organization
 * balance instead; other group patrons are refused.
 */
export const initiateFunding = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const { amount } = req.body;

    const isDev = user.username?.startsWith('developer_test_');
    const minAmount = isDev ? 100 : 1000;

    if (amount < minAmount) {
        return next(new AppError(`Minimum funding amount is ₦${minAmount.toLocaleString()}`, 400));
    }

    const serviceCharge = isDev ? 0 : 50000;
    const totalAmount = isDev ? 100 : (amount + serviceCharge);

    // Group patrons never fund their own patronage wallet: the leader funds the organization balance and
    // credits patronage wallets from it, so organization members keep contributing through the organization.
    if (user.isGroupPatron) {
        if (!user.isOrganizationLeader) {
            return next(new AppError("As a sub-patron in an organization you can't fund your patron wallet yourself. Your organization leader credits it from the organization balance.", 403));
        }

        const group = await prisma.patronGroup.findUnique({ where: { id: user.patronGroupId }, select: { id: true, name: true } });
        if (!group) {
            return next(new AppError('Organization not found', 404));
        }

        const reference = pagaService.generateReference('PG_FUND'); // PG_FUND routes the webhook to processPatronGroupFunding
        const va = await pagaService.generateVirtualAccount(totalAmount, group.name || user.name, user.phone || '', reference, user.email);
        if (!va.success) {
            return next(new AppError(va.error || 'Failed to generate payment details. Please try again.', 500));
        }

        await prisma.patronGroupTransaction.create({
            data: {
                patronGroupId: group.id,
                userId: user.id,
                amount: isDev ? totalAmount : amount, // only the principal lands in the organization balance
                charge: serviceCharge,
                reference,
                type: 'credit',
                status: 'pending',
                description: 'Organization funding'
            }
        });

        return sendSuccess(res, 200, 'Funding initiated', {
            reference,
            amount: totalAmount,
            account_detail: {
                account_name: va.data.account_name,
                bank_name: va.data.bank_name,
                account_number: va.data.virtual_account,
                expiry_date: va.data.expires_at,
            }
        });
    }

    const paymentService = new PaymentService();
    const result = await paymentService.initiatePatronageWalletFunding(BigInt(user.id), totalAmount, user);

    // Track this payment attempt for activation verification
    const activationPayment = await (prisma as any).patronActivationPayment.create({
        data: { amount: totalAmount, status: 0, reference: result.reference, charges: serviceCharge }
    });
    
    await (prisma as any).userPatronActivationPivotTable.create({
        data: { userId: BigInt(user.id), patronActivationPaymentId: activationPayment.id }
    });

    return sendSuccess(res, 200, 'Funding initiated', result);
});

/**
 * Check funding status
 */
export const checkFundingStatus = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reference = req.params.reference as string;

    // Organization payments (activation and top-up) are tracked on the group transaction itself, not in
    // manually_fundings, so report that row's real status instead of treating "no manual record" as paid.
    if (reference.startsWith('PG_FUND')) {
        const groupTx = await prisma.patronGroupTransaction.findFirst({
            where: { reference, type: 'credit' },
            select: { status: true }
        });
        const status = groupTx?.status === 'success' ? 'success' : groupTx?.status === 'failed' ? 'failed' : 'pending';
        return sendSuccess(res, 200, 'Transaction status checked', { status });
    }

    // 1. Check if the funding record still exists in our DB
    const fundingRecord = await prisma.manuallyFunding.findFirst({
        where: { receipt: reference }
    });

    // 2. If record is gone, payment was processed — mark activation payment as confirmed
    if (!fundingRecord) {
        const activationPayment = await (prisma as any).patronActivationPayment.findFirst({
            where: { reference }
        });
        if (activationPayment && activationPayment.status !== 1) {
            await (prisma as any).patronActivationPayment.update({
                where: { id: activationPayment.id },
                data: { status: 1 }
            });
        }
        return sendSuccess(res, 200, 'Transaction status checked', { status: 'success' });
    }

    return sendSuccess(res, 200, 'Transaction status checked', { status: 'pending' });
});

/**
 * Send OTP for Patron Withdrawal Authentication
 */
export const sendWithdrawalOtp = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;

    if (user.role !== ROLES.PATRON) {
        return next(new AppError('Unauthorized', 403));
    }

    const otp = Math.floor(100000 + Math.random() * 900000);

    await prisma.user.update({
        where: { id: user.id },
        data: {
            sponsorWithdrawalOtp: otp,
            sponsorWithdrawalOtpSentAt: new Date()
        }
    });

    // Send Mail using Termii
    await addOtpEmailJob(user.email || user.username || '', otp.toString());

    return sendSuccess(res, 200, 'Withdrawal OTP sent successfully');
});

/**
 * Get all patron plans
 */
export const getPlans = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const plans = await (prisma as any).patronPlan.findMany({
        orderBy: { minAmount: 'asc' }
    });

    return sendSuccess(res, 200, 'Patron plans retrieved successfully', plans);
});

/**
 * Get unified transaction history for a patron
 */
export const getTransactionsHistory = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
        prisma.withDrawal.findMany({
            where: { userId: user.id },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit
        }),
        prisma.withDrawal.count({
            where: { userId: user.id }
        })
    ]);

    const formattedTransactions = transactions.map(tx => ({
        id: tx.id.toString(),
        type: 'debit',
        category: 'Withdrawal',
        amount: Number(tx.amount),
        description: `Withdrawal to ${tx.bankName} (${tx.accountNumber})`,
        status: tx.isPaid === 1 ? 'success' : tx.isPaid === 2 ? 'pending' : 'failed',
        createdAt: tx.createdAt,
        reference: tx.reference || tx.paystackRef || tx.pagaRef
    }));

    return sendSuccess(res, 200, 'Withdrawal history retrieved successfully', {
        transactions: formattedTransactions,
        meta: {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit)
        }
    });
});

/**
 * Get earning dashboard for patrons
 */
export const getEarningDashboard = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    // Fetch earning wallet, indirect wallet (GKWTH), transactions, and last conversion
    const [earningWallet, indirectWallet, transactions, totalTransactions, conversionRateSetting] = await Promise.all([
        prisma.wallet.findFirst({
            where: { userId: user.id, type: WalletType.earning }
        }),
        prisma.wallet.findFirst({
            where: { userId: user.id, type: WalletType.indirect }
        }),
        prisma.earningTransaction.findMany({
            where: { wallets: { userId: user.id } },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit
        }),
        prisma.earningTransaction.count({
            where: { wallets: { userId: user.id } }
        }),
        prisma.setting.findUnique({
            where: { key: 'asset_gkwth_conversion_rate' }
        })
    ]);

    const conversionRate = Number(conversionRateSetting?.value) || 1;
    const assetBalance = Number(earningWallet?.amount) || 0;
    
    // Fetch last conversion for the 7-day check
    const lastConversion = earningWallet ? await prisma.earningTransaction.findFirst({
        where: { 
            walletId: earningWallet.id,
            reference: { startsWith: 'CONV-' }
        },
        orderBy: { createdAt: 'desc' }
    }) : null;

    // Calculate limits
    const maxConvertibleAmount = assetBalance * 0.5;
    let nextAllowedConversionDate = null;
    if (lastConversion && lastConversion.createdAt) {
        const sevenDaysInMs = 7 * 24 * 60 * 60 * 1000;
        nextAllowedConversionDate = new Date(new Date(lastConversion.createdAt).getTime() + sevenDaysInMs);
    }

    return sendSuccess(res, 200, 'Earning dashboard retrieved successfully', {
        assetBalance,
        gkwthBalance: indirectWallet?.amount || 0,
        conversionRate,
        maxConvertibleAmount,
        nextAllowedConversionDate,
        transactions,
        meta: {
            total: totalTransactions,
            page,
            limit,
            totalPages: Math.ceil(totalTransactions / limit)
        }
    });
});

/**
 * Convert assets to GKWTH
 */
export const convertEarnings = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const { amount } = req.body;

    if (!amount || amount <= 0) {
        throw new AppError('Invalid amount to convert', 400);
    }

    // Fetch conversion rate
    const conversionRateSetting = await prisma.setting.findUnique({
        where: { key: 'asset_gkwth_conversion_rate' }
    });
    const conversionRate = Number(conversionRateSetting?.value) || 1;
    const convertedAmount = Number(amount) / conversionRate;

    await prisma.$transaction(async (tx) => {
        // Fetch wallets within transaction for locking
        const earningWallet = await tx.wallet.findFirst({
            where: { userId: user.id, type: WalletType.earning }
        });

        const indirectWallet = await tx.wallet.findFirst({
            where: { userId: user.id, type: WalletType.indirect }
        });

        if (!indirectWallet) {
            throw new AppError('GKWTH wallet not found', 404);
        }

        if (!earningWallet || Number(earningWallet.amount) < Number(amount)) {
            throw new AppError('Insufficient asset balance', 400);
        }

        // Enforce 50% limit
        const limit = Number(earningWallet.amount) * 0.5;
        if (Number(amount) > limit) {
            throw new AppError(`You can only convert up to 50% of your asset balance (${limit.toFixed(2)})`, 400);
        }

        // Check 7-day interval
        const lastTranx = await tx.earningTransaction.findFirst({
            where: { 
                walletId: earningWallet.id, 
                reference: { startsWith: 'CONV-' } 
            },
            orderBy: { createdAt: 'desc' }
        });

        if (lastTranx && lastTranx.createdAt) {
            const sevenDaysInMs = 7 * 24 * 60 * 60 * 1000;
            const nextAllowedDate = new Date(new Date(lastTranx.createdAt).getTime() + sevenDaysInMs);
            
            if (new Date() < nextAllowedDate) {
                throw new AppError(`You can only convert once every 7 days. Next conversion available after ${nextAllowedDate.toLocaleString()}`, 400);
            }
        }

        // Debit earning wallet
        await tx.wallet.update({
            where: { id: earningWallet.id },
            data: { amount: { decrement: Number(amount) } }
        });

        // Credit indirect wallet
        await tx.wallet.update({
            where: { id: indirectWallet.id },
            data: { amount: { increment: convertedAmount } }
        });

        // Create earning transaction (debit)
        await tx.earningTransaction.create({
            data: {
                walletId: earningWallet.id,
                amount: Number(amount),
                type: 'debit',
                narration: `Conversion of ${amount} assets to ${convertedAmount.toFixed(2)} GKWTH`,
                reference: `CONV-${Date.now()}`
            }
        });
    });

    return sendSuccess(res, 200, 'Assets converted to GKWTH successfully', {
        convertedAmount,
        conversionRate
    });
});

/**
 * Admin member account only: every patron leader/group registration link with its
 * patronage balance, available slots, customers registered and commission earned.
 */
export const getAdminLinks = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;

    if (!(await PatronAdminLinkService.isAdminMember(user.id))) {
        return next(new AppError('Only the admin member account can view patron links', 403));
    }

    const report = await PatronAdminLinkService.report();
    return sendSuccess(res, 200, 'Patron links retrieved successfully', report);
});

/**
 * For the logged-in patron: whether they are the admin member account, and (for patron
 * leaders) the read-only admin member row with the slots their patronage balance funds.
 */
export const getAdminMemberInfo = asyncHandler(async (req: Request, res: Response) => {
    const user = (req as any).user;

    if (await PatronAdminLinkService.isAdminMember(user.id)) {
        return sendSuccess(res, 200, 'Admin member info retrieved successfully', { isAdminMember: true, adminMember: null });
    }

    if (user.patronId) {
        return sendSuccess(res, 200, 'Admin member info retrieved successfully', { isAdminMember: false, adminMember: null });
    }

    let link = await PatronAdminLinkService.linkForPatron(user);
    if (!link) {
        await PatronAdminLinkService.sync();
        link = await PatronAdminLinkService.linkForPatron(user);
    }

    if (!link || !link.status) {
        return sendSuccess(res, 200, 'Admin member info retrieved successfully', { isAdminMember: false, adminMember: null });
    }

    const payerId = link.patronLeaderId ? link.leader?.id : link.patronGroup?.owner?.id;
    const [balance, fee] = await Promise.all([
        PatronAdminLinkService.patronageBalance(payerId),
        PatronAdminLinkService.activationFee(),
    ]);
    // Shown to the patron so they can see exactly what the admin may use: half of their first funding only.
    const access = payerId ? await PatronAdminLinkService.adminAccess(payerId, balance, fee) : null;

    return sendSuccess(res, 200, 'Admin member info retrieved successfully', {
        isAdminMember: false,
        adminMember: {
            name: 'Trisonet (admin)',
            patronageBalance: balance,
            activationFee: fee,
            availableSlots: access?.adminSlots ?? 0,
            firstFunding: access?.firstFunding ?? 0,
            firstFundingSlots: access?.firstFundingSlots ?? 0,
            adminQuota: access?.adminQuota ?? 0,
            adminUsed: access?.adminUsed ?? 0,
            registrations: access?.registrations ?? 0,
            status: access?.status ?? 'not_funded',
        },
    });
});
