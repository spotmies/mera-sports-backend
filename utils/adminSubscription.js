import { cacheDel, cacheGet, cacheSet } from "../config/redisClient.js";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { formatDateIST } from "./dateFormat.js";

// --------------------------------------------------------------------------
// Admin subscriptions (SP-037)
//   A plan decides how many events an admin may create in one subscription
//   period (max_events, null = unlimited) and which admin features they get
//   (features, null = all). Each admin_subscriptions row is one period; the
//   plan's limits are copied into it when it is created.
//
//   Rules (user, 19/12/2026):
//   - No active period = no new events and no plan features. Events already
//     created keep running: only creating a new one is checked.
//   - Events are counted per period from subscription_event_log, which is
//     only added to, so deleting an event does not give the slot back.
//   - Superadmins are never limited.
//   - Until the migration has run (tables missing) nothing is limited.
// --------------------------------------------------------------------------

export const FEATURE_KEYS = ["apartments", "advertisements", "broadcast", "reports", "venue_media", "player_profiles"];
export const FEATURE_LABELS = {
    broadcast: "Broadcast",
    reports: "Reports",
    advertisements: "Advertisements",
    venue_media: "Venue Media",
    apartments: "Apartments",
    player_profiles: "Age & Gender",
};

export const REMINDER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_SECONDS = 60;
const cacheKey = (adminId) => `admin:sub:${adminId}`;

export const invalidateSubscriptionCache = (adminId) => cacheDel(cacheKey(adminId));

const isMissingTable = (error) => error && (error.code === "42P01" || error.code === "PGRST205");

/** null / undefined / "" -> null; else a whole number >= min, or NaN. */
export const wholeOrNull = (value, min = 0) => {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isInteger(n) && n >= min ? n : NaN;
};

/** A features value as stored: null (all) or a clean array of known keys. */
export const normalizeFeatures = (value) => {
    if (value === null || value === undefined) return null;
    if (!Array.isArray(value)) return undefined;
    return Array.from(new Set(value.filter((key) => FEATURE_KEYS.includes(key))));
};

/**
 * Every active period of one admin, oldest start first (cached ~60s).
 * Returns { missing: true } before the migration.
 */
const loadActivePeriods = async (adminId) => {
    const cached = await cacheGet(cacheKey(adminId));
    if (cached) return cached;
    const { data, error } = await supabaseAdmin
        .from("admin_subscriptions")
        .select("*")
        .eq("admin_id", adminId)
        .eq("status", "active")
        .order("starts_at", { ascending: true });
    if (isMissingTable(error)) return { missing: true, rows: [] };
    if (error) throw error;
    const result = { missing: false, rows: data || [] };
    await cacheSet(cacheKey(adminId), result, CACHE_TTL_SECONDS);
    return result;
};

const isCurrent = (row, now) =>
    row.starts_at && new Date(row.starts_at).getTime() <= now &&
    (!row.ends_at || new Date(row.ends_at).getTime() > now);

/**
 * { missing, current, upcoming[] } for one admin right now. When periods
 * overlap, the one that started last is the current one.
 */
export const getSubscriptionState = async (adminId) => {
    const { missing, rows } = await loadActivePeriods(adminId);
    if (missing) return { missing: true, current: null, upcoming: [] };
    const now = Date.now();
    const current = rows.filter((row) => isCurrent(row, now)).pop() || null;
    const upcoming = rows.filter((row) => row.starts_at && new Date(row.starts_at).getTime() > now);
    return { missing: false, current, upcoming };
};

export const planAllowsFeature = (period, key) =>
    !!period && (period.features === null || period.features === undefined ||
        (Array.isArray(period.features) && period.features.includes(key)));

/** Feature check used by every admin permission guard. */
export const subscriptionAllowsFeature = async (user, key) => {
    if (user?.role === "superadmin") return true;
    const state = await getSubscriptionState(user.id);
    if (state.missing) return true;
    return planAllowsFeature(state.current, key);
};

export const countEventsInPeriod = async (periodId) => {
    const { count, error } = await supabaseAdmin
        .from("subscription_event_log")
        .select("id", { count: "exact", head: true })
        .eq("subscription_id", periodId);
    if (isMissingTable(error)) return 0;
    if (error) throw error;
    return count || 0;
};

/**
 * Can this user create an event now? Returns null if yes, else
 * { status, code, message } to send back. Superadmins always may.
 */
