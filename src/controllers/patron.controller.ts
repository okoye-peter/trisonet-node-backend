import { Request, Response, NextFunction } from 'express';
import { WalletType, prisma } from '../config/prisma';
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

    let isFunded = false;
    let minRequirement = 0;

    if (user.patronGroupId) {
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

            // Get transactions
            [transactions, totalTransactions] = await Promise.all([
                prisma.patronGroupTransaction.findMany({
                    where: { patronGroupId: patronGroup.id, status: 'success' },
                    include: {
                        user: { select: { id: true, name: true } },
                        wallet: { select: { id: true, user: { select: { id: true, name: true } } } }
                    },
                    orderBy: { createdAt: 'desc' },
                    skip,
                    take: limit,
                }),
                prisma.patronGroupTransaction.count({ where: { patronGroupId: patronGroup.id } })
            ]);
        }
    }

    // Get members (patrons directly recruited by this user)
    const [members, totalMembers] = await Promise.all([
        prisma.user.findMany({
            where: { patronId: user.id, role: ROLES.PATRON },
            select: {
                id: true,
                name: true,
                email: true,
                phone: true,
                patronId: true,
                createdAt: true,
                _count: {
                    select: { patronees: true } // Beneficiaries
                }
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.user.count({ where: { patronId: user.id, role: ROLES.PATRON } })
    ]);

    // Get co-patrons (users in the same group with no patronId, excluding current user)
    const coPatrons = await prisma.user.findMany({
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

    // Get total patrons in the group (including logged in user)
    const totalPatrons = await prisma.user.count({
        where: { patronGroupId: user.patronGroupId, role: ROLES.PATRON }
    });

    // Get total beneficiaries for all patrons in the group
    // First get all patron IDs in the group
    const allPatronInGroup = await prisma.user.findMany({
        where: { patronGroupId: user.patronGroupId, role: ROLES.PATRON },
        select: { id: true }
    });
    const allPatronIds = allPatronInGroup.map(p => p.id);
    const totalBeneficiaries = await prisma.user.count({
        where: { patronId: { in: allPatronIds }, role: ROLES.CUSTOMER }
    });

    return sendSuccess(res, 200, 'Dashboard data retrieved successfully', {
        patronGroup: patronGroup ? {
            ...patronGroup,
            planName: (patronGroup as any).plan?.name || 'Organization',
            balance,
            isFunded,
            minRequirement
        } : null,
        members,
        coPatrons,
        transactions,
        meta: {
            totalMembers: totalMembers,
            totalPatrons,
            maxPatrons: MAX_PATRONS_PER_GROUP,
            totalBeneficiaries,
            walletBalance: balance,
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
                page,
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
        patronId: user.id, // Members are those directly recruited by the user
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

    if (!user.patronGroupId) {
        return sendSuccess(res, 200, 'Members retrieved successfully', {
            members: [],
            meta: { total: 0, page, totalPages: 0 }
        });
    }

    const where: any = {
        patronGroupId: user.patronGroupId,
        role: ROLES.PATRON,
        id: { not: user.id },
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
                expires_at: paymentData.expires_at
            }
        };
    });

    return sendSuccess(res, 201, 'Organization created. Please fund to activate.', response);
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

export const createOrganizationCoPatron = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const { name, email, phone, password: providedPassword } = req.body;

    // Only top-level patrons (those without a patronId) can add members
    if (user.role !== ROLES.PATRON || !user.patronGroupId) {
        return next(new AppError('Unauthorized. Only patron organization leader can add co-patrons', 403));
    }

    const patronGroup = await prisma.patronGroup.findUnique({
        where: { id: user.patronGroupId }
    });

    if (patronGroup?.userId !== user.id) {
        return next(new AppError('Unauthorized. Only organization leader can add co-patrons', 403));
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
            `You've been added as a co-patron to ${patronGroup?.name || 'your organization'} on Trisonet. You now have full leadership access to help manage members, funds, and growth alongside the rest of your team. Use the credentials below to log in and get started.`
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
        return next(new AppError('Patron member not found in your organization', 404));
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
 * Initiate patronage wallet funding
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
    const round = payerId ? await PatronAdminLinkService.roundState(link, payerId, balance, fee) : null;

    return sendSuccess(res, 200, 'Admin member info retrieved successfully', {
        isAdminMember: false,
        adminMember: {
            name: 'Trisonet (admin)',
            patronageBalance: balance,
            activationFee: fee,
            availableSlots: round?.adminSlots ?? 0,
            membersRemaining: round?.membersRemaining ?? 0,
            roundStatus: round?.status ?? 'needs_funding',
        },
    });
});
