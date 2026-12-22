import express from "express";
import {
    approveAdmin,
    deleteAdmin,
    getDashboardStats,
    listAdmins,
    getPendingInstitutes,
    getVerifiedInstitutes,
    getInstituteNames,
    getPendingStudentImports,
    getApprovedStudentImports,
    approveStudentImport,
    rejectStudentImport,
    approveInstitute,
    rejectInstitute,
    rejectAdmin,
    updateAdminRole,
    uploadAsset,
    getAllPermissions,
    updatePermissions,
    getMyPermissions,
    getAssignments
} from "../controllers/adminController.js";
import {
    bulkUpdateTransactions,
    createEventNews,
    deleteBracket,
    deleteEventNews,
    getAllCategories,
    getBrackets,
    getEventNews,
    getRegistrations,
    getRegistrationFilters, getTransactions,
    rejectTransaction,
    saveBracket,
    updateEventNews,
    verifyTransaction
} from "../controllers/adminEventController.js";
import {
    getPlayerDetails,
    listPlayers
} from "../controllers/adminPlayerController.js";
import { getDashboardStatsForRole } from "../controllers/adminDashboardController.js";
import { inviteAdmin, listInvitations, cancelInvitation, revokeAdmin, restoreAdmin, listAccessLog } from "../controllers/adminAccessController.js";
import { getCoachEntryReport } from "../controllers/coachEntryReportController.js";
import {
    approveEntryRefund, listEntryRefunds, markEntryRefunded, rejectEntryRefund, retryEntryRefund
} from "../controllers/entryRefundController.js";
import { getPlayerDetailsForRole, listPlayersForRole, updatePlayerProfileForRole } from "../controllers/adminScopedController.js";
import {
    getBroadcastAudience,
    getBroadcastDetail,
    listBroadcasts,
    refreshBroadcast,
    retryBroadcast,
    sendBroadcast,
} from "../controllers/broadcastController.js";
import {
    getSettings, updateSettings
} from "../controllers/settingsController.js";
import { getRegistrationChanges, replaceRegistrationPlayer } from "../controllers/registrationChangeController.js";
import { addEntries, getAddEntryOptions, listCategoryEntries, listPlayerOptions, lookupPlayers, previewEntries } from "../controllers/adminAddEntryController.js";
import { adminCancelEntry, approveRequest, listEventRequests, rejectRequest } from "../controllers/registrationRequestController.js";
import { fromBody, fromQuery, fromRow, requireEventAccess } from "../middleware/eventAccess.js";
import { requirePermission, requireSuperAdmin, verifyAdmin } from "../middleware/rbacMiddleware.js";
import { categoryScope } from "../middleware/sportCategoryScope.js";
import { listProfileChanges } from "../controllers/profileChangeController.js";
import { createMasterEvent, deleteMasterEvent, getMasterEvent, listMasterEvents, updateMasterEvent } from "../controllers/masterEventController.js";

const router = express.Router();

// Shorthands. superOnly: verifyAdmin + super admin. Event guards: the admin
// must manage the event the request is about (super admins always pass).
const superOnly = [verifyAdmin, requireSuperAdmin];
const newsEventFromBody = requireEventAccess(fromBody("eventId", "event_id"));
const newsEventFromRow = requireEventAccess(fromRow("event_news"));
const bracketEventFromQuery = requireEventAccess(fromQuery("eventId"));
const bracketEventFromBody = requireEventAccess(fromBody("eventId", "event_id"));
const bracketEventFromRow = requireEventAccess(fromRow("event_brackets"));
const registrationEvent = requireEventAccess(fromRow("event_registrations"));
const newsEventFromQuery = requireEventAccess(fromQuery("eventId"));
// A broadcast to one event's players needs that event; "all players" does not.
const broadcastAudienceEvent = (pickAudience) => {
    const guard = requireEventAccess((req) => pickAudience(req)?.eventId);
    return (req, res, next) => (pickAudience(req)?.type === "event" ? guard(req, res, next) : next());
};

