import crypto from "crypto";
import Razorpay from "razorpay";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { emitSubscriptionChange } from "../services/realtimeService.js";
import {
    buyRestriction,
    describePeriod,
    endPeriodsAt,
    FEATURE_KEYS,
    FEATURE_LABELS,
    getSubscriptionState,
    countEventsInPeriod,
    invalidateSubscriptionCache,
    nextPeriodStart,
    normalizeFeatures,
    periodEnd,
    REMINDER_DAYS,
    wholeOrNull,
} from "../utils/adminSubscription.js";
import { invalidateAdminPermissionCache } from "../middleware/rbacMiddleware.js";
import { formatDateIST } from "../utils/dateFormat.js";
import { sendSubscriptionCancelledEmail } from "../utils/mailer.js";

// Admin subscriptions (SP-037). Mounted at /api/admin/subscriptions.
//   Super admin: plans, every admin's plan, assign (offline / free), cancel.
//   Admin: my plan, buy / renew online with Razorpay.
// The rules themselves live in utils/adminSubscription.js.

const isMissingTable = (error) => error && (error.code === "42P01" || error.code === "PGRST205");
const NOT_READY = { message: "Subscriptions need a database update first. Ask the developer to deploy the latest backend.", code: "SUBSCRIPTIONS_NOT_READY" };

const getRazorpay = () => {
    const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = process.env;
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
        throw new Error("Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured");
    }
    return new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
};

// The plan of the admins who joined before subscriptions started. Always free.
const isLegacyPlan = (plan) => plan?.name === "Legacy" && plan.is_public === false;
// The super admin runs at most this many plans; Legacy is not one of them.
const MAX_PLANS = 3;
const planPrice = (plan) => (isLegacyPlan(plan) ? 0 : Number(plan.price || 0));

const planOut = (plan) => ({
    id: plan.id,
    name: plan.name,
    description: plan.description || "",
    price: planPrice(plan),
    duration_days: plan.duration_days,
    max_events: plan.max_events,
    features: plan.features,
    is_public: plan.is_public,
    is_active: plan.is_active,
    is_popular: plan.is_popular === true,
    sort_order: plan.sort_order,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
});

const changedAfterSaving = async (adminId) => {
    await Promise.all([
        invalidateSubscriptionCache(adminId),
        // getMyPermissions / requirePermission read the plan through this cache too.
        invalidateAdminPermissionCache(adminId),
    ]);
    // After the caches are cleared, so the refetch this causes reads the new plan.
    emitSubscriptionChange(adminId);
};

const notifySuperadmins = async (title, message, link = "/subscriptions") => {
    try {
        const { data } = await supabaseAdmin.from("users").select("id").eq("role", "superadmin");
        await Promise.all((data || []).map((sa) => createNotification(sa.id, title, message, "info", link)));
    } catch (err) {
        console.error("SUBSCRIPTION NOTIFY ERROR:", err.message || err);
    }
};

/** Checks a plan form. Returns { values } or { error }. */
const readPlanBody = (body, { partial = false, keepFree = false } = {}) => {
    const values = {};
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

    if (!partial || has("name")) {
        const name = String(body.name ?? "").trim();
        if (!name) return { error: "Plan name is required" };
        if (name.length > 80) return { error: "Plan name is too long (80 characters at most)" };
        values.name = name;
    }
    if (has("description")) values.description = String(body.description ?? "").trim().slice(0, 1000) || null;
    if (!partial || has("price")) {
        if (body.price === undefined || body.price === null || String(body.price).trim() === "") {
            return { error: "Enter the price" };
        }
        const price = Number(body.price);
        if (!Number.isFinite(price) || price < 0) return { error: "Price must be 0 or more" };
        // A plan must cost at least ₹1. Only a plan that is already free (Legacy)
        // may stay at ₹0 when it is edited.
        if (price < 1 && !(keepFree && price === 0)) return { error: "Price must be at least ₹1" };
        values.price = Math.round(price * 100) / 100;
    }
    if (!partial || has("duration_days")) {
        const days = wholeOrNull(body.duration_days, 1);
        if (Number.isNaN(days)) return { error: "Length must be a whole number of days (1 or more), or empty for never ending" };
        values.duration_days = days;
    }
    if (!partial || has("max_events")) {
        const max = wholeOrNull(body.max_events, 0);
        if (Number.isNaN(max)) return { error: "Event limit must be a whole number (0 or more), or empty for unlimited" };
        values.max_events = max;
    }
    if (!partial || has("features")) {
        const features = normalizeFeatures(body.features ?? null);
        if (features === undefined) return { error: "Features must be a list" };
        values.features = features;
    }
    if (has("is_public")) values.is_public = body.is_public === true;
    if (has("is_active")) values.is_active = body.is_active === true;
    if (has("is_popular")) values.is_popular = body.is_popular === true;
    if (has("sort_order")) {
        const order = Number(body.sort_order);
        values.sort_order = Number.isInteger(order) ? order : 0;
    }
    return { values };
};

