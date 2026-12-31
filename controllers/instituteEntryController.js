/**
 * A coach or institute head entering the players on their list.
 *
 * Each entry belongs to the player (the captain, for a pair or team): their
 * registration number, receipt and messages. The account pays, in one
 * transaction of its own, and every row carries entered_by so only that account
 * manages it. The player cannot change such an entry.
 *
 * Online: one Razorpay payment across tournaments. QR: one payment per
 * tournament, approved or rejected by the organiser as a whole.
 */
import crypto from "crypto";
import Razorpay from "razorpay";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { sendEntrySummary } from "../utils/accountEntrySummary.js";
import { deductionOf, hasRefunds, refundOf, refundView } from "../utils/entryRefunds.js";
import { loadEntryContext } from "../utils/registrationReplace.js";
import { isReceiptEligible } from "../utils/approvalNotifications.js";
import { afterEntriesRecorded } from "../utils/entriesRecorded.js";
import { getPublicEventId, resolveEventByIdentifier } from "../utils/eventResolver.js";
import { accountNameOf, hasEntries, hasRoster } from "../utils/instituteAccounts.js";
import {
    categoryOptions, evaluateSelections, isClosed, loadRosterPlayers, normalizeSelections, playerName,
} from "../utils/instituteEntries.js";
import { acceptsCash, acceptsManual, acceptsRazorpay } from "../utils/paymentGateway.js";
import { generateReceiptPdf, generateReceiptsPdf, receiptFilename } from "../utils/receiptPdf.js";
import {
    badRequestBody, categoryLabel, categoryParticipants, DEFAULT_CATEGORY_FEE, isTeamMatchType,
    loadActiveEventEntries, normalizeEventCategories, teamSizeRule,
} from "../utils/registrationRules.js";
import { assertRulesAccepted, recordRulesAcceptance, rulesToAccept } from "../utils/rulesAcceptance.js";
import { istDayKey } from "../utils/registrationWindow.js";
import { uploadBase64 } from "../utils/uploadHelper.js";
import { approvedAccount } from "./instituteRosterController.js";
import {
    buildRegistrationRows, dispatchRegistrationSideEffects, invalidateDashboardsFor, loadReceiptDetails,
    isFullAmount, newCashReference, newQrReference, sendPdf,
} from "./paymentController.js";
import { findSameTeam } from "./teamController.js";

// A recording that has not finished by now is taken to have crashed.
const STALE_CLAIM_MS = 2 * 60 * 1000;
const NOT_READY = "This is not available yet. Please try again after the latest update has finished.";
const DOCUMENT_PATH = "/api/files/event-documents/user-docs/";
const MAX_DOCUMENT_CHARS = 8 * 1024 * 1024;

const refuse = (res, status, message, code, extra = {}) => res.status(status).json({ success: false, message, ...(code ? { code } : {}), ...extra });

/** Run a handler for an approved account: 503 until the migrations have run. */
const handle = (what, fn) => async (req, res) => {
    try {
        if (!(await hasRoster()) || !(await hasEntries())) return refuse(res, 503, NOT_READY, "ENTRIES_UNAVAILABLE");
        const account = await approvedAccount(req, res);
        if (!account) return;
        await fn(req, res, account);
    } catch (err) {
        // A Razorpay refusal carries a status code and no message.
        if (err?.statusCode && err?.error && !err.message) {
            console.error(`${what} RAZORPAY ERROR:`, err.statusCode, err.error?.description || err.error);
            return refuse(res, 502, "Online payment could not be started. Please try again, or use another payment method if the event has one.", "PAYMENT_GATEWAY");
        }
        if (err?.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ success: false, ...badRequestBody(err) });
        console.error(`${what} ERROR:`, err);
        return refuse(res, 500, "Something went wrong. Please try again.");
    }
};

const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};

const inBlocks = async (ids, fetch) => {
    const rows = [];
    for (let i = 0; i < ids.length; i += 150) rows.push(...((await fetch(ids.slice(i, i + 150))) || []));
    return rows;
};

const byId = async (table, fields, ids) => new Map(
    (await inBlocks([...new Set(ids.filter(Boolean))], (block) => read(supabaseAdmin.from(table).select(fields).in("id", block))))
        .map((row) => [String(row.id), row])
);

const categoriesOf = (row) => (Array.isArray(row.categories) ? row.categories : (row.categories ? [row.categories] : []));
const categoryText = (c) => (c && typeof c === "object"
    ? `${c.sportName ? `${c.sportName} · ` : ""}${c.name}${c.gender ? ` (${c.gender})` : ""}${c.matchType ? ` ${c.matchType}` : ""}`
    : String(c ?? ""));

