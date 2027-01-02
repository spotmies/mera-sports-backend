import QRCode from 'qrcode';
import { supabaseAdmin } from "../config/supabaseClient.js";
import { checkCanCreateEvent, recordEventCreated } from "../utils/adminSubscription.js";
import { cacheGet, cacheSet, cacheDel } from "../config/redisClient.js";
import { getPublicEventId, resolveEventByIdentifier, resolveEventIdByIdentifier } from "../utils/eventResolver.js";
import { PAYMENT_GATEWAYS, PAYMENT_SETTING_FIELDS, acceptsManual, normalizePaymentGateway } from "../utils/paymentGateway.js";
import { invalidateEventAccessCache } from "../middleware/eventAccess.js";
import { isCategoryDeadlinePassed } from "../utils/registrationWindow.js";
import { uploadBase64 } from "../utils/uploadHelper.js";
import { normalizePageOptions } from "../utils/eventPageOptions.js";
import { INACTIVE_STATUS_FILTER, allCategoriesFree, isActiveRegistrationStatus, tallyRegistrationEntries } from "../utils/registrationRules.js";
import { loadCommunities, normalizeCommunityIds, normalizeInstituteNames, normalizeRestrictionMessage, resolveCommunityNames, validateCommunityIds } from "../utils/communityRestriction.js";
import { findMaster, isMissingSchema, publicMaster, resolveMasterChoice } from "../utils/masterEvents.js";
import { MULTI_SPORT_VALUE, baseCategoryId, categoriesError, changeError, isMultiSport, normalizeSports, withSportNames } from "../utils/sportScope.js";

/**
 * Invalidate all event-related caches. Call after any event write so public
 * reads (list + detail) don't serve stale data.
 */
export const invalidateEventCaches = async () => {
    await Promise.all([
        cacheDel("public:events:list"),
        cacheDel("event:detail:*"),
    ]);
};

const sanitizeSearch = (s) =>
    typeof s === 'string' ? s.replace(/[(),;"'\\%_]/g, '').trim().slice(0, 100) : '';

// Supports both numeric (bigint) and UUID event IDs as used throughout the DB.
const normalizeEventId = (id) => {
    if (id === null || id === undefined || String(id).trim() === '') return null;
    const parsed = Number(id);
    return Number.isNaN(parsed) ? id : parsed;
};

const isUuid = (str) => {
    if (!str || typeof str !== 'string') return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str.trim());
};

const getAssignedEventIdsForAdmin = async (adminId) => {
    if (!adminId) return [];
    try {
        const { data, error } = await supabaseAdmin
            .from('event_admin_assignments')
            .select('event_id')
            .eq('admin_id', adminId);

        if (error) {
            if (error.code === '42P01') return [];
            throw error;
        }

        return (data || []).map((row) => row.event_id).filter((eventId) => eventId !== null && eventId !== undefined);
    } catch (err) {
        console.error('getAssignedEventIdsForAdmin error:', err?.message || err);
        return [];
    }
};

// ── Which fields a create/edit request may set ───────────────────────────────
// Everything else in the body (created_by, qr_code, public_id, assigned_by…)
// is ignored. Before this, both handlers wrote whatever the client sent.
// events.cancellation_last_date: a "YYYY-MM-DD" day, or null for none.
const dayOrNull = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || "").slice(0, 10)) ? String(value).slice(0, 10) : null);

const EVENT_EDITABLE_FIELDS = [
    "name", "sport", "location", "venue", "start_date", "end_date", "start_time",
    "banner_image", "document_file", "document_url", "document_description", "is_document_required",
    "rules_and_regulations", "rules_pdf_file", "sponsors", "categories", "pincode", "state", "city",
    "google_map_link", "show_slots", "event_format_type",
    // allowed_community_names is input-only: new group names the admin typed,
    // turned into apartments ids below and never written to events.
    "community_restrictions_enabled", "allowed_community_ids", "allowed_community_names", "allowed_institute_names", "community_restriction_message",
    // Organiser's note shown to players in a pop-up while they register.
    "registration_message",
    // Limit every player to one category of the event (registrationRules.js).
    "single_category_only",
    // Count age groups in the event's year instead of the registration year (registrationRules.eventAgeYear).
    "age_by_event_year",
    "cancellation_last_date",
    // Coaches / institutes may ask to cancel, and what is kept back (utils/entryRefunds.js).
    "institute_cancel_enabled", "cancel_deduction_percent",
    // Players must accept rules_and_regulations to register (utils/rulesAcceptance.js).
    "rules_acceptance_required",
    // Yes/no settings: T-shirt, address, description, amenities, prize money,
    // organised by (utils/eventPageOptions.js).
    "page_options",
];
// Cleans the two refund settings in place. Returns a 400 message, or null.
const applyRefundSettings = (fields) => {
    if (Object.prototype.hasOwnProperty.call(fields, "institute_cancel_enabled")) {
        fields.institute_cancel_enabled = fields.institute_cancel_enabled === true;
    }
    if (Object.prototype.hasOwnProperty.call(fields, "cancel_deduction_percent")) {
        const percent = Number(fields.cancel_deduction_percent || 0);
        if (!(percent >= 0 && percent <= 100)) return "The refund deduction must be between 0 and 100 percent.";
        fields.cancel_deduction_percent = percent;
    }
    return null;
};

// Who runs an event and its lifecycle status are the superadmin's call.
const SUPERADMIN_ONLY_EVENT_FIELDS = ["assigned_admin_ids", "assigned_to", "status"];

const pickEventFields = (body, { superadmin, includePayment }) => {
    const allowed = [
        ...EVENT_EDITABLE_FIELDS,
        ...(superadmin ? SUPERADMIN_ONLY_EVENT_FIELDS : []),
        ...(includePayment ? PAYMENT_SETTING_FIELDS : []),
    ];
    const picked = {};
    for (const field of allowed) {
        if (Object.prototype.hasOwnProperty.call(body || {}, field)) picked[field] = body[field];
    }
    return picked;
};

// Cleans fields.page_options in place and uploads a new organiser logo.
// Returns an error message to send as a 400, or null.
const applyPageOptions = async (fields) => {
    if (!Object.prototype.hasOwnProperty.call(fields, "page_options")) return null;
    const { value, error } = normalizePageOptions(fields.page_options);
    if (error) return error;
    if (value?.organiser?.logo?.startsWith("data:")) {
        const url = await uploadBase64(value.organiser.logo, "event-assets", "organisers");
        if (!url) return "The organiser logo could not be uploaded. Please try again.";
        value.organiser.logo = url;
    }
    fields.page_options = value;
    return null;
};

