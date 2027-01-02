import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { invalidateDashboardForRegistration } from "../utils/dashboardCache.js";
import { closePendingRequest } from "../utils/pendingRequests.js";
import { badRequestBody, isUuid } from "../utils/registrationRules.js";
import { guestAsUser, guestByName, isGuestMember } from "../utils/guestMembers.js";
import { assertCanReplace, assertCanReplaceInTeam, memberListOf, playerSummary } from "../utils/registrationReplace.js";
import { sendRegistrationStatusWhatsApp } from "../utils/whatsapp.js";
import { pendingRequestOf } from "./registrationRequestController.js";
import { autoTeamName, isAutoTeamName } from "./teamController.js";

const USER_FIELDS = "id, player_id, first_name, last_name, gender, dob, age, mobile, role";

const fail = (res, err) => {
    if (err?.statusCode && err.statusCode < 500) {
        return res.status(err.statusCode).json({ success: false, ...badRequestBody(err) });
    }
    console.error("REPLACE PLAYER ERROR:", err);
    return res.status(500).json({ success: false, message: "Could not replace the player" });
};

/** A player by Player ID (P100652) or user uuid; null when nobody matches. */
export const findPlayer = async (key) => {
    const value = String(key || "").trim();
    if (!value) return null;
    if (isUuid(value)) {
        const { data, error } = await supabaseAdmin.from("users").select(USER_FIELDS).eq("id", value).maybeSingle();
        if (error) throw error;
        return data;
    }
    const { data, error } = await supabaseAdmin
        .from("users").select(USER_FIELDS).in("player_id", [value, value.toUpperCase()]).limit(1);
    if (error) throw error;
    return (data || [])[0] || null;
};

/** The player being replaced when they have no account: by their id on the team, or by name from a saved request. */
const guestOnTeam = (team, { oldPlayerId, oldGuestName } = {}) => {
    const members = memberListOf(team);
    const guest = oldPlayerId
        ? members.find((m) => isGuestMember(m) && String(m.id) === String(oldPlayerId))
        : guestByName(members, oldGuestName);
    return guest ? { ...guestAsUser(guest), id: guest.id } : null;
};

const nameOf = (u) => `${u?.first_name || ""} ${u?.last_name || ""}`.trim() || "A player";

/**
 * WhatsApp to one player about a replacement, on the approved
 * `registration_status` template. Not awaited: the swap is already saved.
 */
const tellOnWhatsApp = (user, registrationNo, eventName, status) => {
    if (!user?.mobile) return;
    void sendRegistrationStatusWhatsApp(user.mobile, { playerName: nameOf(user), registrationNo, eventName, status });
};

const historyUnavailable = (res) => res.status(503).json({
    success: false,
    code: "HISTORY_UNAVAILABLE",
    message: "The change history is not available yet, so nothing was changed. Try again after the latest deploy has finished.",
});

const entryChanged = (res) => res.status(409).json({
    success: false,
    code: "ENTRY_CHANGED",
    message: "This entry was changed by someone else a moment ago. Reload and try again.",
});

/**
 * POST /api/admin/registrations/:id/replace-player
 * body: { newPlayerId, reason, oldPlayerId?, dryRun? }
 *
 * Singles: the new player takes the entry over. Doubles / Team: `oldPlayerId`
 * says which player (the captain, or a partner / member) is replaced.
 *
 * dryRun runs every check and returns who would replace whom, changing nothing,
 * so the admin sees the outcome before confirming.
 */
export const replaceRegistrationPlayer = async (req, res) => {
    try {
        const { id } = req.params;
        const dryRun = req.body?.dryRun === true;
        const reason = String(req.body?.reason || "").trim().slice(0, 500);
        if (!dryRun && !reason) {
            return res.status(400).json({ success: false, message: "Give a reason for the replacement.", code: "REASON_REQUIRED" });
        }

        const { data: reg, error: regError } = await supabaseAdmin
            .from("event_registrations")
            .select("id, event_id, player_id, team_id, registration_no, status, categories, transaction_id")
            .eq("id", id).maybeSingle();
        if (regError) throw regError;
        if (!reg) return res.status(404).json({ success: false, message: "Registration not found" });

        const [{ data: event, error: eventError }, newUser] = await Promise.all([
            // "*": a multi-sport event's categories also carry the sport.
            supabaseAdmin.from("events").select("*").eq("id", reg.event_id).maybeSingle(),
            findPlayer(req.body?.newPlayerId),
        ]);
        if (eventError) throw eventError;
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });

        // The admin's check also says when the player has asked for something.
        const warning = dryRun ? requestWarning(await pendingRequestOf(reg.id)) : null;

        return reg.team_id
            ? await replaceInTeam({ req, res, reg, event, newUser, reason, dryRun, warning })
            : await replaceSingles({ req, res, reg, event, newUser, reason, dryRun, warning });
    } catch (err) {
        fail(res, err);
    }
};

