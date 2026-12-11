/**
 * An institute head's or coach's player list.
 *
 *   imported  the account created the player (bulk upload): it may edit them
 *   invited   the player already existed and was added: view only
 *
 * Removing only takes the player off this list; their account stays. Mobile,
 * email and Aadhaar are never editable here: they control login and password
 * recovery.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { calculateAge } from "../utils/age.js";
import { takeAttempt } from "../utils/attemptLimit.js";
import { invalidateDashboardCache } from "../utils/dashboardCache.js";
import { accountFields, accountNameOf, hasRoster } from "../utils/instituteAccounts.js";
import { normalizeIndianMobile } from "../utils/phone.js";
import { normalizeGender } from "../utils/playerProfileFields.js";
import { logProfileChanges } from "../utils/profileChangeLog.js";
import { sortBySearchRank } from "../utils/searchRank.js";

const PLAYER_FIELDS = "id, player_id, first_name, last_name, dob, gender, mobile, email, aadhaar, apartment, street, city, state, pincode, country, institute_name, role, created_at";

const refuse = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

const NOT_READY = "This is not available yet. Please try again after the latest update has finished.";

/** Run a handler: 503 until the list table exists, 500 on anything unexpected. */
const handle = (what, fn) => async (req, res) => {
    try {
        if (!(await hasRoster())) return refuse(res, 503, NOT_READY, "ROSTER_UNAVAILABLE");
        await fn(req, res);
    } catch (err) {
        console.error(`${what} ERROR:`, err);
        return refuse(res, 500, "Something went wrong. Please try again.");
    }
};

/** Supabase calls: the data, or a thrown error. */
const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};

// A long list of ids makes a long URL, so they are asked for in blocks.
const inBlocks = async (ids, fetch) => {
    const rows = [];
    for (let i = 0; i < ids.length; i += 150) rows.push(...(await fetch(ids.slice(i, i + 150))));
    return rows;
};

const usersById = async (ids) => {
    const users = await inBlocks(ids, (block) => read(supabaseAdmin.from("users").select(PLAYER_FIELDS).in("id", block)));
    return new Map(users.map((u) => [u.id, u]));
};

/** The signed-in account, only while it is approved. */
export const approvedAccount = async (req, res) => {
    const account = await read(supabaseAdmin.from("users").select("*").eq("id", req.user.id).maybeSingle());
    if (!account || account.role !== "institutehead" || account.verification !== "verified") {
        refuse(res, 403, "Your account is not approved.", "ACCOUNT_NOT_APPROVED");
        return null;
    }
    return account;
};

/** "P1234", "p 1234" or "1234" -> "P1234". */
export const cleanPlayerCode = (value) => {
    const code = String(value ?? "").replace(/\s+/g, "").toUpperCase();
    if (!/^P?\d{1,12}$/.test(code)) return "";
    return code.startsWith("P") ? code : `P${code}`;
};

/** Enough to recognise the right person, not enough to learn a stranger's name. */
const maskedName = (user) => {
    const first = String(user?.first_name || "").trim();
    const last = String(user?.last_name || "").trim();
    return `${first.slice(0, 2)}***${last ? ` ${last[0]}.` : ""}`;
};

const maskedMobile = (mobile) => (mobile ? `XXXXXX${String(mobile).slice(-4)}` : "");

const idsLocked = async (players) => {
    // Gender and date of birth decide categories, so they stop being editable
    // once a player has an entry: their own, or as a partner or team member.
    const live = (reg) => !["rejected", "cancelled"].includes(String(reg.status || "").toLowerCase());
    const ids = players.map((p) => p.id);
    const locked = new Set();
    const own = await inBlocks(ids, (block) => read(supabaseAdmin.from("event_registrations").select("player_id, status").in("player_id", block)));
    own.filter(live).forEach((reg) => locked.add(reg.player_id));

    const teams = await read(supabaseAdmin.from("player_teams").select("id, captain_id, members"));
    const byTeam = new Map();
    for (const team of teams || []) {
        const members = Array.isArray(team.members) ? team.members : [];
        const inTeam = players.filter((p) => team.captain_id === p.id || members.some((m) =>
            m?.id === p.id ||
            (p.player_id && m?.player_id === p.player_id) ||
            // Old rows name a member by mobile only.
            (!m?.id && !m?.player_id && p.mobile && m?.mobile === p.mobile)));
        if (inTeam.length) byTeam.set(team.id, inTeam.map((p) => p.id));
    }
    const entered = await inBlocks([...byTeam.keys()], (block) => read(supabaseAdmin.from("event_registrations").select("team_id, status").in("team_id", block)));
    entered.filter(live).forEach((reg) => (byTeam.get(reg.team_id) || []).forEach((id) => locked.add(id)));
    return locked;
};

