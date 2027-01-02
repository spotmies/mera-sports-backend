/**
 * Changes waiting for a yes (table registration_requests):
 *   approver 'partner' — the incoming player accepts or declines
 *   approver 'admin'   — the admin approves or rejects a singles request
 * A singles replacement goes through both: the incoming player first, then the
 * same row passes to the admin.
 * Nothing about the entry changes until then, and every rule is checked again
 * at that moment (the same code as an admin's own change).
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { cancelEntry, tellPlayerOnWhatsApp } from "../utils/entryCancel.js";
import { invalidateDashboardCache } from "../utils/dashboardCache.js";
import { emitSeatsChange, emitUserEntriesChange } from "../services/realtimeService.js";
import { hasRefunds } from "../utils/entryRefunds.js";
import { assertCanReplace } from "../utils/registrationReplace.js";
import { badRequestBody } from "../utils/registrationRules.js";
import { assertRulesAccepted, recordRulesAcceptance, rulesToAccept } from "../utils/rulesAcceptance.js";
import { findPlayer, replaceInTeam, replaceSingles } from "./registrationChangeController.js";

/**
 * Every step of a request (asked, accepted, declined, withdrawn, approved,
 * rejected) changes what someone is looking at: the player who asked, the player
 * asked, and the organiser's event page. Clear their cached dashboards, then ping
 * them, so all three screens update at once. Never fails the step itself.
 */
const liveChange = async (eventId, ...userIds) => {
    try {
        const users = [...new Set(userIds.filter(Boolean).map(String))];
        await Promise.allSettled(users.map((id) => invalidateDashboardCache(id)));
        users.forEach(emitUserEntriesChange);
        emitSeatsChange(eventId);
    } catch (err) {
        console.warn("Live update skipped:", err?.message || err);
    }
};

export const nameOf = (u) => `${u?.first_name || ""} ${u?.last_name || ""}`.trim() || "A player";

const fail = (res, err, what) => {
    if (err?.statusCode && err.statusCode < 500) {
        return res.status(err.statusCode).json({ success: false, ...badRequestBody(err) });
    }
    console.error(`${what} ERROR:`, err);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });
// 42P01: the migration has not run yet.
const tableMissing = (error) => error?.code === "42P01" || error?.code === "PGRST205";
const unavailable = () => Object.assign(
    new Error("This is not available yet. Try again after the latest update has finished."),
    { code: "REQUESTS_UNAVAILABLE", statusCode: 409 }
);

export const pendingRequestOf = async (registrationId) => {
    const { data, error } = await supabaseAdmin
        .from("registration_requests").select("*")
        .eq("registration_id", registrationId).eq("status", "pending").limit(1);
    if (error) {
        if (tableMissing(error)) return null;
        throw error;
    }
    return (data || [])[0] || null;
};

/** Record a request and tell whoever has to answer it. */
export const createRequest = async ({ req, reg, event, team, kind, approver, label, oldUser = null, newUser = null, reason = null }) => {
    const alreadyOpen = () => Object.assign(
        new Error("A request for this entry is already waiting for an answer. Withdraw it first."),
        { code: "REQUEST_PENDING", statusCode: 409 }
    );
    if (await pendingRequestOf(reg.id)) throw alreadyOpen();

    const { data: me } = await supabaseAdmin.from("users").select("first_name, last_name").eq("id", req.user.id).maybeSingle();
    const myName = nameOf(me);
    const { error } = await supabaseAdmin.from("registration_requests").insert({
        kind,
        approver,
        status: "pending",
        event_id: reg.event_id,
        registration_id: reg.id,
        registration_no: reg.registration_no,
        category_label: label,
        requested_by: req.user.id,
        requested_by_name: myName,
        old_player_id: oldUser && !oldUser.guest ? oldUser.id : null,
        old_player_name: oldUser ? nameOf(oldUser) : null,
        old_player_code: oldUser?.player_id || null,
        new_player_id: newUser?.id || null,
        new_player_name: newUser ? nameOf(newUser) : null,
        new_player_code: newUser?.player_id || null,
        reason,
    });
    if (error) {
        if (error.code === "23505") throw alreadyOpen();
        if (tableMissing(error)) throw unavailable();
        throw error;
    }

    // A refusal shown on the player's entry no longer applies. The player asked
    // hears it too, and the organiser's list gets the request when it goes to them.
    await liveChange(reg.event_id, req.user.id, newUser?.id);

    const eventName = event.name || "an event";
    if (approver === "partner") {
        await createNotification(
            newUser.id,
            team ? "You are asked to join a team entry" : "You are offered an entry",
            team
                ? `${myName} wants you in "${team.team_name}" for ${eventName} (${label}) in place of ${nameOf(oldUser)}. Accept or decline it on your dashboard.`
                : `${myName} wants to give you their entry in ${eventName} (${label}). Accept or decline it on your dashboard; the organiser then has to approve it.`,
            "info",
            "/dashboard?tab=events"
        );
    } else if (event.assigned_to) {
        await createNotification(
            event.assigned_to,
            kind === "cancel" ? "Cancellation request" : "Player replacement request",
            `${myName} asks to ${kind === "cancel" ? "cancel their entry" : `give their entry to ${nameOf(newUser)}`}: ${eventName} (${label}), registration number ${reg.registration_no}.`,
            "info",
            `/events/${reg.event_id}?tab=players`
        );
    }
};

