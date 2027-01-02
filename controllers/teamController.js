import { supabaseAdmin } from "../config/supabaseClient.js";
import { createNotification } from "../services/notificationService.js";
import { takeAttempt } from "../utils/attemptLimit.js";
import { buildGuestMember, isGuestMember, teamForMember, withoutGuestFields } from "../utils/guestMembers.js";
import { INDIAN_MOBILE_MESSAGE, normalizeIndianMobile } from "../utils/phone.js";
import { INACTIVE_STATUS_FILTER, resolveBirthYear } from "../utils/registrationRules.js";
import { findSamePlayer } from "../utils/samePlayer.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === "string" && UUID_RE.test(value.trim());

/**
 * A usable mobile number, i.e. one we could actually match a user row on.
 *
 * `lookupPlayer` masks what it returns ("XXXXXX5123"), and the client stores
 * "N/A" when a player has no number on file. Both come straight back to us in
 * the create/update payload, so filtering here keeps junk out of the lookup.
 */
const isRealMobile = (value) => typeof value === "string" && /^\d{10,15}$/.test(value.trim());

/**
 * Batch-resolve member user UUIDs and send "added to team" notifications.
 *
 * One indexed `IN` query per identifier type, run in parallel. This used to be
 * a single `.or()` combining all three — but that made the whole lookup
 * all-or-nothing: one member carrying a non-UUID `id` (legacy rows stored the
 * player code there) made Postgres reject the entire filter, `resolveMemberUserIds`
 * returned an empty map, and *nobody* on the team got notified. Splitting the
 * query means a bad value can only cost us the column it appears in.
 */
async function resolveMemberUserIds(members) {
    if (!Array.isArray(members) || members.length === 0) return new Map();

    const knownIds = new Set();
    const playerIds = new Set();
    const mobiles = new Set();

    for (const m of members) {
        if (isUuid(m?.id)) knownIds.add(m.id.trim());
        const playerId = String(m?.player_id ?? "").trim();
        if (playerId) {
            // player_id casing is inconsistent across older rows, and `.in()`
            // cannot case-fold server-side, so ask for both forms.
            playerIds.add(playerId);
            playerIds.add(playerId.toUpperCase());
        }
        if (isRealMobile(m?.mobile)) mobiles.add(m.mobile.trim());
    }

    const lookupBy = async (column, values) => {
        if (values.size === 0) return [];
        const { data, error } = await supabaseAdmin
            .from('users')
            .select('id, player_id, mobile')
            .in(column, Array.from(values));
        if (error) {
            console.error(`[resolveMemberUserIds] lookup by ${column} failed:`, error);
            return [];
        }
        return data || [];
    };

    const [byIdRows, byPlayerIdRows, byMobileRows] = await Promise.all([
        lookupBy('id', knownIds),
        lookupBy('player_id', playerIds),
        lookupBy('mobile', mobiles),
    ]);

    // Build lookup maps for fast resolution
    const byId = new Map();
    const byPlayerId = new Map();
    const byMobile = new Map();
    for (const u of [...byIdRows, ...byPlayerIdRows, ...byMobileRows]) {
        if (u.id) byId.set(String(u.id), u.id);
        if (u.player_id) byPlayerId.set(String(u.player_id).toUpperCase(), u.id);
        if (u.mobile) byMobile.set(String(u.mobile), u.id);
    }

    // Resolve each member to a user UUID
    const resolved = new Map();
    for (const m of members) {
        const key = m?.id || m?.player_id || m?.mobile;
        if (!key) continue;
        const playerId = String(m?.player_id ?? "").trim().toUpperCase();
        const userId = (m?.id && byId.get(String(m.id)))
            || (playerId && byPlayerId.get(playerId))
            || (m?.mobile && byMobile.get(String(m.mobile)))
            || null;
        if (userId) resolved.set(key, userId);
    }
    return resolved;
}

