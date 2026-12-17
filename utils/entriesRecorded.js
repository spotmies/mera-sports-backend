/**
 * What follows once entries are written, by whichever path (online, QR, cart):
 *   - a category pushed over its openings is reported to the organiser (a
 *     payment already taken is never refused, so this can happen when the last
 *     places go while someone is paying)
 *   - a player already in a category before this payment (two checkouts open at
 *     once, or an online order paid after a QR entry) is reported too, so the
 *     organiser can cancel the extra entry and refund it
 *   - the same categories leave the player's cart
 * Never throws and never delays the registration.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { categoryLabel, categoryParticipants, countCategoryEntries, isTeamMatchType, loadActiveEventEntries, normalizeEventCategories } from "./registrationRules.js";

const categoryIdsOf = (groups) => [...new Set(
    (groups || []).flatMap((g) => (g.categories || []).map((c) => String(c?.id ?? ""))).filter(Boolean)
)];

const flagOverLimit = async (eventId, categoryIds, registrationNo) => {
    const { data: event, error } = await supabaseAdmin.from("events").select("*").eq("id", eventId).maybeSingle();
    if (error || !event?.assigned_to) return;
    const limited = normalizeEventCategories(event).filter((c) => c.openings && categoryIds.includes(String(c.id)));
    if (limited.length === 0) return;
    const active = await loadActiveEventEntries(event);
    for (const cat of limited) {
        const taken = countCategoryEntries(active, cat);
        if (taken <= cat.openings) continue;
        await createNotification(
            event.assigned_to,
            "Category over its limit",
            `${event.name}: "${categoryLabel(cat)}" now has ${taken} entries for ${cat.openings} places (latest registration ${registrationNo}). Keep it, or cancel it and refund.`,
            "warning",
            `/events/${event.id}?tab=transactions`
        );
    }
};

// The duplicate check ran when the order was made; a paid order is recorded
// whatever it finds, so a second place in the same category is only noticed here.
const flagDuplicates = async (eventId, userId, registrationNo) => {
    const { data: event, error } = await supabaseAdmin.from("events").select("*").eq("id", eventId).maybeSingle();
    if (error || !event) return;
    const all = await loadActiveEventEntries(event);
    const mine = all.filter((e) => e.registrationNo === registrationNo);
    const others = all.filter((e) => e.registrationNo !== registrationNo);
    if (mine.length === 0 || others.length === 0) return;

    const seen = new Set();
    for (const e of mine) {
        const entry = e.entry && typeof e.entry === "object" ? e.entry : null;
        if (!entry?.id || seen.has(String(entry.id))) continue;
        const cat = { id: entry.id, name: entry.name, gender: entry.gender, matchType: entry.matchType };
        const holders = categoryParticipants(others, [cat]).get(String(cat.id));
        const people = [String(userId), ...(isTeamMatchType(entry.matchType) ? e.teamUserIds : [])];
        if (!people.some((id) => holders.has(String(id)))) continue;
        seen.add(String(entry.id));
        console.warn(`[duplicate entry] event ${eventId}, registration ${registrationNo}, category ${cat.id}`);
        if (!event.assigned_to) continue;
        await createNotification(
            event.assigned_to,
            "Duplicate entry",
            `${event.name}: registration ${registrationNo} puts a player in "${categoryLabel(cat)}" who already had a place there. Keep it, or cancel the extra entry and refund it.`,
            "warning",
            `/events/${event.id}?tab=transactions`
        );
    }
};

const clearCart = async (userId, eventId, categoryIds) => {
    const { error } = await supabaseAdmin
        .from("cart_items").delete()
        .eq("user_id", userId).eq("event_id", eventId).in("category_id", categoryIds);
    // Missing table (migration not run yet) is nothing to clear.
    if (error && !["42P01", "PGRST205"].includes(error.code)) console.warn("Cart clean-up failed:", error.message);
};

export const afterEntriesRecorded = async ({ userId, eventId, groups, registrationNo }) => {
    try {
        const ids = categoryIdsOf(groups);
        if (ids.length === 0) return;
        await Promise.allSettled([
            flagOverLimit(eventId, ids, registrationNo),
            flagDuplicates(eventId, userId, registrationNo),
            clearCart(userId, eventId, ids),
        ]);
    } catch (err) {
        console.warn("After-registration checks failed:", err?.message || err);
    }
};
