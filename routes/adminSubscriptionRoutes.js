import express from "express";
import {
    adminSubscriptionHistory,
    assignSubscription,
    cancelSubscription,
    createPlan,
    createSubscriptionOrder,
    deletePlan,
    listAdminSubscriptions,
    listPlans,
    mySubscription,
    updatePlan,
    verifySubscriptionPayment,
} from "../controllers/adminSubscriptionController.js";
import { requireSuperAdmin, verifyAdmin } from "../middleware/rbacMiddleware.js";

// Mounted at /api/admin/subscriptions. Admin subscriptions (SP-037).
const router = express.Router();
const superOnly = [verifyAdmin, requireSuperAdmin];

// The signed-in admin's own plan, and buying / renewing it online.
router.get("/me", verifyAdmin, mySubscription);
router.post("/order", verifyAdmin, createSubscriptionOrder);
router.post("/verify", verifyAdmin, verifySubscriptionPayment);

// Super admin: plans and every admin's subscription.
router.get("/plans", superOnly, listPlans);
router.post("/plans", superOnly, createPlan);
router.put("/plans/:id", superOnly, updatePlan);
router.delete("/plans/:id", superOnly, deletePlan);
router.get("/admins", superOnly, listAdminSubscriptions);
router.get("/admins/:adminId/history", superOnly, adminSubscriptionHistory);
router.post("/admins/:adminId/assign", superOnly, assignSubscription);
router.post("/periods/:id/cancel", superOnly, cancelSubscription);

export default router;