async function notifyTeamMembers(everyone, teamName, captainName) {
    // Someone without an account has nowhere to be told.
    const members = Array.isArray(everyone) ? everyone.filter((m) => !isGuestMember(m)) : [];
    if (members.length === 0) return;

    try {
        const resolvedIds = await resolveMemberUserIds(members);

        const notificationPromises = [];
        const unresolved = [];
        for (const member of members) {
            const key = member.id || member.player_id || member.mobile;
            const userId = key ? resolvedIds.get(key) : null;
            if (userId) {
                notificationPromises.push(
                    createNotification(
                        userId,
                        'Added to Team',
                        `${captainName} added you to the team "${teamName}".`,
                        'info',
                        // Deep-links the bell straight to the Teams tab, where the
                        // team now shows up under "Teams You're In".
                        '/dashboard?tab=teams'
                    )
                );
            } else {
                unresolved.push(member?.player_id || member?.id || '(unidentified)');
            }
        }

        // A member who cannot be resolved to a user row gets no notification and
        // no error — worth a line in the log, since from the captain's side the
        // add looks like it worked.
        if (unresolved.length > 0) {
            console.warn(`[notifyTeamMembers] "${teamName}": no user row for ${unresolved.join(', ')} — not notified`);
        }

        const results = await Promise.allSettled(notificationPromises);
        results.forEach((r, i) => {
            if (r.status === 'rejected') {
                console.error(`Team notification ${i} failed:`, r.reason);
            }
        });
    } catch (e) {
        console.error('notifyTeamMembers error:', e);
    }
}

export const getMyTeams = async (req, res) => {
    try {
        const userId = req.user.id;

        // 1. Teams where user is captain
        const { data: captainTeams, error } = await supabaseAdmin.from('player_teams').select('*').eq('captain_id', userId)
            // Retired (deleted after use) teams are kept only for history.
            .or('status.is.null,status.neq.deleted')
            .order('created_at', { ascending: false });
        if (error) throw error;

        // 2. Teams where user is a member (lookup by UUID, mobile, or player_id)
        const { data: player } = await supabaseAdmin.from('users').select('mobile, player_id').eq('id', userId).maybeSingle();

        // JSONB containment pushes the member match into Postgres. The previous
        // version pulled *every* team row in the table back and filtered them in
        // memory, which silently truncated at PostgREST's default row cap — past
        // that point a player simply stopped seeing teams they'd been added to.
        // `@>` matches on a partial object, so {id} alone matches the full
        // stored member object.
        const membershipProbes = [{ id: userId }];
        if (player?.player_id) membershipProbes.push({ player_id: player.player_id });
        if (player?.mobile) membershipProbes.push({ mobile: player.mobile });

        const memberTeamResults = await Promise.all(
            membershipProbes.map(async (probe) => {
                const { data, error: probeError } = await supabaseAdmin
                    .from('player_teams')
                    .select('*')
                    .neq('captain_id', userId)
                    .or('status.is.null,status.neq.deleted')
                    // Must be a pre-stringified JSON array: given a JS array,
                    // supabase-js builds a Postgres *array* literal
                    // (`cs.{[object Object]}`) instead of a jsonb one.
                    .contains('members', JSON.stringify([probe]))
                    .order('created_at', { ascending: false });
                if (probeError) {
                    console.error('[getMyTeams] membership probe failed:', probe, probeError);
                    return [];
                }
                return data || [];
            })
        );

        const captainTeamIds = new Set((captainTeams || []).map(t => t.id));
        const seenMemberTeamIds = new Set();
        const memberTeams = [];
        for (const team of memberTeamResults.flat()) {
            if (captainTeamIds.has(team.id) || seenMemberTeamIds.has(team.id)) continue;
            seenMemberTeamIds.add(team.id);
            memberTeams.push(team);
        }
        memberTeams.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

        // Mark each team with the user's role
        const ownTeams = (captainTeams || []).map(t => ({ ...t, user_role: 'captain' }));
        const addedTeams = memberTeams.map(t => ({ ...teamForMember(t), user_role: 'member' }));

        res.json({ success: true, teams: ownTeams, teams_added_you: addedTeams });
    } catch (err) {
        console.error("Get Teams Error:", err);
        res.status(500).json({ message: "Failed to fetch teams" });
    }
};

