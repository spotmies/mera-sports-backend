import { cacheRoute } from "../middleware/responseCache.js";
import express from "express";
import { createAdvertisement, deleteAdvertisement, getAdvertisements, reorderAdvertisements, toggleAdvertisement, updateAdvertisement } from "../controllers/advertisementController.js";
import { requirePermission, verifyAdmin } from "../middleware/rbacMiddleware.js";

// Writes need the admin's "advertisements" permission; reading stays public.
const canManageAds = [verifyAdmin, requirePermission("advertisements")];

const router = express.Router();

// Only the player site's list is cached. The admin list (paged, with a token) is
// always read fresh so a newly saved ad shows up straight away.
const cachePublicList = cacheRoute("ads", 120);
router.get("/", (req, res, next) => (req.query.scope === "public" ? cachePublicList(req, res, next) : next()), getAdvertisements);
router.post("/", canManageAds, createAdvertisement);
router.patch("/reorder", canManageAds, reorderAdvertisements);
router.put("/:id", canManageAds, updateAdvertisement);
router.delete("/:id", canManageAds, deleteAdvertisement);
router.patch("/:id/toggle", canManageAds, toggleAdvertisement);

export default router;
