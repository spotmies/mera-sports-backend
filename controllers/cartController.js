/**
 * The cart: entries a logged-in player has put aside, for themself, across
 * tournaments. Nothing is held: places and every registration rule are checked
 * when an item is added, each time the cart is opened, and again at payment.
 *
 * Online: one Razorpay payment for any number of tournaments that accept it.
 * QR and free items go through the existing per-tournament endpoints, since
 * each tournament has its own QR / UPI.
 */
import crypto from "crypto";
import Razorpay from "razorpay";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { resolveEventByIdentifier } from "../utils/eventResolver.js";
import { getPublicEventId } from "../utils/eventResolver.js";
import { acceptsCash, acceptsManual, acceptsRazorpay } from "../utils/paymentGateway.js";
import { allocateAmount, badRequestBody, categoryLabel, findEventCategory, normalizeEventCategories } from "../utils/registrationRules.js";
import { categoryClosedReason } from "../utils/registrationWindow.js";
import { afterEntriesRecorded } from "../utils/entriesRecorded.js";
import { assertRulesAccepted, recordRulesAcceptance, rulesToAccept } from "../utils/rulesAcceptance.js";
import {
    buildRegistrationRows, dispatchRegistrationSideEffects, invalidateDashboardsFor, validateRequestForUser,
} from "./paymentController.js";
import { assertPlayerDetails } from "../utils/eventPlayerDetails.js";

