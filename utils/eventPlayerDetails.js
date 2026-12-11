// What an event asks a player for (events.page_options): a T-shirt size, kept
// per player per event in event_tshirt_sizes, and address details, kept on the
// player's profile and so only asked while still empty.
import { supabaseAdmin } from "../config/supabaseClient.js";
import { cleanFlatBuildingWing, cleanTshirtSize } from "./playerProfileFields.js";
import { isCategoryDeadlinePassed } from "./registrationWindow.js";
import { invalidateDashboardCache } from "./dashboardCache.js";

const text = (max) => (value) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max) || null;

export const ADDRESS_DETAILS = {
    flat: { column: "flat_building_wing", label: "Flat number", clean: cleanFlatBuildingWing },
    address: { column: "street", label: "Address", clean: text(250) },
    community: { column: "apartment", label: "Community", clean: text(150) },
    corporate: { column: "corporate_name", label: "Corporate name", clean: text(150) },
    institution: { column: "institution_name", label: "Institution", clean: text(150) },
};

const MISSING_TABLE = ["42P01", "PGRST205"];

export const detailRequirements = (event) => {
    const options = event?.page_options || {};
    const address = options.address?.enabled
        ? Object.keys(ADDRESS_DETAILS)
            .map((key) => ({ key, mode: options.address.fields?.[key] }))
            .filter((f) => f.mode === "optional" || f.mode === "mandatory")
        : [];
    const tshirt = options.tshirtRequired === true;
    return { tshirt, address, any: tshirt || address.length > 0 };
};

/** Sizes can change until the last registration date of any category has passed. */
export const tshirtLocked = (event, now = new Date()) => {
    const categories = Array.isArray(event?.categories) && event.categories.length > 0 ? event.categories : [null];
    return categories.every((cat) => isCategoryDeadlinePassed(cat, event?.end_date, now));
};

const loadSizes = async (eventId, userIds) => {
    const { data, error } = await supabaseAdmin
        .from("event_tshirt_sizes").select("user_id, size").eq("event_id", eventId).in("user_id", userIds);
    if (error) throw error;
    return new Map((data || []).map((r) => [String(r.user_id), r.size]));
};

const loadUser = async (userId) => {
    const { data, error } = await supabaseAdmin.from("users").select("*").eq("id", userId).maybeSingle();
    if (error) throw error;
    return data;
};

/** The requirements of one event with what this player has already given. */
export const loadPlayerDetails = async (event, userId) => {
    const needs = detailRequirements(event);
    if (!needs.any) return { tshirt: null, address: [], missing: [] };
    const user = await loadUser(userId);
    const address = needs.address.map(({ key, mode }) => ({
        key,
        mode,
        label: ADDRESS_DETAILS[key].label,
        value: String(user?.[ADDRESS_DETAILS[key].column] ?? "").trim(),
    }));
    const tshirt = needs.tshirt
        ? { size: (await loadSizes(event.id, [userId])).get(String(userId)) || "", profileSize: user?.tshirt_size || "", locked: tshirtLocked(event) }
        : null;
    const missing = [
        ...(tshirt && !tshirt.size ? ["T-shirt size"] : []),
        ...address.filter((f) => f.mode === "mandatory" && !f.value).map((f) => f.label),
    ];
    return { tshirt, address, missing };
};

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

/** Throws a 400 (DETAILS_REQUIRED) while anything compulsory is missing. */
export const assertPlayerDetails = async (event, userId) => {
    const { missing } = await loadPlayerDetails(event, userId);
    if (missing.length > 0) {
        throw refuse(400, "DETAILS_REQUIRED", `"${event.name}" needs your ${missing.join(", ")}. Add it on the event's registration page.`);
    }
};

/**
 * Saves what was typed on the registration page or the dashboard. Address
 * details are the player's profile fields, so a change here changes the profile;
 * the T-shirt size can be changed until it locks.
 */
