import { PagaService } from './../services/paga.service';
import { asyncHandler } from "../middlewares/asyncHandler"
import { prisma } from "../config/prisma"
import { sendSuccess } from '../utils/responseWrapper'
import { NextFunction, Request, Response } from "express"
import { paginate } from "../utils/pagination"
import { GUARDIAN_MAX_WARDS, MAX_ASSET_DEPOT, MIGRATED_REFERRAL_TARGET, NEW_REFERRAL_SYSTEM, ROLES } from "../config/constants"
import bcrypt from "bcryptjs"
import { AppError } from "../utils/AppError"
import { getOrSetCache } from '../utils/cache';
import { getSafeUserWallets } from "../utils/prismaUtils";
import { bankAccountNameMatches } from "../utils/nameMatcher";
import { addSmsJob, addOtpEmailJob } from '../queue';
import StateMigrationService from '../services/state_migration.service';
import { PatronAdminLinkService } from '../services/patron_admin_link.service';
import { canUseCoop } from "../utils/coopAccess";
import { hasPaidPatronActivation, getGroupPatronStatus, type GroupPatronStatus } from '../services/patron_activation';
import { toPhpWallClock } from "../utils/phpClock.js";

export const getUserReferrals = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const { page, limit, search } = req.query;

    const whereClause: any = {
        referralId: req.user.id
    };

    if (search) {
        whereClause.OR = [
            { name: { contains: String(search) } },
            { email: { contains: String(search) } },
            { username: { contains: String(search) } }
        ];
    }

    const paginatedReferrals = await paginate(
        prisma.user,
        {
            where: whereClause,
            orderBy: { createdAt: 'desc' }
        },
        {
            page: Number(page),
            limit: Number(limit)
        }
    );

    sendSuccess(res, 200, 'User referrals fetched successfully', paginatedReferrals);
})


export const getAuthUser = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = { ...req.user };
    
    // Fields to exclude from response
    const sensitiveFields = [
        'password', 'emailVerificationCode', 'referralId', 'passwordResetOtp',
        'passwordResetOtpSentAt', 'rememberToken', 'withdrawalPin', 
        'withdrawalPinResetOtp', 'withdrawalPinResetOtpSentAt', 'bvn', 'refreshToken'
    ];
    sensitiveFields.forEach(field => delete user[field]);

    const wallets = await getSafeUserWallets(user.id);

    // Compute patron-specific fields
    let patronActivated = false;
    let patronPlan = null;
    let groupStatus: GroupPatronStatus = { isGroupPatron: false, isOrganizationLeader: false, organizationFunded: false };

    if (Number(user.role) === ROLES.PATRON) {
        const plan = user.patronPlanId
            ? await (prisma as any).patronPlan.findUnique({ where: { id: user.patronPlanId } })
            : user.patronGroupId
                ? await (prisma as any).patronGroup.findUnique({
                    where: { id: user.patronGroupId },
                    include: { plan: true }
                }).then((group: any) => group?.plan || null)
                : null;

        patronPlan = plan;
        groupStatus = await getGroupPatronStatus(user);
        patronActivated = (await hasPaidPatronActivation(user.id, plan?.minAmount)) ||
            // Group patrons are activated by their organization being funded, not by a payment of their own.
            groupStatus.organizationFunded ||
            // The admin member account never pays a patron plan; it works through its patron links.
            (await PatronAdminLinkService.isAdminMember(user.id));
    }

    const isPendingLevel2Migration = await prisma.pending_level2_migrations.findFirst({
        where: { user_id: user.id }
    }).then(m => !!m);

    const state = user.stateId
        ? await prisma.state.findUnique({ where: { id: user.stateId }, select: { id: true, name: true, country: { select: { name: true } } } })
            .then(s => s && { id: s.id, name: s.name, country: s.country?.name ?? null })
        : null;

    const canAccessAuction = Number(user.role) === ROLES.CUSTOMER
        && !user.isInfant
        && user.level >= 2
        && !!user.status
        && !user.blockedAt;

    const canUseCooperative = canUseCoop(user);

    sendSuccess(res, 200, 'User fetched successfully', {
        user: { ...user, wallets, patronPlan, patronActivated, isGroupPatron: groupStatus.isGroupPatron, isOrganizationLeader: groupStatus.isOrganizationLeader, isPendingLevel2Migration, canAccessAuction, canUseCooperative, state }
    });
});


