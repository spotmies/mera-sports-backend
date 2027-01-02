/**
 * What a player may do with their own entry.
 *
 * Doubles / Team (the captain, who registered and paid):
 *   - replace a partner / member: the new player is asked and must accept
 *   - cancel the entry: at once
 * Singles (the player on the entry):
 *   - cancel: the admin must approve
 *   - give the entry to another player: that player must accept, then the admin
 *     must approve
 *
 * Replacement is allowed until registration for the category closes; cancelling
 * until the event's cancellation date (or registration close when it has none).
 * Neither once a draw exists. Cancelling does not refund anything.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { cancelEntry } from "../utils/entryCancel.js";
import { isAccountEntry } from "../utils/enteredBy.js";
import { badRequestBody } from "../utils/registrationRules.js";
import { guestAsUser, guestByName, isGuestMember } from "../utils/guestMembers.js";
import { assertCanReplace, assertCanReplaceInTeam, loadEntryContext } from "../utils/registrationReplace.js";
import { findPlayer } from "./registrationChangeController.js";
import { createRequest, nameOf, pendingRequestOf } from "./registrationRequestController.js";

const fail = (res, err, what) => {
    if (err?.statusCode && err.statusCode < 500) {
        return res.status(err.statusCode).json({ success: false, ...badRequestBody(err) });
    }
    console.error(`${what} ERROR:`, err);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

const memberList = (team) => {
    if (Array.isArray(team?.members)) return team.members;
    if (typeof team?.members === "string") {
        try { return JSON.parse(team.members); } catch { return []; }
    }
    return [];
};

/**
 * The caller's own entry (they are on the row: the singles player, or the
 * captain) with its team and event. Anything else is a plain 404, so entry ids
 * cannot be probed.
 */
const loadMyEntry = async (req, res) => {
    const { data: reg, error } = await supabaseAdmin
        .from("event_registrations")
        // "*": entered_by exists only once its migration has run.
        .select("*")
        .eq("id", req.params.id).maybeSingle();
    // 22P02: not an id at all.
    if (error && error.code !== "22P02") throw error;
    if (!reg || String(reg.player_id) !== String(req.user.id)) {
        res.status(404).json({ success: false, message: "Entry not found" });
        return null;
    }
    const [{ data: event, error: eventError }, { data: team, error: teamError }] = await Promise.all([
        // "*": a multi-sport event's categories also carry the sport.
        supabaseAdmin.from("events").select("*").eq("id", reg.event_id).maybeSingle(),
        reg.team_id
            ? supabaseAdmin.from("player_teams").select("*").eq("id", reg.team_id).maybeSingle()
            : Promise.resolve({ data: null, error: null }),
    ]);
    if (eventError) throw eventError;
    if (teamError) throw teamError;
    if (!event) {
        res.status(404).json({ success: false, message: "Event not found" });
        return null;
    }
    return { reg, event, team };
};

const accountEntryReason = (reg) =>
    `This entry was made by ${reg.entered_by_name || "your coach or institute"}. Ask them or the organiser to change it.`;

const refuseAccountEntry = (res, reg) =>
    res.status(403).json({ success: false, code: "ENTERED_BY_ACCOUNT", message: accountEntryReason(reg) });

/** Whether the entry can be changed now, and why not. */
const changeState = async (reg, event, action) => {
    // An entry a coach / institute made and paid for is not the player's to change.
    if (isAccountEntry(reg)) return { allowed: false, label: null, reason: accountEntryReason(reg) };
    try {
        const { label } = await loadEntryContext({ reg, event, action });
        return { allowed: true, label, reason: null };
    } catch (err) {
        if (!err.statusCode || err.statusCode >= 500) throw err;
        return { allowed: false, label: null, reason: err.message };
    }
};

