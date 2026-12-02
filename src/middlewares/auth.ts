import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AppError } from '../utils/AppError';
import { prisma } from '../config/prisma';
import { asyncHandler } from './asyncHandler';
import { getSafeUserWallets } from '../utils/prismaUtils';
import { ROLES, STORE_GUEST_ALLOWED_PATH_PREFIXES } from '../config/constants';

import { setAuditUser } from './auditContext';
import { PatronAdminLinkService } from '../services/patron_admin_link.service';
import { hasPaidPatronActivation, getGroupPatronStatus, type GroupPatronStatus } from '../services/patron_activation';
import { ACCESS_COOKIE, REFRESH_COOKIE, isSocketToken } from '../utils/authCookies';

interface JwtPayload {
    id: string;
}

// Bearer header for non-browser clients; the httpOnly session cookie for the web app (utils/authCookies.ts).
const extractToken = (req: Request): string | undefined => {
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        return req.headers.authorization.split(' ')[1];
    }
    return req.cookies?.[ACCESS_COOKIE];
};

const resolveUserFromToken = async (token: string) => {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret') as JwtPayload;
    // Socket tokens only open the chat/auction socket; they never authenticate API calls.
    if (isSocketToken(decoded)) {
        throw new Error('Socket token used for an API request');
    }
    const userId = BigInt(decoded.id);

    // Set user ID for auditing context
    setAuditUser(userId);

    const [currentUser, wallets] = await Promise.all([
        (prisma as any).user.findUnique({
            where: { id: userId },
            include: {
                patronPlan: { select: { id: true, name: true, minAmount: true, maxAmount: true, earningPercentage: true } },
                region: true
            }
        }),
        getSafeUserWallets(userId)
    ]);

    // A deactivated patron (facilitator deactivated by their leader) is signed out of any open session.
    if (!currentUser || currentUser.deletedAt || (Number(currentUser.role) === ROLES.PATRON && currentUser.isDeactivated)) {
        return null;
    }
    // Never let the stored refresh token travel with req.user: handlers spread it into responses.
    delete currentUser.refreshToken;

    let patronActivated = false;
    let groupStatus: GroupPatronStatus = { isGroupPatron: false, isOrganizationLeader: false, organizationFunded: false };
    if (Number(currentUser.role) === ROLES.PATRON) {
        groupStatus = await getGroupPatronStatus(currentUser);
        patronActivated = (await hasPaidPatronActivation(currentUser.id, currentUser.patronPlan?.minAmount)) ||
            // Group patrons are activated by their organization being funded, not by a payment of their own.
            groupStatus.organizationFunded ||
            // The admin member account never pays a patron plan; it works through its patron links.
            (await PatronAdminLinkService.isAdminMember(currentUser.id));
    }

    return { ...currentUser, wallets, patronActivated, isGroupPatron: groupStatus.isGroupPatron, isOrganizationLeader: groupStatus.isOrganizationLeader };
};

export const protect = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const token = extractToken(req);

    if (!token) {
        return next(new AppError('You are not logged in! Please log in to get access.', 401));
    }

    try {
        const user = await resolveUserFromToken(token);

        if (!user) {
            return next(new AppError('The user belonging to this token does no longer exist.', 401));
        }

        (req as any).user = user;

        if (Number(user.role) === ROLES.STORE_GUEST) {
            const requestPath = req.originalUrl.split('?')[0] || req.originalUrl;
            const allowed = STORE_GUEST_ALLOWED_PATH_PREFIXES.some((prefix) => requestPath.startsWith(prefix));
            if (!allowed) {
                return next(new AppError('Store guest accounts can only access the shop.', 403));
            }
        }

        next();
    } catch (error) {
        return next(new AppError('Invalid token or token expired.', 401));
    }
});

/**
 * Like `protect`, but never rejects an unauthenticated or invalid-token request —
 * it just leaves `req.user` unset so the route handler can fall back to guest
 * behavior (e.g. shop checkout without an account). Use for endpoints that must
 * work for both logged-in users and anonymous visitors.
 */
export const optionalAuth = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const token = extractToken(req);

    if (!token) {
        return next();
    }

    try {
        const user = await resolveUserFromToken(token);
        if (user) {
            (req as any).user = user;
        }
    } catch (error) {
        // Invalid/expired token on an optional-auth route: proceed as a guest
        // rather than failing the request.
    }

    next();
});

/**
 * Middleware to restrict access to specific roles
 */
export const restrictTo = (...roles: number[]) => {
    return (req: Request, res: Response, next: NextFunction) => {
        const user = (req as any).user;
        if (!user || !roles.includes(Number(user.role))) {
            return next(new AppError('You do not have permission to perform this action', 403));
        }
        next();
    };
};


const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/** Origins allowed to call the API from a browser (ALLOWED_ORIGINS, comma separated). Shared with CORS. */
export const getAllowedOrigins = (): string[] =>
    (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map((link: string) => link.replace(/['"]/g, '').trim())
        .filter(Boolean);

/**
 * CSRF protection for cookie sessions. Browsers attach the session cookie automatically, so a state-changing
 * request that relies on it must also:
 *  - carry `X-Requested-With: XMLHttpRequest`, which another site can't add without passing CORS, and
 *  - if it has an Origin header, come from an allowed origin.
 * Requests with an Authorization header, or with no session cookie at all (webhooks, guests), aren't affected.
 */
export const csrfGuard = (req: Request, _res: Response, next: NextFunction) => {
    if (SAFE_METHODS.includes(req.method)) return next();

    const usesSessionCookie = !!(req.cookies?.[ACCESS_COOKIE] || req.cookies?.[REFRESH_COOKIE]);
    if (!usesSessionCookie || req.headers.authorization) return next();

    const origin = req.get('Origin');
    const allowed = getAllowedOrigins();
    if (origin && !allowed.includes(origin) && !allowed.includes('*')) {
        return next(new AppError('Request blocked: unknown origin.', 403));
    }
    if (req.get('X-Requested-With') !== 'XMLHttpRequest') {
        return next(new AppError('Request blocked: missing security header. Please refresh the page and try again.', 403));
    }
    next();
};
