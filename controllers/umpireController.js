/**
 * Umpires, step 1: accounts, event panels and sign-in.
 *
 * Admin side (verifyAdmin):
 *   - Superadmins and admins create umpires. Umpires are one shared list, so an
 *     admin can put an umpire someone else created on their own events.
 *   - Only a superadmin or the admin who created an umpire can edit them or
 *     turn them off. Accounts are never deleted: their names stay on scores.
 *   - An admin adds umpires only to events they manage (eventAccess on route).
 *
 * Umpire side:
 *   - Sign in with mobile + WhatsApp OTP, or mobile/email + password.
 *   - /api/umpire/me lists the events the umpire is on.
 */
import bcrypt from "bcryptjs";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { getManageableEventIds } from "../middleware/eventAccess.js";
import { invalidateUmpireAuthCache, signUmpireToken } from "../middleware/umpireAuth.js";
import { umpireMatchCounts, umpireRecentResults, unassignUnfinished } from "./umpireScoringController.js";
import { mobileOtpSessionMatches, sendMobileOtp, verifyMobileOtp } from "../services/otpService.js";
import { attemptWait, clearAttempts, takeAttempt, waitText } from "../utils/attemptLimit.js";
import { resolveEventIdByIdentifier } from "../utils/eventResolver.js";
import { INDIAN_MOBILE_MESSAGE, normalizeIndianMobile } from "../utils/phone.js";

const MIN_PASSWORD = 6;
const MAX_PASSWORD = 100;
const UMPIRE_FIELDS = "id, name, mobile, email, password, active, created_by, created_at, updated_at, last_login";
const EVENT_FIELDS = "id, public_id, name, sport, sports, venue, location, city, start_date, end_date, start_time, status, banner_url";

const OTP_WINDOW_SECONDS = 10 * 60;
const OTP_MAX_SENDS = 5;
const OTP_MAX_TRIES = 6;
const LOGIN_MAX_TRIES = 10;

const refuse = (res, status, message, code) =>
    res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

const handle = (label, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        console.error(`UMPIRE ${label} ERROR:`, err?.message || err);
        if (!res.headersSent) refuse(res, 500, "Something went wrong. Please try again.");
    }
};

const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};

const cleanName = (value) => String(value || "").replace(/\s+/g, " ").trim();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const cleanEmail = (value) => String(value || "").trim().toLowerCase();
const isUniqueViolation = (error) => error?.code === "23505";

/** What the admin screens see of an umpire. The password hash never leaves. */
const toAdminUmpire = (u, { names, viewer, events }) => ({
    id: u.id,
    name: u.name,
    mobile: u.mobile,
    email: u.email || null,
    active: u.active !== false,
    hasPassword: Boolean(u.password),
    createdBy: u.created_by ? { id: u.created_by, name: names.get(String(u.created_by)) || "Admin" } : null,
    createdAt: u.created_at,
    lastLogin: u.last_login || null,
    canEdit: viewer.role === "superadmin" || String(u.created_by) === String(viewer.id),
    events: events || [],
});

const adminNames = async (ids) => {
    const list = [...new Set((ids || []).filter(Boolean).map(String))];
    const names = new Map();
    for (let i = 0; i < list.length; i += 100) {
        const rows = await read(supabaseAdmin.from("users").select("id, name").in("id", list.slice(i, i + 100)));
        for (const row of rows || []) names.set(String(row.id), row.name || "Admin");
    }
    return names;
};

/** Checks name/mobile/email/password from a create or edit form. */
const readUmpireForm = (body, { creating }) => {
    const out = {};
    if (creating || body.name !== undefined) {
        const name = cleanName(body.name);
        if (name.length < 2 || name.length > 60) return { error: "Enter the umpire's name (2 to 60 letters)." };
        out.name = name;
    }
    if (creating || body.mobile !== undefined) {
        const mobile = normalizeIndianMobile(body.mobile);
        if (!mobile) return { error: INDIAN_MOBILE_MESSAGE };
        out.mobile = mobile;
    }
    if (body.email !== undefined) {
        const email = cleanEmail(body.email);
        if (email && !EMAIL_RE.test(email)) return { error: "Enter a valid email address, or leave it empty." };
        out.email = email || null;
    }
    if (body.password !== undefined && body.password !== null && String(body.password) !== "") {
        const password = String(body.password);
        if (password.length < MIN_PASSWORD) return { error: `The password needs at least ${MIN_PASSWORD} characters.` };
        out.password = password;
    }
    return { values: out };
};