export const getUserDashboardStats = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = req.user;

    const isMigrated = (user.level ?? 0) >= 2 && user.migratedAt != null;

    const [totalSales, wallets, region, regionTotalUsers, assetPriceSetting, pendingActivation, migrationSales, isPendingLevel2Migration, salesSinceMigration] = await Promise.all([
        prisma.user.count({
            where: {
                referralId: user.id,
                status: true
            }
        }),
        getSafeUserWallets(user.id),
        user.region ? Promise.resolve(user.region) : (user.regionId
            ? prisma.region.findUnique({ where: { id: BigInt(user.regionId) } })
            : Promise.resolve(null)),
        user.regionId
            ? prisma.user.count({ where: { regionId: BigInt(user.regionId), status: true, deletedAt: null } })
            : Promise.resolve(0),
        prisma.setting.findFirst({
            where: { key: 'gkwth_sale_price' }
        }),
        prisma.userActivationRequest.findFirst({
            where: {
                OR: [
                    { userId: user.id },
                    {
                        activationTeamMates: {
                            some: {
                                userId: user.id
                            }
                        }
                    }
                ],
                status: 'pending'
            }
        }),
        // Count adult referrals since the new referral system start date
        prisma.user.count({
            where: {
                referralId: user.id,
                status: true,
                isInfant: false,
                createdAt: { gte: NEW_REFERRAL_SYSTEM.start_date }
            }
        }),
        // Check if user is pending level 2 migration
        prisma.pending_level2_migrations.findFirst({
            where: { user_id: user.id }
        }).then(m => !!m),
        // Count adult referrals since migration, for migrated (level >= 2) users
        isMigrated
            ? prisma.user.count({
                where: {
                    referralId: user.id,
                    status: true,
                    createdAt: { gte: user.migratedAt },
                },
            })
            : prisma.user.count({
                where: {
                    referralId: user.id,
                    status: true,
                    createdAt: { gte: NEW_REFERRAL_SYSTEM.start_date }
                }
            })
    ])

    const activationPrice = Number(assetPriceSetting?.value) || 2500;
    const pagaCharges = 0.008062;
    const pagaVat = 0.075;
    const activationCharge = pagaCharges * (1 + pagaVat);
    const infantFormFee = 30000;

    // Migrated (level >= 2) users get a much bigger depot (2000 slots, counted from migratedAt)
    // instead of the default 10-sale cycle.
    const assetDepotTarget = isMigrated ? MIGRATED_REFERRAL_TARGET : NEW_REFERRAL_SYSTEM.target;
    const assetDepot = isMigrated
        ? Math.max(assetDepotTarget - salesSinceMigration, 0)
        : Math.max(assetDepotTarget - migrationSales, 0);

    const baseTotal = activationPrice + (user.isInfant && !user.sponsorId ? infantFormFee : 0);
    const totalWithCharge = baseTotal * (1 + activationCharge);

    sendSuccess(res, 200, 'User dashboard stats fetched successfully', {
        totalSales,
        migrationSales,
        isPendingLevel2Migration,
        wallets,
        region,
        regionTotalUsers,
        assetDepot,
        assetDepotTarget,
        hasPendingActivation: pendingActivation !== null,
        activation: {
            price: activationPrice,
            charge: activationCharge,
            infantFormFee,
            total: totalWithCharge
        }
    });
})


export const getActivationCandidates = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = req.user;

    // Only inactive customers can fetch candidates according to PHP logic
    if (user.role !== ROLES.CUSTOMER || user.status !== false) {
        return sendSuccess(res, 200, 'Activation candidates fetched successfully', []);
    }

    const candidates = await prisma.user.findMany({
        where: {
            role: ROLES.CUSTOMER,
            status: false,
            id: { not: user.id },
            userActivationRequests: {
                none: {
                    status: 'pending'
                }
            },
            activationTeamMates: {
                none: {
                    userActivationRequest: {
                        status: 'pending'
                    }
                }
            }
        },
        select: {
            id: true,
            name: true,
            username: true,
            status: true,
            isInfant: true,
            role: true,
            sponsorId: true
        }
    });

    sendSuccess(res, 200, 'Activation candidates fetched successfully', candidates);
})


