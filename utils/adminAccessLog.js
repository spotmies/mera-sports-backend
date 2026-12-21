import { supabaseAdmin } from "../config/supabaseClient.js";

// Insert-only record of who changed whose admin access. Never blocks the
// action itself: a missing table (migration not run yet) only logs a warning.
export const logAdminAccess = async ({ admin, action, actor, detail = null }) => {
    try {
        const { error } = await supabaseAdmin.from("admin_access_log").insert({
            admin_id: admin?.id || null,
            admin_name: admin?.name || null,
            admin_email: admin?.email || null,
            action,
            actor_id: actor?.id || null,
            actor_name: actor?.name || null,
            detail,
        });
        if (error) console.warn("ADMIN ACCESS LOG:", error.message || error);
    } catch (err) {
        console.warn("ADMIN ACCESS LOG:", err.message || err);
    }
};

export const ACCESS_ACTIONS = [
    "invited", "invite_cancelled", "invite_accepted", "approved", "rejected",
    "revoked", "restored", "role_changed", "permissions_changed", "deleted",
];