/** Another umpire already using this mobile or email (the unique indexes back this up). */
const findClash = async ({ mobile, email }, exceptId) => {
    if (mobile) {
        let q = supabaseAdmin.from("umpires").select("id").eq("mobile", mobile).limit(1);
        if (exceptId) q = q.neq("id", exceptId);
        if ((await read(q) || []).length > 0) return "Another umpire already uses this mobile number.";
    }
    if (email) {
        let q = supabaseAdmin.from("umpires").select("id").eq("email", email).limit(1);
        if (exceptId) q = q.neq("id", exceptId);
        if ((await read(q) || []).length > 0) return "Another umpire already uses this email.";
    }
    return null;
};

// ─── Admin: umpire accounts ──────────────────────────────────────────────────

// GET /api/admin/umpires
// Every umpire, with the events they are on. An admin sees only the events
// they manage in that list; a superadmin sees all.
export const listUmpires = handle("LIST", async (req, res) => {
    const umpires = await read(supabaseAdmin.from("umpires").select(UMPIRE_FIELDS).order("name", { ascending: true })) || [];
    const ids = umpires.map((u) => u.id);

    const panels = [];
    for (let i = 0; i < ids.length; i += 100) {
        panels.push(...(await read(supabaseAdmin.from("event_umpires").select("event_id, umpire_id").in("umpire_id", ids.slice(i, i + 100))) || []));
    }
    const visible = req.user.role === "superadmin" ? null : await getManageableEventIds(req.user.id);
    const eventIds = [...new Set(panels.map((p) => String(p.event_id)))].filter((id) => !visible || visible.has(id));
    const events = new Map();
    for (let i = 0; i < eventIds.length; i += 100) {
        const rows = await read(supabaseAdmin.from("events").select("id, name, start_date").in("id", eventIds.slice(i, i + 100)));
        for (const e of rows || []) events.set(String(e.id), { id: e.id, name: e.name, startDate: e.start_date });
    }
    const eventsOf = new Map();
    for (const p of panels) {
        const event = events.get(String(p.event_id));
        if (!event) continue;
        if (!eventsOf.has(p.umpire_id)) eventsOf.set(p.umpire_id, []);
        eventsOf.get(p.umpire_id).push(event);
    }

    const names = await adminNames(umpires.map((u) => u.created_by));
    res.json({
        success: true,
        umpires: umpires.map((u) => toAdminUmpire(u, { names, viewer: req.user, events: eventsOf.get(u.id) })),
    });
});

// POST /api/admin/umpires  { name, mobile, email?, password? }
export const createUmpire = handle("CREATE", async (req, res) => {
    const { values, error } = readUmpireForm(req.body || {}, { creating: true });
    if (error) return refuse(res, 400, error);
    const clash = await findClash(values);
    if (clash) return refuse(res, 409, clash, "UMPIRE_EXISTS");

    const row = {
        name: values.name,
        mobile: values.mobile,
        email: values.email ?? null,
        password: values.password ? await bcrypt.hash(values.password, 10) : null,
        active: true,
        created_by: req.user.id,
    };
    const { data, error: insertError } = await supabaseAdmin.from("umpires").insert(row).select(UMPIRE_FIELDS).maybeSingle();
    if (isUniqueViolation(insertError)) return refuse(res, 409, "Another umpire already uses this mobile number or email.", "UMPIRE_EXISTS");
    if (insertError) throw insertError;

    const names = await adminNames([req.user.id]);
    res.status(201).json({ success: true, umpire: toAdminUmpire(data, { names, viewer: req.user, events: [] }) });
});