export const updateProfile = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = req.user;
    const { name, phone } = req.body;

    // Next of kin: optional, but name and phone go together. Lets existing accounts add it.
    const nextOfKinName = typeof req.body.next_of_kin_name === 'string' ? req.body.next_of_kin_name.trim() : undefined;
    const nextOfKinPhone = typeof req.body.next_of_kin_phone === 'string' ? req.body.next_of_kin_phone.trim() : undefined;
    if (nextOfKinName !== undefined || nextOfKinPhone !== undefined) {
        if (!nextOfKinName || nextOfKinName.length < 2) return next(new AppError('Next of kin name is required', 400));
        if (nextOfKinName.length > 255) return next(new AppError('Next of kin name is too long', 400));
        if (!nextOfKinPhone || !/^\+?\d{10,15}$/.test(nextOfKinPhone)) return next(new AppError('Next of kin phone must be 10 to 15 digits', 400));
    }

    const updatedUser = await prisma.user.update({
        where: {
            id: user.id
        },
        data: {
            name: name || undefined,
            phone: phone || undefined,
            nextOfKinName,
            nextOfKinPhone,
        }
    });

    // Remove sensitive fields from response
    const { password, ...userResponse } = updatedUser;

    sendSuccess(res, 200, 'User profile updated successfully', userResponse);
})

export const getStateMigrationProgress = asyncHandler(async (req: any, res: Response) => {
    const progress = await StateMigrationService.getProgressForUser(req.user);
    sendSuccess(res, 200, 'State migration progress fetched successfully', progress);
})

export const selectState = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const stateId = req.body?.state_id;
    if (typeof stateId !== 'string' && typeof stateId !== 'number') return next(new AppError('Please select your state', 400));
    if (!/^\d+$/.test(String(stateId))) return next(new AppError('Invalid state', 400));

    const state = await StateMigrationService.setStateForUser(req.user, String(stateId));
    sendSuccess(res, 200, 'State saved successfully', state);
})

export const updateBankDetails = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = req.user;
    const { bank, bankUUID, accountNumber, currentPassword } = req.body;

    if (!currentPassword) {
        return next(new AppError('Password is required to update bank details', 400));
    }

    if (!accountNumber || !/^\d{10}$/.test(accountNumber)) {
        return next(new AppError('Account number must be exactly 10 digits.', 400));
    }

    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
        return next(new AppError('Invalid current password', 400));
    }

    // Re-resolve the account with Paga server-side — never trust a client-supplied account name.
    const resolved = await (new PagaService()).resolveBankDetails(bankUUID, accountNumber);
    if (!resolved.success || !resolved.data?.is_valid) {
        return next(new AppError(resolved.error || 'Could not verify this bank account. Please check the details and try again.', 400));
    }

    // The admin member is a company-run account ("Trisonet Admin"), so its payout account can't carry
    // its registered name; the account must still resolve as a real, valid account above.
    const isAdminMember = await PatronAdminLinkService.isAdminMember(user.id);
    if (!isAdminMember && !bankAccountNameMatches(user.name, resolved.data.account_name)) {
        return next(new AppError('The bank account name must match the name registered on your Trisonet account.', 400));
    }

    const updatedUser = await prisma.user.update({
        where: {
            id: user.id
        },
        data: {
            bank: bank || undefined,
            accountNumber: accountNumber || undefined,
        }
    });

    sendSuccess(res, 200, 'Bank details updated successfully');
})

export const updatePassword = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    const { currentPassword, password } = req.body;
    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    // Stop here: before this returned, a wrong current password still went on to change the password.
    if (!isPasswordValid) {
        return next(new AppError('Invalid current password', 400));
    }
    await prisma.user.update({
        where: {
            id: user.id
        },
        data: {
            password: await bcrypt.hash(password, 12)
        }
    });
    sendSuccess(res, 200, 'User password updated successfully');
})

