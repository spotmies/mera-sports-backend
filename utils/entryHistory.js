/**
 * What happened to a player's entries, for their dashboard:
 *  - entries they no longer hold because someone replaced them,
 *  - who cancelled the cancelled ones.
 *
 * Read from registration_changes (what was done) and registration_requests
 * (whether the player or captain asked for it). Fail-soft: the dashboard must
 * load even if this cannot be read.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";

const FIELDS = "id, kind, event_id, registration_id, registration_no, category_label, from_player_id, to_player_id, to_player_name, from_player_name, changed_by, role, created_at";
const EMPTY = { replacedEntries: [], cancelledBy: new Map(), addedBy: new Map() };

const rowsOf = ({ data, error }) => {
    if (error) throw error;
    return data || [];
};

/**
 * @param {string} userId
 * @param {Array} registrations  the entries the dashboard already shows
 * @returns {Promise<{ replacedEntries: Array, cancelledBy: Map<string, object>, addedBy: Map<string, object> }>}
 *          cancelledBy: registration id -> "Cancelled by you / admin / captain"
 */
export const loadEntryHistory = async (userId, registrations) => {
    try {
        const held = new Set(registrations.map((r) => String(r.id)));
        const cancelled = registrations.filter((r) => r.status === "cancelled");

        const [replacements, cancellations, additions] = await Promise.all([
            supabaseAdmin.from("registration_changes").select(FIELDS)
                .eq("kind", "replace_player").eq("from_player_id", userId)
                .order("created_at", { ascending: false }).then(rowsOf),
            cancelled.length
                ? supabaseAdmin.from("registration_changes").select(FIELDS)
                    .eq("kind", "cancel_entry").in("registration_id", cancelled.map((r) => r.id))
                    .order("created_at", { ascending: false }).then(rowsOf)
                : [],
            supabaseAdmin.from("registration_changes").select(FIELDS)
                .eq("kind", "replace_player").eq("to_player_id", userId)
                .order("created_at", { ascending: false }).then(rowsOf),
        ]);

        // Entries on the dashboard that this player was put into: latest change only.
        const received = new Map();
        for (const c of additions) {
            const key = String(c.registration_id);
            if (held.has(key) && !received.has(key)) received.set(key, c);
        }

        // An entry the player holds again is shown as the entry itself, and
        // only the latest replacement of one entry is listed.
        const listed = new Set();
        const gone = replacements.filter((c) => {
            const key = String(c.registration_id || c.id);
            if (held.has(key) || listed.has(key)) return false;
            listed.add(key);
            return true;
        });

        const ids = [...gone, ...cancellations, ...received.values()].map((c) => c.registration_id).filter(Boolean);
        const eventIds = [...new Set(gone.map((c) => c.event_id).filter(Boolean))];
        const [requests, events] = await Promise.all([
            ids.length
                ? supabaseAdmin.from("registration_requests")
                    .select("registration_id, kind, requested_by, new_player_id")
                    .eq("status", "approved").in("registration_id", ids).then(rowsOf)
                : [],
            eventIds.length
                ? supabaseAdmin.from("events")
                    .select("id, public_id, name, sport, start_date, end_date, location")
                    .in("id", eventIds).then(rowsOf)
                : [],
        ]);

        // "you" when this player asked, "captain" when their captain did,
        // otherwise the organiser did it on their own.
        const who = (asked) => (!asked ? "admin" : String(asked) === String(userId) ? "you" : "captain");

        const cancelledBy = new Map();
        for (const c of cancellations) {
            const key = String(c.registration_id);
            if (cancelledBy.has(key)) continue;
            const request = requests.find((r) => r.kind === "cancel" && String(r.registration_id) === key);
            // A captain cancels a team entry directly: they are who changed it.
            const direct = String(c.changed_by) === String(c.from_player_id) ? c.changed_by : null;
            cancelledBy.set(key, { change_label: `Cancelled by ${who(request?.requested_by || direct)}`, cancelled_at: c.created_at });
        }

        const eventById = new Map(events.map((e) => [String(e.id), e]));
        const replacedEntries = gone.map((c) => {
            const request = requests.find((r) => r.kind === "replace"
                && String(r.registration_id) === String(c.registration_id)
                && String(r.new_player_id) === String(c.to_player_id));
            return {
                id: `replaced-${c.id}`,
                registration_no: c.registration_no,
                status: "replaced",
                change_label: `Replaced by ${who(request?.requested_by)}`,
                replaced_with: c.to_player_name,
                changed_at: c.created_at,
                created_at: c.created_at,
                categories: c.category_label ? [c.category_label] : [],
                events: eventById.get(String(c.event_id)) || null,
                player_id: userId,
            };
        });

        // Who put them there. A team entry is changed by its captain; a singles
        // one is asked for by the player giving it up, and approved by admin.
        const addedBy = new Map();
        for (const [key, c] of received) {
            const asked = requests.some((r) => r.kind === "replace"
                && String(r.registration_id) === key && String(r.new_player_id) === String(userId));
            const team = c.role && c.role !== "single";
            addedBy.set(key, {
                added_label: !asked ? "Added by admin" : team ? "Added by captain" : "Added on the player's request",
                replaced_player: c.from_player_name,
                changed_at: c.created_at,
                change_id: c.id,
            });
        }

        return { replacedEntries, cancelledBy, addedBy };
    } catch (err) {
        console.error("ENTRY HISTORY:", err?.message || err);
        return EMPTY;
    }
};

/**
 * Entries whose latest cancel / replacement request was refused, so the card
 * can say so. A newer request (or its approval) takes the message away.
 */
export const loadRefusedRequests = async (userId, registrations) => {
    const refused = new Map();
    const ids = registrations.map((r) => r.id);
    if (ids.length === 0) return refused;
    const { data, error } = await supabaseAdmin
        .from("registration_requests")
        .select("registration_id, kind, approver, status, new_player_name, decision_note, decided_at, created_at")
        .eq("requested_by", userId)
        .in("registration_id", ids)
        .order("created_at", { ascending: false });
    // The dashboard works without this (also before the table exists).
    if (error) {
        console.error("Could not read refused requests:", error.message);
        return refused;
    }
    const seen = new Set();
    for (const r of data || []) {
        const key = String(r.registration_id);
        if (seen.has(key)) continue;
        seen.add(key);
        if (r.status !== "declined") continue;
        refused.set(key, {
            refused_request: {
                kind: r.kind,
                // 'partner': the new player said no; 'admin': the organiser.
                by: r.approver,
                newPlayerName: r.new_player_name,
                note: r.decision_note,
                decidedAt: r.decided_at,
            },
        });
    }
    return refused;
};
