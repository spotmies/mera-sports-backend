import { supabaseAdmin } from "../config/supabaseClient.js";
import { FEATURE_KEYS, getSubscriptionState, planAllowsFeature } from "../utils/adminSubscription.js";
import { uploadBase64 } from "../utils/uploadHelper.js";
import { createNotification } from "../services/notificationService.js";
import { getManageableEventIds, invalidateEventAccessCache } from "../middleware/eventAccess.js";
import { withoutPassword } from "../utils/userSanitize.js";
import { invalidateAdminAuthCache, invalidateAdminPermissionCache } from "../middleware/rbacMiddleware.js";
import { accountFields } from "../utils/instituteAccounts.js";
import { logAdminAccess } from "../utils/adminAccessLog.js";

// Who is being changed and who is changing them, for the access log.
const accessSnapshot = async (targetId, actorId) => {
    const [{ data: target }, { data: actor }] = await Promise.all([
        supabaseAdmin.from("users").select("id, name, email").eq("id", targetId).maybeSingle(),
        supabaseAdmin.from("users").select("id, name").eq("id", actorId).maybeSingle(),
    ]);
    return { target: target || { id: targetId }, actor: actor || { id: actorId } };
};

// GET /api/admin/list-admins
export const listAdmins = async (req, res) => {
    try {
        // Fetch both admin and superadmin roles
        const { data: admins, error } = await supabaseAdmin
            .from("users")
            .select("id, name, email, role, verification, created_at")
            .in("role", ["admin", "superadmin", "institutehead"]);
        if (error) throw error;
        res.json({ success: true, admins });
    } catch (err) {
        res.status(500).json({ message: "Failed to fetch admins" });
    }
};

// GET /api/admin/institutes/pending
export const getPendingInstitutes = async (req, res) => {
    try {
        const { data: institutes, error } = await supabaseAdmin
            .from("users")
            .select("*")
            .eq("role", "institutehead")
            .eq("verification", "pending");

        if (error) throw error;

        // Map data to match frontend expectations
        const mappedData = institutes.map(inst => ({
            id: inst.id,
            first_name: inst.first_name,
            last_name: inst.last_name,
            organization_name: inst.institute_name || inst.name || `${inst.first_name || ''} ${inst.last_name || ''}`.trim() || 'Unknown Institute',
            email: inst.email,
            mobile: inst.mobile,
            website: inst.website,
            city: inst.city,
            state: inst.state,
            country: inst.country,
            role: inst.role,
            verification: inst.verification,
            created_at: inst.created_at,
            ...accountFields(inst)
        }));

        res.json({ success: true, data: mappedData });
    } catch (err) {
        console.error("FETCH PENDING INSTITUTES ERROR:", err);
        res.status(500).json({ message: "Failed to fetch pending institutes" });
    }
};

// GET /api/admin/institutes/imports/pending
export const getPendingStudentImports = async (req, res) => {
    try {
        const { data: approvals, error } = await supabaseAdmin
            .from("institute_approvals")
            .select("id, institute_id, institute_name, student_count, is_approved, created_at")
            .eq("is_approved", false)
            .order("created_at", { ascending: false });

        if (error) throw error;
        if (!approvals || approvals.length === 0) {
            return res.json({ success: true, data: [] });
        }

        // Resolve the CURRENT institute name from users — the snapshotted
        // institute_name in the ticket goes stale when institutes rename themselves.
        const uniqueIds = [...new Set(approvals.map(a => a.institute_id))];
        const { data: users } = await supabaseAdmin
            .from("users")
            .select("*")
            .in("id", uniqueIds);

        const nameMap = {};
        const typeMap = {};
        for (const u of (users || [])) {
            nameMap[u.id] = u.institute_name || u.name || null;
            typeMap[u.id] = accountFields(u).accountType;
        }

        const resolved = approvals.map(a => ({
            ...a,
            institute_name: nameMap[a.institute_id] || a.institute_name,
            accountType: typeMap[a.institute_id] || "institute"
        }));

        res.json({ success: true, data: resolved });
    } catch (err) {
        console.error("FETCH PENDING STUDENT IMPORTS ERROR:", err);
        res.status(500).json({ message: "Failed to fetch pending student import approvals" });
    }
};