/** Last 4 digits only, e.g. 9492085123 -> XXXXXX5123. */
const maskTail = (value, visible = 4, groupWith = "") => {
    const digits = String(value ?? "").replace(/\D/g, "");
    if (!digits) return "";
    if (digits.length <= visible) return digits;
    const masked = "X".repeat(digits.length - visible) + digits.slice(-visible);
    if (!groupWith) return masked;
    return masked.replace(/(.{4})(?=.)/g, `$1${groupWith}`);
};

/**
 * Look up a player by their public player id, so a captain can add them to a
 * team.
 *
 * Mobile and Aadhaar are masked. This endpoint is reachable by any logged-in
 * user for any player id, and player ids are sequential (P1770, P1771, …), so
 * returning them in full let one account walk the range and harvest every
 * player's phone number and Aadhaar. The captain only needs enough to confirm
 * they picked the right person — the name and age do that.
 *
 * Masking here rather than in the UI is deliberate: the values must not reach
 * the browser at all. Callers that need to act on the member (notifications,
 * registration) resolve them by `id` / `player_id`, both still returned.
 */
export const lookupPlayer = async (req, res) => {
    try {
        const { playerId } = req.params;
        const { data: player, error } = await supabaseAdmin.from('users').select('id, first_name, last_name, dob, age, gender, mobile, player_id, aadhaar').ilike('player_id', playerId).maybeSingle();
        if (error || !player) return res.status(404).json({ success: false, message: "Player ID not found" });

        let age = "";
        if (player.dob) {
            const ageDt = new Date(Date.now() - new Date(player.dob).getTime());
            age = Math.abs(ageDt.getUTCFullYear() - 1970).toString();
        }
        // Birth year + gender let the registration page check the member
        // against a category's age/gender rule the moment they are added. The
        // server re-checks at registration either way. Same leniency as the
        // server: no DOB/age on file → null, and the age rule is not applied.
        let birthYear = null;
        const dobDate = player.dob ? new Date(player.dob) : null;
        if (dobDate && !Number.isNaN(dobDate.getTime())) birthYear = dobDate.getFullYear();
        else if (Number(player.age) > 0) birthYear = new Date().getFullYear() - Number(player.age);

        res.json({
            success: true,
            player: {
                id: player.id,
                player_id: player.player_id,
                // Decided server-side from the verified token, so the client
                // never has to guess which id format identifies "me".
                is_self: player.id === req.user?.id,
                name: `${player.first_name} ${player.last_name}`,
                age,
                gender: player.gender || null,
                birth_year: birthYear,
                mobile: maskTail(player.mobile),
                aadhaar: maskTail(player.aadhaar, 4, "-"),
            }
        });
    } catch (err) {
        console.error("Player Lookup Error:", err);
        res.status(500).json({ success: false, message: "Lookup failed" });
    }
};

// A captain building a big squad stays well under this; it stops one account
// from walking through numbers to collect names.
const MOBILE_LOOKUPS = 60;
const MOBILE_LOOKUP_WINDOW_SECONDS = 15 * 60;

/**
 * GET /api/teams/players-by-mobile/:mobile
 * Every player account on one number (a family shares it), for a captain to
 * pick from. An empty list means the number is not registered. Masked exactly
 * as in lookupPlayer.
 */
export const lookupPlayersByMobile = async (req, res) => {
    try {
        const mobile = normalizeIndianMobile(req.params.mobile);
        if (!mobile) return res.status(400).json({ success: false, code: "INVALID_MOBILE", message: INDIAN_MOBILE_MESSAGE });
        if (!(await takeAttempt(`team-mobile:${req.user.id}`, MOBILE_LOOKUPS, MOBILE_LOOKUP_WINDOW_SECONDS))) {
            return res.status(429).json({ success: false, code: "TOO_MANY", message: "Too many searches. Please try again in a few minutes." });
        }
        const { data, error } = await supabaseAdmin.from('users')
            .select('id, first_name, last_name, name, dob, age, gender, mobile, player_id, aadhaar')
            .eq('role', 'player').eq('mobile', mobile)
            .order('created_at', { ascending: true });
        if (error) throw error;
        const thisYear = new Date().getFullYear();
        res.json({
            success: true,
            mobile,
            players: (data || []).filter((p) => p.player_id).map((p) => {
                const birthYear = resolveBirthYear(p, thisYear);
                return {
                    id: p.id,
                    player_id: p.player_id,
                    is_self: p.id === req.user.id,
                    name: `${p.first_name || ""} ${p.last_name || ""}`.trim() || p.name || p.player_id,
                    age: p.dob ? String(new Date(Date.now() - new Date(p.dob).getTime()).getUTCFullYear() - 1970) : p.age ? String(p.age) : "",
                    gender: p.gender || null,
                    birth_year: birthYear,
                    mobile: maskTail(p.mobile),
                    aadhaar: maskTail(p.aadhaar, 4, "-"),
                };
            }),
        });
    } catch (err) {
        console.error("Players By Mobile Error:", err);
        res.status(500).json({ success: false, message: "Lookup failed" });
    }
};

