import { supabaseAdmin } from "../config/supabaseClient.js";
import { getPublicEventId } from "../utils/eventResolver.js";
import { uploadBase64 } from "../utils/uploadHelper.js";
import {
    MASTER_PUBLIC_COLUMNS,
    canManageMaster,
    canUseMasterEvents,
    findMaster,
    isMissingSchema,
    isSuperAdmin,
    publicMaster,
} from "../utils/masterEvents.js";
import { invalidateEventCaches } from "./eventController.js";

// --------------------------------------------------------------------------
// Master events: admin CRUD and the public master page. See utils/masterEvents.js.
// --------------------------------------------------------------------------

const NOT_READY = {
    status: 503,
    body: { success: false, code: "MASTER_EVENTS_NOT_READY", message: "Master events need a database update first. Ask the developer to run db/migrations/202612241000_master_events.sql." },
};

const TEXT_FIELDS = { name: 150, description: 4000, location: 100, venue: 300 };

const cleanText = (value, max) => {
    if (value === null || value === undefined) return null;
    const text = String(value).trim().slice(0, max);
    return text || null;
};

/** True when another master event already has this name (ignoring capitals and spaces at the ends). */
const nameTaken = async (name, exceptId = null) => {
    const pattern = String(name).replace(/[\\%_]/g, (c) => `\\${c}`);
    let query = supabaseAdmin.from("master_events").select("id").ilike("name", pattern).limit(1);
    if (exceptId) query = query.neq("id", exceptId);
    const { data, error } = await query;
    if (error) throw error;
    return (data || []).length > 0;
};
const NAME_TAKEN = "A master event with this name already exists. Please use a different name.";

/** Picks the fields an admin may set. Returns { fields } or { error }. */
const readFields = async (body, { creating }) => {
    const fields = {};
    for (const [key, max] of Object.entries(TEXT_FIELDS)) {
        if (Object.prototype.hasOwnProperty.call(body || {}, key)) fields[key] = cleanText(body[key], max);
    }
    if ((creating || "name" in fields) && !fields.name) return { error: "Please enter a name for the master event." };
    if (fields.name && !/\p{L}/u.test(fields.name)) return { error: "The name must contain letters, not only numbers or symbols." };

    const banner = body?.banner_image;
    if (typeof banner === "string" && banner.startsWith("data:")) {
        const url = await uploadBase64(banner, "event-assets", "banners");
        if (!url) return { error: "The banner could not be uploaded. Please try again." };
        fields.banner_url = url;
    } else if (body && Object.prototype.hasOwnProperty.call(body, "banner_url") && !body.banner_url) {
        fields.banner_url = null; // banner removed
    }
    return { fields };
};

const SUB_EVENT_COLUMNS = "id, public_id, name, sport, location, venue, start_date, end_date, start_time, banner_url, categories, created_at, assigned_to, master_event_id";

const subEventsOf = async (masterIds) => {
    if (masterIds.length === 0) return [];
    const { data, error } = await supabaseAdmin
        .from("events")
        .select(SUB_EVENT_COLUMNS)
        .in("master_event_id", masterIds)
        .order("start_date", { ascending: true });
    if (error) throw error;
    return data || [];
};

/** Admin view of one sub-event (no categories). */
const adminSubEvent = (event) => ({
    id: event.id,
    public_id: getPublicEventId(event),
    name: event.name,
    sport: event.sport,
    location: event.location,
    venue: event.venue,
    start_date: event.start_date,
    end_date: event.end_date,
    categories_count: Array.isArray(event.categories) ? event.categories.length : 0,
});

const withSubEvents = (master, events) => {
    const mine = events.filter((e) => String(e.master_event_id) === String(master.id)).map(adminSubEvent);
    const starts = mine.map((e) => e.start_date).filter(Boolean).sort();
    const ends = mine.map((e) => e.end_date || e.start_date).filter(Boolean).sort();
    return {
        ...master,
        sub_events: mine,
        sub_events_count: mine.length,
        start_date: starts[0] || null,
        end_date: ends[ends.length - 1] || null,
    };
};

const guardFeature = async (req, res) => {
    if (await canUseMasterEvents(req.user)) return true;
    res.status(403).json({ success: false, code: "PERMISSION_DENIED", message: "You don't have permission for master events. Contact the super admin." });
    return false;
};

// GET /api/admin/master-events
export const listMasterEvents = async (req, res) => {
    try {
        if (!(await guardFeature(req, res))) return;
        let query = supabaseAdmin.from("master_events").select("*").order("created_at", { ascending: false });
        if (!isSuperAdmin(req.user)) query = query.eq("created_by", req.user.id);
        const { data, error } = await query;
        if (isMissingSchema(error)) return res.json({ success: true, masters: [], ready: false });
        if (error) throw error;
        const masters = data || [];
        const events = await subEventsOf(masters.map((m) => m.id));
        res.json({ success: true, ready: true, masters: masters.map((m) => withSubEvents(m, events)) });
    } catch (err) {
        console.error("LIST MASTER EVENTS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load master events" });
    }
};

