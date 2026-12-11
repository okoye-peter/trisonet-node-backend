import { prisma, Prisma } from "../config/prisma.js";
import { ROLES } from "../config/constants.js";
import { AppError } from "../utils/AppError.js";

// The PHP app (timezone Africa/Lagos, UTC+1 with no DST) owns the weekly state migration.
// Mirror of App\Services\StateMigrationService::weekContaining - keep both in sync.
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEDNESDAY = 3;

/**
 * The migration week containing `at`: Wednesday 00:00 to the next Wednesday 00:00, Lagos time,
 * as real instants. Query with these directly - the Prisma client converts them to PHP's clock.
 */
export const migrationWeek = (at: Date = new Date()) => {
    const lagosNow = new Date(at.getTime() + LAGOS_OFFSET_MS);
    const daysSinceWednesday = (lagosNow.getUTCDay() - WEDNESDAY + 7) % 7;
    const lagosMidnight = Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate() - daysSinceWednesday);
    const startsAt = new Date(lagosMidnight - LAGOS_OFFSET_MS);

    return { startsAt, endsAt: new Date(startsAt.getTime() + WEEK_MS) };
};

type UserCountryRef = {
    id: bigint;
    stateId: bigint | null;
    stateChangedAt?: Date | null;
    country: string | null;
    countryId: bigint | null;
    level?: number | null;
    hasVerifiedLevel2?: boolean | null;
};

/**
 * Daily earning (client rule 2026-12-11): one activated referral in a week migrates a partner to level 2,
 * but to earn daily they need DAILY_EARNING_REFERRAL_TARGET activated adults in total since
 * DAILY_EARNING_REFERRALS_SINCE - the one that migrated them counts. Mirrors PHP
 * StateMigrationService::whereHasDailyEarningReferrals (config constant.new_referral_system) - keep in sync.
 */
export const DAILY_EARNING_REFERRAL_TARGET = 10;
// Lagos midnight, as PHP reads config('constant.new_referral_system.start_date')
const DAILY_EARNING_REFERRALS_SINCE = new Date('2026-04-01T00:00:00+01:00');

const stateSelect = { id: true, name: true, country: { select: { name: true } } } as const;
const toStateDto = (state: { id: bigint; name: string; country: { name: string } | null }) => ({
    id: state.id,
    name: state.name,
    country: state.country?.name ?? null,
});

export default class StateMigrationService {
    /**
     * Resolves a users.country text value to a countries row - by name, or by one of the
     * other spellings (altNames) the PHP forms use, e.g. "Macedonia" for North Macedonia.
     */
    static async resolveCountryId(name: string | null | undefined): Promise<bigint | null> {
        const key = name?.trim();
        if (!key) return null;

        const exact = await prisma.country.findFirst({ where: { name: key }, select: { id: true } });
        if (exact) return exact.id;

        const withAltNames = await prisma.country.findMany({ where: { altNames: { not: Prisma.AnyNull } }, select: { id: true, altNames: true } });
        const lower = key.toLowerCase();
        const match = withAltNames.find((c) => Array.isArray(c.altNames) && c.altNames.some((alt) => String(alt).toLowerCase() === lower));
        return match?.id ?? null;
    }

    static async getStatesByCountry(country: string) {
        const countryId = await this.resolveCountryId(country);
        if (!countryId) return [];

        const states = await prisma.state.findMany({
            where: { countryId },
            select: stateSelect,
            orderBy: { name: "asc" },
        });
        return states.map(toStateDto);
    }

    /**
     * Resolves the state sent at registration, if any. The client asked (2026-12-08) for the state to be
     * taken off the sign-up form, so it is optional: a partner without one picks it later from the
     * dashboard popup (setStateForUser), the same as partners who sign up through PHP.
     */
    static async resolveRegistrationState(stateId: string | null | undefined, countryId: bigint | null) {
        if (!stateId) return null;

        const state = countryId ? await prisma.state.findFirst({ where: { id: BigInt(stateId), countryId } }) : null;
        if (!state) throw new AppError("The selected state does not belong to the selected country", 400);
        return state.id;
    }

    /** The user's country as a countries row - users.country_id, or resolved from the users.country text. */
    static async userCountryId(user: UserCountryRef) {
        return user.countryId ?? await this.resolveCountryId(user.country);
    }

