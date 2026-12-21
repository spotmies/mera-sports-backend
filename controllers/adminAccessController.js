import crypto from "crypto";
import bcrypt from "bcryptjs";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { invalidateAdminAuthCache, invalidateAdminPermissionCache } from "../middleware/rbacMiddleware.js";
import { logAdminAccess } from "../utils/adminAccessLog.js";
import { sendAdminInviteEmail } from "../utils/mailer.js";
import { createNotification } from "../services/notificationService.js";

const INVITE_DAYS = 7;
const PERMISSION_KEYS = ["permit", "apartments", "advertisements", "broadcast", "reports", "venue_media", "player_profiles"];
const DEFAULT_PERMISSIONS = { permit: true, apartments: true, advertisements: true, broadcast: true, reports: true };
const PASSWORD_MIN = 6;

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");
const adminAppUrl = () =>
    (process.env.ADMIN_APP_URL || process.env.ADMIN_FRONTEND_URL || "http://localhost:8081").replace(/\/$/, "");
const cleanEmail = (v) => String(v || "").trim().toLowerCase();
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

const pickPermissions = (raw) => {
    if (!raw || typeof raw !== "object") return { ...DEFAULT_PERMISSIONS };
    const out = {};
    for (const key of PERMISSION_KEYS) if (typeof raw[key] === "boolean") out[key] = raw[key];
    return Object.keys(out).length ? { ...DEFAULT_PERMISSIONS, ...out } : { ...DEFAULT_PERMISSIONS };
};

const actorOf = (req) => ({ id: req.user?.id, name: req.user?.name || null });

const actorWithName = async (req) => {
    if (req.user?.name) return actorOf(req);
    const { data } = await supabaseAdmin.from("users").select("name").eq("id", req.user.id).maybeSingle();
    return { id: req.user.id, name: data?.name || null };
};

// POST /api/admin/invite-admin  { name, email, permissions? }
export const inviteAdmin = async (req, res) => {
    try {
        const name = String(req.body?.name || "").trim();
        const email = cleanEmail(req.body?.email);
        if (!name || !email) return res.status(400).json({ success: false, message: "Name and email are required." });
        if (name.length > 100) return res.status(400).json({ success: false, message: "Name must be 100 characters or fewer." });
        if (!isEmail(email)) return res.status(400).json({ success: false, message: "Please enter a valid email address." });

        const { data: existing, error: existingError } = await supabaseAdmin
            .from("users").select("id").ilike("email", email).maybeSingle();
        if (existingError) throw existingError;
        if (existing) return res.status(409).json({ success: false, message: "An account with this email already exists." });

        // One live invitation per email: a new one replaces the old link.
        await supabaseAdmin.from("admin_invitations")
            .update({ cancelled_at: new Date().toISOString() })
            .ilike("email", email).is("used_at", null).is("cancelled_at", null);

        const token = crypto.randomBytes(32).toString("hex");
        const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400000);
        const permissions = pickPermissions(req.body?.permissions);
        const { data: invite, error } = await supabaseAdmin.from("admin_invitations").insert({
            name, email, token_hash: hashToken(token), permissions,
            invited_by: req.user.id, expires_at: expiresAt.toISOString(),
        }).select("id").single();
        if (error) throw error;

        const actor = await actorWithName(req);
        const link = `${adminAppUrl()}/accept-invite?token=${token}`;
        const sent = await sendAdminInviteEmail(email, {
            name, link, invitedBy: actor.name,
            expiresAt: expiresAt.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }),
        });
        await logAdminAccess({ admin: { name, email }, action: "invited", actor, detail: { permissions, emailSent: sent } });
        // The link is returned once so it can be shared on WhatsApp if the email does not arrive.
        res.json({ success: true, inviteId: invite.id, link, emailSent: sent, expiresAt: expiresAt.toISOString() });
    } catch (err) {
        console.error("INVITE ADMIN ERROR:", err);
        const missing = err?.code === "42P01" || err?.code === "PGRST205";
        res.status(500).json({ success: false, message: missing ? "The invitations table is missing. Ask the developer to run 202612211000_admin_access.sql." : "Failed to create the invitation." });
    }
};

