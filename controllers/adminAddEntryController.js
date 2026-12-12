/**
 * A super admin entering existing players into a category, without the player
 * paying online: money taken offline (cash / UPI / bank) or a free entry.
 *
 * The checks are the player's own (age, gender, community, duplicates, one
 * category per player, team size). Only "registration closed" and "category
 * full" can be passed over, and only after the admin has seen the warning.
 *
 * Each entry is stored like a player's own: its own transaction and
 * registration number, `verified` at once. The transaction's order_id starts
 * with ADMIN_<MODE>_, and who added it is kept in registration_changes
 * (kind 'admin_add'). entered_by is NOT set: that means a coach / institute
 * entry the player may not change.
 */
import crypto from "crypto";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { afterEntriesRecorded } from "../utils/entriesRecorded.js";
import { resolveEventByIdentifier } from "../utils/eventResolver.js";
import { evaluateSelections, isClosed, normalizeSelections, playerName } from "../utils/instituteEntries.js";
import { categoryHasCompetitionData } from "../utils/registrationReplace.js";
import {
    badRequest, badRequestBody, categoryLabel, countCategoryEntries, DEFAULT_CATEGORY_FEE,
    findEventCategory, isTeamMatchType, loadActiveEventEntries, normalizeEventCategories, teamSizeRule,
} from "../utils/registrationRules.js";
import { saveTeam } from "./instituteEntryController.js";
import {
    buildRegistrationRows, dispatchRegistrationSideEffects, invalidateDashboardsFor,
} from "./paymentController.js";

const MODES = { cash: "Cash", upi: "UPI", bank: "Bank transfer", free: "Free" };
const PLAYER_FIELDS = "id, player_id, first_name, last_name, gender, dob, age, apartment, institute_name, mobile, email, role";

const handle = (what, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        if (err?.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ success: false, ...badRequestBody(err) });
        console.error(`${what} ERROR:`, err);
        res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
    }
};

const loadEventAndCategory = async (eventId, categoryId) => {
    const event = eventId ? await resolveEventByIdentifier(eventId, "*") : null;
    if (!event) throw badRequest("Event not found", "EVENT_NOT_FOUND");
    const normalized = normalizeEventCategories(event);
    const cat = categoryId ? findEventCategory(normalized, String(categoryId)) : null;
    if (categoryId && !cat) throw badRequest("This category is no longer part of the event.", "CATEGORY_NOT_FOUND");
    return { event, normalized, cat };
};

/** GET /api/admin/add-entries/options?eventId= — the event's categories. */
export const getAddEntryOptions = handle("ADD ENTRY OPTIONS", async (req, res) => {
    const { event, normalized } = await loadEventAndCategory(req.query.eventId);
    const baseFee = normalized[0]?.entryFee ?? DEFAULT_CATEGORY_FEE;
    const active = await loadActiveEventEntries(event);
    res.json({
        success: true,
        categories: normalized.map((c) => ({
            id: String(c.id),
            label: categoryLabel(c),
            fee: c.entryFee ?? baseFee,
            isTeam: isTeamMatchType(c.matchType),
            ...(isTeamMatchType(c.matchType) ? teamSizeRule(c) : { min: 1, max: 1 }),
            entries: countCategoryEntries(active, c),
            openings: c.openings || null,
            closed: isClosed(event, c),
        })),
    });
});