const loadPending = async (req, res, owns) => {
    const { data: request, error } = await supabaseAdmin
        .from("registration_requests").select("*").eq("id", req.params.id).maybeSingle();
    if (error && error.code !== "22P02") throw error;
    if (!request || !owns(request)) {
        refuse(res, 404, "NOT_FOUND", "Request not found");
        return null;
    }
    if (request.status !== "pending") {
        refuse(res, 409, "ALREADY_DECIDED", `This request was already ${request.status}.`);
        return null;
    }
    return request;
};

/** Close the request; false when someone else closed it first. */
const close = async (request, status, decidedBy, note = null) => {
    const { data, error } = await supabaseAdmin
        .from("registration_requests")
        .update({ status, decided_by: decidedBy, decision_note: note, decided_at: new Date().toISOString() })
        .eq("id", request.id).eq("status", "pending")
        .select("id");
    if (error) throw error;
    return Boolean(data && data.length > 0);
};

const reopen = async (request) => {
    const { error } = await supabaseAdmin
        .from("registration_requests")
        .update({ status: "pending", decided_by: null, decision_note: null, decided_at: null })
        .eq("id", request.id);
    if (error) console.error("Could not reopen request", request.id, error);
};

/**
 * Carry the change out with the same code an admin's change uses, collecting its
 * answer instead of sending it.
 */
const perform = async (request, actorReq) => {
    const { data: reg, error } = await supabaseAdmin
        .from("event_registrations")
        .select("id, event_id, player_id, team_id, registration_no, status, categories, amount_paid, transaction_id")
        .eq("id", request.registration_id).maybeSingle();
    if (error) throw error;
    // The entry must still be the one the requester asked about.
    if (!reg || String(reg.player_id) !== String(request.requested_by)) {
        return { status: 409, body: { success: false, code: "ENTRY_CHANGED", message: "This entry has changed since the request was made." } };
    }
    const [{ data: event, error: eventError }, newUser] = await Promise.all([
        supabaseAdmin.from("events").select("*").eq("id", reg.event_id).maybeSingle(),
        request.new_player_id ? findPlayer(request.new_player_id) : Promise.resolve(null),
    ]);
    if (eventError) throw eventError;
    if (!event) return { status: 404, body: { success: false, message: "Event not found" } };

    if (request.kind === "cancel") {
        const result = await cancelEntry({
            reg, event,
            actorId: actorReq.user.id,
            actorName: actorReq.user.name || null,
            reason: request.reason || "Cancellation requested by the player",
            // Asked in time (checked then); the approval only needs no draw yet.
            by: "admin",
            requested: true,
        });
        return { status: 200, body: { success: true, ...result } };
    }

    const answer = { status: 200, body: null };
    const res = {
        status(code) { answer.status = code; return this; },
        json(body) { answer.body = body; return this; },
    };
    const req = {
        user: actorReq.user,
        // Without an id the player being replaced has no account: found by name.
        body: { oldPlayerId: request.old_player_id, oldGuestName: request.old_player_name },
    };
    const args = { req, res, reg, event, newUser, reason: request.reason || "Requested by the player", dryRun: false };
    if (reg.team_id) await replaceInTeam({ ...args, byPlayer: true });
    else await replaceSingles({ ...args, requested: true });
    return answer;
};

