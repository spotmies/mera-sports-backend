/**
 * What a coach or institute head may enter, for the players on their list.
 *
 * Every rule is the player's own: the same validation a player's registration
 * goes through, run for the chosen player (the captain, for a pair or team).
 * Choices made together are checked one after another, each seeing the ones
 * before it, so one payment cannot enter a player twice, overfill a category or
 * break "one category per player".
 *
 * Nothing here writes anything. A pair or team that does not exist yet is
 * checked as it would be saved, and is only saved once the entry is recorded.
 */
import crypto from "crypto";
import { supabaseAdmin } from "../config/supabaseClient.js";
import { autoTeamName, findSameTeam } from "../controllers/teamController.js";
import { calculateAge } from "./age.js";
import { assertCommunityAllowed, COMMUNITY_RESTRICTED_CODE } from "./communityRestriction.js";
import { resolveEventByIdentifier } from "./eventResolver.js";
import { normalizeGender } from "./playerProfileFields.js";
import {
    assertPlayerEligible, badRequest, categoryLabel, categoryParticipants, countCategoryEntries,
    eventAgeYear, eventParticipants, findEventCategory, holderKey, isSingleCategoryOnly, isTeamMatchType,
    loadActiveEventEntries, normalizeEventCategories, resolveBirthYear, validateRegistrationEntries,
} from "./registrationRules.js";
import { categoryClosedReason } from "./registrationWindow.js";

export const MAX_SELECTIONS = 100;

const PLAYER_FIELDS = "id, player_id, first_name, last_name, gender, dob, age, apartment, institute_name, mobile, email, role";

export const playerName = (u) => `${u?.first_name || ""} ${u?.last_name || ""}`.trim() || "A player";
const namedPlayer = (u) => (u?.player_id ? `${playerName(u)} (${u.player_id})` : playerName(u));
const brief = (u) => ({ id: u.id, playerId: u.player_id || null, name: playerName(u) });

const closedMessage = (label) => `Registration for "${label}" has closed.`;

/** The players on an account's list who can be entered: user id -> user. */
export const loadRosterPlayers = async (accountId) => {
    const { data: rows, error } = await supabaseAdmin
        .from("institute_players").select("player_id").eq("account_id", accountId).eq("status", "active");
    if (error) throw error;
    const ids = (rows || []).map((r) => r.player_id);
    const players = new Map();
    for (let i = 0; i < ids.length; i += 150) {
        const { data, error: userError } = await supabaseAdmin.from("users").select(PLAYER_FIELDS).in("id", ids.slice(i, i + 150));
        if (userError) throw userError;
        (data || []).filter((u) => u.role === "player").forEach((u) => players.set(String(u.id), u));
    }
    return players;
};

const rawCategory = (event, cat) =>
    (Array.isArray(event.categories) ? event.categories : [])
        .find((c) => c && typeof c === "object" && String(c.id) === String(cat.id)) || null;

/** Closed by hand, or past the last date — judged as the player site does. */
export const isClosed = (event, cat) => Boolean(categoryClosedReason(rawCategory(event, cat) || cat, event.end_date));

/** Under-17 categories need a document when the event asks for one. */
export const needsDocument = (event, cat) => {
    if (event.is_document_required !== true) return false;
    const raw = rawCategory(event, cat);
    if (raw?.ageLimit && Number(raw.ageLimit) <= 17) return true;
    const match = String(cat.name || "").match(/(?:U|Under)[-\s]?(\d+)/i);
    return match ? Number.parseInt(match[1], 10) <= 17 : false;
};

/** A team member as the player app stores one. */
const teamMember = (u) => {
    const birthYear = resolveBirthYear(u, new Date().getFullYear());
    const age = u.dob ? calculateAge(u.dob) : u.age;
    return {
        id: u.id,
        player_id: u.player_id || "",
        name: playerName(u),
        age: age || age === 0 ? String(age) : "N/A",
        gender: u.gender || null,
        birth_year: birthYear,
        mobile: u.mobile ? `XXXXXX${String(u.mobile).slice(-4)}` : "N/A",
        aadhaar: "N/A",
    };
};

const teamSport = (event, cat) => (cat.sportName ? cat.sportName.toLowerCase() : event.sport) || "Sport";