/** A valid guest, or the reason: bad details, or the person does have an account. */
const resolveGuest = async (input) => {
    const built = buildGuestMember(input);
    if (built.error) return built;
    const existing = await findSamePlayer(built.member.guest_mobile, built.member.name);
    if (existing) {
        return {
            code: "HAS_ACCOUNT",
            error: `${built.member.name} is already registered on this number${existing.player_id ? ` (${existing.player_id})` : ""}. Choose them from the list instead.`,
        };
    }
    return built;
};

/**
 * The captain is always part of the team implicitly, so a member list must not
 * contain them (or the same player twice). Returns an error message, or null.
 */
const validateTeamMembers = (members, captainId) => {
    const list = Array.isArray(members) ? members : [];
    const seen = new Set();
    for (const m of list) {
        const key = m?.id || m?.player_id;
        if (!key) continue;
        if (captainId && m?.id === captainId) return "You are the captain and already part of the team. Add other players as members.";
        if (seen.has(key)) return "The same player is added more than once.";
        seen.add(key);
    }
    return null;
};

const MAX_TEAM_MEMBERS = 50;

/**
 * Teams are made only from players who already have an account. Each member
 * the browser sends is looked up by id / Player ID and stored as the account
 * they are (id, Player ID, name from the account); anyone who cannot be found,
 * the captain, or the same account twice is refused with a message the
 * captain can act on. Returns { error } or { members }.
 */