/* ================= ADMIN MANAGEMENT ================= */
router.get("/list-admins", superOnly, listAdmins);
router.get("/assignments", superOnly, getAssignments);
router.get("/institutes/pending", superOnly, getPendingInstitutes);
router.get("/institutes/verified", superOnly, getVerifiedInstitutes);
router.get("/institutes/names", verifyAdmin, getInstituteNames);
router.get("/institutes/imports/pending", superOnly, getPendingStudentImports);
router.get("/institutes/imports/approved", superOnly, getApprovedStudentImports);
router.put("/institutes/imports/:id/approve", superOnly, approveStudentImport);
router.delete("/institutes/imports/:id/reject", superOnly, rejectStudentImport);
router.put("/institutes/:id/approve", superOnly, approveInstitute);
router.put("/institutes/:id/reject", superOnly, rejectInstitute);
router.post("/approve-admin/:id", superOnly, approveAdmin);
router.post("/reject-admin/:id", superOnly, rejectAdmin);
router.post("/update-admin-role/:id", superOnly, updateAdminRole);
router.delete("/delete-admin/:id", superOnly, deleteAdmin);
router.post("/invite-admin", superOnly, inviteAdmin);
router.get("/admin-invitations", superOnly, listInvitations);
router.delete("/admin-invitations/:id", superOnly, cancelInvitation);
router.post("/revoke-admin/:id", superOnly, revokeAdmin);
router.post("/restore-admin/:id", superOnly, restoreAdmin);
router.get("/admin-access-log", superOnly, listAccessLog);

/* ================= MASTER EVENTS ================= */
// Super admin, or an admin given the "master_events" permission (checked inside).
router.get("/master-events", verifyAdmin, listMasterEvents);
router.get("/master-events/:id", verifyAdmin, getMasterEvent);
router.post("/master-events", verifyAdmin, createMasterEvent);
router.put("/master-events/:id", verifyAdmin, updateMasterEvent);
router.delete("/master-events/:id", verifyAdmin, deleteMasterEvent);

/* ================= DASHBOARD ================= */
router.get("/dashboard-stats", verifyAdmin, getDashboardStatsForRole);
router.post("/upload", verifyAdmin, uploadAsset);
/* ================= BROADCASTS ================= */
// /broadcast/audience must be declared before any /broadcast/:something route
// so "audience" is not swallowed as a parameter.
router.get("/broadcast/audience", verifyAdmin, requirePermission("broadcast"), broadcastAudienceEvent((req) => req.query), getBroadcastAudience);
router.post("/broadcast", verifyAdmin, requirePermission("broadcast"), broadcastAudienceEvent((req) => req.body?.audience), sendBroadcast);
router.get("/broadcasts", verifyAdmin, requirePermission("broadcast"), listBroadcasts);
router.get("/broadcasts/:id", verifyAdmin, requirePermission("broadcast"), getBroadcastDetail);
router.post("/broadcasts/:id/retry", verifyAdmin, requirePermission("broadcast"), retryBroadcast);
router.post("/broadcasts/:id/refresh", verifyAdmin, requirePermission("broadcast"), refreshBroadcast);

/* ================= PLAYER MANAGEMENT ================= */
// A super admin sees every player; an admin sees only the players registered in
// the events assigned to them.
router.get("/players", verifyAdmin, listPlayersForRole);
router.get("/players/:id", verifyAdmin, getPlayerDetailsForRole);
// Age & Gender tab: super admins, and admins a super admin granted it to.
router.patch("/players/:id/profile", verifyAdmin, requirePermission("player_profiles"), updatePlayerProfileForRole);
router.get("/profile-changes", verifyAdmin, requirePermission("player_profiles"), listProfileChanges);

/* ================= SETTINGS ================= */
router.get("/settings", verifyAdmin, getSettings);
router.post("/settings", superOnly, updateSettings);