// Normalises community-restriction fields in-place on `fields` (a picked create
// or update payload). Returns an error message to send as a 400, or null.
// `current` is the stored event, needed on update when only one of the two
// fields was sent. Turning the restriction off also clears the list, so the
// event is open to everyone again and no stale ids linger.
const applyCommunityRestriction = async (fields, current = null) => {
    const has = (key) => Object.prototype.hasOwnProperty.call(fields, key);
    const hasEnabled = has("community_restrictions_enabled");
    const hasIds = has("allowed_community_ids");
    const hasNames = has("allowed_community_names");
    const hasMessage = has("community_restriction_message");
    const hasInstitutes = has("allowed_institute_names");
    // The player-facing message stands on its own: it is saved whether or not an
    // allow-list restriction is on.
    if (hasMessage) fields.community_restriction_message = normalizeRestrictionMessage(fields.community_restriction_message);
    if (!hasEnabled && !hasIds && !hasNames && !hasInstitutes) return null;

    const enabled = hasEnabled
        ? fields.community_restrictions_enabled === true
        : current?.community_restrictions_enabled === true;
    const newNames = hasNames ? fields.allowed_community_names : [];
    delete fields.allowed_community_names;

    if (!enabled) {
        fields.community_restrictions_enabled = false;
        fields.allowed_community_ids = [];
        // allowed_institute_names is only written when the request sent it, so
        // turning a restriction off never needs that column to exist.
        return null;
    }

    const requested = normalizeCommunityIds([
        ...(hasIds ? (fields.allowed_community_ids || []) : (current?.allowed_community_ids || [])),
        ...(await resolveCommunityNames(newNames)),
    ]);
    // Ids that no longer exist are dropped rather than saved.
    const { ids } = await validateCommunityIds(requested);
    const institutes = normalizeInstituteNames(hasInstitutes ? fields.allowed_institute_names : current?.allowed_institute_names);
    if (ids.length === 0 && institutes.length === 0) {
        return "Select at least one community or institute, or turn off Community Restrictions";
    }
    fields.allowed_institute_names = institutes;
    fields.community_restrictions_enabled = true;
    fields.allowed_community_ids = ids;
    return null;
};

const loadAssignedAdminsForEvent = async (eventId) => {
    const normalizedId = normalizeEventId(eventId);
    if (normalizedId === null) return [];
    try {
        const { data, error } = await supabaseAdmin
            .from('event_admin_assignments')
            .select(`
                admin_id,
                assigned_by,
                created_at,
                users:admin_id ( id, name, email )
            `)
            .eq('event_id', normalizedId)
            .order('created_at', { ascending: true });

        if (error) {
            if (error.code === '42P01') return [];
            throw error;
        }

        return (data || []).map((row) => ({
            id: row.admin_id,
            name: row.users?.name || null,
            email: row.users?.email || null,
            assigned_by: row.assigned_by || null,
            assigned_at: row.created_at || null,
        }));
    } catch (err) {
        console.error('loadAssignedAdminsForEvent error:', err?.message || err);
        return [];
    }
};

const syncEventAdminAssignments = async (eventId, adminIds, assignedBy) => {
    const normalizedEventId = normalizeEventId(eventId);
    const uniqueAdminIds = Array.from(new Set((adminIds || []).filter(Boolean)));

    const { error: deleteError } = await supabaseAdmin
        .from('event_admin_assignments')
        .delete()
        .eq('event_id', normalizedEventId);

    if (deleteError) {
        if (deleteError.code === '42P01') return;
        throw deleteError;
    }

    if (uniqueAdminIds.length === 0) return;

    const rows = uniqueAdminIds.map((adminId) => ({
        event_id: normalizedEventId,
        admin_id: adminId,
        assigned_by: assignedBy || null,
    }));

    const { error: insertError } = await supabaseAdmin
        .from('event_admin_assignments')
        .upsert(rows, { onConflict: 'event_id,admin_id', ignoreDuplicates: true });

    if (insertError) {
        if (insertError.code === '42P01') return;
        throw insertError;
    }
    await invalidateEventAccessCache("*", normalizedEventId);
};

