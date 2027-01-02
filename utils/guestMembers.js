/**
 * Team members without an account ("not registered").
 *
 * A captain may add someone who never signed up, with a mobile number, name,
 * date of birth and gender. They exist only inside player_teams.members:
 *
 *   { id, name, gender, dob, birth_year, guest: true, guest_mobile }
 *
 * - No users row, no Player ID, no login.
 * - The number is under `guest_mobile`, never `mobile`: several screens treat a
 *   member whose `mobile` is the same as an account's as that account, which
 *   would put the team on a whole family's dashboards.
 * - `id` is worked out from the number and the name, so the same person has the
 *   same id in every team and the "already entered" checks recognise them. It
 *   has the shape of a uuid because account look-ups by member id expect one.
 */
import crypto from "crypto";
import { normalizeIndianMobile, INDIAN_MOBILE_MESSAGE } from "./phone.js";
import { normalizeGender } from "./playerProfileFields.js";
import { istDayKey } from "./registrationWindow.js";
import { samePlayerKey } from "./samePlayer.js";

const NAME_MAX = 60;
const NAME = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]*$/u;
const GUEST_FIELDS = ["guest", "guest_mobile"];

export const isGuestMember = (m) => Boolean(m && typeof m === "object" && m.guest === true);

const guestIdOf = (mobile, name) => {
    const hex = crypto.createHmac("sha256", process.env.JWT_SECRET || "guest-member")
        .update(`guest|${samePlayerKey(mobile, name)}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** The person a saved guest is: always from the number and name, whatever id is stored. */
export const guestKey = (m) => guestIdOf(m.guest_mobile, m.name);

const isRealDate = (value) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** What the captain typed -> { member } to store, or { error } to show. */
export const buildGuestMember = (input) => {
    const name = String(input?.name ?? "").replace(/\s+/g, " ").trim();
    if (!name) return { error: "Enter the player's name." };
    if (name.length < 2 || name.length > NAME_MAX || !NAME.test(name)) {
        return { error: `Enter a valid name (letters only, 2 to ${NAME_MAX} characters).` };
    }
    const mobile = normalizeIndianMobile(input?.guest_mobile);
    if (!mobile) return { error: INDIAN_MOBILE_MESSAGE };
    const dob = String(input?.dob ?? "").trim();
    if (!isRealDate(dob) || dob < "1900-01-01") return { error: `Enter a valid date of birth for ${name}.` };
    if (dob > istDayKey()) return { error: `${name}'s date of birth cannot be in the future.` };
    const gender = normalizeGender(input?.gender);
    if (!gender) return { error: `Select the gender of ${name}.` };
    return {
        member: {
            id: guestIdOf(mobile, name),
            name, gender, dob,
            birth_year: Number(dob.slice(0, 4)),
            guest: true,
            guest_mobile: mobile,
        },
    };
};

/** A guest in the shape of a users row, for the age / gender / duplicate rules. */
export const guestAsUser = (m) => ({
    id: guestKey(m), player_id: null, first_name: m.name || "", last_name: "",
    gender: m.gender || null, dob: m.dob || null, age: null, mobile: null, role: "player", guest: true,
});

/** Drops the guest marks a browser may send on someone who is not a guest. */
export const withoutGuestFields = (m) => {
    if (!m || typeof m !== "object") return m;
    const copy = { ...m };
    for (const field of GUEST_FIELDS) delete copy[field];
    return copy;
};

/** A team as its other members may see it: a guest is just a name. */
export const teamForMember = (team) => (Array.isArray(team?.members) && team.members.some(isGuestMember)
    ? { ...team, members: team.members.map((m) => (isGuestMember(m) ? { id: m.id, name: m.name } : m)) }
    : team);

/** The guest called `name` on this roster; null when there is none, or more than one. */
export const guestByName = (members, name) => {
    const found = (members || []).filter((m) => isGuestMember(m) && m.name === name);
    return found.length === 1 ? found[0] : null;
};