export const savePlayerDetails = async (event, userId, body) => {
    const needs = detailRequirements(event);
    if (needs.address.length > 0 && body?.address) {
        const user = await loadUser(userId);
        const updates = {};
        for (const { key, mode } of needs.address) {
            // Only what was typed: a field left as it was is not sent.
            if (body.address[key] === undefined) continue;
            const { column, clean } = ADDRESS_DETAILS[key];
            const value = clean(body.address[key]) || null;
            // A compulsory detail is never blanked.
            if (!value && mode === "mandatory") continue;
            if (String(value ?? "") !== String(user?.[column] ?? "").trim()) updates[column] = value;
        }
        if (Object.keys(updates).length > 0) {
            const { error } = await supabaseAdmin.from("users").update(updates).eq("id", userId);
            if (error) throw error;
            await invalidateDashboardCache(userId);
        }
    }
    const size = needs.tshirt ? cleanTshirtSize(body?.tshirtSize) : null;
    if (size) {
        const current = (await loadSizes(event.id, [userId])).get(String(userId));
        if (size !== current) {
            if (tshirtLocked(event)) throw refuse(409, "TSHIRT_LOCKED", "T-shirt sizes for this event can no longer be changed.");
            const { error } = await supabaseAdmin
                .from("event_tshirt_sizes")
                .upsert({ event_id: event.id, user_id: userId, size, updated_at: new Date().toISOString() }, { onConflict: "event_id,user_id" });
            if (error) throw error;
        }
    }
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const teamPlayers = (row) => {
    const team = row.player_teams;
    let members = team?.members;
    if (typeof members === "string") { try { members = JSON.parse(members); } catch { members = []; } }
    return (Array.isArray(members) ? members : [])
        .map((m) => ({ id: String(m?.id ?? "").trim(), name: m?.name || "Player" }))
        .filter((m) => UUID.test(m.id));
};

/**
 * Admin registration rows with `tshirt_size` and `registration_address` for the
 * events that ask for them. A failure leaves the rows as they are.
 */
export const withPlayerDetails = async (rows) => {
    const list = rows || [];
    try {
        const eventIds = [...new Set(list.map((r) => r.event_id).filter(Boolean))];
        if (eventIds.length === 0) return list;
        const { data: events, error } = await supabaseAdmin.from("events").select("id, page_options").in("id", eventIds);
        if (error) throw error;
        const needs = new Map((events || []).map((e) => [String(e.id), detailRequirements(e)]));
        const asked = list.filter((r) => needs.get(String(r.event_id))?.any);
        if (asked.length === 0) return list;

        const userIds = [...new Set(asked.flatMap((r) => [r.player_id, ...teamPlayers(r).map((m) => m.id)]).filter(Boolean))];
        const users = new Map();
        const sizes = new Map();
        for (let i = 0; i < userIds.length; i += 100) {
            const ids = userIds.slice(i, i + 100);
            const { data, error: userError } = await supabaseAdmin.from("users").select("*").in("id", ids);
            if (userError) throw userError;
            for (const u of data || []) users.set(String(u.id), u);
            const { data: given, error: sizeError } = await supabaseAdmin
                .from("event_tshirt_sizes").select("event_id, user_id, size").in("user_id", ids).in("event_id", [...needs.keys()]);
            if (sizeError && !MISSING_TABLE.includes(sizeError.code)) throw sizeError;
            for (const s of given || []) sizes.set(`${s.event_id}:${s.user_id}`, s.size);
        }

        return list.map((row) => {
            const need = needs.get(String(row.event_id));
            if (!need?.any) return row;
            const sizeOf = (id) => sizes.get(`${row.event_id}:${id}`) || "not given";
            const members = teamPlayers(row);
            const user = users.get(String(row.player_id));
            return {
                ...row,
                ...(need.tshirt
                    ? { tshirt_size: members.length > 0 ? members.map((m) => `${m.name}: ${sizeOf(m.id)}`).join(", ") : sizeOf(row.player_id) }
                    : {}),
                ...(need.address.length > 0
                    ? {
                        registration_address: need.address
                            .map(({ key }) => `${ADDRESS_DETAILS[key].label}: ${String(user?.[ADDRESS_DETAILS[key].column] ?? "").trim() || "not given"}`)
                            .join("; "),
                    }
                    : {}),
            };
        });
    } catch (err) {
        console.warn("Registration details lookup:", err?.message || err);
        return list;
    }
};