export const getUserWards = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = req.user;
    const { search } = req.query;
    const whereClause: any = {
        guardianId: user.id,
        isInfant: true,
        role: ROLES.CUSTOMER
    }

    if (search) {
        whereClause.OR = [
            { name: { contains: String(search) } },
            { username: { contains: String(search) } }
        ];
    }

    const wards = await paginate(
        prisma.user,
        {
            where: whereClause,
            orderBy: { createdAt: 'desc' }
        },
        {
            page: Number(req.query.page),
            limit: Number(req.query.limit)
        }
    )

    return sendSuccess(res, 200, 'User wards fetched successfully', wards);
})

export const getUserWardStats = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const { id: userId } = req.user;

    const [
        unlimitedWardSlot,
        unlimitedWardPriceValue,
        limitedWardPricePerSlotValue,
        availableSlot,
        slotUsed
    ] = await Promise.all([
        prisma.guardianWardSlotPurchase.findFirst({
            where: {
                type: 'unlimited',
                userId,
                status: 'success',
                unlimitedRevokedAt: null
            }
        }),
        getOrSetCache<string>(
            'setting:unlimited_parent_ward_slot',
            3600, // 1 hour
            async () => {
                const s = await prisma.setting.findFirst({
                    where: { key: 'unlimited_parent_ward_slot' },
                    select: { value: true }
                });
                return s?.value ?? '0';
            }
        ),
        getOrSetCache<string>(
            'setting:ward_slot_purchase_price',
            3600, // 1 hour
            async () => {
                const s = await prisma.setting.findFirst({
                    where: { key: 'ward_slot_purchase_price' },
                    select: { value: true }
                });
                return s?.value ?? '0';
            }
        ),
        prisma.guardianWardSlotPurchase.aggregate({
            _sum: { quantityPurchased: true },
            where: {
                userId,
                status: 'success',
                type: 'limited'
            }
        }),
        prisma.user.count({
            where: {
                guardianId: userId,
                isInfant: true,
                role: ROLES.CUSTOMER
            }
        })
    ]);

    const paga = new PagaService();

    const wardSlotRemaining: string | number = unlimitedWardSlot
        ? 'unlimited'
        : GUARDIAN_MAX_WARDS + (availableSlot._sum.quantityPurchased ?? 0) - slotUsed;

    const rawSlotPrice = Number(limitedWardPricePerSlotValue);
    const rawUnlimitedPrice = Number(unlimitedWardPriceValue);

    const pricePerSlot = rawSlotPrice + paga.calculateCharge(rawSlotPrice);
    const unlimitedSlotPrice = rawUnlimitedPrice + paga.calculateCharge(rawUnlimitedPrice);

    sendSuccess(res, 200, 'User ward stats fetched successfully', {
        wardSlotRemaining,
        pricePerSlot,
        unlimitedSlotPrice
    });
});

export const getWardsSchoolFees = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const { id: userId } = req.user;
    const { page, limit, username } = req.query;

    const wardWhereClause: any = {
        guardianId: userId,
        isInfant: true,
        role: ROLES.CUSTOMER
    };

    if (username) {
        wardWhereClause.username = { contains: String(username) };
    }

    const wards = await prisma.user.findMany({
        where: wardWhereClause,
        select: { id: true }
    });

    const wardIds = wards.map((w: any) => w.id);

    const paginatedFees = await paginate(
        prisma.infantSchoolFee,
        {
            where: {
                userId: { in: wardIds },
                infantSchoolFeeGroupId: { not: null }
            },
            include: {
                schoolTermRef: {
                    select: { id: true, name: true }
                },
                schoolLevel: {
                    select: { id: true, name: true }
                },
                infantSchoolFeeGroup: {
                    include: {
                        user: {
                            select: {
                                id: true,
                                name: true,
                                username: true,
                                schoolUser: {
                                    select: { id: true, name: true }
                                }
                            }
                        }
                    }
                },
                user: {
                    select: { id: true, name: true, username: true }
                }
            },
            orderBy: { createdAt: 'desc' }
        },
        {
            page: Number(page),
            limit: Number(limit)
        }
    );

    sendSuccess(res, 200, 'User wards school fees fetched successfully', paginatedFees);
});