// ── Choosing ────────────────────────────────────────────────────────────────

/** GET /api/institute/entries/events — tournaments with a category still open. */
export const getEntryEvents = handle("ENTRY EVENTS", async (req, res) => {
    const events = await read(supabaseAdmin.from("events").select("*").order("start_date", { ascending: true }));
    const today = istDayKey();
    const open = [];
    for (const event of events || []) {
        const lastDay = String(event.end_date || event.start_date || "").slice(0, 10);
        if (lastDay && lastDay < today) continue;
        const normalized = normalizeEventCategories(event);
        const baseFee = normalized[0]?.entryFee ?? DEFAULT_CATEGORY_FEE;
        const categories = normalized.filter((c) => !isClosed(event, c)).map((c) => ({
            id: String(c.id),
            label: categoryLabel(c),
            fee: c.entryFee ?? baseFee,
            isTeam: isTeamMatchType(c.matchType),
            ...(isTeamMatchType(c.matchType) ? teamSizeRule(c) : { min: 1, max: 1 }),
        }));
        if (categories.length === 0) continue;
        open.push({
            id: String(getPublicEventId(event) || event.id),
            name: event.name,
            sport: event.sport || "",
            startDate: event.start_date || null,
            location: event.location || event.venue || "",
            categories,
        });
    }
    res.json({ success: true, events: open });
});

const eventOr404 = async (res, identifier) => {
    const event = identifier ? await resolveEventByIdentifier(identifier, "*") : null;
    if (!event) refuse(res, 404, "Event not found", "EVENT_NOT_FOUND");
    return event;
};

/** POST /api/institute/entries/options { eventId, categoryId, chosen? } */
export const getEntryOptions = handle("ENTRY OPTIONS", async (req, res, account) => {
    const event = await eventOr404(res, req.body?.eventId);
    if (!event) return;
    const chosen = Array.isArray(req.body?.chosen) && req.body.chosen.length ? normalizeSelections(req.body.chosen) : [];
    const roster = await loadRosterPlayers(account.id);
    res.json({ success: true, ...(await categoryOptions({ roster, event, categoryId: req.body?.categoryId, chosen })) });
});

const evaluate = async (account, selections, options) =>
    (await evaluateSelections({ roster: await loadRosterPlayers(account.id), selections, ...options })).lines;

const lineView = (line, selection) => ({
    index: line.index,
    eventId: selection.eventId,
    categoryId: line.categoryId,
    ok: line.ok,
    reason: line.reason,
    code: line.code,
    label: line.label,
    fee: line.fee,
    players: line.players,
    teamName: line.teamName,
    needsDocument: line.needsDocument,
});

/** POST /api/institute/entries/quote { selections } — prices and checks, writes nothing. */
export const quoteEntries = handle("ENTRY QUOTE", async (req, res, account) => {
    const selections = normalizeSelections(req.body?.selections);
    const lines = await evaluate(account, selections);
    const events = new Map();
    for (const line of lines) {
        if (!line.event) continue;
        const { event } = line;
        if (!events.has(event.id)) {
            events.set(event.id, {
                eventId: selections[line.index].eventId,
                name: event.name,
                fee: 0,
                online: acceptsRazorpay(event.payment_gateway),
                qr: acceptsManual(event.payment_gateway),
                cash: acceptsCash(event.payment_gateway),
                rules: rulesToAccept(event),
                upiId: acceptsManual(event.payment_gateway) ? event.upi_id || null : null,
                qrImage: acceptsManual(event.payment_gateway) ? event.payment_qr_image || null : null,
                documentNote: event.is_document_required ? event.document_description || "" : null,
                documentTemplate: event.is_document_required ? event.document_url || null : null,
                lines: [],
            });
        }
        const summary = events.get(event.id);
        summary.fee += line.ok ? line.fee : 0;
        summary.lines.push(line.index);
    }
    res.json({
        success: true,
        lines: lines.map((l) => lineView(l, selections[l.index])),
        events: [...events.values()],
        total: lines.reduce((sum, l) => sum + (l.ok ? l.fee : 0), 0),
    });
});

/** POST /api/institute/entries/document { document } — a player's document, before paying. */
export const uploadEntryDocument = handle("ENTRY DOCUMENT", async (req, res) => {
    const document = String(req.body?.document || "");
    if (!/^data:(application\/pdf|image\/(jpeg|png|webp));base64,/.test(document)) {
        return refuse(res, 400, "Upload a PDF or an image.", "BAD_DOCUMENT");
    }
    if (document.length > MAX_DOCUMENT_CHARS) return refuse(res, 400, "The file is too large (5 MB at most).", "BAD_DOCUMENT");
    const url = await uploadBase64(document, "event-documents", "user-docs");
    if (!url) return refuse(res, 500, "Failed to upload document");
    res.json({ success: true, url });
});

