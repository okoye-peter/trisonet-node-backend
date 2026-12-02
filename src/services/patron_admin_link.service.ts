import crypto from "crypto";
import { prisma, Prisma, WalletType } from "../config/prisma.js";
import { ROLES } from "../config/constants.js";
import { getSetting } from "./setting.service.js";
import { AccountActivationService } from "./account_activation.service.js";
import { CommissionLogService } from "./commission_log.service.js";
import { AppError } from "../utils/AppError.js";

/**
 * Admin acts as a member patron under every top-level patron, from one account.
 *
 * Each top-level patron (individual patron, organization leader or co-patron) gets a registration
 * link (patron_admin_links.code). A customer who registers through it is paid for from that patron's
 * own patronage wallet (gkwth_sale_price), recorded under that patron (users.patron_id), and the
 * admin account's direct wallet earns commission_price. The organization balance is never used.
 *
 * Mirrors app/Services/PatronAdminLinkService.php in the PHP app - keep both in sync.
 */

export const ADMIN_MEMBER_SETTING_KEY = 'patron_admin_member_user_id';
export const ADMIN_LINK_CODE_PREFIX = 'adm_';
export const ADMIN_LINK_PROCESSED_VIA = 'patron_admin_link_registration';

type Client = Prisma.TransactionClient | typeof prisma;

const linkInclude = {
    leader: { select: { id: true, name: true, email: true, patronGroup: { select: { id: true, name: true, userId: true } } } },
    patronGroup: { select: { id: true, name: true, owner: { select: { id: true, name: true, email: true } } } },
} as const;

type LinkWithPatron = Prisma.PatronAdminLinkGetPayload<{ include: typeof linkInclude }>;

export interface ResolvedAdminLink {
    linkId: bigint;
    patronLeaderId: bigint | null;
    patronGroupId: bigint | null;
    payingPatronId: bigint;
}

async function numberSetting(key: string, client: Client = prisma): Promise<number> {
    const row = await client.setting.findUnique({ where: { key }, select: { value: true } });
    return row ? parseFloat(row.value) || 0 : 0;
}

/**
 * The patron whose patronage wallet pays for registrations through this link. Links are per patron;
 * the group fallback only covers an old organization link left disabled by convertGroupLinks().
 */
function payingPatron(link: LinkWithPatron) {
    return link.patronLeaderId ? link.leader : link.patronGroup?.owner ?? null;
}

/** individual | leader | co-patron, plus the organization the patron belongs to. Mirrors PatronAdminLink::kind(). */
function describeLink(link: LinkWithPatron) {
    if (!link.patronLeaderId) {
        return { type: 'organization' as const, name: link.patronGroup?.name ?? `Group #${link.patronGroupId}`, organization: link.patronGroup?.name ?? null };
    }
    const group = link.leader?.patronGroup ?? null;
    const name = link.leader?.name ?? `Patron #${link.patronLeaderId}`;
    if (!group) return { type: 'individual' as const, name, organization: null };
    return {
        type: String(group.userId) === String(link.patronLeaderId) ? 'leader' as const : 'co-patron' as const,
        name,
        organization: group.name || `Group #${group.id}`,
    };
}

function newCode(): string {
    return ADMIN_LINK_CODE_PREFIX + crypto.randomBytes(5).toString('hex');
}

export const ADMIN_LINK_LIMIT_REACHED_ERROR = 'This registration link has reached its limit for now, please try again later';

/** Signup error for an admin link the admin can't use right now. */
function accessError(access: { status: string }): string {
    switch (access.status) {
        case 'first_funding_used':
        case 'quota_used':
        case 'not_funded':
            return 'This registration link is no longer available, please contact support';
        default:
            return ADMIN_LINK_LIMIT_REACHED_ERROR;
    }
}

/**
 * What the admin may do with one patron's link. The admin only ever draws on the patron's FIRST funding:
 *  - individual patron: their first confirmed activation payment (principal, charges excluded);
 *  - organization leader / sub-patron: their share of the organization's first credit, i.e. the first-funding
 *    money the leader has credited to their patronage wallet (oldest money is shared out first).
 * The admin may use half of the registrations that money pays for. Every registration charged to the wallet
 * (admin's or the patron's own) uses it up; once it's used up the admin's access ends for good, even if the
 * admin hadn't used its half. Later fundings are never available to the admin.
 */
