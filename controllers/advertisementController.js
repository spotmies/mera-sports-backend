import { supabaseAdmin } from "../config/supabaseClient.js";
import { uploadBase64 } from "../utils/uploadHelper.js";

// What the public site may read. user_id and the other admin-only columns stay out.
const BASE_COLUMNS =
    "id, title, image_url, mobile_image_url, placement, link_url, is_active, brand_name, sport, cta_text, starts_on, ends_on, created_at";
// Directory profiles also carry an area and a short description (migration 202612221100).
const PUBLIC_COLUMNS = `${BASE_COLUMNS}, area, description`;

// Ads are ordered by the admin's position (sort_order), then newest first. If the
// sort_order column has not been added yet, fall back to newest first so the
// site keeps working.
// An ad made while running the backend on someone's own computer stores a file
// address that starts with http://localhost:5000. Every other computer, and the
// live site, can't open that. The file itself is in the shared bucket, so swap
// the start of the address for this server's own file address when sending ads out.
const LOCAL_FILE_START = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(?=\/api\/files\/)/i;
const fixFileUrl = (url) => {
    const base = (process.env.FILE_BASE_URL || "").replace(/\/+$/, "");
    return base && typeof url === "string" ? url.replace(LOCAL_FILE_START, base) : url;
};
const withUsableImages = (ad) => ({
    ...ad, image_url: fixFileUrl(ad.image_url), mobile_image_url: fixFileUrl(ad.mobile_image_url),
});

const readInOrder = async (build) => {
    const result = await build(true);
    if (result.error && /sort_order/i.test(result.error.message || "")) return build(false);
    return result;
};
const applyOrder = (query, byPosition) =>
    // `id` last: ads saved in one batch share a timestamp, and without a final
    // tie-break the database may return them in a different order each time.
    (byPosition ? query.order("sort_order", { ascending: true }) : query)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true });

// Today in India (the site's dates are Indian dates), as YYYY-MM-DD.
const todayIst = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const cleanText = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    return text ? text : null;
};

// Every slot the admin can choose (same values as sports-admin-hub/src/lib/adPlacements.ts),
// and the optional inputs each one uses. Anything else is rejected, never silently moved to "general".
const SLOT_INPUTS = {
    "home-presenting": ["cta"],
    "below-hero": ["sport"],
    "between-sections": ["sport"],
    general: ["cta"],
    "events-banner": ["cta"],
    "above-footer": [],
    "tournament-header": ["sport"],
    "tournament-presented": [],
    "tournament-offer": ["cta"],
    "registration-credit": [],
    "confirmation-offer": ["cta"],
    "match-header": ["sport", "cta"],
    "match-offer": ["cta"],
    "venue-offer": ["cta"],
    "directory-profile": ["sport", "area", "description", "cta"],
};

// Slots where only one ad may be ON: switching one ON switches the others of that slot OFF.
// (The same list is in sports-admin-hub/src/lib/adPlacements.ts as `singleActive`.)
const SINGLE_ACTIVE_SLOTS = new Set(["events-banner"]);

/** Keeps one ad ON in a single-active slot by switching the slot's other ads OFF. */
const keepOnlyOneOn = async (slot, keepId) => {
    if (!SINGLE_ACTIVE_SLOTS.has(slot)) return;
    const { error } = await supabaseAdmin.from("advertisements")
        .update({ is_active: false }).eq("placement", slot).neq("id", keepId).eq("is_active", true);
    if (error) throw error;
};

/** The slot a request names: "" or missing = general, the older "between" = between-sections. Null if unknown. */
const readPlacement = (value) => {
    const raw = typeof value === "string" ? value.trim() : "";
    const slot = raw === "between" ? "between-sections" : raw || "general";
    return Object.prototype.hasOwnProperty.call(SLOT_INPUTS, slot) ? slot : null;
};