const communityMessage = (event, user) => {
    const note = String(event.community_restriction_message || "").trim();
    return `${namedPlayer(user)} cannot be entered: this event is restricted to selected communities, and theirs is not on its list.`
        + (note ? `\n\nNote from the organiser: ${note}` : "");
};

const communityRefusal = async (event, user) => {
    try {
        await assertCommunityAllowed(event, user);
        return null;
    } catch (err) {
        if (err.code !== COMMUNITY_RESTRICTED_CODE) throw err;
        return communityMessage(event, user);
    }
};

/** What a request asks for, in one shape. Throws a 400 when it is unusable. */
export const normalizeSelections = (input) => {
    if (!Array.isArray(input) || input.length === 0) throw badRequest("Choose at least one entry.", "NO_ENTRIES");
    if (input.length > MAX_SELECTIONS) throw badRequest(`At most ${MAX_SELECTIONS} entries can be paid at once.`, "TOO_MANY_ENTRIES");
    return input.map((s) => ({
        eventId: String(s?.eventId ?? "").trim(),
        categoryId: String(s?.categoryId ?? "").trim(),
        playerIds: (Array.isArray(s?.playerIds) ? s.playerIds : []).map((id) => String(id ?? "").trim()).filter(Boolean),
        teamName: String(s?.teamName ?? "").trim().replace(/\s+/g, " ").slice(0, 80),
    }));
};

const eventLoader = () => {
    const seen = new Map();
    return async (identifier) => {
        if (!seen.has(identifier)) seen.set(identifier, identifier ? await resolveEventByIdentifier(identifier, "*") : null);
        return seen.get(identifier);
    };
};

/**
 * Check the chosen entries in order.
 *
 * @param {object} args
 * @param {Map} args.roster            from loadRosterPlayers
 * @param {object[]} args.selections   from normalizeSelections
 * @param {boolean} [args.paid]        a QR payment already made: as for a player,
 *        a place filled or a last date passed since does not refuse it
 * @param {boolean} [args.override]    a super admin adding players: a closed or
 *        full category does not refuse (age, gender, duplicates still do)
 * @returns {{ lines: object[], working: Map }} `working` holds, per event id, the
 *        event's entries with the accepted choices added
 */
export const evaluateSelections = async ({ roster, selections, paid = false, override = false }) => {
    const loadEvent = eventLoader();
    const working = new Map();
    const lines = [];

    for (const [index, selection] of selections.entries()) {
        const line = {
            index, eventId: null, event: null, categoryId: selection.categoryId, ok: false, code: null, reason: null,
            label: "Category", fee: 0, players: [], teamName: null, group: null, team: null, needsDocument: false,
        };
        lines.push(line);
        const no = (reason, code) => Object.assign(line, { reason, code });

        const event = await loadEvent(selection.eventId);
        if (!event) { no("This event is no longer available.", "EVENT_NOT_FOUND"); continue; }
        line.eventId = event.id;
        line.event = event;

        const cat = findEventCategory(normalizeEventCategories(event), selection.categoryId);
        if (!cat) { no("This category is no longer part of the event.", "CATEGORY_NOT_FOUND"); continue; }
        line.categoryId = String(cat.id);
        line.label = categoryLabel(cat);

        const players = selection.playerIds.map((id) => roster.get(id));
        line.players = players.filter(Boolean).map(brief);
        if (players.length === 0) { no("Choose a player.", "NO_PLAYER"); continue; }
        if (players.some((p) => !p)) { no("A chosen player is not on your list.", "NOT_ON_LIST"); continue; }
        if (new Set(selection.playerIds).size !== players.length) { no("The same player is chosen twice.", "DUPLICATE_PLAYER"); continue; }

        const isTeam = isTeamMatchType(cat.matchType);
        if (!isTeam && players.length !== 1) { no(`"${line.label}" is entered by one player.`, "TEAM_SIZE"); continue; }
        if (isTeam && players.length < 2) { no(`Choose the ${/doubles/i.test(cat.matchType) ? "partner" : "team members"} for "${line.label}".`, "TEAM_REQUIRED"); continue; }
        if (!paid && !override && isClosed(event, cat)) { no(closedMessage(line.label), "CATEGORY_CLOSED"); continue; }

        if (!working.has(event.id)) working.set(event.id, [...(await loadActiveEventEntries(event))]);
        const entries = working.get(event.id);
        const [captain, ...others] = players;

        let teamId = null;
        let unsaved = null;
        let spec = null;
        if (isTeam) {
            const members = others.map(teamMember);
            const sport = teamSport(event, cat);
            const existing = await findSameTeam(captain.id, sport, members);
            const name = existing?.team_name || selection.teamName || autoTeamName(playerName(captain), members);
            teamId = existing?.id || crypto.randomUUID();
            spec = {
                existingId: existing?.id || null,
                team_name: name,
                sport,
                captain_id: captain.id,
                captain_name: playerName(captain),
                captain_mobile: captain.mobile || "",
                members,
            };
            if (!existing) unsaved = new Map([[teamId, { id: teamId, ...spec }]]);
            line.teamName = name;
        }

        try {
            const { fee, groups } = await validateRegistrationEntries({
                event,
                userId: captain.id,
                payingUser: captain,
                entries: [{ categoryId: String(cat.id), teamId }],
                ignoreSlots: paid || override,
                ignoreClosed: override,
                payerName: namedPlayer(captain),
                activeEntries: entries,
                unsavedTeams: unsaved,
            });
            const refusal = await communityRefusal(event, captain);
            if (refusal) { no(refusal, COMMUNITY_RESTRICTED_CODE); continue; }

            const group = { teamId: spec ? spec.existingId : null, categories: groups[0].categories, fee: groups[0].fee };
            Object.assign(line, { ok: true, fee, group, team: spec, needsDocument: needsDocument(event, cat) });
            entries.push({
                entry: group.categories[0],
                matchType: group.categories[0].matchType || null,
                payerId: String(captain.id),
                teamUserIds: isTeam ? players.map((p) => String(p.id)) : [],
            });
        } catch (err) {
            if (!err.statusCode || err.statusCode >= 500) throw err;
            no(err.message, err.code || null);
        }
    }
    return { lines, working };
};