// GET /api/admin/master-events/:id
export const getMasterEvent = async (req, res) => {
    try {
        if (!(await guardFeature(req, res))) return;
        const master = await findMaster(req.params.id);
        if (!master || !(await canManageMaster(req.user, master))) {
            return res.status(404).json({ success: false, message: "Master event not found" });
        }
        const events = await subEventsOf([master.id]);
        res.json({ success: true, master: withSubEvents(master, events) });
    } catch (err) {
        console.error("GET MASTER EVENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the master event" });
    }
};

// POST /api/admin/master-events
export const createMasterEvent = async (req, res) => {
    try {
        if (!(await guardFeature(req, res))) return;
        const { fields, error: fieldError } = await readFields(req.body, { creating: true });
        if (fieldError) return res.status(400).json({ success: false, message: fieldError });
        if (await nameTaken(fields.name)) return res.status(409).json({ success: false, message: NAME_TAKEN });
        const { data, error } = await supabaseAdmin
            .from("master_events")
            .insert({ ...fields, created_by: req.user.id })
            .select("*")
            .single();
        if (isMissingSchema(error)) return res.status(NOT_READY.status).json(NOT_READY.body);
        if (error) throw error;
        await invalidateEventCaches();
        res.json({ success: true, master: withSubEvents(data, []) });
    } catch (err) {
        console.error("CREATE MASTER EVENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to create the master event" });
    }
};

// PUT /api/admin/master-events/:id
export const updateMasterEvent = async (req, res) => {
    try {
        if (!(await guardFeature(req, res))) return;
        const master = await findMaster(req.params.id);
        if (!master || !(await canManageMaster(req.user, master))) {
            return res.status(404).json({ success: false, message: "Master event not found" });
        }
        const { fields, error: fieldError } = await readFields(req.body, { creating: false });
        if (fieldError) return res.status(400).json({ success: false, message: fieldError });
        if (fields.name && (await nameTaken(fields.name, master.id))) return res.status(409).json({ success: false, message: NAME_TAKEN });
        const { data, error } = await supabaseAdmin
            .from("master_events")
            .update({ ...fields, updated_at: new Date().toISOString() })
            .eq("id", master.id)
            .select("*")
            .single();
        if (error) throw error;
        await invalidateEventCaches();
        const events = await subEventsOf([master.id]);
        res.json({ success: true, master: withSubEvents(data, events) });
    } catch (err) {
        console.error("UPDATE MASTER EVENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the master event" });
    }
};

// DELETE /api/admin/master-events/:id
// Refused while it still has sub-events: those are real events with players.
export const deleteMasterEvent = async (req, res) => {
    try {
        if (!(await guardFeature(req, res))) return;
        const master = await findMaster(req.params.id);
        if (!master || !(await canManageMaster(req.user, master))) {
            return res.status(404).json({ success: false, message: "Master event not found" });
        }
        const { count, error: countError } = await supabaseAdmin
            .from("events")
            .select("id", { count: "exact", head: true })
            .eq("master_event_id", master.id);
        if (countError) throw countError;
        if (count > 0) {
            return res.status(409).json({
                success: false,
                sub_events_count: count,
                message: `This master event still has ${count} sub-event${count === 1 ? "" : "s"}. Delete them or move them out first.`,
            });
        }
        const { error } = await supabaseAdmin.from("master_events").delete().eq("id", master.id);
        if (error) {
            // A sub-event was added between the count and the delete.
            if (error.code === "23503") return res.status(409).json({ success: false, message: "This master event has sub-events. Refresh and try again." });
            throw error;
        }
        await invalidateEventCaches();
        res.json({ success: true, message: "Master event deleted" });
    } catch (err) {
        console.error("DELETE MASTER EVENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to delete the master event" });
    }
};

// The same columns as the public events list (publicController), so the cards look the same.
const PUBLIC_SUB_EVENT_COLUMNS = "id, public_id, name, sport, location, venue, start_date, end_date, start_time, banner_url, categories, created_at";

// GET /api/public/master-events/:id
export const getPublicMasterEvent = async (req, res) => {
    try {
        const master = await findMaster(req.params.id, MASTER_PUBLIC_COLUMNS);
        if (!master) return res.status(404).json({ success: false, message: "Event not found" });
        const { data, error } = await supabaseAdmin
            .from("events")
            .select(PUBLIC_SUB_EVENT_COLUMNS)
            .eq("master_event_id", master.id)
            .order("start_date", { ascending: true });
        if (error) throw error;
        const events = (data || []).map((event) => {
            const { id: _internal, ...rest } = event;
            const publicId = getPublicEventId(event);
            return { ...rest, id: publicId, public_id: publicId };
        });
        res.json({ success: true, master: publicMaster(master), events });
    } catch (err) {
        console.error("PUBLIC MASTER EVENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the event" });
    }
};