/** The chosen entries checked in order, and what the admin must be warned of. */
const checkEntries = async (body) => {
    const { event, cat } = await loadEventAndCategory(body?.eventId, body?.categoryId);
    if (!cat) throw badRequest("Choose a category.", "CATEGORY_NOT_FOUND");
    const selections = normalizeSelections((Array.isArray(body?.entries) ? body.entries : []).map((e) => ({
        eventId: String(body.eventId), categoryId: String(cat.id), playerIds: e?.playerIds, teamName: e?.teamName,
    })));

    const ids = [...new Set(selections.flatMap((s) => s.playerIds))];
    const roster = new Map();
    for (let i = 0; i < ids.length; i += 150) {
        const { data, error } = await supabaseAdmin.from("users").select(PLAYER_FIELDS).in("id", ids.slice(i, i + 150));
        if (error) throw error;
        (data || []).filter((u) => u.role === "player").forEach((u) => roster.set(String(u.id), u));
    }

    const before = countCategoryEntries(await loadActiveEventEntries(event), cat);
    const { lines } = await evaluateSelections({ roster, selections, override: true });
    for (const line of lines) {
        if (line.code === "NOT_ON_LIST") line.reason = "This player no longer exists.";
    }

    const warnings = [];
    if (isClosed(event, cat)) warnings.push("Registration for this category is closed.");
    const after = before + lines.filter((l) => l.ok).length;
    if (cat.openings && after > cat.openings) warnings.push(`This takes the category to ${after} entries; it has ${cat.openings} places.`);
    if (await categoryHasCompetitionData(event, cat)) {
        warnings.push("Draws or matches already exist for this category. Added players are NOT placed in them.");
    }
    return { event, cat, lines, warnings, roster };
};

const lineView = (line) => ({
    index: line.index, ok: line.ok, reason: line.reason, fee: line.fee, players: line.players, teamName: line.teamName,
});

/** POST /api/admin/add-entries/preview { eventId, categoryId, entries: [{ playerIds, teamName? }] } */
export const previewEntries = handle("ADD ENTRY PREVIEW", async (req, res) => {
    const { lines, warnings } = await checkEntries(req.body);
    res.json({ success: true, lines: lines.map(lineView), warnings });
});

