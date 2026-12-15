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
import { categoryOptions, evaluateSelections, isClosed, normalizeSelections, playerName } from "../utils/instituteEntries.js";
import { categoryHasCompetitionData } from "../utils/registrationReplace.js";
import {
    badRequest, badRequestBody, categoryLabel, countCategoryEntries, DEFAULT_CATEGORY_FEE,
    findEventCategory, INACTIVE_STATUS_FILTER, isSingleCategoryOnly, isTeamMatchType, loadActiveEventEntries, normalizeEventCategories, teamSizeRule,
} from "../utils/registrationRules.js";
import { saveTeam } from "./instituteEntryController.js";
import {
    buildRegistrationRows, dispatchRegistrationSideEffects, invalidateDashboardsFor,
} from "./paymentController.js";

const MODES = { cash: "Cash", upi: "UPI", bank: "Bank transfer", free: "Free" };
const PLAYER_FIELDS = "id, player_id, first_name, last_name, gender, dob, age, apartment, institute_name, mobile, email, role";
// A pasted list: up to 100 entries of a few players each.
const MAX_CODES = 500;
const PLAYERS_PER_PAGE = 25;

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
        event: { id: event.id, name: event.name, sport: event.sport || "", singleCategoryOnly: isSingleCategoryOnly(event) },
        categories: normalized.map((c) => ({
            id: String(c.id),
            label: categoryLabel(c),
            matchType: c.matchType,
            sportName: c.sportName || "",
            fee: c.entryFee ?? baseFee,
            isTeam: isTeamMatchType(c.matchType),
            ...(isTeamMatchType(c.matchType) ? teamSizeRule(c) : { min: 1, max: 1 }),
            entries: countCategoryEntries(active, c),
            openings: c.openings || null,
            closed: isClosed(event, c),
        })),
    });
});

/**
 * POST /api/admin/add-entries/players { eventId, categoryId, search?, eligibleOnly?, page? }
 * Every player judged against the category, the eligible ones first.
 */
export const listPlayerOptions = handle("ADD ENTRY PLAYERS", async (req, res) => {
    const { event, cat } = await loadEventAndCategory(req.body?.eventId, req.body?.categoryId);
    if (!cat) throw badRequest("Choose a category.", "CATEGORY_NOT_FOUND");
    const search = String(req.body?.search || "").trim().toLowerCase().replace(/\s+/g, " ");

    const roster = new Map();
    for (let from = 0; ; from += 1000) {
        const { data, error } = await supabaseAdmin.from("users").select(PLAYER_FIELDS)
            .eq("role", "player").order("id", { ascending: true }).range(from, from + 999);
        if (error) throw error;
        (data || []).forEach((u) => {
            const text = `${playerName(u)} ${u.player_id || ""} ${u.mobile || ""}`.toLowerCase();
            if (!search || text.includes(search)) roster.set(String(u.id), u);
        });
        if (!data || data.length < 1000) break;
    }

    const { players } = await categoryOptions({ roster, event, categoryId: cat.id });
    const eligible = players.filter((p) => p.eligible);
    const shown = req.body?.eligibleOnly === true ? eligible : players;
    const pages = Math.max(Math.ceil(shown.length / PLAYERS_PER_PAGE), 1);
    const page = Math.min(Math.max(parseInt(req.body?.page, 10) || 1, 1), pages);

    res.json({
        success: true,
        page,
        pages,
        total: players.length,
        eligibleTotal: eligible.length,
        players: shown.slice((page - 1) * PLAYERS_PER_PAGE, page * PLAYERS_PER_PAGE).map((p) => {
            const user = roster.get(String(p.id));
            return {
                id: p.id, first_name: user.first_name, last_name: user.last_name, player_id: user.player_id,
                mobile: user.mobile, gender: p.gender, dob: p.dob,
                reason: p.reason, captainReason: p.captainReason,
            };
        }),
    });
});

/**
 * POST /api/admin/add-entries/lookup { codes: ["9876543210", "P1234"] }
 * A pasted list: each value is a mobile number or a Player ID, matched exactly.
 * A shared mobile returns every player on it, for the admin to choose.
 */
export const lookupPlayers = handle("ADD ENTRY LOOKUP", async (req, res) => {
    const codes = (Array.isArray(req.body?.codes) ? req.body.codes : []).map((c) => String(c ?? "").trim()).slice(0, MAX_CODES);

    const find = async (code) => {
        let query = supabaseAdmin.from("users").select(PLAYER_FIELDS).eq("role", "player");
        if (/^\+?[\d\s-]+$/.test(code)) {
            const digits = code.replace(/\D/g, "");
            if (digits.length < 10) return [];
            query = query.ilike("mobile", `%${digits.slice(-10)}`);
        } else {
            const playerCode = code.replace(/[^A-Za-z0-9-]/g, "");
            if (!playerCode) return [];
            query = query.ilike("player_id", playerCode);
        }
        const { data, error } = await query.limit(10);
        if (error) throw error;
        return data || [];
    };

    const results = [];
    for (let i = 0; i < codes.length; i += 10) {
        const part = codes.slice(i, i + 10);
        const found = await Promise.all(part.map(find));
        part.forEach((code, x) => results.push({ code, players: found[x] }));
    }
    res.json({ success: true, results });
});