const snapshotOf = (plan) => ({
    plan_id: plan.id,
    plan_name: plan.name,
    max_events: plan.max_events,
    features: plan.features,
    duration_days: plan.duration_days,
});

/* ======================= SUPER ADMIN ======================= */

// GET /api/admin/subscriptions/plans
export const listPlans = async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin.from("subscription_plans").select("*").is("deleted_at", null).order("sort_order").order("id");
        if (isMissingTable(error)) return res.status(409).json(NOT_READY);
        if (error) throw error;
        res.json({ success: true, plans: (data || []).map(planOut), features: FEATURE_KEYS.map((key) => ({ key, label: FEATURE_LABELS[key] })) });
    } catch (err) {
        console.error("LIST PLANS ERROR:", err);
        res.status(500).json({ message: "Failed to load plans" });
    }
};

// POST /api/admin/subscriptions/plans
export const createPlan = async (req, res) => {
    try {
        const { values, error: problem } = readPlanBody(req.body || {});
        if (problem) return res.status(400).json({ message: problem });
        const { data: existing, error: existingError } = await supabaseAdmin
            .from("subscription_plans").select("name, is_public").is("deleted_at", null);
        if (isMissingTable(existingError)) return res.status(409).json(NOT_READY);
        if (existingError) throw existingError;
        if ((existing || []).filter((plan) => !isLegacyPlan(plan)).length >= MAX_PLANS) {
            return res.status(400).json({ message: `There can be only ${MAX_PLANS} plans. Edit one of them instead.` });
        }
        const { data, error } = await supabaseAdmin
            .from("subscription_plans")
            .insert({ ...values, created_by: req.user.id })
            .select()
            .single();
        if (isMissingTable(error)) return res.status(409).json(NOT_READY);
        if (error) throw error;
        res.json({ success: true, plan: planOut(data) });
    } catch (err) {
        console.error("CREATE PLAN ERROR:", err);
        res.status(500).json({ message: "Failed to create plan" });
    }
};

// PUT /api/admin/subscriptions/plans/:id
// Changes apply to periods bought or assigned from now on; periods that
// already exist keep the limits they were sold with.
export const updatePlan = async (req, res) => {
    try {
        const { data: existing } = await supabaseAdmin
            .from("subscription_plans").select("name, price, is_public").eq("id", req.params.id).maybeSingle();
        const legacy = isLegacyPlan(existing);
        const { values, error: problem } = readPlanBody(req.body || {}, { partial: true, keepFree: legacy || Number(existing?.price) === 0 });
        if (problem) return res.status(400).json({ message: problem });
        if (legacy) {
            if (values.price > 0) return res.status(400).json({ message: "The Legacy plan is always free. Its price cannot be changed." });
            // Its name and "not on sale" are what mark it as the free Legacy plan.
            if (values.name !== undefined && values.name !== existing.name) return res.status(400).json({ message: "The Legacy plan cannot be renamed." });
            if (values.is_public) return res.status(400).json({ message: "The Legacy plan cannot be put on sale." });
            values.price = 0;
        }
        const { data, error } = await supabaseAdmin
            .from("subscription_plans")
            .update({ ...values, updated_at: new Date().toISOString() })
            .eq("id", req.params.id)
            .is("deleted_at", null)
            .select()
            .maybeSingle();
        if (isMissingTable(error)) return res.status(409).json(NOT_READY);
        if (error) throw error;
        if (!data) return res.status(404).json({ message: "Plan not found" });
        res.json({ success: true, plan: planOut(data) });
    } catch (err) {
        console.error("UPDATE PLAN ERROR:", err);
        res.status(500).json({ message: "Failed to update plan" });
    }
};