const resolveTeamMembers = async (members, captainId) => {
    const list = Array.isArray(members) ? members : [];
    if (list.length === 0) return { members: [] };
    if (list.length > MAX_TEAM_MEMBERS) return { error: `A team can have at most ${MAX_TEAM_MEMBERS} members.` };

    const ids = new Set();
    const codes = new Set();
    for (const m of list) {
        if (isGuestMember(m)) continue;
        if (isUuid(m?.id)) ids.add(m.id.trim());
        const code = String(m?.player_id ?? "").trim();
        if (code) { codes.add(code); codes.add(code.toUpperCase()); }
    }
    const fields = "id, player_id, first_name, last_name, name, role";
    const [byIdRows, byCodeRows] = await Promise.all([
        ids.size ? supabaseAdmin.from('users').select(fields).in('id', [...ids]) : { data: [] },
        codes.size ? supabaseAdmin.from('users').select(fields).in('player_id', [...codes]) : { data: [] },
    ]);
    if (byIdRows.error) throw byIdRows.error;
    if (byCodeRows.error) throw byCodeRows.error;
    const byId = new Map();
    const byCode = new Map();
    for (const u of [...(byIdRows.data || []), ...(byCodeRows.data || [])]) {
        if (u.role !== 'player') continue;
        byId.set(String(u.id), u);
        if (u.player_id) byCode.set(String(u.player_id).toUpperCase(), u);
    }

    const seen = new Set();
    const resolved = [];
    for (const m of list) {
        if (isGuestMember(m)) {
            const guest = await resolveGuest(m);
            if (guest.error) return { error: guest.error };
            if (seen.has(guest.member.id)) return { error: "The same player is added more than once." };
            seen.add(guest.member.id);
            resolved.push(guest.member);
            continue;
        }
        const user = (isUuid(m?.id) && byId.get(m.id.trim()))
            || (m?.player_id && byCode.get(String(m.player_id).trim().toUpperCase()))
            || null;
        const label = m?.name || m?.player_id || "A player";
        if (!user) return { error: `${label} is not a registered player. Add players by their Player ID.` };
        if (String(user.id) === String(captainId)) return { error: "You are the captain and already part of the team. Add other players as members." };
        if (seen.has(String(user.id))) return { error: "The same player is added more than once." };
        seen.add(String(user.id));
        const name = `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.name || m?.name || "";
        resolved.push({ ...withoutGuestFields(m), id: user.id, player_id: user.player_id, name });
    }
    return { members: resolved };
};

/** The same people, whatever order they were added in. */
const sameRoster = (a, b) => {
    const left = Array.isArray(a) ? a : [];
    const right = Array.isArray(b) ? b : [];
    const upper = (v) => String(v ?? "").trim().toUpperCase();
    const samePerson = (x, y) => (!!upper(x?.player_id) && upper(x.player_id) === upper(y?.player_id))
        || (!!upper(x?.id) && upper(x.id) === upper(y?.id));
    return left.length > 0 && left.length === right.length
        && left.every((x) => right.some((y) => samePerson(x, y)));
};

/**
 * The captain's existing pair or team with exactly these players in this sport,
 * or null. Deleted teams do not count.
 */
export const findSameTeam = async (captainId, sport, members, exceptId) => {
    const { data, error } = await supabaseAdmin.from('player_teams').select('*').eq('captain_id', captainId)
        .or('status.is.null,status.neq.deleted')
        .order('created_at', { ascending: false });
    if (error) throw error;
    const wanted = String(sport || "").trim().toLowerCase();
    return (data || []).find((t) => t.id !== exceptId
        && String(t.sport || "").trim().toLowerCase() === wanted
        && sameRoster(t.members, members)) || null;
};

const refuseDuplicateTeam = (res, team) => res.status(409).json({
    success: false,
    code: "DUPLICATE_TEAM",
    message: `You already have a ${team.members.length === 1 ? "pair" : "team"} with these players: "${team.team_name}". Use that one.`,
    team,
});

export const createTeam = async (req, res) => {
    try {
        const { team_name, sport, members } = req.body;
        const userId = req.user.id;

        const memberError = validateTeamMembers(members, userId);
        if (memberError) return res.status(400).json({ success: false, message: memberError });
        const checked = await resolveTeamMembers(members, userId);
        if (checked.error) return res.status(400).json({ success: false, message: checked.error });
        const realMembers = checked.members;

        const same = await findSameTeam(userId, sport, realMembers);
        if (same) return refuseDuplicateTeam(res, same);

        const { data: profile } = await supabaseAdmin.from('users').select('first_name, last_name, mobile').eq('id', userId).maybeSingle();
        const captainName = profile ? `${profile.first_name} ${profile.last_name}`.trim() : "Unknown";
        const captainMobile = profile?.mobile || "";

        const { data, error } = await supabaseAdmin.from('player_teams').insert([{ team_name, sport, captain_id: userId, captain_name: captainName, captain_mobile: captainMobile, members: realMembers }]).select().maybeSingle();
        if (error) throw error;

        // Notify team members (async, non-blocking)
        notifyTeamMembers(realMembers, team_name, captainName).catch(e => console.error('Notify members error:', e));

        res.json({ success: true, team: data });
    } catch (err) {
        console.error("Create Team Error:", err);
        res.status(500).json({ message: "Failed to create team" });
    }
};

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";

/** "Ravi & Raju" — the name the registration page gives a pair left unnamed. */
export const autoTeamName = (captainName, members) => {
    const names = [firstName(captainName), ...(Array.isArray(members) ? members : []).map((m) => firstName(m?.name))].filter(Boolean);
    return names.length > 1 ? names.join(" & ") : `${firstName(captainName) || "My"}'s team`;
};

/**
 * Is this name just the players' first names joined ("&" or "/", any case,
 * ignoring a trailing "[tag]" like seeded "[seed-mc]")?
 */
export const isAutoTeamName = (teamName, captainName, members) => {
    const names = [firstName(captainName), ...(Array.isArray(members) ? members : []).map((m) => firstName(m?.name))]
        .filter(Boolean).map((n) => n.toLowerCase());
    if (names.length < 2) return false;
    const normalized = String(teamName || "").replace(/\s*\[[^\]]*\]\s*$/, "").trim().toLowerCase().replace(/\s+/g, " ");
    return [" & ", " / ", " and "].some((sep) => normalized === names.join(sep));
};