// GET /api/admin/admin-invitations
export const listInvitations = async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin.from("admin_invitations")
            .select("id, name, email, permissions, expires_at, used_at, cancelled_at, created_at")
            .order("created_at", { ascending: false }).limit(200);
        if (error) throw error;
        const now = Date.now();
        const invitations = (data || []).map((i) => ({
            ...i,
            status: i.used_at ? "accepted" : i.cancelled_at ? "cancelled" : new Date(i.expires_at).getTime() < now ? "expired" : "pending",
        }));
        res.json({ success: true, invitations });
    } catch (err) {
        if (err?.code === "42P01" || err?.code === "PGRST205") return res.json({ success: true, invitations: [] });
        console.error("LIST INVITATIONS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load invitations." });
    }
};

// DELETE /api/admin/admin-invitations/:id
export const cancelInvitation = async (req, res) => {
    try {
        const { data: invite, error } = await supabaseAdmin.from("admin_invitations")
            .select("id, name, email, used_at, cancelled_at").eq("id", req.params.id).maybeSingle();
        if (error) throw error;
        if (!invite) return res.status(404).json({ success: false, message: "Invitation not found." });
        if (invite.used_at) return res.status(400).json({ success: false, message: "This invitation was already accepted." });
        if (!invite.cancelled_at) {
            await supabaseAdmin.from("admin_invitations").update({ cancelled_at: new Date().toISOString() }).eq("id", invite.id);
            await logAdminAccess({ admin: invite, action: "invite_cancelled", actor: await actorWithName(req) });
        }
        res.json({ success: true });
    } catch (err) {
        console.error("CANCEL INVITATION ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to cancel the invitation." });
    }
};

const loadLiveInvite = async (token) => {
    if (!token || typeof token !== "string" || token.length > 200) return { error: "invalid" };
    const { data: invite, error } = await supabaseAdmin.from("admin_invitations")
        .select("*").eq("token_hash", hashToken(token)).maybeSingle();
    if (error) throw error;
    if (!invite) return { error: "invalid" };
    if (invite.used_at) return { error: "used" };
    if (invite.cancelled_at) return { error: "cancelled" };
    if (new Date(invite.expires_at).getTime() < Date.now()) return { error: "expired" };
    return { invite };
};
const INVITE_MESSAGES = {
    invalid: "This invitation link is not valid.",
    used: "This invitation was already used. Please sign in.",
    cancelled: "This invitation was cancelled. Ask the super admin for a new one.",
    expired: "This invitation has expired. Ask the super admin for a new one.",
};

// GET /api/auth/admin-invite/:token   (public)
export const getInvitePublic = async (req, res) => {
    try {
        const { invite, error } = await loadLiveInvite(req.params.token);
        if (error) return res.status(400).json({ success: false, code: error, message: INVITE_MESSAGES[error] });
        res.json({ success: true, name: invite.name, email: invite.email, expiresAt: invite.expires_at });
    } catch (err) {
        console.error("GET INVITE ERROR:", err);
        res.status(500).json({ success: false, message: "Could not check the invitation." });
    }
};