/* ─────────────────────────── The account's side ─────────────────────────── */

// GET /api/institute/approved-players
export const getRoster = async (req, res) => {
    try {
        const account = await approvedAccount(req, res);
        if (!account) return;

        // Before the migration: the old name match, read only.
        if (!(await hasRoster())) {
            const players = await read(supabaseAdmin
                .from("users")
                .select("first_name, last_name, dob, gender, mobile, email, aadhaar, created_at")
                .eq("institute_name", accountNameOf(account))
                .eq("role", "player")
                .order("created_at", { ascending: false }));
            return res.json({ success: true, players: players || [], invitations: [], canManage: false });
        }

        const rows = await read(supabaseAdmin.from("institute_players").select("*").eq("account_id", account.id).neq("status", "removed"));
        const users = await usersById((rows || []).map((r) => r.player_id));
        const listed = (rows || []).filter((r) => users.get(r.player_id)?.role === "player");

        const active = listed.filter((r) => r.status === "active");
        const locked = await idsLocked(active.filter((r) => r.source === "imported").map((r) => users.get(r.player_id)));

        const players = active.map((row) => {
            const u = users.get(row.player_id);
            const mine = row.source === "imported";
            return {
                id: row.id,
                userId: u.id,
                source: row.source,
                canEdit: mine,
                identityLocked: mine && locked.has(u.id),
                player_code: u.player_id || "",
                first_name: u.first_name,
                last_name: u.last_name,
                dob: u.dob,
                gender: u.gender,
                city: u.city,
                created_at: u.created_at,
                // When they came onto this list: an invited player, when they accepted.
                added_at: (mine ? row.created_at : row.updated_at) || row.created_at,
                // A player who joined owns their account: contact details stay theirs.
                mobile: mine ? u.mobile : maskedMobile(u.mobile),
                email: mine ? u.email : "",
                aadhaar: mine ? u.aadhaar : "",
                ...(mine ? { apartment: u.apartment, street: u.street, state: u.state, pincode: u.pincode, country: u.country } : {}),
            };
        }).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

        const invitations = listed
            .filter((r) => r.status === "pending" || r.status === "declined")
            .map((r) => ({
                id: r.id,
                status: r.status,
                player_code: users.get(r.player_id).player_id || "",
                name: maskedName(users.get(r.player_id)),
                sent_at: r.updated_at || r.created_at,
            }))
            .sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));

        return res.json({ success: true, players, invitations, canManage: true });
    } catch (err) {
        console.error("GET ROSTER ERROR:", err);
        return refuse(res, 500, "Failed to retrieve your players");
    }
};

/** One of this account's list rows, with its player. */
const ownRow = async (req, res, account) => {
    const row = await read(supabaseAdmin.from("institute_players").select("*").eq("id", req.params.id).eq("account_id", account.id).maybeSingle());
    const player = row && await read(supabaseAdmin.from("users").select(PLAYER_FIELDS).eq("id", row.player_id).maybeSingle());
    if (!row || row.status === "removed" || !player || player.role !== "player") {
        refuse(res, 404, "That player is not on your list.");
        return null;
    }
    return { row, player };
};

const TEXT_FIELDS = {
    first_name: { label: "First name", max: 50 },
    last_name: { label: "Last name", max: 50 },
    apartment: { label: "Apartment", max: 100 },
    street: { label: "Street", max: 100 },
    city: { label: "City", max: 50 },
    state: { label: "State", max: 50 },
    pincode: { label: "Pincode", max: 6 },
    country: { label: "Country", max: 50 },
};

const isDate = (value) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value && Number(match[1]) >= 1900 && date.getTime() <= Date.now();
};

