import { supabaseAdmin } from "../config/supabaseClient.js";
import { uploadBase64 } from "../utils/uploadHelper.js";

// What the public site may read. user_id and the other admin-only columns stay out.
const PUBLIC_COLUMNS =
    "id, title, image_url, mobile_image_url, placement, link_url, is_active, brand_name, sport, cta_text, starts_on, ends_on, created_at";

// Today in India (the site's dates are Indian dates), as YYYY-MM-DD.
const todayIst = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const cleanText = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    return text ? text : null;
};

/** Reads the branding fields of a create/update request. Returns { error } or { fields }. */
const readBrandingFields = (body) => {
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
            sport: cleanText(body.sport),
            cta_text: cleanText(body.ctaText),
            starts_on: startsOn,
            ends_on: endsOn,
        },
    };
};

export const getAdvertisements = async (req, res) => {
    try {
        // The player site asks for scope=public: only ads that are switched on and
        // inside their dates, no paging. The admin page reads everything, paged.
        if (req.query.scope === "public") {
            const { data, error } = await supabaseAdmin
                .from("advertisements")
                .select(PUBLIC_COLUMNS)
                .eq("is_active", true)
                .order("created_at", { ascending: false });
            if (error) throw error;
            const today = todayIst();
            const live = (data || []).filter(
                (ad) => (!ad.starts_on || ad.starts_on <= today) && (!ad.ends_on || ad.ends_on >= today)
            );
            return res.json({ success: true, advertisements: live, total_count: live.length });
        }

        const { page, limit } = req.query;
        let query = supabaseAdmin.from("advertisements").select("*", { count: 'exact' }).order("created_at", { ascending: false });

        if (page && limit) {
            const pageNum = parseInt(page, 10);
            const limitNum = parseInt(limit, 10);
            const from = (pageNum - 1) * limitNum;
            const to = from + limitNum - 1;
            query = query.range(from, to);
        }

        const { data, count, error } = await query;
        if (error) throw error;
        res.json({ success: true, advertisements: data, total_count: count });
    } catch (err) { res.status(500).json({ message: "Failed to fetch advertisements" }); }
};

export const createAdvertisement = async (req, res) => {
    try {
        const { title, image, mobileImage, linkUrl, isActive, placement } = req.body;
        if (!title || !image) return res.status(400).json({ message: "Missing required fields" });

        const branding = readBrandingFields(req.body);
        if (branding.error) return res.status(400).json({ message: branding.error });

        const imageUrl = await uploadBase64(image, 'event-assets', 'ads');
        const mobileImageUrl = mobileImage ? await uploadBase64(mobileImage, 'event-assets', 'ads') : null;
        const { data, error } = await supabaseAdmin.from("advertisements")
            .insert({
                user_id: req.user.id, title, image_url: imageUrl, mobile_image_url: mobileImageUrl,
                placement: placement || 'general', link_url: linkUrl || null, is_active: isActive,
                ...branding.fields,
            })
            .select().single();

        if (error) throw error;
        res.json({ success: true, advertisement: data });
    } catch (err) { res.status(500).json({ message: "Failed to create advertisement" }); }
};

export const updateAdvertisement = async (req, res) => {
    try {
        const { id } = req.params;
        const { title, image, mobileImage, linkUrl, isActive, placement } = req.body;
        if (!title) return res.status(400).json({ message: "Title is required" });

        const branding = readBrandingFields(req.body);
        if (branding.error) return res.status(400).json({ message: branding.error });

        const imageUrl = await uploadBase64(image, 'event-assets', 'ads'); // uploadBase64 handles if it's not base64
        const mobileImageUrl = mobileImage ? await uploadBase64(mobileImage, 'event-assets', 'ads') : null;
        const { data, error } = await supabaseAdmin.from("advertisements")
            .update({
                title, image_url: imageUrl, mobile_image_url: mobileImageUrl, link_url: linkUrl || null,
                is_active: isActive, placement: placement || 'general',
                ...branding.fields,
            })
            .eq("id", id).select().single();

        if (error) throw error;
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
        res.json({ success: true, advertisement: data });
    } catch (err) { res.status(500).json({ message: "Failed to update status" }); }
};
