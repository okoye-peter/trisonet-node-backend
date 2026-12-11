import { PrismaClient, Prisma, WalletType, User, LoanStatus, GuardianSlotType } from '@prisma/client';
import { auditStorage } from '../middlewares/auditContext';
import { phpTimezoneExtension } from './prismaTimezone.js';

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

// const basePrisma = globalForPrisma.prisma ?? new PrismaClient({ log: ['query', 'error', 'warn'] });
const basePrisma = globalForPrisma.prisma ?? new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
    // The stored refresh token must never end up in an API response (handlers often return whole user rows).
    // Only the refresh endpoint reads it, with an explicit `omit: { refreshToken: false }`.
    omit: { user: { refreshToken: true } },
});

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = basePrisma;

/**
 * Every DateTime goes through PHP's clock (Africa/Lagos) - see prismaTimezone.ts. Innermost, so the
 * extensions below and all app code see real instants. Use this (never basePrisma) for queries.
 */
const tzPrisma = basePrisma.$extends(phpTimezoneExtension);

/**
 * Filter sensitive fields from audit logs and handle BigInt serialization
 */
const filterSensitiveData = (data: any) => {
    if (!data) return null;
    const sensitiveFields = [
        'password', 
        'withdrawalPin', 
        'refreshToken', 
        'passwordResetOtp', 
        'withdrawalPinResetOtp',
        'withdrawalPinResetOtpSentAt',
        'emailVerificationCode'
    ];
    
    // Deep clone and filter
    const cleaned = JSON.parse(JSON.stringify(data, (key, value) => {
        if (sensitiveFields.includes(key)) return undefined;
        if (typeof value === 'bigint') return value.toString();
        return value;
    }));

    return cleaned;
};

/**
 * Prisma Extension for normalizing User email/username to lowercase on writes
 */
const normalizedPrisma = tzPrisma.$extends({
    query: {
        user: {
            async create({ args, query }) {
                if (typeof args.data.email === 'string') args.data.email = args.data.email.toLowerCase();
                if (typeof args.data.username === 'string') args.data.username = args.data.username.toLowerCase();
                return query(args);
            },
            async update({ args, query }) {
                if (typeof args.data.email === 'string') args.data.email = args.data.email.toLowerCase();
                if (typeof args.data.username === 'string') args.data.username = args.data.username.toLowerCase();
                return query(args);
            },
            async upsert({ args, query }) {
                if (typeof args.create.email === 'string') args.create.email = args.create.email.toLowerCase();
                if (typeof args.create.username === 'string') args.create.username = args.create.username.toLowerCase();
                if (typeof args.update.email === 'string') args.update.email = (args.update.email as string).toLowerCase();
                if (typeof args.update.username === 'string') args.update.username = (args.update.username as string).toLowerCase();
                return query(args);
            },
        }
    }
});

/**
 * Prisma Extension for Auditing
 */
const AUDIT_LOGGING_ENABLED = process.env.AUDIT_LOGGING_ENABLED !== 'false';

const extendedPrisma = normalizedPrisma.$extends({
    query: {
        $allModels: {
            async $allOperations({ model, operation, args, query }) {
                const auditedModels = ['User', 'Wallet'];

                // If not an audited model or operation we don't track, just run query
                if (!AUDIT_LOGGING_ENABLED || !auditedModels.includes(model) || !['create', 'update', 'delete', 'upsert'].includes(operation)) {
                    return query(args);
                }

                const context = auditStorage.getStore();
                const userId = context?.userId;

                // Handle Update/Delete: Need old data for comparison
                if (operation === 'update' || operation === 'delete') {
                    // Fetch current state before change
                    const oldData = await (tzPrisma as any)[model].findUnique({
                        where: args.where
                    });

                    const result = await query(args);

                    if (oldData) {
                        const action = operation.toUpperCase();
                        const newData = operation === 'delete' ? null : result;

                        // Non-blocking log creation
                        (tzPrisma as any).auditLog.create({
                            data: {
                                model,
                                modelId: (oldData as any)?.id?.toString() || '0',
                                action,
                                userId,
                                oldValues: filterSensitiveData(oldData) ?? Prisma.JsonNull,
                                newValues: filterSensitiveData(newData) ?? Prisma.JsonNull,
                                ipAddress: context?.ip,
                                userAgent: context?.userAgent,
                                endpoint: context?.endpoint,
                            } as any
                        }).catch((err: any) => console.error(`[Audit Error] Failed to log ${action} on ${model}:`, err));
                    }

                    return result;
                }

                // Handle Create
                if (operation === 'create') {
                    const result = await query(args);
                    
                    (tzPrisma as any).auditLog.create({
                        data: {
                            model,
                            modelId: (result as any)?.id?.toString() || '0',
                            action: 'CREATE',
                            userId,
                            oldValues: Prisma.JsonNull,
                            newValues: filterSensitiveData(result) ?? Prisma.JsonNull,
                            ipAddress: context?.ip,
                            userAgent: context?.userAgent,
                            endpoint: context?.endpoint,
                        } as any
                    }).catch((err: any) => console.error(`[Audit Error] Failed to log CREATE on ${model}:`, err));

                    return result;
                }

                return query(args);
            }
        }
    }
});

// Export as base type to avoid type errors in the rest of the app
export const prisma = extendedPrisma as unknown as typeof basePrisma;

export { PrismaClient, WalletType, LoanStatus, GuardianSlotType, Prisma };
export type { User };
export default prisma;