import dotenv from 'dotenv';
import { Resend } from 'resend';
import { generateReceiptPdf, receiptFilename } from './receiptPdf.js';
import { formatDateIST } from './dateFormat.js';

dotenv.config({ quiet: true });

const resend = new Resend(process.env.RESEND_API_KEY);

// Sender address — must use a domain verified in your Resend account.
// During onboarding Resend provides onboarding@resend.dev for testing.
const FROM_ADDRESS = process.env.RESEND_FROM || 'SPORTS PARAMOUNT <onboarding@resend.dev>';

/**
 * Send Event Registration Success Email (with PDF receipt attachment)
 * @param {string} toEmail - Recipient Email
 * @param {object} details - { playerName, eventName, registrationNo, amount, category, date, status }
 */
export const sendRegistrationEmail = async (toEmail, details) => {
    if (!toEmail) return false;

    const { playerName, eventName, registrationNo, amount, category, date } = details;

    const categoriesText = Array.isArray(category)
        ? category.map(c => {
            if (typeof c === 'object') {
                return `${c.sportName ? `${c.sportName}: ` : ''}${c.name}${c.gender ? ` (${c.gender})` : ''}${c.matchType ? ` - ${c.matchType}` : ''}`;
            }
            return c;
        }).join(', ')
        : category;

    // Manual payments wait for an admin to check the screenshot: no receipt yet.
    const isPending = /pending/i.test(String(details.status || ''));

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
            <div style="background-color: ${isPending ? '#F59E0B' : '#4F46E5'}; padding: 20px; text-align: center; color: white;">
                <h1 style="margin: 0;">${isPending ? 'Registration Received' : 'Registration Confirmed!'}</h1>
            </div>
            <div style="padding: 30px;">
                <p>Dear <strong>${playerName}</strong>,</p>
                <p>Your registration for <strong>${eventName}</strong> has been successfully received.${isPending ? ' It is pending verification by the organiser.' : ''}</p>

                <div style="background-color: #f9fafb; padding: 15px; border-radius: 6px; margin: 20px 0;">
                    <p style="margin: 5px 0;"><strong>Registration No:</strong> ${registrationNo}</p>
                    <p style="margin: 5px 0;"><strong>Event:</strong> ${eventName}</p>
                    <p style="margin: 5px 0;"><strong>Categories:</strong> ${categoriesText}</p>
                    <p style="margin: 5px 0;"><strong>Amount Paid:</strong> ₹${amount}</p>
                    <p style="margin: 5px 0;"><strong>Date:</strong> ${formatDateIST(date)}</p>
                    <p style="margin: 5px 0;"><strong>Status:</strong> <span style="text-transform: uppercase;">${details.status || 'Verified'}</span></p>
                </div>

                ${isPending
                    ? '<p>Your payment is being verified. Once the organiser approves it, you will receive your receipt by email and WhatsApp, and it will be available to download from the app.</p>'
                    : '<p>Your receipt is attached to this email as a PDF. Please carry a digital or physical copy to the venue for verification.</p><p>Good luck!</p>'}
            </div>
            <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
                &copy; ${new Date().getFullYear()} Sports Paramount. All rights reserved.
            </div>
        </div>
    `;

    // Build attachments — degrade gracefully if PDF generation fails
    let attachments = [];
    try {
        if (!isPending) {
            const pdfBuffer = await generateReceiptPdf(details);
            attachments = [{
                filename: receiptFilename(registrationNo),
                content: pdfBuffer.toString('base64'),
            }];
        }
    } catch (pdfErr) {
        console.error('Receipt PDF generation failed, sending email without attachment:', pdfErr.message);
    }

    try {
        const { error } = await resend.emails.send({
            from: FROM_ADDRESS,
            to: [toEmail],
            subject: isPending ? `Registration Received (Pending Verification): ${eventName}` : `Registration Confirmed: ${eventName}`,
            html,
            attachments,
        });

        if (error) {
            console.error('Resend error (sendRegistrationEmail):', error);
            return false;
        }
        return true;
    } catch (err) {
        console.error('Error sending registration email:', err);
        return false;
    }
};

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

/**
 * One email to a coach / institute about a payment for its players, in place of
 * a message per player.
 * @param {object} details - { accountName, heading, intro, amount, reference,
 *   lines: [{ playerName, eventName, categories, registrationNo, amount }] }
 */
export const sendAccountEntrySummary = async (toEmail, details) => {
    if (!toEmail) return false;
    const { accountName, heading, intro, amount, reference, lines = [] } = details;
    const cell = 'style="padding:8px;border:1px solid #e5e7eb;text-align:left;vertical-align:top;"';
    const rows = lines.map((l) => `<tr><td ${cell}>${escapeHtml(l.playerName)}</td><td ${cell}>${escapeHtml(l.eventName)}<br><span style="color:#6b7280">${escapeHtml(l.categories)}</span></td><td ${cell}>${escapeHtml(l.registrationNo)}</td><td ${cell}>&#8377;${escapeHtml(l.amount)}</td></tr>`).join("");
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
            <div style="background-color: #4F46E5; padding: 20px; text-align: center; color: white;"><h1 style="margin: 0;">${escapeHtml(heading)}</h1></div>
            <div style="padding: 24px;">
                <p>Dear <strong>${escapeHtml(accountName)}</strong>,</p>
                <p>${escapeHtml(intro)}</p>
                <table style="width:100%;border-collapse:collapse;font-size:13px;"><tr><th ${cell}>Player</th><th ${cell}>Event / category</th><th ${cell}>Registration No</th><th ${cell}>Fee</th></tr>${rows}</table>
                <p><strong>Total:</strong> &#8377;${escapeHtml(amount)}${reference ? `<br><strong>Payment reference:</strong> ${escapeHtml(reference)}` : ""}</p>
                <p>Receipts are available in your dashboard, under Entries, once an entry is confirmed.</p>
            </div>
            <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">&copy; ${new Date().getFullYear()} Sports Paramount. All rights reserved.</div>
        </div>`;
    try {
        const { error } = await resend.emails.send({ from: FROM_ADDRESS, to: [toEmail], subject: heading, html });
        if (error) {
            console.error("Resend error (sendAccountEntrySummary):", error);
            return false;
        }
        return true;
    } catch (err) {
        console.error("Error sending account summary:", err);
        return false;
    }
};

/**
 * Send Player Registration Success Email (Welcome Email with credentials)
 * @param {string} toEmail - Recipient Email
 * @param {object} details - { name, playerId, password }
 */
export const sendRegistrationSuccessEmail = async (toEmail, details) => {
    if (!toEmail) return false;

    const { name, playerId, password } = details;
    const loginLink = 'https://www.sportsparamount.com/login';

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
            <div style="background-color: #4F46E5; padding: 20px; text-align: center; color: white;">
                <h1 style="margin: 0;">Welcome to Sports Paramount!</h1>
            </div>
            <div style="padding: 30px;">
                <p>Dear <strong>${name}</strong>,</p>
                <p>You have successfully registered on Sports Paramount. We are excited to have you on board!</p>

                <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; padding: 15px; border-radius: 6px; margin: 20px 0;">
                    <p style="margin: 0 0 10px 0; color: #166534; font-weight: bold;">Your Login Credentials:</p>
                    <p style="margin: 5px 0;"><strong>Player ID:</strong> <span style="font-family: monospace; background: #fff; padding: 2px 5px; border-radius: 4px;">${playerId}</span></p>
                    <p style="margin: 5px 0;"><strong>Password:</strong> <span style="font-family: monospace; background: #fff; padding: 2px 5px; border-radius: 4px;">${password}</span></p>
                    <p style="margin: 5px 0; font-size: 12px; color: #666;">(Note: Your password is your Date of Birth in DDMMYYYY format)</p>
                </div>

                <div style="text-align: center; margin: 25px 0;">
                    <a href="${loginLink}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Login to Dashboard</a>
                </div>

                <p>Please keep these credentials safe. You can change your password after logging in.</p>
            </div>
            <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
                &copy; ${new Date().getFullYear()} Sports Paramount. All rights reserved.
            </div>
        </div>
    `;

    try {
        const { error } = await resend.emails.send({
            from: FROM_ADDRESS,
            to: [toEmail],
            subject: 'Welcome to Sports Paramount! Registration Successful',
            html,
        });

        if (error) {
            console.error('Resend error (sendRegistrationSuccessEmail):', error);
            return false;
        }
        return true;
    } catch (err) {
        console.error('Error sending welcome email:', err);
        return false;
    }
};