// PUT /api/institute/players/:id
export const updateRosterPlayer = handle("UPDATE ROSTER PLAYER", async (req, res) => {
    const account = await approvedAccount(req, res);
    if (!account) return;
    const found = await ownRow(req, res, account);
    if (!found) return;
    const { row, player } = found;
    if (row.status !== "active" || row.source !== "imported") {
        return refuse(res, 403, "This player manages their own details. Only players you uploaded can be edited.");
    }

    const body = req.body || {};
    const updates = {};
    // Only what was sent, and only these fields; mobile, email, Aadhaar and
    // everything about the account itself are ignored.
    for (const [field, { label, max }] of Object.entries(TEXT_FIELDS)) {
        if (body[field] === undefined) continue;
        const value = String(body[field] ?? "").replace(/\s+/g, " ").trim();
        if (value.length > max) return refuse(res, 400, `${label} must be ${max} characters or fewer.`);
        if (field === "first_name" && !value) return refuse(res, 400, "First name is required.");
        if (field === "pincode" && value && !/^\d{6}$/.test(value)) return refuse(res, 400, "Pincode must be exactly 6 digits.");
        if (value !== String(player[field] ?? "")) updates[field] = value || null;
    }

    // An empty box for a value the player never had changes nothing.
    const sentDob = String(body.dob ?? "").trim();
    const storedDob = player.dob ? String(player.dob).slice(0, 10) : "";
    if (body.dob !== undefined && sentDob !== storedDob) {
        if (!isDate(sentDob)) return refuse(res, 400, "Enter a valid date of birth.");
        updates.dob = sentDob;
        updates.age = calculateAge(sentDob);
    }
    const sentGender = String(body.gender ?? "").trim();
    if (body.gender !== undefined && sentGender !== String(player.gender ?? "")) {
        const gender = normalizeGender(sentGender);
        if (!gender) return refuse(res, 400, "Gender must be Male or Female.");
        if (gender !== player.gender) updates.gender = gender;
    }

    // Filling in a missing value is fine; changing one a category was chosen by is not.
    const changesIdentity = (updates.dob && storedDob) || (updates.gender && normalizeGender(player.gender));
    if (changesIdentity && (await idsLocked([player])).has(player.id)) {
        return refuse(res, 409, "This player already has an event entry, so date of birth and gender can't be changed. Please contact the organisers.", "IDENTITY_LOCKED");
    }

    if (!Object.keys(updates).length) return res.json({ success: true, message: "Nothing to change." });
    if (updates.first_name !== undefined || updates.last_name !== undefined) {
        updates.name = `${updates.first_name ?? player.first_name ?? ""} ${(updates.last_name !== undefined ? updates.last_name : player.last_name) ?? ""}`.trim();
    }
    await read(supabaseAdmin.from("users").update(updates).eq("id", player.id).eq("role", "player"));
    await logProfileChanges({ userId: player.id, before: player, updates, by: { id: req.user.id, role: "coach / institute" }, source: "Coach / institute player list" });
    await invalidateDashboardCache(player.id);
    return res.json({ success: true, message: "Player updated." });
});

// DELETE /api/institute/players/:id  (also cancels or clears an invitation)
export const removeRosterPlayer = handle("REMOVE ROSTER PLAYER", async (req, res) => {
    const account = await approvedAccount(req, res);
    if (!account) return;
    const found = await ownRow(req, res, account);
    if (!found) return;
    const { row, player } = found;

    await read(supabaseAdmin.from("institute_players").update({ status: "removed", updated_at: new Date().toISOString() }).eq("id", row.id));

    // Events limited to an institute go by the name on the player. A player
    // this account uploaded stops qualifying through it.
    if (row.status === "active" && row.source === "imported" && player.institute_name
        && [row.import_name, accountNameOf(account)].includes(player.institute_name)) {
        await read(supabaseAdmin.from("users").update({ institute_name: null }).eq("id", player.id));
        await invalidateDashboardCache(player.id);
    }
    return res.json({ success: true, message: row.status === "active" ? "Player removed from your list." : "Invitation removed." });
});

/** The player an account may add by Player ID, or a refusal. */
const invitable = async (req, res, account) => {
    const code = cleanPlayerCode(req.body?.playerCode);
    if (!code) {
        refuse(res, 400, "Enter a Player ID, for example P1234.");
        return null;
    }
    const matches = await read(supabaseAdmin.from("users").select(PLAYER_FIELDS).eq("player_id", code).eq("role", "player").limit(1));
    const player = (matches || [])[0];
    if (!player) {
        refuse(res, 404, `No player found with Player ID ${code}.`);
        return null;
    }
    const row = await read(supabaseAdmin.from("institute_players").select("*").eq("account_id", account.id).eq("player_id", player.id).maybeSingle());
    if (row?.status === "active") {
        refuse(res, 409, "This player is already on your list.");
        return null;
    }
    return { player, row, code };
};

