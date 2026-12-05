import { asyncHandler } from "../middlewares/asyncHandler";
import { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/responseWrapper";
import { prisma } from "../config/prisma";
import { AppError } from "../utils/AppError";

/**
 * Reels: admins post them from PHP; customers watch, like, comment and share them here.
 * Likes and views are one row per user per reel (unique keys), so repeated taps or replays never double count.
 */

const COMMENT_MAX = 500;
const COMMENTS_PER_MINUTE = 10;

const userSelect = { id: true, name: true, username: true, pictureUrl: true } as const;

function parseId(raw: unknown): bigint | null {
    return typeof raw === "string" && /^[0-9]{1,19}$/.test(raw) ? BigInt(raw) : null;
}

function currentUserId(req: Request): bigint {
    return BigInt((req as any).user.id);
}

type ReelRow = { id: bigint; url: string; cloudinaryPublicId: string; fileType: string; caption: string | null; createdAt: Date | null; updatedAt: Date | null };

/** Adds like/comment/view counts and whether the current user liked each reel. */
async function withEngagement(reels: ReelRow[], userId: bigint) {
    if (reels.length === 0) return [];
    const ids = reels.map((r) => r.id);
    const [likes, comments, views, mine] = await Promise.all([
        prisma.reelLike.groupBy({ by: ["reelId"], where: { reelId: { in: ids } }, _count: { _all: true } }),
        prisma.reelComment.groupBy({ by: ["reelId"], where: { reelId: { in: ids } }, _count: { _all: true } }),
        prisma.reelView.groupBy({ by: ["reelId"], where: { reelId: { in: ids } }, _count: { _all: true } }),
        prisma.reelLike.findMany({ where: { reelId: { in: ids }, userId }, select: { reelId: true } }),
    ]);
    const countMap = (rows: { reelId: bigint; _count: { _all: number } }[]) => new Map(rows.map((r) => [r.reelId.toString(), r._count._all]));
    const likeCounts = countMap(likes);
    const commentCounts = countMap(comments);
    const viewCounts = countMap(views);
    const liked = new Set(mine.map((m) => m.reelId.toString()));

    return reels.map((reel) => {
        const id = reel.id.toString();
        return {
            id,
            url: reel.url,
            cloudinaryPublicId: reel.cloudinaryPublicId,
            fileType: reel.fileType,
            caption: reel.caption,
            createdAt: reel.createdAt,
            updatedAt: reel.updatedAt,
            likeCount: likeCounts.get(id) ?? 0,
            commentCount: commentCounts.get(id) ?? 0,
            viewCount: viewCounts.get(id) ?? 0,
            likedByMe: liked.has(id),
        };
    });
}

async function findReelOr404(rawId: unknown, next: NextFunction) {
    const id = parseId(rawId);
    const reel = id ? await prisma.reel.findUnique({ where: { id } }) : null;
    if (!reel) {
        next(new AppError("This reel is no longer available.", 404));
        return null;
    }
    return reel;
}

/** GET /reels — newest first, paginated. */
export const getReels = asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 10));
    const skip = (page - 1) * limit;

    const [reels, total] = await Promise.all([
        prisma.reel.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit }),
        prisma.reel.count(),
    ]);

    return sendSuccess(res, 200, "Reels fetched successfully", {
        data: await withEngagement(reels, currentUserId(req)),
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / limit)),
        total,
        per_page: limit,
    });
});

/** GET /reels/:id — one reel, for shared links. */
export const getReel = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reel = await findReelOr404(req.params.id, next);
    if (!reel) return;
    const [data] = await withEngagement([reel], currentUserId(req));
    return sendSuccess(res, 200, "Reel fetched successfully", data);
});

/**
 * PUT /reels/:id/like { liked: boolean } — sets the like rather than toggling it,
 * so a double tap on an already-liked reel stays liked.
 */