const requestWarning = (r) => {
    if (!r) return null;
    const asked = r.kind === "cancel"
        ? "to cancel this entry"
        : `to replace ${r.old_player_name || "a player"} with ${r.new_player_name} (${r.new_player_code})`;
    const stage = r.approver === "admin" ? "It is waiting for your approval." : `${r.new_player_name} has not accepted yet.`;
    return `${r.requested_by_name} has already asked ${asked}. ${stage} If you replace the player here, that request is closed.`;
};

const changedBy = (req) => ({
    changed_by: req.user?.id || null,
    changed_by_name: req.user?.name || req.user?.email || null,
});

export async function replaceSingles({ req, res, reg, event, newUser, reason, dryRun, requested = false, warning = null }) {
    const { data: oldUser, error: oldError } = await supabaseAdmin.from("users").select(USER_FIELDS).eq("id", reg.player_id).maybeSingle();
    if (oldError) throw oldError;

    const { cat, label } = await assertCanReplace({ reg, event, newUser });

    const summary = {
        registrationNo: reg.registration_no,
        category: label,
        role: "single",
        from: oldUser ? playerSummary(oldUser) : null,
        to: playerSummary(newUser),
    };
    if (dryRun) return res.json({ success: true, dryRun: true, ...summary, ...(warning ? { warning } : {}) });

    // The history row goes first: a swap with no record is worse than no swap.
    const { data: change, error: changeError } = await supabaseAdmin
        .from("registration_changes")
        .insert({
            kind: "replace_player",
            event_id: reg.event_id,
            registration_id: reg.id,
            registration_no: reg.registration_no,
            category_id: String(cat.id),
            category_label: label,
            from_player_id: reg.player_id,
            from_player_name: summary.from?.name || null,
            from_player_code: summary.from?.playerId || null,
            to_player_id: newUser.id,
            to_player_name: summary.to.name,
            to_player_code: summary.to.playerId,
            reason,
            ...changedBy(req),
        })
        .select("id").single();
    if (changeError) {
        console.error("registration_changes insert failed:", changeError);
        return historyUnavailable(res);
    }

    // Only if the entry is still held by the player the admin saw and is
    // still active: two admins acting at once, or a rejection in between,
    // must not be overwritten.
    const { data: updated, error: updateError } = await supabaseAdmin
        .from("event_registrations")
        .update({ player_id: newUser.id })
        .eq("id", reg.id)
        .eq("player_id", reg.player_id)
        .eq("status", reg.status)
        .select("id");
    if (updateError || !updated || updated.length === 0) {
        await supabaseAdmin.from("registration_changes").delete().eq("id", change.id);
        if (updateError) throw updateError;
        return entryChanged(res);
    }

    await closePendingRequest(reg, {
        actorId: req.user?.id, note: "The organiser replaced the player",
        tell: "The organiser changed this entry, so your earlier request no longer applies:",
    });
    await Promise.allSettled([
        invalidateDashboardForRegistration({ userId: reg.player_id }),
        invalidateDashboardForRegistration({ userId: newUser.id }),
    ]);
    const eventName = event.name || "the event";
    await Promise.allSettled([
        createNotification(
            newUser.id,
            "You have been entered in an event",
            requested
                ? `${summary.from?.name || "A player"} gave you their entry in ${eventName} (${label}) and the organiser approved it. Registration number: ${reg.registration_no}.`
                : `The organiser entered you in ${eventName} (${label}) in place of ${summary.from?.name || "another player"}. Registration number: ${reg.registration_no}.`,
            "success",
            "/dashboard?tab=events"
        ),
        createNotification(
            reg.player_id,
            "Your entry was given to another player",
            requested
                ? `The organiser approved your request: your entry in ${eventName} (${label}, registration number ${reg.registration_no}) now belongs to ${summary.to.name}.`
                : `Your entry in ${eventName} (${label}, registration number ${reg.registration_no}) was replaced by ${summary.to.name} by the organiser.`,
            requested ? "success" : "warning",
            "/dashboard?tab=events"
        ),
    ]);

    const how = requested ? "at your request" : "by the organiser";
    tellOnWhatsApp(oldUser, reg.registration_no, eventName,
        `Replaced ${how}. Your place in ${label} now belongs to ${summary.to.name}`);
    tellOnWhatsApp(newUser, reg.registration_no, eventName,
        `Added ${requested ? "after the organiser approved" : "by the organiser"}. You now have the place in ${label} in place of ${summary.from?.name || "another player"}`);

    return res.json({ success: true, message: "Player replaced", ...summary });
}