const MAX_ITEMS = 30;
// A recording that has not finished by now is taken to have crashed.
const STALE_CLAIM_MS = 2 * 60 * 1000;
const tableMissing = (error) => ["42P01", "PGRST205"].includes(error?.code);

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const fail = (res, err, what) => {
    // A Razorpay refusal carries a status code (401 for bad keys) and no
    // message. Passed on as it is, the player saw nothing and the app could
    // read a 401 as an expired login.
    if (err?.statusCode && err?.error && !err.message) {
        console.error(`${what} RAZORPAY ERROR:`, err.statusCode, err.error?.description || err.error);
        return refuse(res, 502, "PAYMENT_GATEWAY", "Online payment could not be started. Please try again, or use another payment method if the event has one.");
    }
    if (err?.statusCode && err.statusCode < 500) {
        return res.status(err.statusCode).json({ success: false, ...badRequestBody(err) });
    }
    if (tableMissing(err)) return refuse(res, 409, "CART_UNAVAILABLE", "The cart is not available yet. Try again after the latest update has finished.");
    console.error(`${what} ERROR:`, err);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

const isStaff = (req) => ["admin", "superadmin"].includes(String(req.user?.role || "").toLowerCase());

const itemsOf = async (userId) => {
    const { data, error } = await supabaseAdmin
        .from("cart_items").select("id, event_id, category_id, team_id, created_at")
        .eq("user_id", userId).order("created_at", { ascending: true });
    if (error) throw error;
    return data || [];
};

const loadEvent = async (eventId) => {
    const { data, error } = await supabaseAdmin.from("events").select("*").eq("id", eventId).maybeSingle();
    if (error) throw error;
    return data;
};

const entryOf = (item) => ({ categoryId: String(item.category_id), teamId: item.team_id || null });

/**
 * Whether each item of one tournament can be registered now, with its fee and
 * the reason when it cannot. Items are checked one by one and then together,
 * in the order they were added, so a rule between two of them (one category
 * per player) is reported on the later one.
 */
const checkEventItems = async (event, userId, items) => {
    const normalized = normalizeEventCategories(event);
    const accepted = [];
    const results = [];
    for (const item of items) {
        const cat = findEventCategory(normalized, String(item.category_id));
        const base = { item, label: cat ? categoryLabel(cat) : "Category no longer offered", fee: 0, ok: false, reason: null, code: null };
        const no = (reason, code) => results.push({ ...base, reason, code });
        if (!cat) {
            no("This category is no longer part of the tournament.", "CATEGORY_NOT_FOUND");
            continue;
        }
        // The last date to register (the single-event checkout enforces it in
        // the browser; an item can sit in a cart long past it).
        const raw = (event.categories || []).find((c) => c && typeof c === "object" && String(c.id) === String(cat.id));
        if (categoryClosedReason(raw || cat)) {
            no(`Registration for "${base.label}" has closed.`, "CATEGORY_CLOSED");
            continue;
        }
        try {
            const alone = await validateRequestForUser(event, userId, { entries: [entryOf(item)] });
            base.fee = alone.fee;
            if (accepted.length > 0) {
                await validateRequestForUser(event, userId, { entries: [...accepted, item].map(entryOf) });
            }
            accepted.push(item);
            results.push({ ...base, ok: true });
        } catch (err) {
            if (!err.statusCode || err.statusCode >= 500) throw err;
            no(err.message, err.code || null);
        }
    }
    return results;
};

const groupByEvent = (items) => {
    const map = new Map();
    for (const item of items) {
        const key = String(item.event_id);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
    }
    return map;
};

const readCart = async (userId) => {
    const items = await itemsOf(userId);
    const teamIds = [...new Set(items.map((i) => i.team_id).filter(Boolean))];
    const teamNames = new Map();
    if (teamIds.length > 0) {
        const { data, error } = await supabaseAdmin.from("player_teams").select("id, team_name").in("id", teamIds);
        if (error) throw error;
        (data || []).forEach((t) => teamNames.set(String(t.id), t.team_name));
    }

    const events = [];
    const gone = [];
    for (const [eventId, list] of groupByEvent(items)) {
        const event = await loadEvent(eventId);
        // A deleted tournament: its entries could never be shown or removed,
        // yet the header badge would keep counting them.
        if (!event) {
            gone.push(...list.map((i) => i.id));
            continue;
        }
        const checked = await checkEventItems(event, userId, list);
        // T-shirt size / address the tournament asks for, told before paying.
        let details = null;
        if (checked.some((r) => r.ok)) {
            try {
                await assertPlayerDetails(event, userId);
            } catch (err) {
                if (!err.statusCode || err.statusCode >= 500) throw err;
                details = err.message;
            }
        }
        events.push({
            eventId: event.id,
            publicId: getPublicEventId(event),
            name: event.name,
            startDate: event.start_date || null,
            online: acceptsRazorpay(event.payment_gateway),
            qr: acceptsManual(event.payment_gateway),
            cash: acceptsCash(event.payment_gateway),
            rules: rulesToAccept(event),
            details,
            upiId: acceptsManual(event.payment_gateway) ? event.upi_id || null : null,
            qrImage: acceptsManual(event.payment_gateway) ? event.payment_qr_image || null : null,
            items: checked.map((r) => ({
                id: r.item.id,
                categoryId: r.item.category_id,
                label: r.label,
                fee: r.fee,
                teamId: r.item.team_id,
                teamName: r.item.team_id ? teamNames.get(String(r.item.team_id)) || null : null,
                ok: r.ok,
                reason: r.reason,
                code: r.code,
            })),
        });
    }
    if (gone.length > 0) {
        const { error } = await supabaseAdmin.from("cart_items").delete().eq("user_id", userId).in("id", gone);
        if (error) throw error;
    }
    return { events, count: items.length - gone.length, removed: gone.length };
};

/** GET /api/cart */
export const getCart = async (req, res) => {
    try {
        res.json({ success: true, ...(await readCart(req.user.id)) });
    } catch (err) {
        if (tableMissing(err)) return res.json({ success: true, events: [], count: 0, unavailable: true });
        fail(res, err, "GET CART");
    }
};

/** GET /api/cart/count — for the badge; no rule is checked. */
export const getCartCount = async (req, res) => {
    try {
        res.json({ success: true, count: (await itemsOf(req.user.id)).length });
    } catch (err) {
        if (tableMissing(err)) return res.json({ success: true, count: 0 });
        fail(res, err, "CART COUNT");
    }
};

/** POST /api/cart  { eventId, entries: [{ categoryId, teamId? }] } */
export const addToCart = async (req, res) => {
    try {
        if (isStaff(req)) return refuse(res, 403, "STAFF", "Admins cannot register.");
        const userId = req.user.id;
        const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
        if (!req.body?.eventId || entries.length === 0) return refuse(res, 400, "MISSING", "Choose at least one category.");
        const event = await resolveEventByIdentifier(req.body.eventId, "*");
        if (!event) return refuse(res, 404, "NOT_FOUND", "Event not found");

        const current = await itemsOf(userId);
        const mine = current.filter((i) => String(i.event_id) === String(event.id));
        const wanted = entries
            .map((e) => ({ event_id: event.id, category_id: String(e?.categoryId ?? "").trim(), team_id: e?.teamId ? String(e.teamId) : null }))
            .filter((e) => e.category_id);
        const fresh = wanted.filter((w) => !mine.some((m) => String(m.category_id) === w.category_id));
        // A category already in the cart, now with another partner or team,
        // takes the new one (it keeps its place in the order).
        const changed = [];
        const proposed = mine.map((m) => {
            const w = wanted.find((x) => x.category_id === String(m.category_id));
            if (!w || String(w.team_id || "") === String(m.team_id || "")) return m;
            const item = { ...m, team_id: w.team_id };
            changed.push(item);
            return item;
        });
        if (fresh.length === 0 && changed.length === 0) return res.json({ success: true, added: 0, updated: 0, count: current.length });
        if (current.length + fresh.length > MAX_ITEMS) return refuse(res, 400, "CART_FULL", `A cart holds at most ${MAX_ITEMS} entries.`);

        const checked = await checkEventItems(event, userId, [...proposed, ...fresh]);
        const bad = checked.find((r) => (fresh.includes(r.item) || changed.includes(r.item)) && !r.ok);
        if (bad) return refuse(res, 400, bad.code || "NOT_ALLOWED", bad.reason);

        if (fresh.length > 0) {
            const { error } = await supabaseAdmin.from("cart_items").insert(fresh.map((f) => ({ ...f, user_id: userId })));
            if (error && error.code !== "23505") throw error;
        }
        for (const item of changed) {
            const { error } = await supabaseAdmin.from("cart_items").update({ team_id: item.team_id }).eq("id", item.id).eq("user_id", userId);
            if (error) throw error;
        }
        res.json({ success: true, added: fresh.length, updated: changed.length, count: current.length + fresh.length });
    } catch (err) {
        fail(res, err, "ADD TO CART");
    }
};

/** DELETE /api/cart/:id */
export const removeFromCart = async (req, res) => {
    try {
        const { error } = await supabaseAdmin.from("cart_items").delete().eq("id", req.params.id).eq("user_id", req.user.id);
        if (error && error.code !== "22P02") throw error;
        res.json({ success: true });
    } catch (err) {
        fail(res, err, "REMOVE FROM CART");
    }
};

// ── Online checkout ─────────────────────────────────────────────────────────

const razorpayClient = () => {
    const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = process.env;
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new Error("Razorpay credentials are not configured");
    return new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
};

/**
 * POST /api/cart/checkout  { itemIds, amount, acceptedRules?: { [eventId]: text } }
 * Prices and re-checks the chosen items, then opens one Razorpay order.
 */
export const createCartOrder = async (req, res) => {
    try {
        if (isStaff(req)) return refuse(res, 403, "STAFF", "Admins cannot register.");
        const userId = req.user.id;
        const chosen = new Set((Array.isArray(req.body?.itemIds) ? req.body.itemIds : []).map(String));
        const items = (await itemsOf(userId)).filter((i) => chosen.has(String(i.id)));
        if (items.length === 0 || items.length !== chosen.size) {
            return refuse(res, 409, "CART_CHANGED", "Your cart has changed. Refresh and try again.");
        }

        const priced = [];
        const accepted = [];
        for (const [eventId, list] of groupByEvent(items)) {
            const event = await loadEvent(eventId);
            if (!event) return refuse(res, 409, "CART_CHANGED", "A tournament in your cart is no longer available.");
            if (!acceptsRazorpay(event.payment_gateway)) {
                return refuse(res, 400, "NOT_ONLINE", `"${event.name}" does not take online payment.`);
            }
            const checked = await checkEventItems(event, userId, list);
            const bad = checked.find((r) => !r.ok);
            if (bad) return refuse(res, 409, bad.code || "NOT_ALLOWED", `${event.name}: ${bad.reason}`);
            const { fee, groups } = await validateRequestForUser(event, userId, { entries: list.map(entryOf) });
            const rules = req.body?.acceptedRules?.[String(event.id)];
            assertRulesAccepted(event, rules);
            await assertPlayerDetails(event, userId);
            accepted.push({ event, rules });
            priced.push({ eventId: event.id, eventName: event.name, fee, groups });
        }

        const total = priced.reduce((sum, p) => sum + p.fee, 0);
        if (!(total > 0)) return refuse(res, 400, "ZERO_AMOUNT_ORDER", "These entries are free: register them without payment.");
        const amount = req.body?.amount;
        if (amount !== undefined && Math.round(Number(amount) * 100) !== Math.round(total * 100)) {
            return refuse(res, 409, "AMOUNT_CHANGED", "The amount has changed. Refresh your cart and try again.");
        }

        for (const { event, rules } of accepted) await recordRulesAcceptance(event, userId, rules);

        const { data: checkout, error } = await supabaseAdmin
            .from("cart_checkouts")
            .insert({ user_id: userId, amount: total, status: "pending", items: priced })
            .select("id").single();
        if (error) throw error;

        const order = await razorpayClient().orders.create({
            amount: Math.round(total * 100),
            currency: "INR",
            receipt: `cart_${Date.now()}`,
            // The webhook finds the priced items by this id; a note value is
            // capped, so they are not packed into the order itself.
            notes: { userId, cartCheckoutId: String(checkout.id) },
        });
        const { error: linkError } = await supabaseAdmin.from("cart_checkouts").update({ order_id: order.id }).eq("id", checkout.id);
        if (linkError) throw linkError;

        res.json({ success: true, order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID });
    } catch (err) {
        fail(res, err, "CART ORDER");
    }
};

const checkoutByOrder = async (orderId) => {
    const { data, error } = await supabaseAdmin.from("cart_checkouts").select("*").eq("order_id", orderId).maybeSingle();
    if (error) throw error;
    return data;
};

/** Take the checkout for recording; false when another path has it or finished it. */
const claim = async (checkout) => {
    const staleClaim = checkout.status === "recording"
        && Date.now() - new Date(checkout.claimed_at || 0).getTime() > STALE_CLAIM_MS;
    if (checkout.status !== "pending" && !staleClaim) return false;
    let query = supabaseAdmin.from("cart_checkouts")
        .update({ status: "recording", claimed_at: new Date().toISOString() })
        .eq("id", checkout.id).eq("status", checkout.status);
    if (staleClaim) query = query.eq("claimed_at", checkout.claimed_at);
    const { data, error } = await query.select("id");
    if (error) throw error;
    return Boolean(data && data.length > 0);
};

/**
 * Write the registrations of a paid cart order, once: one transaction, and per
 * tournament its own registration number. The browser, the webhook and the
 * status check all come through here.
 *
 * @returns {{ status: "done" | "processing", registrations?: object[] }}
 */
export const completeCartCheckout = async ({ orderId, paymentId }) => {
    const checkout = await checkoutByOrder(orderId);
    if (!checkout) return null;
    if (checkout.status === "done") return { status: "done", registrations: checkout.registrations || [] };
    if (!(await claim(checkout))) return { status: "processing" };

    const release = () => supabaseAdmin.from("cart_checkouts").update({ status: "pending", claimed_at: null }).eq("id", checkout.id);
    const userId = checkout.user_id;
    try {
        // Left over from a run that wrote the payment and then stopped.
        const { data: existing, error: existingError } = await supabaseAdmin
            .from("transactions").select("id").eq("order_id", orderId).maybeSingle();
        if (existingError) throw existingError;
        let transaction = existing;
        if (!transaction) {
            const { data, error } = await supabaseAdmin.from("transactions").insert({
                order_id: orderId, payment_id: paymentId, payment_mode: "razorpay",
                amount: checkout.amount, currency: "INR", user_id: userId,
            }).select().maybeSingle();
            if (error || !data) throw error || new Error("Transaction insert failed");
            transaction = data;
        }

        const { data: written, error: writtenError } = await supabaseAdmin
            .from("event_registrations").select("event_id, registration_no, amount_paid").eq("transaction_id", transaction.id);
        if (writtenError) throw writtenError;

        const stamp = Date.now();
        const plans = (checkout.items || []).map((p, i) => ({
            ...p,
            // Its own number per tournament.
            registrationNo: (written || []).find((w) => String(w.event_id) === String(p.eventId))?.registration_no || `REG-${stamp + i}`,
            groups: allocateAmount(p.groups, p.fee),
        }));
        if (!written || written.length === 0) {
            // All tournaments in one insert: either every entry is recorded or none.
            const rows = plans.flatMap((p) => buildRegistrationRows({
                registrationNo: p.registrationNo, transactionId: transaction.id, userId,
                eventId: p.eventId, groups: p.groups, rowFields: { status: "verified" },
            }));
            const { error } = await supabaseAdmin.from("event_registrations").insert(rows);
            if (error) {
                await supabaseAdmin.from("transactions").delete().eq("id", transaction.id);
                throw error;
            }
        }

        const registrations = plans.map((p) => ({ eventId: p.eventId, eventName: p.eventName, registrationNo: p.registrationNo, amount: p.fee }));
        const { error: doneError } = await supabaseAdmin.from("cart_checkouts")
            .update({ status: "done", registrations, payment_id: paymentId }).eq("id", checkout.id);
        if (doneError) throw doneError;

        for (const p of plans) {
            await invalidateDashboardsFor(userId, p.groups);
            dispatchRegistrationSideEffects({
                userId, eventId: p.eventId, registrationNo: p.registrationNo, amount: p.fee, groups: p.groups, paymentId,
            });
            afterEntriesRecorded({ userId, eventId: p.eventId, groups: p.groups, registrationNo: p.registrationNo });
        }
        return { status: "done", registrations };
    } catch (err) {
        await release();
        throw err;
    }
};

/** POST /api/cart/verify — the browser's callback after paying. */
export const verifyCartPayment = async (req, res) => {
    try {
        const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body || {};
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!secret) return refuse(res, 500, "NOT_CONFIGURED", "Payment verification not configured");
        const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex"), "hex");
        const received = Buffer.from(String(signature || ""), "hex");
        if (!orderId || !paymentId || received.length !== expected.length || !crypto.timingSafeEqual(expected, received)) {
            return refuse(res, 400, "BAD_SIGNATURE", "Payment signature verification failed");
        }
        const checkout = await checkoutByOrder(orderId);
        if (!checkout || String(checkout.user_id) !== String(req.user.id)) return refuse(res, 404, "NOT_FOUND", "Order not found");
        const result = await completeCartCheckout({ orderId, paymentId });
        res.json({ success: true, ...result });
    } catch (err) {
        fail(res, err, "CART VERIFY");
    }
};