/** Reads the branding fields of a create/update request. Returns { error } or { fields }. */
const readBrandingFields = (body, slot) => {
    const uses = SLOT_INPUTS[slot] || [];
    const startsOn = cleanText(body.startsOn);
    const endsOn = cleanText(body.endsOn);
    if ((startsOn && !ISO_DATE.test(startsOn)) || (endsOn && !ISO_DATE.test(endsOn))) {
        return { error: "Dates must be valid dates" };
    }
    if (startsOn && endsOn && endsOn < startsOn) {
        return { error: "End date cannot be before the start date" };
    }
    return {
        fields: {
            brand_name: cleanText(body.brandName),
            // An input the slot does not use is cleared, so a value typed under another
            // slot cannot stay behind (a stray sport would hide the ad on other sports' pages).
            sport: uses.includes("sport") ? cleanText(body.sport) : null,
            cta_text: uses.includes("cta") ? cleanText(body.ctaText) : null,
            starts_on: startsOn,
            ends_on: endsOn,
            // Only a directory profile has these; other slots never write them.
            ...(slot === "directory-profile" ? { area: cleanText(body.area), description: cleanText(body.description) } : {}),
        },
    };
};

export const getAdvertisements = async (req, res) => {
    try {
        // The player site asks for scope=public: only ads that are switched on and
        // inside their dates, no paging. The admin page reads everything, paged.
        if (req.query.scope === "public") {
            const readPublic = (columns) => readInOrder((byPosition) =>
                applyOrder(
                    supabaseAdmin.from("advertisements").select(columns).eq("is_active", true),
                    byPosition
                )
            );
            let { data, error } = await readPublic(PUBLIC_COLUMNS);
            // Until the directory migration is run, the site keeps working without the two new columns.
            if (error && /\b(area|description)\b/i.test(error.message || "")) ({ data, error } = await readPublic(BASE_COLUMNS));
            if (error) throw error;
            const today = todayIst();
            const live = (data || []).filter(
                (ad) => (!ad.starts_on || ad.starts_on <= today) && (!ad.ends_on || ad.ends_on >= today)
            );
            return res.json({ success: true, advertisements: live.map(withUsableImages), total_count: live.length });
        }

        const { page, limit } = req.query;
        const { page: pageNum, limit: limitNum } = { page: parseInt(page, 10), limit: parseInt(limit, 10) };
        const { data, count, error } = await readInOrder((byPosition) => {
            let query = applyOrder(supabaseAdmin.from("advertisements").select("*", { count: 'exact' }), byPosition);
            if (page && limit) {
                const from = (pageNum - 1) * limitNum;
                query = query.range(from, from + limitNum - 1);
            }
            return query;
        });
        if (error) throw error;
        res.json({ success: true, advertisements: (data || []).map(withUsableImages), total_count: count });
    } catch (err) { res.status(500).json({ message: "Failed to fetch advertisements" }); }
};

export const createAdvertisement = async (req, res) => {
    try {
        const { title, image, mobileImage, linkUrl, isActive } = req.body;
        if (!title || !image) return res.status(400).json({ message: "Missing required fields" });

        const slotName = readPlacement(req.body.placement);
        if (!slotName) return res.status(400).json({ message: "Choose a valid placement" });

        const branding = readBrandingFields(req.body, slotName);
        if (branding.error) return res.status(400).json({ message: branding.error });

        const imageUrl = await uploadBase64(image, 'event-assets', 'ads');
        const mobileImageUrl = mobileImage ? await uploadBase64(mobileImage, 'event-assets', 'ads') : null;
        // A new ad goes to the end of its slot.
        const { data: last } = await supabaseAdmin.from("advertisements")
            .select("sort_order").eq("placement", slotName).order("sort_order", { ascending: false }).limit(1);
        const nextOrder = last && last.length ? (last[0].sort_order || 0) + 1 : 0;
        const { data, error } = await supabaseAdmin.from("advertisements")
            .insert({
                sort_order: nextOrder,
                user_id: req.user.id, title, image_url: imageUrl, mobile_image_url: mobileImageUrl,
                placement: slotName, link_url: linkUrl || null, is_active: isActive,
                ...branding.fields,
            })
            .select().single();

        if (error) throw error;
        if (data.is_active) await keepOnlyOneOn(slotName, data.id);
        res.json({ success: true, advertisement: data });
    } catch (err) { res.status(500).json({ message: "Failed to create advertisement" }); }
};