const refuseLines = (res, lines, selections) => {
    const bad = lines.find((l) => !l.ok);
    if (!bad) return false;
    const who = bad.event ? `${bad.event.name}: ` : "";
    refuse(res, 409, `${who}${bad.reason}`, bad.code || "NOT_ALLOWED", { lines: lines.map((l) => lineView(l, selections[l.index])) });
    return true;
};

/**
 * What is to be written, per tournament. `documents` maps "eventId:playerId"
 * (as the request named them) to an uploaded file.
 */
const plansFrom = (lines, selections, documents) => {
    const plans = new Map();
    for (const line of lines) {
        const captain = line.players[0];
        const url = String(documents?.[`${selections[line.index].eventId}:${captain.id}`] || "");
        const documentUrl = url.includes(DOCUMENT_PATH) ? url : null;
        if (line.needsDocument && !documentUrl) {
            throw Object.assign(new Error(`Upload the required document for ${captain.name} (${line.event.name}).`), { statusCode: 400, code: "DOCUMENT_REQUIRED" });
        }
        if (!plans.has(line.event.id)) plans.set(line.event.id, { eventId: line.event.id, eventName: line.event.name, fee: 0, entries: [] });
        const plan = plans.get(line.event.id);
        plan.fee += line.fee;
        plan.entries.push({ captainId: captain.id, captainName: captain.name, group: line.group, team: line.team, documentUrl });
    }
    // A player's one document covers all their entries of the tournament.
    for (const plan of plans.values()) {
        for (const entry of plan.entries) {
            entry.documentUrl ||= plan.entries.find((e) => e.captainId === entry.captainId && e.documentUrl)?.documentUrl || null;
        }
    }
    return [...plans.values()];
};

// ── Recording ───────────────────────────────────────────────────────────────

/** The pair / team of an entry: the captain's saved one with these players, else a new one. */
export const saveTeam = async (spec, created) => {
    const existing = await findSameTeam(spec.captain_id, spec.sport, spec.members);
    if (existing) return existing.id;
    const { existingId: _ignored, ...team } = spec;
    const row = await read(supabaseAdmin.from("player_teams").insert(team).select("id").single());
    created.push(row.id);
    return row.id;
};

/**
 * Write every row of one payment in a single insert: all are recorded or none.
 * One registration number per player per tournament.
 */
const writeEntries = async ({ account, transactionId, plans, rowFields }) => {
    const created = [];
    try {
        const registrations = new Map();
        const stamp = Date.now();
        for (const plan of plans) {
            for (const entry of plan.entries) {
                const teamId = entry.team ? await saveTeam(entry.team, created) : null;
                const key = `${plan.eventId}:${entry.captainId}`;
                if (!registrations.has(key)) {
                    registrations.set(key, {
                        eventId: plan.eventId, eventName: plan.eventName, playerId: entry.captainId, playerName: entry.captainName,
                        registrationNo: `REG-${stamp + registrations.size}`, documentUrl: entry.documentUrl, amount: 0, groups: [],
                    });
                }
                const registration = registrations.get(key);
                registration.groups.push({ ...entry.group, teamId });
                registration.amount += Number(entry.group.fee) || 0;
            }
        }
        const list = [...registrations.values()];
        const rows = list.flatMap((r) => buildRegistrationRows({
            registrationNo: r.registrationNo, transactionId, userId: r.playerId, eventId: r.eventId, groups: r.groups,
            rowFields: { ...rowFields, document_url: r.documentUrl, entered_by: account.id, entered_by_name: accountNameOf(account) },
        }));
        const written = await read(supabaseAdmin.from("event_registrations").insert(rows).select("id"));
        return { registrations: list, rowIds: (written || []).map((w) => w.id) };
    } catch (err) {
        if (created.length) await supabaseAdmin.from("player_teams").delete().in("id", created);
        throw err;
    }
};

const summaryOf = ({ documentUrl: _d, groups, ...r }) => ({ ...r, categories: groups.flatMap((g) => g.categories.map(categoryText)) });