// DELETE /api/admin/subscriptions/plans/:id
// Hides the plan from every list and stops it being bought or given. The row
// stays, and nothing in admin_subscriptions is touched, so admins already on
// the plan keep it (name, price, dates, status, limits) until it expires.
export const deletePlan = async (req, res) => {
    try {
        const { data: plan, error: findError } = await supabaseAdmin
            .from("subscription_plans").select("id, name, is_public").eq("id", req.params.id).is("deleted_at", null).maybeSingle();
        if (isMissingTable(findError)) return res.status(409).json(NOT_READY);
        if (findError) throw findError;
        if (!plan) return res.status(404).json({ message: "Plan not found" });
        if (isLegacyPlan(plan)) {
            return res.status(400).json({ message: "The Legacy plan cannot be deleted. It belongs to the admins who joined before subscriptions started. Switch it off instead." });
        }
        const now = new Date().toISOString();
        const { error } = await supabaseAdmin
            .from("subscription_plans")
            .update({ deleted_at: now, is_active: false, is_public: false, updated_at: now })
            .eq("id", plan.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        console.error("DELETE PLAN ERROR:", err);
        res.status(500).json({ message: "Failed to delete plan" });
    }
};

const statusOf = (current, upcoming) => {
    if (!current) return upcoming.length ? "upcoming" : "none";
    if (current.ends_at && (new Date(current.ends_at).getTime() - Date.now()) <= REMINDER_DAYS * 24 * 60 * 60 * 1000 && upcoming.length === 0) return "expiring";
    return "active";
};

// GET /api/admin/subscriptions/admins — every admin with their plan right now.
export const listAdminSubscriptions = async (req, res) => {
    try {
        const [{ data: admins, error: adminsError }, { data: periods, error: periodsError }] = await Promise.all([
            supabaseAdmin.from("users").select("id, name, email, mobile, verification, created_at").eq("role", "admin").order("name"),
            supabaseAdmin.from("admin_subscriptions").select("*").in("status", ["active"]).order("starts_at", { ascending: true }),
        ]);
        if (adminsError) throw adminsError;
        if (isMissingTable(periodsError)) return res.status(409).json(NOT_READY);
        if (periodsError) throw periodsError;

        const now = Date.now();
        const byAdmin = new Map();
        (periods || []).forEach((row) => {
            if (!byAdmin.has(row.admin_id)) byAdmin.set(row.admin_id, []);
            byAdmin.get(row.admin_id).push(row);
        });

        const currentOf = (rows) => rows.filter((row) => row.starts_at && new Date(row.starts_at).getTime() <= now
            && (!row.ends_at || new Date(row.ends_at).getTime() > now)).pop() || null;
        const upcomingOf = (rows) => rows.filter((row) => row.starts_at && new Date(row.starts_at).getTime() > now);
        const lastEndedOf = (rows) => rows.filter((row) => row.ends_at && new Date(row.ends_at).getTime() <= now).pop() || null;

        const currentIds = [];
        const prepared = (admins || []).map((admin) => {
            const rows = byAdmin.get(admin.id) || [];
            const current = currentOf(rows);
            if (current) currentIds.push(current.id);
            return { admin, rows, current, upcoming: upcomingOf(rows), lastEnded: lastEndedOf(rows) };
        });

        const usage = new Map();
        if (currentIds.length) {
            const { data: logs, error: logError } = await supabaseAdmin
                .from("subscription_event_log").select("subscription_id").in("subscription_id", currentIds);
            if (logError && !isMissingTable(logError)) throw logError;
            (logs || []).forEach((log) => usage.set(log.subscription_id, (usage.get(log.subscription_id) || 0) + 1));
        }

        const data = prepared.map(({ admin, current, upcoming, lastEnded }) => ({
            admin_id: admin.id,
            name: admin.name,
            email: admin.email,
            mobile: admin.mobile,
            verification: admin.verification,
            status: current ? statusOf(current, upcoming) : (lastEnded ? "expired" : statusOf(null, upcoming)),
            current: describePeriod(current, current ? (usage.get(current.id) || 0) : null),
            upcoming: upcoming.map((row) => describePeriod(row)),
            last_ended: describePeriod(lastEnded),
        }));
        res.json({ success: true, data });
    } catch (err) {
        console.error("LIST ADMIN SUBSCRIPTIONS ERROR:", err);
        res.status(500).json({ message: "Failed to load admin subscriptions" });
    }
};

// GET /api/admin/subscriptions/admins/:adminId/history
export const adminSubscriptionHistory = async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin
            .from("admin_subscriptions").select("*")
            .eq("admin_id", req.params.adminId)
            .order("created_at", { ascending: false })
            .limit(100);
        if (isMissingTable(error)) return res.status(409).json(NOT_READY);
        if (error) throw error;
        res.json({ success: true, history: (data || []).map((row) => describePeriod(row)) });
    } catch (err) {
        console.error("SUBSCRIPTION HISTORY ERROR:", err);
        res.status(500).json({ message: "Failed to load history" });
    }
};