// GET /api/admin/institutes/imports/approved
export const getApprovedStudentImports = async (req, res) => {
    try {
        const { data: approvals, error } = await supabaseAdmin
            .from("institute_approvals")
            .select("id, institute_id, institute_name, student_count, is_approved, created_at")
            .eq("is_approved", true)
            .order("created_at", { ascending: false });

        if (error) throw error;
        if (!approvals || approvals.length === 0) {
            return res.json({ success: true, data: [] });
        }

        // Same live-name resolution as pending
        const uniqueIds = [...new Set(approvals.map(a => a.institute_id))];
        const { data: users } = await supabaseAdmin
            .from("users")
            .select("*")
            .in("id", uniqueIds);

        const nameMap = {};
        const typeMap = {};
        for (const u of (users || [])) {
            nameMap[u.id] = u.institute_name || u.name || null;
            typeMap[u.id] = accountFields(u).accountType;
        }

        const resolved = approvals.map(a => ({
            ...a,
            institute_name: nameMap[a.institute_id] || a.institute_name,
            accountType: typeMap[a.institute_id] || "institute"
        }));

        res.json({ success: true, data: resolved });
    } catch (err) {
        console.error("FETCH APPROVED STUDENT IMPORTS ERROR:", err);
        res.status(500).json({ message: "Failed to fetch approved student import approvals" });
    }
};

// PUT /api/admin/institutes/imports/:id/approve
export const approveStudentImport = async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Mark the bulk approval record as approved
        const { data: approval, error: approvalError } = await supabaseAdmin
            .from("institute_approvals")
            .update({ is_approved: true })
            .eq("id", id)
            .select()
            .single();

        if (approvalError || !approval) throw approvalError || new Error("Approval record not found");

        res.json({ success: true, message: "Bulk import request approved successfully. The institute / coach can now finalize the import." });
    } catch (err) {
        console.error("APPROVE STUDENT IMPORT ERROR:", err);
        res.status(500).json({ message: "Failed to approve bulk student import" });
    }
};

// DELETE /api/admin/institutes/imports/:id/reject
export const rejectStudentImport = async (req, res) => {
    try {
        const { id } = req.params;

        const { error } = await supabaseAdmin
            .from("institute_approvals")
            .delete()
            .eq("id", id);

        if (error) throw error;

        res.json({ success: true, message: "Import request rejected and removed." });
    } catch (err) {
        console.error("REJECT STUDENT IMPORT ERROR:", err);
        res.status(500).json({ message: "Failed to reject import request" });
    }
};

// GET /api/admin/institutes/verified
export const getVerifiedInstitutes = async (req, res) => {
    try {
        const { data: institutes, error } = await supabaseAdmin
            .from("users")
            .select("*")
            .eq("role", "institutehead")
            .eq("verification", "verified");

        if (error) throw error;

        const mappedData = institutes.map(inst => ({
            id: inst.id,
            first_name: inst.first_name,
            last_name: inst.last_name,
            organization_name: inst.institute_name || inst.name || `${inst.first_name || ''} ${inst.last_name || ''}`.trim() || 'Unknown Institute',
            email: inst.email,
            mobile: inst.mobile,
            website: inst.website,
            city: inst.city,
            state: inst.state,
            country: inst.country,
            role: inst.role,
            verification: inst.verification,
            created_at: inst.created_at,
            ...accountFields(inst)
        }));

        res.json({ success: true, data: mappedData });
    } catch (err) {
        console.error("FETCH VERIFIED INSTITUTES ERROR:", err);
        res.status(500).json({ message: "Failed to fetch verified institutes" });
    }
};

// GET /api/admin/institutes/names
// Names only, open to any admin: the event form's Community Restrictions picker
// needs them, and /institutes/verified is super-admin-only and returns contact
// details an event creator has no business seeing.
export const getInstituteNames = async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin
            .from("users")
            .select("institute_name, name")
            .eq("role", "institutehead")
            .eq("verification", "verified");
        if (error) throw error;

        const names = Array.from(new Set(
            (data || []).map((row) => String(row.institute_name || row.name || "").trim()).filter(Boolean)
        )).sort((a, b) => a.localeCompare(b));
        res.json({ success: true, institutes: names });
    } catch (err) {
        console.error("FETCH INSTITUTE NAMES ERROR:", err);
        res.status(500).json({ message: "Failed to fetch institutes" });
    }
};