// POST /api/institute/players/lookup  { playerCode }
export const lookupPlayer = handle("LOOKUP PLAYER", async (req, res) => {
    const account = await approvedAccount(req, res);
    if (!account) return;
    const found = await invitable(req, res, account);
    if (!found) return;
    return res.json({ success: true, player: { player_code: found.code, name: maskedName(found.player) } });
});

// A player this account uploaded, then removed, gets the institute name back
// that removing took away. Adding changes no name otherwise.
const restoreInstituteName = async (playerId, account) => {
    const player = await read(supabaseAdmin.from("users").select("institute_name").eq("id", playerId).maybeSingle());
    if (player && !player.institute_name) {
        await read(supabaseAdmin.from("users").update({ institute_name: accountNameOf(account) }).eq("id", playerId));
        await invalidateDashboardCache(playerId);
    }
};

// POST /api/institute/players/invite  { playerCode }
// The player is added straight away and told on their dashboard.
export const invitePlayer = handle("INVITE PLAYER", async (req, res) => {
    const account = await approvedAccount(req, res);
    if (!account) return;
    const found = await invitable(req, res, account);
    if (!found) return;
    const now = new Date().toISOString();
    if (found.row) {
        // Removed earlier, or an old unanswered invitation. Who created the player is kept.
        await read(supabaseAdmin.from("institute_players").update({ status: "active", updated_at: now }).eq("id", found.row.id));
        if (found.row.source === "imported") await restoreInstituteName(found.player.id, account);
    } else {
        const { error } = await supabaseAdmin.from("institute_players")
            .insert({ account_id: account.id, player_id: found.player.id, source: "invited", status: "active", updated_at: now });
        if (error?.code === "23505") return refuse(res, 409, "This player is already on your list.");
        if (error) throw error;
    }
    return res.json({ success: true, message: "Player added to your list. They will see a message on their dashboard." });
});

const SEARCH_RESULTS = 10;
const SEARCH_HELP = "Enter a Player ID, a full 10-digit mobile number, or at least 3 letters of the name.";

const HELP_BY = {
    code: "Enter a Player ID, for example P1234.",
    name: "Enter at least 3 letters of the name.",
    mobile: "Enter a full 10-digit mobile number.",
};

/**
 * What was typed: a mobile number, a Player ID or a name. `only` is the one the
 * account chose to search by; without it (an older page) it is worked out.
 */
const searchOf = (value, only) => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!only || only === "mobile") {
        // Chosen outright, any 10 digits are looked up exactly as stored.
        const mobile = /^[\d\s()+-]+$/.test(text)
            ? normalizeIndianMobile(text) || (only && /^\d{10}$/.test(text) ? text : null)
            : null;
        if (mobile) return { by: "mobile", mobile, text };
        if (only) return null;
    }
    if (!only || only === "code") {
        const code = cleanPlayerCode(text);
        if (code) return { by: "code", code, text: code };
        if (only) return null;
    }
    // Letters and digits only, so nothing typed can change the filter.
    const words = text.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean).slice(0, 4);
    return words.join("").length >= 3 ? { by: "name", words, text } : null;
};