/** "YYYY-MM-DD" -> the start of the NEXT day in India, as ISO (an end date counts the whole day). */
const endOfDayIST = (day) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) return null;
    const start = new Date(`${day}T00:00:00+05:30`);
    if (Number.isNaN(start.getTime())) return null;
    return new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString();
};

// POST /api/admin/subscriptions/admins/:adminId/assign
// body: { plan_id, source: "offline" | "free", amount?, payment_ref?, note?,
//         start: "now" | "after", end_date?: "YYYY-MM-DD" }
//   start "now"   — begins at once; any period running now ends at this moment.
//   start "after" — begins when the admin's last period ends (now if none).
export const assignSubscription = async (req, res) => {
    try {
        const { adminId } = req.params;
        const body = req.body || {};
        const source = body.source === "free" ? "free" : "offline";

        const { data: admin, error: adminError } = await supabaseAdmin
            .from("users").select("id, name, role").eq("id", adminId).maybeSingle();
        if (adminError) throw adminError;
        if (!admin || admin.role !== "admin") return res.status(404).json({ message: "Admin not found" });

        const { data: plan, error: planError } = await supabaseAdmin
            .from("subscription_plans").select("*").eq("id", body.plan_id).maybeSingle();
        if (isMissingTable(planError)) return res.status(409).json(NOT_READY);
        if (planError) throw planError;
        if (!plan || plan.deleted_at) return res.status(400).json({ message: "Choose a plan" });
        if (isLegacyPlan(plan)) return res.status(400).json({ message: "The Legacy plan is only for admins who joined before subscriptions started. Choose another plan." });
        if (!plan.is_active) return res.status(400).json({ message: "This plan is switched off. Switch it on first." });

        const amount = source === "free" ? 0 : Number(body.amount ?? planPrice(plan));
        if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ message: "Amount must be 0 or more" });

        let startsAt;
        let replace = [];
        if (body.start === "after") {
            ({ startsAt, replace } = await nextPeriodStart(adminId));
        } else {
            startsAt = new Date().toISOString();
            await invalidateSubscriptionCache(adminId);
            const state = await getSubscriptionState(adminId);
            replace = state.current ? [state.current] : [];
        }

        let endsAt = periodEnd(startsAt, plan.duration_days);
        if (body.end_date) {
            endsAt = endOfDayIST(body.end_date);
            if (!endsAt) return res.status(400).json({ message: "End date is not valid" });
            if (new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
                return res.status(400).json({ message: "End date must be after the start" });
            }
        }

        if (replace.length) await endPeriodsAt(replace, startsAt, req.user.id);

        const { data: row, error } = await supabaseAdmin.from("admin_subscriptions").insert({
            admin_id: adminId,
            ...snapshotOf(plan),
            amount: Math.round(amount * 100) / 100,
            status: "active",
            source,
            starts_at: startsAt,
            ends_at: endsAt,
            payment_ref: source === "offline" ? (String(body.payment_ref || "").trim().slice(0, 200) || null) : null,
            note: String(body.note || "").trim().slice(0, 500) || null,
            created_by: req.user.id,
        }).select().single();
        if (error) throw error;

        await changedAfterSaving(adminId);

        const startsNow = new Date(startsAt).getTime() <= Date.now() + 1000;
        await createNotification(
            adminId,
            "Subscription updated",
            `You are on the ${plan.name} plan${startsNow ? "" : ` from ${formatDateIST(startsAt)}`}${endsAt ? ` until ${formatDateIST(new Date(new Date(endsAt).getTime() - 1))}` : ""}.`,
            "success",
            "/my-plan",
        );

        res.json({ success: true, period: describePeriod(row) });
    } catch (err) {
        console.error("ASSIGN SUBSCRIPTION ERROR:", err);
        res.status(500).json({ message: "Failed to assign the plan" });
    }
};

