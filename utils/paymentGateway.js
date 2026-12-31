// How an event takes entry fees, stored in events.payment_gateway (plain text):
//   "manual"   — player pays to the event's QR/UPI and uploads a screenshot
//   "razorpay" — player pays online, registration is confirmed instantly
//   "both"     — the player picks one of the two at checkout
//   "cash"     — player pays the organiser in cash and enters the amount; an
//                admin verifies it, as for a QR payment
// Cash can also be added to any of the first three: "manual_cash",
// "razorpay_cash", "both_cash".
// NULL or anything unrecognised is treated as "manual", the column default.
export const PAYMENT_GATEWAYS = ["manual", "razorpay", "both", "cash", "manual_cash", "razorpay_cash", "both_cash"];

export const normalizePaymentGateway = (value) =>
    PAYMENT_GATEWAYS.includes(value) ? value : "manual";

/** The value without its cash part ("manual_cash" -> "manual"; "cash" stays). */
const withoutCash = (value) => normalizePaymentGateway(value).replace(/_cash$/, "");

export const acceptsCash = (value) => /^(?:.+_)?cash$/.test(normalizePaymentGateway(value));

export const acceptsRazorpay = (value) => {
    const gateway = withoutCash(value);
    return gateway === "razorpay" || gateway === "both";
};

export const acceptsManual = (value) => {
    const gateway = withoutCash(value);
    return gateway === "manual" || gateway === "both";
};

// Fields that make up an event's payment settings. Fixed at creation; after
// that only a superadmin may change them.
export const PAYMENT_SETTING_FIELDS = ["payment_gateway", "payment_qr_image", "upi_id"];