/** Accept / approve: claim the request, carry it out, put it back if refused. */
const settle = async (req, res, request, what) => {
    if (!(await close(request, "approved", req.user.id))) {
        return refuse(res, 409, "ALREADY_DECIDED", "This request was already answered.");
    }
    let answer;
    try {
        answer = await perform(request, req);
    } catch (err) {
        await reopen(request);
        return fail(res, err, what);
    }
    if (answer.status >= 400) {
        await reopen(request);
        return res.status(answer.status).json(answer.body);
    }
    // The change itself pings the players it touches; this also covers the one who
    // asked, the one asked, and the organiser's event page and request list.
    await liveChange(request.event_id, request.requested_by, request.new_player_id, request.old_player_id);
    return res.json({ success: true, kind: request.kind });
};

/** A singles player's offer of their own entry (a captain never offers theirs). */
const isSinglesOffer = (r) => r.kind === "replace" && String(r.old_player_id) === String(r.requested_by);

/**
 * The incoming player of a singles replacement says yes. Nothing about the
 * entry changes: the request moves on to the admin.
 */
const passToAdmin = async (req, res, request) => {
    const { data: reg, error } = await supabaseAdmin
        .from("event_registrations")
        .select("id, event_id, player_id, team_id, registration_no, status, categories")
        .eq("id", request.registration_id).maybeSingle();
    if (error) throw error;
    if (!reg || String(reg.player_id) !== String(request.requested_by)) {
        return refuse(res, 409, "ENTRY_CHANGED", "This entry has changed since the request was made.");
    }
    const [{ data: event, error: eventError }, newUser] = await Promise.all([
        supabaseAdmin.from("events").select("*").eq("id", reg.event_id).maybeSingle(),
        findPlayer(request.new_player_id),
    ]);
    if (eventError) throw eventError;
    if (!event) return refuse(res, 404, "NOT_FOUND", "Event not found");
    // The player hears now, not at approval, that they can no longer take it.
    await assertCanReplace({ reg, event, newUser });

    const { data: moved, error: moveError } = await supabaseAdmin
        .from("registration_requests")
        .update({ approver: "admin" })
        .eq("id", request.id).eq("status", "pending").eq("approver", "partner")
        .select("id");
    if (moveError) throw moveError;
    if (!moved || moved.length === 0) return refuse(res, 409, "ALREADY_DECIDED", "This request was already answered.");

    await liveChange(request.event_id, request.requested_by, request.new_player_id);
    const eventName = event.name || "an event";
    await Promise.allSettled([
        tellRequester(request, "Your request was accepted",
            `${request.new_player_name} accepted your entry: ${describe(request)}. It now waits for the organiser's approval.`, "info"),
        ...(event.assigned_to ? [createNotification(
            event.assigned_to,
            "Player replacement request",
            `${request.requested_by_name} asks to give their entry to ${request.new_player_name}, who has accepted: ${eventName} (${request.category_label}), registration number ${request.registration_no}.`,
            "info",
            `/events/${reg.event_id}?tab=players`
        )] : []),
    ]);
    return res.json({ success: true, kind: request.kind, waiting: "admin" });
};

const tellRequester = (request, title, message, type) =>
    createNotification(request.requested_by, title, message, type, "/dashboard?tab=events");

const describe = (r) => `${r.category_label} (registration number ${r.registration_no})`;

// ── Player ──────────────────────────────────────────────────────────────────

