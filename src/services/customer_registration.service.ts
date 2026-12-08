import bcrypt from "bcryptjs";
import { prisma, WalletType, User, Prisma } from "../config/prisma.js";
import RegionService from "./region.service.js";
import { ROLES, INFANT_FORM_FEE, NEW_REFERRAL_SYSTEM, MIGRATED_REFERRAL_TARGET } from "../config/constants.js";
import { handleReferral } from "./referral.service.js";
import WalletService from "./wallet.service.js";
import { AccountActivationService } from "./account_activation.service.js";
import { AppError } from "../utils/AppError.js";
import StateMigrationService from "./state_migration.service.js";
import { PatronAdminLinkService } from "./patron_admin_link.service.js";
import { CommissionLogService } from "./commission_log.service.js";

interface UserRequestData {
    name: string;
    username: string;
    email: string;
    phone: string;
    region_id: string;
    country: string;
    state_id?: string | null;
    next_of_kin_name?: string | null;
    next_of_kin_phone?: string | null;
    password: string;
    confirm_password: string;
    referral_id: string;
    activation_code?: string;
    picture_url?: string | null;
}

export const createUser = async (data: UserRequestData) => {
    const { region_id, country, state_id, next_of_kin_name, next_of_kin_phone, password, picture_url } = data;
    let { activation_code } = data;
    const name = (data.name ?? '').trim().replace(/\s+/g, ' ');
    const email = (data.email ?? '').trim();
    const phone = (data.phone ?? '').trim();
    const username = (data.username ?? '').trim().toLowerCase();
    const referral_id = (data.referral_id ?? '').trim();
    if (name.split(' ').length < 2) {
        throw new AppError('Please provide your full name (first and last name)', 400);
    }

    // Admin member link (?ref=adm_...): the patron's patronage wallet pays for activation,
    // so an activation code is never consumed alongside it. Throws if the link can't be used.
    const adminLink = await PatronAdminLinkService.resolve(referral_id);
    if (adminLink) activation_code = undefined;

    // Run all independent checks in parallel
    const countryId = await StateMigrationService.resolveCountryId(country);

    const [existingUser, activationCard, regionLimitReached, referral, hashedPassword, stateId] = await Promise.all([
        // Same rule as PHP: a username can't be reused by anyone (it is the referral code), but an email or
        // phone is only taken if another live customer has it; deleted accounts, patrons, sponsors etc. don't block.
        prisma.user.findFirst({
            where: {
                deletedAt: null,
                OR: [
                    { username },
                    { role: ROLES.CUSTOMER, email },
                    { role: ROLES.CUSTOMER, phone },
                ],
            },
            select: { email: true, username: true, phone: true, role: true },
        }),
        activation_code
            ? prisma.activationCard.findFirst({
                where: { code: activation_code },
                include: { _count: { select: { usersWithCard: true } } },
            })
            : null,
        RegionService.isRegionLimitReached(BigInt(region_id), ROLES.CUSTOMER),
        adminLink
            ? houseReferral()
            : handleReferral(referral_id, region_id, undefined, ROLES.CUSTOMER),
        bcrypt.hash(password, 12),
        // The new user counts toward this state's weekly migration target, regardless of the referrer's state.
        StateMigrationService.resolveRegistrationState(state_id, countryId),
    ]);

    if (existingUser) {
        const isCustomer = existingUser.role === ROLES.CUSTOMER;
        if (isCustomer && existingUser.email?.toLowerCase() === email.toLowerCase()) throw new AppError('Email already in use', 400);
        if (existingUser.username?.toLowerCase() === username) throw new AppError('Username already in use', 400);
        if (isCustomer && existingUser.phone === phone) throw new AppError('Phone number already in use', 400);
    }

    if (activation_code) {
        if (!activationCard) {
            throw new AppError('Invalid activation code', 400);
        }
        if (activationCard._count.usersWithCard >= Math.round(activationCard.amount / activationCard.pricePerUser)) {
            throw new AppError('Activation code has been exhausted', 400);
        }
    }

    if (regionLimitReached) {
        throw new AppError('This region competition has ended, please select another region', 400);
    }

    if (!referral.referralId && referral_id && !adminLink) {
        throw new AppError('Referral ID is invalid', 400);
    }

    // Block registration if the referral link has reached its target since the new system start date.
    // Slots are shared across infant and adult registrations under the same link.
    // Referrers who have migrated to level 2 get a much higher target (2000), counted from
    // their own migratedAt date instead of the global new-system start date.
    // Like PHP's referralSlotError, this only applies to a partner's own link: influencer and patron links make
    // the house account the referrer, and counting the house account's sign-ups blocked every one of them.
    const referrer = referral.referralId && !adminLink
        ? await prisma.user.findUnique({
            where: { id: referral.referralId },
            select: { level: true, migratedAt: true, username: true },
        })
        : null;
    if (referrer && referral_id && referrer.username?.toLowerCase() === referral_id.toLowerCase()) {
        const isMigrated = (referrer.level ?? 0) >= 2 && referrer.migratedAt != null;
        const target = isMigrated ? MIGRATED_REFERRAL_TARGET : NEW_REFERRAL_SYSTEM.target;
        const startDate = isMigrated ? referrer.migratedAt! : NEW_REFERRAL_SYSTEM.start_date;

        const salesSinceStart = await prisma.user.count({
            where: {
                referralId: referral.referralId,
                status: true,
                role: ROLES.CUSTOMER,
                createdAt: { gte: startDate },
            },
        });
        if (salesSinceStart >= target) {
            const startDateStr = startDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
            throw new AppError(`The partnership link used is exhausted and can't be used again as of ${startDateStr}`, 400);
        }
    }

    const { referralId, influencerId, influencerPromoPeriodId } = referral;

    // The findFirst check above is a fast-path for a friendly error message only.
    // It runs outside any lock, so two concurrent submissions (double-click, retried
    // request) can both pass it before either INSERT commits. There is currently no
    // unique constraint on users.email/username/phone to catch that race at the DB
    // level (dropped from the schema in the PHP app back in 2023), so this Prisma
    // P2002 catch is a no-op until that constraint is restored - do not remove it
    // once it is, since it is what actually closes the race.
    let user;
    try {
        user = await prisma.$transaction(async (tx) => {
            const createdUser = await tx.user.create({
                data: {
                    name,
                    username,
                    email,
                    phone,
                    nextOfKinName: next_of_kin_name?.trim() || null,
                    nextOfKinPhone: next_of_kin_phone?.trim() || null,
                    regionId: BigInt(region_id),
                    country,
                    countryId,
                    stateId,
                    password: hashedPassword,
                    referralId,
                    influencerId,
                    influencerPromoPeriodId,
                    pictureUrl: picture_url ?? null,
                },
                omit: {
                    withdrawalPinResetOtp: true,
                    withdrawalPinResetOtpSentAt: true,
                    emailVerificationCode: true,
                    emailVerificationCodeSentAt: true,
                    password: true,
                    passwordResetOtp: true,
                    passwordResetOtpSentAt: true,
                    referralActivateAt: true,
                    activatedAt: true,
                    lastSeen: true,
                    canWithdraw: true,
                    canUseVtu: true,
                    canEarn: true,
                    canOptOut: true,
                    canWithdrawGkwth: true,
                    sponsorshipAcceptedAt: true,
                    sponsorAgreement: true,
                    sponsorLoginOtp: true,
                    sponsorLoginOtpCreatedAt: true,
                    sponsorWithdrawalOtp: true,
                    sponsorWithdrawalOtpSentAt: true,
                    isDeactivated: true,
                    sponsorSlot: true,
                    loginYearlyCount: true,
                    schoolFeesPermittedAt: true,
                    withdrawalBypassAt: true,
                    isUnitLeader: true,
                    patronGroupId: true,
                    activationCardId: true,
                    blockedAt: true,
                },
                include: {
                    region: {
                        select: {
                            id: true,
                            name: true
                        }
                    }
                }
            });

            await WalletService.createWallets(createdUser.id, ROLES.CUSTOMER, tx);
            if (adminLink) {
                await PatronAdminLinkService.completeRegistration(adminLink, createdUser.id, tx);
            } else {
                // handlePatron only when the adult path didn't handle it: running both charged the
                // leader twice (plus the infant form fee) and paid the facilitator twice.
                const sponsored = await handleAdultSponsorship(createdUser.id, referral_id, tx);
                if (!sponsored) {
                    await handlePatron(referral_id, createdUser, tx);
                }
            }

            return createdUser;
        });
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            throw new AppError('An account with this email, username, or phone number already exists', 400);
        }
        throw err;
    }

    return user;
}