// PATCH /api/admin/umpires/:umpireId  { name?, mobile?, email?, password?, active? }
export const updateUmpire = handle("UPDATE", async (req, res) => {
    const { umpireId } = req.params;
    const current = await read(supabaseAdmin.from("umpires").select(UMPIRE_FIELDS).eq("id", umpireId).maybeSingle());
    if (!current) return refuse(res, 404, "Umpire not found.");
    if (req.user.role !== "superadmin" && String(current.created_by) !== String(req.user.id)) {
        return refuse(res, 403, "Only the super admin or the admin who added this umpire can change them.", "UMPIRE_NOT_YOURS");
    }

    const body = req.body || {};
    const { values, error } = readUmpireForm(body, { creating: false });
    if (error) return refuse(res, 400, error);
    const clash = await findClash({
        mobile: values.mobile && values.mobile !== current.mobile ? values.mobile : null,
        email: values.email && values.email !== (current.email || null) ? values.email : null,
    }, umpireId);
    if (clash) return refuse(res, 409, clash, "UMPIRE_EXISTS");

    const updates = {};
    if (values.name !== undefined) updates.name = values.name;
    if (values.mobile !== undefined) updates.mobile = values.mobile;
    if (values.email !== undefined) updates.email = values.email;
    if (values.password) updates.password = await bcrypt.hash(values.password, 10);
    if (body.removePassword === true && !values.password) updates.password = null;
    if (typeof body.active === "boolean") updates.active = body.active;
    if (Object.keys(updates).length === 0) return refuse(res, 400, "Nothing to change.");
    updates.updated_at = new Date().toISOString();

    // A turned-off umpire's unfinished matches go back to "no umpire" (results stay theirs).
    // Done first: if this fails, nothing is left half done, the umpire is still on.
    const freed = updates.active === false ? await unassignUnfinished({ umpireId }) : 0;

    const { data, error: updateError } = await supabaseAdmin.from("umpires").update(updates).eq("id", umpireId).select(UMPIRE_FIELDS).maybeSingle();
    if (isUniqueViolation(updateError)) return refuse(res, 409, "Another umpire already uses this mobile number or email.", "UMPIRE_EXISTS");
    if (updateError) throw updateError;
    await invalidateUmpireAuthCache(umpireId);

    const names = await adminNames([data.created_by]);
    res.json({ success: true, umpire: toAdminUmpire(data, { names, viewer: req.user }), freedMatches: freed });
});

// ─── Admin: event panel ──────────────────────────────────────────────────────

const eventIdOf = async (req, res) => {
    const eventId = await resolveEventIdByIdentifier(req.params.id);
    if (eventId == null) {
        refuse(res, 404, "Event not found.");
        return null;
    }
    return eventId;
};

const panelOf = async (eventId, viewer) => {
    const rows = await read(supabaseAdmin.from("event_umpires").select("umpire_id, added_by, added_at").eq("event_id", eventId).order("added_at", { ascending: true })) || [];
    if (rows.length === 0) return [];
    const umpires = await read(supabaseAdmin.from("umpires").select(UMPIRE_FIELDS).in("id", rows.map((r) => r.umpire_id))) || [];
    const byId = new Map(umpires.map((u) => [u.id, u]));
    const names = await adminNames([...rows.map((r) => r.added_by), ...umpires.map((u) => u.created_by)]);
    return rows
        .filter((r) => byId.has(r.umpire_id))
        .map((r) => ({
            ...toAdminUmpire(byId.get(r.umpire_id), { names, viewer }),
            addedBy: r.added_by ? { id: r.added_by, name: names.get(String(r.added_by)) || "Admin" } : null,
            addedAt: r.added_at,
        }));
};

// GET /api/admin/events/:id/umpires
export const getEventUmpires = handle("EVENT PANEL", async (req, res) => {
    const eventId = await eventIdOf(req, res);
    if (eventId == null) return;
    res.json({ success: true, eventId, umpires: await panelOf(eventId, req.user) });
});

// POST /api/admin/events/:id/umpires  { umpireId }
export const addEventUmpire = handle("EVENT ADD", async (req, res) => {
    const eventId = await eventIdOf(req, res);
    if (eventId == null) return;
    const umpireId = String(req.body?.umpireId || "");
    if (!umpireId) return refuse(res, 400, "Choose an umpire.");
    const umpire = await read(supabaseAdmin.from("umpires").select("id, active").eq("id", umpireId).maybeSingle());
    if (!umpire) return refuse(res, 404, "Umpire not found.");
    if (!umpire.active) return refuse(res, 409, "This umpire is turned off. Turn them on first on the Umpires page.", "UMPIRE_INACTIVE");

    // Adding someone already on the panel is not an error (double click, two admins).
    const { error } = await supabaseAdmin
        .from("event_umpires")
        .upsert({ event_id: eventId, umpire_id: umpireId, added_by: req.user.id, added_at: new Date().toISOString() }, { onConflict: "event_id,umpire_id", ignoreDuplicates: true });
    if (error) throw error;
    res.json({ success: true, umpires: await panelOf(eventId, req.user) });
});