/** Caches, over-limit checks and messages for a recorded payment. Never fails it. */
const afterRecorded = async ({ account, registrations, rowIds, paymentId, paymentMode, status, kind }) => {
    for (const r of registrations) {
        await invalidateDashboardsFor(r.playerId, r.groups);
        afterEntriesRecorded({ userId: r.playerId, eventId: r.eventId, groups: r.groups, registrationNo: r.registrationNo });
    }
    // One player after another: a big payment must not send everything at once.
    (async () => {
        for (const r of registrations) {
            await dispatchRegistrationSideEffects({
                userId: r.playerId, eventId: r.eventId, registrationNo: r.registrationNo, amount: r.amount, groups: r.groups,
                paymentId, paymentMode, status, enteredByName: accountNameOf(account),
            });
        }
        await sendEntrySummary({ accountId: account.id, registrationIds: rowIds, kind, reference: paymentId });
    })().catch((err) => console.error("Account entry messages failed:", err));
};

// ── QR and free ─────────────────────────────────────────────────────────────

// An account with a submission in progress on this server: a double click would
// otherwise pass the duplicate check twice, as nothing is saved yet.
const submitting = new Set();

/**
 * POST /api/institute/entries/qr
 * { selections (one tournament), screenshot?, reference?, acceptedRules?, documents? }
 * Cash: { method: "cash", amount } instead of the screenshot; `amount` must be the full fee.
 * A selection totalling ₹0 needs no payment and is confirmed at once.
 */
export const submitQrEntries = handle("ENTRY QR", async (req, res, account) => {
    if (submitting.has(account.id)) return refuse(res, 409, "Your entries are already being submitted. Please wait a moment.", "IN_PROGRESS");
    submitting.add(account.id);
    try {
        const selections = normalizeSelections(req.body?.selections);
        // As for a player: once money has left by QR, a place filled or a last
        // date passed since does not refuse the entry; a free one has no such excuse.
        let lines = await evaluate(account, selections, { paid: true });
        const free = lines.every((l) => l.ok) && lines.every((l) => l.fee === 0);
        if (free) lines = await evaluate(account, selections);
        if (refuseLines(res, lines, selections)) return;

        const event = lines[0].event;
        if (lines.some((l) => l.event.id !== event.id)) return refuse(res, 400, `A ${req.body?.method === "cash" ? "cash" : "QR"} payment covers one event at a time.`, "ONE_EVENT");
        const total = lines.reduce((sum, l) => sum + l.fee, 0);
        const rules = req.body?.acceptedRules;
        const { screenshot } = req.body || {};
        const cash = !free && req.body?.method === "cash";
        if (free) assertRulesAccepted(event, rules);
        else if (cash) {
            if (!acceptsCash(event.payment_gateway)) return refuse(res, 400, "This event does not accept cash payment", "NOT_CASH");
            if (!isFullAmount(req.body.amount, total)) return refuse(res, 400, `Enter the full amount: ₹${total}.`, "AMOUNT_MISMATCH");
        } else {
            if (!acceptsManual(event.payment_gateway)) return refuse(res, 400, acceptsCash(event.payment_gateway) ? "This event does not accept QR payment" : "This event only accepts online payment", "NOT_QR");
            if (!screenshot) return refuse(res, 400, "Please upload the payment screenshot.", "SCREENSHOT_REQUIRED");
        }
        const plans = plansFrom(lines, selections, req.body?.documents);

        let screenshotUrl = null;
        if (!free && !cash) {
            screenshotUrl = await uploadBase64(screenshot, "event-assets", "payment-proofs");
            if (!screenshotUrl) return refuse(res, 500, "Failed to upload screenshot");
        }
        const reference = free ? `FREE_${crypto.randomUUID()}` : cash ? newCashReference() : String(req.body?.reference || "").trim().slice(0, 100) || newQrReference();

        try {
            await recordRulesAcceptance(event, account.id, rules);
        } catch (rulesError) {
            if (free) throw rulesError;
            console.error("Could not record rules acceptance:", rulesError);
        }

        const { data: transaction, error: txError } = await supabaseAdmin.from("transactions").insert({
            order_id: free ? reference : `${cash ? "CASH" : "MANUAL"}_INST_${Date.now()}`,
            manual_transaction_id: reference,
            payment_mode: cash ? "cash" : "manual",
            ...(screenshotUrl ? { screenshot_url: screenshotUrl } : {}),
            amount: total,
            currency: "INR",
            user_id: account.id,
        }).select().maybeSingle();
        if (txError?.code === "23505") return refuse(res, 400, "This transaction reference has already been used. Check it and try again.", "REFERENCE_USED");
        if (txError || !transaction) throw txError || new Error("Transaction insert failed");

        let written;
        try {
            written = await writeEntries({
                account, transactionId: transaction.id, plans,
                rowFields: {
                    manual_transaction_id: reference,
                    ...(screenshotUrl ? { screenshot_url: screenshotUrl } : {}),
                    status: free ? "verified" : "pending_verification",
                },
            });
        } catch (err) {
            await supabaseAdmin.from("transactions").delete().eq("id", transaction.id);
            throw err;
        }

        await afterRecorded({
            account, ...written,
            paymentId: free ? null : reference,
            paymentMode: cash ? "cash" : "manual",
            status: free ? "Confirmed" : "Pending Verification",
            kind: free ? "confirmed" : "pending",
        });
        res.json({
            success: true,
            status: free ? "confirmed" : "pending",
            amount: total,
            reference: free ? null : reference,
            registrations: written.registrations.map(summaryOf),
        });
    } finally {
        submitting.delete(account.id);
    }
});