// PUT /api/admin/institutes/:id/approve
export const approveInstitute = async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabaseAdmin
            .from("users")
            .update({ verification: "verified" })
            .eq("id", id);

        if (error) throw error;
        res.json({ success: true, message: "Institute / coach approved successfully" });
    } catch (err) {
        console.error("APPROVE INSTITUTE ERROR:", err);
        res.status(500).json({ message: "Failed to approve institute" });
    }
};

// PUT /api/admin/institutes/:id/reject
export const rejectInstitute = async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabaseAdmin
            .from("users")
            .update({ verification: "rejected" })
            .eq("id", id);

        if (error) throw error;
        // An approved bulk-import ticket must not outlive the account's approval.
        const { error: ticketError } = await supabaseAdmin.from("institute_approvals").delete().eq("institute_id", id);
        if (ticketError) throw ticketError;
        res.json({ success: true, message: "Institute / coach rejected successfully" });
    } catch (err) {
        console.error("REJECT INSTITUTE ERROR:", err);
        res.status(500).json({ message: "Failed to reject institute" });
    }
};

// POST /api/admin/approve-admin/:id
export const approveAdmin = async (req, res) => {
    try {
        const adminId = req.params.id;

        // 1. Mark admin as verified
        const { error } = await supabaseAdmin
            .from("users")
            .update({ verification: "verified" })
            .eq("id", adminId);
        if (error) throw error;

        // 2. Auto-insert default permissions row for this admin (safe upsert)
        await supabaseAdmin
            .from("admin_permissions")
            .upsert({
                admin_id: adminId,
                permit: true,
                apartments: true,
                advertisements: true,
                broadcast: true,
                reports: true
            }, { onConflict: "admin_id", ignoreDuplicates: true });

        // verifyAdmin caches status for a minute; let the approval apply now.
        await Promise.all([invalidateAdminAuthCache(adminId), invalidateAdminPermissionCache(adminId)]);
        const snap = await accessSnapshot(adminId, req.user.id);
        await logAdminAccess({ admin: snap.target, action: "approved", actor: snap.actor });
        res.json({ success: true, message: "Admin approved successfully" });
    } catch (err) {
        console.error("APPROVE ADMIN ERROR:", err);
        res.status(500).json({ message: "Failed to approve admin" });
    }
};

// POST /api/admin/reject-admin/:id
export const rejectAdmin = async (req, res) => {
    try {
        const { error } = await supabaseAdmin.from("users").update({ verification: "rejected" }).eq("id", req.params.id);
        if (error) throw error;
        await invalidateAdminAuthCache(req.params.id);
        const snap = await accessSnapshot(req.params.id, req.user.id);
        await logAdminAccess({ admin: snap.target, action: "rejected", actor: snap.actor });
        res.json({ success: true, message: "Admin application rejected" });
    } catch (err) {
        console.error("REJECT ADMIN ERROR:", err);
        res.status(500).json({ message: "Failed to reject admin" });
    }
};

