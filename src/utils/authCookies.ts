import { Request, Response, CookieOptions } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../config/prisma";
import { signAccessToken, signRefreshToken } from "./jwt";

/**
 * Login sessions live in httpOnly cookies, so page JavaScript (and anything injected into it) can't read
 * or steal the tokens. The web app (trisonet.com) and the API (api.trisonet.com) are the same site, so these
 * are first-party cookies and SameSite=Lax applies.
 *
 * - access cookie: sent on every API request (15 minutes, like the token; renewed silently).
 * - refresh cookie: only sent to /api/auth/*, so it never leaves the browser on ordinary requests (7 days).
 *
 * CSRF: cookies are sent automatically, so every state-changing request that relies on them must also carry
 * `X-Requested-With: XMLHttpRequest` (see csrfGuard). Other sites can't add that header without passing CORS.
 *
 * Non-browser clients can still use `Authorization: Bearer` and ask for tokens in the response body
 * with the header `X-Auth-Mode: token`. The browser app never does, so tokens never reach page JavaScript.
 */
export const ACCESS_COOKIE = "tn_access";
export const REFRESH_COOKIE = "tn_refresh";
const REFRESH_COOKIE_PATH = "/api/auth";

const ACCESS_MAX_AGE_MS = 15 * 60 * 1000; // matches signAccessToken
const REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SOCKET_TOKEN_PURPOSE = "socket";

function baseCookieOptions(req: Request): CookieOptions {
    // Secure whenever the request came over HTTPS (trust proxy is on, so req.secure sees the real scheme).
    const secure = req.secure || process.env.COOKIE_SECURE === "true";
    return {
        httpOnly: true,
        secure,
        sameSite: "lax",
        // Unset = host-only cookie for the API host (api.trisonet.com), which is all that's needed.
        ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
    };
}

/** True when the caller explicitly asked for tokens in the body (non-browser clients only). */
export function wantsTokensInBody(req: Request) {
    return String(req.get("X-Auth-Mode") ?? "").toLowerCase() === "token";
}

/**
 * Starts a session for a user: new access + refresh tokens, refresh token saved for rotation checks,
 * cookies set. Returns the tokens only if the client asked for them in the body.
 */
export async function issueSession(req: Request, res: Response, userId: bigint | string) {
    const id = userId.toString();
    const accessToken = signAccessToken(id);
    const refreshToken = signRefreshToken(id);
    await prisma.user.update({ where: { id: BigInt(id) }, data: { refreshToken } });

    setSessionCookies(req, res, accessToken, refreshToken);
    return wantsTokensInBody(req) ? { accessToken, refreshToken } : {};
}

export function setSessionCookies(req: Request, res: Response, accessToken: string, refreshToken: string) {
    const base = baseCookieOptions(req);
    res.cookie(ACCESS_COOKIE, accessToken, { ...base, path: "/", maxAge: ACCESS_MAX_AGE_MS });
    res.cookie(REFRESH_COOKIE, refreshToken, { ...base, path: REFRESH_COOKIE_PATH, maxAge: REFRESH_MAX_AGE_MS });
}

export function clearSessionCookies(req: Request, res: Response) {
    const base = baseCookieOptions(req);
    res.clearCookie(ACCESS_COOKIE, { ...base, path: "/" });
    res.clearCookie(REFRESH_COOKIE, { ...base, path: REFRESH_COOKIE_PATH });
}

/** A 5-minute token that only opens a socket.io connection; protect() refuses it for API calls. */
export function signSocketToken(userId: bigint | string) {
    return jwt.sign({ id: userId.toString(), purpose: SOCKET_TOKEN_PURPOSE }, process.env.JWT_SECRET || "secret", {
        expiresIn: "5m",
    });
}

export function isSocketToken(decoded: unknown) {
    return (decoded as { purpose?: string } | null)?.purpose === SOCKET_TOKEN_PURPOSE;
}
