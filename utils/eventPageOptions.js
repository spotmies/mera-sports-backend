// events.page_options: the organiser's yes/no settings for an event. Anything
// switched off is not stored, and an event with everything off stores null.
//
//   tshirtRequired  true
//   address         { enabled, fields: { flat, address, community, corporate, institution } }
//                   each field "off" | "optional" | "mandatory"
//   description     { enabled, text }
//   amenities       { enabled, items: [...], other }
//   prizeMoney      { enabled, text }
//   organiser       { enabled, name, contact, logo }
//   adPlacements    { "<ad slot>": { mode: "none" } | { mode: "pick", ids: [advertisement ids] } }
//                   this event's own choice for the branding slots in AD_SLOTS; a slot left
//                   out means automatic (the player site picks from the Advertisements list)
//   schedule        { enabled }  — turns on the player-side Schedule section; its posts
//                   (text, image or PDF) are event_news rows with section = 'schedule'

export const ADDRESS_FIELDS = ["flat", "address", "community", "corporate", "institution"];
export const AMENITIES = ["washroom", "meals", "drinking_water", "parking", "first_aid", "changing_room"];

// Branding slots an event may set for itself, and how many ads each can hold.
export const AD_SLOTS = {
    "tournament-header": 1,
    "tournament-presented": 1,
    "tournament-offer": 2,
    "registration-credit": 1,
    "confirmation-offer": 2,
};
const AD_ID = /^[0-9a-f-]{36}$/i;

const LIMITS = { description: 3000, amenitiesOther: 300, prizeMoney: 1000, organiserName: 150, organiserContact: 150 };

const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

// An uploaded image (data: URL) or one already stored.
const isLogo = (value) => typeof value === "string" && (/^data:image\//.test(value) || /^https?:\/\//.test(value));

/**
 * Cleans what an admin sent. Returns { value } (null = everything off) or
 * { error } when a switched-on item is left empty.
 */
export const normalizePageOptions = (input) => {
    if (input === null || input === undefined) return { value: null };
    if (typeof input !== "object" || Array.isArray(input)) return { error: "Invalid event settings" };
    const value = {};

    if (input.tshirtRequired === true) value.tshirtRequired = true;

    if (input.address?.enabled === true) {
        const fields = {};
        for (const key of ADDRESS_FIELDS) {
            const mode = input.address.fields?.[key];
            fields[key] = mode === "optional" || mode === "mandatory" ? mode : "off";
        }
        if (ADDRESS_FIELDS.every((key) => fields[key] === "off")) {
            return { error: "Address is on: choose at least one address field to ask for, or switch it off" };
        }
        value.address = { enabled: true, fields };
    }

    if (input.description?.enabled === true) {
        const body = text(input.description.text, LIMITS.description);
        if (!body) return { error: "Event description is on: type the description, or switch it off" };
        value.description = { enabled: true, text: body };
    }

    if (input.amenities?.enabled === true) {
        const items = AMENITIES.filter((key) => Array.isArray(input.amenities.items) && input.amenities.items.includes(key));
        const other = text(input.amenities.other, LIMITS.amenitiesOther);
        if (items.length === 0 && !other) return { error: "Amenities is on: tick at least one, or switch it off" };
        value.amenities = { enabled: true, items, other };
    }

    if (input.prizeMoney?.enabled === true) {
        const body = text(input.prizeMoney.text, LIMITS.prizeMoney);
        if (!body) return { error: "Prize money is on: type the prize details, or switch it off" };
        value.prizeMoney = { enabled: true, text: body };
    }

    if (input.schedule?.enabled === true) value.schedule = { enabled: true };

    if (input.adPlacements && typeof input.adPlacements === "object" && !Array.isArray(input.adPlacements)) {
        const placements = {};
        for (const [slot, max] of Object.entries(AD_SLOTS)) {
            const choice = input.adPlacements[slot];
            if (choice?.mode === "none") {
                placements[slot] = { mode: "none" };
            } else if (choice?.mode === "pick") {
                const ids = [...new Set((Array.isArray(choice.ids) ? choice.ids : []).filter((id) => typeof id === "string" && AD_ID.test(id)))].slice(0, max);
                if (ids.length === 0) return { error: "Ad placements: choose at least one ad for each slot set to 'Choose ads', or set it back to Automatic" };
                placements[slot] = { mode: "pick", ids };
            }
        }
        if (Object.keys(placements).length > 0) value.adPlacements = placements;
    }

    if (input.organiser?.enabled === true) {
        const name = text(input.organiser.name, LIMITS.organiserName);
        if (!name) return { error: "Organised by is on: type the organiser's name, or switch it off" };
        value.organiser = {
            enabled: true,
            name,
            contact: text(input.organiser.contact, LIMITS.organiserContact),
            logo: isLogo(input.organiser.logo) ? input.organiser.logo : "",
        };
    }

    return { value: Object.keys(value).length > 0 ? value : null };
};