// DELETE /api/admin/delete-admin/:id
export const deleteAdmin = async (req, res) => {
    try {
        const targetAdminId = req.params.id;
        const superAdminId = req.user.id;

        // This endpoint used to delete whatever user id it was given — a
        // player, or the caller's own account.
        if (targetAdminId === superAdminId) {
            return res.status(400).json({ message: "You cannot delete your own account" });
        }
        const { data: target, error: targetError } = await supabaseAdmin
            .from('users').select('role').eq('id', targetAdminId).maybeSingle();
        if (targetError) throw targetError;
        if (!target) return res.status(404).json({ message: "Admin not found" });
        if (!['admin', 'superadmin', 'institutehead'].includes(target.role)) {
            return res.status(400).json({ message: "Only admin accounts can be deleted here" });
        }

        const deleteSnap = await accessSnapshot(targetAdminId, superAdminId);

        // 1. Unassign events
        const { error: unassignError } = await supabaseAdmin.from('events').update({ assigned_to: null }).eq('assigned_to', targetAdminId);
        if (unassignError) throw unassignError;

        // 1.1 Remove multi-admin assignments
        const { error: assignmentDeleteError } = await supabaseAdmin
            .from('event_admin_assignments')
            .delete()
            .eq('admin_id', targetAdminId);
        if (assignmentDeleteError) {
            if (assignmentDeleteError.code === '42P01') {
                console.warn('[deleteAdmin] event_admin_assignments table does not exist — skipping multi-assignment cleanup.');
            } else {
                throw assignmentDeleteError;
            }
        }

        // 2. Transfer events
        const { error: transferError } = await supabaseAdmin.from('events').update({ created_by: superAdminId }).eq('created_by', targetAdminId);
        if (transferError) throw transferError;

        // 3. Delete user (public.users is the only user store now — Supabase Auth removed)
        const { error: deletePublicError } = await supabaseAdmin.from('users').delete().eq('id', targetAdminId);
        if (deletePublicError) throw deletePublicError;

        // Lock the deleted account out now rather than when caches expire.
        await Promise.all([
            invalidateAdminAuthCache(targetAdminId),
            invalidateAdminPermissionCache(targetAdminId),
            invalidateEventAccessCache(targetAdminId),
        ]);
        await logAdminAccess({ admin: deleteSnap.target, action: "deleted", actor: deleteSnap.actor });
        res.json({ success: true, message: "Admin deleted and events re-organized." });
    } catch (err) {
        console.error("DELETE ADMIN ERROR:", err);
        res.status(500).json({ message: "Failed to delete admin: " + err.message });
    }
};

// GET /api/admin/dashboard-stats
export const getDashboardStats = async (req, res) => {
    try {
        // Player Counts
        const { count: totalPlayers } = await supabaseAdmin.from("users").select("*", { count: 'exact', head: true }).eq("role", "player");
        const { count: verifiedPlayers } = await supabaseAdmin.from("users").select("*", { count: 'exact', head: true }).eq("role", "player").eq("verification", "verified");
        const { count: pendingPlayers } = await supabaseAdmin.from("users").select("*", { count: 'exact', head: true }).eq("role", "player").eq("verification", "pending");
        const { count: rejectedPlayersCount } = await supabaseAdmin.from("users").select("*", { count: 'exact', head: true }).eq("role", "player").eq("verification", "rejected");

        // Lists
        const { data: recentPlayers } = await supabaseAdmin.from("users").select("*").eq("role", "player").order("created_at", { ascending: false }).limit(6);
        const { data: rejectedPlayersList } = await supabaseAdmin.from("users").select("*").eq("role", "player").eq("verification", "rejected").order("created_at", { ascending: false }).limit(5);

        // Payments and revenue belong to events, so an admin only sees the
        // figures for events they manage. Player numbers stay platform-wide,
        // like the Players page.
        let scopedEventIds = null;
        if (req.user?.role !== 'superadmin') {
            scopedEventIds = Array.from(await getManageableEventIds(req.user.id));
        }
        const forScope = (query) => (scopedEventIds ? query.in("event_id", scopedEventIds) : query);
        const noEvents = scopedEventIds !== null && scopedEventIds.length === 0;

        // Transactions
        const { data: rejectedTransactions } = noEvents ? { data: [] } : await forScope(supabaseAdmin
            .from("event_registrations")
            .select(`*, events(name), users:player_id(first_name, last_name, player_id)`)
            .eq("status", "rejected"))
            .order("created_at", { ascending: false })
            .limit(5);

        // Payments awaiting review (same statuses the Transactions page treats as pending)
        // Counted as PAYMENTS, not rows: one payment writes a registration row
        // per category entry, all sharing transaction_id. Rows with no
        // transaction (legacy) count as their own payment.
        const distinctPayments = (rows) => new Set((rows || []).map((r) => r.transaction_id || `row:${r.id}`)).size;

        const { data: pendingRows } = noEvents ? { data: [] } : await forScope(supabaseAdmin
            .from("event_registrations")
            .select("id, transaction_id")
            .in("status", ["pending_verification", "pending", "payment_pending", "registered"]));
        const pendingTransactionsCount = distinctPayments(pendingRows);

        // Revenue — summed over rows (each row holds its own share of the payment).
        const { data: approvedTxns } = noEvents ? { data: [] } : await forScope(supabaseAdmin.from("event_registrations").select("id, transaction_id, amount_paid").eq("status", "verified"));
        const totalRevenue = approvedTxns?.reduce((sum, txn) => sum + (Number(txn.amount_paid) || 0), 0) || 0;
        const totalTransactionsCount = distinctPayments(approvedTxns);

        res.json({
            success: true,
            stats: {
                totalPlayers: totalPlayers || 0,
                verifiedPlayers: verifiedPlayers || 0,
                pendingPlayers: pendingPlayers || 0,
                rejectedPlayers: rejectedPlayersCount || 0,
                totalRevenue,
                totalTransactionsCount,
                pendingTransactionsCount: pendingTransactionsCount || 0
            },
            recentPlayers: (recentPlayers || []).map(withoutPassword),
            rejectedPlayersList: (rejectedPlayersList || []).map(withoutPassword),
            rejectedTransactions: rejectedTransactions || []
        });
    } catch (err) {
        console.error("DASHBOARD STATS ERROR:", err);
        res.status(500).json({ message: "Failed to fetch dashboard stats" });
    }
};