// ── Online ──────────────────────────────────────────────────────────────────

const razorpayClient = () => {
    const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = process.env;
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new Error("Razorpay credentials are not configured");
    return new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
};

/**
 * POST /api/institute/entries/order
 * { selections, amount, acceptedRules?: { [eventId]: text }, documents? }
 */
export const createEntryOrder = handle("ENTRY ORDER", async (req, res, account) => {
    const selections = normalizeSelections(req.body?.selections);
    const lines = await evaluate(account, selections);
    if (refuseLines(res, lines, selections)) return;

    const accepted = new Map();
    for (const line of lines) {
        if (!acceptsRazorpay(line.event.payment_gateway)) return refuse(res, 400, `"${line.event.name}" does not take online payment.`, "NOT_ONLINE");
        if (accepted.has(line.event.id)) continue;
        const rules = req.body?.acceptedRules?.[selections[line.index].eventId];
        assertRulesAccepted(line.event, rules);
        accepted.set(line.event.id, { event: line.event, rules });
    }
    const total = lines.reduce((sum, l) => sum + l.fee, 0);
    if (!(total > 0)) return refuse(res, 400, "These entries are free: register them without payment.", "ZERO_AMOUNT_ORDER");
    const amount = req.body?.amount;
    if (amount !== undefined && Math.round(Number(amount) * 100) !== Math.round(total * 100)) {
        return refuse(res, 409, "The amount has changed. Check your entries and try again.", "AMOUNT_CHANGED");
    }
    const plans = plansFrom(lines, selections, req.body?.documents);
    for (const { event, rules } of accepted.values()) await recordRulesAcceptance(event, account.id, rules);

    const checkout = await read(supabaseAdmin.from("institute_checkouts")
        .insert({ account_id: account.id, amount: total, status: "pending", items: plans })
        .select("id").single());
    const order = await razorpayClient().orders.create({
        amount: Math.round(total * 100),
        currency: "INR",
        receipt: `inst_${Date.now()}`,
        // The webhook finds the priced entries by this id. No eventId / userId:
        // a server without this feature then leaves the order alone.
        notes: { instituteCheckoutId: String(checkout.id) },
    });
    await read(supabaseAdmin.from("institute_checkouts").update({ order_id: order.id }).eq("id", checkout.id));
    res.json({ success: true, order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID });
});

const checkoutByOrder = async (orderId) => read(supabaseAdmin.from("institute_checkouts").select("*").eq("order_id", orderId).maybeSingle());

/** Take the checkout for recording; false when another path has it or finished it. */
const claim = async (checkout) => {
    const stale = checkout.status === "recording" && Date.now() - new Date(checkout.claimed_at || 0).getTime() > STALE_CLAIM_MS;
    if (checkout.status !== "pending" && !stale) return false;
    let query = supabaseAdmin.from("institute_checkouts")
        .update({ status: "recording", claimed_at: new Date().toISOString() })
        .eq("id", checkout.id).eq("status", checkout.status);
    if (stale) query = query.eq("claimed_at", checkout.claimed_at);
    const claimed = await read(query.select("id"));
    return Boolean(claimed && claimed.length > 0);
};

/**
 * Money already taken is always recorded. When a player was entered some other
 * way while the account was paying, the organiser is told so it can be sorted
 * out. Looked up before the rows are written.
 */
const alreadyEntered = async (plans) => {
    const found = [];
    for (const plan of plans) {
        const event = await read(supabaseAdmin.from("events").select("*").eq("id", plan.eventId).maybeSingle());
        if (!event) continue;
        const active = await loadActiveEventEntries(event);
        for (const entry of plan.entries) {
            const cat = entry.group.categories[0];
            const holders = categoryParticipants(active, [cat]).get(String(cat.id));
            const people = [entry.captainId, ...(entry.team?.members || []).map((m) => m.id)];
            if (people.some((id) => holders.has(String(id)))) found.push({ event, entry, cat });
        }
    }
    return found;
};