/** GET /api/player/entries/:id — what the "Manage entry" screen shows. */
export const getMyEntry = async (req, res) => {
    try {
        const loaded = await loadMyEntry(req, res);
        if (!loaded) return;
        const { reg, event, team } = loaded;

        const [replace, cancel, pending] = await Promise.all([
            changeState(reg, event, "replace"),
            changeState(reg, event, "cancel"),
            pendingRequestOf(reg.id),
        ]);
        const entry = Array.isArray(reg.categories) ? reg.categories[0] : reg.categories;
        const members = memberList(team).map((m) => ({
            key: String(m?.id || m?.player_id || ""),
            name: m?.name || m?.player_id || "Player",
            playerId: m?.player_id || null,
            ...(isGuestMember(m) ? { registered: false } : {}),
        }));

        res.json({
            success: true,
            kind: reg.team_id ? "team" : "singles",
            eventName: event.name,
            registrationNo: reg.registration_no,
            category: replace.label || cancel.label || entry?.name || "Category",
            status: reg.status,
            amountPaid: Number(reg.amount_paid) || 0,
            teamName: team?.team_name || null,
            members,
            replace,
            cancel,
            lastCancelDate: event.cancellation_last_date || null,
            pending: pending
                ? { id: pending.id, kind: pending.kind, approver: pending.approver, newPlayerName: pending.new_player_name, newPlayerCode: pending.new_player_code }
                : null,
        });
    } catch (err) {
        fail(res, err, "GET MY ENTRY");
    }
};

const publicPlayer = (u) => ({ playerId: u.player_id || null, name: nameOf(u), gender: u.gender || null });

/**
 * POST /api/player/entries/:id/replace
 * body: { newPlayerId, oldPlayerId?, dryRun? }  (oldPlayerId: doubles / team)
 *
 * Nothing changes here. The request is checked and recorded; it takes effect
 * when the new player accepts (doubles / team), or after they accept and the
 * admin approves (singles).
 */
export const replaceMyPlayer = async (req, res) => {
    try {
        const loaded = await loadMyEntry(req, res);
        if (!loaded) return;
        const { reg, event, team } = loaded;
        if (isAccountEntry(reg)) return refuseAccountEntry(res, reg);

        const [oldAccount, newUser] = await Promise.all([
            findPlayer(reg.team_id ? req.body?.oldPlayerId : reg.player_id),
            // Players are added by Player ID, as when building a team.
            findPlayer(req.body?.newPlayerId),
        ]);
        const guest = oldAccount || !reg.team_id ? null
            : memberList(team).find((m) => isGuestMember(m) && String(m.id) === String(req.body?.oldPlayerId));
        // The request remembers someone without an account by name only.
        if (guest && !guestByName(memberList(team), guest.name)) {
            return res.status(400).json({
                success: false,
                code: "SAME_NAME",
                message: `Two unregistered players on this team are called ${guest.name}. Ask the organiser to make this change.`,
            });
        }
        const oldUser = oldAccount || (guest ? { ...guestAsUser(guest), id: guest.id } : null);
        let label;
        if (reg.team_id) {
            if (oldUser && String(oldUser.id) === String(reg.player_id)) {
                return res.status(400).json({
                    success: false,
                    code: "CAPTAIN_CANNOT_LEAVE",
                    message: "The captain cannot be replaced here. Cancel the entry, or ask the organiser.",
                });
            }
            ({ label } = await assertCanReplaceInTeam({ reg, event, team, oldUser, newUser }));
        } else {
            ({ label } = await assertCanReplace({ reg, event, newUser }));
        }

        // The incoming player answers first, for singles as well.
        const approver = "partner";
        const summary = { approver, thenAdmin: !reg.team_id, category: label, from: oldUser ? publicPlayer(oldUser) : null, to: publicPlayer(newUser) };
        if (req.body?.dryRun === true) return res.json({ success: true, dryRun: true, ...summary });

        await createRequest({ req, reg, event, team, kind: "replace", approver, label, oldUser, newUser });
        res.json({ success: true, requested: true, ...summary });
    } catch (err) {
        fail(res, err, "REPLACE MY PLAYER");
    }
};

/**
 * POST /api/player/entries/:id/cancel
 * body: { reason? }
 */
export const cancelMyEntry = async (req, res) => {
    try {
        const loaded = await loadMyEntry(req, res);
        if (!loaded) return;
        const { reg, event, team } = loaded;
        if (isAccountEntry(reg)) return refuseAccountEntry(res, reg);
        const typed = String(req.body?.reason || "").trim().slice(0, 500);

        if (!reg.team_id) {
            const { label } = await loadEntryContext({ reg, event, action: "cancel" });
            await createRequest({ req, reg, event, team: null, kind: "cancel", approver: "admin", label, reason: typed || null });
            return res.json({ success: true, requested: true, approver: "admin" });
        }

        const result = await cancelEntry({
            reg, event, team,
            actorId: req.user.id,
            actorName: team?.captain_name || null,
            reason: typed || "Cancelled by the captain",
            by: "player",
        });
        res.json({ success: true, message: "Entry cancelled", ...result });
    } catch (err) {
        fail(res, err, "CANCEL MY ENTRY");
    }
};