// DELETE /api/admin/events/:id/umpires/:umpireId
// The umpire's unfinished matches in this event go back to "no umpire";
// finished ones keep their name.
export const removeEventUmpire = handle("EVENT REMOVE", async (req, res) => {
    const eventId = await eventIdOf(req, res);
    if (eventId == null) return;
    const freed = await unassignUnfinished({ umpireId: req.params.umpireId, eventId });
    const { error } = await supabaseAdmin.from("event_umpires").delete().eq("event_id", eventId).eq("umpire_id", req.params.umpireId);
    if (error) throw error;
    res.json({ success: true, umpires: await panelOf(eventId, req.user), freedMatches: freed });
});

// ─── Umpire: sign-in ─────────────────────────────────────────────────────────

const session = async (umpire) => {
    const now = new Date().toISOString();
    const { error } = await supabaseAdmin
        .from("umpires")
        .update({ previous_login: umpire.last_login || null, last_login: now })
        .eq("id", umpire.id);
    if (error) console.error("UMPIRE LAST LOGIN ERROR:", error.message);
    return {
        success: true,
        token: signUmpireToken(umpire),
        umpire: { id: umpire.id, name: umpire.name, mobile: umpire.mobile, email: umpire.email || null },
    };
};

const umpireOnMobile = async (mobile) =>
    read(supabaseAdmin.from("umpires").select(UMPIRE_FIELDS).eq("mobile", mobile).maybeSingle());

const NOT_AN_UMPIRE = "No umpire account uses this number. Ask the organiser to add you.";
const TURNED_OFF = "This umpire account is turned off. Contact the organiser.";

// POST /api/umpire/auth/login  { login: mobile or email, password }
export const umpirePasswordLogin = handle("LOGIN", async (req, res) => {
    const login = String(req.body?.login || "").trim();
    const password = String(req.body?.password || "");
    if (!login || !password) return refuse(res, 400, "Enter your mobile number or email, and your password.");

    const isEmail = login.includes("@");
    const key = isEmail ? cleanEmail(login) : normalizeIndianMobile(login);
    if (!key) return refuse(res, 400, INDIAN_MOBILE_MESSAGE);
    if (!(await takeAttempt(`umpire-login:${key}`, LOGIN_MAX_TRIES, OTP_WINDOW_SECONDS))) {
        return refuse(res, 429, `Too many password attempts. Try again in ${waitText(await attemptWait(`umpire-login:${key}`))}, or sign in with a WhatsApp OTP instead.`);
    }

    const umpire = isEmail
        ? await read(supabaseAdmin.from("umpires").select(UMPIRE_FIELDS).eq("email", key).maybeSingle())
        : await umpireOnMobile(key);
    const WRONG = "Wrong mobile number, email or password.";
    if (!umpire) return refuse(res, 401, WRONG);
    if (!umpire.password) return refuse(res, 401, "This account has no password. Sign in with OTP instead.", "NO_PASSWORD");
    let ok = false;
    try { ok = await bcrypt.compare(password, umpire.password); } catch { ok = false; }
    if (!ok) return refuse(res, 401, WRONG);
    if (!umpire.active) return refuse(res, 403, TURNED_OFF, "UMPIRE_INACTIVE");

    await clearAttempts(`umpire-login:${key}`);
    res.json(await session(umpire));
});

