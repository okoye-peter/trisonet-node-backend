import { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
// import { prisma } from '../config/prisma';
import { asyncHandler } from "../middlewares/asyncHandler";
import { AppError } from "../utils/AppError";
import { sendSuccess } from "../utils/responseWrapper";
import { signAccessToken, signRefreshToken } from "../utils/jwt";
import {
  issueSession,
  setSessionCookies,
  clearSessionCookies,
  signSocketToken,
  ACCESS_COOKIE,
  REFRESH_COOKIE,
} from "../utils/authCookies";
import { createUser } from "../services/customer_registration.service";
import { prisma } from "../config/prisma";
import { ROLES, PHP_HOSTED_ROLES } from "../config/constants";
import { getSafeUserWallets } from "../utils/prismaUtils";
import WalletService from "../services/wallet.service";
import { toPhpWallClock } from "../utils/phpClock";
import { PatronAdminLinkService } from "../services/patron_admin_link.service";
import { hasPaidPatronActivation, getGroupPatronStatus, type GroupPatronStatus } from "../services/patron_activation";

const PHP_HOSTED_LOGIN_MESSAGE =
  "Influencer (coordinator) and sponsor accounts log in on app.trisonet.com, not here.";

export const register = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const userData = req.body;

    const existingUser = await prisma.user.findFirst({
      where: {
        OR: [
            { email: userData.email?.toLowerCase() },
            { username: userData.username?.toLowerCase() },
            { phone: userData.phone }
        ]
      },
    });
    if (existingUser) {
      if (existingUser.email == userData.email)
        return next(new AppError("Email already in use", 400));

      if (existingUser.username?.toLowerCase() === userData.username?.toLowerCase())
        return next(new AppError("Username already in use", 400));

      if (existingUser.phone == userData.phone)
        return next(new AppError("Phone number already in use", 400));
    

    }

    await createUser(userData);

    sendSuccess(res, 201, "User registered successfully");
  },
);

export const getPublicPatronPlans = asyncHandler(
  async (req: Request, res: Response) => {
    const plans = await (prisma as any).patronPlan.findMany({
      orderBy: { minAmount: "asc" },
    });
    return sendSuccess(res, 200, "Patron plans retrieved successfully", plans);
  },
);

export const registerPatron = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { name, email, phone, password, patronType, planId, groupName } = req.body;

    const existingUser = await prisma.user.findFirst({ where: { email } });
    if (existingUser) {
      return next(new AppError("Email already in use", 400));
    }

    if (patronType === "group") {
      if (!groupName || !groupName.trim()) {
        return next(new AppError("Group name is required", 400));
      }

      const existingGroup = await (prisma as any).patronGroup.findFirst({
        where: { name: groupName.trim() },
      });
      if (existingGroup) {
        return next(new AppError("Group name already taken", 400));
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const username = email.split("@")[0] + crypto.randomInt(1000, 9999);

    const user = await prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          name,
          email,
          phone,
          password: hashedPassword,
          username,
          role: ROLES.PATRON,
          patronPlanId: planId ? BigInt(planId) : null,
        },
      });

      if (patronType === "group") {
        const groupData: any = {
          name: groupName.trim(),
          owner: { connect: { id: createdUser.id } },
          type: patronType,
        };
        if (planId) {
          groupData.plan = { connect: { id: BigInt(planId) } };
        }
        const group = await (tx as any).patronGroup.create({ data: groupData });

        await tx.user.update({
          where: { id: createdUser.id },
          data: {
            patronGroupId: group.id,
            pending_patron_type: "group",
          },
        });
      }

      // Initialize wallets (direct and patronage)
      await WalletService.createWallets(createdUser.id, ROLES.PATRON, tx);

      return createdUser;
    });

    const tokens = await issueSession(req, res, user.id);

    const patronPlan = planId
      ? await (prisma as any).patronPlan.findUnique({
          where: { id: BigInt(planId) },
        })
      : null;
    const wallets = await getSafeUserWallets(user.id);
    const { password: _, refreshToken: _rt, ...userWithoutPassword } = user as any;

    sendSuccess(res, 201, "Patron registered successfully", {
      user: { ...userWithoutPassword, wallets, patronPlan },
      ...tokens,
    });
  },
);

