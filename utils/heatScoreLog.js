import { supabaseAdmin } from "../config/supabaseClient.js";

const markOf = (lane) => lane?.outcome || (lane?.dnf ? "DNF" : "");

/** What a heat's result looks like in the history: one row per lane, in lane order. */
export const heatResultOf = (heat, participants = []) => {
    const names = new Map((participants || []).map((p) => [String(p.id), p.name || p.teamName || ""]));
    return {
        lanes: [...(heat?.lanes || [])]
            .sort((a, b) => (a.laneNumber || 0) - (b.laneNumber || 0))
            .map((l) => ({
                playerId: String(l.playerId),
                name: names.get(String(l.playerId)) || "",
                lane: l.laneNumber ?? null,
                time: l.time || "",
                outcome: markOf(l),
                position: Number(l.position) > 0 ? Number(l.position) : null,
            })),
    };
};

export const hasResults = (result) => (result?.lanes || []).some((l) => l.time || l.outcome);

const keyOf = (result) =>
    JSON.stringify([...(result?.lanes || [])].sort((a, b) => a.playerId.localeCompare(b.playerId)).map((l) => [l.playerId, l.time, l.outcome, l.position]));

/**
 * What the admin's save of a round changed in the heats' results.
 * Returns [{ heat, action, before, after }] for admin_enter / admin_correct / admin_clear.
 */
export const diffHeatResults = (storedHeats, newHeats, participants = []) => {
    if (!Array.isArray(storedHeats)) return [];
    const changes = [];
    const incoming = Array.isArray(newHeats) ? newHeats : [];
    for (const old of storedHeats) {
        const before = heatResultOf(old, participants);
        if (!hasResults(before)) continue;
        const next = incoming.find((h) => String(h.id) === String(old.id));
        const after = next ? heatResultOf(next, participants) : { lanes: [] };
        if (keyOf(before) !== keyOf(after)) changes.push({ heat: next || old, action: hasResults(after) ? "admin_correct" : "admin_clear", before, after });
    }
    for (const next of incoming) {
        const old = storedHeats.find((h) => String(h.id) === String(next.id));
        const after = heatResultOf(next, participants);
        if (hasResults(after) && !hasResults(heatResultOf(old, participants))) changes.push({ heat: next, action: "admin_enter", before: null, after });
    }
    return changes;
};

/** Never blocks the action itself: a missing table only logs a warning. */
export const logHeatChange = async ({ eventId, categoryKey, heat, action, by, before = null, after = null, reason = null }) => {
    try {
        const { error } = await supabaseAdmin.from("heat_score_log").insert({
            event_id: eventId,
            category_key: String(categoryKey),
            heat_id: String(heat?.id ?? heat),
            heat_name: heat?.name || null,
            action,
            by_role: by?.role || "admin",
            by_id: by?.id || null,
            by_name: by?.name || null,
            before,
            after,
            reason,
        });
        if (error) console.warn("HEAT SCORE LOG:", error.message || error);
    } catch (err) {
        console.warn("HEAT SCORE LOG:", err?.message || err);
    }
};

export const adminNameOf = async (user) => {
    try {
        const { data } = await supabaseAdmin.from("users").select("name").eq("id", user.id).maybeSingle();
        return { role: user.role === "superadmin" ? "superadmin" : "admin", id: user.id, name: data?.name || "Admin" };
    } catch {
        return { role: "admin", id: user.id, name: "Admin" };
    }
};