// POST /api/admin/subscriptions/periods/:id/cancel  body: { reason? }
// Stops a period at once (or drops one that has not started). No refund is
// made here: money is settled outside the site.
export const cancelSubscription = async (req, res) => {
    try {
        const reason = String(req.body?.reason || "").trim().slice(0, 500);
        if (!reason) return res.status(400).json({ message: "Enter a reason for cancelling" });
        const { data: row, error } = await supabaseAdmin
            .from("admin_subscriptions").select("*").eq("id", req.params.id).maybeSingle();
        if (isMissingTable(error)) return res.status(409).json(NOT_READY);
        if (error) throw error;
        if (!row) return res.status(404).json({ message: "Subscription not found" });
        if (row.status !== "active" && row.status !== "pending") {
            return res.status(400).json({ message: "This subscription is already closed" });
        }

        const now = new Date().toISOString();
        const { error: updateError } = await supabaseAdmin.from("admin_subscriptions").update({
            status: "cancelled",
            cancelled_at: now,
            cancelled_by: req.user.id,
            updated_at: now,
            note: [row.note, reason ? `Cancelled: ${reason}` : "Cancelled by super admin"].filter(Boolean).join(" · "),
        }).eq("id", row.id);
        if (updateError) throw updateError;

        await changedAfterSaving(row.admin_id);
        if (row.status === "active") {
            await createNotification(row.admin_id, "Subscription cancelled",
                `Your ${row.plan_name} plan was cancelled by the super admin.${reason ? ` Reason: ${reason}` : ""}`, "warning", "/my-plan");
            // The in-app bell is switched off on the admin site, so also email the admin.
            try {
                const { data: admin } = await supabaseAdmin.from("users").select("name, email").eq("id", row.admin_id).maybeSingle();
                const appUrl = (process.env.ADMIN_APP_URL || process.env.ADMIN_FRONTEND_URL || "").replace(/\/$/, "");
                await sendSubscriptionCancelledEmail(admin?.email, {
                    name: admin?.name, planName: row.plan_name, reason,
                    link: appUrl ? `${appUrl}/my-plan` : null,
                });
            } catch (mailError) {
                console.error("SUBSCRIPTION CANCEL EMAIL ERROR:", mailError.message || mailError);
            }
        }
        res.json({ success: true });
    } catch (err) {
        console.error("CANCEL SUBSCRIPTION ERROR:", err);
        res.status(500).json({ message: "Failed to cancel" });
    }
};

/* ======================= ADMIN ======================= */

const sendReminderIfDue = async (adminId, current, upcoming) => {
    if (!current?.ends_at || current.reminder_sent_at || upcoming.length) return;
    const left = new Date(current.ends_at).getTime() - Date.now();
    if (left > REMINDER_DAYS * 24 * 60 * 60 * 1000) return;
    // Claim the reminder first so two tabs never send it twice.
    const { data, error } = await supabaseAdmin.from("admin_subscriptions")
        .update({ reminder_sent_at: new Date().toISOString() })
        .eq("id", current.id).is("reminder_sent_at", null).select("id");
    if (error || !data?.length) return;
    await invalidateSubscriptionCache(adminId);
    await createNotification(adminId, "Your plan ends soon",
        `Your ${current.plan_name} plan ends on ${formatDateIST(new Date(new Date(current.ends_at).getTime() - 1))}. Renew it from My Plan to keep creating events.`,
        "warning", "/my-plan");
};