/** Who is on a roster, order-insensitive: sorted uuid / player-code keys. */
const memberKeySet = (members) =>
    (Array.isArray(members) ? members : [])
        // Someone without an account is also their date of birth and gender:
        // typing them in again with others is a change of player.
        .map((m) => String(m?.id || m?.player_id || m?.mobile || m?.name || "").trim().toLowerCase()
            + (isGuestMember(m) ? `|${m.dob}|${m.gender}` : ""))
        .filter(Boolean)
        .sort();

/**
 * Name of an event this team holds an active (pending or confirmed) entry in
 * that has not finished yet, or null. Past events do not lock the team, so a
 * pair can be reshuffled for next season.
 */
const activeRegistrationEventName = async (teamId) => {
    const { data: regs, error } = await supabaseAdmin
        .from("event_registrations")
        .select("id, events ( name, start_date, end_date )")
        .eq("team_id", teamId)
        .not("status", "in", INACTIVE_STATUS_FILTER);
    if (error) throw error;

    const today = new Date().toISOString().slice(0, 10);
    const live = (regs || []).find((r) => {
        const ev = Array.isArray(r.events) ? r.events[0] : r.events;
        const lastDay = String(ev?.end_date || ev?.start_date || "").slice(0, 10);
        return !lastDay || lastDay >= today;
    });
    if (!live) return null;
    const ev = Array.isArray(live.events) ? live.events[0] : live.events;
    return ev?.name ? `"${ev.name}"` : "an upcoming event";
};