export interface AdminAccess {
    /** first funding available to this patron's wallet, in naira (grows while the leader shares out the organization's first credit) */
    firstFunding: number;
    /** registrations the first funding pays for */
    firstFundingSlots: number;
    /** half of firstFundingSlots, rounded down */
    adminQuota: number;
    /** admin-link registrations charged to this patron so far */
    adminUsed: number;
    /** all registrations charged to this patron's wallet so far (admin's and the patron's own) */
    registrations: number;
    /** registrations the admin can make right now */
    adminSlots: number;
    walletSlots: number;
    status: 'open' | 'not_funded' | 'quota_used' | 'first_funding_used' | 'needs_funding';
}

function computeAccess(firstFunding: number, fee: number, registrations: number, adminUsed: number, balance: number): AdminAccess {
    const firstFundingSlots = fee > 0 ? Math.max(0, Math.floor(firstFunding / fee)) : 0;
    const adminQuota = Math.floor(firstFundingSlots / 2);
    const walletSlots = fee > 0 ? Math.max(0, Math.floor(balance / fee)) : 0;
    const base = { firstFunding, firstFundingSlots, adminQuota, adminUsed, registrations, walletSlots };

    if (firstFundingSlots === 0) return { ...base, adminSlots: 0, status: 'not_funded' };
    if (registrations >= firstFundingSlots) return { ...base, adminSlots: 0, status: 'first_funding_used' };
    if (adminUsed >= adminQuota) return { ...base, adminSlots: 0, status: 'quota_used' };
    if (walletSlots < 1) return { ...base, adminSlots: 0, status: 'needs_funding' };

    const adminSlots = Math.min(adminQuota - adminUsed, firstFundingSlots - registrations, walletSlots);
    return { ...base, adminSlots, status: 'open' };
}

export class PatronAdminLinkService {
    static async adminMemberId(): Promise<bigint | null> {
        const value = await getSetting(ADMIN_MEMBER_SETTING_KEY);
        return value && value !== '0' ? BigInt(value) : null;
    }

    static async isAdminMember(userId: bigint | string | number | null | undefined): Promise<boolean> {
        if (userId === null || userId === undefined) return false;
        const adminId = await this.adminMemberId();
        return adminId !== null && adminId === BigInt(userId);
    }

    static isAdminCode(code: string | null | undefined): boolean {
        return typeof code === 'string' && code.trim().toLowerCase().startsWith(ADMIN_LINK_CODE_PREFIX);
    }

    static activationFee(client: Client = prisma): Promise<number> {
        return numberSetting('gkwth_sale_price', client);
    }

    /** How many more customers the patronage balance can pay for. */
    static availableSlots(balance: number, fee: number): number {
        if (fee <= 0) return 0;
        return Math.max(0, Math.floor(balance / fee));
    }

    /**
     * Customers charged to this patron's patronage wallet so far: admin-link signups, the patron's own,
     * and their member patrons' (a member patron's signups are paid from the patron's wallet even when
     * the customer is recorded under the member). Member patron accounts themselves aren't counted.
     * Mirrors PatronAdminLinkService::chargedCount() in PHP.
     */
    static async chargedCount(patronId: bigint, client: Client = prisma): Promise<number> {
        return (await this.chargedCounts([patronId], client)).get(patronId.toString()) ?? 0;
    }

    /** chargedCount() for many paying patrons at once, keyed by patron id string. */
    static async chargedCounts(patronIds: bigint[], client: Client = prisma): Promise<Map<string, number>> {
        const ids = [...new Set(patronIds.map(String))].map(BigInt);
        const counts = new Map(ids.map(id => [id.toString(), 0]));
        if (ids.length === 0) return counts;

        const [direct, viaMembers] = await Promise.all([
            client.user.groupBy({
                by: ['patronId'],
                where: { role: ROLES.CUSTOMER, patronId: { in: ids } },
                _count: { _all: true },
            }),
            client.$queryRaw<{ payer: bigint; n: bigint }[]>`
                SELECT m.patron_id AS payer, COUNT(*) AS n
                FROM users c JOIN users m ON m.id = c.patron_id
                WHERE c.role = ${ROLES.CUSTOMER} AND m.role = ${ROLES.PATRON} AND m.patron_id IN (${Prisma.join(ids)})
                GROUP BY m.patron_id`,
        ]);

        for (const row of direct) {
            const key = String(row.patronId);
            counts.set(key, (counts.get(key) ?? 0) + row._count._all);
        }
        for (const row of viaMembers) {
            const key = String(row.payer);
            counts.set(key, (counts.get(key) ?? 0) + Number(row.n));
        }
        return counts;
    }