/**
 * Send an OTP / Verification Code Email
 * @param {string} toEmail
 * @param {string} otp
 */
export const sendOtpEmail = async (toEmail, otp) => {
    if (!toEmail) return false;

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
            <div style="background-color: #4F46E5; padding: 20px; text-align: center; color: white;">
                <h1 style="margin: 0;">Verification Code</h1>
            </div>
            <div style="padding: 30px; text-align: center;">
                <p>Your one-time password (OTP) is:</p>
                <div style="font-size: 32px; font-weight: bold; letter-spacing: 5px; color: #4F46E5; margin: 20px 0;">
                    ${otp}
                </div>
                <p style="color: #666; font-size: 14px;">This code will expire in 10 minutes.</p>
                <p style="color: #999; font-size: 12px;">If you did not request this code, please ignore this email.</p>
            </div>
            <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
                &copy; ${new Date().getFullYear()} Sports Paramount. All rights reserved.
            </div>
        </div>
    `;

    try {
        const { error } = await resend.emails.send({
            from: FROM_ADDRESS,
            to: [toEmail],
            subject: 'Your Verification Code - Sports Paramount',
            html,
        });

        if (error) {
            console.error('Resend error (sendOtpEmail):', error);
            return false;
        }
        return true;
    } catch (err) {
        console.error('Error sending OTP email:', err);
        return false;
    }
};

/** Tells an admin the super admin cancelled their subscription (SP-037). */
export const sendSubscriptionCancelledEmail = async (toEmail, { name, planName, reason, link }) => {
    if (!toEmail) return false;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
            <div style="background-color: #DC2626; padding: 20px; text-align: center; color: white;">
                <h1 style="margin: 0;">Subscription cancelled</h1>
            </div>
            <div style="padding: 30px;">
                <p>Hello <strong>${escapeHtml(name || 'Admin')}</strong>,</p>
                <p>Your <strong>${escapeHtml(planName)}</strong> subscription on Sports Paramount has been cancelled by the super admin.</p>
                ${reason ? `<div style="background-color: #f9fafb; padding: 15px; border-radius: 6px; margin: 20px 0;"><strong>Reason:</strong> ${escapeHtml(reason)}</div>` : ''}
                <p>You cannot create new events until you have an active plan. Your existing events keep running.</p>
                ${link ? `<p style="text-align:center; margin: 28px 0;"><a href="${escapeHtml(link)}" style="background:#4F46E5;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:bold;">Open My Plan</a></p>` : ''}
            </div>
        </div>
    `;
    try {
        const { error } = await resend.emails.send({ from: FROM_ADDRESS, to: [toEmail], subject: 'Your subscription was cancelled - Sports Paramount', html });
        if (error) { console.error('Resend error (sendSubscriptionCancelledEmail):', error); return false; }
        return true;
    } catch (err) {
        console.error('Error sending subscription cancelled email:', err);
        return false;
    }
};