export const getUserByTransferId = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const transferId = req.params.transferId as string;
    if (!transferId) return next(new AppError('Invalid transfer ID', 400));
    if (req.user.transferId === transferId) return next(new AppError('You cannot transfer to yourself', 400));

    const user = await prisma.user.findFirst({
        where: {
            transferId,
            status: true,
            accountState: 1, // Assuming 1 is true/active in this schema's context
            isInfant: false
        },
        select: {
            id: true,
            name: true,
            transferId: true,
            status: true,
            accountState: true,
            username: true,
            country: true
        }
    });

    if (!user) {
        return next(new AppError('Invalid transfer ID or user inactive', 400));
    }

    sendSuccess(res, 200, 'User found successfully', {
        ...user,
        id: user.id.toString()
    });
});

export const sendOtpForWithdrawalPinReset = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = await prisma.user.findFirst({
        where: { id: req.user.id },
        select: {
            id: true,
            phone: true,
            email: true,
            guardianUser: {
                select: {
                    id: true,
                    phone: true,
                    email: true
                }
            }
        }
    });


    if (!user) return next(new AppError('User not found', 404));

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const phone = user.phone || user.guardianUser?.phone;
    const email = user.email || user.guardianUser?.email;
    if (!phone && !email) return next(new AppError('No phone number or email found', 400));

    await prisma.user.update({
        where: { id: user.id },
        data: {
            withdrawalPinResetOtp: otp,
            withdrawalPinResetOtpSentAt: new Date()
        }
    });

    if (phone) {
        await addSmsJob(phone, `Your withdrawal pin reset code is ${otp}`);
    }

    if (email) {
        await addOtpEmailJob(email, otp);
    }

    sendSuccess(res, 200, 'Verification code sent to your phone number and email');
});

export const verifyWithdrawalPinOtp = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const { otp } = req.body;
    const user = await prisma.user.findFirst({
        where: { id: req.user.id }
    });

    if (!user) return next(new AppError('User not found', 404));

    if (user.withdrawalPinResetOtp !== otp) return next(new AppError('Invalid OTP', 400));

    // 10 minutes max
    if (user.withdrawalPinResetOtpSentAt && user.withdrawalPinResetOtpSentAt < new Date(Date.now() - 10 * 60 * 1000)) return next(new AppError('OTP expired', 400));

    sendSuccess(res, 200, 'OTP verified successfully');
});

export const resetWithdrawalPin = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const { otp, newPin } = req.body;
    const user = await prisma.user.findFirst({
        where: { id: req.user.id }
    });

    if (!user) return next(new AppError('User not found', 404));

    if (user.withdrawalPinResetOtp !== otp) return next(new AppError('Invalid OTP', 400));

    // 10 minutes max
    if (user.withdrawalPinResetOtpSentAt && user.withdrawalPinResetOtpSentAt < new Date(Date.now() - 10 * 60 * 1000)) return next(new AppError('OTP expired', 400));

    await prisma.user.update({
        where: { id: user.id },
        data: {
            withdrawalPin: await bcrypt.hash(newPin, 12),
            withdrawalPinResetOtp: null,
            withdrawalPinResetOtpSentAt: null
        }
    });

    sendSuccess(res, 200, 'Withdrawal pin reset successfully');
});

export const sendEmailVerificationOtp = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const { email } = req.body;
    const userId = req.user.id;

    if (!email) return next(new AppError('Email is required', 400));

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) return next(new AppError('Invalid email format', 400));

    const duplicate = await prisma.user.findFirst({
        where: { email: email.toLowerCase(), id: { not: userId } }
    });
    if (duplicate) return next(new AppError('This email is already used by another account', 400));

    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    await prisma.user.update({
        where: { id: userId },
        data: {
            emailVerificationCode: `${otp}|${email.toLowerCase()}`,
            emailVerificationCodeSentAt: new Date()
        }
    });

    await addOtpEmailJob(email, otp);

    sendSuccess(res, 200, 'Verification code sent to your email');
});

