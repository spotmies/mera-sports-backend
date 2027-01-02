/**
 * Cancel one entry (one event_registrations row): used by the captain, by the
 * admin, and when an admin approves a singles player's request.
 *
 * The row becomes `cancelled`: it frees the place, leaves the draws, and the
 * other entries of the same payment stay. No money moves here.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { invalidateDashboardForRegistration } from "./dashboardCache.js";
import { closePendingRequest } from "./pendingRequests.js";
import { sendRegistrationStatusWhatsApp } from "./whatsapp.js";
import { loadEntryContext } from "./registrationReplace.js";
import { isGuestMember } from "./guestMembers.js";

const memberList = (team) => {
    if (Array.isArray(team?.members)) return team.members;
    if (typeof team?.members === "string") {
        try { return JSON.parse(team.members); } catch { return []; }
    }
    return [];
};

/** WhatsApp to the captain and every member: the organiser cancelled their team. */
const tellTeamOnWhatsApp = async ({ reg, team, eventName, label }) => {
    try {
        const members = memberList(team);
        const ids = [reg.player_id, ...members.map((m) => m?.id)].filter(Boolean).map(String);
        // A member may be stored by Player ID only.
        const codes = members.filter((m) => !m?.id && m?.player_id).map((m) => String(m.player_id));
        const FIELDS = "id, first_name, last_name, mobile";
        const found = await Promise.all([
            supabaseAdmin.from("users").select(FIELDS).in("id", [...new Set(ids)]),
            codes.length ? supabaseAdmin.from("users").select(FIELDS).in("player_id", codes) : { data: [] },
        ]);
        const people = new Map(found.flatMap((r) => r.data || []).map((u) => [String(u.id), u]));
        for (const u of people.values()) {
            if (!u.mobile) continue;
            await sendRegistrationStatusWhatsApp(u.mobile, {
                playerName: `${u.first_name || ""} ${u.last_name || ""}`.trim() || "Player",
                registrationNo: reg.registration_no,
                eventName,
                status: `Cancelled by the organiser. The entry of "${team.team_name}" (${label}) is cancelled`,
            });
        }
    } catch (err) {
        console.error("Team cancel WhatsApp:", err?.message || err);
    }
};

/**
 * WhatsApp to one player about their cancellation request, on the approved
 * `registration_status` template. Never fails the caller.
 */
export const tellPlayerOnWhatsApp = async ({ playerId, registrationNo, eventName, status }) => {
    try {
        const { data: u, error } = await supabaseAdmin
            .from("users").select("first_name, last_name, mobile").eq("id", playerId).maybeSingle();
        if (error) throw error;
        if (!u?.mobile) return;
        await sendRegistrationStatusWhatsApp(u.mobile, {
            playerName: `${u.first_name || ""} ${u.last_name || ""}`.trim() || "Player",
            registrationNo,
            eventName,
            status,
        });
    } catch (err) {
        console.error("Cancellation WhatsApp:", err?.message || err);
    }
};

const httpError = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });

/**
 * @param {object} args
 * @param {object} args.reg        the entry
 * @param {object} args.event      the event (select *)
 * @param {object|null} args.team  its team, for a doubles / team entry
 * @param {string} args.actorId    who is cancelling
 * @param {string|null} args.actorName
 * @param {string} args.reason
 * @param {"player"|"admin"} args.by  an admin is not held to the player's last date
 * @param {boolean} [args.requested]  an admin approving what the player asked for
 * @param {string|null} [args.requestedBy]  the coach / institute that asked
 * @returns {Promise<{ registrationNo: string, category: string }>}
 */
export const cancelEntry = async ({ reg, event, team = null, actorId, actorName = null, reason, by, requested = false, requestedBy = null }) => {
    const { cat, label } = await loadEntryContext({
        reg, event, action: by === "admin" ? "admin-cancel" : "cancel",
    });

    const { data: change, error: changeError } = await supabaseAdmin
        .from("registration_changes")
        .insert({
            kind: "cancel_entry",
            event_id: reg.event_id,
            registration_id: reg.id,
            registration_no: reg.registration_no,
            category_id: String(cat.id),
            category_label: label,
            from_player_id: reg.player_id,
            reason,
            changed_by: actorId,
            changed_by_name: actorName,
        })
        .select("id").single();
    if (changeError) {
        console.error("registration_changes insert failed:", changeError);
        throw httpError("This cannot be done just now, so nothing was changed. Please try again later.", "HISTORY_UNAVAILABLE", 409);
    }

    // Only if it is still in the state that was checked: an approval or a
    // rejection in between must not be overwritten.
    const { data: updated, error: updateError } = await supabaseAdmin
        .from("event_registrations")
        .update({ status: "cancelled" })
        .eq("id", reg.id)
        .eq("player_id", reg.player_id)
        .eq("status", reg.status)
        .select("id");
    if (updateError || !updated || updated.length === 0) {
        await supabaseAdmin.from("registration_changes").delete().eq("id", change.id);
        if (updateError) throw updateError;
        throw httpError("This entry changed a moment ago. Reload and try again.", "ENTRY_CHANGED", 409);
    }

    await closePendingRequest(reg, { actorId, note: "The entry was cancelled" });

    const memberIds = memberList(team).filter((m) => !isGuestMember(m)).map((m) => m?.id).filter(Boolean).map(String);
    await Promise.allSettled([
        invalidateDashboardForRegistration({ userId: reg.player_id, teamId: reg.team_id }),
        ...memberIds.map((userId) => invalidateDashboardForRegistration({ userId })),
    ]);

    const eventName = event.name || "the event";
    const what = team ? `"${team.team_name}" in ${eventName} (${label})` : `${eventName} (${label})`;
    const organiser = by === "admin" ? null : event.assigned_to || null;
    await Promise.allSettled([
        createNotification(
            reg.player_id,
            "Entry cancelled",
            requestedBy
                ? `Your entry ${what}, registration number ${reg.registration_no}, was cancelled at the request of ${requestedBy}.`
                : requested
                ? `The organiser approved your request: your entry ${what}, registration number ${reg.registration_no}, is cancelled. Any refund is decided by the organiser under the refund policy.`
                : `Your entry ${what}, registration number ${reg.registration_no}, was cancelled${by === "admin" ? " by the organiser" : ""}. Any refund is decided by the organiser under the refund policy.`,
            "warning",
            "/dashboard?tab=events"
        ),
        ...memberIds.map((userId) => createNotification(
            userId,
            "Team entry cancelled",
            `The entry ${what} was cancelled.`,
            "warning",
            "/dashboard?tab=events"
        )),
        ...(organiser ? [createNotification(
            organiser,
            "An entry was cancelled",
            `Registration number ${reg.registration_no}: ${what}, fee ₹${Number(reg.amount_paid) || 0}. Check whether a refund is due.`,
            "info",
            `/events/${reg.event_id}?tab=transactions`
        )] : []),
    ]);

    // Not awaited: the entry is already cancelled.
    if (team && by === "admin") void tellTeamOnWhatsApp({ reg, team, eventName, label });
    else if (requested) {
        void tellPlayerOnWhatsApp({
            playerId: reg.player_id, registrationNo: reg.registration_no, eventName,
            status: `Cancelled. The organiser approved your cancellation request (${label})`,
        });
    }

    return { registrationNo: reg.registration_no, category: label };
};
