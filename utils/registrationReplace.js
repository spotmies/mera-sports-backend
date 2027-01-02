/**
 * Replace the player on a registration (admin only).
 *
 * One entry (one event_registrations row) of a SINGLES category passes from the
 * player who holds it to another player, before registration for that category
 * closes. The row keeps its registration number, amount and status; only
 * `player_id` changes, and the swap is written to `registration_changes`.
 *
 * Not covered here: Doubles / Team entries (the partner lives in a team roster
 * and is replaced there), and a category that already has a draw, league or
 * matches (an absent player is handled inside the draw).
 *
 * The rules are split from the controller so they can be tested without a
 * database: everything that needs a lookup is passed in.
 */
import { supabaseAdmin } from "../config/supabaseClient.js";
import { normalizeCategoryName, parseCategoryLabel } from "./categoryMatching.js";
import {
    assertPlayerEligible,
    badRequest,
    categoryLabel,
    categoryParticipants,
    eventAgeYear,
    eventParticipants,
    findEventCategory,
    holderKey,
    isActiveRegistrationStatus,
    isDoublesMatchType,
    isSingleCategoryOnly,
    isTeamMatchType,
    loadActiveEventEntries,
    normalizeEventCategories,
    SINGLE_CATEGORY_MESSAGE,
    SINGLE_CATEGORY_PER_SPORT_MESSAGE,
} from "./registrationRules.js";
import { formatDateIST } from "./dateFormat.js";
import { categoryClosedReason, istDayKey } from "./registrationWindow.js";
import { baseCategoryId, isMultiSport } from "./sportScope.js";

/** An entry can be replaced or cancelled only once its payment is verified. */
const VERIFIED_STATUSES = ["verified", "paid", "confirmed", "approved"];

/** Accounts that can hold a place in a category. */
const NON_PLAYER_ROLES = new Set(["admin", "superadmin", "institutehead"]);

const conflict = (message, code, extra = {}) => {
    const err = badRequest(message, code, extra);
    err.statusCode = 409;
    return err;
};

const userName = (u) => `${u?.first_name || ""} ${u?.last_name || ""}`.trim() || "A player";

/** The person as the admin sees them. */
export const playerSummary = (u) => ({
    id: u.id,
    playerId: u.player_id || null,
    name: userName(u),
    gender: u.gender || null,
    dob: u.dob || null,
    age: u.age ?? null,
    mobile: u.mobile || null,
});

/** The one category entry a row holds, or an error saying why it cannot be replaced. */
export const singleEntryOf = (reg) => {
    const list = Array.isArray(reg?.categories) ? reg.categories : (reg?.categories ? [reg.categories] : []);
    if (list.length !== 1) {
        throw conflict(
            "This registration holds more than one category, so it cannot be replaced from here.",
            "MULTIPLE_ENTRIES"
        );
    }
    return list[0];
};

/**
 * Whether a draw, league, heat or match already exists for the category. A
 * single-sport event may have rows keyed by the category's text (older draws),
 * so those are matched by name as well; a multi-sport event only by id, since
 * two sports can share a category name.
 */
export const categoryHasCompetitionData = async (event, cat) => {
    const eventId = event.id;
    const [brackets, matches, leagues] = await Promise.all([
        supabaseAdmin.from("event_brackets").select("category, category_id, bracket_data").eq("event_id", eventId),
        supabaseAdmin.from("matches").select("category_id").eq("event_id", String(eventId)),
        supabaseAdmin.from("leagues").select("category_id, category_label").eq("event_id", eventId),
    ]);
    for (const result of [brackets, matches, leagues]) {
        if (result.error) throw result.error;
    }

    const wantId = baseCategoryId(cat.id);
    const wantName = normalizeCategoryName(cat.name);
    const wantGender = String(cat.gender || "").toLowerCase();
    const multi = isMultiSport(event);

    const hit = (key) => {
        if (!key) return false;
        if (baseCategoryId(key) === wantId) return true;
        if (multi) return false;
        const parsed = parseCategoryLabel(baseCategoryId(key));
        if (!parsed.name || parsed.name !== wantName) return false;
        const gendered = wantGender && wantGender !== "mixed" && wantGender !== "open";
        return !parsed.gender || !gendered || parsed.gender === wantGender;
    };

    const rows = [
        ...(brackets.data || []).map((r) => [r.category_id, r.category, r.bracket_data?.sourceCategoryId]),
        ...(matches.data || []).map((r) => [r.category_id]),
        ...(leagues.data || []).map((r) => [r.category_id, r.category_label]),
    ];
    return rows.some((keys) => keys.some(hit));
};