/**
 * Every player on the list against one category, so those who cannot be chosen
 * are shown greyed out with the reason. `chosen` are the entries already picked.
 */
export const categoryOptions = async ({ roster, event, categoryId, chosen = [] }) => {
    const normalized = normalizeEventCategories(event);
    const cat = findEventCategory(normalized, String(categoryId));
    if (!cat) throw badRequest("This category is no longer part of the event.", "CATEGORY_NOT_FOUND");
    const label = categoryLabel(cat);
    const isTeam = isTeamMatchType(cat.matchType);

    const { working } = chosen.length ? await evaluateSelections({ roster, selections: chosen }) : { working: new Map() };
    const entries = working.get(event.id) || await loadActiveEventEntries(event);

    let closed = null;
    if (isClosed(event, cat)) closed = closedMessage(label);
    else if (cat.openings && countCategoryEntries(entries, cat) >= cat.openings) closed = `"${label}" is full.`;

    const holders = categoryParticipants(entries, [cat]).get(String(cat.id));
    const oneOnly = isSingleCategoryOnly(event) ? eventParticipants(entries, normalized) : null;
    const ageYear = eventAgeYear(event);

    const players = [];
    // The community rule reads the database, so it is asked once per affiliation.
    const verdicts = new Map();
    const refusalOf = async (user) => {
        const key = JSON.stringify([user.apartment || "", user.institute_name || ""]);
        if (!verdicts.has(key)) verdicts.set(key, Boolean(await communityRefusal(event, user)));
        return verdicts.get(key) ? communityMessage(event, user) : null;
    };
    for (const user of roster.values()) {
        let reason = null;
        try {
            assertPlayerEligible(user, [cat], playerName(user), ageYear);
        } catch (err) {
            if (!err.statusCode) throw err;
            reason = err.message;
        }
        if (!reason && holders.has(String(user.id))) reason = "Already entered in this category";
        const held = oneOnly?.get(holderKey(user.id, cat.sportKey));
        if (!reason && held) reason = `Already in "${held}" (one category per player)`;
        // Only the player who holds the entry (the captain) must be on a restricted event's list.
        const community = reason ? null : await refusalOf(user);
        if (!isTeam && community) reason = community;
        players.push({
            ...brief(user),
            gender: normalizeGender(user.gender) || null,
            dob: user.dob || null,
            eligible: !reason,
            reason,
            captainReason: isTeam ? community : null,
        });
    }
    players.sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.name.localeCompare(b.name));
    return { label, isTeam, closed, players };
};