// POST /api/institute/players/search  { query, by?: "code" | "name" | "mobile" }
// Shows other people's records, so only what tells two players apart: no full
// date of birth, no full mobile, no email or Aadhaar. Limited per account.
export const searchPlayers = handle("SEARCH PLAYERS", async (req, res) => {
    const account = await approvedAccount(req, res);
    if (!account) return;
    const only = Object.hasOwn(HELP_BY, req.body?.by) ? req.body.by : null;
    const search = searchOf(req.body?.query, only);
    if (!search) return refuse(res, 400, only ? HELP_BY[only] : SEARCH_HELP);
    if (!(await takeAttempt(`player-search:${account.id}`, 100, 600))) {
        return refuse(res, 429, "Too many searches. Please wait a few minutes and try again.");
    }

    let query = supabaseAdmin.from("users").select(`${PLAYER_FIELDS}, name`).eq("role", "player");
    if (search.by === "mobile") query = query.eq("mobile", search.mobile);
    else if (search.by === "code") query = query.eq("player_id", search.code);
    else {
        // Every word has to be somewhere in the name.
        for (const word of search.words) query = query.or(["first_name", "last_name", "name"].map((column) => `${column}.ilike.%${word}%`).join(","));
    }
    const found = ((await read(query.order("first_name", { ascending: true }).limit(50))) || []).filter((p) => p.player_id);
    const shown = sortBySearchRank(found, search.text).slice(0, SEARCH_RESULTS);

    const rows = shown.length
        ? await read(supabaseAdmin.from("institute_players").select("player_id, status").eq("account_id", account.id).in("player_id", shown.map((p) => p.id)))
        : [];
    const states = new Map((rows || []).map((r) => [r.player_id, r.status]));
    const STATES = { active: "listed", pending: "pending", declined: "declined" };

    return res.json({
        success: true,
        more: found.length > shown.length,
        players: shown.map((p) => ({
            player_code: p.player_id,
            name: `${p.first_name || ""} ${p.last_name || ""}`.trim() || p.name || "",
            gender: p.gender || "",
            birthYear: p.dob ? String(p.dob).slice(0, 4) : "",
            city: p.city || "",
            mobile: maskedMobile(p.mobile),
            state: STATES[states.get(p.id)] || null,
        })),
    });
});

/* ─────────────────────────── The player's side ─────────────────────────── */

/** The player's list rows with this status, each with its approved account. */
const accountsListing = async (playerId, status) => {
    if (!(await hasRoster())) return [];
    const rows = await read(supabaseAdmin.from("institute_players").select("*").eq("player_id", playerId).eq("status", status));
    if (!rows?.length) return [];
    const accounts = await read(supabaseAdmin.from("users").select("*").in("id", rows.map((r) => r.account_id)));
    const byId = new Map((accounts || []).filter((a) => a.role === "institutehead" && a.verification === "verified").map((a) => [a.id, a]));
    return rows.filter((r) => byId.has(r.account_id)).map((r) => ({
        id: r.id,
        source: r.source,
        addedAt: r.updated_at || r.created_at,
        accountName: accountNameOf(byId.get(r.account_id)),
        ...accountFields(byId.get(r.account_id)),
    }));
};

// GET /api/player/memberships  (the coaches and institutes whose list the player is on)
export const listMemberships = async (req, res) => {
    try {
        return res.json({ success: true, memberships: await accountsListing(req.user.id, "active") });
    } catch (err) {
        console.error("LIST MEMBERSHIPS ERROR:", err);
        return refuse(res, 500, "Failed to load your coach or institute");
    }
};

// GET /api/player/roster-invitations
export const listRosterInvitations = async (req, res) => {
    try {
        return res.json({ success: true, invitations: await accountsListing(req.user.id, "pending") });
    } catch (err) {
        console.error("LIST ROSTER INVITATIONS ERROR:", err);
        return refuse(res, 500, "Failed to load invitations");
    }
};

const answer = (accept) => handle("ANSWER ROSTER INVITATION", async (req, res) => {
    // Only the invited player, only while it is still waiting.
    const row = await read(supabaseAdmin.from("institute_players").select("*")
        .eq("id", req.params.id).eq("player_id", req.user.id).eq("status", "pending").maybeSingle());
    if (!row) return refuse(res, 409, "This invitation is no longer waiting.");

    let account = null;
    if (accept) {
        account = await read(supabaseAdmin.from("users").select("*").eq("id", row.account_id).maybeSingle());
        if (!account || account.role !== "institutehead" || account.verification !== "verified") {
            return refuse(res, 409, "This account is no longer active.");
        }
    }

    const changed = await read(supabaseAdmin.from("institute_players")
        .update({ status: accept ? "active" : "declined", updated_at: new Date().toISOString() })
        .eq("id", row.id).eq("status", "pending").select("id"));
    if (!changed?.length) return refuse(res, 409, "This invitation is no longer waiting.");

    if (accept && row.source === "imported") await restoreInstituteName(req.user.id, account);
    return res.json({ success: true, message: accept ? "You are on their player list." : "Invitation declined." });
});

export const acceptRosterInvitation = answer(true);
export const declineRosterInvitation = answer(false);