// GET /api/admin/subscriptions/me
export const mySubscription = async (req, res) => {
    try {
        if (req.user.role === "superadmin") return res.json({ success: true, unlimited: true });

        // This page must show the plan as it is now, never a cached one.
        await invalidateSubscriptionCache(req.user.id);
        const state = await getSubscriptionState(req.user.id);
        if (state.missing) return res.json({ success: true, enabled: false });

        const [used, plansResult, historyResult] = await Promise.all([
            state.current ? countEventsInPeriod(state.current.id) : Promise.resolve(null),
            supabaseAdmin.from("subscription_plans").select("*").eq("is_public", true).eq("is_active", true).is("deleted_at", null).gt("price", 0).order("sort_order").order("price"),
            supabaseAdmin.from("admin_subscriptions").select("*").eq("admin_id", req.user.id).neq("status", "pending").order("created_at", { ascending: false }).limit(20),
        ]);
        if (plansResult.error) throw plansResult.error;
        if (historyResult.error) throw historyResult.error;

        await sendReminderIfDue(req.user.id, state.current, state.upcoming);

        res.json({
            success: true,
            enabled: true,
            reminder_days: REMINDER_DAYS,
            buy_restriction: buyRestriction(state),
            current: describePeriod(state.current, used),
            upcoming: state.upcoming.map((row) => describePeriod(row)),
            history: (historyResult.data || []).map((row) => describePeriod(row)),
            plans: (plansResult.data || []).map(planOut),
            features: FEATURE_KEYS.map((key) => ({ key, label: FEATURE_LABELS[key] })),
        });
    } catch (err) {
        console.error("MY SUBSCRIPTION ERROR:", err);
        res.status(500).json({ message: "Failed to load your plan" });
    }
};

// POST /api/admin/subscriptions/order  body: { plan_id }
export const createSubscriptionOrder = async (req, res) => {
    try {
        if (req.user.role !== "admin") return res.status(400).json({ message: "Super admins do not need a plan" });

        const { data: plan, error: planError } = await supabaseAdmin
            .from("subscription_plans").select("*").eq("id", req.body?.plan_id).maybeSingle();
        if (isMissingTable(planError)) return res.status(409).json(NOT_READY);
        if (planError) throw planError;
        if (!plan || plan.deleted_at || !plan.is_public || !plan.is_active) return res.status(400).json({ message: "This plan cannot be bought" });

        await invalidateSubscriptionCache(req.user.id);
        const restriction = buyRestriction(await getSubscriptionState(req.user.id));
        if (restriction && restriction.only_plan_id !== plan.id) {
            return res.status(409).json({ message: restriction.message, code: "SUBSCRIPTION_ALREADY_ACTIVE" });
        }
        const price = Number(plan.price || 0);
        if (!(price >= 1)) return res.status(400).json({ message: "This plan cannot be bought online. Contact the super admin." });

        const razorpay = getRazorpay();
        const order = await razorpay.orders.create({
            amount: Math.round(price * 100),
            currency: "INR",
            receipt: `sub_${Date.now()}`,
            notes: { adminSubscription: "1", adminId: req.user.id, planId: String(plan.id) },
        });

        const { error } = await supabaseAdmin.from("admin_subscriptions").insert({
            admin_id: req.user.id,
            ...snapshotOf(plan),
            amount: price,
            status: "pending",
            source: "razorpay",
            razorpay_order_id: order.id,
            created_by: req.user.id,
        });
        if (error) throw error;

        res.json({
            success: true,
            order_id: order.id,
            amount: order.amount,
            currency: order.currency,
            key_id: process.env.RAZORPAY_KEY_ID,
            plan: planOut(plan),
        });
    } catch (err) {
        console.error("SUBSCRIPTION ORDER ERROR:", err);
        res.status(500).json({ message: "Failed to start the payment" });
    }
};