// POST /api/admin/update-admin-role/:id
export const updateAdminRole = async (req, res) => {
    try {
        // Fetch the CURRENT role from DB (JWT token may have stale role after promotion)
        const { data: currentUser, error: fetchError } = await supabaseAdmin
            .from("users")
            .select("role")
            .eq("id", req.user.id)
            .maybeSingle();

        if (fetchError || !currentUser) {
            return res.status(401).json({ message: "Could not verify your account" });
        }

        // Only superadmins can update roles
        if (currentUser.role !== 'superadmin') {
            return res.status(403).json({ message: "Only superadmins can update admin roles" });
        }

        const { role } = req.body;
        const targetAdminId = req.params.id;
        const currentUserId = req.user.id;

        // Validate role
        if (role !== 'admin' && role !== 'superadmin') {
            return res.status(400).json({ message: "Invalid role. Must be 'admin' or 'superadmin'" });
        }

        // Prevent self-demotion (superadmin cannot demote themselves)
        if (targetAdminId === currentUserId && role === 'admin') {
            return res.status(400).json({ message: "You cannot demote yourself" });
        }

        // Update role
        const { error } = await supabaseAdmin
            .from("users")
            .update({ role })
            .eq("id", targetAdminId);

        if (error) throw error;
        await Promise.all([invalidateAdminAuthCache(targetAdminId), invalidateEventAccessCache(targetAdminId)]);

        // --- NOTIFICATIONS ---
        // Fetch names for notification text
        const { data: targetAdmin } = await supabaseAdmin.from("users").select("name").eq("id", targetAdminId).single();
        const targetName = targetAdmin?.name || 'A user';
        {
            const snap = await accessSnapshot(targetAdminId, req.user.id);
            await logAdminAccess({ admin: snap.target, action: "role_changed", actor: snap.actor, detail: { role } });
        }

        const isPromotion = role === 'superadmin';

        // 1. Notify the target admin
        await createNotification(
            targetAdminId,
            isPromotion ? "Promoted to Super Admin" : "Demoted to Admin",
            isPromotion ? "You have been promoted to Super Admin role." : "Your role has been updated to Admin.",
            "info",
            "/admin-profile"
        ).catch(err => console.error("Target notification failed", err));

        // 2. Notify all super admins
        const { data: superAdmins } = await supabaseAdmin.from("users").select("id").eq("role", "superadmin");
        if (superAdmins) {
            const notificationPromises = superAdmins
                .filter(sa => sa.id !== targetAdminId) // Don't send the generic one to the newly promoted admin
                .map(sa => {
                    return createNotification(
                        sa.id,
                        isPromotion ? "Admin Promoted" : "Super Admin Demoted",
                        `${targetName} has been ${isPromotion ? 'promoted to Super Admin' : 'demoted to Admin'}.`,
                        "info",
                        "/settings"
                    );
                });
            await Promise.allSettled(notificationPromises);
        }

        res.json({ success: true, message: `Admin role updated to ${role}` });
    } catch (err) {
        console.error("UPDATE ADMIN ROLE ERROR:", err);
        res.status(500).json({ message: "Failed to update admin role" });
    }
};

