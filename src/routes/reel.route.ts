import { Router } from "express";
import { protect } from "../middlewares/auth";
import {
    getReels,
    getReel,
    setReelLike,
    recordReelView,
    getReelComments,
    addReelComment,
    deleteReelComment,
} from "../controllers/reel.controller";

const router = Router();

// Protect all reels routes
router.use(protect);

router.get("/", getReels);
router.get("/:id", getReel);
router.put("/:id/like", setReelLike);
router.post("/:id/view", recordReelView);
router.get("/:id/comments", getReelComments);
router.post("/:id/comments", addReelComment);
router.delete("/:id/comments/:commentId", deleteReelComment);

export default router;