export const verifyEmailOtp = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const { otp } = req.body;
    const userId = req.user.id;

    if (!otp) return next(new AppError('OTP is required', 400));

    const user = await prisma.user.findFirst({ where: { id: userId } });
    if (!user) return next(new AppError('User not found', 404));

    if (!user.emailVerificationCode) return next(new AppError('No pending email verification. Please request a new code.', 400));

    const [storedOtp, pendingEmail] = user.emailVerificationCode.split('|');

    if (storedOtp !== otp) return next(new AppError('Invalid verification code', 400));

    if (user.emailVerificationCodeSentAt && user.emailVerificationCodeSentAt < new Date(Date.now() - 10 * 60 * 1000)) {
        return next(new AppError('Verification code expired. Please request a new one.', 400));
    }

    const duplicate = await prisma.user.findFirst({
        where: { email: pendingEmail!, id: { not: userId } }
    });
    if (duplicate) return next(new AppError('This email is already used by another account', 400));

    await prisma.user.update({
        where: { id: userId },
        data: {
            email: pendingEmail!,
            emailVerifiedAt: new Date(),
            emailVerificationCode: null,
            emailVerificationCodeSentAt: null
        }
    });

    sendSuccess(res, 200, 'Email verified successfully');
});

export const getUserAwards = asyncHandler(async (req: any, res: Response, next: NextFunction) => {
    const user = req.user;
    const regionId = user.regionId;

    if (!regionId) {
        return next(new AppError('User region not found', 400));
    }

    // 1. Get user's active referral count
    const userReferralCount = await prisma.user.count({
        where: {
            referralId: user.id,
            status: true
        }
    });

    // 2. Optimized Rank Query
    // We count users in the same region with MORE active referrals OR SAME and earlier createdAt
    const rankResult: any[] = await prisma.$queryRaw`
        SELECT COUNT(*) + 1 as \`rank\`
        FROM users u
        LEFT JOIN (
            SELECT referral_id, COUNT(*) as ref_count
            FROM users
            WHERE status = 1 AND referral_id IS NOT NULL
            GROUP BY referral_id
        ) urc ON u.id = urc.referral_id
        WHERE u.region_id = ${regionId}
        AND (
            COALESCE(urc.ref_count, 0) > ${userReferralCount}
            OR (COALESCE(urc.ref_count, 0) = ${userReferralCount} AND u.created_at < ${user.createdAt ? toPhpWallClock(new Date(user.createdAt)) : null})
        )
    `;

    const rank = Number(rankResult[0]?.rank || 1);

    // 3. Fetch Prizes via Raw SQL (PrizeUser is ignored)
    const prizes: any[] = await prisma.$queryRaw`
        SELECT p.* 
        FROM prizes p
        JOIN prize_user pu ON p.id = pu.prize_id
        WHERE pu.user_id = ${user.id}
    `;

    // 4. Return Data
    const {
        password, emailVerificationCode, referralId, passwordResetOtp,
        passwordResetOtpSentAt, rememberToken, 
        withdrawalPin, withdrawalPinResetOtp, withdrawalPinResetOtpSentAt,
        referralActivateAt, infantGroupId, canWithdraw, canUseVtu,
        deletedAt, canEarn, canOptOut, canWithdrawGkwth,
        sponsorshipAcceptedAt, sponsorAgreement, sponsorshipStatus,
        sponsorLoginOtp, sponsorLoginOtpCreatedAt, influencerId,
        sponsorWithdrawalOtp, sponsorWithdrawalOtpSentAt, isDeactivated,
        sponsorId, sponsorSlot, loginYearlyCount, schoolFeesPermittedAt,
        withdrawalBypassAt, schoolId, address, sponsorClass,
        blockedAt, influencerPromoPeriodId,
        guardianId, guardianWardSlotId, patronGroupId,
        activationCardId, refreshToken,
        ...safeUser
    } = user;

    sendSuccess(res, 200, 'User awards and rank fetched successfully', {
        rank,
        user: safeUser,
        prizes
    });
});