const tellOrganiser = async (account, found, registrations) => {
    for (const { event, entry, cat } of found) {
        if (!event.assigned_to) continue;
        const number = registrations.find((r) => r.eventId === event.id && r.playerId === entry.captainId)?.registrationNo;
        await createNotification(
            event.assigned_to,
            "Player entered twice",
            `${event.name}: ${accountNameOf(account)} paid for ${entry.captainName} in "${categoryLabel(cat)}" (${number}), but a player on that entry already had one. Cancel one of them and refund it.`,
            "warning",
            `/events/${event.id}?tab=transactions`
        );
    }
};

/**
 * Write the entries of a paid order, once. The browser, the webhook and the
 * status check all come through here. Null for an order of another database
 * (QA and PROD share one Razorpay account).
 */
export const completeInstituteCheckout = async ({ orderId, paymentId }) => {
    const checkout = await checkoutByOrder(orderId);
    if (!checkout) return null;
    if (checkout.status === "done") return { status: "done", registrations: checkout.registrations || [] };
    if (!(await claim(checkout))) return { status: "processing" };

    const release = () => supabaseAdmin.from("institute_checkouts").update({ status: "pending", claimed_at: null }).eq("id", checkout.id);
    try {
        const account = await read(supabaseAdmin.from("users").select("*").eq("id", checkout.account_id).maybeSingle());
        if (!account) throw new Error(`Account ${checkout.account_id} of a paid order is gone`);
        const plans = checkout.items || [];

        // Left over from a run that wrote the payment and then stopped.
        let transaction = await read(supabaseAdmin.from("transactions").select("id").eq("order_id", orderId).maybeSingle());
        if (!transaction) {
            transaction = await read(supabaseAdmin.from("transactions").insert({
                order_id: orderId, payment_id: paymentId, payment_mode: "razorpay",
                amount: checkout.amount, currency: "INR", user_id: account.id,
            }).select().maybeSingle());
            if (!transaction) throw new Error("Transaction insert failed");
        }

        const earlier = await read(supabaseAdmin.from("event_registrations")
            .select("id, event_id, player_id, registration_no, categories, amount_paid, team_id").eq("transaction_id", transaction.id));
        let written;
        let twice = [];
        if (earlier && earlier.length > 0) {
            const grouped = new Map();
            for (const row of earlier) {
                const plan = plans.find((p) => String(p.eventId) === String(row.event_id));
                if (!grouped.has(row.registration_no)) {
                    grouped.set(row.registration_no, {
                        eventId: row.event_id, eventName: plan?.eventName, playerId: row.player_id,
                        playerName: plan?.entries.find((e) => e.captainId === row.player_id)?.captainName,
                        registrationNo: row.registration_no, amount: 0, groups: [],
                    });
                }
                const r = grouped.get(row.registration_no);
                r.amount += Number(row.amount_paid) || 0;
                r.groups.push({ teamId: row.team_id, categories: categoriesOf(row), fee: Number(row.amount_paid) || 0 });
            }
            written = { registrations: [...grouped.values()], rowIds: earlier.map((r) => r.id) };
        } else {
            twice = await alreadyEntered(plans);
            try {
                written = await writeEntries({ account, transactionId: transaction.id, plans, rowFields: { status: "verified" } });
            } catch (err) {
                await supabaseAdmin.from("transactions").delete().eq("id", transaction.id);
                throw err;
            }
        }

        const registrations = written.registrations.map(summaryOf);
        await read(supabaseAdmin.from("institute_checkouts").update({ status: "done", registrations, payment_id: paymentId }).eq("id", checkout.id));

        await afterRecorded({ account, ...written, paymentId, paymentMode: "razorpay", status: "Confirmed", kind: "confirmed" });
        tellOrganiser(account, twice, written.registrations).catch((err) => console.error("Duplicate entry notice failed:", err));
        return { status: "done", registrations };
    } catch (err) {
        await release();
        throw err;
    }
};

/** POST /api/institute/entries/verify — the browser's callback after paying. */
export const verifyEntryPayment = handle("ENTRY VERIFY", async (req, res, account) => {
    const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body || {};
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) return refuse(res, 500, "Payment verification not configured", "NOT_CONFIGURED");
    const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex"), "hex");
    const received = Buffer.from(String(signature || ""), "hex");
    if (!orderId || !paymentId || received.length !== expected.length || !crypto.timingSafeEqual(expected, received)) {
        return refuse(res, 400, "Payment signature verification failed", "BAD_SIGNATURE");
    }
    const checkout = await checkoutByOrder(orderId);
    if (!checkout || checkout.account_id !== account.id) return refuse(res, 404, "Order not found", "NOT_FOUND");
    res.json({ success: true, ...(await completeInstituteCheckout({ orderId, paymentId })) });
});

