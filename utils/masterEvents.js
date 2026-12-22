import { supabaseAdmin } from "../config/supabaseClient.js";
import { adminHasPermission } from "../middleware/rbacMiddleware.js";

// --------------------------------------------------------------------------
// Master events (item 7)
//   A master event groups ordinary events ("sub-events") through
//   events.master_event_id. A sub-event is a normal event in every other way.
//   An event with no master_event_id is untouched by everything here.
//
//   Who: the super admin always; an admin only with the opt-in
//   "master_events" permission, and only for masters they created.
//
//   Before the migration has run, the table and column do not exist. Reads
//   here then return "no masters" so every existing screen keeps working.
// --------------------------------------------------------------------------

export const MASTER_PUBLIC_COLUMNS = "id, public_id, name, description, banner_url, location, venue, created_at";

const isMissingSchema = (error) =>
    !!error && ["42P01", "42703", "PGRST204", "PGRST205", "PGRST200"].includes(error.code);

export const isSuperAdmin = (user) => user?.role === "superadmin";

/** May this user use master events at all? */
export const canUseMasterEvents = async (user) => {
    if (isSuperAdmin(user)) return true;
    if (user?.role !== "admin") return false;
    return adminHasPermission(user, "master_events");
};

/** May this user change this master (and add or remove its sub-events)? */
export const canManageMaster = async (user, master) => {
    if (!master) return false;
    if (isSuperAdmin(user)) return true;
    if (!(await canUseMasterEvents(user))) return false;
    return String(master.created_by || "") === String(user?.id || "");
};

/** One master by internal id or public id (mev_...), or null. */
export const findMaster = async (identifier, columns = "*") => {
    const raw = String(identifier ?? "").trim();
    if (!raw) return null;
    const byPublic = await supabaseAdmin.from("master_events").select(columns).eq("public_id", raw).maybeSingle();
    if (isMissingSchema(byPublic.error)) return null;
    if (byPublic.error) throw byPublic.error;
    if (byPublic.data) return byPublic.data;
    if (!/^\d+$/.test(raw)) return null;
    const byId = await supabaseAdmin.from("master_events").select(columns).eq("id", raw).maybeSingle();
    if (isMissingSchema(byId.error)) return null;
    if (byId.error) throw byId.error;
    return byId.data || null;
};

/**
 * Reads `master_event_id` from an event create/update body.
 * Returns { skip: true } when the body does not name it (nothing changes),
 * { value: null } to take the event out of its master,
 * { value: <id> } to put it under a master, or { status, message } to refuse.
 * `currentMasterId` is the event's master today (update only).
 */
export const resolveMasterChoice = async (user, body, currentMasterId = null) => {
    if (!Object.prototype.hasOwnProperty.call(body || {}, "master_event_id")) return { skip: true };
    const raw = body.master_event_id;
    const wanted = raw === null || raw === undefined || String(raw).trim() === "" ? null : String(raw).trim();

    // Nothing changes: let it through whoever sends it.
    if (wanted === null && (currentMasterId === null || currentMasterId === undefined)) return { skip: true };

    if (!(await canUseMasterEvents(user))) {
        return { status: 403, message: "You don't have permission to use master events. Contact the super admin." };
    }

    if (currentMasterId !== null && currentMasterId !== undefined) {
        const current = await findMaster(currentMasterId, "id, created_by");
        if (wanted !== null) {
            const target = await findMaster(wanted, "id, created_by");
            if (target && String(target.id) === String(currentMasterId)) return { skip: true };
        }
        if (current && !(await canManageMaster(user, current))) {
            return { status: 403, message: "This event belongs to a master event you cannot change." };
        }
    }

    if (wanted === null) return { value: null };

    const master = await findMaster(wanted, "id, created_by");
    if (!master) return { status: 400, message: "That master event was not found. Refresh and pick it again." };
    if (!(await canManageMaster(user, master))) {
        return { status: 403, message: "You can only add events to master events you created." };
    }
    return { value: Number(master.id) };
};

/**
 * { [eventId]: master } for the given internal event ids, using only what the
 * public needs. Empty before the migration.
 */
export const mastersForEvents = async (eventIds) => {
    const out = new Map();
    const ids = (eventIds || []).filter((id) => id !== null && id !== undefined);
    if (ids.length === 0) return out;

    const links = new Map();
    for (let i = 0; i < ids.length; i += 200) {
        const { data, error } = await supabaseAdmin
            .from("events")
            .select("id, master_event_id")
            .in("id", ids.slice(i, i + 200))
            .not("master_event_id", "is", null);
        if (isMissingSchema(error)) return out;
        if (error) throw error;
        (data || []).forEach((row) => links.set(String(row.id), String(row.master_event_id)));
    }
    if (links.size === 0) return out;

    const masterIds = Array.from(new Set(links.values()));
    const { data: masters, error } = await supabaseAdmin
        .from("master_events")
        .select(MASTER_PUBLIC_COLUMNS)
        .in("id", masterIds);
    if (isMissingSchema(error)) return out;
    if (error) throw error;
    const byId = new Map((masters || []).map((m) => [String(m.id), m]));
    links.forEach((masterId, eventId) => {
        const m = byId.get(masterId);
        if (m) out.set(eventId, m);
    });
    return out;
};

/** What a page shows about a master: never the internal id or the creator. */
export const publicMaster = (master) => master ? {
    id: master.public_id,
    public_id: master.public_id,
    name: master.name,
    description: master.description || null,
    banner_url: master.banner_url || null,
    location: master.location || null,
    venue: master.venue || null,
} : null;

export { isMissingSchema };