/**
 * A deactivated patron (e.g. a patron facilitator their leader deactivated) can't register customers on
 * the leader's wallet. Throwing rolls the whole signup back with this message. Mirrors PHP UserService.
 */
export const DEACTIVATED_PATRON_LINK_ERROR = 'This registration link has been deactivated. Please contact the patron who shared it.';
const assertPatronLinkActive = (patron: { isDeactivated?: boolean | null }) => {
    if (patron.isDeactivated) throw new AppError(DEACTIVATED_PATRON_LINK_ERROR, 400);
};

/** Patron-referred signups use the house account as referrer, same as PHP. */
const houseReferral = async () => {
    const house = await prisma.user.findFirst({
        where: { email: 'triunejobs@gmail.com', role: ROLES.CUSTOMER },
        select: { id: true },
    });
    return { referralId: house?.id ?? null, influencerId: null, influencerPromoPeriodId: null };
};

const ADULT_SPONSORSHIP_PROCESSED_VIA = 'adult_sponsorship_registration';

/**
 * An adult customer registering through a patron's (leader's or facilitator's) username link.
 * The top-level patron's patronage wallet pays the activation fee once, the customer is recorded under
 * the top-level patron and activated, and a patron facilitator who brought them earns the commission once.
 *
 * Returns true when it handled the signup, so the caller must NOT also run handlePatron: that used to
 * charge the leader a second fee (plus the infant form fee) and pay the facilitator twice. Throws when the
 * patron can't cover the fee, which rolls the registration back. Mirrors UserService::handleAdultSponsorship in PHP.
 */