/** Invitation to become an administrator. */
export const sendAdminInviteEmail = async (toEmail, { name, link, invitedBy, expiresAt }) => {
    if (!toEmail) return false;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
            <div style="background-color: #4F46E5; padding: 20px; text-align: center; color: white;">
                <h1 style="margin: 0;">Administrator invitation</h1>
            </div>
            <div style="padding: 30px;">
                <p>Hello <strong>${name}</strong>,</p>
                <p>${invitedBy || 'A super admin'} has invited you to be an administrator on Sports Paramount.</p>
                <p style="text-align:center; margin: 28px 0;">
                    <a href="${link}" style="background:#4F46E5;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:bold;">Set your password</a>
                </p>
                <p style="color:#666;font-size:14px;">This link can be used once and stops working on ${expiresAt}.</p>
                <p style="color:#999;font-size:12px;">If you were not expecting this, ignore this email.</p>
            </div>
        </div>
    `;
    try {
        const { error } = await resend.emails.send({ from: FROM_ADDRESS, to: [toEmail], subject: 'You are invited as an administrator - Sports Paramount', html });
        if (error) { console.error('Resend error (sendAdminInviteEmail):', error); return false; }
        return true;
    } catch (err) {
        console.error('Error sending admin invite email:', err);
        return false;
    }
};