/** GET /api/institute/entries/order/:orderId — when the browser's callback never ran. */
export const getEntryOrderStatus = handle("ENTRY ORDER STATUS", async (req, res, account) => {
    const { orderId } = req.params;
    const checkout = await checkoutByOrder(orderId);
    if (!checkout || checkout.account_id !== account.id) return res.json({ success: true, status: "not_found" });
    if (checkout.status === "done") return res.json({ success: true, status: "done", registrations: checkout.registrations || [] });

    const razorpay = razorpayClient();
    const order = await razorpay.orders.fetch(orderId);
    if (order.status !== "paid") return res.json({ success: true, status: order.status === "attempted" ? "processing" : "unpaid" });
    const payments = await razorpay.orders.fetchPayments(orderId);
    const paymentId = (payments?.items || []).find((p) => p.status === "captured" || p.status === "authorized")?.id || null;
    res.json({ success: true, ...(await completeInstituteCheckout({ orderId, paymentId })) });
});

// ── What the account has entered ────────────────────────────────────────────

const ENTRY_FIELDS = "id, event_id, player_id, team_id, registration_no, status, categories, amount_paid, transaction_id, created_at";

const accountRows = async (accountId) => {
    const rows = [];
    for (let from = 0; ; from += 1000) {
        const page = await read(supabaseAdmin.from("event_registrations").select(ENTRY_FIELDS)
            .eq("entered_by", accountId).order("created_at", { ascending: false }).order("id", { ascending: true })
            .range(from, from + 999));
        rows.push(...(page || []));
        if (!page || page.length < 1000) return rows;
    }
};

/** Cancelled entries do not decide the status; one still needing attention does. */
const statusOf = (rows) => {
    const standing = rows.filter((r) => r.status !== "cancelled");
    const live = standing.length ? standing : rows;
    return (live.find((r) => !isReceiptEligible(r.status)) || live[0]).status;
};

const groupBy = (rows, keyOf) => {
    const groups = new Map();
    for (const row of rows) {
        const key = keyOf(row);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    return [...groups.values()];
};

/** The account's cancellation requests: entry id -> the latest one. */
const refundsOf = async (accountId) => {
    const latest = new Map();
    if (!(await hasRefunds())) return null;
    for (let from = 0; ; from += 1000) {
        const page = await read(supabaseAdmin.from("entry_refunds").select("*").eq("account_id", accountId)
            .order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, from + 999));
        (page || []).forEach((r) => latest.set(String(r.registration_id), r));
        if (!page || page.length < 1000) return latest;
    }
};

/**
 * Whether each confirmed entry of an event that takes cancellations can still be
 * cancelled. The date and draw rules are per category, so each is checked once.
 */
const cancellationsOf = async (rows, events, refunds) => {
    const answers = new Map();
    const checked = new Map();
    for (const row of rows) {
        const event = events.get(String(row.event_id));
        if (!refunds || event?.institute_cancel_enabled !== true || !isReceiptEligible(row.status)) continue;
        const asked = refunds.get(String(row.id));
        if (asked && !["declined", "withdrawn"].includes(asked.status)) continue;
        const key = `${row.event_id}|${categoriesOf(row)[0]?.id ?? categoriesOf(row)[0]}|${Boolean(row.team_id)}`;
        if (!checked.has(key)) {
            try {
                await loadEntryContext({ reg: row, event, action: "cancel" });
                checked.set(key, null);
            } catch (err) {
                if (!err?.statusCode || err.statusCode >= 500) throw err;
                checked.set(key, err.message);
            }
        }
        const paid = Number(row.amount_paid) || 0;
        const percent = deductionOf(event);
        answers.set(String(row.id), checked.get(key)
            ? { allowed: false, reason: checked.get(key) }
            : { allowed: true, paid, percent, refund: refundOf(paid, percent) });
    }
    return answers;
};