// GET /api/events/list
export const listEvents = async (req, res) => {
    try {
        const { created_by, admin_id, page, limit, search, when, today, with_sports } = req.query;
        let query = supabaseAdmin.from('events').select('*', { count: 'exact' }).order('start_date', { ascending: false });

        // with_sports=1: also return every sport used by these events, whatever
        // the page, so the admin's sport filter is complete.
        let sportsQuery = with_sports ? supabaseAdmin.from('events').select('sport, sports') : null;

        if (created_by) {
            query = query.eq('created_by', created_by);
            sportsQuery = sportsQuery?.eq('created_by', created_by);
        }
        if (admin_id) {
            const multiAssignedEventIds = await getAssignedEventIdsForAdmin(admin_id);
            const orParts = [`assigned_to.eq.${admin_id}`];

            if (multiAssignedEventIds.length > 0) {
                orParts.push(`id.in.(${multiAssignedEventIds.join(',')})`);
            }

            query = query.or(orParts.join(','));
            sportsQuery = sportsQuery?.or(orParts.join(','));
        }

        if (search) {
            const safe = sanitizeSearch(search);
            if (safe) query = query.ilike('name', `%${safe}%`);
        }

        // Optional split by date so the admin Events page can page PAST events
        // on the server and fetch the (few) upcoming/ongoing ones separately.
        // An event is past when its last day (end_date, else start_date) is
        // before `today` — the same date-only rule the admin UI uses. `today` is
        // sent by the client (YYYY-MM-DD) so both sides agree on the day.
        if ((when === 'past' || when === 'upcoming') && /^\d{4}-\d{2}-\d{2}$/.test(String(today || ''))) {
            query = when === 'past'
                ? query.or(`end_date.lt.${today},and(end_date.is.null,start_date.lt.${today})`)
                : query.or(`end_date.gte.${today},and(end_date.is.null,start_date.gte.${today})`);
        }

        if (page && limit) {
            const pageNum = parseInt(page, 10);
            const limitNum = parseInt(limit, 10);
            const from = (pageNum - 1) * limitNum;
            const to = from + limitNum - 1;
            query = query.range(from, to);
        }

        const { data, count, error } = await query;
        if (error) throw error;

        // Registration numbers via the shared rule (active category entries,
        // rejected separately), so this list agrees with the event page and the
        // registrations list. The `event_registrations(count)` embed counted
        // every row, rejected included — 184 here vs 183 on the event page.
        const eventIds = (data || []).map((e) => e.id);
        const rowsByEvent = new Map(eventIds.map((id) => [id, []]));
        for (let i = 0; i < eventIds.length; i += 100) {
            const ids = eventIds.slice(i, i + 100);
            for (let from = 0; ; from += 1000) {
                const { data: regs, error: regErr } = await supabaseAdmin
                    .from("event_registrations")
                    .select("event_id, status, team_id, categories")
                    .in("event_id", ids)
                    .order("id", { ascending: true })
                    .range(from, from + 999);
                if (regErr) throw regErr;
                for (const r of regs || []) rowsByEvent.get(r.event_id)?.push(r);
                if (!regs || regs.length < 1000) break;
            }
        }

        // Names for the "Sub-event of …" badge. Never fails the list.
        const masterNames = new Map();
        const masterIds = [...new Set((data || []).map((e) => e.master_event_id).filter((v) => v !== null && v !== undefined))];
        if (masterIds.length > 0) {
            const { data: masters, error: mastersError } = await supabaseAdmin
                .from("master_events").select("id, name").in("id", masterIds);
            if (mastersError) console.error("Event master names error:", mastersError);
            for (const m of masters || []) masterNames.set(String(m.id), m.name);
        }

        const events = (data || []).map((event) => {
            const masterName = masterNames.get(String(event.master_event_id));
            const tally = tallyRegistrationEntries(rowsByEvent.get(event.id) || []);
            return {
                ...event,
                public_id: getPublicEventId(event),
                // Same shape the admin pages already read, now the active count.
                event_registrations: [{ count: tally.active }],
                registrations_count: tally.active,
                rejected_registrations_count: tally.rejected,
                ...(masterName ? { master_event_name: masterName } : {}),
            };
        });

        let sports;
        if (sportsQuery) {
            const { data: rows, error: sportsError } = await sportsQuery;
            // Only the filter needs this: never fail the events list for it.
            if (sportsError) console.error("Event sports list error:", sportsError);
            else {
                const names = (rows || []).flatMap((e) =>
                    Array.isArray(e.sports) && e.sports.length ? e.sports.map((s) => s?.sport) : [e.sport]);
                sports = [...new Set(names.map((n) => String(n || '').trim()).filter((n) => n && n !== MULTI_SPORT_VALUE))];
            }
        }
        res.json({ success: true, events, total_count: count, ...(sports ? { sports } : {}) });
    } catch (err) {
        console.error("Fetch Events Error:", err);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

// GET /api/events/:id
export const getEventDetails = async (req, res) => {
    try {
        const { id } = req.params;

        // Cache-aside: full event detail (incl. counts) cached 60s. Writes call
        // invalidateEventCaches(); registrations also invalidate (see below).
        const cacheKey = `event:detail:${id}`;
        const cachedEvent = await cacheGet(cacheKey);
        if (cachedEvent) return res.json({ success: true, event: cachedEvent });

        const eventData = await resolveEventByIdentifier(id, '*');
        if (!eventData) return res.status(404).json({ success: false, message: "Event not found" });
        eventData.public_id = getPublicEventId(eventData);
        const internalEventId = eventData.id;
        // A sub-event links back to its master event page.
        if (eventData.master_event_id !== null && eventData.master_event_id !== undefined) {
            try {
                eventData.master_event = publicMaster(await findMaster(eventData.master_event_id));
            } catch (masterErr) {
                console.error("EVENT DETAIL MASTER LOOKUP ERROR:", masterErr?.message || masterErr);
            }
        }

        // assigned admins, news and registration stats are independent of each
        // other — fetch them in one parallel batch instead of 3 sequential calls.
        const [assignedAdmins, { data: newsData }, { data: regStats }] = await Promise.all([
            loadAssignedAdminsForEvent(internalEventId),
            supabaseAdmin.from('event_news').select('*').eq('event_id', internalEventId).order('created_at', { ascending: false }),
            // Every row: tallyRegistrationEntries splits active from rejected.
            supabaseAdmin.from("event_registrations").select("categories, status, team_id, player_id").eq("event_id", internalEventId),
        ]);

        if (assignedAdmins.length > 0) { 
            eventData.assigned_admins = assignedAdmins;
            eventData.assigned_admin_ids = assignedAdmins.map((admin) => admin.id);
            eventData.assigned_user = {
                id: assignedAdmins[0].id,
                name: assignedAdmins[0].name,
                email: assignedAdmins[0].email,
            };
        } else if (eventData.assigned_to) {
            const { data: assignedUser } = await supabaseAdmin.from('users').select('id, name, email').eq('id', eventData.assigned_to).single();
            if (assignedUser) {
                eventData.assigned_user = assignedUser;
                eventData.assigned_admins = [assignedUser];
                eventData.assigned_admin_ids = [assignedUser.id];
            }
        } else {
            eventData.assigned_admins = [];
            eventData.assigned_admin_ids = [];
        }

        eventData.news = newsData || [];

        // Community restriction: expose ids + names so the admin form can show
        // the saved selection and the player page can name the communities.
        // Events from before the feature have neither column — normalise them.
        eventData.community_restrictions_enabled = eventData.community_restrictions_enabled === true;
        eventData.allowed_community_ids = normalizeCommunityIds(eventData.allowed_community_ids);
        eventData.community_restriction_message = eventData.community_restriction_message || null;
        eventData.registration_message = eventData.registration_message || null;
        eventData.page_options = eventData.page_options || null;
        // Events from before the column existed read as "off".
        eventData.single_category_only = eventData.single_category_only === true;
        eventData.age_by_event_year = eventData.age_by_event_year === true;
        eventData.rules_acceptance_required = eventData.rules_acceptance_required === true;
        if (dayOrNull(eventData.cancellation_last_date)) eventData.cancellation_last_date = dayOrNull(eventData.cancellation_last_date);
        else delete eventData.cancellation_last_date;
        eventData.allowed_institute_names = normalizeInstituteNames(eventData.allowed_institute_names);
        try {
            eventData.allowed_communities = eventData.community_restrictions_enabled
                ? await loadCommunities(eventData.allowed_community_ids)
                : [];
        } catch (communityErr) {
            console.error('loadCommunities error:', communityErr?.message || communityErr);
            eventData.allowed_communities = [];
        }

        // Stats — counted by tallyRegistrationEntries, the one rule every screen
        // uses: active category entries (Doubles/Team = distinct teams), with
        // rejected/cancelled reported separately. regStats holds every row.
        const tally = tallyRegistrationEntries(regStats || []);
        eventData.registration_counts = tally.byCategory;
        // A "registration" is a category entry, not a row: one player entering two
        // categories has registered twice, pays two fees and occupies two slots.
        eventData.total_registrations_count = tally.active;
        // Rejected/cancelled entries — shown beside the total so it reconciles
        // with lists that include them ("183 active · 1 rejected" = 184).
        eventData.rejected_registrations_count = tally.rejected;
        // Distinct people, for callers that need headcount rather than entries.
        eventData.total_players_count = new Set(
            (regStats || []).filter(r => isActiveRegistrationStatus(r.status)).map(r => r.player_id).filter(Boolean)
        ).size;
        // Active registration rows. The admin hub gates the "Delete Event" button
        // on this — see the matching guard in deleteEvent().
        eventData.all_registrations_count = (regStats || []).filter(r => isActiveRegistrationStatus(r.status)).length;

        await cacheSet(cacheKey, eventData, 60); // 60s TTL
        res.json({ success: true, event: eventData });
    } catch (err) {
        console.error("Fetch Event Error:", err);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

// POST /api/events/create
export const createEvent = async (req, res) => {
    try {
        const {
            name,
            sport,
            start_date,
            banner_image,
            document_file,
            document_url,
            sponsors,
            assigned_admin_ids,
            assigned_to,
            // Pulled out of `rest` so the raw data: URL cannot overwrite the
            // uploaded file's URL when `...rest` is spread into the insert.
            payment_qr_image: paymentQrInput,
            payment_gateway: paymentGatewayInput,
            ...rest
        } = req.body;
        // A multi-sport event sends a `sports` list instead of one sport.
        const wantsSeveralSports = Array.isArray(req.body.sports) && req.body.sports.length > 0;
        if (!name || (!sport && !wantsSeveralSports) || !start_date) return res.status(400).json({ message: "Missing required fields" });
        // Subscription (SP-037): an admin needs an active plan with an event slot left.
        const subscriptionBlock = await checkCanCreateEvent(req.user);
        if (subscriptionBlock) return res.status(subscriptionBlock.status).json({ message: subscriptionBlock.message, code: subscriptionBlock.code });
        // Sub-event of a master event: only when the form names one.
        const masterChoice = await resolveMasterChoice(req.user, req.body, null);
        if (masterChoice.status) return res.status(masterChoice.status).json({ message: masterChoice.message, code: "MASTER_EVENT_REFUSED" });
        let severalSports = null;
        if (wantsSeveralSports) {
            const { sports, error: sportsError } = normalizeSports(req.body.sports);
            const problem = sportsError || categoriesError(sports, req.body.categories);
            if (problem) return res.status(400).json({ message: problem, code: "MULTI_SPORT_INVALID" });
            // Each sport has its own format, so the event has none (the column refuses "").
            severalSports = { sport: MULTI_SPORT_VALUE, event_format_type: null, sports, categories: withSportNames(req.body.categories, sports) };
        }

        const payment_gateway = paymentGatewayInput ?? "manual";
        if (!PAYMENT_GATEWAYS.includes(payment_gateway)) {
            return res.status(400).json({ message: "Please choose a valid payment method" });
        }
        // A free event (every category at ₹0) takes no payment, so there is no QR to upload.
        if (acceptsManual(payment_gateway) && !paymentQrInput && !allCategoriesFree(rest.categories)) {
            return res.status(400).json({ message: "A payment QR image is required when QR payment is enabled" });
        }

        const created_by = req.user.id;
        const isSuperAdmin = req.user?.role === 'superadmin';
        // Only a superadmin assigns admins; anyone else's choice is ignored.
        const normalizedAssignedAdminIds = !isSuperAdmin ? [] : Array.isArray(assigned_admin_ids)
            ? Array.from(new Set(assigned_admin_ids.filter(isUuid)))
            : (assigned_to && isUuid(assigned_to) ? [assigned_to] : []);
        const primaryAssignedAdminId = normalizedAssignedAdminIds[0] || null;

        const banner_url = await uploadBase64(banner_image, 'event-assets', 'banners');
        // Only upload document if document_file is provided (frontend sends document_file, not document_url)
        const uploadedDocUrl = (document_file && document_file.startsWith('data:'))
            ? await uploadBase64(document_file, 'event-documents', 'docs')
            : (document_url || null);
        const payment_qr_image = await uploadBase64(paymentQrInput, 'event-assets', 'payment-qrs');

        let processedSponsors = [];
        if (sponsors && Array.isArray(sponsors)) {
            processedSponsors = await Promise.all(sponsors.map(async (sp) => {
                const logoUrl = await uploadBase64(sp.logo, 'event-assets', 'sponsors');
                let mediaItems = [];
                if (sp.mediaItems) {
                    mediaItems = await Promise.all(sp.mediaItems.map(async (media) => ({ ...media, url: await uploadBase64(media.url, 'event-assets', 'sponsor-media') })));
                }
                return { ...sp, logo: logoUrl, mediaItems };
            }));
        }

        const pickedFields = pickEventFields(rest, { superadmin: isSuperAdmin, includePayment: true });
        const rules_pdf_url = (pickedFields.rules_pdf_file && String(pickedFields.rules_pdf_file).startsWith('data:'))
            ? await uploadBase64(pickedFields.rules_pdf_file, 'event-documents', 'rules')
            : null;
        delete pickedFields.rules_pdf_file;
        if (Object.prototype.hasOwnProperty.call(pickedFields, "registration_message")) {
            pickedFields.registration_message = normalizeRestrictionMessage(pickedFields.registration_message);
        }
        if (Object.prototype.hasOwnProperty.call(pickedFields, "single_category_only")) {
            pickedFields.single_category_only = pickedFields.single_category_only === true;
        }
        if (Object.prototype.hasOwnProperty.call(pickedFields, "age_by_event_year")) {
            pickedFields.age_by_event_year = pickedFields.age_by_event_year === true;
        }
        if (dayOrNull(pickedFields.cancellation_last_date)) pickedFields.cancellation_last_date = dayOrNull(pickedFields.cancellation_last_date);
        else delete pickedFields.cancellation_last_date;
        if (pickedFields.rules_acceptance_required === true) pickedFields.rules_acceptance_required = true;
        else delete pickedFields.rules_acceptance_required;
        const communityError = await applyCommunityRestriction(pickedFields);
        if (communityError) return res.status(400).json({ message: communityError });
        // Nothing switched on = leave the column alone.
        if (!pickedFields.page_options) delete pickedFields.page_options;
        const pageOptionsError = await applyPageOptions(pickedFields);
        if (pageOptionsError) return res.status(400).json({ message: pageOptionsError });
        const refundError = applyRefundSettings(pickedFields);
        if (refundError) return res.status(400).json({ message: refundError });

        const { data, error } = await supabaseAdmin.from('events').insert({
            name, sport, start_date, created_by,
            banner_url, document_url: uploadedDocUrl, ...(rules_pdf_url ? { rules_pdf_url } : {}), payment_qr_image, payment_gateway,
            sponsors: processedSponsors,
            status: 'upcoming',
            assigned_to: primaryAssignedAdminId,
            assigned_by: primaryAssignedAdminId ? created_by : null,
            // upi_id rides in here: payment settings are open at creation.
            ...pickedFields,
            // Only for multi-sport: a single-sport event never names the `sports` column.
            ...(severalSports || {}),
            // Only for a sub-event: other events never name the column.
            ...(masterChoice.skip ? {} : { master_event_id: masterChoice.value })
        }).select().single();

        if (error) throw error;
        data.public_id = getPublicEventId(data);
        await recordEventCreated(req.user, data);

        // QR Code
        try {
            const routeEventId = getPublicEventId(data);
            const link = `${process.env.FRONTEND_URL || 'http://localhost:8080'}/events/${routeEventId}`;
            const qrDataUrl = await QRCode.toDataURL(link);
            const qrPublicUrl = await uploadBase64(qrDataUrl, 'event-assets', 'qrcodes');
            await supabaseAdmin.from('events').update({ qr_code: qrPublicUrl }).eq('id', data.id);
            data.qr_code = qrPublicUrl;
        } catch (e) { console.error("QR Gen Failed:", e); }

        // Trigger Notifications for Superadmins if an admin created the event
        if (req.user && req.user.role === 'admin') {
            try {
                // Fetch the admin's name
                let adminName = 'An Admin';
                const { data: adminData } = await supabaseAdmin.from('users').select('name').eq('id', req.user.id).single();
                if (adminData && adminData.name) {
                    adminName = adminData.name;
                }

                // Fetch all active superadmins
                const { data: superadmins, error: fetchError } = await supabaseAdmin
                    .from('users')
                    .select('id')
                    .eq('role', 'superadmin');

                if (!fetchError && superadmins && superadmins.length > 0) {
                    // Format the inserted array based on the table schema
                    const notificationInserts = superadmins.map(sa => ({
                        user_id: sa.id,
                        title: 'New Event by Admin',
                        message: `${adminName} created the event "${data.name}". Please review and assign access.`,
                        type: 'info',
                        link: `/events/${getPublicEventId(data)}`
                    }));

                    // Insert into the public.notifications table
                    const { error: insertError } = await supabaseAdmin
                        .from('notifications')
                        .insert(notificationInserts);

                    if (insertError) {
                        console.error("Failed to insert notifications:", insertError);
                    }
                }
            } catch (notificationErr) {
                console.error("Critical error inside notification trigger logic:", notificationErr);
            }
        }

        // An admin's own new event is assigned to them here, since creating it grants no access by itself.
        await syncEventAdminAssignments(data.id, isSuperAdmin ? normalizedAssignedAdminIds : [created_by], created_by);
        const assignedAdmins = await loadAssignedAdminsForEvent(data.id);
        data.assigned_admins = assignedAdmins;
        data.assigned_admin_ids = assignedAdmins.map((admin) => admin.id);
        if (assignedAdmins.length > 0) {
            data.assigned_user = {
                id: assignedAdmins[0].id,
                name: assignedAdmins[0].name,
                email: assignedAdmins[0].email,
            };
        }

        await invalidateEventCaches();
        res.json({ success: true, event: data });
    } catch (err) {
        console.error("Create Event Logic Error:", err);
        res.status(500).json({ message: err.message });
    }
};

/**
 * Registrations per category id for one event. A "failed" row is a payment
 * that never completed, and a cancelled one can never become active again, so
 * neither holds a category. Rejected rows do: a super admin can verify one
 * later, and it must still find its category.
 */
const RELEASED_STATUSES = ["failed", "cancelled", "canceled", "refunded"];
const countRegistrationsByCategory = async (eventId) => {
    const counts = {};
    const { data, error } = await supabaseAdmin
        .from("event_registrations")
        .select("categories, status")
        .eq("event_id", eventId);
    if (error) throw error;
    for (const reg of data || []) {
        if (RELEASED_STATUSES.includes(String(reg.status || "").toLowerCase())) continue;
        const cats = Array.isArray(reg.categories) ? reg.categories : reg.categories ? [reg.categories] : [];
        for (const cat of cats) {
            const catId = cat && typeof cat === "object" ? String(cat.id ?? "") : "";
            if (catId) counts[catId] = (counts[catId] || 0) + 1;
        }
    }
    return counts;
};

const categoryLabel = (cat) =>
    [cat?.category || cat?.name || "Category", cat?.gender, cat?.matchType].filter(Boolean).join(" · ");

// What a registered player signed up for. Fee, openings, dates and age stay editable.
const LOCKED_CATEGORY_FIELDS = [
    { label: "category name", read: (c) => c.category },
    { label: "gender", read: (c) => c.gender, known: ["male", "female", "mixed"] },
    { label: "match type", read: (c) => c.matchType || c.match_type, known: ["singles", "doubles", "team"] },
];

/** The first locked field an edit changes, if any. A value the form cannot show may be corrected. */
const changedLockedField = (before, after) => LOCKED_CATEGORY_FIELDS.find(({ read, known }) => {
    const was = String(read(before) ?? "").trim().toLowerCase();
    if (!was || (known && !known.includes(was))) return false;
    return was !== String(read(after) ?? "").trim().toLowerCase();
});

/**
 * Refusal when a save would drop a category that still has registrations, or
 * change what it is (name, gender, match type).
 *
 * Registrations, draws, leagues and matches all point at a category by its id.
 * Dropping the category (deleting it in Edit Event, or a stale edit form that
 * never had it) left those registrations pointing at nothing: the player kept
 * showing as registered and paid, but never appeared in the category's draws.
 * Saves are checked here, server-side, so no client or race can get past it.
 */
export const categoryRemovalRefusal = async (eventId, nextCategories) => {
    const { data: current, error } = await supabaseAdmin
        .from("events").select("categories").eq("id", eventId).maybeSingle();
    if (error) throw error;
    const next = new Map((Array.isArray(nextCategories) ? nextCategories : [])
        .filter((cat) => String(cat?.id ?? "")).map((cat) => [String(cat.id), cat]));
    const saved = (Array.isArray(current?.categories) ? current.categories : [])
        .filter((cat) => cat?.id !== undefined && cat?.id !== null);
    const removed = saved.filter((cat) => !next.has(String(cat.id)));
    const changed = saved
        .map((cat) => ({ cat, field: next.has(String(cat.id)) && changedLockedField(cat, next.get(String(cat.id))) }))
        .filter((c) => c.field);
    if (removed.length === 0 && changed.length === 0) return null;

    const counts = await countRegistrationsByCategory(eventId);
    const locked = changed.find(({ cat }) => counts[String(cat.id)] > 0);
    if (locked) {
        const registrations = counts[String(locked.cat.id)];
        return {
            success: false,
            code: "CATEGORY_LOCKED",
            message: `Cannot change the ${locked.field.label} of "${categoryLabel(locked.cat)}": it has ${registrations} registration${registrations === 1 ? "" : "s"}. `
                + "Add a new category instead, and close registration on this one.",
            categories: [{ id: String(locked.cat.id), label: categoryLabel(locked.cat), registrations }],
        };
    }
    const blocked = removed
        .filter((cat) => counts[String(cat.id)] > 0)
        .map((cat) => ({ id: String(cat.id), label: categoryLabel(cat), registrations: counts[String(cat.id)] }));
    if (blocked.length === 0) return null;

    return {
        success: false,
        code: "CATEGORY_HAS_REGISTRATIONS",
        message: `Cannot remove ${blocked.map((b) => `"${b.label}" (${b.registrations} registration${b.registrations === 1 ? "" : "s"})`).join(", ")}. `
            + "Players are registered in it. Close its registration instead, or move those players to another category first.",
        categories: blocked,
    };
};

// True once anything has been run for the event: a draw, a match or a league / heat.
// From then on the competition format is fixed.
const eventHasStarted = async (eventId) => {
    const checks = await Promise.all([
        supabaseAdmin.from("event_brackets").select("event_id").eq("event_id", eventId).limit(1),
        supabaseAdmin.from("matches").select("event_id").eq("event_id", String(eventId)).limit(1),
        supabaseAdmin.from("leagues").select("event_id").eq("event_id", eventId).limit(1),
    ]);
    for (const r of checks) if (r.error) throw r.error;
    return checks.some((r) => (r.data || []).length > 0);
};

// GET /api/events/:id/category-registrations — { counts: { [categoryId]: n } }
// Lets Edit Event show which categories hold registrations before a delete.
export const getCategoryRegistrationCounts = async (req, res) => {
    try {
        const [counts, started] = await Promise.all([
            countRegistrationsByCategory(req.params.id),
            eventHasStarted(req.params.id),
        ]);
        res.json({ success: true, counts, started });
    } catch (err) {
        console.error("Category registration counts error:", err);
        res.status(500).json({ success: false, message: "Failed to load registration counts" });
    }
};

// PUT /api/events/:id
/**
 * Ids of the categories that hold anything that points at them: registrations,
 * draws, matches or league / heat data. Round keys ("<id>_R2") count for their
 * category.
 */
const loadBusyCategoryIds = async (eventId) => {
    const [registrations, brackets, matches, leagues] = await Promise.all([
        countRegistrationsByCategory(eventId),
        supabaseAdmin.from("event_brackets").select("category, category_id, bracket_data").eq("event_id", eventId),
        supabaseAdmin.from("matches").select("category_id").eq("event_id", String(eventId)),
        supabaseAdmin.from("leagues").select("category_id").eq("event_id", eventId),
    ]);
    const busy = new Set(Object.keys(registrations));
    for (const result of [brackets, matches, leagues]) {
        if (result.error) throw result.error;
        for (const row of result.data || []) {
            for (const key of [row.category_id, row.category, row.bracket_data?.sourceCategoryId]) {
                if (key) busy.add(baseCategoryId(key));
            }
        }
    }
    return busy;
};

/**
 * The extra rules for saving a multi-sport event (utils/sportScope).
 * Adjusts `updates` in place. Returns { status, message, code } to refuse the
 * save, else null. A single-sport event is left exactly as it was.
 */
const applyMultiSportRules = async (eventId, body, updates) => {
    const has = (key) => Object.prototype.hasOwnProperty.call(updates, key);
    const sendsSports = Array.isArray(body?.sports) && body.sports.length > 0;
    if (!sendsSports && !["categories", "sport", "event_format_type"].some(has)) return null;

    // "*" so this works on a database that does not have the `sports` column yet.
    const { data: current, error } = await supabaseAdmin.from("events").select("*").eq("id", eventId).maybeSingle();
    if (error) throw error;
    if (!isMultiSport(current)) {
        return sendsSports
            ? { status: 400, message: "A single-sport event cannot be changed to multi-sport", code: "MULTI_SPORT_INVALID" }
            : null;
    }

    let nextSports = current.sports;
    if (sendsSports) {
        const normalized = normalizeSports(body.sports);
        if (normalized.error) return { status: 400, message: normalized.error, code: "MULTI_SPORT_INVALID" };
        nextSports = normalized.sports;
    }
    // The event-level sport and format are fixed; each sport carries its own.
    delete updates.sport;
    delete updates.event_format_type;

    if (!sendsSports && !has("categories")) return null;
    const nextCategories = has("categories") ? updates.categories : current.categories;
    // Also refuses an old admin page that saves categories without their sport.
    const problem = categoriesError(nextSports, nextCategories);
    if (problem) return { status: 400, message: problem, code: "MULTI_SPORT_INVALID" };

    const refusal = changeError({
        currentSports: current.sports,
        nextSports,
        currentCategories: current.categories,
        nextCategories,
        busyCategoryIds: await loadBusyCategoryIds(eventId),
    });
    if (refusal) return { status: 409, message: refusal, code: "SPORT_HAS_DATA" };

    if (sendsSports) updates.sports = nextSports;
    if (has("categories") || sendsSports) updates.categories = withSportNames(nextCategories, nextSports);
    return null;
};

export const updateEvent = async (req, res) => {
    try {
        const { id } = req.params;
        const isSuperAdmin = req.user?.role === 'superadmin';
        // Only known fields are written. Payment settings are fixed at creation
        // and, like admin assignment, only a superadmin may change them; for
        // anyone else they are dropped rather than rejected, because older edit
        // forms send them back unchanged.
        const updates = pickEventFields(req.body, { superadmin: isSuperAdmin, includePayment: isSuperAdmin });
        let assignedAdminIdsInput;

        if (updates.hasOwnProperty('registration_message')) {
            updates.registration_message = normalizeRestrictionMessage(updates.registration_message);
        }
        if (updates.hasOwnProperty('single_category_only')) {
            updates.single_category_only = updates.single_category_only === true;
        }
        if (updates.hasOwnProperty('age_by_event_year')) {
            updates.age_by_event_year = updates.age_by_event_year === true;
        }
        if (updates.hasOwnProperty('rules_acceptance_required')) {
            updates.rules_acceptance_required = updates.rules_acceptance_required === true;
        }
        if (updates.hasOwnProperty('cancellation_last_date')) {
            updates.cancellation_last_date = dayOrNull(updates.cancellation_last_date);
        }
        if (updates.hasOwnProperty('event_format_type')) {
            const { data: cur, error: curErr } = await supabaseAdmin.from('events').select('event_format_type').eq('id', id).maybeSingle();
            if (curErr) throw curErr;
            const before = cur?.event_format_type || null;
            const after = updates.event_format_type || null;
            if (cur && before !== after && await eventHasStarted(id)) {
                return res.status(409).json({
                    success: false,
                    code: "FORMAT_LOCKED",
                    message: "The competition format cannot be changed: draws, matches or leagues have already been created for this event.",
                });
            }
        }
        const sportsRefusal = await applyMultiSportRules(id, req.body, updates);
        if (sportsRefusal) {
            const { status, ...body } = sportsRefusal;
            return res.status(status).json({ success: false, ...body });
        }
        // Master event: only when the form names one (a missing field changes nothing).
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'master_event_id')) {
            const { data: cur, error: curErr } = await supabaseAdmin.from('events').select('master_event_id').eq('id', id).maybeSingle();
            if (curErr && !isMissingSchema(curErr)) throw curErr;
            if (curErr) {
                // Before the migration: nothing can belong to a master yet.
                if (req.body.master_event_id) return res.status(503).json({ success: false, message: "Master events need a database update first." });
            } else {
                const choice = await resolveMasterChoice(req.user, req.body, cur?.master_event_id ?? null);
                if (choice.status) return res.status(choice.status).json({ success: false, message: choice.message, code: "MASTER_EVENT_REFUSED" });
                if (!choice.skip) updates.master_event_id = choice.value;
            }
        }

        const touchesCommunity = ['community_restrictions_enabled', 'allowed_community_ids', 'allowed_community_names', 'allowed_institute_names'].some((k) => updates.hasOwnProperty(k));
        let currentCommunity = null;
        if (touchesCommunity && !(updates.hasOwnProperty('community_restrictions_enabled') && updates.hasOwnProperty('allowed_community_ids'))) {
            const { data: cur } = await supabaseAdmin.from('events').select('*').eq('id', id).maybeSingle();
            currentCommunity = cur;
        }
        const communityError = await applyCommunityRestriction(updates, currentCommunity);
        if (communityError) return res.status(400).json({ message: communityError });
        const pageOptionsError = await applyPageOptions(updates);
        if (pageOptionsError) return res.status(400).json({ message: pageOptionsError });
        const refundError = applyRefundSettings(updates);
        if (refundError) return res.status(400).json({ message: refundError });

        if (isSuperAdmin && (updates.hasOwnProperty('payment_gateway') || updates.hasOwnProperty('payment_qr_image'))) {
            if (updates.hasOwnProperty('payment_gateway') && !PAYMENT_GATEWAYS.includes(updates.payment_gateway)) {
                return res.status(400).json({ message: "Please choose a valid payment method" });
            }
            const { data: current, error: currentError } = await supabaseAdmin
                .from('events').select('payment_gateway, payment_qr_image, categories').eq('id', id).maybeSingle();
            if (currentError) throw currentError;
            const nextGateway = normalizePaymentGateway(
                updates.hasOwnProperty('payment_gateway') ? updates.payment_gateway : current?.payment_gateway
            );
            const nextQr = updates.hasOwnProperty('payment_qr_image') ? updates.payment_qr_image : current?.payment_qr_image;
            const nextCategories = updates.hasOwnProperty('categories') ? updates.categories : current?.categories;
            if (acceptsManual(nextGateway) && !nextQr && !allCategoriesFree(nextCategories)) {
                return res.status(400).json({ message: "A payment QR image is required when QR payment is enabled" });
            }
        }

        if (updates.banner_image) {
            updates.banner_url = await uploadBase64(updates.banner_image, 'event-assets', 'banners');
            delete updates.banner_image;
        }
        if (updates.payment_qr_image?.startsWith('data:')) {
            updates.payment_qr_image = await uploadBase64(updates.payment_qr_image, 'event-assets', 'payment-qrs');
        }
        // Rules PDF: a new file uploads, null removes it, absent leaves it alone.
        if (updates.rules_pdf_file !== undefined) {
            if (updates.rules_pdf_file && String(updates.rules_pdf_file).startsWith('data:')) {
                updates.rules_pdf_url = await uploadBase64(updates.rules_pdf_file, 'event-documents', 'rules');
            } else if (updates.rules_pdf_file === null) {
                updates.rules_pdf_url = null;
            }
            delete updates.rules_pdf_file;
        }
        // Handle document_file upload (only if provided and is base64)
        if (updates.document_file !== undefined) {
            if (updates.document_file && updates.document_file.startsWith('data:')) {
                // Upload new document
                updates.document_url = await uploadBase64(updates.document_file, 'event-documents', 'docs');
            } else if (updates.document_file === null) {
                // Explicitly remove document
                updates.document_url = null;
            }
            // Always remove document_file from updates as it's not a DB column
            delete updates.document_file;
        }

        if (updates.sponsors && Array.isArray(updates.sponsors)) {
            updates.sponsors = await Promise.all(updates.sponsors.map(async (sp) => {
                const logo = await uploadBase64(sp.logo, 'event-assets', 'sponsors');
                const mediaItems = sp.mediaItems ? await Promise.all(sp.mediaItems.map(async m => ({ ...m, url: await uploadBase64(m.url, 'event-assets', 'sponsor-media') }))) : [];
                return { ...sp, logo, mediaItems };
            }));
        }

        // Only real columns — `registration_deadline` was in this list but does
        // not exist on `events`, so an empty value from a client would have set
        // a key that fails the UPDATE with 42703.
        ['start_date', 'end_date'].forEach(f => { if (updates[f] === "") updates[f] = null; });
        delete updates.id; delete updates.created_at; delete updates.created_by;

        if (updates.hasOwnProperty('assigned_admin_ids')) {
            assignedAdminIdsInput = Array.isArray(updates.assigned_admin_ids)
                ? Array.from(new Set(updates.assigned_admin_ids.filter(isUuid)))
                : [];
            updates.assigned_to = assignedAdminIdsInput[0] || null;
            delete updates.assigned_admin_ids;
        } else if (updates.hasOwnProperty('assigned_to')) {
            assignedAdminIdsInput = updates.assigned_to && isUuid(updates.assigned_to)
                ? [updates.assigned_to]
                : [];
        }

        // Track who assigned the event
        if ((updates.hasOwnProperty('assigned_to') || assignedAdminIdsInput !== undefined) && req.user && req.user.id) {
            updates.assigned_by = req.user.id;
        }

        // document_file is already handled above (uploaded and converted to document_url, then deleted)
        delete updates.data; // Also remove potential junk

        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ message: "Nothing in this request can be changed by you" });
        }

        if (updates.hasOwnProperty('categories')) {
            const refusal = await categoryRemovalRefusal(id, updates.categories);
            if (refusal) return res.status(409).json(refusal);
        }

        const { data, error } = await supabaseAdmin.from('events').update(updates).eq('id', id).select().single();
        if (error) throw error;
        data.public_id = getPublicEventId(data);

        if (assignedAdminIdsInput !== undefined) {
            await syncEventAdminAssignments(id, assignedAdminIdsInput, req.user?.id);
        }

        const assignedAdmins = await loadAssignedAdminsForEvent(id);
        data.assigned_admins = assignedAdmins;
        data.assigned_admin_ids = assignedAdmins.map((admin) => admin.id);
        if (assignedAdmins.length > 0) {
            data.assigned_user = {
                id: assignedAdmins[0].id,
                name: assignedAdmins[0].name,
                email: assignedAdmins[0].email,
            };
        }

        await invalidateEventCaches();
        res.json({ success: true, event: data });
    } catch (err) {
        console.error("Update Event Error:", err);
        res.status(500).json({ message: err.message });
    }
};

