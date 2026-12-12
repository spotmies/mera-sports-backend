/**
 * What the admin reads on an entry that was replaced or cancelled: one line per
 * change, from registration_changes. "By admin" unless the player or captain
 * asked for it. Fail-soft: the admin lists must load without it.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { formatDateIST } from "./dateFormat.js";

const FIELDS = "id, kind, registration_id, category_label, from_player_id, from_player_name, from_player_code, to_player_id, to_player_name, to_player_code, reason, changed_by, created_at";

/** Filled in by the server when the player typed none: they only repeat the line. */
const AUTO_REASONS = new Set(["Requested by the player", "Cancellation requested by the player", "Cancelled by the captain"]);

const who = (name, code) => (code ? `${name || "a player"} (${code})` : name || "a player");

/**
 * @param {Array<{ id: string, team_id?: string }>} entries  registration rows
 * @returns {Promise<Map<string, Array<{ category: string, text: string }>>>}
 *          registration id -> its changes, oldest first
 */
export const loadChangeNotes = async (entries) => {
    const notes = new Map();
    try {
        const teamEntry = new Map(entries.map((e) => [String(e.id), Boolean(e.team_id)]));
        const ids = [...teamEntry.keys()];
        const changes = [];
        for (let i = 0; i < ids.length; i += 100) {
            const { data, error } = await supabaseAdmin
                .from("registration_changes").select(FIELDS).in("registration_id", ids.slice(i, i + 100));
            if (error) throw error;
            changes.push(...(data || []));
        }
        if (changes.length === 0) return notes;

        const changed = [...new Set(changes.map((c) => String(c.registration_id)))];
        const requests = [];
        for (let i = 0; i < changed.length; i += 100) {
            const { data, error } = await supabaseAdmin
                .from("registration_requests").select("registration_id, kind, new_player_id")
                .eq("status", "approved").in("registration_id", changed.slice(i, i + 100));
            if (error) throw error;
            requests.push(...(data || []));
        }

        changes.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        for (const c of changes) {
            const id = String(c.registration_id);
            if (c.kind === "admin_add") {
                const added = formatDateIST(c.created_at, "");
                if (!notes.has(id)) notes.set(id, []);
                notes.get(id).push({ category: c.category_label || "", text: `Added by admin${added ? ` on ${added}` : ""}.${c.reason ? ` ${c.reason}` : ""}` });
                continue;
            }
            const replaced = c.kind === "replace_player";
            const asked = replaced
                ? requests.some((r) => r.kind === "replace" && String(r.registration_id) === id && String(r.new_player_id) === String(c.to_player_id))
                : requests.some((r) => r.kind === "cancel" && String(r.registration_id) === id)
                    || String(c.changed_by) === String(c.from_player_id);
            const by = !asked ? "by admin" : teamEntry.get(id) ? "by the captain" : "at the player's request";
            const on = formatDateIST(c.created_at, "");
            const what = replaced
                ? `Replaced ${who(c.from_player_name, c.from_player_code)} with ${who(c.to_player_name, c.to_player_code)}`
                : "Cancelled";
            const text = `${what} ${by}${on ? ` on ${on}` : ""}.${c.reason && !AUTO_REASONS.has(c.reason) ? ` Reason: ${c.reason}` : ""}`;
            if (!notes.has(id)) notes.set(id, []);
            notes.get(id).push({ category: c.category_label || "", text });
        }
    } catch (err) {
        console.warn("Change notes unavailable:", err?.message || err);
    }
    return notes;
};

/** Registration list rows, each changed one with `change_notes: string[]`. */
export const withChangeNotes = async (rows) => {
    const notes = await loadChangeNotes(rows || []);
    return (rows || []).map((r) => (notes.has(String(r.id))
        ? { ...r, change_notes: notes.get(String(r.id)).map((n) => n.text) }
        : r));
};

/** Payment lines (several entries each); the category is named when there is more than one. */
export const withPaymentChangeNotes = async (lines) => {
    const notes = await loadChangeNotes(lines.flatMap((l) => l.entries || []));
    return lines.map((line) => {
        const list = (line.entries || []).flatMap((e) => (notes.get(String(e.id)) || []).map((n) =>
            (line.entries.length > 1 && n.category ? `${n.category}: ${n.text}` : n.text)));
        return list.length ? { ...line, change_notes: list } : line;
    });
};