export const checkCanCreateEvent = async (user) => {
    if (user?.role !== "admin") return null;
    const state = await getSubscriptionState(user.id);
    if (state.missing) return null;
    const period = state.current;
    if (!period) {
        return {
            status: 403,
            code: "SUBSCRIPTION_REQUIRED",
            message: "You need an active subscription to create events. Open My Plan to buy or renew one.",
        };
    }
    if (period.max_events !== null && period.max_events !== undefined) {
        const used = await countEventsInPeriod(period.id);
        if (used >= period.max_events) {
            return {
                status: 403,
                code: "SUBSCRIPTION_EVENT_LIMIT",
                message: `Your ${period.plan_name} plan allows ${period.max_events} event${period.max_events === 1 ? "" : "s"} in this period and you have used them all. Open My Plan to upgrade or renew.`,
            };
        }
    }
    return null;
};

/** Called after an admin's event is created: uses one slot of the period. */
export const recordEventCreated = async (user, event) => {
    if (user?.role !== "admin") return;
    try {
        const state = await getSubscriptionState(user.id);
        if (state.missing || !state.current) return;
        const { error } = await supabaseAdmin.from("subscription_event_log").insert({
            subscription_id: state.current.id,
            admin_id: user.id,
            event_id: event?.id ?? null,
            event_name: event?.name ?? null,
        });
        if (error && !isMissingTable(error)) throw error;
    } catch (err) {
        // The event exists already; a lost log row must not fail the request.
        console.error("SUBSCRIPTION EVENT LOG ERROR:", err.message || err);
    }
};

/**
 * What stops an admin buying a plan right now, or null when anything may be
 * bought. While a plan with an end date is running the admin may only renew
 * that same plan (the renewal is booked after it); once one is already booked
 * next, nothing more can be bought. A never-ending plan (Legacy) can be
 * replaced by any plan.
 * Returns { only_plan_id, message }; only_plan_id null = nothing at all.
 */
export const buyRestriction = (state) => {
    if (!state || state.missing) return null;
    if (state.upcoming.length) {
        return { only_plan_id: null, message: "Your next plan is already booked. You can buy again once it starts." };
    }
    const current = state.current;
    if (current?.ends_at) {
        return {
            only_plan_id: current.plan_id ?? null,
            message: `You are on the ${current.plan_name} plan. You can renew it, or choose another plan after it ends. To change plan sooner, contact the super admin.`,
        };
    }
    return null;
};

/** The period as the admin panel shows it. */
export const describePeriod = (period, used = null) => {
    if (!period) return null;
    const endsAt = period.ends_at ? new Date(period.ends_at).getTime() : null;
    const daysLeft = endsAt === null ? null : Math.max(0, Math.ceil((endsAt - Date.now()) / DAY_MS));
    return {
        id: period.id,
        plan_id: period.plan_id,
        plan_name: period.plan_name,
        max_events: period.max_events,
        features: period.features,
        amount: Number(period.amount || 0),
        source: period.source,
        status: period.status,
        starts_at: period.starts_at,
        ends_at: period.ends_at,
        days_left: daysLeft,
        events_used: used,
        payment_ref: period.payment_ref || null,
        razorpay_payment_id: period.razorpay_payment_id || null,
        note: period.note || null,
        created_at: period.created_at,
    };
};

/** End of a period that starts at `start` and lasts `days` days (null = never). */
export const periodEnd = (start, days) =>
    days ? new Date(new Date(start).getTime() + days * DAY_MS).toISOString() : null;

/**
 * Where a NEW period for this admin should start, when nothing else was asked:
 * right after the last paid period that ends in the future, else now. A
 * never-ending current period (Legacy / free unlimited) is replaced: it is
 * returned in `replace` so the caller ends it when the new one starts.
 */
export const nextPeriodStart = async (adminId) => {
    await invalidateSubscriptionCache(adminId);
    const { rows } = await loadActivePeriods(adminId);
    const now = Date.now();
    const live = rows.filter((row) => !row.ends_at || new Date(row.ends_at).getTime() > now);
    const endless = live.filter((row) => !row.ends_at && isCurrent(row, now));
    const lastEnd = live
        .filter((row) => row.ends_at)
        .reduce((latest, row) => Math.max(latest, new Date(row.ends_at).getTime()), 0);
    const startsAt = new Date(Math.max(now, lastEnd)).toISOString();
    return { startsAt, replace: endless };
};

/** End every period in `rows` at `at` (used when a new plan replaces them). */
export const endPeriodsAt = async (rows, at, byUserId = null) => {
    for (const row of rows) {
        const { error } = await supabaseAdmin
            .from("admin_subscriptions")
            .update({
                ends_at: at,
                updated_at: new Date().toISOString(),
                note: [row.note, `Replaced by a new plan on ${formatDateIST(at)}`].filter(Boolean).join(" · "),
                ...(byUserId ? { cancelled_by: byUserId } : {}),
            })
            .eq("id", row.id);
        if (error) throw error;
    }
};