export const handleAdultSponsorship = async (userId: bigint, username: string | null | undefined, tx: Prisma.TransactionClient): Promise<boolean> => {
    username = (username ?? '').trim();

    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user || user.role !== ROLES.CUSTOMER || user.isInfant || !username) return false;

    const patron = await tx.user.findFirst({
        where: { username, role: ROLES.PATRON },
        select: { id: true, patronId: true, isDeactivated: true },
    });

    if (!patron) return false;
    assertPatronLinkActive(patron);

    // The top-level patron pays (matching `$patron->patron_id ?? $patron->id`)
    const payerId = patron.patronId || patron.id;

    const gkwthSalePriceStr = await tx.setting.findUnique({ where: { key: 'gkwth_sale_price' } });
    const activationFee = gkwthSalePriceStr ? parseFloat(gkwthSalePriceStr.value) : 0;

    // Conditional decrement so concurrent signups can't overdraw the wallet; >= so an exact balance pays one more
    const charged = await tx.wallet.updateMany({
        where: { userId: payerId, type: WalletType.patronage, amount: { gte: activationFee } },
        data: { amount: { decrement: activationFee } },
    });
    if (charged.count === 0) {
        throw new AppError('The selected patron has insufficient funds, please contact them to fund their patron wallet to proceed with registration', 400);
    }

    // Recorded under the top-level patron (no upline), so the activation-time patron block logs "skipped"
    // and the facilitator commission below is the only one paid.
    await tx.user.update({ where: { id: user.id }, data: { patronId: payerId } });

    await AccountActivationService.activateUserAccountOptimized(user.id, { tx, source: ADULT_SPONSORSHIP_PROCESSED_VIA });

    if (patron.patronId) {
        const commissionPriceStr = await tx.setting.findUnique({ where: { key: 'commission_price' } });
        const commission = commissionPriceStr ? parseFloat(commissionPriceStr.value) : 0;

        const credited = await tx.wallet.updateMany({
            where: { userId: patron.id, type: WalletType.direct },
            data: { amount: { increment: commission } },
        });

        const log = {
            recipientId: patron.id,
            sourceUserId: user.id,
            type: 'patron' as const,
            amount: commission,
            walletType: WalletType.direct,
            processedVia: ADULT_SPONSORSHIP_PROCESSED_VIA,
            tx,
        };
        if (credited.count > 0) {
            await CommissionLogService.success({ ...log, reason: 'Patron facilitator who brought the customer - commission paid at registration' });
        } else {
            await CommissionLogService.failed({ ...log, reason: 'No direct wallet exists for this patron facilitator to credit' });
        }
    }

    return true;
}

export const handlePatron = async (patronId: string | null | undefined, user: Pick<User, 'id' | 'sponsorId'>, tx: Prisma.TransactionClient): Promise<void> => {
    if (!patronId) return;

    let patron = await tx.user.findFirst({
        where: { role: ROLES.PATRON, username: patronId },
        include: { wallets: true },
    });

    if (!patron) return;
    assertPatronLinkActive(patron);

    // If the patron belongs to a parent patron, use the parent for the wallet deduction
    if (patron.patronId) {
        patron = await tx.user.findUnique({
            where: { id: patron.patronId },
            include: { wallets: true },
        });
        if (!patron) return;
    }

    const gkwthSalePrice = await tx.setting.findUnique({ where: { key: 'gkwth_sale_price' } });
    const activationFee = gkwthSalePrice ? parseFloat(gkwthSalePrice.value) : 0;
    const amount = user.sponsorId ? activationFee : INFANT_FORM_FEE + activationFee;

    const patronageWallet = patron.wallets.find((w: any) => w.type === WalletType.patronage);

    if (!patronageWallet || Number(patronageWallet.amount) < amount) {
        throw new AppError('The selected patron has insufficient funds, please contact them to fund their patron wallet to proceed with registration', 400);
    }

    await tx.wallet.update({
        where: { id: patronageWallet.id },
        data: { amount: { decrement: amount } },
    });

    await tx.user.update({
        where: { id: user.id },
        data: { patronId: patron.id },
    });

    await AccountActivationService.activateUserAccountOptimized(user.id, { tx });
}