/* ================= EVENT MANAGEMENT (GLOBAL) ================= */
router.get("/all-categories", verifyAdmin, getAllCategories);
router.get("/registrations", verifyAdmin, getRegistrations);
// Event/category dropdown options for the registrations page
router.get("/registrations/filters", verifyAdmin, getRegistrationFilters);
router.get("/transactions", verifyAdmin, getTransactions);
// Entries made by coaches / institute heads (report, same event scope as transactions)
router.get("/coach-entries", verifyAdmin, getCoachEntryReport);
// Their cancellation requests and the refunds
router.get("/entry-refunds", verifyAdmin, listEntryRefunds);
router.post("/entry-refunds/:id/approve", verifyAdmin, requireEventAccess(fromRow("entry_refunds")), approveEntryRefund);
router.post("/entry-refunds/:id/reject", verifyAdmin, requireEventAccess(fromRow("entry_refunds")), rejectEntryRefund);
router.post("/entry-refunds/:id/retry", verifyAdmin, requireEventAccess(fromRow("entry_refunds")), retryEntryRefund);
router.post("/entry-refunds/:id/mark-refunded", verifyAdmin, requireEventAccess(fromRow("entry_refunds")), markEntryRefunded);

/* ================= TRANSACTION ACTIONS ================= */
router.put("/transactions/:id/verify", verifyAdmin, registrationEvent, verifyTransaction);
router.put("/transactions/:id/reject", verifyAdmin, registrationEvent, rejectTransaction);
router.post("/transactions/bulk-update", verifyAdmin, bulkUpdateTransactions);

/* ================= ADD PLAYERS (superadmin only) ================= */
router.get("/add-entries/options", superOnly, getAddEntryOptions);
router.post("/add-entries/preview", superOnly, previewEntries);
router.post("/add-entries/players", superOnly, listPlayerOptions);
router.post("/add-entries/lookup", superOnly, lookupPlayers);
router.get("/add-entries/entries", superOnly, listCategoryEntries);
router.post("/add-entries", superOnly, addEntries);

/* ================= REGISTRATION CHANGES ================= */
// Replace the player on a singles entry (before registration closes); history of an entry.
router.post("/registrations/:id/replace-player", verifyAdmin, registrationEvent, replaceRegistrationPlayer);
router.get("/registrations/:id/changes", verifyAdmin, registrationEvent, getRegistrationChanges);
router.post("/registrations/:id/cancel", verifyAdmin, registrationEvent, adminCancelEntry);
// Singles players' cancel / replace requests, approved or rejected by the admin.
router.get("/registration-requests", verifyAdmin, requireEventAccess(fromQuery("eventId")), listEventRequests);
router.post("/registration-requests/:id/approve", verifyAdmin, requireEventAccess(fromRow("registration_requests")), approveRequest);
router.post("/registration-requests/:id/reject", verifyAdmin, requireEventAccess(fromRow("registration_requests")), rejectRequest);

/* ================= NEWS MANAGEMENT ================= */
router.get("/news", verifyAdmin, newsEventFromQuery, getEventNews);
router.post("/news", verifyAdmin, newsEventFromBody, createEventNews);
router.put("/news/:id", verifyAdmin, newsEventFromRow, updateEventNews);
router.delete("/news/:id", verifyAdmin, newsEventFromRow, deleteEventNews);

/* ================= BRACKETS MANAGEMENT ================= */
router.get("/brackets", verifyAdmin, bracketEventFromQuery, getBrackets);
router.post("/brackets", verifyAdmin, bracketEventFromBody, categoryScope({
    eventId: (req) => req.body?.eventId || req.body?.event_id,
    categoryId: (req) => req.body?.category,
}), saveBracket);
router.delete("/brackets/:id", verifyAdmin, bracketEventFromRow, deleteBracket);

/* ================= PERMISSIONS MANAGEMENT ================= */
router.get("/permissions", superOnly, getAllPermissions);           // superadmin only — all admins + their permissions
router.put("/permissions/:adminId", superOnly, updatePermissions); // superadmin only — toggle specific admin's permissions
router.get("/my-permissions", verifyAdmin, getMyPermissions);         // any admin — get own permissions on login

export default router;