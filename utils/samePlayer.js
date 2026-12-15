/**
 * "Is this person already registered?"
 *
 * A family shares one mobile number, so the number alone says nothing. The same
 * number AND the same name is the same player. Capitals, spaces and
 * punctuation are ignored, so "Ravi  KUMAR" and "ravi kumar" match.
 *
 * Used by the sign-up form, "Add family member" and the bulk upload.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";

/** One player: the mobile with the name. */
export const samePlayerKey = (mobile, name) =>
    `${mobile}|${String(name || "").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "")}`;

/** The name stored on an account row. */
export const nameOfPlayer = (user) =>
    user?.name || `${user?.first_name || ""} ${user?.last_name || ""}`;

/** The player already registered on `mobile` with this name, or null. */
export const findSamePlayer = async (mobile, name) => {
    if (!mobile || !String(name || "").replace(/[^\p{L}\p{M}\p{N}]/gu, "")) return null;
    const { data, error } = await supabaseAdmin
        .from("users")
        .select("id, player_id, name, first_name, last_name, mobile")
        .eq("role", "player")
        .eq("mobile", mobile);
    if (error) throw error;
    const key = samePlayerKey(mobile, name);
    return (data || []).find((u) => samePlayerKey(u.mobile, nameOfPlayer(u)) === key) || null;
};

export const alreadyRegisteredMessage = (name, existing) =>
    `${String(name).trim()} is already registered on this mobile number${existing?.player_id ? ` (Player ID ${existing.player_id})` : ""}. Please sign in instead.`;