// POST /api/admin/upload
export const uploadAsset = async (req, res) => {
    try {
        const { image, folder } = req.body;
        if (!image) return res.status(400).json({ message: "No image data provided" });

        const url = await uploadBase64(image, 'admin-assets', folder || 'misc');
        if (url) res.json({ success: true, url });
        else res.status(400).json({ message: "Upload failed" });

    } catch (err) {
        console.error("UPLOAD ENDPOINT ERROR:", err);
        res.status(500).json({ message: "Server error during upload" });
    }
};

/* ================= ADMIN PERMISSIONS ================= */

// GET /api/admin/permissions — Superadmin only: list all admins + their permissions
export const getAllPermissions = async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: "Access denied. Only superadmins can view all permissions." });
        }

        // Fetch all admins
        const { data: admins, error: adminsError } = await supabaseAdmin
            .from("users")
            .select("id, name, email, role")
            .eq("role", "admin");

        if (adminsError) throw adminsError;

        // Fetch all permission rows
        const { data: perms, error: permsError } = await supabaseAdmin
            .from("admin_permissions")
            .select("*");

        if (permsError) throw permsError;

        // Left join: merge permissions into each admin; default to true for missing rows
        const permMap = {};
        (perms || []).forEach(p => { permMap[p.admin_id] = p; });

        const data = (admins || []).map(admin => {
            const perm = permMap[admin.id];
            return {
                admin_id: admin.id,
                name: admin.name,
                email: admin.email,
                permit: perm ? perm.permit : true,
                apartments: perm ? perm.apartments : true,
                advertisements: perm ? perm.advertisements : true,
                broadcast: perm ? perm.broadcast : true,
                reports: perm ? perm.reports : true,
                // Opt-in: off unless a super admin turned it on
                venue_media: perm?.venue_media === true,
                player_profiles: perm?.player_profiles === true,
                master_events: perm?.master_events === true
            };
        });

        res.json({ success: true, data });
    } catch (err) {
        console.error("GET ALL PERMISSIONS ERROR:", err);
        res.status(500).json({ message: "Failed to fetch permissions" });
    }
};

// PUT /api/admin/permissions/:adminId — Superadmin only: update permissions for one admin
export const updatePermissions = async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: "Access denied. Only superadmins can change permissions." });
        }

        const { adminId } = req.params;
        const { permit, apartments, advertisements, broadcast, reports, venue_media, player_profiles, master_events } = req.body;

        // Build only the fields that were sent
        const updates = { updated_at: new Date().toISOString(), updated_by: req.user.id };
        if (permit !== undefined) updates.permit = permit;
        if (apartments !== undefined) updates.apartments = apartments;
        if (advertisements !== undefined) updates.advertisements = advertisements;
        if (broadcast !== undefined) updates.broadcast = broadcast;
        if (reports !== undefined) updates.reports = reports;
        if (venue_media !== undefined) updates.venue_media = venue_media;
        if (player_profiles !== undefined) updates.player_profiles = player_profiles;
        if (master_events !== undefined) updates.master_events = master_events;

        const save = () => supabaseAdmin
            .from("admin_permissions")
            .upsert({ admin_id: adminId, ...updates }, { onConflict: "admin_id" });

        // Upsert: insert if no row, update if one exists
        let { error } = await save();

        // Each opt-in switch has its own column, added by its own script.
        // Until that script has been applied, switching it OFF is a no-op (it
        // is already off), so save the rest; switching it ON cannot be saved
        // and says why. The error names the missing column.
        const OPT_IN_COLUMNS = {
            venue_media: { label: "Venue Media", script: "add_venue_media_permission.sql" },
            player_profiles: { label: "Age & Gender", script: "add_player_profiles_permission.sql" },
            master_events: { label: "Master Events", script: "db/migrations/202612241000_master_events.sql" },
        };
        const isMissingColumn = (e) => e && (e.code === "42703" || e.code === "PGRST204");
        for (let attempt = 0; attempt < Object.keys(OPT_IN_COLUMNS).length && isMissingColumn(error); attempt++) {
            const column = Object.keys(OPT_IN_COLUMNS).find((c) => c in updates && String(error.message || "").includes(c));
            if (!column) break;
            if (updates[column] === true) {
                const { label, script } = OPT_IN_COLUMNS[column];
                return res.status(409).json({
                    success: false,
                    message: `The ${label} permission needs a database update first. Ask the developer to run ${script}.`,
                });
            }
            delete updates[column];
            ({ error } = await save());
        }

        if (error) throw error;

        await invalidateAdminPermissionCache(adminId);
        {
            const snap = await accessSnapshot(adminId, req.user.id);
            const { updated_at, updated_by, ...changed } = updates;
            await logAdminAccess({ admin: snap.target, action: "permissions_changed", actor: snap.actor, detail: changed });
        }
        res.json({ success: true, message: "Permissions updated successfully." });
    } catch (err) {
        console.error("UPDATE PERMISSIONS ERROR:", err);
        res.status(500).json({ message: "Failed to update permissions" });
    }
};

