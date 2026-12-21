import { supabaseAdmin } from "../config/supabaseClient.js";
import { connectedUserIds, emitMyMatchesChange } from "./realtimeService.js";
import { INACTIVE_STATUS_FILTER } from "../utils/registrationRules.js";

/**
 * Tell the players of one event that their matches may have changed.
 *
 * Who is "in" the event is read from its registrations (the player, and the
 * members of a team or doubles entry). That list changes rarely, so it is kept
 * for a minute. Only players with a socket open right now are pinged, and a
 * score write with nobody connected costs nothing at all.
 */
const TTL_MS = 60_000;
const cache = new Map();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const playersOfEvent = async (eventId) => {
    const key = String(eventId);
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.ids;

    const { data: regs, error } = await supabaseAdmin
        .from("event_registrations")
        .select("player_id, team_id")
        .eq("event_id", eventId)
        .not("status", "in", INACTIVE_STATUS_FILTER);
    if (error) throw error;

    const ids = new Set();
    const teamIds = new Set();
    for (const r of regs || []) {
        if (r.player_id) ids.add(String(r.player_id));
        if (r.team_id) teamIds.add(r.team_id);
    }
    if (teamIds.size > 0) {
        const { data: teams } = await supabaseAdmin.from("player_teams").select("captain_id, members").in("id", [...teamIds]);
        for (const t of teams || []) {
            if (t.captain_id) ids.add(String(t.captain_id));
            for (const m of Array.isArray(t.members) ? t.members : []) if (UUID.test(String(m?.id || ""))) ids.add(String(m.id));
        }
    }
    if (cache.size > 500) cache.clear();
    cache.set(key, { ids, until: Date.now() + TTL_MS });
    return ids;
};

export async function pingPlayersOfEvent(eventId) {
    try {
        const connected = connectedUserIds();
        if (connected.size === 0) return;
        const ids = await playersOfEvent(eventId);
        for (const id of connected) if (ids.has(id)) emitMyMatchesChange(id, eventId);
    } catch (err) {
        console.error("My Matches ping failed:", err?.message || err);
    }
}