/** GET /api/admin/add-entries/entries?eventId=&categoryId= — who is already in it. */
export const listCategoryEntries = handle("ADD ENTRY LIST", async (req, res) => {
    const { event, cat } = await loadEventAndCategory(req.query.eventId, req.query.categoryId);
    if (!cat) throw badRequest("Choose a category.", "CATEGORY_NOT_FOUND");
    const { data: regs, error } = await supabaseAdmin
        .from("event_registrations")
        .select("id, registration_no, player_id, team_id, categories, status, amount_paid, transaction_id, created_at")
        .eq("event_id", event.id)
        .not("status", "in", INACTIVE_STATUS_FILTER)
        .order("created_at", { ascending: false });
    if (error) throw error;
    const rows = (regs || []).filter((r) => {
        const entries = (Array.isArray(r.categories) ? r.categories : [r.categories]).filter(Boolean);
        return countCategoryEntries(entries.map((entry) => ({ entry })), cat) > 0;
    });

    const byId = async (table, columns, ids) => {
        const unique = [...new Set(ids.filter(Boolean))];
        const map = new Map();
        for (let i = 0; i < unique.length; i += 150) {
            const { data, error: readError } = await supabaseAdmin.from(table).select(columns).in("id", unique.slice(i, i + 150));
            if (readError) throw readError;
            (data || []).forEach((row) => map.set(String(row.id), row));
        }
        return map;
    };
    const users = await byId("users", "id, player_id, first_name, last_name, mobile", rows.map((r) => r.player_id));
    const teams = await byId("player_teams", "id, team_name, members", rows.map((r) => r.team_id));
    const txs = await byId("transactions", "id, order_id", rows.map((r) => r.transaction_id));

    res.json({
        success: true,
        entries: rows.map((r) => {
            const user = users.get(String(r.player_id));
            const team = teams.get(String(r.team_id));
            const members = Array.isArray(team?.members) ? team.members : [];
            const added = /^ADMIN_([A-Z]+)_/.exec(txs.get(String(r.transaction_id))?.order_id || "");
            return {
                id: r.id,
                registrationNo: r.registration_no,
                players: [playerName(user), ...members.map((m) => m?.name).filter(Boolean)],
                playerCode: user?.player_id || "",
                teamName: team?.team_name || "",
                status: r.status,
                amount: Number(r.amount_paid) || 0,
                addedByAdmin: added ? MODES[added[1].toLowerCase()] || added[1] : null,
                createdAt: r.created_at,
            };
        }),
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
    // The limit is the organiser's to change on the event, not the admin's to pass here.
    const full = Boolean(cat.openings && after > cat.openings);
    if (await categoryHasCompetitionData(event, cat)) {
        warnings.push("Draws or matches already exist for this category. Added players are NOT placed in them.");
    }
    return { event, cat, lines, warnings, roster, full, after };
};

const LIMIT_MESSAGE = "Registration limit reached! Please go to Events and edit the event to increase the participant limit.";

const lineView = (line) => ({
    index: line.index, ok: line.ok, reason: line.reason, fee: line.fee, players: line.players, teamName: line.teamName,
});

/** POST /api/admin/add-entries/preview { eventId, categoryId, entries: [{ playerIds, teamName? }] } */
export const previewEntries = handle("ADD ENTRY PREVIEW", async (req, res) => {
    const { lines, warnings, full } = await checkEntries(req.body);
    res.json({ success: true, lines: lines.map(lineView), warnings, limitReached: full, ...(full ? { limitMessage: LIMIT_MESSAGE } : {}) });
});

/** What the event charges for the category (the same figure the options list shows). */
const categoryFee = (event, cat) => cat.entryFee ?? normalizeEventCategories(event)[0]?.entryFee ?? DEFAULT_CATEGORY_FEE;

/** The money of one submission, checked. */
const readPayment = (body, fee) => {
    const mode = String(body?.payment?.mode || "");
    if (!MODES[mode]) throw badRequest("Choose how this was paid: cash, UPI, bank transfer or free.", "BAD_PAYMENT");
    const note = String(body?.note || "").trim().slice(0, 300);
    if (mode === "free") {
        if (!note) throw badRequest("Give the reason for a free entry.", "REASON_REQUIRED");
        return { mode, amount: 0, reference: "", note };
    }
    // The fee is the one set on the event: the admin cannot change it here.
    const amount = Number(fee);
    if (!Number.isFinite(amount) || amount <= 0) throw badRequest("This category has no entry fee. Choose Free instead.", "BAD_AMOUNT");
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

        const { event, cat, lines, warnings, roster, full } = await checkEntries(req.body);
        if (full) return res.status(409).json({ success: false, code: "LIMIT_REACHED", message: LIMIT_MESSAGE, warnings });
        const payment = readPayment(req.body, categoryFee(event, cat));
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