// GET /api/admin/my-permissions — Any admin: get their own permissions
export const getMyPermissions = async (req, res) => {
    try {
        // Superadmins always have full access — no DB lookup needed
        if (req.user.role === 'superadmin') {
            return res.json({
                success: true,
                permissions: { permit: true, apartments: true, advertisements: true, broadcast: true, reports: true, venue_media: true, player_profiles: true, master_events: true }
            });
        }

        const { data: perm, error } = await supabaseAdmin
            .from("admin_permissions")
            .select("*")
            .eq("admin_id", req.user.id)
            .maybeSingle();

        if (error) throw error;

        // If no row exists yet, return all true as safe default, except the
        // opt-in switches (venue_media, player_profiles), which stay off until granted.
        const base = perm || { permit: true, apartments: true, advertisements: true, broadcast: true, reports: true };
        const permissions = {
            permit: base.permit,
            apartments: base.apartments,
            advertisements: base.advertisements,
            broadcast: base.broadcast,
            reports: base.reports,
            venue_media: perm?.venue_media === true,
            player_profiles: perm?.player_profiles === true,
            master_events: perm?.master_events === true,
        };

        // A feature the admin's subscription plan does not include is off too
        // (no plan at all = every plan feature off). Same rule as requirePermission.
        const state = await getSubscriptionState(req.user.id);
        const planFeatures = {};
        if (!state.missing) {
            FEATURE_KEYS.forEach((key) => {
                planFeatures[key] = planAllowsFeature(state.current, key);
                if (!planFeatures[key]) permissions[key] = false;
            });
        }

        res.json({ success: true, permissions, planFeatures });
    } catch (err) {
        console.error("GET MY PERMISSIONS ERROR:", err);
        res.status(500).json({ message: "Failed to fetch own permissions" });
    }
};