// PATCH /api/events/:id/categories/:categoryId/registration
/**
 * Open or close ONE category's registration by hand.
 *
 * The admin card only offers this on the category's final day — the point is to
 * stop entries at 2pm instead of at midnight. The server is deliberately more
 * lenient than that: it refuses only once the deadline has actually passed.
 *
 * The reason is the day boundary. "Is the deadline today?" is a different
 * question in IST than in UTC for five and a half hours every night, and the
 * server has no business overruling the organiser's own clock on a call this
 * small. What it must prevent is the one destructive case — re-opening a
 * category whose deadline is behind us, which would let entries in after the
 * cut-off with nothing to close them again.
 *
 * Writes the whole `categories` array back because it is a single jsonb column.
 * Re-reading it inside the request keeps a concurrent edit to a *different*
 * category from being clobbered by a stale copy held in some admin's browser.
 */
export const setCategoryRegistrationStatus = async (req, res) => {
    try {
        const { id, categoryId } = req.params;
        const { closed } = req.body;

        if (typeof closed !== "boolean") {
            return res.status(400).json({ success: false, message: "`closed` must be true or false" });
        }

        // `events` has no registration_deadline column — the event-level date is
        // `end_date`, and the authoritative deadline is per-category
        // (`lastDateToRegister`). Selecting the non-existent column made Postgres
        // reject the whole query with 42703.
        const event = await resolveEventByIdentifier(id, "id, categories, end_date");
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });

        const categories = Array.isArray(event.categories) ? event.categories : [];
        const targetIndex = categories.findIndex(
            (cat) => cat && typeof cat === "object" && String(cat.id ?? "") === String(categoryId)
        );
        if (targetIndex === -1) {
            return res.status(404).json({ success: false, message: "Category not found on this event" });
        }

        const target = categories[targetIndex];
        const fallbackDeadline = event.end_date;

        // Re-opening a lapsed category is the one thing this endpoint must not do.
        // Closing one is always allowed — it only ever tightens access.
        if (!closed && isCategoryDeadlinePassed(target, fallbackDeadline)) {
            return res.status(400).json({
                success: false,
                message: "Registration for this category has already ended. Extend its last date to re-open it.",
            });
        }

        const updatedCategories = categories.map((cat, index) =>
            index === targetIndex
                ? {
                    ...cat,
                    registrationClosed: closed,
                    // Kept for support questions of the "when did entries stop?"
                    // kind — the flag alone cannot answer them.
                    registrationClosedAt: closed ? new Date().toISOString() : null,
                    registrationClosedBy: closed ? (req.user?.id || null) : null,
                }
                : cat
        );

        const { data, error } = await supabaseAdmin
            .from("events")
            .update({ categories: updatedCategories })
            .eq("id", event.id)
            .select("id, categories")
            .single();
        if (error) throw error;

        await invalidateEventCaches();
        res.json({ success: true, categories: data.categories });
    } catch (err) {
        console.error("Set Category Registration Status Error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
};

// DELETE /api/events/:id
export const deleteEvent = async (req, res) => {
    try {
        const { id } = req.params;

        // An event with active registrations must never be deleted — the cascade
        // below would wipe the players' entries and their payment linkage with no
        // recovery path. Cancelled and rejected entries do not block it. The admin
        // UI disables the button, but the 60s event cache can hand out a stale
        // count and the endpoint is reachable directly, so this is the
        // authoritative check.
        const { count: registrationCount, error: countError } = await supabaseAdmin
            .from('event_registrations')
            .select('id', { count: 'exact', head: true })
            .eq('event_id', id)
            .or(`status.is.null,status.not.in.${INACTIVE_STATUS_FILTER}`);
        if (countError) throw countError;

        if (registrationCount > 0) {
            return res.status(409).json({
                success: false,
                registrations_count: registrationCount,
                message: `Cannot delete this event — ${registrationCount} active registration${registrationCount === 1 ? '' : 's'}. Cancel or reject ${registrationCount === 1 ? 'it' : 'them'} first.`,
            });
        }

        await supabaseAdmin.from('event_news').delete().eq('event_id', id);
        await supabaseAdmin.from('event_brackets').delete().eq('event_id', id);
        const { error } = await supabaseAdmin.from('events').delete().eq('id', id);
        if (error) throw error;
        await invalidateEventCaches();
        res.json({ success: true, message: "Event deleted" });
    } catch (err) {
        console.error("Delete Event Error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/events/:id/brackets
/**
 * Human label for every category id on an event, keyed by id.
 *
 * `event_brackets.category` is a join key, not a display string: for the numeric
 * ids the event form creates it deliberately holds the **id** (see
 * utils/categoryKeys.js). Handing that column straight to the public page is what
 * put "1785388790049" in the category tabs. Resolving the label here — from the
 * event's own `categories` jsonb — fixes rows that were already written, because
 * nothing about the stored row has to change.
 *
 * The label format matches what the public league view builds for the same
 * categories, so a player sees one naming convention across both pages.
 */
const buildCategoryLabelMap = (categories) => {
    const map = new Map();
    if (!Array.isArray(categories)) return map;

    categories.forEach((cat) => {
        if (!cat || typeof cat !== "object") return;

        const catId = cat.id ?? cat.category_id ?? cat._id;
        if (catId === undefined || catId === null) return;

        const rawName = String(
            cat.category || cat.name || cat.rawName || cat.category_name || cat.categoryName || ""
        ).trim();
        const base = rawName || String(catId);
        const gender = cat.gender || cat.Gender || null;
        const matchType = cat.match_type || cat.matchType || cat.match_type_name || null;

        let label = base;
        if (gender && matchType) label = `${base} (${gender}) - ${matchType}`;
        else if (gender) label = `${base} (${gender})`;
        else if (matchType) label = `${base} - ${matchType}`;

        map.set(String(catId), label);
    });

    return map;
};

/**
 * Display label for one `event_brackets.category` value.
 *
 * Falls back to the stored value whenever it cannot be resolved, so a legacy row
 * that already holds a label keeps showing it. Round-scoped keys ("<id>_R2") are
 * resolved off their base id and labelled with the round, since those rows exist
 * for every pool/league round past the first.
 */
const resolveBracketCategoryLabel = (categoryKey, labelMap) => {
    const key = String(categoryKey ?? "").trim();
    if (!key) return key;

    const direct = labelMap.get(key);
    if (direct) return direct;

    const roundMatch = key.match(/^(.*?)_(?:R|HR)(\d+)$/i);
    if (roundMatch) {
        const baseLabel = labelMap.get(roundMatch[1]);
        if (baseLabel) return `${baseLabel} - Round ${roundMatch[2]}`;
    }

    // Unresolvable — most likely a label-keyed legacy row, which is already
    // readable as-is.
    return key;
};

export const getEventBrackets = async (req, res) => {
    try {
        const eventIdQuery = await resolveEventIdByIdentifier(req.params.id);
        if (!eventIdQuery) {
            return res.status(404).json({ success: false, message: "Event not found", brackets: [] });
        }

        const { data: eventRow } = await supabaseAdmin
            .from('events')
            .select('categories')
            .eq('id', eventIdQuery)
            .maybeSingle();
        const categoryLabels = buildCategoryLabelMap(eventRow?.categories);
        const sportOfCategory = new Map(
            (Array.isArray(eventRow?.categories) ? eventRow.categories : [])
                .filter((c) => c && c.sportKey)
                .map((c) => [String(c.id), c.sportKey]),
        );

        const { data, error } = await supabaseAdmin
            .from('event_brackets')
            .select('id, event_id, category, round_name, draw_type, draw_data, pdf_url, created_at, mode, bracket_data, published')
            .eq('event_id', eventIdQuery)
            .neq('round_name', 'LEAGUE_PLACEHOLDER') // Exclude placeholder brackets for league matches
            .order('category', { ascending: true })
            .order('round_name', { ascending: true })
            .order('created_at', { ascending: true });

        if (error) {
            console.error("Supabase error fetching brackets:", error);
            throw error;
        }

        // Filter out placeholder brackets only
        // For now, show all brackets except LEAGUE_PLACEHOLDER
        // Published filtering can be added later if needed, but for now show all to debug
        const visibleBrackets = (data || []).filter(bracket => {
            // Exclude LEAGUE_PLACEHOLDER brackets (already filtered in query, but double-check)
            if (bracket.round_name === 'LEAGUE_PLACEHOLDER') {
                return false;
            }
            // Include all other brackets (we'll filter by published status later if needed)
            return true;
        });

        // Filter by published status:
        // - League/pool-converted brackets (createdFrom === "league" or "pool") are always included
        //   because the admin explicitly initiates conversion for public display.
        // - Media draws require explicit publishing.
        // - Regular brackets: include if published is true or null (backward compat); exclude if explicitly false.
        const publishedBrackets = visibleBrackets.filter(bracket => {
            // NOTE: league/pool-converted BRACKET rows used to be exempt from the
            // published check here, on the reasoning that converting one is itself an
            // act of publishing. But getPublicMatches grants no such exemption — it
            // gates every row on getPublishedBracketIds — so the two endpoints
            // disagreed about what "published" means for exactly those brackets.
            //
            // The visible result: unpublishing a converted draw hid its scores and
            // left the draw itself on the public site. Admins pressed Unpublish and
            // nothing appeared to happen. `published` is now authoritative in both
            // places, so publish shows the draw AND its results, and unpublish hides
            // both.
            //
            // Include if published is true, or if published field doesn't exist
            // (backward compatibility). If explicitly false, exclude it.
            if (bracket.published === false) {
                return false;
            }

            // Validate bracket data integrity: BRACKET mode must have at least one round
            // with matches to be considered valid. This prevents exposing empty/incomplete
            // brackets that were initialized but never populated.
            if (bracket.mode === 'BRACKET') {
                const bd = bracket.bracket_data || bracket.draw_data;
                if (!bd) return false;
                const rounds = bd.rounds;
                if (!Array.isArray(rounds) || rounds.length === 0) return false;
                // At least one round must have at least one match
                const hasMatches = rounds.some(r => Array.isArray(r.matches) && r.matches.length > 0);
                if (!hasMatches) return false;
            }

            return true;
        });

        // Format brackets - return visible brackets (frontend will handle additional filtering for display)
        const formattedBrackets = publishedBrackets.map(bracket => {
            const mode = bracket.mode || null;
            const fullBracketData = bracket.bracket_data || null;

            // Prefer full bracket_data for BRACKET mode; otherwise fall back to legacy draw_data
            let drawType = bracket.draw_type || (mode === "BRACKET" ? "bracket" : "image");
            let drawData = bracket.draw_data || {};

            if (mode === "BRACKET" && fullBracketData) {
                drawType = "bracket";
                drawData = fullBracketData;
            }

            const categoryKey = bracket.category || 'Unknown';

            return {
                id: bracket.id,
                event_id: bracket.event_id,
                category: categoryKey,
                // Display-only companion to `category`. The key itself stays
                // untouched: it is what the frontend selects and routes on, and
                // what every bracket lookup joins against.
                category_label: resolveBracketCategoryLabel(categoryKey, categoryLabels),
                // Multi-sport events: which sport's draw this is.
                ...(sportOfCategory.has(baseCategoryId(categoryKey)) ? { sport_key: sportOfCategory.get(baseCategoryId(categoryKey)) } : {}),
                round_name: bracket.round_name || 'Round 1',
                draw_type: drawType,
                draw_data: drawData,
                pdf_url: bracket.pdf_url || null,
                created_at: bracket.created_at,
                mode,
                bracket_data: fullBracketData,
                published: bracket.published // Explicitly return published status (useful for frontend debugging)
            };
        });


        res.json({ success: true, brackets: formattedBrackets });
    } catch (err) {
        console.error("GET EVENT BRACKETS ERROR:", err);
        res.status(500).json({ success: false, message: err.message, brackets: [] });
    }
};

// GET /api/events/:id/sponsors
export const getEventSponsors = async (req, res) => {
    try {
        const event = await resolveEventByIdentifier(req.params.id, 'sponsors');
        if (!event) return res.status(404).json({ success: false, sponsors: [] });
        res.json({ success: true, sponsors: event?.sponsors || [] });
    } catch (err) { res.status(500).json({ message: err.message }); }
};