/**
 * GET /api/cart/checkout/:orderId — when the browser's callback never ran
 * (UPI app switch, reload): ask Razorpay, and record a paid order.
 */
export const getCartOrderStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const checkout = await checkoutByOrder(orderId);
        if (!checkout || String(checkout.user_id) !== String(req.user.id)) return res.json({ success: true, status: "not_found" });
        if (checkout.status === "done") return res.json({ success: true, status: "done", registrations: checkout.registrations || [] });

        const razorpay = razorpayClient();
        const order = await razorpay.orders.fetch(orderId);
        if (order.status !== "paid") return res.json({ success: true, status: order.status === "attempted" ? "processing" : "unpaid" });
        const payments = await razorpay.orders.fetchPayments(orderId);
        const paymentId = (payments?.items || []).find((p) => p.status === "captured" || p.status === "authorized")?.id || null;
        res.json({ success: true, ...(await completeCartCheckout({ orderId, paymentId })) });
    } catch (err) {
        fail(res, err, "CART ORDER STATUS");
    }
};

/**
 * GET /api/cart/payments — every payment of the player, all tournaments
 * together, each listing what it registered.
 */
export const getMyPayments = async (req, res) => {
    try {
        const { data: transactions, error } = await supabaseAdmin
            .from("transactions").select("id, amount, payment_mode, payment_id, manual_transaction_id, created_at")
            .eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(50);
        if (error) throw error;
        const ids = (transactions || []).map((t) => t.id);
        let rows = [];
        if (ids.length > 0) {
            const result = await supabaseAdmin
                .from("event_registrations")
                .select("transaction_id, event_id, registration_no, status, amount_paid, categories")
                .in("transaction_id", ids);
            if (result.error) throw result.error;
            rows = result.data || [];
        }
        const eventIds = [...new Set(rows.map((r) => r.event_id))];
        const names = new Map();
        if (eventIds.length > 0) {
            const result = await supabaseAdmin.from("events").select("id, name").in("id", eventIds);
            if (result.error) throw result.error;
            (result.data || []).forEach((e) => names.set(String(e.id), e.name));
        }
        const payments = (transactions || []).map((t) => {
            const byRegistration = new Map();
            for (const row of rows.filter((r) => r.transaction_id === t.id)) {
                const key = `${row.event_id}|${row.registration_no}`;
                if (!byRegistration.has(key)) {
                    byRegistration.set(key, { eventName: names.get(String(row.event_id)) || "Event", registrationNo: row.registration_no, entries: [] });
                }
                const categories = Array.isArray(row.categories) ? row.categories : [row.categories];
                byRegistration.get(key).entries.push({
                    category: categories.map((c) => (c && typeof c === "object" ? [c.sportName, c.name].filter(Boolean).join(" · ") : String(c))).join(", "),
                    amount: Number(row.amount_paid) || 0,
                    status: row.status,
                });
            }
            return {
                id: t.id,
                date: t.created_at,
                amount: Number(t.amount) || 0,
                mode: t.payment_mode,
                // A free entry's internal marker is not a payment reference.
                reference: t.payment_mode === "razorpay"
                    ? t.payment_id
                    : (Number(t.amount) > 0 && t.manual_transaction_id) || null,
                registrations: [...byRegistration.values()],
            };
        });
        res.json({ success: true, payments });
    } catch (err) {
        fail(res, err, "MY PAYMENTS");
    }
};