const isTeamRow = (reg) => Boolean(reg?.team_id);

/**
 * The checks that do not depend on who is being replaced: the entry is active,
 * its category exists, is still open for registration, and has no draw, league
 * or matches. Returns { entry, cat, label, normalized }.
 */
export const loadEntryContext = async ({ reg, event, action = "replace" }) => {
    const adminCancel = action === "admin-cancel";
    const cancelling = adminCancel || action === "cancel";
    if (!isActiveRegistrationStatus(reg.status)) {
        throw conflict(`Only an active entry can be ${cancelling ? "cancelled" : "replaced"}. This one is ${String(reg.status || "inactive")}.`, "ENTRY_NOT_ACTIVE");
    }

    if (!VERIFIED_STATUSES.includes(String(reg.status || "").toLowerCase())) {
        throw conflict(
            `This entry can be ${cancelling ? "cancelled" : "replaced"} only after its payment is verified.`,
            "PAYMENT_NOT_VERIFIED"
        );
    }

    const entry = singleEntryOf(reg);
    const normalized = normalizeEventCategories(event);
    const cat = findEventCategory(normalized, String(entry?.id ?? ""));
    if (!cat) {
        throw conflict("This entry's category is no longer part of the event.", "CATEGORY_NOT_FOUND");
    }
    const teamCategory = isTeamMatchType(cat.matchType);
    if (isTeamRow(reg) !== teamCategory) {
        // A singles row that carries a team (old data), or a team category with no team.
        throw conflict(
            "This entry is stored in an older format and cannot be replaced from here. Contact support.",
            "LEGACY_ENTRY"
        );
    }
    const label = categoryLabel(cat);

    // Replacement is allowed until registration for the category closes: by the
    // organiser's switch or by the category's own last date.
    const rawCat = (Array.isArray(event.categories) ? event.categories : [])
        .find((c) => c && typeof c === "object" && String(c.id) === String(cat.id));
    const lastCancelDay = String(event.cancellation_last_date || "").slice(0, 10);
    if (cancelling && lastCancelDay) {
        if (!adminCancel && istDayKey() > lastCancelDay) {
            throw conflict(
                `The last date to cancel an entry (${formatDateIST(lastCancelDay)}) has passed. Contact the organiser.`,
                "CANCEL_DATE_PASSED",
                { categoryId: String(cat.id) }
            );
        }
    } else if (!adminCancel && categoryClosedReason(rawCat || cat)) {
        throw conflict(
            cancelling
                ? `Registration for "${label}" has closed, so the entry can no longer be cancelled.`
                : `Registration for "${label}" has closed, so its players can no longer be replaced.`,
            "REGISTRATION_CLOSED",
            { categoryId: String(cat.id) }
        );
    }

    if (await categoryHasCompetitionData(event, cat)) {
        throw conflict(
            cancelling
                ? `"${label}" already has a draw, league or matches, so the entry can no longer be cancelled here. Contact the organiser.`
                : `"${label}" already has a draw, league or matches, so a player cannot be swapped here. `
                    + "If a player is absent, handle it inside the draw.",
            "DRAW_EXISTS",
            { categoryId: String(cat.id) }
        );
    }
    return { entry, cat, label, normalized };
};

/** What the new player must satisfy, whatever role they take. */
const assertNewPlayerAllowed = async ({ event, cat, label, normalized, newUser }) => {
    if (!newUser) throw badRequest("No player found with that Player ID.", "PLAYER_NOT_FOUND");
    if (NON_PLAYER_ROLES.has(String(newUser.role || "").toLowerCase())) {
        throw badRequest("That account is not a player account.", "PLAYER_NOT_FOUND");
    }

    // The same checks a new registration goes through.
    assertPlayerEligible(newUser, [cat], `${userName(newUser)} (${newUser.player_id || "no Player ID"})`, eventAgeYear(event));

    const activeEntries = await loadActiveEventEntries(event);
    const holders = categoryParticipants(activeEntries, [cat]).get(String(cat.id));
    if (holders?.has(String(newUser.id))) {
        throw badRequest(`${userName(newUser)} is already registered in "${label}".`, "ALREADY_REGISTERED", { categoryId: String(cat.id) });
    }
    if (isSingleCategoryOnly(event)) {
        const held = eventParticipants(activeEntries, normalized).get(holderKey(newUser.id, cat.sportKey));
        if (held) {
            const message = isMultiSport(event) ? SINGLE_CATEGORY_PER_SPORT_MESSAGE : SINGLE_CATEGORY_MESSAGE;
            throw badRequest(`${userName(newUser)} is already registered in "${held}". ${message}`, "SINGLE_CATEGORY_ONLY", { categoryId: String(cat.id) });
        }
    }
};