/** GET /api/institute/entries — every payment of the account, newest first. */
export const getEntries = handle("ENTRIES", async (req, res, account) => {
    const rows = await accountRows(account.id);
    const [users, events, teams, transactions] = await Promise.all([
        byId("users", "id, player_id, first_name, last_name", rows.map((r) => r.player_id)),
        byId("events", "*", rows.map((r) => r.event_id)),
        byId("player_teams", "id, team_name, captain_id, members", rows.map((r) => r.team_id)),
        byId("transactions", "id, amount, payment_mode, payment_id, manual_transaction_id, created_at", rows.map((r) => r.transaction_id)),
    ]);
    const refunds = await refundsOf(account.id);
    const cancellable = await cancellationsOf(rows, events, refunds);

    const payments = groupBy(rows, (r) => r.transaction_id || r.id).map((list) => {
        const tx = transactions.get(String(list[0].transaction_id)) || {};
        const amount = Number(tx.amount ?? list.reduce((sum, r) => sum + (Number(r.amount_paid) || 0), 0));
        const registrations = groupBy(list, (r) => `${r.registration_no}|${r.player_id}`).map((own) => {
            const user = users.get(String(own[0].player_id));
            const event = events.get(String(own[0].event_id));
            const standing = own.filter((r) => r.status !== "cancelled");
            return {
                registrationNo: own[0].registration_no,
                playerId: own[0].player_id,
                playerName: user ? playerName(user) : "Player",
                playerCode: user?.player_id || null,
                eventId: own[0].event_id,
                eventName: event?.name || "Event",
                eventDate: event?.start_date || null,
                status: statusOf(own),
                amount: (standing.length ? standing : own).reduce((sum, r) => sum + (Number(r.amount_paid) || 0), 0),
                receiptReady: isReceiptEligible(statusOf(own)),
                entries: own.map((r) => {
                    const team = r.team_id ? teams.get(String(r.team_id)) : null;
                    const members = Array.isArray(team?.members) ? team.members : [];
                    return {
                        id: r.id,
                        categoryId: String(categoriesOf(r)[0]?.id ?? ""),
                        category: categoriesOf(r).map(categoryText).join(", "),
                        amount: Number(r.amount_paid) || 0,
                        status: r.status,
                        teamName: team?.team_name || null,
                        // Everyone on court for this entry: the holder first.
                        playerIds: [r.player_id, ...members.map((m) => m?.id).filter(Boolean)],
                        memberNames: members.map((m) => m?.name || m?.player_id).filter(Boolean),
                        cancel: cancellable.get(String(r.id)) || null,
                        refund: refunds?.has(String(r.id)) ? refundView(refunds.get(String(r.id))) : null,
                    };
                }),
            };
        });
        return {
            id: String(list[0].transaction_id || list[0].id),
            date: tx.created_at || list[0].created_at,
            amount,
            mode: tx.payment_mode === "razorpay" ? "online" : tx.payment_mode === "cash" ? "cash" : amount > 0 ? "qr" : "free",
            reference: tx.payment_mode === "razorpay" ? tx.payment_id || null : amount > 0 ? tx.manual_transaction_id || null : null,
            status: statusOf(list),
            registrations,
        };
    });
    res.json({ success: true, payments });
});

const holds = async (res, accountId, filters) => {
    let query = supabaseAdmin.from("event_registrations").select("registration_no, player_id").eq("entered_by", accountId);
    for (const [column, value] of Object.entries(filters)) query = query.eq(column, value);
    const { data, error } = await query.order("created_at", { ascending: true });
    // 22P02: not an id at all.
    if (error && error.code !== "22P02") throw error;
    if (!data || data.length === 0) {
        refuse(res, 404, "Receipt not found", "NOT_FOUND");
        return null;
    }
    return data;
};

const notReady = (res) => refuse(res, 403, "Receipts are available once the entry is confirmed.", "RECEIPT_NOT_READY");

/** GET /api/institute/entries/receipt/:registrationNo/:playerId */
export const downloadEntryReceipt = handle("ENTRY RECEIPT", async (req, res, account) => {
    const { registrationNo, playerId } = req.params;
    if (!(await holds(res, account.id, { registration_no: registrationNo, player_id: playerId }))) return;
    const receipt = await loadReceiptDetails(registrationNo, playerId);
    if (!receipt.details) return notReady(res);
    sendPdf(res, await generateReceiptPdf(receipt.details), receiptFilename(registrationNo));
});

/** GET /api/institute/entries/payments/:paymentId/receipts — every confirmed receipt of a payment, one file. */
export const downloadPaymentReceipts = handle("ENTRY RECEIPTS", async (req, res, account) => {
    const rows = await holds(res, account.id, { transaction_id: req.params.paymentId });
    if (!rows) return;
    const list = [];
    for (const [first] of groupBy(rows, (r) => `${r.registration_no}|${r.player_id}`)) {
        const receipt = await loadReceiptDetails(first.registration_no, first.player_id);
        if (receipt.details) list.push(receipt.details);
    }
    if (list.length === 0) return notReady(res);
    sendPdf(res, await generateReceiptsPdf(list), `Receipts_${list[0].registrationNo}.pdf`);
});