// POST /api/umpire/auth/otp/send  { mobile }
export const umpireSendOtp = handle("OTP SEND", async (req, res) => {
    const mobile = normalizeIndianMobile(req.body?.mobile);
    if (!mobile) return refuse(res, 400, INDIAN_MOBILE_MESSAGE);
    if (!(await takeAttempt(`umpire-otp-send:${mobile}`, OTP_MAX_SENDS, OTP_WINDOW_SECONDS))) {
        return refuse(res, 429, `Too many OTP requests for this number. Try again in ${waitText(await attemptWait(`umpire-otp-send:${mobile}`))}, or sign in with your password if you have one.`);
    }
    const umpire = await umpireOnMobile(mobile);
    if (!umpire) return refuse(res, 404, NOT_AN_UMPIRE, "NOT_AN_UMPIRE");
    if (!umpire.active) return refuse(res, 403, TURNED_OFF, "UMPIRE_INACTIVE");
    try {
        const result = await sendMobileOtp(mobile);
        res.json({ success: true, sessionId: result.sessionId, message: "OTP sent on WhatsApp" });
    } catch (err) {
        console.error("UMPIRE OTP SEND FAILED:", err.message);
        refuse(res, 502, "Could not send the OTP. Check that this number is on WhatsApp, or sign in with your password.");
    }
});

/** The umpire who typed a correct OTP, or null once the refusal has been sent. */
const umpireByOtp = async (req, res) => {
    const mobile = normalizeIndianMobile(req.body?.mobile);
    const { otp, sessionId } = req.body || {};
    const stop = (status, message, code) => { refuse(res, status, message, code); return null; };
    if (!mobile) return stop(400, INDIAN_MOBILE_MESSAGE);
    if (!otp || !mobileOtpSessionMatches(sessionId, mobile)) {
        return stop(400, "This OTP was not sent to that mobile number. Please request a new OTP.");
    }
    if (!(await takeAttempt(`umpire-otp-try:${mobile}`, OTP_MAX_TRIES, OTP_WINDOW_SECONDS))) {
        return stop(429, `Too many wrong OTP attempts. Try again in ${waitText(await attemptWait(`umpire-otp-try:${mobile}`))}, or sign in with your password if you have one.`);
    }
    if (!(await verifyMobileOtp(sessionId, String(otp)))) return stop(400, "Wrong or expired OTP.");
    await clearAttempts(`umpire-otp-try:${mobile}`);

    // Read again after the OTP: the account may have been turned off meanwhile.
    const umpire = await umpireOnMobile(mobile);
    if (!umpire) return stop(404, NOT_AN_UMPIRE, "NOT_AN_UMPIRE");
    if (!umpire.active) return stop(403, TURNED_OFF, "UMPIRE_INACTIVE");
    return umpire;
};

// POST /api/umpire/auth/otp/verify  { mobile, otp, sessionId }
export const umpireVerifyOtp = handle("OTP VERIFY", async (req, res) => {
    const umpire = await umpireByOtp(req, res);
    if (umpire) res.json(await session(umpire));
});

// ─── Umpire: password ────────────────────────────────────────────────────────

const passwordProblem = (password) =>
    password.length < MIN_PASSWORD || password.length > MAX_PASSWORD
        ? `The new password needs ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`
        : "";

/** Saves the umpire's own new password and forgets their failed sign-ins. */
const savePassword = async (umpire, password) => {
    await read(
        supabaseAdmin.from("umpires")
            .update({ password: await bcrypt.hash(password, 10), updated_at: new Date().toISOString() })
            .eq("id", umpire.id).select("id")
    );
    await clearAttempts(`umpire-login:${umpire.mobile}`);
    if (umpire.email) await clearAttempts(`umpire-login:${umpire.email}`);
};

// POST /api/umpire/auth/password/reset  { mobile, otp, sessionId, newPassword }
// Forgotten password: a WhatsApp OTP proves it is them, then they are signed in.
export const umpireResetPassword = handle("PASSWORD RESET", async (req, res) => {
    const password = String(req.body?.newPassword || "");
    // Checked first, so a bad password does not use up the OTP.
    const problem = passwordProblem(password);
    if (problem) return refuse(res, 400, problem);
    const umpire = await umpireByOtp(req, res);
    if (!umpire) return;
    await savePassword(umpire, password);
    res.json(await session(umpire));
});