/** GET /api/player/requests — asked of me, and my own open ones. */
export const listMyRequests = async (req, res) => {
    try {
        const me = req.user.id;
        const FIELDS = "id, kind, approver, status, event_id, registration_id, category_label, requested_by, requested_by_name, old_player_id, old_player_name, new_player_name, new_player_code, created_at";
        const [incoming, outgoing] = await Promise.all([
            supabaseAdmin.from("registration_requests").select(FIELDS).eq("new_player_id", me).eq("approver", "partner").eq("status", "pending").order("created_at", { ascending: false }),
            supabaseAdmin.from("registration_requests").select(FIELDS).eq("requested_by", me).eq("status", "pending").order("created_at", { ascending: false }),
        ]);
        for (const result of [incoming, outgoing]) {
            if (result.error && !tableMissing(result.error)) throw result.error;
        }
        const rows = [...(incoming.data || []), ...(outgoing.data || [])];
        const eventIds = [...new Set(rows.map((r) => r.event_id).filter(Boolean))];
        const names = new Map();
        const rules = new Map();
        if (eventIds.length > 0) {
            // "*": works before the rules column exists.
            const { data, error } = await supabaseAdmin.from("events").select("*").in("id", eventIds);
            if (error) throw error;
            (data || []).forEach((e) => {
                names.set(String(e.id), e.name);
                rules.set(String(e.id), rulesToAccept(e));
            });
        }
        const withEvent = ({ old_player_id, ...r }) => ({
            ...r,
            singles: isSinglesOffer({ ...r, old_player_id }),
            eventName: names.get(String(r.event_id)) || "Event",
        });
        // Whoever is asked to join also accepts the event's rules.
        const toAnswer = (r) => ({ ...withEvent(r), rules: rules.get(String(r.event_id)) || null });
        res.json({ success: true, incoming: (incoming.data || []).map(toAnswer), outgoing: (outgoing.data || []).map(withEvent) });
    } catch (err) {
        fail(res, err, "LIST MY REQUESTS");
    }
};

const askedOfMe = (req) => (r) => r.approver === "partner" && String(r.new_player_id) === String(req.user.id);

/** POST /api/player/requests/:id/accept — the new partner / member says yes. */
export const acceptRequest = async (req, res) => {
    try {
        const request = await loadPending(req, res, askedOfMe(req));
        if (!request) return;
        const { data: event, error } = await supabaseAdmin.from("events").select("*").eq("id", request.event_id).maybeSingle();
        if (error) throw error;
        assertRulesAccepted(event, req.body?.acceptedRules);
        await recordRulesAcceptance(event, req.user.id, req.body?.acceptedRules, { registrationId: request.registration_id });
        if (isSinglesOffer(request)) return await passToAdmin(req, res, request);
        await settle(req, res, request, "ACCEPT REQUEST");
    } catch (err) {
        fail(res, err, "ACCEPT REQUEST");
    }
};

export const declineRequest = async (req, res) => {
    try {
        const request = await loadPending(req, res, askedOfMe(req));
        if (!request) return;
        if (!(await close(request, "declined", req.user.id))) return refuse(res, 409, "ALREADY_DECIDED", "This request was already answered.");
        await liveChange(request.event_id, request.requested_by, request.new_player_id);
        await tellRequester(request, "Your request was declined",
            isSinglesOffer(request)
                ? `${request.new_player_name} declined your entry: ${describe(request)}. Your entry is unchanged.`
                : `${request.new_player_name} declined to join your entry: ${describe(request)}. Your team is unchanged.`, "warning");
        res.json({ success: true });
    } catch (err) {
        fail(res, err, "DECLINE REQUEST");
    }
};

export const withdrawRequest = async (req, res) => {
    try {
        const request = await loadPending(req, res, (r) => String(r.requested_by) === String(req.user.id));
        if (!request) return;
        if (!(await close(request, "withdrawn", req.user.id))) return refuse(res, 409, "ALREADY_DECIDED", "This request was already answered.");
        await liveChange(request.event_id, request.requested_by, request.new_player_id);
        res.json({ success: true });
    } catch (err) {
        fail(res, err, "WITHDRAW REQUEST");
    }
};

// ── Admin ───────────────────────────────────────────────────────────────────