/** The money of one submission, checked. */
const readPayment = (body) => {
    const mode = String(body?.payment?.mode || "");
    if (!MODES[mode]) throw badRequest("Choose how this was paid: cash, UPI, bank transfer or free.", "BAD_PAYMENT");
    const note = String(body?.note || "").trim().slice(0, 300);
    if (mode === "free") {
        if (!note) throw badRequest("Give the reason for a free entry.", "REASON_REQUIRED");
        return { mode, amount: 0, reference: "", note };
    }
    const amount = Number(body?.payment?.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw badRequest("Enter the amount received for each entry.", "BAD_AMOUNT");
    const reference = String(body?.payment?.reference || "").trim().slice(0, 100);
    if (mode !== "cash" && !reference) throw badRequest("Enter the payment reference number.", "REFERENCE_REQUIRED");
    return { mode, amount, reference, note };
};

/** Write one entry: team, transaction, registration row, history. All or nothing. */
const writeEntry = async ({ event, cat, line, captain, payment, reference, admin }) => {
    const created = [];
    let transaction = null;
    let registrationId = null;
    try {
        const teamId = line.team ? await saveTeam(line.team, created) : null;
        const group = { ...line.group, teamId, fee: payment.amount };

        const { data: tx, error: txError } = await supabaseAdmin.from("transactions").insert({
            order_id: `ADMIN_${payment.mode.toUpperCase()}_${crypto.randomUUID()}`,
            manual_transaction_id: reference,
            // Only "manual" / "razorpay" are used; the ADMIN_ order id tells these apart.
            payment_mode: "manual",
            amount: payment.amount,
            currency: "INR",
            user_id: captain.id,
        }).select().single();
        if (txError) throw txError;
        transaction = tx;

        const registrationNo = `REG-${Date.now()}`;
        const rows = buildRegistrationRows({
            registrationNo, transactionId: transaction.id, userId: captain.id, eventId: event.id, groups: [group],
            rowFields: { manual_transaction_id: reference, status: "verified" },
        });
        const { data: written, error: regError } = await supabaseAdmin.from("event_registrations").insert(rows).select("id").single();
        if (regError) throw regError;
        registrationId = written.id;

        const paid = payment.mode === "free" ? "Free entry" : `${MODES[payment.mode]} ₹${payment.amount}, ref ${reference}`;
        const { error: logError } = await supabaseAdmin.from("registration_changes").insert({
            kind: "admin_add",
            event_id: event.id,
            registration_id: registrationId,
            registration_no: registrationNo,
            category_id: String(cat.id),
            category_label: categoryLabel(cat),
            to_player_id: captain.id,
            to_player_name: playerName(captain),
            to_player_code: captain.player_id || null,
            reason: `${paid}.${payment.note ? ` ${payment.note}` : ""}`,
            changed_by: admin.id,
            changed_by_name: admin.name,
        });
        if (logError) throw logError;

        return { registrationNo, group, teamId };
    } catch (err) {
        // Money and history must match the entry: take back what was written.
        if (registrationId) await supabaseAdmin.from("event_registrations").delete().eq("id", registrationId);
        if (transaction) await supabaseAdmin.from("transactions").delete().eq("id", transaction.id);
        if (created.length) await supabaseAdmin.from("player_teams").delete().in("id", created);
        throw err;
    }
};

const afterAdded = async (event, cat, added) => {
    for (const a of added) {
        await invalidateDashboardsFor(a.userId, [a.group]);
        afterEntriesRecorded({ userId: a.userId, eventId: event.id, groups: [a.group], registrationNo: a.registrationNo });
    }
    // One after another: a long list must not send everything at once. Not awaited.
    (async () => {
        for (const a of added) {
            await createNotification(
                a.userId,
                "Entry added",
                `The organiser entered you in ${event.name} (${categoryLabel(cat)}). Registration number ${a.registrationNo}.`,
                "success",
                "/dashboard?tab=events"
            );
            await dispatchRegistrationSideEffects({
                userId: a.userId, eventId: event.id, registrationNo: a.registrationNo, amount: a.group.fee, groups: [a.group],
                paymentId: a.reference, paymentMode: "manual", status: "Confirmed", enteredByName: "The organiser",
            });
        }
    })().catch((err) => console.error("Added-entry messages failed:", err?.message || err));
};

// Events with an add in progress on this server: a double click would otherwise
// pass the duplicate check twice, as nothing is saved yet.
const adding = new Set();

/**
 * POST /api/admin/add-entries
 * { eventId, categoryId, entries, payment: { mode, amount, reference }, note, acceptWarnings }
 * `amount` is per entry (a player, or a pair / team).
 */
export const addEntries = handle("ADD ENTRY", async (req, res) => {
    const payment = readPayment(req.body);
    const key = String(req.body?.eventId || "");
    if (adding.has(key)) return res.status(409).json({ success: false, message: "Players are already being added to this event. Please wait a moment." });
    adding.add(key);
    try {
        // The history table: without it there would be no record of who added whom.
        const { error: historyError } = await supabaseAdmin.from("registration_changes").select("id").limit(1);
        if (historyError) {
            console.error("registration_changes unavailable:", historyError);
            return res.status(503).json({ success: false, message: "This is not available yet: the database update has not been run." });
        }

        const { event, cat, lines, warnings, roster } = await checkEntries(req.body);
        const refused = lines.find((l) => !l.ok);
        if (refused) return res.status(409).json({ success: false, message: refused.reason, lines: lines.map(lineView), warnings });
        if (warnings.length && req.body?.acceptWarnings !== true) {
            return res.status(409).json({ success: false, code: "CONFIRM_WARNINGS", message: warnings.join(" "), warnings });
        }

        const admin = { id: req.user.id, name: req.user.name || req.user.email || "Super admin" };

        const generated = `ADMIN-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
        const added = [];
        let failure = null;
        for (const [i, line] of lines.entries()) {
            const captain = roster.get(String(line.players[0].id));
            // References must stay unique, so several entries on one payment are numbered.
            const reference = `${payment.reference || generated}${lines.length > 1 ? `-${i + 1}` : ""}`;
            try {
                const result = await writeEntry({ event, cat, line, captain, payment, reference, admin });
                added.push({ ...result, reference, userId: captain.id, name: line.teamName || line.players[0].name });
            } catch (err) {
                console.error("ADD ENTRY write failed:", err);
                failure = {
                    name: line.teamName || line.players[0].name,
                    message: err?.code === "23505" ? "this payment reference is already used" : "it could not be saved",
                };
                break;
            }
        }
        if (added.length) await afterAdded(event, cat, added);

        const summary = added.map((a) => ({ name: a.name, registrationNo: a.registrationNo }));
        if (failure) {
            return res.status(500).json({
                success: false,
                added: summary,
                message: `${added.length} of ${lines.length} added. Stopped at ${failure.name}: ${failure.message}.`,
            });
        }
        res.json({ success: true, added: summary });
    } finally {
        adding.delete(key);
    }
});