// POST /api/auth/accept-admin-invite   (public)  { token, password, mobile? }
export const acceptInvite = async (req, res) => {
    try {
        const { token, mobile } = req.body || {};
        const password = String(req.body?.password || "");
        if (password.length < PASSWORD_MIN) return res.status(400).json({ success: false, message: `Password must be at least ${PASSWORD_MIN} characters.` });
        if (password.length > 64) return res.status(400).json({ success: false, message: "Password must be 64 characters or fewer." });

        const { invite, error } = await loadLiveInvite(token);
        if (error) return res.status(400).json({ success: false, code: error, message: INVITE_MESSAGES[error] });

        const { data: existing } = await supabaseAdmin.from("users").select("id").ilike("email", invite.email).maybeSingle();
        if (existing) return res.status(409).json({ success: false, message: "An account with this email already exists." });

        // Claim the link first so two quick clicks cannot create two accounts.
        const { data: claimed, error: claimError } = await supabaseAdmin.from("admin_invitations")
            .update({ used_at: new Date().toISOString() }).eq("id", invite.id).is("used_at", null).select("id");
        if (claimError) throw claimError;
        if (!claimed || claimed.length === 0) return res.status(400).json({ success: false, code: "used", message: INVITE_MESSAGES.used });

        const id = crypto.randomUUID();
        const { error: insertError } = await supabaseAdmin.from("users").insert({
            id, name: invite.name, email: invite.email, mobile: mobile ? String(mobile).trim() : null,
            password: await bcrypt.hash(password, 12), role: "admin", verification: "verified",
        });
        if (insertError) {
            await supabaseAdmin.from("admin_invitations").update({ used_at: null }).eq("id", invite.id);
            throw insertError;
        }
        await supabaseAdmin.from("admin_permissions").upsert(
            { admin_id: id, ...pickPermissions(invite.permissions) }, { onConflict: "admin_id" });
        await logAdminAccess({ admin: { id, name: invite.name, email: invite.email }, action: "invite_accepted", actor: { id, name: invite.name } });
        res.json({ success: true, message: "Your account is ready. Please sign in." });
    } catch (err) {
        console.error("ACCEPT INVITE ERROR:", err);
        res.status(500).json({ success: false, message: "Could not finish the invitation." });
    }
};

const loadTarget = async (id) => {
    const { data, error } = await supabaseAdmin.from("users").select("id, name, email, role, verification").eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
};

// POST /api/admin/revoke-admin/:id  { reason? }
export const revokeAdmin = async (req, res) => {
    try {
        const target = await loadTarget(req.params.id);
        if (!target || target.role !== "admin") return res.status(404).json({ success: false, message: "Admin not found." });
        if (target.id === req.user.id) return res.status(400).json({ success: false, message: "You cannot revoke your own access." });
        if (target.verification === "revoked") return res.json({ success: true });
        const { error } = await supabaseAdmin.from("users").update({ verification: "revoked" }).eq("id", target.id);
        if (error) throw error;
        await Promise.all([invalidateAdminAuthCache(target.id), invalidateAdminPermissionCache(target.id)]);
        const reason = String(req.body?.reason || "").trim().slice(0, 300) || null;
        await logAdminAccess({ admin: target, action: "revoked", actor: await actorWithName(req), detail: reason ? { reason } : null });
        createNotification(target.id, "Admin access paused", "A super admin has paused your administrator access.", "warning");
        res.json({ success: true });
    } catch (err) {
        console.error("REVOKE ADMIN ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to revoke access." });
    }
};

// POST /api/admin/restore-admin/:id
export const restoreAdmin = async (req, res) => {
    try {
        const target = await loadTarget(req.params.id);
        if (!target || target.role !== "admin") return res.status(404).json({ success: false, message: "Admin not found." });
        if (target.verification !== "revoked") return res.status(400).json({ success: false, message: "This admin's access is not revoked." });
        const { error } = await supabaseAdmin.from("users").update({ verification: "verified" }).eq("id", target.id);
        if (error) throw error;
        await Promise.all([invalidateAdminAuthCache(target.id), invalidateAdminPermissionCache(target.id)]);
        await logAdminAccess({ admin: target, action: "restored", actor: await actorWithName(req) });
        createNotification(target.id, "Admin access restored", "Your administrator access is active again.", "info");
        res.json({ success: true });
    } catch (err) {
        console.error("RESTORE ADMIN ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to restore access." });
    }
};

// GET /api/admin/admin-access-log?adminId=&limit=
export const listAccessLog = async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
        let query = supabaseAdmin.from("admin_access_log")
            .select("id, admin_id, admin_name, admin_email, action, actor_id, actor_name, detail, created_at")
            .order("created_at", { ascending: false }).limit(limit);
        if (req.query.adminId) query = query.eq("admin_id", req.query.adminId);
        const { data, error } = await query;
        if (error) throw error;
        res.json({ success: true, entries: data || [] });
    } catch (err) {
        if (err?.code === "42P01" || err?.code === "PGRST205") return res.json({ success: true, entries: [], tableMissing: true });
        console.error("ACCESS LOG ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the access log." });
    }
};