// POST /api/umpire/password  { currentPassword, newPassword }
// Signed in. An account without a password (OTP only) sets its first one.
// Refusals are 400, never 401: the umpire app signs out on a 401.
export const umpireChangePassword = handle("PASSWORD CHANGE", async (req, res) => {
    const current = String(req.body?.currentPassword || "");
    const password = String(req.body?.newPassword || "");
    const problem = passwordProblem(password);
    if (problem) return refuse(res, 400, problem);

    const umpire = await read(supabaseAdmin.from("umpires").select(UMPIRE_FIELDS).eq("id", req.umpire.id).maybeSingle());
    if (!umpire) return refuse(res, 404, "Umpire not found.");
    if (umpire.password) {
        if (!current) return refuse(res, 400, "Enter your current password.");
        const key = `umpire-password:${umpire.id}`;
        if (!(await takeAttempt(key, LOGIN_MAX_TRIES, OTP_WINDOW_SECONDS))) {
            return refuse(res, 429, `Too many wrong passwords. Try again in ${waitText(await attemptWait(key))}, or reset it with a WhatsApp OTP.`);
        }
        let ok = false;
        try { ok = await bcrypt.compare(current, umpire.password); } catch { ok = false; }
        if (!ok) return refuse(res, 400, "The current password is wrong.", "WRONG_PASSWORD");
        await clearAttempts(key);
        if (current === password) return refuse(res, 400, "The new password is the same as the current one.");
    }
    await savePassword(umpire, password);
    res.json({ success: true });
});

// ─── Umpire: profile ─────────────────────────────────────────────────────────

// GET /api/umpire/profile
export const umpireProfile = handle("PROFILE", async (req, res) => {
    const umpire = await read(supabaseAdmin.from("umpires").select(`${UMPIRE_FIELDS}, previous_login`).eq("id", req.umpire.id).maybeSingle());
    if (!umpire) return refuse(res, 401, "Please sign in", "UMPIRE_SIGN_IN");
    const panel = await read(supabaseAdmin.from("event_umpires").select("event_id").eq("umpire_id", umpire.id));
    const names = await adminNames([umpire.created_by]);
    res.json({
        success: true,
        profile: {
            name: umpire.name,
            mobile: umpire.mobile,
            email: umpire.email || null,
            active: umpire.active !== false,
            hasPassword: Boolean(umpire.password),
            addedBy: umpire.created_by ? names.get(String(umpire.created_by)) || "Admin" : null,
            addedAt: umpire.created_at,
            updatedAt: umpire.updated_at || null,
            lastLogin: umpire.last_login || null,
            previousLogin: umpire.previous_login || null,
            events: (panel || []).length,
        },
    });
});

// ─── Umpire: home ────────────────────────────────────────────────────────────

// GET /api/umpire/me
export const umpireMe = handle("ME", async (req, res) => {
    const umpire = await read(supabaseAdmin.from("umpires").select("id, name, mobile, email").eq("id", req.umpire.id).maybeSingle());
    if (!umpire) return refuse(res, 401, "Please sign in", "UMPIRE_SIGN_IN");

    const [panel, counts, results] = await Promise.all([
        read(supabaseAdmin.from("event_umpires").select("event_id").eq("umpire_id", umpire.id)).then((r) => r || []),
        umpireMatchCounts(umpire.id, umpire.mobile),
        umpireRecentResults(umpire.id),
    ]);
    const eventIds = panel.map((p) => p.event_id);
    const events = eventIds.length === 0 ? [] : await read(
        supabaseAdmin.from("events").select(EVENT_FIELDS).in("id", eventIds).order("start_date", { ascending: false })
    ) || [];

    const eventName = new Map(events.map((e) => [String(e.id), e.name]));
    res.json({
        success: true,
        umpire,
        // Only results from events the umpire is still on.
        recent: results.recent.filter((r) => eventName.has(String(r.eventId))).map((r) => ({ ...r, eventName: eventName.get(String(r.eventId)) })),
        scoredAt: results.scoredAt,
        events: events.map((e) => ({
            id: e.id,
            publicId: e.public_id,
            name: e.name,
            sport: e.sport,
            sports: Array.isArray(e.sports) ? e.sports.map((s) => s?.name || s?.sport || s?.key).filter(Boolean) : [],
            venue: e.venue || e.location || null,
            city: e.city || null,
            startDate: e.start_date,
            endDate: e.end_date || e.start_date,
            startTime: e.start_time || null,
            status: e.status || null,
            bannerUrl: e.banner_url || null,
            matches: counts.get(String(e.id)) || { toScore: 0, done: 0, inProgress: 0, blocked: 0 },
        })),
    });
});