// GET /api/admin/assignments
export const getAssignments = async (req, res) => {
    if (req.user.role !== 'superadmin') {
        return res.status(403).json({ success: false, message: 'Superadmin only.' });
    }
    try {
        // 1. Fetch ALL Admins (only 'admin' role, exclude superadmins)
        const { data: adminUsers, error: adminError } = await supabaseAdmin
            .from('users')
            .select('id, name, email, photos, mobile, role')
            .eq('role', 'admin');

        if (adminError) throw adminError;

        // 2. Fetch all events that are assigned to someone (legacy single-assignment)
        const { data: eventsData, error: eventsError } = await supabaseAdmin
            .from('events')
            .select('*')
            .not('assigned_to', 'is', null);

        if (eventsError) throw eventsError;

        // 2.1 Fetch all multi-admin assignment rows (if table exists)
        const { data: assignmentRows, error: assignmentRowsError } = await supabaseAdmin
            .from('event_admin_assignments')
            .select('event_id, admin_id, assigned_by, created_at');

        if (assignmentRowsError) {
            if (assignmentRowsError.code === '42P01') {
                console.warn('[getAdminAssignments] event_admin_assignments table does not exist — multi-assignment data will be empty.');
            } else {
                throw assignmentRowsError;
            }
        }

        // 3. Collect distinct user IDs of assigners
        const assignedByIds = new Set();
        (eventsData || []).forEach(event => {
            if (event.assigned_by) assignedByIds.add(event.assigned_by);
        });
        (assignmentRows || []).forEach((row) => {
            if (row.assigned_by) assignedByIds.add(row.assigned_by);
        });

        // 4. Fetch those assigning Superadmins to get their names
        const assignedByMap = {};
        if (assignedByIds.size > 0) {
            const { data: assignedByUsers, error: assignedByError } = await supabaseAdmin
                .from('users')
                .select('id, name')
                .in('id', Array.from(assignedByIds));

            if (!assignedByError && assignedByUsers) {
                assignedByUsers.forEach(u => {
                    assignedByMap[u.id] = u.name;
                });
            }
        }

        // 5. Build helper maps for assigned events grouped by admin
        const groupedByAdmin = new Map();
        // Track per-admin which event IDs have already been added (O(1) dedup vs O(n) .some())
        const seenEventsByAdmin = new Map();

        const getOrCreateAdminSet = (adminId) => {
            if (!seenEventsByAdmin.has(adminId)) seenEventsByAdmin.set(adminId, new Set());
            return seenEventsByAdmin.get(adminId);
        };

        (eventsData || []).forEach((event) => {
            if (!event.assigned_to) return;
            if (!groupedByAdmin.has(event.assigned_to)) groupedByAdmin.set(event.assigned_to, []);
            const seen = getOrCreateAdminSet(event.assigned_to);
            if (seen.has(event.id)) return;
            seen.add(event.id);

            groupedByAdmin.get(event.assigned_to).push({
                event_id: event.id,
                event_name: event.name || 'Untitled Event',
                assigned_by_id: event.assigned_by || null,
                assigned_by_name: event.assigned_by ? (assignedByMap[event.assigned_by] || 'System') : 'System',
                assigned_at: event.updated_at || event.created_at || new Date().toISOString(),
            });
        });

        // Build event details map for assignment rows without relying on PostgREST relation embedding
        const assignmentEventIds = Array.from(new Set((assignmentRows || []).map((row) => row.event_id).filter(Boolean)));
        const assignmentEventMap = new Map();

        if (assignmentEventIds.length > 0) {
            const { data: assignmentEvents, error: assignmentEventsError } = await supabaseAdmin
                .from('events')
                .select('id, name, created_at')
                .in('id', assignmentEventIds);

            if (assignmentEventsError) throw assignmentEventsError;

            (assignmentEvents || []).forEach((eventRow) => {
                assignmentEventMap.set(eventRow.id, eventRow);
            });
        }

        (assignmentRows || []).forEach((row) => {
            const adminId = row.admin_id;
            const eventDetails = assignmentEventMap.get(row.event_id) || {};
            if (!adminId || !eventDetails?.id) return;

            if (!groupedByAdmin.has(adminId)) groupedByAdmin.set(adminId, []);
            const seen = getOrCreateAdminSet(adminId);
            if (seen.has(eventDetails.id)) return;
            seen.add(eventDetails.id);
            const existing = groupedByAdmin.get(adminId);

            existing.push({
                event_id: eventDetails.id,
                event_name: eventDetails.name || 'Untitled Event',
                assigned_by_id: row.assigned_by || null,
                assigned_by_name: row.assigned_by ? (assignedByMap[row.assigned_by] || 'System') : 'System',
                assigned_at: row.created_at || eventDetails.created_at || new Date().toISOString(),
            });
        });

        // 6. Build the restructured payload grouped by each Admin
        const formattedData = (adminUsers || []).map(admin => {
            const adminEvents = (groupedByAdmin.get(admin.id) || [])
                .sort((a, b) => new Date(b.assigned_at).getTime() - new Date(a.assigned_at).getTime());

            return {
                admin_id: admin.id,
                admin_name: admin.name || "Unknown",
                admin_email: admin.email || "Unknown",
                admin_details: {
                    id: admin.id,
                    name: admin.name || "Unknown",
                    email: admin.email || "Unknown",
                    mobile: admin.mobile || null,
                    photos: admin.photos || null,
                    role: admin.role || "unknown"
                },
                assigned_events: adminEvents // Array of events for this specific admin
            };
        });

        return res.json({ success: true, data: formattedData });
    } catch (err) {
        console.error("GET ASSIGNMENTS ERROR:", err);
        return res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};