/**
 * Doubles / Team. A saved team belongs to its captain and is shared by every
 * entry that uses it (other categories, past events), so it is never edited:
 * this entry is pointed at a COPY of the team with the new player in it.
 */
export async function replaceInTeam({ req, res, reg, event, newUser, reason, dryRun, byPlayer = false, warning = null }) {
    const [{ data: team, error: teamError }, oldAccount] = await Promise.all([
        supabaseAdmin.from("player_teams").select("*").eq("id", reg.team_id).maybeSingle(),
        findPlayer(req.body?.oldPlayerId),
    ]);
    if (teamError) throw teamError;
    const oldUser = oldAccount || guestOnTeam(team, req.body);

    const plan = await assertCanReplaceInTeam({ reg, event, team, oldUser, newUser });
    const { cat, label, role, isCaptain, nextMembers } = plan;

    // A captain sees who is who, but not another player's mobile or birth date.
    const describe = (u) => {
        const full = { ...playerSummary(u), ...(u.guest ? { registered: false } : {}) };
        return byPlayer ? { playerId: full.playerId, name: full.name, gender: full.gender } : full;
    };
    const summary = {
        registrationNo: reg.registration_no,
        category: label,
        role,
        teamName: team.team_name,
        from: describe(oldUser),
        to: describe(newUser),
    };
    const actor = byPlayer ? "your captain" : "the organiser";
    const Actor = byPlayer ? "Your captain" : "The organiser";
    if (dryRun) return res.json({ success: true, dryRun: true, ...summary, ...(warning ? { warning } : {}) });

    const captainId = isCaptain ? newUser.id : team.captain_id;
    const captainName = isCaptain ? nameOf(newUser) : team.captain_name;
    // A name the captain chose is kept; one made from the players' names follows them.
    const teamName = isAutoTeamName(team.team_name, team.captain_name, team.members)
        ? autoTeamName(captainName, nextMembers)
        : team.team_name;

    const { data: newTeam, error: newTeamError } = await supabaseAdmin
        .from("player_teams")
        .insert({
            team_name: teamName,
            sport: team.sport ?? null,
            captain_id: captainId,
            captain_name: captainName,
            captain_mobile: isCaptain ? (newUser.mobile || "") : team.captain_mobile,
            members: nextMembers,
            ...(team.status ? { status: team.status } : {}),
        })
        .select("id").single();
    if (newTeamError) throw newTeamError;
    const undoTeam = () => supabaseAdmin.from("player_teams").delete().eq("id", newTeam.id);

    const { data: change, error: changeError } = await supabaseAdmin
        .from("registration_changes")
        .insert({
            kind: "replace_player",
            event_id: reg.event_id,
            registration_id: reg.id,
            registration_no: reg.registration_no,
            category_id: String(cat.id),
            category_label: label,
            // No account to point at when the player was never registered.
            from_player_id: oldUser.guest ? null : oldUser.id,
            from_player_name: summary.from.name,
            from_player_code: summary.from.playerId,
            to_player_id: newUser.id,
            to_player_name: summary.to.name,
            to_player_code: summary.to.playerId,
            reason,
            role,
            team_id_before: reg.team_id,
            team_id_after: newTeam.id,
            payer_id: isCaptain ? newUser.id : reg.player_id,
            ...changedBy(req),
        })
        .select("id").single();
    if (changeError) {
        console.error("registration_changes insert failed:", changeError);
        await undoTeam();
        return historyUnavailable(res);
    }

    const { data: updated, error: updateError } = await supabaseAdmin
        .from("event_registrations")
        .update({ team_id: newTeam.id, ...(isCaptain ? { player_id: newUser.id } : {}) })
        .eq("id", reg.id)
        .eq("team_id", reg.team_id)
        .eq("player_id", reg.player_id)
        .eq("status", reg.status)
        .select("id");
    if (updateError || !updated || updated.length === 0) {
        await supabaseAdmin.from("registration_changes").delete().eq("id", change.id);
        await undoTeam();
        if (updateError) throw updateError;
        return entryChanged(res);
    }

    // The captain's own request is closed before this runs, so only an admin's
    // direct change finds one still waiting.
    if (!byPlayer) {
        await closePendingRequest(reg, {
            actorId: req.user?.id, note: "The organiser replaced a player",
            tell: "The organiser changed this entry, so your earlier request no longer applies:",
        });
    }

    // Everyone whose dashboard shows this entry: the payer (old and new), the
    // team (new roster, matched on members[].id) and the two players swapped.
    await Promise.allSettled([
        invalidateDashboardForRegistration({ userId: reg.player_id, teamId: reg.team_id }),
        invalidateDashboardForRegistration({ userId: isCaptain ? newUser.id : reg.player_id, teamId: newTeam.id }),
        invalidateDashboardForRegistration({ userId: oldUser.id }),
        invalidateDashboardForRegistration({ userId: newUser.id }),
    ]);

    const eventName = event.name || "the event";
    const placeWord = role === "captain" ? "captain" : role;
    const notices = [
        createNotification(
            newUser.id,
            "You have been entered in an event",
            `${Actor} entered you in ${eventName} (${label}) as ${placeWord === "captain" ? "the captain" : `a ${placeWord}`} of "${teamName}", in place of ${summary.from.name}. Registration number: ${reg.registration_no}.`,
            "success",
            "/dashboard?tab=events"
        ),
        ...(oldUser.guest ? [] : [createNotification(
            oldUser.id,
            "You were replaced in an entry",
            `You were replaced by ${summary.to.name} in "${team.team_name}" for ${eventName} (${label}, registration number ${reg.registration_no}) by ${actor}.`,
            "warning",
            "/dashboard?tab=events"
        )]),
    ];
    // The rest of the entry hears that their team mate changed.
    // (Including the captain who asked: it happens when the new player accepts.)
    const others = new Set([
        ...(isCaptain ? [] : [String(reg.player_id)]),
        ...nextMembers.map((m) => (m?.id && !isGuestMember(m) ? String(m.id) : null)).filter(Boolean),
    ]);
    others.delete(String(newUser.id));
    for (const userId of others) {
        notices.push(createNotification(
            userId,
            "Your team entry changed",
            `${summary.from.name} was replaced by ${summary.to.name} in "${teamName}" for ${eventName} (${label}).`,
            "info",
            "/dashboard?tab=events"
        ));
    }
    // A captain's change needs no approval, so the organiser is told of it.
    if (byPlayer && event.assigned_to) {
        notices.push(createNotification(
            event.assigned_to,
            "A team entry changed",
            `${summary.from.name} was replaced by ${summary.to.name} in "${teamName}": ${eventName} (${label}), registration number ${reg.registration_no}.`,
            "info",
            `/events/${reg.event_id}?tab=registrations`
        ));
    }
    await Promise.allSettled(notices);

    tellOnWhatsApp(oldUser, reg.registration_no, eventName,
        `Replaced by ${actor}. Your place in "${team.team_name}" (${label}) now belongs to ${summary.to.name}`);
    tellOnWhatsApp(newUser, reg.registration_no, eventName,
        `Added by ${actor}. You now have a place in "${teamName}" (${label}) in place of ${summary.from.name}`);

    return res.json({ success: true, message: "Player replaced", ...summary });
}

/**
 * GET /api/admin/registrations/:id/changes — the history of one entry, newest first.
 */
export const getRegistrationChanges = async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin
            .from("registration_changes")
            .select("id, kind, category_label, from_player_name, from_player_code, to_player_name, to_player_code, reason, changed_by_name, created_at")
            .eq("registration_id", req.params.id)
            .order("created_at", { ascending: false });
        // 42P01: the migration has not run yet; there is simply no history.
        if (error && error.code !== "42P01") throw error;
        res.json({ success: true, changes: error ? [] : data || [] });
    } catch (err) {
        console.error("REGISTRATION CHANGES ERROR:", err);
        res.status(500).json({ success: false, message: "Could not load the history" });
    }
};