export const login = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { email, emailOrUsername, password } = req.body;
    const identifier = email || emailOrUsername;
    const user = await prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [
          { email: { equals: identifier } },
          { username: { equals: identifier } },
        ],
      },
      omit: {
        withdrawalPinResetOtp: true,
        withdrawalPinResetOtpSentAt: true,
        emailVerificationCode: true,
        emailVerificationCodeSentAt: true,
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
        sponsorSlot: true,
        loginYearlyCount: true,
        schoolFeesPermittedAt: true,
        withdrawalBypassAt: true,
        activationCardId: true,
        blockedAt: true,
        bvn: true,
      },
      include: {
        region: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (
      !user ||
      !(await bcrypt.compare(password, user.password)) ||
      user.isInfant
    ) {
      return next(new AppError("Incorrect email or password", 401));
    }

    if (PHP_HOSTED_ROLES.includes(Number(user.role))) {
      return next(new AppError(PHP_HOSTED_LOGIN_MESSAGE, 403));
    }

    if (Number(user.role) === ROLES.PATRON && (user as any).isDeactivated) {
      return next(new AppError("This account has been deactivated. Please contact your patron.", 403));
    }

    const wallets = await getSafeUserWallets(user.id);

    // Allow Patrons, Admins, and Super Admins to bypass the level 2 requirement
    const bypassRoles = [ROLES.PATRON, ROLES.ADMIN, ROLES.SUPER_ADMIN];
    // if (user.level < 2 && !bypassRoles.includes(user.role as any)) {
    //     return next(new AppError('Your account requires level 2 verification to login.', 403));
    // }

    const tokens = await issueSession(req, res, user.id);

    // Compute patron-specific fields
    let patronActivated = false;
    let patronPlan = null;
    let groupStatus: GroupPatronStatus = { isGroupPatron: false, isOrganizationLeader: false, organizationFunded: false };
    if (Number(user.role) === ROLES.PATRON) {
      const plan = (user as any).patronPlanId
        ? await (prisma as any).patronPlan.findUnique({
            where: { id: (user as any).patronPlanId },
          })
        : (user as any).patronGroupId
          ? await (prisma as any).patronGroup
              .findUnique({
                where: { id: (user as any).patronGroupId },
                include: { plan: true },
              })
              .then((group: any) => group?.plan || null)
          : null;
      patronPlan = plan;

      groupStatus = await getGroupPatronStatus(user as any);
      patronActivated =
        (await hasPaidPatronActivation(user.id, plan?.minAmount)) ||
        // Group patrons are activated by their organization being funded, not by a payment of their own.
        groupStatus.organizationFunded ||
        // The admin member account never pays a patron plan; it works through its patron links.
        (await PatronAdminLinkService.isAdminMember(user.id));
    }

    const { password: _, refreshToken: _rt, ...userWithoutPassword } = user as any;

    sendSuccess(res, 200, "User logged in successfully", {
      user: { ...userWithoutPassword, wallets, patronPlan, patronActivated, isGroupPatron: groupStatus.isGroupPatron, isOrganizationLeader: groupStatus.isOrganizationLeader },
      ...tokens,
    });
  },
);

/**
 * Rotates the session. The browser app sends nothing: the refresh token comes from the httpOnly cookie and the
 * new tokens go back as cookies only. A refresh token in the body is the old localStorage flow: with
 * `X-Auth-Mode: cookie` (the web app moving an old session to cookies) it also answers with cookies only;
 * without it (non-browser clients) the tokens come back in the body as before.
 */