export const updateAdvertisement = async (req, res) => {
    try {
        const { id } = req.params;
        const { title, image, mobileImage, linkUrl, isActive } = req.body;
        if (!title) return res.status(400).json({ message: "Title is required" });

        const slotName = readPlacement(req.body.placement);
        if (!slotName) return res.status(400).json({ message: "Choose a valid placement" });

        const branding = readBrandingFields(req.body, slotName);
        if (branding.error) return res.status(400).json({ message: branding.error });

        const imageUrl = await uploadBase64(image, 'event-assets', 'ads'); // uploadBase64 handles if it's not base64
        const mobileImageUrl = mobileImage ? await uploadBase64(mobileImage, 'event-assets', 'ads') : null;

        // An ad moved to another slot goes to the end of that slot (it keeps its place if the slot is unchanged).
        const { data: current } = await supabaseAdmin.from("advertisements").select("placement").eq("id", id).maybeSingle();
        const wasIn = current ? readPlacement(current.placement) : null;
        let order = {};
        if (current && wasIn !== slotName) {
            const { data: last } = await supabaseAdmin.from("advertisements")
                .select("sort_order").eq("placement", slotName).order("sort_order", { ascending: false }).limit(1);
            order = { sort_order: last && last.length ? (last[0].sort_order || 0) + 1 : 0 };
        }

        const save = (extra) => supabaseAdmin.from("advertisements")
            .update({
                title, image_url: imageUrl, mobile_image_url: mobileImageUrl, link_url: linkUrl || null,
                is_active: isActive, placement: slotName,
                ...branding.fields, ...order, ...extra,
            })
            .eq("id", id).select().single();
        // Leaving the directory clears its two extra inputs. If the directory migration has
        // not been run, those columns do not exist, so save without clearing them.
        let { data, error } = await save(slotName === "directory-profile" ? {} : { area: null, description: null });
        if (error && /\b(area|description)\b/i.test(error.message || "")) ({ data, error } = await save({}));

        if (error) throw error;
        if (data.is_active) await keepOnlyOneOn(slotName, data.id);
        res.json({ success: true, advertisement: data });
    } catch (err) { res.status(500).json({ message: "Failed to update advertisement" }); }
};

export const deleteAdvertisement = async (req, res) => {
    try {
        const { error } = await supabaseAdmin.from("advertisements").delete().eq("id", req.params.id);
        if (error) throw error;
        res.json({ success: true, message: "Advertisement deleted" });
    } catch (err) { res.status(500).json({ message: "Failed to delete advertisement" }); }
};

export const toggleAdvertisement = async (req, res) => {
    try {
        const { isActive } = req.body;
        const { data, error } = await supabaseAdmin.from("advertisements").update({ is_active: isActive }).eq("id", req.params.id).select().single();
        if (error) throw error;
        if (data.is_active) await keepOnlyOneOn(readPlacement(data.placement), data.id);
        res.json({ success: true, advertisement: data });
    } catch (err) { res.status(500).json({ message: "Failed to update status" }); }
};

// Saves the order of the ads in one slot: ids come in the order they should show.
export const reorderAdvertisements = async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200 || ids.some((id) => typeof id !== "string")) {
            return res.status(400).json({ message: "A list of advertisement ids is required" });
        }
        const results = await Promise.all(
            ids.map((id, index) => supabaseAdmin.from("advertisements").update({ sort_order: index }).eq("id", id))
        );
        const failed = results.find((r) => r.error);
        if (failed) throw failed.error;
        res.json({ success: true });
    } catch (err) { res.status(500).json({ message: "Failed to save the order" }); }
};