export const setReelLike = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reel = await findReelOr404(req.params.id, next);
    if (!reel) return;
    if (typeof req.body?.liked !== "boolean") return next(new AppError("liked must be true or false.", 422));
    const userId = currentUserId(req);

    if (req.body.liked) {
        await prisma.reelLike.createMany({ data: [{ reelId: reel.id, userId }], skipDuplicates: true });
    } else {
        await prisma.reelLike.deleteMany({ where: { reelId: reel.id, userId } });
    }
    const likeCount = await prisma.reelLike.count({ where: { reelId: reel.id } });
    return sendSuccess(res, 200, req.body.liked ? "Reel liked" : "Like removed", { liked: req.body.liked, likeCount });
});

/** POST /reels/:id/view — counts the current user once per reel. */
export const recordReelView = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reel = await findReelOr404(req.params.id, next);
    if (!reel) return;
    await prisma.reelView.createMany({ data: [{ reelId: reel.id, userId: currentUserId(req) }], skipDuplicates: true });
    return sendSuccess(res, 200, "View recorded", null);
});

const formatComment = (c: { id: bigint; comment: string; createdAt: Date | null; userId: bigint; user: { id: bigint; name: string; username: string | null; pictureUrl: string | null } }, userId: bigint) => ({
    id: c.id.toString(),
    comment: c.comment,
    createdAt: c.createdAt,
    isMine: c.userId === userId,
    user: { id: c.user.id.toString(), name: c.user.name, username: c.user.username, pictureUrl: c.user.pictureUrl },
});

/** GET /reels/:id/comments?cursor= — newest first, 20 at a time. */
export const getReelComments = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reel = await findReelOr404(req.params.id, next);
    if (!reel) return;
    const cursor = parseId(req.query.cursor);
    const take = 20;
    const rows = await prisma.reelComment.findMany({
        where: { reelId: reel.id, ...(cursor ? { id: { lt: cursor } } : {}) },
        orderBy: { id: "desc" },
        take: take + 1,
        include: { user: { select: userSelect } },
    });
    const hasMore = rows.length > take;
    const page = rows.slice(0, take);
    const userId = currentUserId(req);
    return sendSuccess(res, 200, "Comments fetched successfully", {
        data: page.map((c) => formatComment(c, userId)),
        nextCursor: hasMore ? page[page.length - 1]!.id.toString() : null,
        total: await prisma.reelComment.count({ where: { reelId: reel.id } }),
    });
});

/** POST /reels/:id/comments { comment } */
export const addReelComment = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reel = await findReelOr404(req.params.id, next);
    if (!reel) return;
    const text = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
    if (!text) return next(new AppError("Write something before posting.", 422));
    if (text.length > COMMENT_MAX) return next(new AppError(`Comments can be at most ${COMMENT_MAX} characters.`, 422));

    const userId = currentUserId(req);
    const recent = await prisma.reelComment.count({ where: { userId, createdAt: { gte: new Date(Date.now() - 60_000) } } });
    if (recent >= COMMENTS_PER_MINUTE) return next(new AppError("You're commenting too fast. Please wait a moment.", 429));

    const created = await prisma.reelComment.create({
        data: { reelId: reel.id, userId, comment: text },
        include: { user: { select: userSelect } },
    });
    return sendSuccess(res, 201, "Comment posted", formatComment(created, userId));
});

/** DELETE /reels/:id/comments/:commentId — only your own comment. Admins delete others from PHP. */
export const deleteReelComment = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const reelId = parseId(req.params.id);
    const commentId = parseId(req.params.commentId);
    const userId = currentUserId(req);
    if (!reelId || !commentId) return next(new AppError("Comment not found.", 404));
    const { count } = await prisma.reelComment.deleteMany({ where: { id: commentId, reelId, userId } });
    if (count === 0) return next(new AppError("Comment not found.", 404));
    return sendSuccess(res, 200, "Comment deleted", null);
});
