import express from "express";
import {
    addEventUmpire,
    createUmpire,
    getEventUmpires,
    listUmpires,
    removeEventUmpire,
    umpireMe,
    umpireChangePassword,
    umpirePasswordLogin,
    umpireProfile,
    umpireResetPassword,
    umpireSendOtp,
    umpireVerifyOtp,
    updateUmpire,
} from "../controllers/umpireController.js";
import {
    assignMatchesUmpire, assignMatchUmpire, correctMatchResult, matchScoreLog,
    umpireCorrect, umpireEventMatches, umpireMatch, umpireOutcome, umpireSaveDraft, umpireSubmit,
} from "../controllers/umpireScoringController.js";
import {
    assignHeatUmpire, heatScoreHistory, listHeatAssignments, umpireHeat, umpireHeatDraft, umpireHeatReopen, umpireHeatSubmit,
} from "../controllers/umpireHeatController.js";
import { fromBody, fromParam, fromRow, requireEventAccess } from "../middleware/eventAccess.js";
import { verifyAdmin } from "../middleware/rbacMiddleware.js";
import { verifyUmpire } from "../middleware/umpireAuth.js";

// Mounted at /api/admin. Admins and superadmins only; the event panel routes
// also need access to that event.
export const adminUmpireRoutes = express.Router();
const byEvent = requireEventAccess(fromParam("id"));

adminUmpireRoutes.get("/umpires", verifyAdmin, listUmpires);
adminUmpireRoutes.post("/umpires", verifyAdmin, createUmpire);
adminUmpireRoutes.patch("/umpires/:umpireId", verifyAdmin, updateUmpire);
adminUmpireRoutes.get("/events/:id/umpires", verifyAdmin, byEvent, getEventUmpires);
adminUmpireRoutes.post("/events/:id/umpires", verifyAdmin, byEvent, addEventUmpire);
adminUmpireRoutes.delete("/events/:id/umpires/:umpireId", verifyAdmin, byEvent, removeEventUmpire);

adminUmpireRoutes.get("/events/:id/heat-assignments", verifyAdmin, byEvent, listHeatAssignments);
adminUmpireRoutes.put("/events/:id/heat-assignments", verifyAdmin, byEvent, assignHeatUmpire);
adminUmpireRoutes.get("/events/:id/heat-score-log", verifyAdmin, byEvent, heatScoreHistory);

// Giving matches to umpires, corrections and history.
const byMatch = requireEventAccess(fromRow("matches", "matchId"));
adminUmpireRoutes.patch("/umpire-assignments/:matchId", verifyAdmin, byMatch, assignMatchUmpire);
adminUmpireRoutes.post("/umpire-assignments", verifyAdmin, requireEventAccess(fromBody("eventId")), assignMatchesUmpire);
adminUmpireRoutes.post("/match-corrections/:matchId", verifyAdmin, byMatch, correctMatchResult);
adminUmpireRoutes.get("/match-score-log/:matchId", verifyAdmin, byMatch, matchScoreLog);

// Mounted at /api/umpire. Sign-in is open; everything else needs an umpire token.
const umpireRoutes = express.Router();
umpireRoutes.post("/auth/login", umpirePasswordLogin);
umpireRoutes.post("/auth/otp/send", umpireSendOtp);
umpireRoutes.post("/auth/otp/verify", umpireVerifyOtp);
umpireRoutes.post("/auth/password/reset", umpireResetPassword);
umpireRoutes.get("/profile", verifyUmpire, umpireProfile);
umpireRoutes.post("/password", verifyUmpire, umpireChangePassword);
umpireRoutes.get("/me", verifyUmpire, umpireMe);
umpireRoutes.get("/events/:eventId/matches", verifyUmpire, umpireEventMatches);
umpireRoutes.get("/matches/:matchId", verifyUmpire, umpireMatch);
umpireRoutes.put("/matches/:matchId/draft", verifyUmpire, umpireSaveDraft);
umpireRoutes.post("/matches/:matchId/submit", verifyUmpire, umpireSubmit);
umpireRoutes.post("/matches/:matchId/outcome", verifyUmpire, umpireOutcome);
umpireRoutes.post("/matches/:matchId/correct", verifyUmpire, umpireCorrect);

const HEAT = "/events/:eventId/heats/:categoryKey/:heatId";
umpireRoutes.get(HEAT, verifyUmpire, umpireHeat);
umpireRoutes.put(`${HEAT}/draft`, verifyUmpire, umpireHeatDraft);
umpireRoutes.post(`${HEAT}/submit`, verifyUmpire, umpireHeatSubmit);
umpireRoutes.post(`${HEAT}/reopen`, verifyUmpire, umpireHeatReopen);

export default umpireRoutes;