    /**
     * Users without a state pick one; users with a state may change it themselves once
     * (users.state_changed_at). After that only the PHP admin can change it.
     * The state must belong to the user's own country.
     */
    static async setStateForUser(user: UserCountryRef, stateId: string) {
        const usedChangeMessage = "You have already changed your state once. Contact support if it is wrong.";
        if (user.stateId && user.stateChangedAt) throw new AppError(usedChangeMessage, 400);
        if (user.stateId && user.stateId === BigInt(stateId)) throw new AppError("This is already your state", 400);

        const countryId = await this.userCountryId(user);
        const state = countryId
            ? await prisma.state.findFirst({ where: { id: BigInt(stateId), countryId }, select: stateSelect })
            : null;
        if (!state) throw new AppError("The selected state does not belong to your country", 400);

        // Guard on the values read above so two parallel requests can't both use the one change
        const { count } = await prisma.user.updateMany({
            where: user.stateId
                ? { id: user.id, stateId: user.stateId, stateChangedAt: null }
                : { id: user.id, stateId: null },
            data: {
                stateId: state.id,
                countryId: user.countryId ?? countryId,
                ...(user.stateId ? { stateChangedAt: new Date() } : {}),
            },
        });
        if (!count) throw new AppError(user.stateId ? usedChangeMessage : "Your state has already been set. Refresh the page to change it.", 400);

        return toStateDto(state);
    }

    /**
     * This week's progress for the state the user belongs to.
     */
    /**
     * What a level-2 partner still needs for the daily earning (null for everyone else). Mirrors the
     * filters of PHP distribute:daily-income-to-level2-users.
     */
    static async dailyEarningProgress(user: UserCountryRef) {
        if (user.level !== 2) return null;

        const lastWeekStart = new Date(migrationWeek().startsAt.getTime() - WEEK_MS);
        const [referralCount, lastWeek] = await Promise.all([
            prisma.user.count({
                where: {
                    referralId: user.id,
                    status: true,
                    isInfant: false,
                    deletedAt: null,
                    // COALESCE(activated_at, created_at) >= since: older activations have no activated_at
                    OR: [
                        { activatedAt: { gte: DAILY_EARNING_REFERRALS_SINCE } },
                        { activatedAt: null, createdAt: { gte: DAILY_EARNING_REFERRALS_SINCE } },
                    ],
                },
            }),
            user.stateId
                ? prisma.stateWeeklyResult.findFirst({ where: { stateId: user.stateId, weekStart: lastWeekStart }, select: { targetMet: true } })
                : Promise.resolve(null),
        ]);

        const referralTarget = DAILY_EARNING_REFERRAL_TARGET;
        const referralsLeft = Math.max(0, referralTarget - referralCount);
        const stateTargetMet = !!lastWeek?.targetMet;
        const verified = !!user.hasVerifiedLevel2;

        return {
            referralTarget,
            referralCount,
            referralsLeft,
            hasReferralTarget: referralsLeft === 0,
            hasState: !!user.stateId,
            stateTargetMet,
            verified,
            eligible: referralsLeft === 0 && stateTargetMet && verified,
        };
    }

    static async getProgressForUser(user: UserCountryRef) {
        const week = migrationWeek();
        const base = {
            weekStartsAt: week.startsAt,
            weekEndsAt: week.endsAt,
            dailyEarning: await this.dailyEarningProgress(user),
        };

        // Existing accounts without a state may pick one (once) if their country has states.
        if (!user.stateId) {
            const countryId = await this.userCountryId(user);
            const canSelectState = countryId ? (await prisma.state.count({ where: { countryId } })) > 0 : false;
            return { ...base, state: null, canSelectState };
        }

        const [state, registeredCount, targetSetting, commissionSetting] = await Promise.all([
            prisma.state.findUnique({
                where: { id: user.stateId },
                select: { ...stateSelect, leaderId: true, leader: { select: { name: true } } },
            }),
            prisma.user.count({
                where: {
                    stateId: user.stateId,
                    role: ROLES.CUSTOMER,
                    isInfant: false,
                    status: true,
                    deletedAt: null,
                    activatedAt: { gte: week.startsAt, lt: week.endsAt },
                },
            }),
            // one target shared by every state - each state works toward it on its own
            prisma.setting.findUnique({ where: { key: "state_weekly_target" } }),
            prisma.setting.findUnique({ where: { key: "state_leader_commission" } }),
        ]);

        if (!state) return { ...base, state: null };

        const target = Math.max(0, Math.floor(Number(targetSetting?.value ?? 0)) || 0);
        const isLeader = state.leaderId === user.id;

        return {
            ...base,
            state: toStateDto(state),
            weeklyTarget: target,
            registeredCount,
            remaining: Math.max(0, target - registeredCount),
            targetReached: target > 0 && registeredCount >= target,
            leaderName: state.leader?.name ?? null,
            isLeader,
            leaderCommission: isLeader ? Number(commissionSetting?.value ?? 0) : null,
        };
    }
}