/**
 * Turns a paid order into an active period. Called by the browser callback
 * (verify) and by the Razorpay webhook; whichever runs first wins, the other
 * sees it done. An order not in this database (QA and PROD share one Razorpay
 * account) returns { ignored: true }.
 */
export const activateSubscriptionOrder = async ({ orderId, paymentId, amountPaise = null }) => {
    const load = async () => {
        const { data, error } = await supabaseAdmin
            .from("admin_subscriptions").select("*").eq("razorpay_order_id", orderId).maybeSingle();
        if (isMissingTable(error)) return null;
        if (error) throw error;
        return data;
    };

    const row = await load();
    if (!row) return { ignored: true };
    if (row.status === "active") return { period: row, already: true };
    if (row.status !== "pending") return { period: row, closed: true };
    if (amountPaise !== null && Math.round(Number(row.amount) * 100) !== Number(amountPaise)) {
        console.error("SUBSCRIPTION AMOUNT MISMATCH:", orderId, row.amount, amountPaise);
        return { mismatch: true };
    }

    const { startsAt, replace } = await nextPeriodStart(row.admin_id);
    const endsAt = periodEnd(startsAt, row.duration_days);

    const { data: updated, error } = await supabaseAdmin.from("admin_subscriptions").update({
        status: "active",
        razorpay_payment_id: paymentId,
        starts_at: startsAt,
        ends_at: endsAt,
        updated_at: new Date().toISOString(),
    }).eq("id", row.id).eq("status", "pending").select();
    if (error) throw error;
    if (!updated?.length) return { period: await load(), already: true };

    if (replace.length) await endPeriodsAt(replace, startsAt);
    await changedAfterSaving(row.admin_id);

    const period = updated[0];
    const startsLater = new Date(startsAt).getTime() > Date.now() + 1000;
    await createNotification(row.admin_id, "Payment received",
        `Your ${row.plan_name} plan is ${startsLater ? `booked from ${formatDateIST(startsAt)}` : "active"}${endsAt ? ` until ${formatDateIST(new Date(new Date(endsAt).getTime() - 1))}` : ""}.`,
        "success", "/my-plan");
    const { data: admin } = await supabaseAdmin.from("users").select("name, email").eq("id", row.admin_id).maybeSingle();
    await notifySuperadmins("Subscription bought",
        `${admin?.name || admin?.email || "An admin"} paid ₹${Number(row.amount)} for the ${row.plan_name} plan.`);
    return { period };
};

// POST /api/admin/subscriptions/verify
// body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
export const verifySubscriptionPayment = async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ message: "Missing payment details" });
        }
        const keySecret = process.env.RAZORPAY_KEY_SECRET;
        if (!keySecret) return res.status(500).json({ message: "Payment verification not configured" });

        const expected = Buffer.from(crypto.createHmac("sha256", keySecret)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`).digest("hex"), "hex");
        const received = Buffer.from(String(razorpay_signature), "hex");
        if (received.length !== expected.length || !crypto.timingSafeEqual(expected, received)) {
            return res.status(400).json({ message: "Payment signature verification failed" });
        }

        const { data: row, error } = await supabaseAdmin
            .from("admin_subscriptions").select("admin_id").eq("razorpay_order_id", razorpay_order_id).maybeSingle();
        if (error) throw error;
        if (!row) return res.status(404).json({ message: "Payment order not found" });
        if (row.admin_id !== req.user.id) return res.status(403).json({ message: "This payment belongs to another account" });

        // The signature proves Razorpay took this payment for this order; the
        // order's amount was fixed by the server when it was created.
        const result = await activateSubscriptionOrder({ orderId: razorpay_order_id, paymentId: razorpay_payment_id });
        if (result.closed) return res.status(409).json({ message: "This order was cancelled. Contact the super admin about the payment." });
        res.json({ success: true, period: describePeriod(result.period) });
    } catch (err) {
        console.error("SUBSCRIPTION VERIFY ERROR:", err);
        res.status(500).json({ message: "Payment received but the plan could not be switched on yet. It will update shortly; contact the super admin if it does not." });
    }
};