/**
 * Singles: everything that must hold for `newUser` to take over `reg`, or an
 * Error with a message for the admin.
 *
 * @param {object} args
 * @param {object} args.reg       the event_registrations row being replaced
 * @param {object} args.event     the event (select *)
 * @param {object} args.newUser   the player who would take over (users row)
 */
export const assertCanReplace = async ({ reg, event, newUser }) => {
    if (isTeamRow(reg)) {
        throw conflict("This is a doubles or team entry: say which player is being replaced.", "TEAM_ENTRY");
    }
    const context = await loadEntryContext({ reg, event });
    if (newUser && String(newUser.id) === String(reg.player_id)) {
        throw badRequest("That player already holds this entry.", "SAME_PLAYER");
    }
    await assertNewPlayerAllowed({ event, ...context, newUser });
    return { entry: context.entry, cat: context.cat, label: context.label };
};

export const memberListOf = (team) => {
    if (Array.isArray(team?.members)) return team.members;
    if (typeof team?.members === "string") {
        try { return JSON.parse(team.members); } catch { return []; }
    }
    return [];
};

const sameCode = (a, b) => Boolean(a) && Boolean(b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();

/** The roster entry that is `user`, or -1. A member may be stored by uuid or by Player ID. */
const memberIndexOf = (members, user) =>
    members.findIndex((m) => (m?.id && String(m.id) === String(user.id)) || sameCode(m?.player_id, user.player_id));

/** The roster entry a player is stored as. */
export const memberFromUser = (u) => ({
    id: u.id,
    player_id: u.player_id || null,
    name: userName(u),
    gender: u.gender || null,
});

/**
 * Doubles / Team: replace one player of the entry: the captain (who is also
 * the one who registered) or a partner / team member. Returns what to write:
 * the roster the entry will have, who holds the entry, and the role replaced.
 *
 * @param {object} args
 * @param {object} args.reg       the entry
 * @param {object} args.event
 * @param {object} args.team      the entry's player_teams row
 * @param {object} args.oldUser   the player being replaced
 * @param {object} args.newUser   the player who takes their place
 */
export const assertCanReplaceInTeam = async ({ reg, event, team, oldUser, newUser }) => {
    if (!isTeamRow(reg)) {
        throw badRequest("This is a singles entry.", "NOT_A_TEAM_ENTRY");
    }
    if (!team || team.status === "deleted") {
        throw conflict("The team of this entry no longer exists.", "TEAM_NOT_FOUND");
    }
    const context = await loadEntryContext({ reg, event });

    if (!oldUser) throw badRequest("Choose the player to replace.", "OLD_PLAYER_REQUIRED");
    const members = memberListOf(team);
    const isCaptain = String(oldUser.id) === String(reg.player_id);
    const index = isCaptain ? -1 : memberIndexOf(members, oldUser);
    if (!isCaptain && index < 0) {
        throw conflict(`${userName(oldUser)} is not part of this entry.`, "NOT_IN_ENTRY");
    }

    if (newUser) {
        const same = String(newUser.id) === String(oldUser.id);
        const onTeam = same || String(newUser.id) === String(reg.player_id) || memberIndexOf(members, newUser) >= 0;
        if (onTeam) {
            throw badRequest(
                same ? "That player already holds this place." : `${userName(newUser)} is already part of this entry.`,
                "ALREADY_IN_ENTRY"
            );
        }
    }
    await assertNewPlayerAllowed({ event, ...context, newUser });

    const nextMembers = isCaptain ? members : members.map((m, i) => (i === index ? memberFromUser(newUser) : m));
    const role = isCaptain ? "captain" : isDoublesMatchType(context.cat.matchType) ? "partner" : "member";
    return {
        entry: context.entry,
        cat: context.cat,
        label: context.label,
        role,
        isCaptain,
        nextMembers,
        // The captain registered and paid; the replacement takes that over.
        nextCaptain: isCaptain ? newUser : null,
    };
};