export const getNewToken = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const cookieToken = req.cookies?.[REFRESH_COOKIE] as string | undefined;
    const bodyToken = req.body?.refreshToken as string | undefined;
    const refreshToken = cookieToken || bodyToken;
    const answerWithCookies = !!cookieToken || String(req.get("X-Auth-Mode") ?? "").toLowerCase() === "cookie";

    if (!refreshToken) {
      clearSessionCookies(req, res);
      return next(new AppError("Invalid refresh token", 401));
    }

    try {
      const decoded = jwt.verify(
        refreshToken,
        process.env.JWT_REFRESH_SECRET || "refresh_secret",
      ) as { id: string };
      const user = await prisma.user.findUnique({
        where: { id: BigInt(decoded.id) },
        omit: { refreshToken: false }, // globally omitted (config/prisma.ts); needed here to compare
      });

      if (!user || user.refreshToken !== refreshToken || PHP_HOSTED_ROLES.includes(Number(user.role))) {
        clearSessionCookies(req, res);
        return next(new AppError("Invalid refresh token", 401));
      }

      const newAccessToken = signAccessToken(user.id.toString());
      const newRefreshToken = signRefreshToken(user.id.toString());

      // Rotate only if nobody rotated it meanwhile: two tabs refreshing at once must not both win.
      const { count } = await prisma.user.updateMany({
        where: { id: user.id, refreshToken },
        data: { refreshToken: newRefreshToken },
      });
      if (!count) {
        return next(new AppError("Session was refreshed elsewhere. Please retry.", 401));
      }

      if (answerWithCookies) {
        setSessionCookies(req, res, newAccessToken, newRefreshToken);
        return sendSuccess(res, 200, "Token refreshed successfully", {});
      }

      sendSuccess(res, 200, "Token refreshed successfully", {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
      });
    } catch (error) {
      clearSessionCookies(req, res);
      return next(new AppError("Invalid refresh token", 401));
    }
  },
);

/**
 * Ends the session: clears the cookies and revokes the refresh token on the server, so a copied refresh
 * token stops working too. Always succeeds, even with no session.
 */
export const logout = asyncHandler(async (req: Request, res: Response) => {
  const refreshToken = (req.cookies?.[REFRESH_COOKIE] as string | undefined) || (req.body?.refreshToken as string | undefined);
  const accessToken =
    (req.cookies?.[ACCESS_COOKIE] as string | undefined) ||
    (req.headers.authorization?.startsWith("Bearer") ? req.headers.authorization.split(" ")[1] : undefined);

  let userId: string | null = null;
  for (const [token, secret] of [
    [refreshToken, process.env.JWT_REFRESH_SECRET || "refresh_secret"],
    [accessToken, process.env.JWT_SECRET || "secret"],
  ] as const) {
    if (!token || userId) continue;
    try {
      userId = (jwt.verify(token, secret) as { id: string }).id;
    } catch {
      // expired or invalid: try the other one
    }
  }

  if (userId) {
    await prisma.user.updateMany({ where: { id: BigInt(userId) }, data: { refreshToken: null } });
  }
  clearSessionCookies(req, res);
  sendSuccess(res, 200, "Logged out successfully", {});
});

/** Short-lived token the browser uses only to open the chat/auction socket connection. */
export const getSocketToken = asyncHandler(async (req: Request, res: Response) => {
  const user = (req as any).user;
  sendSuccess(res, 200, "Socket token issued", { token: signSocketToken(user.id) });
});

export const handleAuthHandoff = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { token } = req.body;

    if (!token) return next(new AppError("Token required", 400));

    const hashedToken = crypto
      .createHash("sha256")
      .update(token as string)
      .digest("hex");

    // Look up the token in the shared DB
    const record = await prisma.authHandoffToken.findFirst({
      where: {
        token: hashedToken,
        used: false,
        // expires_at is written by PHP on its own clock (Africa/Lagos), so compare on that clock
        expiresAt: {
          gt: toPhpWallClock(),
        },
      },
    });

    if (!record) {
      return next(new AppError("Invalid or expired token", 401));
    }

    // Mark as used immediately (one-time use)
    await prisma.authHandoffToken.update({
      where: { id: record.id },
      data: { used: true },
    });

    // Fetch user from shared DB
    const user = await prisma.user.findUnique({
      where: { id: record.userId },
      omit: {
        withdrawalPinResetOtp: true,
        withdrawalPinResetOtpSentAt: true,
        emailVerificationCode: true,
        emailVerificationCodeSentAt: true,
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
            name: true,
          },
        },
      },
    });

    if (!user) {
      return next(new AppError("User not found", 404));
    }

    if (PHP_HOSTED_ROLES.includes(Number(user.role))) {
      return next(new AppError(PHP_HOSTED_LOGIN_MESSAGE, 403));
    }

    // Start a normal session (cookies)
    const tokens = await issueSession(req, res, user.id);

    const wallets = await getSafeUserWallets(user.id);
    const userWithWallets = { ...user, wallets };
    const { password: _, refreshToken: _rt, ...userWithoutPassword } = userWithWallets as any;

    return sendSuccess(res, 200, "User logged in successfully", {
      user: userWithoutPassword,
      ...tokens,
    });
  },
);