/** GET /api/admin/registration-requests?eventId= — waiting for the admin. */
export const listEventRequests = async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin
            .from("registration_requests")
            .select("id, kind, category_label, registration_no, requested_by_name, old_player_name, old_player_code, new_player_name, new_player_code, reason, created_at")
            .eq("event_id", req.query.eventId)
            .eq("approver", "admin").eq("status", "pending")
            .order("created_at", { ascending: true });
        if (error && !tableMissing(error)) throw error;
        res.json({ success: true, requests: data || [] });
    } catch (err) {
        fail(res, err, "LIST EVENT REQUESTS");
    }
};

const forAdmin = (r) => r.approver === "admin";

export const approveRequest = async (req, res) => {
    try {
        const request = await loadPending(req, res, forAdmin);
        if (!request) return;
        await settle(req, res, request, "APPROVE REQUEST");
    } catch (err) {
        fail(res, err, "APPROVE REQUEST");
    }
};

export const rejectRequest = async (req, res) => {
    try {
        const request = await loadPending(req, res, forAdmin);
        if (!request) return;
        const note = String(req.body?.note || "").trim().slice(0, 500) || null;
        if (!(await close(request, "declined", req.user.id, note))) return refuse(res, 409, "ALREADY_DECIDED", "This request was already answered.");
        await liveChange(request.event_id, request.requested_by, request.new_player_id);
        await tellRequester(request, "Your request was not approved",
            `The organiser did not approve your ${request.kind === "cancel" ? "cancellation" : "replacement"} request: ${describe(request)}.${note ? ` Note: ${note}` : ""} Your entry is unchanged.`, "warning");
        if (request.kind === "cancel") {
            const { data: event } = await supabaseAdmin.from("events").select("name").eq("id", request.event_id).maybeSingle();
            // Not awaited: the request is already closed.
            void tellPlayerOnWhatsApp({
                playerId: request.requested_by,
                registrationNo: request.registration_no,
                eventName: event?.name || "the event",
                status: `Not cancelled. The organiser did not approve your cancellation request (${request.category_label}), so your entry stays.${note ? ` Note: ${note}` : ""}`,
            });
        }
        res.json({ success: true });
    } catch (err) {
        fail(res, err, "REJECT REQUEST");
    }
};

/** POST /api/admin/registrations/:id/cancel  body: { reason } */
export const adminCancelEntry = async (req, res) => {
    try {
        const reason = String(req.body?.reason || "").trim().slice(0, 500);
        if (!reason) return refuse(res, 400, "REASON_REQUIRED", "Give a reason for the cancellation.");
        const { data: reg, error } = await supabaseAdmin
            .from("event_registrations")
            .select("id, event_id, player_id, team_id, registration_no, status, categories, amount_paid, transaction_id")
            .eq("id", req.params.id).maybeSingle();
        if (error) throw error;
        if (!reg) return refuse(res, 404, "NOT_FOUND", "Registration not found");
        // A coach's / institute's request carries the refund: answer that instead.
        if (await hasRefunds()) {
            const { data: asked, error: askedError } = await supabaseAdmin
                .from("entry_refunds").select("id").eq("registration_id", reg.id).eq("status", "requested").limit(1);
            if (askedError) throw askedError;
            if (asked?.length) {
                return refuse(res, 409, "REQUEST_PENDING", "The coach / institute has asked to cancel this entry. Approve it under Institute / Coach Entries, Cancellations & refunds, so the refund is recorded.");
            }
        }
        const [{ data: event, error: eventError }, { data: team, error: teamError }] = await Promise.all([
            supabaseAdmin.from("events").select("*").eq("id", reg.event_id).maybeSingle(),
            reg.team_id
                ? supabaseAdmin.from("player_teams").select("*").eq("id", reg.team_id).maybeSingle()
                : Promise.resolve({ data: null, error: null }),
        ]);
        if (eventError) throw eventError;
        if (teamError) throw teamError;
        if (!event) return refuse(res, 404, "NOT_FOUND", "Event not found");

        const result = await cancelEntry({
            reg, event, team,
            actorId: req.user.id,
            actorName: req.user.name || req.user.email || null,
            reason,
            by: "admin",
        });
        res.json({ success: true, message: "Entry cancelled", ...result });
    } catch (err) {
        fail(res, err, "ADMIN CANCEL");
    }
};