export const updateTeam = async (req, res) => {
    try {
        const { id } = req.params;
        const { team_name, sport, members } = req.body;
        const userId = req.user.id;

        const { data: team, error: fetchError } = await supabaseAdmin.from('player_teams').select('*').eq('id', id).maybeSingle();
        if (fetchError || !team || team.status === "deleted") return res.status(404).json({ message: "Team not found" });
        if (team.captain_id !== userId) return res.status(403).json({ message: "Unauthorized" });

        // A body without `members` (e.g. a rename) keeps the roster as it is,
        // rather than wiping it.
        let nextMembers = Array.isArray(members) ? members : (team.members || []);

        const memberError = validateTeamMembers(nextMembers, userId);
        if (memberError) return res.status(400).json({ success: false, message: memberError });

        // Members without an account: one already on the team is kept exactly as
        // stored, one typed in now carries no id and is checked below.
        const storedGuests = new Map((team.members || []).filter(isGuestMember).map((m) => [String(m.id), m]));
        nextMembers = nextMembers.map((m) => storedGuests.get(String(m?.id)) || (isGuestMember(m) ? { ...m, id: undefined } : withoutGuestFields(m)));

        // Only the players being added are looked up: members already on the
        // team (some old ones are known by mobile number alone) stay as they are.
        const onTeam = new Set((team.members || []).flatMap((m) => [m?.id, m?.player_id, m?.mobile])
            .filter(Boolean).map((v) => String(v).trim().toUpperCase()));
        const isNewMember = (m) => isGuestMember(m) ? !storedGuests.has(String(m.id)) : ![m?.id, m?.player_id, m?.mobile].filter(Boolean)
            .some((v) => onTeam.has(String(v).trim().toUpperCase()));
        const additions = nextMembers.filter(isNewMember);
        if (additions.length > 0) {
            const checked = await resolveTeamMembers(additions, userId);
            if (checked.error) return res.status(400).json({ success: false, message: checked.error });
            const real = new Map(additions.map((m, i) => [m, checked.members[i]]));
            nextMembers = nextMembers.map((m) => real.get(m) || m);
            const repeated = validateTeamMembers(nextMembers, userId);
            if (repeated) return res.status(400).json({ success: false, message: repeated });
        }

        // Roster lock: a registered pair/squad is who was entered and paid for.
        // While the team holds an active entry in an event that has not
        // finished, its players cannot change — otherwise the captain could
        // swap in someone ineligible, or someone already entered in that
        // category, after the checks ran. Renaming is still allowed.
        if (memberKeySet(team.members).join("|") !== memberKeySet(nextMembers).join("|")) {
            const lockedFor = await activeRegistrationEventName(id);
            if (lockedFor) {
                return res.status(400).json({
                    success: false,
                    code: "TEAM_LOCKED",
                    message: `"${team.team_name}" is registered for ${lockedFor}, so its players can't be changed until that event is over. You can still rename the team.`,
                });
            }
        }

        // A pair named after its players ("Ravi & Raju", seeded "ravi / raju")
        // must not keep a removed partner's name. If the name is still the
        // auto-generated one and the captain didn't type a new one, rename it
        // to the new roster. A name the captain chose is never touched.
        let nextName = team_name ?? team.team_name;
        const rosterChanged = memberKeySet(team.members).join("|") !== memberKeySet(nextMembers).join("|");
        if (rosterChanged && nextName === team.team_name && isAutoTeamName(team.team_name, team.captain_name, team.members)) {
            nextName = autoTeamName(team.captain_name, nextMembers);
        }

        // Editing must not turn this team into a copy of another one. A plain
        // rename is never refused, so older duplicates stay editable.
        if (rosterChanged || (sport !== undefined && String(sport || "").toLowerCase() !== String(team.sport || "").toLowerCase())) {
            const same = await findSameTeam(userId, sport ?? team.sport, nextMembers, team.id);
            if (same) return refuseDuplicateTeam(res, same);
        }

        const { data: updatedTeam, error } = await supabaseAdmin.from('player_teams').update({ team_name: nextName, sport, members: nextMembers }).eq('id', id).select().maybeSingle();
        if (error) throw error;

        // Find newly added members and notify them
        const oldMemberIds = new Set((team.members || []).map(m => m.id || m.player_id || m.mobile));
        const newMembers = nextMembers.filter(m => {
            const key = m.id || m.player_id || m.mobile;
            return key && !oldMemberIds.has(key);
        });
        if (newMembers.length > 0) {
            const captainName = team.captain_name || 'Your captain';
            notifyTeamMembers(newMembers, team_name || team.team_name, captainName).catch(e => console.error('Notify members error:', e));
        }

        res.json({ success: true, team: updatedTeam });
    } catch (err) {
        console.error("Update Team Error:", err);
        res.status(500).json({ message: "Failed to update team" });
    }
};

export const deleteTeam = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.id;

        const { data: team, error: fetchError } = await supabaseAdmin.from('player_teams').select('*').eq('id', id).maybeSingle();
        if (fetchError || !team) return res.status(404).json({ message: "Team not found" });
        if (team.captain_id !== userId) return res.status(403).json({ message: "Unauthorized" });

        // Blocked only while the team holds an active (pending or confirmed)
        // entry in an event that has not finished. Once the event is over, or
        // the entry was rejected/cancelled, the captain may delete it.
        const lockedFor = await activeRegistrationEventName(id);
        if (lockedFor) {
            return res.status(400).json({
                success: false,
                code: "TEAM_LOCKED",
                message: `"${team.team_name}" is registered for ${lockedFor}. You can delete it after the event is over, or if that registration is cancelled.`,
            });
        }

        // A team that was ever entered in an event is retired, not removed:
        // event_registrations.team_id is ON DELETE SET NULL, so a hard delete
        // would strip the partner/squad from past registrations, draws and
        // results. Retired teams vanish from the player's lists and pickers.
        const { data: pastRegs, error: pastErr } = await supabaseAdmin
            .from('event_registrations').select('id').eq('team_id', id).limit(1);
        if (pastErr) throw pastErr;

        const { error } = pastRegs?.length
            ? await supabaseAdmin.from('player_teams').update({ status: 'deleted' }).eq('id', id)
            : await supabaseAdmin.from('player_teams').delete().eq('id', id);
        if (error) throw error;
        res.json({ success: true, message: "Team deleted successfully" });
    } catch (err) {
        console.error("Delete Team Error:", err);
        res.status(500).json({ message: "Failed to delete team" });
    }
};