    /**
     * Each paying patron's first funding (see AdminAccess), keyed by patron id string.
     * Mirrors PatronAdminLinkService::firstFundings() in PHP.
     */
    static async firstFundings(patronIds: bigint[], client: Client = prisma): Promise<Map<string, number>> {
        const ids = [...new Set(patronIds.map(String))].map(BigInt);
        const result = new Map(ids.map(id => [id.toString(), 0]));
        if (ids.length === 0) return result;

        const patrons = await client.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, patronGroupId: true, patronGroup: { select: { type: true } } },
        });
        const inGroup = patrons.filter(p => p.patronGroupId && p.patronGroup?.type !== 'individual');
        const individuals = patrons.filter(p => !inGroup.includes(p)).map(p => p.id);

        // Individuals: first confirmed activation payment, minus its service charge
        if (individuals.length > 0) {
            const payments = await client.$queryRaw<{ userId: bigint; amount: unknown; charges: unknown }[]>`
                SELECT pv.user_id AS userId, pap.amount, pap.charges
                FROM user_patron_activation_pivot_table pv
                JOIN patron_activation_payments pap ON pap.id = pv.patron_activation_payment_id
                WHERE pap.status = 1 AND pv.user_id IN (${Prisma.join(individuals)})
                ORDER BY pap.created_at ASC, pap.id ASC`;
            const seen = new Set<string>();
            for (const p of payments) {
                const key = String(p.userId);
                if (seen.has(key)) continue;
                seen.add(key);
                result.set(key, Math.max(0, Number(p.amount ?? 0) - Number(p.charges ?? 0)));
            }
        }

        // Organization patrons: the organization's first credit, shared out oldest-first by the leader's credits
        const groupIds = [...new Set(inGroup.map(p => p.patronGroupId!.toString()))].map(BigInt);
        if (groupIds.length > 0) {
            const shares = await this.organizationFirstFundingShares(groupIds, client);
            for (const p of inGroup) {
                result.set(p.id.toString(), shares.byPatron.get(p.id.toString()) ?? 0);
            }
        }
        return result;
    }

    /**
     * For each organization: its first credit, how much of it the leader has credited out so far, and each
     * patron's share. Credits out (Credit Sub-Patron) use the oldest money first, so the first credits out,
     * up to the first credit's amount, are first-funding money.
     */
    static async organizationFirstFundingShares(groupIds: bigint[], client: Client = prisma) {
        const firsts = await client.$queryRaw<{ groupId: bigint; amount: unknown }[]>`
            SELECT t.patron_group_id AS groupId, t.amount
            FROM patron_group_transactions t
            WHERE t.type = 'credit' AND t.status = 'success' AND t.patron_group_id IN (${Prisma.join(groupIds)})
              AND t.id = (SELECT MIN(t2.id) FROM patron_group_transactions t2
                          WHERE t2.patron_group_id = t.patron_group_id AND t2.type = 'credit' AND t2.status = 'success')`;
        const debits = await client.$queryRaw<{ groupId: bigint; amount: unknown; userId: bigint }[]>`
            SELECT t.patron_group_id AS groupId, t.amount, w.user_id AS userId
            FROM patron_group_transactions t JOIN wallets w ON w.id = t.wallet_id
            WHERE t.type = 'debit' AND t.status = 'success' AND t.patron_group_id IN (${Prisma.join(groupIds)})
            ORDER BY t.id ASC`;

        const byGroup = new Map<string, { firstFunding: number; distributed: number }>();
        for (const f of firsts) byGroup.set(String(f.groupId), { firstFunding: Number(f.amount ?? 0), distributed: 0 });

        const byPatron = new Map<string, number>();
        for (const d of debits) {
            const g = byGroup.get(String(d.groupId));
            if (!g) continue;
            const portion = Math.min(Number(d.amount ?? 0), Math.max(0, g.firstFunding - g.distributed));
            if (portion <= 0) continue;
            g.distributed += portion;
            const key = String(d.userId);
            byPatron.set(key, (byPatron.get(key) ?? 0) + portion);
        }
        return { byGroup, byPatron };
    }

    /** Admin-link registrations charged to each paying patron, keyed by patron id string. */
    static async adminUsedCounts(patronIds: bigint[], client: Client = prisma): Promise<Map<string, number>> {
        const ids = [...new Set(patronIds.map(String))];
        const result = new Map(ids.map(id => [id, 0]));
        if (ids.length === 0) return result;
        // PHP writes paying_patron_id as a number, Node as a string: compare the unquoted value
        const rows = await client.$queryRaw<{ payer: string; n: bigint }[]>`
            SELECT JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.paying_patron_id')) AS payer, COUNT(DISTINCT source_user_id) AS n
            FROM commission_logs
            WHERE processed_via = ${ADMIN_LINK_PROCESSED_VIA} AND type = 'patron'
              AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.paying_patron_id')) IN (${Prisma.join(ids)})
            GROUP BY payer`;
        for (const r of rows) result.set(String(r.payer), Number(r.n));
        return result;
    }

    /**
     * The admin's access to one patron's link (see AdminAccess). Pass the transaction when the result decides
     * whether a signup goes through. Mirrors PatronAdminLinkService::adminAccess() in PHP.
     */
    static async adminAccess(patronId: bigint, balance: number, fee: number, client: Client = prisma): Promise<AdminAccess> {
        const [firsts, charged, used] = await Promise.all([
            this.firstFundings([patronId], client),
            this.chargedCounts([patronId], client),
            this.adminUsedCounts([patronId], client),
        ]);
        const key = patronId.toString();
        return computeAccess(firsts.get(key) ?? 0, fee, charged.get(key) ?? 0, used.get(key) ?? 0, balance);
    }

    /**
     * Creates any missing links: one per top-level patron (no upline), whether they're an individual
     * patron, an organization leader or a co-patron. Each link is paid from that patron's own patronage
     * wallet. The organization balance is never used: the leader credits patronage wallets from it.
     * The admin account itself never gets a link. Mirrors PatronAdminLinkService::sync() in PHP.
     */
    static async sync(): Promise<number> {
        const adminId = await this.adminMemberId();
        await this.convertGroupLinks(adminId);

        const existing = await prisma.patronAdminLink.findMany({ where: { patronLeaderId: { not: null } }, select: { patronLeaderId: true } });
        const linkedLeaders = new Set(existing.map(l => l.patronLeaderId!.toString()));

        const leaders = await prisma.user.findMany({
            where: { role: ROLES.PATRON, patronId: null, ...(adminId ? { id: { not: adminId } } : {}) },
            select: { id: true },
        });

        const data = leaders.filter(u => !linkedLeaders.has(u.id.toString())).map(u => ({ code: newCode(), patronLeaderId: u.id }));
        if (data.length === 0) return 0;
        const result = await prisma.patronAdminLink.createMany({ data, skipDuplicates: true });
        return result.count;
    }

    /**
     * Links used to be one per organization, paid by its leader. Each becomes the leader's own link,
     * keeping its code (links already shared keep working); the payer is the same.
     *
     * If the leader already has a link of their own, two links on one wallet would give the admin two
     * halves, so only one survives: the leader's link is dropped when it was never used, otherwise
     * the organization link is disabled. Mirrors convertGroupLinks() in PHP.
     */
    private static async convertGroupLinks(adminId: bigint | null): Promise<void> {
        const groupLinks = await prisma.patronAdminLink.findMany({
            where: { patronGroupId: { not: null }, patronLeaderId: null },
            select: { id: true, patronGroup: { select: { userId: true } } },
        });

        for (const link of groupLinks) {
            const ownerId = link.patronGroup?.userId;
            if (!ownerId || (adminId !== null && ownerId === adminId)) continue;

            await prisma.$transaction(async (tx) => {
                const own = await tx.patronAdminLink.findUnique({ where: { patronLeaderId: ownerId }, select: { id: true } });
                if (own) {
                    // PHP writes the id as a number, Node as a string: compare the unquoted value
                    let used = false;
                    if (adminId !== null) {
                        const rows = await tx.$queryRaw<{ n: bigint }[]>`
                            SELECT COUNT(*) AS n FROM commission_logs
                            WHERE recipient_id = ${adminId} AND processed_via = ${ADMIN_LINK_PROCESSED_VIA}
                              AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.patron_admin_link_id')) = ${own.id.toString()}`;
                        used = Number(rows[0]?.n ?? 0) > 0;
                    }
                    if (used) {
                        await tx.patronAdminLink.update({ where: { id: link.id }, data: { status: false } });
                        return;
                    }
                    await tx.patronAdminLink.delete({ where: { id: own.id } });
                }
                await tx.patronAdminLink.update({ where: { id: link.id }, data: { patronLeaderId: ownerId, patronGroupId: null } });
            });
        }
    }

    /**
     * The link whose admin member row a patron sees: their own (individual patron, organization leader or
     * co-patron), or their upline's for a member patron, since that's the wallet their signups are paid from.
     */
    static async linkForPatron(patron: { id: bigint; patronId: bigint | null }) {
        return prisma.patronAdminLink.findUnique({ where: { patronLeaderId: patron.patronId ?? patron.id }, include: linkInclude });
    }

    static async patronageBalance(userId: bigint | null | undefined, client: Client = prisma): Promise<number> {
        if (!userId) return 0;
        const wallet = await client.wallet.findFirst({ where: { userId, type: WalletType.patronage }, select: { amount: true } });
        return Number(wallet?.amount ?? 0);
    }

    /**
     * Resolves a ?ref= code before the user is created. Returns null when the code isn't an
     * admin link code; throws a 400 when it is one but can't be used right now.
     */
    static async resolve(code: string | null | undefined): Promise<ResolvedAdminLink | null> {
        if (!this.isAdminCode(code)) return null;

        const link = await prisma.patronAdminLink.findUnique({
            where: { code: code!.trim().toLowerCase() },
            include: linkInclude,
        });

        if (!link) throw new AppError('Referral ID is invalid', 400);
        if (!link.status) throw new AppError('This registration link has been disabled', 400);
        if (!(await this.adminMemberId())) throw new AppError('This registration link is not available yet, please contact support', 400);

        const patron = payingPatron(link);
        if (!patron) throw new AppError('This registration link is no longer linked to a patron', 400);

        const [fee, balance] = await Promise.all([this.activationFee(), this.patronageBalance(patron.id)]);
        if (balance < fee) {
            throw new AppError('The selected patron has insufficient funds, please contact them to fund their patronage wallet to proceed with registration', 400);
        }

        const access = await this.adminAccess(patron.id, balance, fee);
        if (access.adminSlots < 1) {
            throw new AppError(accessError(access), 400);
        }

        return { linkId: link.id, patronLeaderId: link.patronLeaderId, patronGroupId: link.patronGroupId, payingPatronId: patron.id };
    }

    /**
     * Runs inside the registration transaction, after the user and their wallets exist:
     * charges the patron, activates the user, and pays the admin account.
     */
    static async completeRegistration(resolved: ResolvedAdminLink, userId: bigint, tx: Prisma.TransactionClient): Promise<void> {
        const [fee, commission, adminId] = await Promise.all([
            this.activationFee(tx),
            numberSetting('commission_price', tx),
            this.adminMemberId(),
        ]);

        // Lock the link so two concurrent signups can't both take the admin's last first-funding slot.
        // Runs before this user gets patronId, so it isn't counted yet.
        await tx.$queryRaw`SELECT id FROM patron_admin_links WHERE id = ${resolved.linkId} FOR UPDATE`;
        const balance = await this.patronageBalance(resolved.payingPatronId, tx);
        const access = await this.adminAccess(resolved.payingPatronId, balance, fee, tx);
        if (access.adminSlots < 1) {
            throw new AppError(accessError(access), 400);
        }

        // Conditional decrement so two concurrent signups can't overdraw the wallet.
        const charged = await tx.wallet.updateMany({
            where: { userId: resolved.payingPatronId, type: WalletType.patronage, amount: { gte: fee } },
            data: { amount: { decrement: fee } },
        });
        if (charged.count === 0) {
            throw new AppError('The selected patron has insufficient funds, please contact them to fund their patronage wallet to proceed with registration', 400);
        }

        // Recorded under the top-level patron, who has no upline, so the activation-time
        // patron block logs "skipped" and the commission below is the only one paid.
        await tx.user.update({ where: { id: userId }, data: { patronId: resolved.payingPatronId } });
        // (the admin's usage is counted from the commission log below, which carries paying_patron_id)

        await AccountActivationService.activateUserAccountOptimized(userId, { tx, source: ADMIN_LINK_PROCESSED_VIA });

        const payerGroupId = (await tx.user.findUnique({ where: { id: resolved.payingPatronId }, select: { patronGroupId: true } }))?.patronGroupId ?? null;

        const log = {
            recipientId: adminId,
            sourceUserId: userId,
            type: 'patron' as const,
            amount: commission,
            walletType: WalletType.direct,
            processedVia: ADMIN_LINK_PROCESSED_VIA,
            metadata: {
                patron_admin_link_id: resolved.linkId.toString(),
                patron_leader_id: resolved.patronLeaderId?.toString() ?? null,
                // the paying patron's organization, if any (links are per patron now)
                patron_group_id: (resolved.patronGroupId ?? payerGroupId)?.toString() ?? null,
                paying_patron_id: resolved.payingPatronId.toString(),
                patronage_fee: fee,
            },
            tx,
        };

        const credited = adminId
            ? await tx.wallet.updateMany({ where: { userId: adminId, type: WalletType.direct }, data: { amount: { increment: commission } } })
            : { count: 0 };

        if (credited.count > 0) {
            await CommissionLogService.success({ ...log, reason: 'Admin member commission via patron admin link' });
        } else {
            await CommissionLogService.failed({ ...log, reason: 'Admin member account has no direct wallet' });
        }
    }

    /**
     * Rows for the admin member's links page: link, patron, patronage balance, available slots,
     * customers registered and commission earned through each link.
     */
    static async report() {
        await this.sync();

        const [links, fee, adminId] = await Promise.all([
            prisma.patronAdminLink.findMany({ include: linkInclude, orderBy: { id: 'asc' } }),
            this.activationFee(),
            this.adminMemberId(),
        ]);

        const payerIds = [...new Set(links.map(l => payingPatron(l)?.id).filter((id): id is bigint => !!id))];

        const [wallets, charged, firsts, used, logs] = await Promise.all([
            prisma.wallet.findMany({ where: { userId: { in: payerIds }, type: WalletType.patronage }, select: { userId: true, amount: true } }),
            this.chargedCounts(payerIds),
            this.firstFundings(payerIds),
            this.adminUsedCounts(payerIds),
            adminId
                ? prisma.commissionLog.findMany({
                    where: { recipientId: adminId, processedVia: ADMIN_LINK_PROCESSED_VIA, status: 'success' },
                    select: { amount: true, metadata: true },
                })
                : Promise.resolve([]),
        ]);

        const balances = new Map(wallets.map(w => [w.userId.toString(), Number(w.amount)]));
        const stats = new Map<string, { registered: number; earned: number }>();
        for (const log of logs) {
            const linkId = String((log.metadata as any)?.patron_admin_link_id ?? '');
            const entry = stats.get(linkId) ?? { registered: 0, earned: 0 };
            entry.registered += 1;
            entry.earned += Number(log.amount ?? 0);
            stats.set(linkId, entry);
        }

        const rows = links.map(link => {
            const patron = payingPatron(link);
            const key = patron?.id.toString() ?? '';
            const balance = patron ? balances.get(key) ?? 0 : 0;
            const stat = stats.get(link.id.toString()) ?? { registered: 0, earned: 0 };
            const access = computeAccess(
                patron ? firsts.get(key) ?? 0 : 0, fee, charged.get(key) ?? 0, used.get(key) ?? 0, balance,
            );
            const { type, name, organization } = describeLink(link);
            return {
                id: link.id.toString(),
                code: link.code,
                active: link.status,
                type,
                name,
                organization,
                patron: patron ? { id: patron.id.toString(), name: patron.name, email: patron.email } : null,
                patronageBalance: balance,
                // what the admin can still register from this patron's first funding, not the whole wallet
                availableSlots: access.adminSlots,
                access,
                registered: stat.registered,
                earned: stat.earned,
            };
        });

        return {
            activationFee: fee,
            totals: {
                availableSlots: rows.filter(r => r.active).reduce((a, r) => a + r.availableSlots, 0),
                registered: rows.reduce((a, r) => a + r.registered, 0),
                earned: rows.reduce((a, r) => a + r.earned, 0),
            },
            links: rows,
        };
    }
}
