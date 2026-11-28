import express from 'express';
import os from 'os';
import { config } from '../config/index.js';
import { getCentralDb } from '../db/centralDb.js';
import { resolveTenant } from '../middleware/tenantResolver.js';
import { requireAuth, requireAcademyStaff } from '../middleware/auth.js';
import { streamAcademyBackup } from '../services/backupService.js';
import { SyllabusService } from '../services/syllabusService.js';
import { AttendanceScheduleService } from '../services/attendanceScheduleService.js';
import { PayrollService } from '../services/payrollService.js';
import { OvertimeService } from '../services/overtimeService.js';
import { EventService } from '../services/eventService.js';
import { QuotaService } from '../services/quotaService.js';
import { FeeService } from '../services/feeService.js';
import { ScheduleService } from '../services/scheduleService.js';
import { UserService } from '../services/userService.js';
import { InquiryService } from '../services/inquiryService.js';
import QRCode from 'qrcode';
import { AutoApprovalService } from '../services/autoApprovalService.js';
import { StorageService } from '../services/storageService.js';
import { LeaveService } from '../services/leaveService.js';
import bcrypt from 'bcryptjs';
import { DateUtils } from '../utils/dateUtils.js';
import { AttendanceAdjustmentService } from '../services/attendanceAdjustmentService.js';
import { ShiftCheckoutService } from '../services/shiftCheckoutService.js';
import { StaffAvailabilityService } from '../services/staffAvailabilityService.js';
import { SecurityGuardService } from '../services/securityGuardService.js';
import { smartAttendanceRouter } from './smartAttendanceRoutes.js';
import { AcademySetupWizardService } from '../services/academySetupWizardService.js';
import { FaceBiometricsService } from '../services/faceBiometricsService.js';

export const academyRouter = express.Router();

// Exported pure helpers for testing and reusability
export {
  normalizeDate,
  getDaysUntilBirthday,
  fetchUpcomingBirthdays,
  fetchInquiryPipeline,
  fetchFeeDuesHub,
  fetchStaffAvailability,
  calculatePriorityActions
};

// All routes here require valid auth, academy staff access, and tenant DB resolution
academyRouter.use(requireAuth, requireAcademyStaff, resolveTenant);

// Invalidate/refresh effective role and permissions on every request directly from database
academyRouter.use((req, res, next) => {
  if (req.user && req.tenantDb && req.user.userId) {
    try {
      let perms = [];
      const userRow = req.tenantDb.prepare('SELECT role, custom_permissions FROM users WHERE id = ?').get(req.user.userId);
      if (userRow) {
        if (userRow.role) {
          req.user.role = userRow.role;
        }
        if (userRow.custom_permissions) {
          try { perms = JSON.parse(userRow.custom_permissions); } catch (e) { }
        }
      }
      const roleRow = req.tenantDb.prepare('SELECT permissions FROM academy_roles WHERE name = ?').get(req.user.role);
      if (roleRow && roleRow.permissions) {
        try {
          const rolePerms = JSON.parse(roleRow.permissions);
          perms = Array.from(new Set([...perms, ...rolePerms]));
        } catch (e) { }
      }
      if (req.user.isSuperAdmin || req.user.role === 'academy_admin') {
        perms = Array.from(new Set([...perms, 'all', ...ALL_ACADEMY_PERMISSIONS]));
      }
      req.user.permissions = perms;
    } catch (e) { }
  }
  next();
});

// Smart Attendance Engine sub-router
academyRouter.use('/smart-attendance', smartAttendanceRouter);

/**
 * GET /api/academy/setup-status
 * Returns academy setup completeness checklist & score (0-100%)
 */
academyRouter.get('/setup-status', (req, res) => {
  try {
    const completeness = AcademySetupWizardService.getAcademySetupCompleteness(req.tenantDb, req.academy.id);
    res.json({ success: true, ...completeness });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Middleware factory requiring specific permission(s)
 */
export function requirePermission(permission) {
  return (req, res, next) => {
    if (hasPermission(req, permission)) {
      return next();
    }
    const permLabel = Array.isArray(permission) ? permission.join(' or ') : permission;
    return res.status(403).json({
      success: false,
      error: `Access denied: Permission '${permLabel}' required for this action.`
    });
  };
}

/**
 * Middleware factory requiring specific role(s)
 * Accepts either varargs: requireRole('a', 'b') or array: requireRole(['a', 'b'])
 */
export function requireRole(...roles) {
  const allowedRoles = roles.flat();
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    if (req.user.isSuperAdmin || allowedRoles.includes(req.user.role)) {
      return next();
    }
    return res.status(403).json({
      success: false,
      error: `Access denied: Role '${allowedRoles.join(' or ')}' required for this action.`
    });
  };
}

/**
 * Pure helper to verify permission from refreshed user context
 */
export function hasPermission(req, perm) {
  if (!req.user) return false;
  if (req.user.isSuperAdmin || req.user.role === 'academy_admin') return true;
  const perms = req.user.permissions || [];
  if (perms.includes('all')) return true;

  const checkSingle = (target) => {
    if (perms.includes(target)) return true;

    // Granular target check against legacy bundled permission
    // e.g. target is 'create_students', 'edit_students', 'delete_students', 'import_students', etc.
    // and user has 'manage_students'
    const parts = target.split('_');
    const action = parts[0];
    const moduleName = parts.slice(1).join('_');
    if (['view', 'create', 'edit', 'delete', 'import', 'export', 'download', 'mark', 'collect'].includes(action)) {
      if (perms.includes(`manage_${moduleName}`)) return true;
    }

    // Bundled target check against granular permissions
    // e.g. target is 'manage_sports' and user has 'create_sports' or 'edit_sports'
    if (target.startsWith('manage_')) {
      const mod = target.substring(7);
      if (perms.some(k => k === `create_${mod}` || k === `edit_${mod}` || k === `delete_${mod}`)) {
        return true;
      }
    }

    return false;
  };

  if (Array.isArray(perm)) {
    return perm.some(p => checkSingle(p));
  }
  return checkSingle(perm);
}

/**
 * Helper to resolve coach profile for logged-in user
 */
function getCoachContext(db, user) {
  if (!user) return null;
  if (user.role === 'coach') {
    return db.prepare('SELECT * FROM coaches WHERE user_id = ? OR email = ? COLLATE NOCASE').get(user.userId, user.email) || null;
  }
  return null;
}

/**
 * Helper to fetch upcoming events with full student participation roster and approval status
 */
function fetchUpcomingEvents(db) {
  try {
    const eventsList = db.prepare(`
      SELECT e.id, e.title, e.type, e.status, e.event_date, e.event_end_date,
             COALESCE(e.venue, e.location, 'Main Campus') as venue,
             e.fee, e.max_participants, e.registration_approval_required
      FROM events e
      WHERE e.status != 'cancelled'
      ORDER BY e.event_date ASC
      LIMIT 10
    `).all();

    return eventsList.map(ev => {
      const participants = db.prepare(`
        SELECT 
          ep.id as participant_id,
          ep.id,
          ep.event_id,
          ep.student_id,
          ep.status as student_response,
          ep.registration_status,
          ep.responded_at,
          ep.approved_at,
          s.first_name,
          s.last_name,
          (s.first_name || ' ' || s.last_name) as student_name,
          s.student_code,
          s.email,
          s.phone,
          COALESCE(br.name, 'Main Campus') as branch_name,
          COALESCE(b.name, 'Standard') as batch_name
        FROM event_participants ep
        JOIN students s ON s.id = ep.student_id
        LEFT JOIN branches br ON br.id = ep.branch_id OR br.id = s.branch_id
        LEFT JOIN batches b ON b.id = ep.batch_id
        WHERE ep.event_id = ?
        ORDER BY 
          CASE ep.registration_status
            WHEN 'pending' THEN 1
            WHEN 'confirmed' THEN 2
            WHEN 'rejected' THEN 3
            ELSE 4
          END,
          s.first_name ASC
      `).all(ev.id);

      const approvedCount = participants.filter(p => p.registration_status === 'confirmed').length;
      const rejectedCount = participants.filter(p => p.registration_status === 'rejected').length;
      const pendingCount = participants.filter(p => p.registration_status === 'pending').length;
      const waitlistedCount = participants.filter(p => p.registration_status === 'waitlisted').length;

      return {
        ...ev,
        approved_count: approvedCount,
        rejected_count: rejectedCount,
        pending_count: pendingCount,
        waitlisted_count: waitlistedCount,
        total_participants: participants.length,
        participants
      };
    });
  } catch (err) {
    return [];
  }
}

function fetchNewlyJoinedStudents(db, branchIds = []) {
  try {
    let query = `
      SELECT s.id, s.first_name, s.last_name, s.admission_number,
             COALESCE(s.enrolled_at, s.created_at) as admission_date,
             s.created_at, s.status, s.photo_url,
             br.name as branch_name,
             inq.id as inquiry_id, inq.source as inquiry_source
      FROM students s
      LEFT JOIN branches br ON br.id = s.branch_id
      LEFT JOIN inquiries inq ON inq.converted_student_id = s.id
    `;
    const params = [];
    if (branchIds && branchIds.length > 0) {
      query += ` WHERE s.branch_id IN (${branchIds.map(() => '?').join(',')})`;
      params.push(...branchIds);
    }
    query += ` ORDER BY s.id DESC LIMIT 8`;
    return db.prepare(query).all(...params);
  } catch (err) {
    return [];
  }
}

function fetchUpcomingFees(db, branchIds = []) {
  try {
    let query = `
      SELECT sf.id,
             COALESCE(sf.invoice_number, 'INV-' || sf.id) as receipt_number,
             sf.invoice_number,
             sf.title,
             sf.amount,
             sf.paid_amount,
             COALESCE(sf.balance_amount, sf.amount - sf.paid_amount) as balance_amount,
             sf.due_date,
             sf.period_start,
             sf.period_end,
             sf.status,
             s.first_name,
             s.last_name,
             s.admission_number,
             br.name as branch_name
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      LEFT JOIN branches br ON br.id = s.branch_id
      WHERE sf.status IN ('pending', 'partial', 'overdue')
         OR (sf.balance_amount > 0)
         OR (sf.due_date >= date('now'))
    `;
    const params = [];
    if (branchIds && branchIds.length > 0) {
      query += ` AND s.branch_id IN (${branchIds.map(() => '?').join(',')})`;
      params.push(...branchIds);
    }
    query += ` ORDER BY CASE WHEN sf.due_date IS NOT NULL AND sf.due_date != '' THEN 0 ELSE 1 END, sf.due_date ASC, sf.id DESC LIMIT 8`;
    return db.prepare(query).all(...params);
  } catch (err) {
    return [];
  }
}

function normalizeDate(val, fieldName = 'date') {
  if (!val) return null;
  const str = String(val).trim();
  if (!str) return null;
  return DateUtils.parseAndNormalizeDate(str, { fieldName, allowIso: true });
}

function getDaysUntilBirthday(dobStr, refDate = new Date()) {
  if (!dobStr) return null;
  const parts = String(dobStr).split(/[-/]/);
  if (parts.length < 3) return null;
  const month = parseInt(parts[1], 10) - 1;
  const day = parseInt(parts[2], 10);
  if (isNaN(month) || isNaN(day)) return null;

  const todayZero = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
  let bdayThisYear = new Date(todayZero.getFullYear(), month, day);

  if (bdayThisYear < todayZero) {
    bdayThisYear = new Date(todayZero.getFullYear() + 1, month, day);
  }

  const diffMs = bdayThisYear.getTime() - todayZero.getTime();
  const daysDiff = Math.round(diffMs / (1000 * 60 * 60 * 24));
  return {
    daysDiff,
    bdayDate: bdayThisYear,
    monthDayStr: `${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  };
}

function fetchUpcomingBirthdays(db, branchIds = [], maxDays = 7) {
  try {
    const now = new Date();
    // 1. Staff Birthdays (users and coaches)
    const staffQuery = `
      SELECT u.id, u.name, u.role, u.date_of_birth, u.avatar_url, 'user' as source
      FROM users u
      WHERE u.date_of_birth IS NOT NULL AND u.date_of_birth != ''
      UNION
      SELECT c.id, c.name, 'coach' as role, c.date_of_birth, c.profile_photo as avatar_url, 'coach' as source
      FROM coaches c
      WHERE c.date_of_birth IS NOT NULL AND c.date_of_birth != '' AND c.is_active = 1
    `;
    const allStaff = db.prepare(staffQuery).all();
    const seenStaffNames = new Set();
    const staffBirthdays = [];

    for (const s of allStaff) {
      const cleanName = (s.name || '').toLowerCase().trim();
      if (!cleanName || seenStaffNames.has(cleanName)) continue;
      seenStaffNames.add(cleanName);
      const bInfo = getDaysUntilBirthday(s.date_of_birth, now);
      if (bInfo && bInfo.daysDiff >= 0 && bInfo.daysDiff <= maxDays) {
        staffBirthdays.push({
          id: s.id,
          name: s.name,
          role: s.role || 'Staff',
          date_of_birth: s.date_of_birth,
          formatted_date: bInfo.bdayDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
          days_until: bInfo.daysDiff,
          is_today: bInfo.daysDiff === 0,
          avatar_url: s.avatar_url
        });
      }
    }
    staffBirthdays.sort((a, b) => a.days_until - b.days_until);

    // 2. Student Birthdays
    let studentQuery = `
      SELECT s.id, s.first_name, s.last_name, s.admission_number, s.date_of_birth, s.photo_url, br.name as branch_name
      FROM students s
      LEFT JOIN branches br ON br.id = s.branch_id
      WHERE s.status = 'active' AND s.date_of_birth IS NOT NULL AND s.date_of_birth != ''
    `;
    const sParams = [];
    if (branchIds && branchIds.length > 0) {
      studentQuery += ` AND s.branch_id IN (${branchIds.map(() => '?').join(',')})`;
      sParams.push(...branchIds);
    }
    const allStudents = db.prepare(studentQuery).all(...sParams);
    const studentBirthdays = [];

    for (const st of allStudents) {
      const bInfo = getDaysUntilBirthday(st.date_of_birth, now);
      if (bInfo && bInfo.daysDiff >= 0 && bInfo.daysDiff <= maxDays) {
        studentBirthdays.push({
          id: st.id,
          name: `${st.first_name || ''} ${st.last_name || ''}`.trim() || 'Student',
          admission_number: st.admission_number,
          branch_name: st.branch_name,
          date_of_birth: st.date_of_birth,
          formatted_date: bInfo.bdayDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
          days_until: bInfo.daysDiff,
          is_today: bInfo.daysDiff === 0,
          photo_url: st.photo_url
        });
      }
    }
    studentBirthdays.sort((a, b) => a.days_until - b.days_until);

    return { staffBirthdays, studentBirthdays };
  } catch (err) {
    console.error('Error fetching birthdays:', err.message);
    return { staffBirthdays: [], studentBirthdays: [] };
  }
}

function fetchInquiryPipeline(db, branchIds = []) {
  try {
    const today = new Date().toISOString().split('T')[0];
    let branchFilter = '';
    const params = [];
    if (branchIds && branchIds.length > 0) {
      branchFilter = ` AND branch_id IN (${branchIds.map(() => '?').join(',')})`;
      params.push(...branchIds);
    }

    const newCount = db.prepare(`SELECT COUNT(*) as c FROM inquiries WHERE status = 'new' ${branchFilter}`).get(...params).c;
    const todayFollowUps = db.prepare(`SELECT COUNT(*) as c FROM inquiries WHERE next_followup_date = ? AND status NOT IN ('converted', 'lost', 'rejected') ${branchFilter}`).get(today, ...params).c;
    const overdueFollowUps = db.prepare(`SELECT COUNT(*) as c FROM inquiries WHERE next_followup_date < ? AND status NOT IN ('converted', 'lost', 'rejected') ${branchFilter}`).get(today, ...params).c;
    const trialsScheduled = db.prepare(`SELECT COUNT(*) as c FROM inquiry_trials WHERE trial_date >= ? ${branchIds && branchIds.length > 0 ? `AND branch_id IN (${branchIds.map(() => '?').join(',')})` : ''}`).get(today, ...(branchIds && branchIds.length > 0 ? branchIds : [])).c;
    const totalActive = db.prepare(`SELECT COUNT(*) as c FROM inquiries WHERE status NOT IN ('converted', 'lost', 'rejected') ${branchFilter}`).get(...params).c;

    const convertedCount = db.prepare(`SELECT COUNT(*) as c FROM inquiries WHERE status = 'converted' ${branchFilter}`).get(...params).c;
    const totalInquiriesAll = db.prepare(`SELECT COUNT(*) as c FROM inquiries WHERE 1=1 ${branchFilter}`).get(...params).c;
    const conversionRate = totalInquiriesAll > 0 ? Math.round((convertedCount / totalInquiriesAll) * 100) : 0;

    let recentsQuery = `
      SELECT i.id, i.student_name, i.phone, i.status, i.next_followup_date, i.source, i.created_at,
             b.name as branch_name, s.name as sport_name
      FROM inquiries i
      LEFT JOIN branches b ON b.id = i.branch_id
      LEFT JOIN sports s ON s.id = i.sport_id
      WHERE i.status NOT IN ('converted', 'lost', 'rejected')
      ${branchFilter}
      ORDER BY 
        CASE 
          WHEN i.next_followup_date IS NOT NULL AND i.next_followup_date != '' AND i.next_followup_date < '${today}' THEN 1
          WHEN i.next_followup_date = '${today}' THEN 2
          ELSE 3
        END,
        i.id DESC
      LIMIT 6
    `;
    const actionableInquiries = db.prepare(recentsQuery).all(...params);

    return {
      newCount,
      todayFollowUps,
      overdueFollowUps,
      trialsScheduled,
      totalActive,
      convertedCount,
      conversionRate,
      actionableInquiries
    };
  } catch (err) {
    console.error('Error fetching inquiry pipeline:', err.message);
    return {
      newCount: 0,
      todayFollowUps: 0,
      overdueFollowUps: 0,
      trialsScheduled: 0,
      totalActive: 0,
      convertedCount: 0,
      conversionRate: 0,
      actionableInquiries: []
    };
  }
}

function fetchFeeDuesHub(db, branchIds = []) {
  try {
    const today = new Date().toISOString().split('T')[0];
    let branchFilter = '';
    const params = [];
    if (branchIds && branchIds.length > 0) {
      branchFilter = ` AND s.branch_id IN (${branchIds.map(() => '?').join(',')})`;
      params.push(...branchIds);
    }

    const overdueRow = db.prepare(`
      SELECT 
        COALESCE(SUM(sf.balance_amount), 0) as amount,
        COUNT(sf.id) as count,
        COUNT(DISTINCT sf.student_id) as student_count
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      WHERE sf.due_date < ? AND sf.balance_amount > 0 AND sf.status IN ('pending', 'partial', 'overdue')
      ${branchFilter}
    `).get(today, ...params);

    const todayDueRow = db.prepare(`
      SELECT 
        COALESCE(SUM(sf.balance_amount), 0) as amount,
        COUNT(sf.id) as count,
        COUNT(DISTINCT sf.student_id) as student_count
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      WHERE sf.due_date = ? AND sf.balance_amount > 0 AND sf.status IN ('pending', 'partial', 'overdue')
      ${branchFilter}
    `).get(today, ...params);

    const upcoming7DaysRow = db.prepare(`
      SELECT 
        COALESCE(SUM(sf.balance_amount), 0) as amount,
        COUNT(sf.id) as count,
        COUNT(DISTINCT sf.student_id) as student_count
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      WHERE sf.due_date > ? AND sf.due_date <= date(?, '+7 days') AND sf.balance_amount > 0 AND sf.status IN ('pending', 'partial', 'overdue')
      ${branchFilter}
    `).get(today, today, ...params);

    const upcoming30DaysRow = db.prepare(`
      SELECT 
        COALESCE(SUM(sf.balance_amount), 0) as amount,
        COUNT(sf.id) as count,
        COUNT(DISTINCT sf.student_id) as student_count
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      WHERE sf.due_date > ? AND sf.due_date <= date(?, '+30 days') AND sf.balance_amount > 0 AND sf.status IN ('pending', 'partial', 'overdue')
      ${branchFilter}
    `).get(today, today, ...params);

    const totalRow = db.prepare(`
      SELECT 
        COALESCE(SUM(sf.balance_amount), 0) as total_outstanding,
        COALESCE(SUM(sf.paid_amount), 0) as total_collected,
        COUNT(DISTINCT sf.student_id) as total_affected_students
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      WHERE sf.balance_amount > 0 AND sf.status IN ('pending', 'partial', 'overdue')
      ${branchFilter}
    `).get(...params);

    const monthStart = `${today.slice(0, 7)}-01`;
    const collectedThisMonthRow = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as amt FROM fee_payments
      WHERE payment_date >= ? AND status = 'completed'
    `).get(monthStart);

    return {
      overdue: {
        amount: Number(overdueRow ? overdueRow.amount : 0),
        count: Number(overdueRow ? overdueRow.count : 0),
        studentCount: Number(overdueRow ? overdueRow.student_count : 0)
      },
      dueToday: {
        amount: Number(todayDueRow ? todayDueRow.amount : 0),
        count: Number(todayDueRow ? todayDueRow.count : 0),
        studentCount: Number(todayDueRow ? todayDueRow.student_count : 0)
      },
      upcoming7Days: {
        amount: Number(upcoming7DaysRow ? upcoming7DaysRow.amount : 0),
        count: Number(upcoming7DaysRow ? upcoming7DaysRow.count : 0),
        studentCount: Number(upcoming7DaysRow ? upcoming7DaysRow.student_count : 0)
      },
      upcoming30Days: {
        amount: Number(upcoming30DaysRow ? upcoming30DaysRow.amount : 0),
        count: Number(upcoming30DaysRow ? upcoming30DaysRow.count : 0),
        studentCount: Number(upcoming30DaysRow ? upcoming30DaysRow.student_count : 0)
      },
      totalOutstanding: Number(totalRow ? totalRow.total_outstanding : 0),
      totalCollected: Number(totalRow ? totalRow.total_collected : 0),
      collectedThisMonth: Number(collectedThisMonthRow ? collectedThisMonthRow.amt : 0),
      totalAffectedStudents: Number(totalRow ? totalRow.total_affected_students : 0)
    };
  } catch (err) {
    console.error('Error fetching fee dues hub:', err.message);
    return {
      overdue: { amount: 0, count: 0, studentCount: 0 },
      dueToday: { amount: 0, count: 0, studentCount: 0 },
      upcoming7Days: { amount: 0, count: 0, studentCount: 0 },
      upcoming30Days: { amount: 0, count: 0, studentCount: 0 },
      totalOutstanding: 0,
      totalCollected: 0,
      collectedThisMonth: 0,
      totalAffectedStudents: 0
    };
  }
}

function fetchStaffAvailability(db, todayStr, scheduledBatches = []) {
  try {
    const leavesToday = db.prepare(`
      SELECT lr.id, lr.applicant_type, lr.applicant_id, lr.applicant_name,
             lr.start_date, lr.end_date, lr.reason, lr.status
      FROM leave_requests lr
      WHERE lr.status = 'approved' AND lr.start_date <= ? AND lr.end_date >= ?
      ORDER BY lr.id DESC
    `).all(todayStr, todayStr);

    const onLeaveApplicantIds = new Set(leavesToday.map(l => Number(l.applicant_id)));
    const onLeaveNames = new Set(leavesToday.map(l => (l.applicant_name || '').toLowerCase().trim()));

    const conflicts = [];
    for (const b of scheduledBatches) {
      const isCoachOnLeave = (b.coach_id && onLeaveApplicantIds.has(Number(b.coach_id))) ||
        (b.coach_name && onLeaveNames.has((b.coach_name || '').toLowerCase().trim()));
      if (isCoachOnLeave) {
        conflicts.push({
          batch_id: b.id,
          batch_name: b.name,
          start_time: b.start_time,
          end_time: b.end_time,
          coach_id: b.coach_id,
          coach_name: b.coach_name,
          sport_name: b.sport_name,
          branch_name: b.branch_name,
          enrolled_count: b.enrolled_count || 0
        });
      }
    }

    const activeCoaches = db.prepare(`
      SELECT id, name, phone, branch_id
      FROM coaches
      WHERE is_active = 1
    `).all();

    const availableCoaches = activeCoaches.filter(c => !onLeaveApplicantIds.has(Number(c.id)) && !onLeaveNames.has((c.name || '').toLowerCase().trim()));

    return {
      leavesToday,
      conflicts,
      affectedBatchesCount: conflicts.length,
      availableCoaches
    };
  } catch (err) {
    console.error('Error fetching staff availability:', err.message);
    return {
      leavesToday: [],
      conflicts: [],
      affectedBatchesCount: 0,
      availableCoaches: []
    };
  }
}

function calculatePriorityActions({ inquiryPipeline, feeDuesHub, scheduledBatches = [], staffAvailability, pendingLeaves = 0, isCoach = false }) {
  const actions = [];

  if (!isCoach && inquiryPipeline && inquiryPipeline.overdueFollowUps > 0) {
    actions.push({
      id: 'overdue_inquiries',
      type: 'danger',
      icon: 'fa-solid fa-phone-slash',
      title: `${inquiryPipeline.overdueFollowUps} Overdue Inquiry Follow-up${inquiryPipeline.overdueFollowUps === 1 ? '' : 's'}`,
      description: 'Prospective students waiting for callback past scheduled follow-up date.',
      actionLabel: 'Call Leads',
      actionRoute: 'inquiries',
      actionFilter: 'overdue',
      count: inquiryPipeline.overdueFollowUps
    });
  }

  if (staffAvailability && staffAvailability.affectedBatchesCount > 0) {
    actions.push({
      id: 'batch_leave_conflicts',
      type: 'danger',
      icon: 'fa-solid fa-person-circle-exclamation',
      title: `${staffAvailability.affectedBatchesCount} Batch${staffAvailability.affectedBatchesCount === 1 ? '' : 'es'} with Coach on Leave`,
      description: 'Assigned coach is on approved leave today. Assign substitute coach immediately.',
      actionLabel: 'Assign Substitute',
      actionRoute: 'batches',
      count: staffAvailability.affectedBatchesCount
    });
  }

  const uncompletedPastBatches = scheduledBatches.filter(b => b.attendance_status === 'not_started' || b.attendance_status === 'partially_marked');
  if (uncompletedPastBatches.length > 0) {
    actions.push({
      id: 'pending_attendance',
      type: 'warning',
      icon: 'fa-solid fa-clipboard-user',
      title: `${uncompletedPastBatches.length} Scheduled Batch${uncompletedPastBatches.length === 1 ? '' : 'es'} Need Attendance`,
      description: 'Daily training sessions scheduled today require student attendance verification.',
      actionLabel: 'Take Attendance',
      actionRoute: 'attendance',
      count: uncompletedPastBatches.length
    });
  }

  if (!isCoach && feeDuesHub && feeDuesHub.overdue.count > 0) {
    actions.push({
      id: 'overdue_fees',
      type: 'warning',
      icon: 'fa-solid fa-file-invoice-dollar',
      title: `₹${feeDuesHub.overdue.amount.toLocaleString()} Overdue Fees (${feeDuesHub.overdue.studentCount} Student${feeDuesHub.overdue.studentCount === 1 ? '' : 's'})`,
      description: 'Fee liabilities past due date. Send reminders or record collections.',
      actionLabel: 'Fee Ledger',
      actionRoute: 'fees',
      actionFilter: 'overdue',
      count: feeDuesHub.overdue.count
    });
  }

  if (!isCoach && pendingLeaves > 0) {
    actions.push({
      id: 'pending_leaves',
      type: 'info',
      icon: 'fa-solid fa-calendar-check',
      title: `${pendingLeaves} Staff Leave Request${pendingLeaves === 1 ? '' : 's'} Pending`,
      description: 'Review and approve/reject pending leave applications.',
      actionLabel: 'Review Leaves',
      actionRoute: 'leaves',
      count: pendingLeaves
    });
  }

  if (!isCoach && inquiryPipeline && inquiryPipeline.todayFollowUps > 0) {
    actions.push({
      id: 'today_inquiries',
      type: 'info',
      icon: 'fa-solid fa-calendar-day',
      title: `${inquiryPipeline.todayFollowUps} Inquiry Follow-up${inquiryPipeline.todayFollowUps === 1 ? '' : 's'} Due Today`,
      description: 'Scheduled outreach calls and follow-ups due today.',
      actionLabel: 'Open Inquiries',
      actionRoute: 'inquiries',
      actionFilter: 'today',
      count: inquiryPipeline.todayFollowUps
    });
  }

  return actions;
}

/**
 * GET /api/academy/dashboard
 * Aggregates role-scoped summary analytics from the tenant's isolated database
 */
academyRouter.get('/dashboard', (req, res) => {
  try {
    const db = req.tenantDb;
    const isCoach = req.user.role === 'coach';
    const isBranchAdmin = req.user.role === 'branch_admin';
    const coach = isCoach ? getCoachContext(db, req.user) : null;
    const coachId = coach ? coach.id : null;

    // Current local date components (avoiding UTC rollbacks)
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const dayNamesShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayNamesFull = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const curDayShort = dayNamesShort[now.getDay()];
    const curDayFull = dayNamesFull[now.getDay()];

    if (isCoach) {
      // Coach View: Strictly scoped to coach's batches and students. Financial data omitted!
      const coachBatches = coachId ? db.prepare(`
        SELECT id, name, days_of_week
        FROM batches
        WHERE coach_id = ? AND is_active = 1
      `).all(coachId) : [];

      const todayBatches = coachBatches.filter(b => {
        const days = b.days_of_week || '';
        return days.includes(curDayShort) || days.includes(curDayFull) || days.toLowerCase().includes('daily') || days.toLowerCase().includes('all');
      });

      const todayBatchIds = todayBatches.map(b => b.id);

      let studentsToTrainToday = 0;
      let totalEnrolledStudents = 0;
      if (todayBatchIds.length > 0) {
        studentsToTrainToday = db.prepare(`
          SELECT COUNT(DISTINCT student_id) as c
          FROM student_batch_enrollments
          WHERE batch_id IN (${todayBatchIds.map(() => '?').join(',')}) AND status = 'active'
        `).get(...todayBatchIds).c;
      }

      if (coachBatches.length > 0) {
        const allBatchIds = coachBatches.map(b => b.id);
        totalEnrolledStudents = db.prepare(`
          SELECT COUNT(DISTINCT student_id) as c
          FROM student_batch_enrollments
          WHERE batch_id IN (${allBatchIds.map(() => '?').join(',')}) AND status = 'active'
        `).get(...allBatchIds).c;
      }

      let markedBatchesCount = 0;
      if (todayBatchIds.length > 0) {
        markedBatchesCount = db.prepare(`
          SELECT COUNT(DISTINCT batch_id) as c
          FROM attendance
          WHERE batch_id IN (${todayBatchIds.map(() => '?').join(',')}) AND date = ?
        `).get(...todayBatchIds, today).c;
      }

      const pendingBatchesCount = Math.max(0, todayBatches.length - markedBatchesCount);

      // Scoped branch IDs for coach
      let coachBranchIds = [];
      if (coachId) {
        const cBranches = db.prepare(`SELECT DISTINCT branch_id FROM batches WHERE coach_id = ? AND branch_id IS NOT NULL`).all(coachId);
        coachBranchIds = cBranches.map(b => b.branch_id);
      }

      let coachTodayAtt = { total_marked: 0, present_count: 0, absent_count: 0, late_count: 0 };
      if (todayBatchIds.length > 0) {
        coachTodayAtt = db.prepare(`
          SELECT 
            COUNT(sa.id) as total_marked,
            SUM(CASE WHEN sa.status = 'present' THEN 1 ELSE 0 END) as present_count,
            SUM(CASE WHEN sa.status = 'absent' THEN 1 ELSE 0 END) as absent_count,
            SUM(CASE WHEN sa.status = 'late' THEN 1 ELSE 0 END) as late_count
          FROM attendance a
          JOIN student_attendance sa ON sa.attendance_id = a.id
          WHERE a.batch_id IN (${todayBatchIds.map(() => '?').join(',')}) AND a.date = ?
        `).get(...todayBatchIds, today);
      }

      const coachRecentAbsences = coachId ? db.prepare(`
        SELECT 
          sa.id,
          sa.status,
          sa.remarks,
          s.id as student_id,
          s.first_name,
          s.last_name,
          s.admission_number,
          b.name as batch_name,
          a.date as attendance_date
        FROM student_attendance sa
        JOIN attendance a ON a.id = sa.attendance_id
        JOIN students s ON s.id = sa.student_id
        JOIN batches b ON b.id = a.batch_id
        WHERE sa.status = 'absent' AND b.coach_id = ?
        ORDER BY a.date DESC, sa.id DESC
        LIMIT 10
      `).all(coachId) : [];

      const coachBirthdays = fetchUpcomingBirthdays(db, coachBranchIds);
      const coachStaffAvail = fetchStaffAvailability(db, today, todayBatches);
      const coachPriorityActions = calculatePriorityActions({
        inquiryPipeline: null,
        feeDuesHub: null,
        scheduledBatches: todayBatches,
        staffAvailability: coachStaffAvail,
        pendingLeaves: 0,
        isCoach: true
      });

      return res.json({
        success: true,
        userRole: 'coach',
        coachId,
        coachName: coach ? coach.name : req.user.name,
        academy: {
          id: req.academy.id,
          name: req.academy.name,
          slug: req.academy.slug,
          plan: req.academy.plan,
        },
        metrics: {
          isCoach: true,
          totalStudents: totalEnrolledStudents,
          totalCoaches: 1,
          totalBatches: coachBatches.length,
          totalBranches: coachBranchIds.length,
          todayBatchesCount: todayBatches.length,
          studentsToTrainToday,
          totalMyStudents: totalEnrolledStudents,
          myBatchesCount: coachBatches.length,
          todayAttendance: {
            date: today,
            scheduledBatches: todayBatches.length,
            markedBatches: markedBatchesCount,
            pendingBatches: pendingBatchesCount,
            completionRate: todayBatches.length > 0 ? Math.round((markedBatchesCount / todayBatches.length) * 100) : 100,
            marked: coachTodayAtt.total_marked || 0,
            present: coachTodayAtt.present_count || 0,
            absent: coachTodayAtt.absent_count || 0,
            late: coachTodayAtt.late_count || 0,
            scheduledStudents: studentsToTrainToday,
          },
        },
        recentAbsences: coachRecentAbsences,
        newlyJoinedStudents: fetchNewlyJoinedStudents(db, coachBranchIds),
        upcomingFees: [],
        upcomingEvents: fetchUpcomingEvents(db),
        birthdays: coachBirthdays,
        staffAvailability: coachStaffAvail,
        priorityActions: coachPriorityActions,
        feeDuesHub: null,
        inquiryPipeline: null
      });
    }

    // Branch Admin Scoping
    let branchIds = [];
    if (isBranchAdmin) {
      branchIds = db.prepare('SELECT branch_id FROM user_branch_assignments WHERE user_id = ?').all(req.user.userId).map(b => b.branch_id);
    }

    let studentCountQuery = "SELECT COUNT(*) as c FROM students WHERE status = 'active'";
    let coachCountQuery = "SELECT COUNT(*) as c FROM coaches WHERE is_active = 1";
    let batchCountQuery = "SELECT COUNT(*) as c FROM batches WHERE is_active = 1";
    let branchCountQuery = "SELECT COUNT(*) as c FROM branches WHERE is_active = 1";
    const studentParams = [];
    const batchParams = [];
    const branchParams = [];

    if (isBranchAdmin && branchIds.length > 0) {
      studentCountQuery += ` AND branch_id IN (${branchIds.map(() => '?').join(',')})`;
      studentParams.push(...branchIds);
      batchCountQuery += ` AND branch_id IN (${branchIds.map(() => '?').join(',')})`;
      batchParams.push(...branchIds);
      branchCountQuery += ` AND id IN (${branchIds.map(() => '?').join(',')})`;
      branchParams.push(...branchIds);
    }

    const totalStudents = db.prepare(studentCountQuery).get(...studentParams).c;
    const totalCoaches = db.prepare(coachCountQuery).get().c;
    const totalBatches = db.prepare(batchCountQuery).get(...batchParams).c;
    const totalBranches = db.prepare(branchCountQuery).get(...branchParams).c;

    const todayAttendance = db.prepare(`
      SELECT 
        COUNT(sa.id) as total_marked,
        SUM(CASE WHEN sa.status = 'present' THEN 1 ELSE 0 END) as present_count,
        SUM(CASE WHEN sa.status = 'absent' THEN 1 ELSE 0 END) as absent_count,
        SUM(CASE WHEN sa.status = 'late' THEN 1 ELSE 0 END) as late_count
      FROM attendance a
      JOIN student_attendance sa ON sa.attendance_id = a.id
      WHERE a.date = ?
    `).get(today);

    // Calculate total scheduled students today across active batches and fetch detailed batches
    let scheduledStudentsToday = 0;
    let matchedBatchesToday = [];
    try {
      const activeBatchesToday = db.prepare(`
        SELECT bt.*, s.name as sport_name, b.name as branch_name, c.name as coach_name,
               (SELECT COUNT(*) FROM student_batch_enrollments sbe WHERE sbe.batch_id = bt.id AND sbe.status = 'active') as enrolled_count
        FROM batches bt
        LEFT JOIN sports s ON s.id = bt.sport_id
        LEFT JOIN branches b ON b.id = bt.branch_id
        LEFT JOIN coaches c ON c.id = bt.coach_id
        WHERE bt.is_active = 1
        ${(isBranchAdmin && branchIds.length > 0) ? `AND bt.branch_id IN (${branchIds.map(() => '?').join(',')})` : ''}
      `).all(...((isBranchAdmin && branchIds.length > 0) ? branchIds : []));

      matchedBatchesToday = activeBatchesToday.filter(b => {
        const days = b.days_of_week || '';
        return days.includes(curDayShort) || days.includes(curDayFull) || days.toLowerCase().includes('daily') || days.toLowerCase().includes('all');
      });

      const batchIdsToday = matchedBatchesToday.map(b => b.id);
      if (batchIdsToday.length > 0) {
        scheduledStudentsToday = db.prepare(`
          SELECT COUNT(DISTINCT student_id) as c
          FROM student_batch_enrollments
          WHERE batch_id IN (${batchIdsToday.map(() => '?').join(',')}) AND status = 'active'
        `).get(...batchIdsToday).c;
      }
    } catch (_e) { }

    const recentAbsences = db.prepare(`
      SELECT 
        sa.id,
        sa.status,
        sa.remarks,
        s.id as student_id,
        s.first_name,
        s.last_name,
        s.admission_number,
        b.name as batch_name,
        a.date as attendance_date
      FROM student_attendance sa
      JOIN attendance a ON a.id = sa.attendance_id
      JOIN students s ON s.id = sa.student_id
      LEFT JOIN batches b ON b.id = a.batch_id
      WHERE sa.status = 'absent'
      ORDER BY a.date DESC, sa.id DESC
      LIMIT 10
    `).all();

    const feeStats = db.prepare(`
      SELECT 
        COUNT(*) as total_invoices,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN status = 'overdue' THEN 1 ELSE 0 END) as overdue_count,
        COALESCE(SUM(balance_amount), 0) as total_outstanding,
        COALESCE(SUM(paid_amount), 0) as total_collected
      FROM student_fees
    `).get();

    const pendingLeaves = db.prepare("SELECT COUNT(*) as c FROM leave_requests WHERE status = 'pending'").get().c;
    const recentActivity = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 5').all();

    // Priority Operations Hubs
    const scopedBranchIds = isBranchAdmin ? branchIds : [];
    const inquiryPipeline = fetchInquiryPipeline(db, scopedBranchIds);
    const feeDuesHub = fetchFeeDuesHub(db, scopedBranchIds);
    const staffAvailability = fetchStaffAvailability(db, today, matchedBatchesToday);
    const birthdays = fetchUpcomingBirthdays(db, scopedBranchIds);
    const priorityActions = calculatePriorityActions({
      inquiryPipeline,
      feeDuesHub,
      scheduledBatches: matchedBatchesToday,
      staffAvailability,
      pendingLeaves,
      isCoach: false
    });

    res.json({
      success: true,
      role: req.user.role,
      userRole: req.user.role,
      academy: {
        id: req.academy.id,
        name: req.academy.name,
        slug: req.academy.slug,
        plan: req.academy.plan,
        limits: {
          max_branches: req.academy.max_branches,
          max_students: req.academy.max_students,
          max_coaches: req.academy.max_coaches,
        },
      },
      metrics: {
        totalStudents,
        totalCoaches,
        totalBatches,
        totalBranches,
        todayAttendance: {
          date: today,
          marked: todayAttendance.total_marked || 0,
          present: todayAttendance.present_count || 0,
          absent: todayAttendance.absent_count || 0,
          late: todayAttendance.late_count || 0,
          scheduledStudents: scheduledStudentsToday,
        },
        fees: feeStats,
        pendingLeaves,
      },
      inquiryPipeline,
      feeDuesHub,
      staffAvailability,
      birthdays,
      priorityActions,
      recentAbsences,
      newlyJoinedStudents: fetchNewlyJoinedStudents(db, branchIds),
      upcomingFees: fetchUpcomingFees(db, branchIds),
      upcomingEvents: fetchUpcomingEvents(db),
      recentActivity,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/dashboard/upcoming-events
 * Dedicated endpoint returning upcoming events with student participant roster & moderation status
 */
academyRouter.get('/dashboard/upcoming-events', (req, res) => {
  try {
    const db = req.tenantDb;
    const upcomingEvents = fetchUpcomingEvents(db);
    res.json({ success: true, upcomingEvents });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/dashboard/today-batches
 * Returns batches scheduled for today scoped by user role with live attendance completion status
 */
academyRouter.get('/dashboard/today-batches', (req, res) => {
  try {
    const db = req.tenantDb;
    const isCoach = req.user.role === 'coach';
    const isBranchAdmin = req.user.role === 'branch_admin';
    const coach = isCoach ? getCoachContext(db, req.user) : null;
    const coachId = coach ? coach.id : null;

    const dateParam = req.query.date || null;
    const now = dateParam ? new Date(dateParam + 'T12:00:00') : new Date();
    const todayStr = dateParam || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    const dayNamesShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayNamesFull = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const curDayShort = dayNamesShort[now.getDay()];
    const curDayFull = dayNamesFull[now.getDay()];

    let query = `
      SELECT bt.*, s.name as sport_name, b.name as branch_name, c.name as coach_name,
             (SELECT COUNT(*) FROM student_batch_enrollments sbe WHERE sbe.batch_id = bt.id AND sbe.status = 'active') as enrolled_count
      FROM batches bt
      LEFT JOIN sports s ON s.id = bt.sport_id
      LEFT JOIN branches b ON b.id = bt.branch_id
      LEFT JOIN coaches c ON c.id = bt.coach_id
      WHERE bt.is_active = 1
    `;
    const params = [];

    if (isCoach) {
      if (!coachId) {
        return res.json({ success: true, today: todayStr, dayOfWeek: curDayShort, batches: [] });
      }
      query += ` AND bt.coach_id = ?`;
      params.push(coachId);
    } else if (isBranchAdmin) {
      const branches = db.prepare('SELECT branch_id FROM user_branch_assignments WHERE user_id = ?').all(req.user.userId).map(b => b.branch_id);
      if (branches.length > 0) {
        query += ` AND bt.branch_id IN (${branches.map(() => '?').join(',')})`;
        params.push(...branches);
      }
    }

    if (req.query.branch_id) {
      query += ` AND bt.branch_id = ?`;
      params.push(Number(req.query.branch_id));
    }

    query += ` ORDER BY bt.start_time ASC`;

    const allBatches = db.prepare(query).all(...params);

    // Filter by recurrence matching today
    const scheduledBatches = allBatches.filter(b => {
      const d = b.days_of_week || '';
      return d.includes(curDayShort) || d.includes(curDayFull) || d.toLowerCase().includes('daily') || d.toLowerCase().includes('all');
    });

    const currentTimeStr = `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}`;

    // Query approved leaves covering today to detect coach availability conflicts
    const approvedLeavesToday = db.prepare(`
      SELECT applicant_id, applicant_name FROM leave_requests
      WHERE status = 'approved' AND start_date <= ? AND end_date >= ?
    `).all(todayStr, todayStr);
    const leaveCoachIds = new Set(approvedLeavesToday.map(l => Number(l.applicant_id)));
    const leaveNames = new Set(approvedLeavesToday.map(l => (l.applicant_name || '').toLowerCase().trim()));

    const enriched = scheduledBatches.map(batch => {
      const attRecord = db.prepare('SELECT id, taken_by_user_id, notes, created_at FROM attendance WHERE batch_id = ? AND date = ?').get(batch.id, todayStr);
      let markedCount = 0;
      let presentCount = 0;
      let absentCount = 0;
      let lateCount = 0;
      let leaveCount = 0;

      if (attRecord) {
        const counts = db.prepare(`
          SELECT 
            COUNT(*) as total,
            SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) as present,
            SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) as absent,
            SUM(CASE WHEN status = 'late' THEN 1 ELSE 0 END) as late,
            SUM(CASE WHEN status = 'leave' THEN 1 ELSE 0 END) as leave
          FROM student_attendance
          WHERE attendance_id = ?
        `).get(attRecord.id);

        markedCount = counts ? counts.total : 0;
        presentCount = counts ? counts.present : 0;
        absentCount = counts ? counts.absent : 0;
        lateCount = counts ? counts.late : 0;
        leaveCount = counts ? counts.leave : 0;
      }

      let attendanceStatus = 'not_started';
      if (attRecord && markedCount >= (batch.enrolled_count || 1) && batch.enrolled_count > 0) {
        attendanceStatus = 'completed';
      } else if (attRecord && markedCount > 0) {
        attendanceStatus = 'partially_marked';
      } else {
        if (batch.start_time && batch.end_time) {
          if (currentTimeStr >= batch.start_time && currentTimeStr <= batch.end_time) {
            attendanceStatus = 'in_progress';
          } else if (currentTimeStr < batch.start_time) {
            attendanceStatus = 'upcoming';
          } else {
            attendanceStatus = 'not_started';
          }
        }
      }

      const isCoachOnLeave = (batch.coach_id && leaveCoachIds.has(Number(batch.coach_id))) ||
        (batch.coach_name && leaveNames.has((batch.coach_name || '').toLowerCase().trim()));

      return {
        ...batch,
        student_count: batch.enrolled_count || 0,
        attendance_id: attRecord ? attRecord.id : null,
        attendance_status: attendanceStatus,
        is_coach_on_leave: !!isCoachOnLeave,
        marked_count: markedCount,
        present_count: presentCount,
        absent_count: absentCount,
        late_count: lateCount,
        leave_count: leaveCount,
      };
    });

    res.json({
      success: true,
      today: todayStr,
      dayOfWeek: curDayShort,
      batches: enriched,
      todayBatches: enriched,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==========================================
// STUDENTS
// ==========================================

/**
 * GET /api/academy/students/export
 * Export students roster in CSV format
 */
academyRouter.get('/students/export', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!hasPermission(req, ['view_students', 'manage_students'])) {
      return res.status(403).json({ success: false, error: 'Permission to export student records required' });
    }

    const students = db.prepare(`
      SELECT s.id, s.student_code, s.first_name, s.last_name, s.email, s.phone, s.gender, s.date_of_birth,
             s.status, b.name as branch_name, bt.name as batch_name
      FROM students s
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN student_batch_enrollments sbe ON sbe.student_id = s.id AND sbe.status = 'active'
      LEFT JOIN batches bt ON bt.id = sbe.batch_id
      ORDER BY s.id ASC
    `).all();

    const headers = ['ID', 'Student Code', 'First Name', 'Last Name', 'Email', 'Phone', 'Gender', 'DOB', 'Status', 'Branch', 'Batch'];
    const rows = students.map(s => [
      s.id,
      s.student_code || '',
      s.first_name || '',
      s.last_name || '',
      s.email || '',
      s.phone || '',
      s.gender || '',
      s.date_of_birth ? DateUtils.formatDisplayDate(s.date_of_birth) : '',
      s.status || '',
      s.branch_name || '',
      s.batch_name || ''
    ]);

    const csvContent = [
      headers.map(h => `"${h}"`).join(','),
      ...rows.map(r => r.map(c => `"${String(c || '').replace(/"/g, '""')}"`).join(','))
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="students_export_${Date.now()}.csv"`);
    res.send(csvContent);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/students
 */
academyRouter.get('/students', (req, res) => {
  try {
    const db = req.tenantDb;
    const { search, branch_id, batch_id, status, page, limit } = req.query;

    let baseQuery = `
      FROM students s
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN student_batch_enrollments sbe ON sbe.student_id = s.id AND sbe.status = 'active'
      LEFT JOIN batches bt ON bt.id = sbe.batch_id
      LEFT JOIN sports sp ON sp.id = bt.sport_id
      LEFT JOIN student_technique_assignments sta ON sta.student_id = s.id AND sta.status = 'active'
      LEFT JOIN syllabus_techniques st ON st.id = sta.technique_id
      LEFT JOIN syllabus_categories sc ON sc.id = st.category_id
      WHERE 1=1
    `;
    const params = [];

    // Role-based scoping: Coach can only access students enrolled in their assigned batches!
    if (req.user.role === 'coach') {
      const coach = getCoachContext(db, req.user);
      if (coach) {
        baseQuery += ` AND bt.coach_id = ?`;
        params.push(coach.id);
      } else {
        baseQuery += ` AND 1=0`;
      }
    } else if (req.user.role === 'branch_admin') {
      const branches = db.prepare('SELECT branch_id FROM user_branch_assignments WHERE user_id = ?').all(req.user.userId).map(b => b.branch_id);
      if (branches.length > 0) {
        baseQuery += ` AND s.branch_id IN (${branches.map(() => '?').join(',')})`;
        params.push(...branches);
      }
    }

    if (search) {
      baseQuery += ` AND (s.first_name LIKE ? OR s.last_name LIKE ? OR s.student_code LIKE ? OR s.admission_number LIKE ? OR s.phone LIKE ? OR s.email LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term, term, term, term);
    }
    if (branch_id) {
      baseQuery += ` AND s.branch_id = ?`;
      params.push(Number(branch_id));
    }
    if (batch_id) {
      baseQuery += ` AND bt.id = ?`;
      params.push(Number(batch_id));
    }
    if (status) {
      baseQuery += ` AND s.status = ?`;
      params.push(status);
    }

    // Get total count
    const countRow = db.prepare(`SELECT COUNT(DISTINCT s.id) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `
      SELECT s.*, b.name as branch_name,
             bt.id as active_batch_id,
             bt.name as active_batch_name,
             bt.start_time as batch_start_time,
             bt.end_time as batch_end_time,
             sp.name as sport_name,
             sbe.start_date as batch_enrolled_date,
             st.id as active_technique_id,
             st.name as active_technique_name,
             st.level as active_technique_level,
             st.belt_level as active_technique_belt_level,
             sc.name as active_technique_category_name,
             sta.sessions_attended as active_technique_sessions
      ${baseQuery}
      GROUP BY s.id
      ORDER BY s.id DESC
    `;

    let students;
    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 20);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      students = db.prepare(selectQuery).all(...params, l, offset);
      students.forEach(s => {
        s.has_password = Boolean(s.password_hash);
        delete s.password_hash;
      });
      return res.json({
        success: true,
        students,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      students = db.prepare(selectQuery).all(...params);
      students.forEach(s => {
        s.has_password = Boolean(s.password_hash);
        delete s.password_hash;
      });
      return res.json({ success: true, students, total, page: 1, limit: total, totalPages: 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students
 */
academyRouter.post('/students', requirePermission(['create_students', 'manage_students', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      first_name,
      last_name,
      email,
      phone,
      date_of_birth,
      gender,
      guardian_name,
      guardian_phone,
      guardian_email,
      address,
      branch_id,
      blood_group,
      batch_id,
      photo_url,
    } = req.body;

    // Rule A & Cross-academy rejection
    if (req.body.academy_id && Number(req.body.academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy student creation is strictly forbidden' });
    }

    if (!first_name || !last_name) {
      return res.status(400).json({ success: false, error: 'First name and last name are required' });
    }

    // Validate branch exists in this tenant DB (Rule B & C)
    if (branch_id) {
      const branch = db.prepare('SELECT id FROM branches WHERE id = ?').get(Number(branch_id));
      if (!branch) {
        return res.status(400).json({ success: false, error: 'Specified branch does not exist in this academy' });
      }
    }

    // Enforce student quota via QuotaService
    QuotaService.assertCanCreate(req.academy.id, 'students', 1);

    // Generate unique student code: <academy_id>-0001
    const defaultStudentCode = InquiryService.generateStudentCode(db, req.body.branch_id, req.academy?.id || 1);
    const studentCode = req.body.student_code || defaultStudentCode;
    const admissionNumber = req.body.admission_number || studentCode;

    let passwordHash = null;
    if (req.body.password && String(req.body.password).trim().length >= 4) {
      passwordHash = bcrypt.hashSync(String(req.body.password).trim(), 10);
    }

    const insert = db.prepare(`
      INSERT INTO students (
        student_code, first_name, last_name, email, password_hash, phone, date_of_birth,
        gender, guardian_name, guardian_phone, guardian_email, address,
        branch_id, academy_id, blood_group, photo_url, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `);

    const result = insert.run(
      studentCode,
      first_name.trim(),
      last_name.trim(),
      email ? email.trim() : null,
      passwordHash,
      phone || null,
      normalizeDate(date_of_birth) || null,
      gender || null,
      guardian_name || null,
      guardian_phone || null,
      guardian_email || null,
      address || null,
      branch_id ? Number(branch_id) : null,
      req.academy.id,
      blood_group || null,
      photo_url || null
    );

    const newStudentId = result.lastInsertRowid;

    if (email && email.trim()) {
      try {
        const centralDb = getCentralDb();
        centralDb.prepare(`
          INSERT INTO academy_users_lookup (email, academy_id, role)
          VALUES (?, ?, 'student')
          ON CONFLICT(email, academy_id) DO UPDATE SET role = 'student'
        `).run(email.trim().toLowerCase(), req.academy.id);
      } catch (e) { }
    }

    // Optional initial batch enrollment (enforcing single active batch rule)
    if (batch_id) {
      const batch = db.prepare('SELECT id, branch_id FROM batches WHERE id = ?').get(Number(batch_id));
      if (!batch) {
        throw new Error('Selected training batch does not exist in this academy');
      }

      // If student has a branch specified, ensure the batch belongs to that branch (Rule C & D)
      if (branch_id && Number(branch_id) !== batch.branch_id) {
        throw new Error('Batch does not belong to the selected branch');
      }

      // If student didn't specify branch, set branch from batch
      if (!branch_id && batch.branch_id) {
        db.prepare('UPDATE students SET branch_id = ? WHERE id = ?').run(batch.branch_id, newStudentId);
      }

      // Enforce students_per_batch quota
      QuotaService.assertCanCreate(req.academy.id, 'students_per_batch', 1, { batchId: batch.id });

      const actorUserId = db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.userId)?.id || null;

      db.prepare(`
        INSERT INTO student_batch_enrollments (student_id, batch_id, start_date, status, assigned_by)
        VALUES (?, ?, DATE('now'), 'active', ?)
      `).run(newStudentId, batch.id, actorUserId);
    }

    // Assign initial syllabus technique (Rule 3)
    if (req.body.technique_id) {
      try {
        SyllabusService.assignStudentTechnique(db, req.academy.id, newStudentId, {
          technique_id: Number(req.body.technique_id),
          assigned_by: req.user.userId,
          action: 'initial',
          remarks: req.body.technique_remarks || 'Initial technique assignment on enrollment',
        });
      } catch (techErr) {
        console.warn('Initial technique assignment notice:', techErr.message);
      }
    } else {
      SyllabusService.autoAssignDefaultTechniqueIfNone(db, req.academy.id, newStudentId, req.user.userId);
    }

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details, ip_address)
      VALUES (?, ?, ?, 'CREATE', 'students', ?, ?, ?)
    `).run(req.user.userId, req.user.name, req.user.role, String(newStudentId), `Added student ${first_name} ${last_name} (${studentCode})`, req.ip);

    res.status(201).json({
      success: true,
      message: 'Student enrolled successfully',
      studentId: newStudentId,
      studentCode,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/:id/transfer-batch
 * Atomic batch transfer: deactivates current active batch, preserves history, and activates new batch
 */
academyRouter.post('/students/:id/transfer-batch', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.id);
    const { new_batch_id, transfer_reason, effective_date, academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy batch transfer is strictly forbidden' });
    }

    if (!new_batch_id) {
      return res.status(400).json({ success: false, error: 'new_batch_id is required' });
    }

    const student = db.prepare('SELECT id, first_name, last_name, branch_id FROM students WHERE id = ?').get(studentId);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in this academy' });
    }

    const targetBatch = db.prepare(`
      SELECT b.id, b.name, b.branch_id, br.name as branch_name 
      FROM batches b 
      LEFT JOIN branches br ON br.id = b.branch_id 
      WHERE b.id = ? AND b.is_active = 1
    `).get(Number(new_batch_id));

    if (!targetBatch) {
      return res.status(404).json({ success: false, error: 'Target training batch does not exist or is inactive' });
    }

    // Check if student is already actively enrolled in this exact batch
    const currentActive = db.prepare(`
      SELECT sbe.*, b.name as batch_name 
      FROM student_batch_enrollments sbe 
      JOIN batches b ON b.id = sbe.batch_id 
      WHERE sbe.student_id = ? AND sbe.status = 'active'
    `).get(studentId);

    if (currentActive && currentActive.batch_id === targetBatch.id) {
      return res.status(400).json({ success: false, error: `Student is already actively enrolled in '${targetBatch.name}'` });
    }

    // Enforce students_per_batch quota on destination batch
    QuotaService.assertCanCreate(req.academy.id, 'students_per_batch', 1, { batchId: targetBatch.id });

    const effDate = (effective_date ? normalizeDate(effective_date, 'effective_date') : null) || DateUtils.getTodayDate('Asia/Kolkata');

    // Atomic Transaction to execute transfer
    const executeTransfer = db.transaction(() => {
      // 1. Close/deactivate existing active enrollment (preserving history)
      if (currentActive) {
        db.prepare(`
          UPDATE student_batch_enrollments
          SET status = 'transferred',
              end_date = ?,
              transferred_to_batch_id = ?,
              transfer_reason = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(effDate, targetBatch.id, transfer_reason || 'Batch transfer', currentActive.id);
      }

      // 2. Insert new active enrollment (enforces idx_student_single_active_batch constraint)
      let actorUserId = null;
      if (req.user && req.user.userId) {
        try {
          const u = db.prepare('SELECT id FROM users WHERE id = ?').get(Number(req.user.userId));
          if (u) actorUserId = u.id;
        } catch (_) { }
      }

      db.prepare(`
        INSERT INTO student_batch_enrollments (
          student_id, batch_id, start_date, status, assigned_by
        ) VALUES (?, ?, ?, 'active', ?)
      `).run(studentId, targetBatch.id, effDate, actorUserId);

      // 3. Update student's branch if the new batch belongs to a different branch
      if (targetBatch.branch_id && targetBatch.branch_id !== student.branch_id) {
        db.prepare('UPDATE students SET branch_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(targetBatch.branch_id, studentId);
      }

      // 4. Audit Log
      db.prepare(`
        INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details, ip_address)
        VALUES (?, ?, ?, 'BATCH_TRANSFER', 'students', ?, ?, ?)
      `).run(
        actorUserId,
        req.user ? req.user.name : 'System',
        req.user ? req.user.role : 'admin',
        String(studentId),
        `Transferred student from '${currentActive ? currentActive.batch_name : 'None'}' to '${targetBatch.name}'. Reason: ${transfer_reason || 'None'}`,
        req.ip
      );
    });

    executeTransfer();

    res.json({
      success: true,
      message: `Successfully ${currentActive ? 'transferred student to' : 'assigned student to'} '${targetBatch.name}'`,
      previousBatch: currentActive ? currentActive.batch_name : null,
      newBatch: targetBatch.name,
      effectiveDate: effDate,
    });
  } catch (err) {
    console.error('[Batch Transfer Error]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/:id/unassign-batch
 * Removes a student from their active batch, keeping them active but unassigned
 */
academyRouter.post('/students/:id/unassign-batch', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.id);
    const { reason, effective_date } = req.body;

    const currentActive = db.prepare(`
      SELECT sbe.*, b.name as batch_name 
      FROM student_batch_enrollments sbe 
      JOIN batches b ON b.id = sbe.batch_id 
      WHERE sbe.student_id = ? AND sbe.status = 'active'
    `).get(studentId);

    if (!currentActive) {
      return res.json({ success: true, message: 'Student is already not enrolled in any batch' });
    }

    const effDate = (effective_date ? normalizeDate(effective_date, 'effective_date') : null) || DateUtils.getTodayDate('Asia/Kolkata');
    db.prepare(`
      UPDATE student_batch_enrollments
      SET status = 'completed',
          end_date = ?,
          transfer_reason = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(effDate, reason || 'Unassigned from batch by admin', currentActive.id);

    res.json({
      success: true,
      message: `Successfully removed student from batch '${currentActive.batch_name}'`,
      previousBatch: currentActive.batch_name,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/bulk-enroll
 * Bulk assign students to a batch; strictly enforces single active batch rule
 */
academyRouter.post('/students/bulk-enroll', (req, res) => {
  try {
    const db = req.tenantDb;
    const { batch_id, student_ids, force_transfer = false, transfer_reason, academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy operations are strictly forbidden' });
    }

    if (!batch_id || !Array.isArray(student_ids) || student_ids.length === 0) {
      return res.status(400).json({ success: false, error: 'batch_id and non-empty student_ids array are required' });
    }

    const batch = db.prepare('SELECT id, name, branch_id FROM batches WHERE id = ? AND is_active = 1').get(Number(batch_id));
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Specified batch does not exist in this academy or is inactive' });
    }

    const results = {
      enrolled: [],
      transferred: [],
      rejected: [],
    };

    const tx = db.transaction(() => {
      for (const sId of student_ids) {
        const student = db.prepare('SELECT id, first_name, last_name, branch_id FROM students WHERE id = ?').get(Number(sId));
        if (!student) {
          results.rejected.push({ studentId: sId, error: 'Student not found in this academy' });
          continue;
        }

        const currentActive = db.prepare("SELECT id, batch_id FROM student_batch_enrollments WHERE student_id = ? AND status = 'active'").get(student.id);

        if (currentActive) {
          if (currentActive.batch_id === batch.id) {
            results.rejected.push({ studentId: student.id, error: 'Student is already actively enrolled in this batch' });
            continue;
          }

          if (!force_transfer) {
            results.rejected.push({ studentId: student.id, error: 'Student already has an active batch. Explicit transfer required.' });
            continue;
          }

          const actorUserId = db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.userId)?.id || null;

          // Force transfer atomically
          db.prepare(`
            UPDATE student_batch_enrollments
            SET status = 'transferred', end_date = DATE('now'), transferred_to_batch_id = ?, transfer_reason = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(batch.id, transfer_reason || 'Bulk transfer', currentActive.id);

          db.prepare(`
            INSERT INTO student_batch_enrollments (student_id, batch_id, start_date, status, assigned_by)
            VALUES (?, ?, DATE('now'), 'active', ?)
          `).run(student.id, batch.id, actorUserId);

          if (batch.branch_id && batch.branch_id !== student.branch_id) {
            db.prepare('UPDATE students SET branch_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(batch.branch_id, student.id);
          }

          results.transferred.push(student.id);
        } else {
          // No current active batch, enroll directly
          const actorUserId = db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.userId)?.id || null;

          db.prepare(`
            INSERT INTO student_batch_enrollments (student_id, batch_id, start_date, status, assigned_by)
            VALUES (?, ?, DATE('now'), 'active', ?)
          `).run(student.id, batch.id, actorUserId);

          if (batch.branch_id && !student.branch_id) {
            db.prepare('UPDATE students SET branch_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(batch.branch_id, student.id);
          }

          results.enrolled.push(student.id);
        }
      }
    });

    tx();

    res.json({
      success: true,
      message: `Bulk enrollment completed: ${results.enrolled.length} enrolled, ${results.transferred.length} transferred, ${results.rejected.length} rejected`,
      results,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/import
 * CSV / Batch student import with full validation of branch and batch relationships
 */
academyRouter.post('/students/import', requirePermission(['import_students', 'manage_students', 'create_students', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { students, academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy student import is strictly forbidden' });
    }

    if (!Array.isArray(students) || students.length === 0) {
      return res.status(400).json({ success: false, error: 'students array is required' });
    }

    // Enforce student quota for bulk import
    QuotaService.assertCanCreate(req.academy.id, 'students', students.length);

    const imported = [];
    const duplicates = [];
    const errors = [];

    const normalizePhone = (val) => (val ? String(val).trim().replace(/[\s\-()]+/g, '') : '');

    // Pre-load existing students for duplicate detection before inserting
    const existingStudents = db.prepare(
      'SELECT id, student_code, first_name, last_name, email, phone, date_of_birth FROM students'
    ).all();

    const emailMap = new Map();
    const codeMap = new Map();
    const nameMap = new Map();

    const indexStudent = (stu) => {
      if (stu.email) {
        emailMap.set(String(stu.email).trim().toLowerCase(), stu);
      }
      if (stu.student_code) {
        codeMap.set(String(stu.student_code).trim().toLowerCase(), stu);
      }
      const nKey = `${String(stu.first_name).trim().toLowerCase()}|${String(stu.last_name).trim().toLowerCase()}`;
      if (!nameMap.has(nKey)) nameMap.set(nKey, []);
      nameMap.get(nKey).push(stu);
    };

    for (const es of existingStudents) {
      indexStudent(es);
    }

    const findDuplicateStudent = ({ studentCode, firstName, lastName, email, phone, dob }) => {
      if (studentCode) {
        const match = codeMap.get(studentCode.trim().toLowerCase());
        if (match) {
          return {
            student: match,
            reason: `Duplicate student code '${studentCode}' (existing Student ID #${match.id})`,
          };
        }
      }
      if (email) {
        const match = emailMap.get(email.toLowerCase());
        if (match) {
          return {
            student: match,
            reason: `Duplicate email '${email}' (existing Student ID #${match.id}: ${match.first_name} ${match.last_name})`,
          };
        }
      }
      const nKey = `${firstName.toLowerCase()}|${lastName.toLowerCase()}`;
      const nameMatches = nameMap.get(nKey);
      if (nameMatches && nameMatches.length > 0) {
        const normPhone = normalizePhone(phone);
        for (const match of nameMatches) {
          const matchPhone = normalizePhone(match.phone);
          if (normPhone && matchPhone && normPhone === matchPhone) {
            return {
              student: match,
              reason: `Duplicate student '${firstName} ${lastName}' with phone '${phone}' (existing Student ID #${match.id})`,
            };
          }
          if (dob && match.date_of_birth && dob === match.date_of_birth) {
            return {
              student: match,
              reason: `Duplicate student '${firstName} ${lastName}' with DOB '${dob}' (existing Student ID #${match.id})`,
            };
          }
          if (!normPhone && !email) {
            return {
              student: match,
              reason: `Duplicate student name '${firstName} ${lastName}' (existing Student ID #${match.id})`,
            };
          }
        }
      }
      return null;
    };

    const tx = db.transaction(() => {
      for (let i = 0; i < students.length; i++) {
        const rowNum = i + 1;
        const item = students[i];
        if (!item.first_name || !item.last_name || !String(item.first_name).trim() || !String(item.last_name).trim()) {
          errors.push({ row: rowNum, error: 'First name and last name required' });
          continue;
        }

        // Cross-academy check on individual record
        if (item.academy_id && Number(item.academy_id) !== req.academy.id) {
          errors.push({ row: rowNum, error: 'Cross-academy ID rejected' });
          continue;
        }

        let branchId = null;
        if (item.branch_id !== undefined && item.branch_id !== null && item.branch_id !== '') {
          const bNum = Number(item.branch_id);
          if (!isNaN(bNum)) {
            const br = db.prepare('SELECT id FROM branches WHERE id = ?').get(bNum);
            if (br) {
              branchId = br.id;
            } else {
              errors.push({ row: rowNum, error: `Branch ID ${item.branch_id} does not exist in this academy` });
              continue;
            }
          }
        }
        if (!branchId && (item.branch_name || item.branch)) {
          const bName = String(item.branch_name || item.branch).trim();
          const br = db.prepare('SELECT id FROM branches WHERE name = ? COLLATE NOCASE').get(bName);
          if (br) {
            branchId = br.id;
          } else {
            errors.push({ row: rowNum, error: `Branch '${bName}' does not exist in this academy` });
            continue;
          }
        }

        let batchId = null;
        if (item.batch_id !== undefined && item.batch_id !== null && item.batch_id !== '') {
          const btNum = Number(item.batch_id);
          if (!isNaN(btNum)) {
            const bt = db.prepare('SELECT id, branch_id FROM batches WHERE id = ?').get(btNum);
            if (bt) {
              batchId = bt.id;
              if (!branchId && bt.branch_id) branchId = bt.branch_id;
              if (branchId && bt.branch_id && branchId !== bt.branch_id) {
                errors.push({ row: rowNum, error: 'Batch does not belong to the selected branch' });
                continue;
              }
            } else {
              errors.push({ row: rowNum, error: `Batch ID ${item.batch_id} does not exist in this academy` });
              continue;
            }
          }
        }
        if (!batchId && (item.batch_name || item.batch)) {
          const btName = String(item.batch_name || item.batch).trim();
          const bt = db.prepare('SELECT id, branch_id FROM batches WHERE name = ? COLLATE NOCASE').get(btName);
          if (bt) {
            batchId = bt.id;
            if (!branchId && bt.branch_id) branchId = bt.branch_id;
            if (branchId && bt.branch_id && branchId !== bt.branch_id) {
              errors.push({ row: rowNum, error: 'Batch does not belong to the selected branch' });
              continue;
            }
          } else {
            errors.push({ row: rowNum, error: `Batch '${btName}' does not exist in this academy` });
            continue;
          }
        }

        let dob = null;
        const rawDob = item.date_of_birth || item.dob;
        if (rawDob && String(rawDob).trim()) {
          try {
            dob = DateUtils.parseAndNormalizeDate(rawDob, { fieldName: 'date_of_birth', allowIso: true });
          } catch (err) {
            errors.push({ row: rowNum, error: `Invalid date of birth: ${err.message}` });
            continue;
          }
        }

        const firstName = String(item.first_name).trim();
        const lastName = String(item.last_name).trim();
        const cleanEmail = item.email ? String(item.email).trim() : null;
        const cleanPhone = item.phone ? String(item.phone).trim() : null;
        const providedCode = item.student_code ? String(item.student_code).trim() : null;

        // Check for duplicates against existing students and earlier rows in this import
        const dup = findDuplicateStudent({
          studentCode: providedCode,
          firstName,
          lastName,
          email: cleanEmail,
          phone: cleanPhone,
          dob,
        });

        if (dup) {
          duplicates.push({
            row: rowNum,
            name: `${firstName} ${lastName}`,
            reason: dup.reason,
            existingId: dup.student.id,
            existingCode: dup.student.student_code,
          });
          continue;
        }

        const studentCode = providedCode || `STU-IMP-${Date.now()}-${i}-${Math.floor(1000 + Math.random() * 9000)}`;
        const gender = (item.gender && ['male', 'female', 'other'].includes(String(item.gender).toLowerCase().trim()))
          ? String(item.gender).toLowerCase().trim()
          : (String(item.gender || '').toLowerCase().startsWith('m') ? 'male' : (String(item.gender || '').toLowerCase().startsWith('f') ? 'female' : 'other'));

        const guardianPhone = item.guardian_phone || item.emergency_contact || null;
        const guardianName = item.guardian_name || item.parent_name || null;

        const ins = db.prepare(`
          INSERT INTO students (
            student_code, first_name, last_name, email, phone, date_of_birth,
            gender, guardian_name, guardian_phone, guardian_email, address,
            branch_id, academy_id, blood_group, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
        `);

        const res = ins.run(
          studentCode,
          firstName,
          lastName,
          cleanEmail,
          cleanPhone,
          dob,
          gender,
          guardianName,
          guardianPhone,
          item.guardian_email || null,
          item.address || null,
          branchId,
          req.academy.id,
          item.blood_group || null
        );

        const newId = Number(res.lastInsertRowid);

        if (batchId) {
          try {
            const actorUserId = db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.userId)?.id || null;
            db.prepare(`
              INSERT INTO student_batch_enrollments (student_id, batch_id, start_date, status, assigned_by)
              VALUES (?, ?, DATE('now'), 'active', ?)
            `).run(newId, batchId, actorUserId);
          } catch (e) { }
        }

        // Index newly inserted student so duplicates within the same file are also caught
        indexStudent({
          id: newId,
          student_code: studentCode,
          first_name: firstName,
          last_name: lastName,
          email: cleanEmail,
          phone: cleanPhone,
          date_of_birth: dob,
        });

        imported.push({ id: newId, student_code: studentCode, name: `${firstName} ${lastName}` });
      }
    });

    tx();

    const totalRows = students.length;

    if (imported.length === 0 && errors.length > 0 && duplicates.length === 0) {
      return res.status(400).json({
        success: false,
        error: errors.map(e => `Row ${e.row}: ${e.error}`).join('; '),
        totalRows,
        importedCount: 0,
        duplicateCount: 0,
        errorCount: errors.length,
        imported,
        duplicates,
        errors,
      });
    }

    if (imported.length === 0 && duplicates.length > 0) {
      return res.status(409).json({
        success: false,
        error: `No students imported: ${duplicates.length} duplicate(s) skipped${errors.length > 0 ? `, ${errors.length} invalid row(s)` : ''}.`,
        totalRows,
        importedCount: 0,
        duplicateCount: duplicates.length,
        errorCount: errors.length,
        imported,
        duplicates,
        errors,
      });
    }

    let message = `Imported ${imported.length} of ${totalRows} student(s).`;
    if (duplicates.length > 0) message += ` ${duplicates.length} duplicate(s) skipped.`;
    if (errors.length > 0) message += ` ${errors.length} invalid row(s) skipped.`;

    res.status(201).json({
      success: true,
      message,
      totalRows,
      importedCount: imported.length,
      duplicateCount: duplicates.length,
      errorCount: errors.length,
      imported,
      duplicates,
      errors,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/coaches/import
 * CSV / Batch coach and staff import
 */
academyRouter.post('/coaches/import', requirePermission(['import_coaches', 'manage_coaches', 'create_coaches', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const centralDb = getCentralDb();
    const { coaches } = req.body;

    if (!Array.isArray(coaches) || coaches.length === 0) {
      return res.status(400).json({ success: false, error: 'coaches array is required' });
    }

    QuotaService.assertCanCreate(req.academy.id, 'coaches', coaches.length);

    const imported = [];
    const errors = [];

    for (let i = 0; i < coaches.length; i++) {
      const item = coaches[i];
      if (!item.name || !item.name.trim()) {
        errors.push({ row: i + 1, error: 'Coach name is required' });
        continue;
      }

      const candidateRole = item.role || 'coach';
      try {
        SecurityGuardService.assertCanCreateOrImportUser({
          db,
          actor: req.user,
          role: candidateRole,
          custom_permissions: item.custom_permissions || []
        });
      } catch (secErr) {
        errors.push({ row: i + 1, error: secErr.message });
        continue;
      }

      let branchId = item.branch_id ? Number(item.branch_id) : null;
      if (!branchId && (item.branch_name || item.branch)) {
        const br = db.prepare('SELECT id FROM branches WHERE name = ? COLLATE NOCASE').get(String(item.branch_name || item.branch).trim());
        if (br) branchId = br.id;
      }

      let sportId = item.sport_id ? Number(item.sport_id) : null;
      if (!sportId && (item.sport_name || item.sport)) {
        const sp = db.prepare('SELECT id FROM sports WHERE name = ? COLLATE NOCASE').get(String(item.sport_name || item.sport).trim());
        if (sp) sportId = sp.id;
      }

      const email = item.email && item.email.trim()
        ? item.email.trim()
        : `${item.name.toLowerCase().replace(/[^a-z0-9]/g, '')}_${Date.now()}_${i}@academy.internal`;

      try {
        const result = UserService.createStaffUser(db, centralDb, req.academy.id, {
          name: item.name.trim(),
          email,
          phone: item.phone || null,
          password: item.password || 'password123',
          role: item.role || 'coach',
          branch_id: branchId,
          sport_id: sportId,
          designation: item.designation || 'Coach',
          employment_type: item.employment_type || 'full_time',
          experience_years: item.experience_years ? Number(item.experience_years) : 0,
          compensation_mode: item.salary_type || 'monthly',
          salary_amount: Number(item.salary_amount) || 0,
        }, req.user?.userId || null);

        imported.push({ id: result.coachId, name: item.name, role: result.role });
      } catch (e) {
        errors.push({ row: i + 1, error: e.message });
      }
    }

    if (imported.length === 0 && errors.length > 0) {
      return res.status(400).json({
        success: false,
        error: errors.map(e => `Row ${e.row}: ${e.error}`).join('; '),
        errors,
      });
    }

    res.status(201).json({
      success: true,
      message: `Imported ${imported.length} coach/staff member(s). ${errors.length > 0 ? `${errors.length} skipped.` : ''}`,
      importedCount: imported.length,
      imported,
      errors,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/batches/sample-csv
 * Downloadable pre-formatted sample CSV template for training batch import
 */
academyRouter.get('/batches/sample-csv', requirePermission(['download_batches_sample', 'view_batches', 'manage_batches']), (req, res) => {
  try {
    const db = req.tenantDb;
    const branches = db.prepare('SELECT name FROM branches ORDER BY id ASC LIMIT 1').all();
    const sports = db.prepare('SELECT name FROM sports ORDER BY id ASC LIMIT 1').all();
    const branchName = branches.length > 0 ? branches[0].name : 'Main Campus';
    const sportName = sports.length > 0 ? sports[0].name : 'Karate';

    const csvContent = 'Batch Name,Branch,Sport,Coach,Days,Start Time,End Time,Capacity,Fee\r\n' +
      `"Morning Kumite Elite","${branchName}","${sportName}",,"Mon,Wed,Fri","06:30","07:30",25,2500\r\n` +
      `"Evening Beginners Kata","${branchName}","${sportName}",,"Tue,Thu,Sat","17:00","18:00",30,2000\r\n` +
      `"Weekend Advanced Dojo","${branchName}","${sportName}",,"Sat,Sun","08:00","10:00",20,3000\r\n`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="training_batches_sample.csv"');
    res.send(csvContent);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/batches/import
 * CSV Batch schedule import
 */
academyRouter.post('/batches/import', requirePermission(['import_batches', 'manage_batches']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { batches } = req.body;

    if (!Array.isArray(batches) || batches.length === 0) {
      return res.status(400).json({ success: false, error: 'batches array is required' });
    }

    QuotaService.assertCanCreate(req.academy.id, 'batches', batches.length);

    const imported = [];
    const errors = [];

    const tx = db.transaction(() => {
      for (let i = 0; i < batches.length; i++) {
        const item = batches[i];
        if (!item.name || !item.name.trim()) {
          errors.push({ row: i + 1, error: 'Batch name is required' });
          continue;
        }

        let branchId = item.branch_id ? Number(item.branch_id) : null;
        if (!branchId && (item.branch_name || item.branch)) {
          const br = db.prepare('SELECT id FROM branches WHERE name = ? COLLATE NOCASE').get(String(item.branch_name || item.branch).trim());
          if (br) branchId = br.id;
        }

        let sportId = item.sport_id ? Number(item.sport_id) : null;
        if (!sportId && (item.sport_name || item.sport)) {
          const sp = db.prepare('SELECT id FROM sports WHERE name = ? COLLATE NOCASE').get(String(item.sport_name || item.sport).trim());
          if (sp) sportId = sp.id;
        }

        const maxCap = item.max_capacity ? Number(item.max_capacity) : (item.capacity ? Number(item.capacity) : 30);
        const startTime = item.start_time || '07:00';
        const endTime = item.end_time || '08:00';
        const days = item.days || 'Mon,Wed,Fri';

        const ins = db.prepare(`
          INSERT INTO batches (name, branch_id, sport_id, max_capacity, start_time, end_time, days, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
        `);
        const r = ins.run(item.name.trim(), branchId, sportId, maxCap, startTime, endTime, days);
        imported.push({ id: r.lastInsertRowid, name: item.name.trim() });
      }
    });
    tx();

    if (imported.length === 0 && errors.length > 0) {
      return res.status(400).json({
        success: false,
        error: errors.map(e => `Row ${e.row}: ${e.error}`).join('; '),
        errors,
      });
    }

    res.status(201).json({
      success: true,
      message: `Imported ${imported.length} batch(es). ${errors.length > 0 ? `${errors.length} skipped.` : ''}`,
      importedCount: imported.length,
      imported,
      errors,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/students/:id/enrollment-history
 * Returns the complete batch assignment audit trail for a student
 */
academyRouter.get('/students/:id/enrollment-history', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.id);

    const history = db.prepare(`
      SELECT 
        sbe.*,
        b.name as batch_name,
        sp.name as sport_name,
        br.name as branch_name,
        tb.name as transferred_to_batch_name,
        u.name as assigned_by_name
      FROM student_batch_enrollments sbe
      JOIN batches b ON b.id = sbe.batch_id
      LEFT JOIN sports sp ON sp.id = b.sport_id
      LEFT JOIN branches br ON br.id = b.branch_id
      LEFT JOIN batches tb ON tb.id = sbe.transferred_to_batch_id
      LEFT JOIN users u ON u.id = sbe.assigned_by
      WHERE sbe.student_id = ?
      ORDER BY sbe.id DESC
    `).all(studentId);

    res.json({ success: true, history });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/students/:id
 */
academyRouter.put('/students/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const {
      first_name,
      last_name,
      email,
      phone,
      date_of_birth,
      gender,
      guardian_name,
      guardian_phone,
      guardian_email,
      address,
      branch_id,
      blood_group,
      status,
      academy_id,
      batch_id,
      password,
      photo_url,
      allowed_attendance_modes,
      biometric_consent_given,
      parent_biometric_consent,
      biometric_consent_by,
    } = req.body;

    // Rule A & Cross-academy check
    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy student modification or ownership change is strictly forbidden' });
    }

    // Direct batch assignment prohibited on student update to preserve audit history
    if (batch_id !== undefined) {
      return res.status(400).json({
        success: false,
        error: 'Batch assignment cannot be changed directly on student update. Use POST /api/academy/students/:id/transfer-batch to preserve complete audit history.',
      });
    }

    const student = db.prepare('SELECT id FROM students WHERE id = ?').get(id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in this academy' });
    }

    if (branch_id) {
      const branch = db.prepare('SELECT id FROM branches WHERE id = ?').get(Number(branch_id));
      if (!branch) {
        return res.status(400).json({ success: false, error: 'Specified branch does not exist in this academy' });
      }
    }

    db.prepare(`
      UPDATE students
      SET first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          email = COALESCE(?, email),
          phone = COALESCE(?, phone),
          date_of_birth = COALESCE(?, date_of_birth),
          gender = COALESCE(?, gender),
          guardian_name = COALESCE(?, guardian_name),
          guardian_phone = COALESCE(?, guardian_phone),
          guardian_email = COALESCE(?, guardian_email),
          address = COALESCE(?, address),
          branch_id = COALESCE(?, branch_id),
          blood_group = COALESCE(?, blood_group),
          photo_url = CASE WHEN ? = 1 THEN ? ELSE photo_url END,
          status = COALESCE(?, status),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      first_name || null,
      last_name || null,
      email || null,
      phone || null,
      (date_of_birth !== undefined ? (normalizeDate(date_of_birth) || null) : null),
      gender || null,
      guardian_name || null,
      guardian_phone || null,
      guardian_email || null,
      address || null,
      branch_id ? Number(branch_id) : null,
      blood_group || null,
      photo_url !== undefined ? 1 : 0,
      photo_url || null,
      status || null,
      id
    );

    // Update password if provided
    if (password && String(password).trim().length > 0) {
      const hash = bcrypt.hashSync(String(password).trim(), 10);
      db.prepare('UPDATE students SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(hash, id);
    }

    // Update allowed attendance modes if provided by academy admin
    if (allowed_attendance_modes !== undefined) {
      let modes = ['qr', 'face'];
      if (Array.isArray(allowed_attendance_modes)) {
        modes = allowed_attendance_modes.filter(m => ['qr', 'face'].includes(m));
        if (modes.length === 0) modes = ['qr'];
      } else if (typeof allowed_attendance_modes === 'string') {
        try {
          const parsed = JSON.parse(allowed_attendance_modes);
          if (Array.isArray(parsed)) modes = parsed.filter(m => ['qr', 'face'].includes(m));
        } catch (_) {
          if (['qr', 'face'].includes(allowed_attendance_modes)) modes = [allowed_attendance_modes];
        }
      }
      db.prepare('UPDATE students SET allowed_attendance_modes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(JSON.stringify(modes), id);
    }

    // Update parent/guardian biometric consent if specified
    if (biometric_consent_given !== undefined || parent_biometric_consent !== undefined) {
      const isGranted = Boolean(biometric_consent_given || parent_biometric_consent);
      const consentGivenBy = biometric_consent_by || guardian_name || `${first_name || 'Student'}'s Guardian`;
      FaceBiometricsService.recordConsent(db, req.academy.id, id, {
        consent_given_by: consentGivenBy,
        guardian_relationship: req.body.guardian_relationship || 'parent',
        consent_status: isGranted ? 'granted' : 'withdrawn',
        notes: isGranted ? 'Biometric consent updated by administrator during profile edit' : 'Consent withdrawn by administrator',
        ip_address: req.ip,
      });
    }

    // Sync student email to central lookup
    const updatedStudent = db.prepare('SELECT email FROM students WHERE id = ?').get(id);
    if (updatedStudent && updatedStudent.email) {
      try {
        const centralDb = getCentralDb();
        centralDb.prepare(`
          INSERT INTO academy_users_lookup (email, academy_id, role)
          VALUES (?, ?, 'student')
          ON CONFLICT(email, academy_id) DO UPDATE SET role = 'student'
        `).run(updatedStudent.email.trim().toLowerCase(), req.academy.id);
      } catch (e) { }
    }

    res.json({ success: true, message: 'Student updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const uploadStudentPhotoMiddleware = StorageService.getStudentPhotoUploadMiddleware().single('photo');

/**
 * POST /api/academy/students/upload-photo
 * Uploads a student profile photo before or during enrollment
 */
academyRouter.post('/students/upload-photo', requirePermission(['create_students', 'manage_students', 'all']), (req, res) => {
  uploadStudentPhotoMiddleware(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No photo file was uploaded.' });
    }
    try {
      const today = new Date().toISOString().slice(0, 10);
      const publicUrl = `/storage/academies/${req.academy.id}/${today}/${req.file.filename}`;
      res.json({
        success: true,
        photo_url: publicUrl,
        filename: req.file.filename,
        message: 'Student photo uploaded successfully',
      });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
});

/**
 * POST /api/academy/students/:id/photo
 * Uploads and updates student profile photo for existing student
 */
academyRouter.post('/students/:id/photo', requirePermission(['manage_students', 'create_students', 'all']), (req, res) => {
  const db = req.tenantDb;
  const id = Number(req.params.id);
  const student = db.prepare('SELECT id, first_name, last_name, photo_url FROM students WHERE id = ?').get(id);
  if (!student) {
    return res.status(404).json({ success: false, error: 'Student not found in this academy' });
  }

  uploadStudentPhotoMiddleware(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No photo file was uploaded.' });
    }
    try {
      const today = new Date().toISOString().slice(0, 10);
      const publicUrl = `/storage/academies/${req.academy.id}/${today}/${req.file.filename}`;

      db.prepare('UPDATE students SET photo_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(publicUrl, id);

      // Audit log
      try {
        db.prepare(`
          INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
          VALUES (?, ?, ?, 'UPDATE_STUDENT_PHOTO', 'students', ?, ?)
        `).run(
          req.user.userId,
          req.user.name,
          req.user.role,
          `Updated photo for student ${student.first_name} ${student.last_name} (ID: ${id})`,
          req.ip
        );
      } catch (_) { }

      res.json({
        success: true,
        photo_url: publicUrl,
        message: 'Student photo updated successfully',
      });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
});

/**
 * DELETE /api/academy/students/:id/photo
 * Removes student profile photo
 */
academyRouter.delete('/students/:id/photo', requirePermission(['manage_students', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const student = db.prepare('SELECT id FROM students WHERE id = ?').get(id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in this academy' });
    }

    db.prepare('UPDATE students SET photo_url = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
    res.json({ success: true, message: 'Student photo removed successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/:id/set-password
 * Dedicated endpoint to set or reset student portal password
 */
academyRouter.post('/students/:id/set-password', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const { password } = req.body;

    if (!password || String(password).trim().length < 4) {
      return res.status(400).json({ success: false, error: 'Password must be at least 4 characters long' });
    }

    const student = db.prepare('SELECT id, student_code, first_name, last_name, email, academy_id FROM students WHERE id = ?').get(id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in this academy' });
    }

    const hash = bcrypt.hashSync(String(password).trim(), 10);
    db.prepare('UPDATE students SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(hash, id);

    // Sync student email to central lookup
    if (student.email) {
      try {
        const centralDb = getCentralDb();
        centralDb.prepare(`
          INSERT INTO academy_users_lookup (email, academy_id, role)
          VALUES (?, ?, 'student')
          ON CONFLICT(email, academy_id) DO UPDATE SET role = 'student'
        `).run(student.email.trim().toLowerCase(), req.academy.id);
      } catch (e) {
        console.warn('Central lookup sync failed:', e.message);
      }
    }

    // Audit log
    try {
      db.prepare(`
        INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
        VALUES (?, ?, ?, 'SET_PASSWORD', 'students', ?, ?)
      `).run(req.user.userId, req.user.name, req.user.role, `Set portal password for student #${id} (${student.first_name} ${student.last_name})`, req.ip);
    } catch (e) { }

    res.json({
      success: true,
      message: `Password updated successfully for student ${student.first_name} ${student.last_name}`,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/students/next-admission-number
 * Returns next sequential student admission number in <academy_id>-<0001> format
 */
academyRouter.get('/students/next-admission-number', (req, res) => {
  try {
    const db = req.tenantDb;
    const academyId = req.academy?.id || 1;
    const admissionNumber = InquiryService.generateStudentCode(db, null, academyId);
    res.json({ success: true, admissionNumber, next_admission_number: admissionNumber });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/students/:id
 * Returns complete student profile with active batch, attendance summary, and fee financials
 */
academyRouter.get('/students/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const student = db.prepare(`
      SELECT s.*, 
             b.name as branch_name,
             (SELECT bt.name FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as active_batch_name,
             (SELECT bt.id FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as active_batch_id,
             (SELECT bt.start_time FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as active_batch_start_time,
             (SELECT bt.end_time FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as active_batch_end_time,
             (SELECT bt.days_of_week FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as active_batch_days,
             (SELECT COALESCE(c.name, 'Unassigned') FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id LEFT JOIN coaches c ON c.id = bt.coach_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as active_batch_coach_name,
             (SELECT sp.name FROM student_batch_enrollments sbe JOIN batches bt ON bt.id = sbe.batch_id JOIN sports sp ON sp.id = bt.sport_id WHERE sbe.student_id = s.id AND sbe.status = 'active' LIMIT 1) as sport_name,
             (SELECT st.name FROM student_technique_assignments sta JOIN syllabus_techniques st ON st.id = sta.technique_id WHERE sta.student_id = s.id AND sta.status = 'active' LIMIT 1) as current_technique_name,
             (SELECT st.level FROM student_technique_assignments sta JOIN syllabus_techniques st ON st.id = sta.technique_id WHERE sta.student_id = s.id AND sta.status = 'active' LIMIT 1) as current_technique_level,
             (SELECT st.belt_level FROM student_technique_assignments sta JOIN syllabus_techniques st ON st.id = sta.technique_id WHERE sta.student_id = s.id AND sta.status = 'active' LIMIT 1) as current_belt_level,
             (SELECT sta.sessions_attended FROM student_technique_assignments sta WHERE sta.student_id = s.id AND sta.status = 'active' LIMIT 1) as current_technique_sessions_attended
      FROM students s
      LEFT JOIN branches b ON b.id = s.branch_id
      WHERE s.id = ?
    `).get(id);

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in this academy' });
    }

    student.has_password = Boolean(student.password_hash);
    delete student.password_hash;

    try {
      student.allowed_attendance_modes = student.allowed_attendance_modes
        ? JSON.parse(student.allowed_attendance_modes)
        : ['qr', 'face'];
    } catch (_) {
      student.allowed_attendance_modes = ['qr', 'face'];
    }
    student.face_consent_granted = FaceBiometricsService.hasActiveConsent(db, req.academy.id, id);

    // 1. Attendance Summary Stats
    const attStats = db.prepare(`
      SELECT 
        COUNT(*) as total_sessions,
        SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) as present_sessions,
        SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) as absent_sessions,
        SUM(CASE WHEN status = 'late' THEN 1 ELSE 0 END) as late_sessions
      FROM student_attendance
      WHERE student_id = ?
    `).get(id);

    // 2. Financials Summary & Invoices
    let feeStats = { total_outstanding: 0, total_paid: 0, total_billed: 0 };
    try {
      feeStats = db.prepare(`
        SELECT 
          COALESCE(SUM(balance_amount), 0) as total_outstanding,
          COALESCE(SUM(paid_amount), 0) as total_paid,
          COALESCE(SUM(COALESCE(net_amount, amount)), 0) as total_billed
        FROM student_fees
        WHERE student_id = ?
      `).get(id) || feeStats;
    } catch (e) {
      console.warn('Could not query feeStats:', e.message);
    }

    let invoices = [];
    try {
      invoices = db.prepare(`
        SELECT sf.*
        FROM student_fees sf
        WHERE sf.student_id = ?
        ORDER BY sf.id DESC LIMIT 20
      `).all(id);
    } catch (e) { }

    let payments = [];
    try {
      payments = db.prepare(`
        SELECT p.*, sf.invoice_number, sf.period_start, sf.period_end
        FROM fee_payments p
        JOIN student_fees sf ON sf.id = p.student_fee_id
        WHERE sf.student_id = ?
        ORDER BY p.id DESC LIMIT 20
      `).all(id);
    } catch (e) { }

    // 3. Learning History (Which date, what learned, who trained, batch schedule timing & remarks)
    let learningHistory = [];
    try {
      learningHistory = db.prepare(`
        SELECT 
          sa.id as student_attendance_id,
          sa.status as attendance_status,
          sa.remarks as attendance_remarks,
          sa.technique_id,
          sa.technique_level,
          sa.technique_status,
          sa.technique_remarks,
          sa.attended_sessions_snapshot,
          a.id as attendance_id,
          a.date,
          a.batch_id,
          a.taken_by_user_id,
          COALESCE(u.name, c.name, 'Academy Staff') as trainer_name,
          u.role as trainer_role,
          b.name as batch_name,
          b.start_time as batch_start_time,
          b.end_time as batch_end_time,
          b.days_of_week as batch_days,
          st.name as technique_name,
          st.belt_level as technique_belt_level,
          sc.name as category_name
        FROM student_attendance sa
        JOIN attendance a ON a.id = sa.attendance_id
        JOIN batches b ON b.id = a.batch_id
        LEFT JOIN users u ON u.id = a.taken_by_user_id
        LEFT JOIN coaches c ON c.id = b.coach_id
        LEFT JOIN syllabus_techniques st ON st.id = sa.technique_id
        LEFT JOIN syllabus_categories sc ON sc.id = st.category_id
        WHERE sa.student_id = ?
        ORDER BY a.date DESC, a.id DESC
      `).all(id);
    } catch (e) {
      console.warn('Could not query learning history:', e.message);
    }

    // 4. Notifications & Communication Log
    let notifications = [];
    try {
      notifications = db.prepare(`
        SELECT * FROM student_notifications
        WHERE student_id = ?
        ORDER BY sent_at DESC, id DESC
        LIMIT 50
      `).all(id);
    } catch (e) { }

    // 5. Batch Enrollment & Transfer History
    let enrollments = [];
    try {
      enrollments = db.prepare(`
        SELECT sbe.*, b.name as batch_name, b.start_time, b.end_time, b.days_of_week, br.name as branch_name
        FROM student_batch_enrollments sbe
        JOIN batches b ON b.id = sbe.batch_id
        LEFT JOIN branches br ON br.id = b.branch_id
        WHERE sbe.student_id = ?
        ORDER BY sbe.id DESC
      `).all(id);
    } catch (e) { }

    // 6. Events & Tournament Participation
    let events = [];
    try {
      events = db.prepare(`
        SELECT ep.*, e.title as event_title, e.event_date, e.start_time, e.end_time, e.location, e.status as event_status
        FROM event_participants ep
        JOIN events e ON e.id = ep.event_id
        WHERE ep.student_id = ?
        ORDER BY e.event_date DESC LIMIT 20
      `).all(id);
    } catch (e) { }

    res.json({
      success: true,
      student,
      attendance: attStats || { total_sessions: 0, present_sessions: 0, absent_sessions: 0, late_sessions: 0 },
      financials: {
        ...(feeStats || { total_outstanding: 0, total_paid: 0, total_billed: 0 }),
        invoices,
        payments,
      },
      learningHistory,
      notifications,
      enrollments,
      events,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/:id/notifications
 * Dispatch a manual communication/notification to a student/parent
 */
academyRouter.post('/students/:id/notifications', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.id);
    const { title, message, channel = 'whatsapp', type = 'general', recipient } = req.body;

    if (!title || !message) {
      return res.status(400).json({ success: false, error: 'Title and message are required' });
    }

    const student = db.prepare('SELECT id, phone, guardian_phone, email, guardian_email FROM students WHERE id = ?').get(studentId);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    const finalRecipient = recipient || (channel === 'email' ? (student.email || student.guardian_email) : (student.phone || student.guardian_phone));

    const ins = db.prepare(`
      INSERT INTO student_notifications (
        academy_id, student_id, type, title, message, channel, recipient, status, sent_by_user_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'delivered', ?)
    `).run(
      req.academy.id,
      studentId,
      type,
      title,
      message,
      channel,
      finalRecipient || 'Direct Message',
      req.user?.userId || null
    );

    const created = db.prepare('SELECT * FROM student_notifications WHERE id = ?').get(ins.lastInsertRowid);
    res.status(201).json({ success: true, notification: created, message: 'Notification dispatched successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/students/:id
 * Soft-deletes / archives student and terminates active batch enrollment
 */
academyRouter.delete('/students/:id', requirePermission('delete_students'), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);

    const student = db.prepare('SELECT id, first_name, last_name FROM students WHERE id = ?').get(id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    db.prepare("UPDATE students SET status = 'inactive', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
    db.prepare("UPDATE student_batch_enrollments SET status = 'completed', end_date = date('now') WHERE student_id = ? AND status = 'active'").run(id);

    res.json({ success: true, message: `Student '${student.first_name} ${student.last_name}' archived successfully` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/bulk
 * Bulk actions on students: 'deactivate', 'activate', 'delete'
 */
academyRouter.post('/students/bulk', (req, res) => {
  try {
    const db = req.tenantDb;
    const { action, ids } = req.body;

    const isAuthorized = req.user && (
      req.user.isSuperAdmin ||
      req.user.role === 'academy_admin' ||
      (req.user.permissions && req.user.permissions.includes('delete_students'))
    );

    if (!isAuthorized) {
      return res.status(403).json({ success: false, error: 'Unauthorized: Academy Admin authorization required for bulk operations' });
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Please select at least one student' });
    }

    const cleanIds = ids.map(Number).filter(Boolean);
    const placeholders = cleanIds.map(() => '?').join(',');

    if (action === 'deactivate' || action === 'delete') {
      db.prepare(`UPDATE students SET status = 'inactive', updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`).run(...cleanIds);
      db.prepare(`UPDATE student_batch_enrollments SET status = 'completed', end_date = date('now') WHERE student_id IN (${placeholders}) AND status = 'active'`).run(...cleanIds);
      return res.json({ success: true, message: `Successfully archived ${cleanIds.length} student(s)` });
    }

    if (action === 'activate') {
      db.prepare(`UPDATE students SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`).run(...cleanIds);
      return res.json({ success: true, message: `Successfully reactivated ${cleanIds.length} student(s)` });
    }

    return res.status(400).json({ success: false, error: 'Invalid bulk action' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// COACHES & STAFF
// ==========================================

/**
 * GET /api/academy/coaches
 */
academyRouter.get('/coaches', (req, res) => {
  try {
    const db = req.tenantDb;
    const { search, branch_id, sport_id, status, page, limit } = req.query;

    let baseQuery = `
      FROM coaches c
      LEFT JOIN sports s ON s.id = c.sport_id
      LEFT JOIN branches b ON b.id = c.branch_id
      WHERE 1=1
    `;
    const params = [];

    if (search) {
      baseQuery += ` AND (c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR c.specializations LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term, term);
    }
    if (branch_id) {
      baseQuery += ` AND c.branch_id = ?`;
      params.push(Number(branch_id));
    }
    if (sport_id) {
      baseQuery += ` AND c.sport_id = ?`;
      params.push(Number(sport_id));
    }
    if (status !== undefined && status !== '') {
      baseQuery += ` AND c.is_active = ?`;
      params.push(status === 'active' || status === '1' ? 1 : 0);
    }

    const countRow = db.prepare(`SELECT COUNT(*) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `
      SELECT c.*, s.name as sport_name, b.name as branch_name,
             COALESCE(c.joining_date, (SELECT er.joining_date FROM employment_records er WHERE er.user_id = c.user_id LIMIT 1), DATE(c.created_at)) as joining_date,
             (SELECT COUNT(*) FROM batches bt WHERE bt.coach_id = c.id AND bt.is_active = 1) as active_batches
      ${baseQuery}
      ORDER BY c.id DESC
    `;

    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 20);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      const coaches = db.prepare(selectQuery).all(...params, l, offset);
      return res.json({
        success: true,
        coaches,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      const coaches = db.prepare(selectQuery).all(...params);
      return res.json({ success: true, coaches, total, page: 1, limit: total, totalPages: 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/coaches
 */
academyRouter.post('/coaches', (req, res) => {
  try {
    const db = req.tenantDb;
    const centralDb = getCentralDb();
    const {
      name, email, phone, password, role, sport_id, branch_id, specializations,
      experience_years, salary_type, salary_amount, designation, employment_type, joining_date
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Coach / Staff name is required' });
    }

    // Auto-generate email if not provided for seamless onboarding
    const userEmail = email && email.trim()
      ? email.trim()
      : `${name.trim().toLowerCase().replace(/[^a-z0-9]/g, '')}_${Date.now()}@academy.internal`;

    const userRole = role || 'coach';

    const result = UserService.createStaffUser(db, centralDb, req.academy.id, {
      name,
      email: userEmail,
      phone,
      password: password || 'password123',
      role: userRole,
      branch_id: branch_id ? Number(branch_id) : null,
      designation,
      employment_type,
      joining_date,
      sport_id: sport_id ? Number(sport_id) : null,
      specializations,
      experience_years: experience_years ? Number(experience_years) : 0,
      compensation_mode: salary_type || 'monthly',
      salary_amount: Number(salary_amount) || 0,
    }, req.user?.userId || null);

    res.status(201).json({
      success: true,
      userId: result.userId,
      coachId: result.coachId,
      message: `${name} onboarded successfully with role ${result.role}`,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/users/:id/profile
 * Centralized profile for User, Role, Employment, Schedule, Compensation & History
 */
academyRouter.get('/users/:id/profile', (req, res) => {
  try {
    const db = req.tenantDb;
    const profile = UserService.getUserProfile(db, Number(req.params.id), req.academy.id);
    if (!profile) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({ success: true, ...profile });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/users/:id/role-revision
 * Promotes, transfers or updates role with effective dating & audit trail
 */
academyRouter.post('/users/:id/role-revision', requirePermission('assign_user_roles'), (req, res) => {
  try {
    const db = req.tenantDb;
    const centralDb = getCentralDb();
    const targetUserId = Number(req.params.id);
    const { new_role, effective_from, reason } = req.body;

    if (!new_role) {
      return res.status(400).json({ success: false, error: 'new_role is required' });
    }

    // Centralized Security Guard: Validate self-escalation and delegated scope
    const guard = SecurityGuardService.assertCanModifyUserRole({
      db,
      actor: req.user,
      targetUserId,
      newRole: new_role,
      reason
    });

    const previousRole = guard.targetUser.role;

    const result = UserService.updateUserRole(
      db, centralDb, req.academy.id, targetUserId, new_role, effective_from, reason, req.user?.userId
    );

    // Record immutable audit trail
    SecurityGuardService.recordAuthorizationAudit(db, {
      action: 'ROLE_REVISED',
      actor: req.user,
      target: { id: targetUserId, name: guard.targetUser.name, email: guard.targetUser.email },
      before: { role: previousRole },
      after: { role: new_role },
      reason: reason || `Role revised from ${previousRole} to ${new_role}`,
      ipAddress: req.ip || '127.0.0.1'
    });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.message.startsWith('Access denied') ? 403 : 400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/users/:id/salary-revision
 * Modifies compensation policy with effective dating & audit trail
 */
academyRouter.post('/users/:id/salary-revision', requirePermission('manage_staff_payroll'), (req, res) => {
  try {
    const db = req.tenantDb;
    const { compensation_mode, new_amount, effective_from, reason } = req.body;
    const result = UserService.createSalaryRevision(
      db, req.academy.id, Number(req.params.id), {
      compensation_mode,
      new_amount: Number(new_amount),
      effective_from,
      reason,
      created_by: req.user?.userId,
    }
    );
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/users/:id/branch-transfer
 * Reassigns employee branch with effective dating & history
 */
academyRouter.post('/users/:id/branch-transfer', requirePermission('manage_branches'), (req, res) => {
  try {
    const db = req.tenantDb;
    const { new_branch_id, effective_from, reason } = req.body;
    const result = UserService.transferBranch(
      db, req.academy.id, Number(req.params.id), Number(new_branch_id), reason, req.user?.userId, effective_from
    );
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/coaches/:id
 */
academyRouter.get('/coaches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const coachId = Number(req.params.id);
    const coach = db.prepare(`
      SELECT c.*, s.name as sport_name, b.name as branch_name,
             COALESCE(c.joining_date, (SELECT er.joining_date FROM employment_records er WHERE er.user_id = c.user_id LIMIT 1), DATE(c.created_at)) as joining_date,
             (SELECT COUNT(*) FROM batches bt WHERE bt.coach_id = c.id AND bt.is_active = 1) as active_batches
      FROM coaches c
      LEFT JOIN sports s ON s.id = c.sport_id
      LEFT JOIN branches b ON b.id = c.branch_id
      WHERE c.id = ?
    `).get(coachId);

    if (!coach) {
      return res.status(404).json({ success: false, error: 'Coach not found' });
    }

    res.json({ success: true, coach });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/coaches/:id
 */
academyRouter.put('/coaches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const coachId = Number(req.params.id);
    const {
      name,
      email,
      phone,
      sport_id,
      branch_id,
      specializations,
      experience_years,
      salary_type,
      salary_amount,
      joining_date,
      is_active,
      academy_id,
    } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy coach modification is strictly forbidden' });
    }

    const current = db.prepare('SELECT * FROM coaches WHERE id = ?').get(coachId);
    if (!current) {
      return res.status(404).json({ success: false, error: 'Coach not found in this academy' });
    }

    if (branch_id) {
      const branch = db.prepare('SELECT id FROM branches WHERE id = ?').get(Number(branch_id));
      if (!branch) {
        return res.status(400).json({ success: false, error: 'Selected branch does not exist in this academy' });
      }
    }

    if (sport_id) {
      const sport = db.prepare('SELECT id FROM sports WHERE id = ?').get(Number(sport_id));
      if (!sport) {
        return res.status(400).json({ success: false, error: 'Selected sport does not exist' });
      }
    }

    const allowedSalaryTypes = ['monthly', 'per_session', 'contract'];
    if (salary_type && !allowedSalaryTypes.includes(salary_type)) {
      return res.status(400).json({ success: false, error: `Invalid salary type. Allowed: ${allowedSalaryTypes.join(', ')}` });
    }

    const updatedName = name !== undefined ? name.trim() : current.name;
    if (!updatedName) {
      return res.status(400).json({ success: false, error: 'Coach name cannot be empty' });
    }

    const updatedEmail = email !== undefined ? (email ? email.trim() : null) : current.email;
    const updatedPhone = phone !== undefined ? (phone ? phone.trim() : null) : current.phone;
    const updatedSportId = sport_id !== undefined ? (sport_id ? Number(sport_id) : null) : current.sport_id;
    const updatedBranchId = branch_id !== undefined ? (branch_id ? Number(branch_id) : null) : current.branch_id;
    const updatedSpecializations = specializations !== undefined ? specializations : current.specializations;
    const updatedExperience = experience_years !== undefined ? Number(experience_years) : current.experience_years;
    const updatedSalaryType = salary_type !== undefined ? salary_type : current.salary_type;
    const updatedSalaryAmount = salary_amount !== undefined ? Number(salary_amount) : current.salary_amount;
    const updatedJoiningDate = joining_date !== undefined ? (joining_date ? joining_date : null) : current.joining_date;
    const updatedIsActive = is_active !== undefined ? Number(is_active) : current.is_active;

    db.prepare(`
      UPDATE coaches
      SET name = ?,
          email = ?,
          phone = ?,
          sport_id = ?,
          branch_id = ?,
          specializations = ?,
          experience_years = ?,
          salary_type = ?,
          salary_amount = ?,
          joining_date = ?,
          is_active = ?
      WHERE id = ?
    `).run(
      updatedName,
      updatedEmail,
      updatedPhone,
      updatedSportId,
      updatedBranchId,
      updatedSpecializations,
      updatedExperience,
      updatedSalaryType,
      updatedSalaryAmount,
      updatedJoiningDate,
      updatedIsActive,
      coachId
    );

    if (current.user_id && updatedJoiningDate) {
      try {
        db.prepare('UPDATE employment_records SET joining_date = ? WHERE user_id = ?').run(updatedJoiningDate, current.user_id);
      } catch (e) { }
    }

    res.json({ success: true, message: 'Coach updated successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/coaches/:id
 */
academyRouter.delete('/coaches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const coachId = Number(req.params.id);

    const coach = db.prepare('SELECT id, name FROM coaches WHERE id = ?').get(coachId);
    if (!coach) {
      return res.status(404).json({ success: false, error: 'Coach not found' });
    }

    const activeBatches = db.prepare('SELECT COUNT(*) as c FROM batches WHERE coach_id = ? AND is_active = 1').get(coachId).c;
    if (activeBatches > 0) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete coach "${coach.name}" because they are currently assigned to ${activeBatches} active batch(es). Please reassign batches or deactivate the coach instead.`,
      });
    }

    const sessionCount = db.prepare('SELECT COUNT(*) as c FROM batch_sessions WHERE coach_id = ?').get(coachId).c;
    if (sessionCount > 0) {
      db.prepare('UPDATE coaches SET is_active = 0 WHERE id = ?').run(coachId);
      return res.json({
        success: true,
        message: `Coach "${coach.name}" has historical training sessions on record and was deactivated to preserve audit and attendance history.`,
      });
    }

    db.prepare('DELETE FROM coaches WHERE id = ?').run(coachId);
    res.json({ success: true, message: `Coach "${coach.name}" removed successfully` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// BATCHES & SCHEDULES
// ==========================================

/**
 * GET /api/academy/batches
 */
academyRouter.get('/batches', (req, res) => {
  try {
    const db = req.tenantDb;
    const { search, branch_id, sport_id, day, status, page, limit } = req.query;

    let baseQuery = `
      FROM batches bt
      LEFT JOIN sports s ON s.id = bt.sport_id
      LEFT JOIN branches b ON b.id = bt.branch_id
      LEFT JOIN coaches c ON c.id = bt.coach_id
      WHERE 1=1
    `;
    const params = [];

    // Role scoping: Coach can only view batches assigned to them
    if (req.user.role === 'coach') {
      const coach = getCoachContext(db, req.user);
      if (coach) {
        baseQuery += ` AND bt.coach_id = ?`;
        params.push(coach.id);
      } else {
        baseQuery += ` AND 1=0`;
      }
    } else if (req.user.role === 'branch_admin') {
      const branches = db.prepare('SELECT branch_id FROM user_branch_assignments WHERE user_id = ?').all(req.user.userId).map(b => b.branch_id);
      if (branches.length > 0) {
        baseQuery += ` AND bt.branch_id IN (${branches.map(() => '?').join(',')})`;
        params.push(...branches);
      }
    }

    if (search) {
      baseQuery += ` AND (bt.name LIKE ? OR s.name LIKE ? OR c.name LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term);
    }
    if (branch_id) {
      baseQuery += ` AND bt.branch_id = ?`;
      params.push(Number(branch_id));
    }
    if (sport_id) {
      baseQuery += ` AND bt.sport_id = ?`;
      params.push(Number(sport_id));
    }
    if (day) {
      baseQuery += ` AND (bt.days_of_week LIKE ? OR bt.days_of_week LIKE '%Daily%' OR bt.days_of_week LIKE '%All%')`;
      params.push(`%${day}%`);
    }
    if (status !== undefined && status !== '') {
      baseQuery += ` AND bt.is_active = ?`;
      params.push(status === 'active' || status === '1' ? 1 : 0);
    }

    const countRow = db.prepare(`SELECT COUNT(*) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `
      SELECT bt.*, s.name as sport_name, b.name as branch_name, c.name as coach_name,
             (SELECT COUNT(*) FROM student_batch_enrollments sbe WHERE sbe.batch_id = bt.id AND sbe.status = 'active') as enrolled_count
      ${baseQuery}
      ORDER BY bt.id DESC
    `;

    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 20);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      const batches = db.prepare(selectQuery).all(...params, l, offset);
      return res.json({
        success: true,
        batches,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      const batches = db.prepare(selectQuery).all(...params);
      return res.json({ success: true, batches, total, page: 1, limit: total, totalPages: 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/batches
 */
academyRouter.post('/batches', (req, res) => {
  try {
    const db = req.tenantDb;
    const { name, sport_id, branch_id, coach_id, start_time, end_time, days_of_week, max_capacity, monthly_fee, academy_id } = req.body;

    // Rule C & Cross-academy check
    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy batch creation is strictly forbidden' });
    }

    if (!name || !start_time || !end_time) {
      return res.status(400).json({ success: false, error: 'Batch name, start time, and end time are required' });
    }

    // Rule C: Every batch must belong to exactly one branch
    if (!branch_id) {
      return res.status(400).json({ success: false, error: 'Every batch must belong to a branch (branch_id is required)' });
    }

    const branch = db.prepare('SELECT id FROM branches WHERE id = ?').get(Number(branch_id));
    if (!branch) {
      return res.status(400).json({ success: false, error: 'The specified branch does not exist in this academy' });
    }

    // Enforce batches quota via QuotaService
    QuotaService.assertCanCreate(req.academy.id, 'batches', 1);

    const insert = db.prepare(`
      INSERT INTO batches (
        name, sport_id, branch_id, coach_id, start_time, end_time,
        days_of_week, max_capacity, monthly_fee, academy_id, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);

    const formattedDays = Array.isArray(days_of_week)
      ? days_of_week.join(', ')
      : (typeof days_of_week === 'string' ? days_of_week.trim() : 'Mon, Wed, Fri');

    // Section B: Batch-Based Staff Scheduling & Conflict Prevention
    if (coach_id) {
      StaffAvailabilityService.validateBatchCoachAssignment(db, {
        batchId: 0,
        coachId: Number(coach_id),
        branchId: Number(branch_id),
        startTime: start_time,
        endTime: end_time,
        daysOfWeek: formattedDays
      });
    }

    const result = insert.run(
      name.trim(),
      sport_id ? Number(sport_id) : null,
      Number(branch_id),
      coach_id ? Number(coach_id) : null,
      start_time,
      end_time,
      formattedDays,
      max_capacity ? Number(max_capacity) : 30,
      monthly_fee ? Number(monthly_fee) : 0,
      req.academy.id
    );

    res.status(201).json({ success: true, batchId: result.lastInsertRowid, message: 'Batch created successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/batches/:id
 */
academyRouter.put('/batches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const batchId = Number(req.params.id);
    const { name, sport_id, branch_id, coach_id, start_time, end_time, days_of_week, max_capacity, monthly_fee, is_active, academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy batch modification is strictly forbidden' });
    }

    const batch = db.prepare('SELECT id, branch_id, coach_id, start_time, end_time, days_of_week FROM batches WHERE id = ?').get(batchId);
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Batch not found in this academy' });
    }

    if (branch_id !== undefined) {
      if (!branch_id) {
        return res.status(400).json({ success: false, error: 'Batch must belong to a branch (branch_id cannot be null)' });
      }
      const branch = db.prepare('SELECT id FROM branches WHERE id = ?').get(Number(branch_id));
      if (!branch) {
        return res.status(400).json({ success: false, error: 'The specified branch does not exist in this academy' });
      }
    }

    const targetCoachId = coach_id !== undefined ? (coach_id ? Number(coach_id) : null) : batch.coach_id;
    const targetBranchId = branch_id !== undefined ? Number(branch_id) : batch.branch_id;
    const targetStartTime = start_time || batch.start_time;
    const targetEndTime = end_time || batch.end_time;
    const targetDays = days_of_week !== undefined ? days_of_week : batch.days_of_week;

    if (targetCoachId) {
      StaffAvailabilityService.validateBatchCoachAssignment(db, {
        batchId,
        coachId: targetCoachId,
        branchId: targetBranchId,
        startTime: targetStartTime,
        endTime: targetEndTime,
        daysOfWeek: targetDays
      });
    }

    db.prepare(`
      UPDATE batches
      SET name = COALESCE(?, name),
          sport_id = COALESCE(?, sport_id),
          branch_id = COALESCE(?, branch_id),
          coach_id = COALESCE(?, coach_id),
          start_time = COALESCE(?, start_time),
          end_time = COALESCE(?, end_time),
          days_of_week = COALESCE(?, days_of_week),
          max_capacity = COALESCE(?, max_capacity),
          monthly_fee = COALESCE(?, monthly_fee),
          is_active = COALESCE(?, is_active)
      WHERE id = ?
    `).run(
      name ? name.trim() : null,
      sport_id ? Number(sport_id) : null,
      branch_id ? Number(branch_id) : null,
      coach_id ? Number(coach_id) : null,
      start_time || null,
      end_time || null,
      days_of_week !== undefined
        ? (Array.isArray(days_of_week) ? days_of_week.join(', ') : (typeof days_of_week === 'string' ? days_of_week.trim() : null))
        : null,
      max_capacity ? Number(max_capacity) : null,
      monthly_fee !== undefined ? Number(monthly_fee) : null,
      is_active !== undefined ? Number(is_active) : null,
      batchId
    );

    res.json({ success: true, message: 'Batch updated successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/batches/:id/students
 */
academyRouter.get('/batches/:id/students', (req, res) => {
  try {
    const db = req.tenantDb;
    const batchId = Number(req.params.id);

    const students = db.prepare(`
      SELECT s.id, s.student_code, s.first_name, s.last_name, s.phone, s.guardian_phone, sbe.start_date as joined_at
      FROM students s
      JOIN student_batch_enrollments sbe ON sbe.student_id = s.id
      WHERE sbe.batch_id = ? AND sbe.status = 'active'
      ORDER BY s.first_name ASC
    `).all(batchId);

    res.json({ success: true, students });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/batches/:id
 */
academyRouter.delete('/batches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const batchId = Number(req.params.id);

    const batch = db.prepare('SELECT id, name FROM batches WHERE id = ?').get(batchId);
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Batch not found' });
    }

    const activeEnrollments = db.prepare("SELECT COUNT(*) as c FROM student_batch_enrollments WHERE batch_id = ? AND status = 'active'").get(batchId).c;
    if (activeEnrollments > 0) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete batch "${batch.name}" because it currently has ${activeEnrollments} actively enrolled student(s). Please transfer them first.`,
      });
    }

    db.prepare('DELETE FROM batches WHERE id = ?').run(batchId);

    res.json({ success: true, message: `Batch "${batch.name}" deleted successfully` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/batches/bulk
 * Bulk actions on batches: 'deactivate', 'activate', 'delete'
 */
academyRouter.post('/batches/bulk', (req, res) => {
  try {
    const db = req.tenantDb;
    const { action, ids } = req.body;

    const isAuthorized = req.user && (
      req.user.isSuperAdmin ||
      req.user.role === 'academy_admin' ||
      (req.user.permissions && req.user.permissions.includes('manage_batches'))
    );

    if (!isAuthorized) {
      return res.status(403).json({ success: false, error: 'Unauthorized: Academy Admin authorization required for bulk operations' });
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Please select at least one batch' });
    }

    const cleanIds = ids.map(Number).filter(Boolean);
    if (action === 'deactivate') {
      const placeholders = cleanIds.map(() => '?').join(',');
      const info = db.prepare(`UPDATE batches SET is_active = 0 WHERE id IN (${placeholders})`).run(...cleanIds);
      return res.json({ success: true, message: `Successfully deactivated ${info.changes} batches` });
    }

    if (action === 'activate') {
      const placeholders = cleanIds.map(() => '?').join(',');
      const info = db.prepare(`UPDATE batches SET is_active = 1 WHERE id IN (${placeholders})`).run(...cleanIds);
      return res.json({ success: true, message: `Successfully activated ${info.changes} batches` });
    }

    if (action === 'delete') {
      let deleted = 0;
      let blocked = 0;
      for (const id of cleanIds) {
        const activeEnrollments = db.prepare("SELECT COUNT(*) as c FROM student_batch_enrollments WHERE batch_id = ? AND status = 'active'").get(id)?.c || 0;
        if (activeEnrollments > 0) {
          db.prepare('UPDATE batches SET is_active = 0 WHERE id = ?').run(id);
          blocked++;
        } else {
          db.prepare('DELETE FROM batches WHERE id = ?').run(id);
          deleted++;
        }
      }
      let msg = `Deleted ${deleted} batches.`;
      if (blocked > 0) {
        msg += ` (${blocked} batches had active students and were safely marked inactive instead).`;
      }
      return res.json({ success: true, message: msg, deleted, blocked });
    }

    return res.status(400).json({ success: false, error: 'Invalid action' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// ATTENDANCE
// ==========================================

// ==========================================
// ATTENDANCE & SESSION SCHEDULING
// ==========================================

/**
 * GET /api/academy/attendance/eligible-session
 * Returns the automatically selected next eligible session for a coach or batch
 */
academyRouter.get('/attendance/eligible-session', (req, res) => {
  try {
    const db = req.tenantDb;
    const { batch_id, coach_id } = req.query;

    let targetCoachId = coach_id ? Number(coach_id) : null;
    if (!targetCoachId && req.user.role === 'coach') {
      const coach = db.prepare('SELECT id FROM coaches WHERE user_id = ?').get(req.user.userId);
      if (coach) targetCoachId = coach.id;
    }

    const result = AttendanceScheduleService.getNextEligibleSession(db, {
      batchId: batch_id ? Number(batch_id) : null,
      coachId: targetCoachId,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/attendance/sessions
 * Lists scheduled and completed training sessions
 */
academyRouter.get('/attendance/sessions', (req, res) => {
  try {
    const db = req.tenantDb;
    const { batch_id, start_date, end_date } = req.query;

    let query = `
      SELECT bs.*, b.name as batch_name, br.name as branch_name, c.name as coach_name
      FROM batch_sessions bs
      JOIN batches b ON bs.batch_id = b.id
      JOIN branches br ON bs.branch_id = br.id
      LEFT JOIN coaches c ON bs.coach_id = c.id
      WHERE 1=1
    `;
    const params = [];

    if (batch_id) {
      query += ' AND bs.batch_id = ?';
      params.push(Number(batch_id));
    }
    if (start_date) {
      query += ' AND bs.scheduled_date >= ?';
      params.push(start_date);
    }
    if (end_date) {
      query += ' AND bs.scheduled_date <= ?';
      params.push(end_date);
    }

    query += ' ORDER BY bs.scheduled_date DESC, bs.start_time ASC LIMIT 100';
    const sessions = db.prepare(query).all(...params);

    res.json({ success: true, sessions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/attendance/switch-session
 * Controlled temporary session switch for a student
 */
academyRouter.post('/attendance/switch-session', (req, res) => {
  try {
    const db = req.tenantDb;
    const { student_id, original_session_id, replacement_session_id, reason } = req.body;

    const result = AttendanceScheduleService.switchSessionForStudent(db, {
      academyId: req.academy.id,
      studentId: Number(student_id),
      originalSessionId: Number(original_session_id),
      replacementSessionId: Number(replacement_session_id),
      reason,
      userId: req.user.userId,
    });

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details)
      VALUES (?, ?, ?, 'SWITCH_SESSION', 'session_swaps', ?, ?)
    `).run(req.user.userId, req.user.name || 'User', req.user.role, String(result.swapId), `Switched session for student ${student_id}: ${reason}`);

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/attendance/corrections
 * Request attendance correction for older dates or amendments
 */
academyRouter.post('/attendance/corrections', (req, res) => {
  try {
    const db = req.tenantDb;
    const correction = AttendanceAdjustmentService.createAdjustment(
      db,
      req.academy.id,
      req.body,
      req.user ? req.user.userId : 1
    );

    res.status(201).json({
      success: true,
      message: 'Attendance correction request submitted for administrative review',
      correctionId: correction.id,
      correction,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/attendance/corrections
 */
academyRouter.get('/attendance/corrections', (req, res) => {
  try {
    const db = req.tenantDb;
    const corrections = AttendanceAdjustmentService.listAdjustments(db, req.academy.id, req.query);
    res.json({ success: true, corrections });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/attendance/corrections/:id
 */
academyRouter.put('/attendance/corrections/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const { status, reviewer_notes } = req.body;

    const result = AttendanceAdjustmentService.reviewAdjustment(
      db,
      req.academy.id,
      id,
      { status, reviewerNotes: reviewer_notes },
      req.user ? req.user.userId : 1
    );

    res.json({
      success: true,
      message: `Correction request marked as ${status}`,
      correction: result,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/attendance
 */
academyRouter.get('/attendance', (req, res) => {
  try {
    const db = req.tenantDb;
    const { batch_id, date } = req.query;

    if (!batch_id || !date) {
      return res.status(400).json({ success: false, error: 'batch_id and date query parameters are required' });
    }

    const normalizedDate = normalizeDate(date) || date;

    // Role Security: Coach can only view attendance for their assigned batch
    if (req.user.role === 'coach') {
      const coach = getCoachContext(db, req.user);
      if (!coach) {
        return res.status(403).json({ success: false, error: 'Access denied: Coach profile not found' });
      }
      const targetBatch = db.prepare('SELECT coach_id FROM batches WHERE id = ?').get(Number(batch_id));
      if (!targetBatch || targetBatch.coach_id !== coach.id) {
        return res.status(403).json({ success: false, error: 'Access denied: You are only authorized to view attendance for your assigned batches' });
      }
    }

    const attendanceRecord = db.prepare('SELECT * FROM attendance WHERE batch_id = ? AND date = ?').get(Number(batch_id), normalizedDate);

    // List all actively enrolled students in this batch, along with marked attendance & active technique
    const roster = db.prepare(`
      SELECT 
        s.id as student_id,
        s.student_code,
        s.first_name,
        s.last_name,
        sa.status,
        sa.remarks,
        sa.technique_id as marked_technique_id,
        sa.technique_level as marked_technique_level,
        sa.technique_status as marked_technique_status,
        sa.technique_remarks as marked_technique_remarks,
        sa.attended_sessions_snapshot,
        st.id as active_technique_id,
        st.name as active_technique_name,
        st.level as active_technique_level,
        st.belt_level as active_technique_belt_level,
        sc.name as active_category_name,
        sta.sessions_attended as active_sessions_attended,
        (
          SELECT COUNT(DISTINCT a_tot.id)
          FROM student_attendance sa_tot
          JOIN attendance a_tot ON a_tot.id = sa_tot.attendance_id
          WHERE sa_tot.student_id = s.id AND sa_tot.status IN ('present', 'late')
        ) as total_attended_sessions,
        (
          SELECT COUNT(DISTINCT a_tot.id)
          FROM student_attendance sa_tot
          JOIN attendance a_tot ON a_tot.id = sa_tot.attendance_id
          WHERE sa_tot.student_id = s.id AND a_tot.batch_id = ? AND sa_tot.status IN ('present', 'late')
        ) as batch_attended_sessions
      FROM students s
      JOIN student_batch_enrollments sbe ON sbe.student_id = s.id AND sbe.batch_id = ? AND sbe.status = 'active'
      LEFT JOIN student_attendance sa ON sa.student_id = s.id AND sa.attendance_id = ?
      LEFT JOIN student_technique_assignments sta ON sta.student_id = s.id AND sta.status = 'active'
      LEFT JOIN syllabus_techniques st ON st.id = sta.technique_id
      LEFT JOIN syllabus_categories sc ON sc.id = st.category_id
      ORDER BY s.first_name ASC
    `).all(Number(batch_id), Number(batch_id), attendanceRecord ? attendanceRecord.id : -1);

    const availableTechniques = SyllabusService.listTechniques(db, req.academy.id);
    const dateValidation = AttendanceScheduleService.validateAttendanceDate(db, normalizedDate);

    res.json({
      success: true,
      attendanceRecord: attendanceRecord || null,
      roster,
      availableTechniques,
      dateValidation,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/attendance
 * Marks or updates attendance with strict date cutoff rules, session sync, and technique progression
 */
academyRouter.post('/attendance', (req, res) => {
  try {
    const db = req.tenantDb;

    // Permission check: Must have mark_attendance or manage_attendance permission
    if (req.user.role !== 'coach' && !hasPermission(req, ['mark_attendance', 'manage_attendance'])) {
      return res.status(403).json({ success: false, error: 'Access denied: Permission to mark attendance required' });
    }

    const { batch_id, date, entries, notes, override_token } = req.body;

    if (!batch_id || !date || !Array.isArray(entries)) {
      return res.status(400).json({ success: false, error: 'batch_id, date, and entries array are required' });
    }

    const normalizedDate = normalizeDate(date) || date;

    // Role Security: Coach can only submit attendance for their assigned batch
    if (req.user.role === 'coach') {
      const coach = getCoachContext(db, req.user);
      if (!coach) {
        return res.status(403).json({ success: false, error: 'Access denied: Coach profile not found' });
      }
      const targetBatch = db.prepare('SELECT coach_id FROM batches WHERE id = ?').get(Number(batch_id));
      if (!targetBatch || targetBatch.coach_id !== coach.id) {
        return res.status(403).json({ success: false, error: 'Access denied: You are only authorized to mark attendance for your assigned batches' });
      }
    }

    // 1. Backend-Enforced Date Validation
    const dateCheck = AttendanceScheduleService.validateAttendanceDate(db, normalizedDate);
    if (!dateCheck.allowed) {
      if (dateCheck.code === 'FUTURE_DATE_REJECTED') {
        const policy = OvertimeService.getAcademyPolicy(db, req.academy.id);
        if (!policy.allow_future_attendance) {
          return res.status(400).json({
            success: false,
            error: 'Future attendance is prohibited by academy policy. Attendance cannot be recorded before a session takes place.',
            code: 'FUTURE_DATE_REJECTED',
          });
        }
      }

      if (dateCheck.code === 'PAST_CUTOFF_EXCEEDED') {
        // Check if an approved correction exists for this batch and date
        const approvedCorrection = db.prepare(`
          SELECT id FROM attendance_corrections
          WHERE batch_id = ? AND date = ? AND status = 'approved'
        `).get(Number(batch_id), normalizedDate);

        const isAdmin = req.user.isSuperAdmin || req.user.role === 'academy_admin';
        if (!approvedCorrection && !isAdmin) {
          return res.status(403).json({
            success: false,
            error: dateCheck.reason,
            code: dateCheck.code,
            allowedPastDays: dateCheck.allowedPastDays,
            requiresCorrection: true,
          });
        }
      }
    }

    let isUpdate = false;
    const tx = db.transaction(() => {
      // Find or create attendance header
      let att = db.prepare('SELECT id FROM attendance WHERE batch_id = ? AND date = ?').get(Number(batch_id), normalizedDate);
      isUpdate = !!att;
      let attId;

      if (att) {
        attId = att.id;
        db.prepare('UPDATE attendance SET notes = COALESCE(?, notes) WHERE id = ?').run(notes || null, attId);
      } else {
        const ins = db.prepare('INSERT INTO attendance (batch_id, date, taken_by_user_id, notes) VALUES (?, ?, ?, ?)');
        const r = ins.run(Number(batch_id), normalizedDate, req.user.userId, notes || null);
        attId = r.lastInsertRowid;
      }

      // Process technique progression with idempotency check
      SyllabusService.processAttendanceProgression(db, req.academy.id, attId, entries, req.user.userId);

      // (Student attendance records, technique progression, session counts, and snapshots are atomically upserted above)

      // Sync batch session status
      const batch = db.prepare('SELECT branch_id, coach_id, start_time, end_time FROM batches WHERE id = ?').get(Number(batch_id));
      let session = db.prepare('SELECT id FROM batch_sessions WHERE batch_id = ? AND scheduled_date = ?').get(Number(batch_id), normalizedDate);

      if (!session && batch) {
        let validCoachId = null;
        if (batch.coach_id) {
          const coachExists = db.prepare('SELECT id FROM coaches WHERE id = ?').get(batch.coach_id);
          if (coachExists) validCoachId = coachExists.id;
        }
        if (!validCoachId) {
          const firstCoach = db.prepare('SELECT id FROM coaches LIMIT 1').get();
          if (firstCoach) validCoachId = firstCoach.id;
        }

        const insSession = db.prepare(`
          INSERT INTO batch_sessions (
            academy_id, branch_id, batch_id, scheduled_date, start_time, end_time, coach_id, status, attendance_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', 'pending')
        `).run(req.academy.id, batch.branch_id, Number(batch_id), normalizedDate, batch.start_time || '07:00', batch.end_time || '08:30', validCoachId);
        session = { id: insSession.lastInsertRowid };
      }

      if (session) {
        db.prepare(`
          UPDATE batch_sessions
          SET status = 'completed',
              attendance_status = 'completed',
              attendance_taken_at = CURRENT_TIMESTAMP,
              attendance_taken_by = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(req.user.userId, session.id);
      }

      // Audit log
      db.prepare(`
        INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details)
        VALUES (?, ?, ?, 'SUBMIT_ATTENDANCE', 'attendance', ?, ?)
      `).run(req.user.userId, req.user.name || 'User', req.user.role, String(attId), `${isUpdate ? 'Updated' : 'Submitted'} attendance for batch ${batch_id} on ${normalizedDate} (${entries.length} students)`);
    });

    tx();

    res.json({
      success: true,
      isUpdate,
      message: isUpdate
        ? `Attendance updated successfully for ${entries.length} students on ${normalizedDate}`
        : `Attendance marked successfully for ${entries.length} students on ${normalizedDate}`,
      date: normalizedDate,
      batchId: Number(batch_id),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// FEES & PAYMENTS
// ==========================================

/**
 * GET /api/academy/fees/dashboard
 * Summary financial analytics, collection metrics, and ageing buckets
 */
academyRouter.get('/fees/dashboard', requirePermission('view_fees'), (req, res) => {
  try {
    const db = req.tenantDb;
    const analytics = FeeService.getFeeDashboardAnalytics(db);
    res.json({ success: true, analytics });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees/timeline/:studentId
 * Resolves current paid-through date, next installment start date, and applicable rate
 */
academyRouter.get('/fees/timeline/:studentId', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.studentId);
    if (!studentId) {
      return res.status(400).json({ success: false, error: 'Valid student ID is required' });
    }

    const timeline = FeeService.getStudentFeeTimeline(db, studentId);
    res.json({ success: true, timeline });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees/calculate
 * Independent server-side preview calculation for dates, base fees, discounts, and payable amounts
 */
academyRouter.get('/fees/calculate', (req, res) => {
  try {
    const db = req.tenantDb;
    const { student_id, months_count = 1, start_date, end_date, discount_type = 'none', discount_value = 0, override_ceiling } = req.query;

    if (!student_id) {
      return res.status(400).json({ success: false, error: 'student_id is required' });
    }

    const months = Number(months_count);
    const timeline = FeeService.getStudentFeeTimeline(db, Number(student_id));
    const effectiveStart = start_date || timeline.nextStartDate;

    const dateCalc = FeeService.addCalendarMonths(effectiveStart, months);
    const periodEnd = end_date || dateCalc.periodEnd;
    const nextInstallmentDate = end_date ? FeeService.addDays(end_date, 1) : dateCalc.nextInstallmentDate;

    const feeInfo = FeeService.getStudentMonthlyFee(db, Number(student_id), effectiveStart);
    const baseFee = FeeService.round2(feeInfo.monthlyFee * months);

    const allowAdminOverride = override_ceiling === 'true' || override_ceiling === '1';

    const discount = FeeService.calculateDiscount({
      baseFee,
      monthsCount: months,
      discountType: discount_type,
      discountValue: Number(discount_value) || 0,
      db,
      allowAdminOverride,
    });

    res.json({
      success: true,
      calculation: {
        studentId: Number(student_id),
        monthsCount: months,
        periodStart: effectiveStart,
        periodEnd,
        nextInstallmentDate,
        monthlyRate: feeInfo.monthlyFee,
        rateSource: feeInfo.source,
        batchName: feeInfo.batchName || null,
        baseFee,
        presetPercentage: discount.presetPercentage,
        manualPercentage: discount.manualPercentage,
        manualFixedAmount: discount.manualFixedAmount,
        totalDiscountAmount: discount.totalDiscountAmount,
        maxAllowedDiscount: discount.maxAllowedDiscount,
        payableAmount: discount.payableAmount,
      },
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees/collect
 * Collects student fees, generates invoice & receipt, and writes to student fee ledger
 */
academyRouter.post('/fees/collect', (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      student_id,
      invoice_id,
      months_count = 1,
      start_date,
      end_date,
      payment_amount,
      payment_mode = 'cash',
      transaction_reference,
      notes,
      discount_type = 'none',
      discount_value = 0,
      discount_reason,
      title,
      override_ceiling = false,
    } = req.body;

    if (!student_id) {
      return res.status(400).json({ success: false, error: 'student_id is required' });
    }

    const isAdmin = req.user && (req.user.isSuperAdmin || req.user.role === 'academy_admin');
    const allowAdminOverride = Boolean(override_ceiling || isAdmin);

    const result = FeeService.collectFee(db, {
      student_id: Number(student_id),
      invoice_id: invoice_id ? Number(invoice_id) : null,
      months_count: Number(months_count) || 1,
      start_date,
      end_date: end_date || null,
      payment_amount,
      payment_mode,
      transaction_reference,
      notes,
      discount_type,
      discount_value,
      discount_reason,
      collected_by: req.user.userId,
      title,
      allowAdminOverride,
    });

    result.academy = {
      id: req.academy.id,
      name: req.academy.name,
      slug: req.academy.slug,
      logo_url: req.academy.logo_url,
      city: req.academy.city,
      address: req.academy.address,
      contact_phone: req.academy.contact_phone,
      contact_email: req.academy.contact_email,
      gst_number: req.academy.gst_number,
    };

    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees/ledger/:studentId
 * Returns chronological ledger history for a student
 */
academyRouter.get('/fees/ledger/:studentId', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.studentId);
    if (!studentId) {
      return res.status(400).json({ success: false, error: 'Valid student ID is required' });
    }

    const student = db.prepare(`
      SELECT s.*, b.name as branch_name
      FROM students s
      LEFT JOIN branches b ON b.id = s.branch_id
      WHERE s.id = ?
    `).get(studentId);

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    const ledger = db.prepare(`
      SELECT sfl.*,
             COALESCE(DATE(sfl.created_at), sfl.created_at) as entry_date,
             sfl.debit as debit_amount,
             sfl.credit as credit_amount,
             sfl.running_balance as balance,
             sf.invoice_number,
             sf.status as invoice_status,
             fp.receipt_number,
             fp.status as payment_status,
             u.name as created_by_name
      FROM student_fee_ledger sfl
      LEFT JOIN student_fees sf ON sf.id = sfl.student_fee_id
      LEFT JOIN fee_payments fp ON fp.id = sfl.fee_payment_id
      LEFT JOIN users u ON u.id = sfl.created_by
      WHERE sfl.student_id = ?
      ORDER BY sfl.id ASC
    `).all(studentId);

    const timeline = FeeService.getStudentFeeTimeline(db, studentId);
    if (!timeline.student) {
      timeline.student = {
        id: student.id,
        first_name: student.first_name,
        last_name: student.last_name,
        student_code: student.student_code,
        admission_number: student.admission_number,
        phone: student.phone,
        email: student.email,
        branch_id: student.branch_id,
        branch_name: student.branch_name,
      };
    }
    if (timeline.monthlyFee === undefined) {
      timeline.monthlyFee = timeline.applicableMonthlyFee;
    }
    if (timeline.rateSource === undefined) {
      timeline.rateSource = timeline.feeRateSource;
    }

    res.json({ success: true, ledger, timeline, student });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees/receipt/:receiptNumber
 * Retrieves receipt details for printable format or verification
 */
academyRouter.get('/fees/receipt/:receiptNumber', (req, res) => {
  try {
    const db = req.tenantDb;
    const { receiptNumber } = req.params;

    const payment = db.prepare(`
      SELECT fp.*, sf.invoice_number, sf.title as fee_title, sf.period_start, sf.period_end,
             sf.months_count, sf.base_fee, sf.discount_percentage, sf.discount_type, sf.discount_reason,
             sf.discount_amount, sf.tax_amount, sf.net_amount, sf.balance_amount, sf.status as invoice_status,
             sf.next_installment_date,
             s.id as student_id, s.student_code, s.admission_number, s.first_name, s.last_name,
             TRIM(s.first_name || ' ' || COALESCE(s.last_name, '')) AS student_name,
             s.phone as student_phone, s.email as student_email, s.address as student_address,
             s.guardian_name, s.guardian_phone,
             b.name as branch_name, b.address as branch_address, b.phone as branch_phone,
             u.name as collector_name
      FROM fee_payments fp
      JOIN student_fees sf ON sf.id = fp.student_fee_id
      JOIN students s ON s.id = sf.student_id
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN users u ON u.id = fp.collected_by
      WHERE fp.receipt_number = ?
    `).get(receiptNumber);

    if (!payment) {
      return res.status(404).json({ success: false, error: 'Receipt not found' });
    }

    const academyData = {
      id: req.academy.id,
      name: req.academy.name,
      slug: req.academy.slug,
      logo_url: req.academy.logo_url,
      contact_email: req.academy.contact_email,
      contact_phone: req.academy.contact_phone,
      address: req.academy.address,
      city: req.academy.city,
      country: req.academy.country || 'India',
      is_gst_registered: req.academy.is_gst_registered || 0,
      gst_number: req.academy.gst_number || null,
      legal_business_name: req.academy.legal_business_name || req.academy.name,
      hsn_sac_code: req.academy.hsn_sac_code || '999293',
    };

    payment.academy = academyData;

    res.json({
      success: true,
      receipt: payment,
      academy: academyData
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees/override
 * Sets a student-specific monthly fee override
 */
academyRouter.post('/fees/override', (req, res) => {
  try {
    const db = req.tenantDb;
    const { student_id, custom_monthly_fee, reason, effective_from, effective_until } = req.body;

    if (!student_id || custom_monthly_fee === undefined || !reason) {
      return res.status(400).json({ success: false, error: 'student_id, custom_monthly_fee, and reason are required' });
    }

    const result = FeeService.setStudentOverride(db, {
      student_id: Number(student_id),
      custom_monthly_fee: Number(custom_monthly_fee),
      reason,
      effective_from,
      effective_until,
      created_by: req.user.userId,
    });

    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees/pauses
 * Lists fee pause & membership hold requests
 */
academyRouter.get('/fees/pauses', (req, res) => {
  try {
    const db = req.tenantDb;
    const { status, student_id } = req.query;

    let query = `
      SELECT fpr.*, s.student_code, s.first_name, s.last_name, s.phone,
             b.name as branch_name, bt.name as batch_name,
             u1.name as requester_name, u2.name as approver_name
      FROM fee_pause_requests fpr
      JOIN students s ON s.id = fpr.student_id
      LEFT JOIN branches b ON b.id = fpr.branch_id
      LEFT JOIN batches bt ON bt.id = fpr.batch_id
      LEFT JOIN users u1 ON u1.id = fpr.requested_by
      LEFT JOIN users u2 ON u2.id = fpr.approved_by
      WHERE 1=1
    `;
    const params = [];

    if (status && status !== 'all') {
      query += ` AND fpr.status = ?`;
      params.push(status);
    }
    if (student_id) {
      query += ` AND fpr.student_id = ?`;
      params.push(Number(student_id));
    }

    query += ` ORDER BY fpr.id DESC`;

    const pauses = db.prepare(query).all(...params);
    res.json({ success: true, pauses });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees/pauses
 * Submits a new fee pause request
 */
academyRouter.post('/fees/pauses', (req, res) => {
  try {
    const db = req.tenantDb;
    const { student_id, branch_id, batch_id, pause_type, requested_start_date, requested_end_date, reason } = req.body;

    const result = FeeService.requestPause(db, {
      student_id: Number(student_id),
      branch_id: branch_id ? Number(branch_id) : undefined,
      batch_id: batch_id ? Number(batch_id) : null,
      pause_type: pause_type || 'fee_pause',
      requested_start_date,
      requested_end_date,
      reason,
      requested_by: req.user.userId,
    });

    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/fees/pauses/:id/review
 * Approves or rejects a pause request with role and branch authorization checks
 */
academyRouter.put('/fees/pauses/:id/review', (req, res) => {
  try {
    const db = req.tenantDb;
    const pauseId = Number(req.params.id);
    const { decision, approval_notes, approved_start_date, approved_end_date } = req.body;

    if (!decision || !['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ success: false, error: "Decision must be 'approved' or 'rejected'" });
    }

    const result = FeeService.reviewPause(db, {
      pause_id: pauseId,
      decision,
      approved_by: req.user.userId,
      approval_notes,
      approved_start_date,
      approved_end_date,
      userRole: req.user.role,
      userBranchId: req.user.branchId || null,
    });

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees/discount-presets
 */
academyRouter.get('/fees/discount-presets', (req, res) => {
  try {
    const db = req.tenantDb;
    try {
      const cols = db.prepare("PRAGMA table_info(fee_discount_presets)").all();
      if (!cols.some(c => c.name === 'plan_label')) {
        db.prepare("ALTER TABLE fee_discount_presets ADD COLUMN plan_label TEXT").run();
      }
    } catch (e) { }
    const presets = db.prepare('SELECT * FROM fee_discount_presets ORDER BY months ASC').all();
    res.json({ success: true, presets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/fees/discount-presets
 * Updates multi-month discount presets (custom months, plan_label, percentage, active status)
 * Supports full sync / deletion when sync: true is provided.
 */
academyRouter.put('/fees/discount-presets', (req, res) => {
  try {
    const db = req.tenantDb;
    const { presets, sync } = req.body;

    if (!Array.isArray(presets)) {
      return res.status(400).json({ success: false, error: 'presets array required' });
    }

    try {
      const cols = db.prepare("PRAGMA table_info(fee_discount_presets)").all();
      if (!cols.some(c => c.name === 'plan_label')) {
        db.prepare("ALTER TABLE fee_discount_presets ADD COLUMN plan_label TEXT").run();
      }
    } catch (e) { }

    const submittedMonths = [];

    const tx = db.transaction(() => {
      for (const p of presets) {
        const months = Number(p.months);
        const discount_percentage = Number(p.discount_percentage);
        const is_active = p.is_active !== undefined ? (p.is_active ? 1 : 0) : 1;
        const plan_label = p.plan_label ? String(p.plan_label).trim() : null;

        if (isNaN(months) || months < 1 || isNaN(discount_percentage) || discount_percentage < 0) {
          continue;
        }

        submittedMonths.push(months);

        const existing = db.prepare('SELECT id FROM fee_discount_presets WHERE months = ?').get(months);
        if (existing) {
          db.prepare('UPDATE fee_discount_presets SET discount_percentage = ?, is_active = ?, plan_label = ? WHERE id = ?')
            .run(discount_percentage, is_active, plan_label, existing.id);
        } else {
          db.prepare('INSERT INTO fee_discount_presets (months, discount_percentage, is_active, plan_label) VALUES (?, ?, ?, ?)')
            .run(months, discount_percentage, is_active, plan_label);
        }
      }

      // If sync requested, clean up any tiers that were deleted in the UI (except preserve base 1 mo if not submitted)
      if (sync && submittedMonths.length > 0) {
        const placeholders = submittedMonths.map(() => '?').join(',');
        db.prepare(`DELETE FROM fee_discount_presets WHERE months NOT IN (${placeholders})`).run(...submittedMonths);
      }
    });

    tx();

    const updated = db.prepare('SELECT * FROM fee_discount_presets ORDER BY months ASC').all();
    res.json({ success: true, message: 'Multi-month discount presets updated successfully', presets: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/fees/discount-presets/:months
 */
academyRouter.delete('/fees/discount-presets/:months', (req, res) => {
  try {
    const db = req.tenantDb;
    const months = Number(req.params.months);
    if (!months || months < 1) {
      return res.status(400).json({ success: false, error: 'Valid months count required' });
    }
    db.prepare('DELETE FROM fee_discount_presets WHERE months = ?').run(months);
    const updated = db.prepare('SELECT * FROM fee_discount_presets ORDER BY months ASC').all();
    res.json({ success: true, message: `Discount tier for ${months} months deleted successfully`, presets: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/fees
 */
academyRouter.get('/fees', (req, res) => {
  try {
    const db = req.tenantDb;

    // Strict Role Scoping: Coaches have zero access to financial ledgers or fees
    if (req.user.role === 'coach' || !hasPermission(req, 'view_fees')) {
      return res.status(403).json({ success: false, error: 'Access denied: Permission to view fee records required' });
    }

    const { status, student_id, branch_id, batch_id, search, overdue_only, page, limit } = req.query;

    let baseQuery = `
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN student_batch_enrollments sbe ON sbe.student_id = s.id AND sbe.status = 'active'
      LEFT JOIN batches bt ON bt.id = sbe.batch_id
      LEFT JOIN fee_structures fs ON fs.id = sf.fee_structure_id
      WHERE 1=1
    `;
    const params = [];

    if (req.user.role === 'branch_admin') {
      const branches = db.prepare('SELECT branch_id FROM user_branch_assignments WHERE user_id = ?').all(req.user.userId).map(b => b.branch_id);
      if (branches.length > 0) {
        baseQuery += ` AND s.branch_id IN (${branches.map(() => '?').join(',')})`;
        params.push(...branches);
      }
    }

    if (search) {
      baseQuery += ` AND (s.first_name LIKE ? OR s.last_name LIKE ? OR s.student_code LIKE ? OR sf.invoice_number LIKE ? OR sf.title LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term, term, term);
    }
    if (status) {
      baseQuery += ` AND sf.status = ?`;
      params.push(status);
    }
    if (student_id) {
      baseQuery += ` AND sf.student_id = ?`;
      params.push(Number(student_id));
    }
    if (branch_id) {
      baseQuery += ` AND s.branch_id = ?`;
      params.push(Number(branch_id));
    }
    if (batch_id) {
      baseQuery += ` AND bt.id = ?`;
      params.push(Number(batch_id));
    }
    if (overdue_only === '1' || overdue_only === 'true') {
      const today = new Date().toISOString().split('T')[0];
      baseQuery += ` AND (sf.status = 'overdue' OR (sf.balance_amount > 0 AND sf.due_date < ?))`;
      params.push(today);
    }

    const countRow = db.prepare(`SELECT COUNT(*) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `
      SELECT sf.*, s.student_code, s.first_name, s.last_name, s.phone,
             b.name as branch_name, bt.name as batch_name,
             fs.name as fee_structure_name
      ${baseQuery}
      ORDER BY sf.due_date ASC, sf.id DESC
    `;

    const academyData = {
      id: req.academy.id,
      name: req.academy.name,
      slug: req.academy.slug,
      logo_url: req.academy.logo_url,
      city: req.academy.city,
      address: req.academy.address,
      contact_phone: req.academy.contact_phone,
      contact_email: req.academy.contact_email,
      gst_number: req.academy.gst_number,
    };

    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 20);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      const fees = db.prepare(selectQuery).all(...params, l, offset);
      fees.forEach(f => {
        f.academy = academyData;
      });
      return res.json({
        success: true,
        fees,
        academy: academyData,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      const fees = db.prepare(selectQuery).all(...params);
      fees.forEach(f => {
        f.academy = academyData;
      });
      return res.json({ success: true, fees, academy: academyData, total, page: 1, limit: total, totalPages: 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees
 * Legacy / custom invoice generation
 */
academyRouter.post('/fees', (req, res) => {
  try {
    const db = req.tenantDb;
    const { student_id, fee_structure_id, title, due_date, amount, discount_amount = 0, tax_amount = 0, notes } = req.body;

    if (!student_id || !title || !due_date || amount === undefined) {
      return res.status(400).json({ success: false, error: 'student_id, title, due_date, and amount are required' });
    }

    const netAmount = Number(amount) - Number(discount_amount) + Number(tax_amount);
    const invoiceNumber = `INV-${Date.now().toString().slice(-6)}`;

    const insert = db.prepare(`
      INSERT INTO student_fees (
        student_id, fee_structure_id, invoice_number, title, due_date,
        amount, discount_amount, tax_amount, net_amount, paid_amount, balance_amount,
        status, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?)
    `);

    const result = insert.run(
      Number(student_id),
      fee_structure_id ? Number(fee_structure_id) : null,
      invoiceNumber,
      title.trim(),
      due_date,
      Number(amount),
      Number(discount_amount),
      Number(tax_amount),
      netAmount,
      netAmount,
      notes || null
    );

    // Record in ledger
    db.prepare(`
      INSERT INTO student_fee_ledger (
        student_id, student_fee_id, entry_type, charge_type, debit, credit, running_balance, notes, created_by
      ) VALUES (?, ?, 'charge', 'tuition', ?, 0, ?, ?, ?)
    `).run(
      Number(student_id),
      result.lastInsertRowid,
      netAmount,
      netAmount,
      title.trim(),
      req.user.userId
    );

    res.status(201).json({
      success: true,
      message: 'Invoice created successfully',
      invoiceId: result.lastInsertRowid,
      invoiceNumber,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees/pay
 * Records a payment against an invoice and updates balance/status and ledger
 */
academyRouter.post('/fees/pay', (req, res) => {
  try {
    const db = req.tenantDb;
    const { student_fee_id, amount, payment_mode = 'cash', transaction_reference, notes } = req.body;

    if (!student_fee_id || !amount || Number(amount) <= 0) {
      return res.status(400).json({ success: false, error: 'Valid student_fee_id and payment amount required' });
    }

    const invoice = db.prepare('SELECT * FROM student_fees WHERE id = ?').get(Number(student_fee_id));
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    const paymentAmount = Number(amount);
    const receiptNumber = `REC-${Date.now().toString().slice(-6)}`;

    let paymentId;
    let newPaid = 0;
    let newBalance = 0;
    let newStatus = 'partial';

    const tx = db.transaction(() => {
      // 1. Insert payment record
      const insertPay = db.prepare(`
        INSERT INTO fee_payments (
          student_fee_id, student_id, receipt_number, payment_date, amount,
          payment_mode, transaction_reference, notes, collected_by, status
        ) VALUES (?, ?, ?, DATE('now'), ?, ?, ?, ?, ?, 'completed')
      `).run(
        invoice.id,
        invoice.student_id,
        receiptNumber,
        paymentAmount,
        payment_mode,
        transaction_reference || null,
        notes || null,
        req.user.userId
      );
      paymentId = insertPay.lastInsertRowid;

      // 2. Update invoice balances
      newPaid = invoice.paid_amount + paymentAmount;
      newBalance = Math.max(0, invoice.net_amount - newPaid);
      newStatus = 'partial';
      if (newBalance <= 0) {
        newStatus = 'paid';
      }

      db.prepare(`
        UPDATE student_fees
        SET paid_amount = ?,
            balance_amount = ?,
            status = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(newPaid, newBalance, newStatus, invoice.id);

      // 3. Record in ledger
      db.prepare(`
        INSERT INTO student_fee_ledger (
          student_id, student_fee_id, fee_payment_id, entry_type, charge_type,
          debit, credit, running_balance, paid_through_date, notes, created_by
        ) VALUES (?, ?, ?, 'payment', 'tuition', 0, ?, ?, ?, ?, ?)
      `).run(
        invoice.student_id,
        invoice.id,
        paymentId,
        paymentAmount,
        newBalance,
        newStatus === 'paid' ? invoice.period_end : null,
        `Payment ${receiptNumber} (${payment_mode})`,
        req.user.userId
      );
    });

    tx();

    res.json({
      success: true,
      message: 'Payment recorded successfully',
      receiptNumber,
      amount: paymentAmount,
      remainingBalance: newBalance,
      balanceAmount: newBalance,
      status: newStatus,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/fees/:id
 * Edit existing fee invoice (dates, title, notes, or amounts if unpaid)
 */
academyRouter.put('/fees/:id', (req, res) => {
  try {
    if (req.user.role === 'coach') {
      return res.status(403).json({ success: false, error: 'Access denied: Coaches cannot modify fee records' });
    }

    const db = req.tenantDb;
    const feeId = Number(req.params.id);
    const updated = FeeService.updateFee(db, feeId, req.body, req.user);

    res.json({
      success: true,
      message: 'Fee invoice updated successfully',
      fee: updated
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees/:id/void
 * Void / Cancel an incorrectly created fee invoice and reverse associated payments
 */
academyRouter.post('/fees/:id/void', (req, res) => {
  try {
    if (req.user.role === 'coach') {
      return res.status(403).json({ success: false, error: 'Access denied: Coaches cannot void fee records' });
    }

    const db = req.tenantDb;
    const feeId = Number(req.params.id);
    const { reason = 'Voided by Administrator' } = req.body;
    const result = FeeService.voidFee(db, feeId, reason, req.user);

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/fees/:id
 * REST alias for voiding / removing a mistaken invoice
 */
academyRouter.delete('/fees/:id', (req, res) => {
  try {
    if (req.user.role === 'coach') {
      return res.status(403).json({ success: false, error: 'Access denied: Coaches cannot void fee records' });
    }

    const db = req.tenantDb;
    const feeId = Number(req.params.id);
    const reason = req.body && req.body.reason ? req.body.reason : 'Cancelled by Administrator';
    const result = FeeService.voidFee(db, feeId, reason, req.user);

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/fees/payments/:id/reverse
 * Reverses a wrongly recorded payment receipt and reopens the balance
 */
academyRouter.post('/fees/payments/:id/reverse', (req, res) => {
  try {
    if (req.user.role === 'coach') {
      return res.status(403).json({ success: false, error: 'Access denied: Coaches cannot reverse payments' });
    }

    const db = req.tenantDb;
    const paymentId = Number(req.params.id);
    const { reason = 'Reversed by Administrator' } = req.body;
    const result = FeeService.reversePayment(db, paymentId, reason, req.user);

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// LEAVES, BRANCHES, SPORTS, AUDIT, BACKUP
// ==========================================

// ==========================================
// LEAVE POLICIES, BALANCES & REQUESTS
// ==========================================

/**
 * GET /api/academy/leaves/policies
 */
academyRouter.get('/leaves/policies', (req, res) => {
  try {
    const db = req.tenantDb;
    const policies = LeaveService.getPolicies(db, req.academy.id, req.query.branch_id || null);
    res.json({ success: true, policies });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/leaves/policies
 */
academyRouter.post('/leaves/policies', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }
    if (Array.isArray(req.body.policies)) {
      const results = [];
      for (const p of req.body.policies) {
        results.push(LeaveService.savePolicy(db, req.academy.id, p, req.user.userId));
      }
      const updatedPolicies = LeaveService.getPolicies(db, req.academy.id);
      return res.json({ success: true, message: 'All leave policies saved successfully', count: results.length, policies: updatedPolicies });
    }
    const result = LeaveService.savePolicy(db, req.academy.id, req.body, req.user.userId);
    res.json({ success: true, message: 'Leave policy saved successfully', ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/leaves/policies/:id
 */
academyRouter.delete('/leaves/policies/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }
    const id = Number(req.params.id);
    LeaveService.deletePolicy(db, req.academy.id, id);
    res.json({ success: true, message: 'Leave policy removed successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/leaves/my-balances
 */
academyRouter.get('/leaves/my-balances', (req, res) => {
  try {
    const db = req.tenantDb;
    const year = req.query.year ? Number(req.query.year) : new Date().getFullYear();
    const balances = LeaveService.getBalances(db, req.academy.id, req.user.userId, year);
    res.json({ success: true, balances });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/leaves/balances
 */
academyRouter.get('/leaves/balances', (req, res) => {
  try {
    const db = req.tenantDb;
    const year = req.query.year ? Number(req.query.year) : new Date().getFullYear();
    const userId = req.query.user_id ? Number(req.query.user_id) : req.user.userId;
    const balances = LeaveService.getBalances(db, req.academy.id, userId, year);
    res.json({ success: true, balances });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/leaves
 */
academyRouter.get('/leaves', (req, res) => {
  try {
    const db = req.tenantDb;
    const { status, applicant_type, leave_type, user_id, search, page, limit } = req.query;

    let baseQuery = `FROM leave_requests WHERE 1=1`;
    const params = [];

    if (status) {
      baseQuery += ` AND status = ?`;
      params.push(status);
    }
    if (applicant_type) {
      baseQuery += ` AND applicant_type = ?`;
      params.push(applicant_type);
    }
    if (leave_type) {
      baseQuery += ` AND leave_type = ?`;
      params.push(leave_type);
    }
    if (user_id) {
      baseQuery += ` AND (user_id = ? OR applicant_id = ?)`;
      params.push(Number(user_id), Number(user_id));
    }
    if (search) {
      baseQuery += ` AND (applicant_name LIKE ? OR reason LIKE ? OR reviewer_comments LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term);
    }

    const countRow = db.prepare(`SELECT COUNT(*) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `SELECT * ${baseQuery} ORDER BY id DESC`;

    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 20);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      const leaves = db.prepare(selectQuery).all(...params, l, offset);
      return res.json({
        success: true,
        leaves,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      const leaves = db.prepare(selectQuery).all(...params);
      return res.json({ success: true, leaves, total, page: 1, limit: total, totalPages: 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/leaves
 * Apply or record a leave request with balance verification and overlapping check
 */
academyRouter.post('/leaves', (req, res) => {
  try {
    const db = req.tenantDb;
    const result = LeaveService.applyLeave(db, req.academy.id, req.body, req.user.userId);
    res.status(201).json({
      success: true,
      message: result.status === 'approved' ? 'Leave request created and approved successfully' : 'Leave request submitted successfully',
      ...result,
      leaveId: result.leaveId
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/leaves/:id
 * Review leave (approve/reject)
 */
academyRouter.put('/leaves/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const { status, reviewer_comments } = req.body;

    if (status === 'approved' || status === 'rejected') {
      const result = LeaveService.reviewLeave(db, req.academy.id, id, status, reviewer_comments, req.user.userId);
      return res.json({ success: true, message: `Leave request ${status}`, ...result });
    }

    db.prepare(`
      UPDATE leave_requests
      SET reviewer_comments = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(reviewer_comments || null, req.user.userId, id);

    res.json({ success: true, message: 'Leave request updated' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/leaves/:id/cancel
 * Cancel a leave request and restore balance if approved
 */
academyRouter.post('/leaves/:id/cancel', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const { reason } = req.body;
    const result = LeaveService.cancelLeave(db, req.academy.id, id, reason || 'Cancelled by applicant', req.user.userId);
    res.json({ success: true, message: 'Leave request cancelled successfully', ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/leaves/:id
 */
academyRouter.delete('/leaves/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    db.prepare('DELETE FROM leave_requests WHERE id = ?').run(id);
    res.json({ success: true, message: 'Leave request deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/branches
 */
academyRouter.get('/branches', (req, res) => {
  try {
    const db = req.tenantDb;
    const branches = db.prepare(`
      SELECT b.*,
        (SELECT COUNT(*) FROM batches WHERE branch_id = b.id) AS batch_count,
        (SELECT COUNT(*) FROM students WHERE branch_id = b.id) AS student_count,
        (SELECT COUNT(*) FROM coaches WHERE branch_id = b.id) AS coach_count
      FROM branches b
      ORDER BY b.name ASC
    `).all();
    res.json({ success: true, branches });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/branches
 */
academyRouter.post('/branches', (req, res) => {
  try {
    const db = req.tenantDb;
    const { name, address, city, phone, email, academy_id, latitude, longitude, geofence_radius_meters, is_geofence_enforced } = req.body;

    // Rule B & Cross-academy check
    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy branch creation is strictly forbidden' });
    }

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Branch name is required' });
    }

    // Enforce branch quota via QuotaService
    QuotaService.assertCanCreate(req.academy.id, 'branches', 1);

    const insert = db.prepare(`
      INSERT INTO branches (name, address, city, phone, email, academy_id, is_active, latitude, longitude, geofence_radius_meters, is_geofence_enforced)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `);

    const result = insert.run(
      name.trim(),
      address || null,
      city || null,
      phone || null,
      email || null,
      req.academy.id,
      latitude !== undefined && latitude !== null && latitude !== '' ? Number(latitude) : null,
      longitude !== undefined && longitude !== null && longitude !== '' ? Number(longitude) : null,
      geofence_radius_meters !== undefined && geofence_radius_meters !== null && geofence_radius_meters !== '' ? Number(geofence_radius_meters) : 100,
      is_geofence_enforced !== undefined ? (is_geofence_enforced ? 1 : 0) : 1
    );

    const newBranch = db.prepare('SELECT * FROM branches WHERE id = ?').get(result.lastInsertRowid);

    res.status(201).json({
      success: true,
      branchId: result.lastInsertRowid,
      branch: newBranch,
      message: 'Branch created successfully',
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/branches/:id
 */
academyRouter.put('/branches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const branchId = Number(req.params.id);
    const { name, address, city, phone, email, is_active, academy_id, latitude, longitude, geofence_radius_meters, is_geofence_enforced } = req.body;

    // Rule B: A branch's academy ownership cannot change
    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy branch modification or ownership change is strictly forbidden' });
    }

    const branch = db.prepare('SELECT id FROM branches WHERE id = ?').get(branchId);
    if (!branch) {
      return res.status(404).json({ success: false, error: 'Branch not found in this academy' });
    }

    db.prepare(`
      UPDATE branches
      SET name = COALESCE(?, name),
          address = COALESCE(?, address),
          city = COALESCE(?, city),
          phone = COALESCE(?, phone),
          email = COALESCE(?, email),
          is_active = COALESCE(?, is_active),
          latitude = COALESCE(?, latitude),
          longitude = COALESCE(?, longitude),
          geofence_radius_meters = COALESCE(?, geofence_radius_meters),
          is_geofence_enforced = COALESCE(?, is_geofence_enforced)
      WHERE id = ?
    `).run(
      name ? name.trim() : null,
      address || null,
      city || null,
      phone || null,
      email || null,
      is_active !== undefined ? Number(is_active) : null,
      latitude !== undefined && latitude !== null && latitude !== '' ? Number(latitude) : null,
      longitude !== undefined && longitude !== null && longitude !== '' ? Number(longitude) : null,
      geofence_radius_meters !== undefined && geofence_radius_meters !== null && geofence_radius_meters !== '' ? Number(geofence_radius_meters) : null,
      is_geofence_enforced !== undefined ? (is_geofence_enforced ? 1 : 0) : null,
      branchId
    );

    res.json({ success: true, message: 'Branch updated successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/branches/:id
 */
academyRouter.delete('/branches/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const branchId = Number(req.params.id);

    const branch = db.prepare('SELECT id, name FROM branches WHERE id = ?').get(branchId);
    if (!branch) {
      return res.status(404).json({ success: false, error: 'Branch not found in this academy' });
    }

    const batchCount = db.prepare('SELECT COUNT(*) AS count FROM batches WHERE branch_id = ?').get(branchId).count;
    const studentCount = db.prepare('SELECT COUNT(*) AS count FROM students WHERE branch_id = ?').get(branchId).count;
    const coachCount = db.prepare('SELECT COUNT(*) AS count FROM coaches WHERE branch_id = ?').get(branchId).count;

    if (batchCount > 0 || studentCount > 0 || coachCount > 0) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete branch "${branch.name}" because it has active associations (${batchCount} batches, ${studentCount} students, ${coachCount} coaches). Reassign or deactivate it instead.`,
      });
    }

    db.prepare('DELETE FROM branches WHERE id = ?').run(branchId);

    res.json({
      success: true,
      message: `Branch "${branch.name}" deleted successfully`,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/sports
 */
academyRouter.get('/sports', (req, res) => {
  try {
    const db = req.tenantDb;
    const activeOnly = req.query.active_only === '1' || req.query.active_only === 'true';

    let query = `
      SELECT s.*,
        (SELECT COUNT(*) FROM coaches WHERE sport_id = s.id) AS coach_count,
        (SELECT COUNT(*) FROM batches WHERE sport_id = s.id) AS batch_count
      FROM sports s
    `;

    if (activeOnly) {
      query += ` WHERE s.is_active = 1 `;
    }

    query += ` ORDER BY CASE WHEN LOWER(s.name) = 'karate' THEN 0 ELSE 1 END, s.name ASC `;

    const sports = db.prepare(query).all();
    res.json({ success: true, sports });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/sports
 * Dynamically adds a new sport/discipline
 */
academyRouter.post('/sports', (req, res) => {
  try {
    const db = req.tenantDb;
    const { name, description = '', is_active = 1 } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Sport name is required' });
    }

    const trimmedName = name.trim();

    // Check case-insensitive uniqueness
    const existing = db.prepare('SELECT id, name FROM sports WHERE LOWER(name) = LOWER(?)').get(trimmedName);
    if (existing) {
      return res.status(400).json({ success: false, error: `Sport '${existing.name}' already exists` });
    }

    const stmt = db.prepare(`
      INSERT INTO sports (name, description, is_active)
      VALUES (?, ?, ?)
    `);
    const result = stmt.run(trimmedName, description ? description.trim() : null, is_active ? 1 : 0);

    const newSport = db.prepare(`
      SELECT s.*, 0 AS coach_count, 0 AS batch_count
      FROM sports s
      WHERE s.id = ?
    `).get(result.lastInsertRowid);

    res.status(201).json({ success: true, sport: newSport, message: `Sport '${trimmedName}' added successfully` });
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ success: false, error: 'A sport with this name already exists' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/sports/:id
 * Updates an existing sport
 */
academyRouter.put('/sports/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const sportId = Number(req.params.id);
    if (!sportId) {
      return res.status(400).json({ success: false, error: 'Invalid sport ID' });
    }

    const existing = db.prepare('SELECT * FROM sports WHERE id = ?').get(sportId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sport not found' });
    }

    const { name, description, is_active } = req.body;
    const updatedName = name !== undefined ? name.trim() : existing.name;

    if (!updatedName) {
      return res.status(400).json({ success: false, error: 'Sport name cannot be empty' });
    }

    // Check duplicate name on another ID
    const duplicate = db.prepare('SELECT id FROM sports WHERE LOWER(name) = LOWER(?) AND id != ?').get(updatedName, sportId);
    if (duplicate) {
      return res.status(400).json({ success: false, error: `Another sport with the name '${updatedName}' already exists` });
    }

    const updatedDesc = description !== undefined ? (description ? description.trim() : null) : existing.description;
    const updatedActive = is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active;

    db.prepare(`
      UPDATE sports
      SET name = ?, description = ?, is_active = ?
      WHERE id = ?
    `).run(updatedName, updatedDesc, updatedActive, sportId);

    const updated = db.prepare(`
      SELECT s.*,
        (SELECT COUNT(*) FROM coaches WHERE sport_id = s.id) AS coach_count,
        (SELECT COUNT(*) FROM batches WHERE sport_id = s.id) AS batch_count
      FROM sports s
      WHERE s.id = ?
    `).get(sportId);

    res.json({ success: true, sport: updated, message: `Sport '${updatedName}' updated successfully` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/sports/:id
 * Safely deactivates or removes a sport
 */
academyRouter.delete('/sports/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const sportId = Number(req.params.id);
    if (!sportId) {
      return res.status(400).json({ success: false, error: 'Invalid sport ID' });
    }

    const existing = db.prepare('SELECT * FROM sports WHERE id = ?').get(sportId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sport not found' });
    }

    // Check references in related tables (coaches, batches, syllabus categories, techniques, inventory, fees)
    const coachCount = db.prepare('SELECT COUNT(*) as c FROM coaches WHERE sport_id = ?').get(sportId).c;
    const batchCount = db.prepare('SELECT COUNT(*) as c FROM batches WHERE sport_id = ?').get(sportId).c;
    const catCount = db.prepare('SELECT COUNT(*) as c FROM syllabus_categories WHERE sport_id = ? AND deleted_at IS NULL').get(sportId).c;
    const techCount = db.prepare('SELECT COUNT(*) as c FROM syllabus_techniques WHERE sport_id = ? AND deleted_at IS NULL').get(sportId).c;
    const equipCount = db.prepare('SELECT COUNT(*) as c FROM equipment_inventory WHERE sport_id = ?').get(sportId).c;
    const feeCount = db.prepare('SELECT COUNT(*) as c FROM fee_structures WHERE sport_id = ?').get(sportId).c;

    const totalRefs = coachCount + batchCount + catCount + techCount + equipCount + feeCount;

    if (totalRefs > 0) {
      // Safely deactivate instead of hard delete to preserve referential integrity
      db.prepare('UPDATE sports SET is_active = 0 WHERE id = ?').run(sportId);
      return res.json({
        success: true,
        deactivated: true,
        message: `Sport '${existing.name}' is referenced by ${batchCount} batches, ${coachCount} coaches, ${catCount} syllabus categories, and ${techCount} techniques. It has been safely deactivated instead of deleted.`
      });
    }

    db.prepare('DELETE FROM sports WHERE id = ?').run(sportId);
    res.json({ success: true, message: `Sport '${existing.name}' deleted successfully` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/sports/bulk
 * Bulk actions on sports: 'deactivate', 'activate', 'delete'
 */
academyRouter.post('/sports/bulk', (req, res) => {
  try {
    const db = req.tenantDb;
    const { action, ids } = req.body;

    const isAuthorized = req.user && (
      req.user.isSuperAdmin ||
      req.user.role === 'academy_admin' ||
      (req.user.permissions && (req.user.permissions.includes('manage_sports') || req.user.permissions.includes('delete_sports')))
    );

    if (!isAuthorized) {
      return res.status(403).json({ success: false, error: 'Unauthorized: Academy Admin authorization required for bulk operations' });
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Please select at least one sport to perform bulk action' });
    }

    const cleanIds = ids.map(Number).filter(Boolean);
    let affectedCount = 0;
    let safeDeactivatedCount = 0;

    if (action === 'deactivate') {
      const placeholders = cleanIds.map(() => '?').join(',');
      const info = db.prepare(`UPDATE sports SET is_active = 0 WHERE id IN (${placeholders})`).run(...cleanIds);
      affectedCount = info.changes;
      return res.json({ success: true, message: `Successfully deactivated ${affectedCount} sports` });
    }

    if (action === 'activate') {
      const placeholders = cleanIds.map(() => '?').join(',');
      const info = db.prepare(`UPDATE sports SET is_active = 1 WHERE id IN (${placeholders})`).run(...cleanIds);
      affectedCount = info.changes;
      return res.json({ success: true, message: `Successfully activated ${affectedCount} sports` });
    }

    if (action === 'delete') {
      for (const id of cleanIds) {
        const coachCount = db.prepare('SELECT COUNT(*) as c FROM coaches WHERE sport_id = ?').get(id)?.c || 0;
        const batchCount = db.prepare('SELECT COUNT(*) as c FROM batches WHERE sport_id = ?').get(id)?.c || 0;
        const equipCount = db.prepare('SELECT COUNT(*) as c FROM equipment_inventory WHERE sport_id = ?').get(id)?.c || 0;
        const feeCount = db.prepare('SELECT COUNT(*) as c FROM fee_structures WHERE sport_id = ?').get(id)?.c || 0;

        if ((coachCount + batchCount + equipCount + feeCount) > 0) {
          db.prepare('UPDATE sports SET is_active = 0 WHERE id = ?').run(id);
          safeDeactivatedCount++;
        } else {
          db.prepare('DELETE FROM sports WHERE id = ?').run(id);
          affectedCount++;
        }
      }

      let msg = `Deleted ${affectedCount} sports.`;
      if (safeDeactivatedCount > 0) {
        msg += ` (${safeDeactivatedCount} sports had existing batches/coaches and were safely marked inactive instead of deleted).`;
      }
      return res.json({ success: true, message: msg, deleted: affectedCount, deactivated: safeDeactivatedCount });
    }

    return res.status(400).json({ success: false, error: `Invalid bulk action: '${action}'. Allowed: 'deactivate', 'activate', 'delete'` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/facilities
 */
academyRouter.get('/facilities', (req, res) => {
  try {
    const db = req.tenantDb;
    const facilities = db.prepare(`
      SELECT f.*, b.name as branch_name 
      FROM facilities f 
      LEFT JOIN branches b ON b.id = f.branch_id 
      ORDER BY f.name ASC
    `).all();
    res.json({ success: true, facilities });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/inventory & /api/academy/equipment
 * List facility equipment with category, branch, stock, and staff tracking
 */
academyRouter.get(['/inventory', '/equipment'], requirePermission(['view_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { branch_id, category, condition, status, search } = req.query;

    let sql = `
      SELECT eq.*, s.name as sport_name, b.name as branch_name, u.name as responsible_staff_name
      FROM equipment_inventory eq
      LEFT JOIN sports s ON s.id = eq.sport_id
      LEFT JOIN branches b ON b.id = eq.branch_id
      LEFT JOIN users u ON u.id = eq.responsible_staff_id
      WHERE 1=1
    `;
    const params = [];

    if (branch_id) {
      sql += ` AND eq.branch_id = ?`;
      params.push(Number(branch_id));
    }
    if (category) {
      sql += ` AND eq.category = ?`;
      params.push(category);
    }
    if (condition) {
      sql += ` AND eq.condition = ?`;
      params.push(condition);
    }
    if (status) {
      sql += ` AND eq.status = ?`;
      params.push(status);
    }
    if (search) {
      sql += ` AND (eq.name LIKE ? OR eq.description LIKE ? OR eq.supplier LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    sql += ` ORDER BY eq.name ASC`;
    const items = db.prepare(sql).all(...params);
    res.json({ success: true, items });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/equipment
 * Registers new equipment or facility asset
 */
academyRouter.post('/equipment', requirePermission(['create_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      name,
      category = 'General Equipment',
      description,
      quantity = 1,
      branch_id,
      sport_id,
      condition = 'good',
      location,
      purchase_date,
      purchase_cost = 0,
      supplier,
      responsible_staff_id,
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Equipment name is required' });
    }

    const qty = Math.max(0, parseInt(quantity) || 1);
    const parsedPurchaseDate = purchase_date ? normalizeDate(purchase_date, 'purchase_date') : DateUtils.getTodayDate('Asia/Kolkata');

    const ins = db.prepare(`
      INSERT INTO equipment_inventory (
        name, category, description, quantity, available_quantity,
        branch_id, sport_id, condition, location, purchase_date,
        purchase_cost, supplier, responsible_staff_id, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `).run(
      name.trim(),
      category,
      description || null,
      qty,
      qty, // available_quantity initialized to quantity
      branch_id ? Number(branch_id) : null,
      sport_id ? Number(sport_id) : null,
      condition,
      location || null,
      parsedPurchaseDate,
      Number(purchase_cost) || 0,
      supplier || null,
      responsible_staff_id ? Number(responsible_staff_id) : null
    );

    const newItem = db.prepare('SELECT * FROM equipment_inventory WHERE id = ?').get(ins.lastInsertRowid);
    res.status(201).json({ success: true, item: newItem, message: 'Equipment registered successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/equipment/:id
 * Updates equipment or facility asset details
 */
academyRouter.put('/equipment/:id', requirePermission(['edit_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const item = db.prepare('SELECT * FROM equipment_inventory WHERE id = ?').get(id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Equipment item not found' });
    }

    const {
      name,
      category,
      description,
      quantity,
      branch_id,
      sport_id,
      condition,
      location,
      purchase_date,
      purchase_cost,
      supplier,
      responsible_staff_id,
      status
    } = req.body;

    let availableQty = item.available_quantity;
    if (quantity !== undefined) {
      const newQty = Math.max(0, parseInt(quantity) || 0);
      const diff = newQty - item.quantity;
      availableQty = Math.max(0, item.available_quantity + diff);
    }

    db.prepare(`
      UPDATE equipment_inventory SET
        name = COALESCE(?, name),
        category = COALESCE(?, category),
        description = COALESCE(?, description),
        quantity = COALESCE(?, quantity),
        available_quantity = ?,
        branch_id = ?,
        sport_id = ?,
        condition = COALESCE(?, condition),
        location = COALESCE(?, location),
        purchase_date = COALESCE(?, purchase_date),
        purchase_cost = COALESCE(?, purchase_cost),
        supplier = COALESCE(?, supplier),
        responsible_staff_id = ?,
        status = COALESCE(?, status),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      name ? name.trim() : null,
      category || null,
      description !== undefined ? description : null,
      quantity !== undefined ? parseInt(quantity) : null,
      availableQty,
      branch_id !== undefined ? (branch_id ? Number(branch_id) : null) : item.branch_id,
      sport_id !== undefined ? (sport_id ? Number(sport_id) : null) : item.sport_id,
      condition || null,
      location || null,
      purchase_date ? normalizeDate(purchase_date, 'purchase_date') : null,
      purchase_cost !== undefined ? Number(purchase_cost) : null,
      supplier || null,
      responsible_staff_id !== undefined ? (responsible_staff_id ? Number(responsible_staff_id) : null) : item.responsible_staff_id,
      status || null,
      id
    );

    const updated = db.prepare('SELECT * FROM equipment_inventory WHERE id = ?').get(id);
    res.json({ success: true, item: updated, message: 'Equipment updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/equipment/:id
 * Decommissions or deletes equipment
 */
academyRouter.delete('/equipment/:id', requirePermission(['delete_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const item = db.prepare('SELECT * FROM equipment_inventory WHERE id = ?').get(id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Equipment item not found' });
    }

    // Check if there are active loans/logs
    const activeLoans = db.prepare(`
      SELECT COUNT(*) as count FROM equipment_assignment_logs
      WHERE equipment_id = ? AND action = 'issue' AND actual_return_date IS NULL
    `).get(id)?.count || 0;

    if (activeLoans > 0) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete: ${activeLoans} active item(s) are currently checked out. Return all units first.`
      });
    }

    db.prepare('DELETE FROM equipment_inventory WHERE id = ?').run(id);
    res.json({ success: true, message: 'Equipment deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/equipment/:id/issue
 * Issues equipment to student or staff member
 */
academyRouter.post('/equipment/:id/issue', requirePermission(['edit_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const item = db.prepare('SELECT * FROM equipment_inventory WHERE id = ?').get(id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Equipment item not found' });
    }

    const { student_id, staff_id, quantity = 1, return_due_date, notes } = req.body;
    const qtyToIssue = Math.max(1, parseInt(quantity) || 1);

    if (item.available_quantity < qtyToIssue) {
      return res.status(400).json({
        success: false,
        error: `Insufficient stock: only ${item.available_quantity} available (requested: ${qtyToIssue})`
      });
    }

    if (!student_id && !staff_id) {
      return res.status(400).json({ success: false, error: 'Either student_id or staff_id is required' });
    }

    const today = DateUtils.getTodayDate('Asia/Kolkata');
    const dueDate = return_due_date ? normalizeDate(return_due_date, 'return_due_date') : null;

    db.transaction(() => {
      // Decrement available stock
      db.prepare(`
        UPDATE equipment_inventory
        SET available_quantity = available_quantity - ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(qtyToIssue, id);

      // Create log
      db.prepare(`
        INSERT INTO equipment_assignment_logs (
          academy_id, equipment_id, student_id, staff_id, action,
          quantity, condition_on_action, action_date, return_due_date,
          notes, issued_by
        ) VALUES (?, ?, ?, ?, 'issue', ?, ?, ?, ?, ?, ?)
      `).run(
        req.academy.id,
        id,
        student_id ? Number(student_id) : null,
        staff_id ? Number(staff_id) : null,
        qtyToIssue,
        item.condition,
        today,
        dueDate,
        notes || null,
        req.user?.userId || req.user?.id || 1
      );
    })();

    res.json({
      success: true,
      message: `Issued ${qtyToIssue} unit(s) of ${item.name} successfully`,
      available_quantity: item.available_quantity - qtyToIssue
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/equipment/:id/return
 * Records equipment return and updates stock & condition
 */
academyRouter.post('/equipment/:id/return', requirePermission(['edit_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const item = db.prepare('SELECT * FROM equipment_inventory WHERE id = ?').get(id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Equipment item not found' });
    }

    const { log_id, condition_on_return, notes } = req.body;
    if (!log_id) {
      return res.status(400).json({ success: false, error: 'log_id of the checkout assignment is required' });
    }

    const log = db.prepare('SELECT * FROM equipment_assignment_logs WHERE id = ? AND equipment_id = ?').get(log_id, id);
    if (!log) {
      return res.status(404).json({ success: false, error: 'Assignment log record not found' });
    }
    if (log.actual_return_date) {
      return res.status(400).json({ success: false, error: 'This equipment assignment has already been returned' });
    }

    const today = DateUtils.getTodayDate('Asia/Kolkata');
    const returnedCondition = condition_on_return || item.condition;

    db.transaction(() => {
      // Mark log returned
      db.prepare(`
        UPDATE equipment_assignment_logs
        SET actual_return_date = ?, condition_on_action = COALESCE(?, condition_on_action),
            notes = COALESCE(?, notes)
        WHERE id = ?
      `).run(today, returnedCondition, notes ? `${log.notes || ''} [Return: ${notes}]` : log.notes, log_id);

      // Increment available stock and update condition
      db.prepare(`
        UPDATE equipment_inventory
        SET available_quantity = MIN(quantity, available_quantity + ?),
            condition = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(log.quantity, returnedCondition, id);
    })();

    res.json({
      success: true,
      message: `Returned ${log.quantity} unit(s) of ${item.name} successfully`,
      available_quantity: Math.min(item.quantity, item.available_quantity + log.quantity)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/equipment/:id/logs
 * Retrieves full equipment audit & checkout history
 */
academyRouter.get('/equipment/:id/logs', requirePermission(['view_facilities', 'manage_facilities']), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const logs = db.prepare(`
      SELECT l.*, s.first_name || ' ' || COALESCE(s.last_name, '') as student_name,
             u.name as staff_name, issuer.name as issued_by_name
      FROM equipment_assignment_logs l
      LEFT JOIN students s ON s.id = l.student_id
      LEFT JOIN users u ON u.id = l.staff_id
      LEFT JOIN users issuer ON issuer.id = l.issued_by
      WHERE l.equipment_id = ?
      ORDER BY l.action_date DESC, l.id DESC
    `).all(id);

    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// ACADEMY DOCUMENTS & COMPLIANCE MANAGEMENT
// ==========================================

/**
 * GET /api/academy/compliance/documents
 * Lists organizational agreements, certificates, insurance policies, and AMC contracts
 */
academyRouter.get('/compliance/documents', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const { branch_id, category, status, search } = req.query;

    let sql = `
      SELECT doc.*, b.name as branch_name, u.name as uploaded_by_name
      FROM academy_compliance_documents doc
      LEFT JOIN branches b ON b.id = doc.branch_id
      LEFT JOIN users u ON u.id = doc.uploaded_by
      WHERE doc.academy_id = ?
    `;
    const params = [req.academy.id];

    if (branch_id) {
      sql += ` AND (doc.branch_id IS NULL OR doc.branch_id = ?)`;
      params.push(Number(branch_id));
    }
    if (category) {
      sql += ` AND doc.category = ?`;
      params.push(category);
    }
    if (status) {
      sql += ` AND doc.status = ?`;
      params.push(status);
    }
    if (search) {
      sql += ` AND (doc.title LIKE ? OR doc.document_number LIKE ? OR doc.issuing_authority LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    sql += ` ORDER BY doc.expiry_date ASC, doc.id DESC`;
    const documents = db.prepare(sql).all(...params);

    res.json({ success: true, documents });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/compliance/expiring-alerts
 * Returns compliance documents that are expiring within their reminder window
 */
academyRouter.get('/compliance/expiring-alerts', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const today = DateUtils.getTodayDate('Asia/Kolkata');

    const expiring = db.prepare(`
      SELECT doc.*, b.name as branch_name
      FROM academy_compliance_documents doc
      LEFT JOIN branches b ON b.id = doc.branch_id
      WHERE doc.academy_id = ?
        AND doc.expiry_date IS NOT NULL
        AND doc.expiry_date >= ?
        AND julianday(doc.expiry_date) - julianday(?) <= doc.renewal_reminder_days
        AND doc.status != 'archived'
      ORDER BY doc.expiry_date ASC
    `).all(req.academy.id, today, today);

    const expired = db.prepare(`
      SELECT doc.*, b.name as branch_name
      FROM academy_compliance_documents doc
      LEFT JOIN branches b ON b.id = doc.branch_id
      WHERE doc.academy_id = ?
        AND doc.expiry_date IS NOT NULL
        AND doc.expiry_date < ?
        AND doc.status != 'archived'
      ORDER BY doc.expiry_date ASC
    `).all(req.academy.id, today);

    res.json({
      success: true,
      expiring_count: expiring.length,
      expired_count: expired.length,
      expiring_documents: expiring,
      expired_documents: expired,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/compliance/documents
 * Registers an organizational agreement, certificate, insurance, AMC, or MOM
 */
academyRouter.post('/compliance/documents', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      title,
      category = 'other',
      document_number,
      issuing_authority,
      branch_id,
      issue_date,
      expiry_date,
      renewal_reminder_days = 30,
      document_url,
      notes,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Document title is required' });
    }

    const parsedIssueDate = issue_date ? normalizeDate(issue_date, 'issue_date') : null;
    const parsedExpiryDate = expiry_date ? normalizeDate(expiry_date, 'expiry_date') : null;

    let initialStatus = 'active';
    if (parsedExpiryDate) {
      const today = DateUtils.getTodayDate('Asia/Kolkata');
      if (parsedExpiryDate < today) initialStatus = 'expired';
    }

    const ins = db.prepare(`
      INSERT INTO academy_compliance_documents (
        academy_id, branch_id, category, title, document_number,
        issuing_authority, issue_date, expiry_date, renewal_reminder_days,
        document_url, notes, status, uploaded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.academy.id,
      branch_id ? Number(branch_id) : null,
      category,
      title.trim(),
      document_number || null,
      issuing_authority || null,
      parsedIssueDate,
      parsedExpiryDate,
      Number(renewal_reminder_days) || 30,
      document_url || null,
      notes || null,
      initialStatus,
      req.user.userId
    );

    const doc = db.prepare('SELECT * FROM academy_compliance_documents WHERE id = ?').get(ins.lastInsertRowid);
    res.status(201).json({ success: true, document: doc, message: 'Compliance document registered successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/compliance/documents/:id
 * Updates compliance document details
 */
academyRouter.put('/compliance/documents/:id', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const doc = db.prepare('SELECT * FROM academy_compliance_documents WHERE id = ? AND academy_id = ?').get(id, req.academy.id);
    if (!doc) {
      return res.status(404).json({ success: false, error: 'Compliance document not found' });
    }

    const {
      title,
      category,
      document_number,
      issuing_authority,
      branch_id,
      issue_date,
      expiry_date,
      renewal_reminder_days,
      document_url,
      notes,
      status,
    } = req.body;

    const parsedIssueDate = issue_date ? normalizeDate(issue_date, 'issue_date') : doc.issue_date;
    const parsedExpiryDate = expiry_date ? normalizeDate(expiry_date, 'expiry_date') : doc.expiry_date;

    db.prepare(`
      UPDATE academy_compliance_documents SET
        title = COALESCE(?, title),
        category = COALESCE(?, category),
        document_number = COALESCE(?, document_number),
        issuing_authority = COALESCE(?, issuing_authority),
        branch_id = ?,
        issue_date = ?,
        expiry_date = ?,
        renewal_reminder_days = COALESCE(?, renewal_reminder_days),
        document_url = COALESCE(?, document_url),
        notes = COALESCE(?, notes),
        status = COALESCE(?, status),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND academy_id = ?
    `).run(
      title ? title.trim() : null,
      category || null,
      document_number !== undefined ? document_number : null,
      issuing_authority !== undefined ? issuing_authority : null,
      branch_id !== undefined ? (branch_id ? Number(branch_id) : null) : doc.branch_id,
      parsedIssueDate,
      parsedExpiryDate,
      renewal_reminder_days !== undefined ? Number(renewal_reminder_days) : null,
      document_url !== undefined ? document_url : null,
      notes !== undefined ? notes : null,
      status || null,
      id,
      req.academy.id
    );

    const updated = db.prepare('SELECT * FROM academy_compliance_documents WHERE id = ?').get(id);
    res.json({ success: true, document: updated, message: 'Compliance document updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/compliance/documents/:id
 * Deletes or archives a compliance document
 */
academyRouter.delete('/compliance/documents/:id', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    db.prepare('DELETE FROM academy_compliance_documents WHERE id = ? AND academy_id = ?').run(id, req.academy.id);
    res.json({ success: true, message: 'Compliance document removed successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/audit-logs
 */
academyRouter.get('/audit-logs', requirePermission('view_audit_logs'), (req, res) => {
  try {
    const db = req.tenantDb;
    const { action, search, user_role, page, limit } = req.query;

    let baseQuery = `FROM audit_logs WHERE 1=1`;
    const params = [];

    if (action) {
      baseQuery += ` AND action = ?`;
      params.push(action);
    }
    if (user_role) {
      baseQuery += ` AND user_role = ?`;
      params.push(user_role);
    }
    if (search) {
      baseQuery += ` AND (user_name LIKE ? OR entity LIKE ? OR details LIKE ? OR ip_address LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term, term);
    }

    const countRow = db.prepare(`SELECT COUNT(*) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `SELECT * ${baseQuery} ORDER BY created_at DESC, id DESC`;

    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 25);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      const logs = db.prepare(selectQuery).all(...params, l, offset);
      return res.json({
        success: true,
        logs,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      const logs = db.prepare(`${selectQuery} LIMIT 100`).all(...params);
      return res.json({ success: true, logs, total, page: 1, limit: 100, totalPages: Math.ceil(total / 100) || 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/backup
 * Downloads this academy's isolated database backup (Strictly Academy Admin & Super Admin)
 */
academyRouter.get('/backup', requireRole('academy_admin'), async (req, res) => {
  try {
    await streamAcademyBackup(req.academy.id, res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
});

// ==========================================
// SYLLABUS CATEGORIES
// ==========================================

/**
 * GET /api/academy/syllabus-categories
 */
academyRouter.get('/syllabus-categories', (req, res) => {
  try {
    const db = req.tenantDb;
    const includeInactive = req.query.include_inactive === 'true' || req.query.all === 'true';
    const sportId = req.query.sport_id;
    const categories = SyllabusService.listCategories(db, req.academy.id, { includeInactive, sportId });
    res.json({ success: true, categories });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/syllabus-categories
 */
academyRouter.post('/syllabus-categories', (req, res) => {
  try {
    const db = req.tenantDb;
    const { sport_id, name, description, display_order, status, academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy operations are forbidden' });
    }

    const category = SyllabusService.createCategory(db, req.academy.id, {
      sport_id,
      name,
      description,
      display_order,
      status,
    });

    res.status(201).json({ success: true, message: 'Syllabus category created successfully', category });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/syllabus-categories/:id
 */
academyRouter.put('/syllabus-categories/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const categoryId = Number(req.params.id);
    const { sport_id, name, description, display_order, status, academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy operations are forbidden' });
    }

    const updated = SyllabusService.updateCategory(db, req.academy.id, categoryId, {
      sport_id,
      name,
      description,
      display_order,
      status,
    });

    res.json({ success: true, message: 'Category updated successfully', category: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/syllabus-categories/:id
 */
academyRouter.delete('/syllabus-categories/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const categoryId = Number(req.params.id);
    const result = SyllabusService.deleteCategory(db, req.academy.id, categoryId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/syllabus-categories/reorder
 */
academyRouter.post('/syllabus-categories/reorder', (req, res) => {
  try {
    const db = req.tenantDb;
    const { orderIds } = req.body;
    const result = SyllabusService.reorderCategories(db, req.academy.id, orderIds);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// SYLLABUS TECHNIQUES
// ==========================================

/**
 * GET /api/academy/syllabus-techniques
 */
academyRouter.get('/syllabus-techniques', (req, res) => {
  try {
    const db = req.tenantDb;
    const { category_id, sport_id, level, belt_level, include_inactive } = req.query;
    const techniques = SyllabusService.listTechniques(db, req.academy.id, {
      sportId: sport_id,
      categoryId: category_id,
      level,
      beltLevel: belt_level,
      includeInactive: include_inactive === 'true',
    });
    res.json({ success: true, techniques });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/syllabus-techniques
 */
academyRouter.post('/syllabus-techniques', (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      category_id,
      sport_id,
      name,
      code,
      description,
      level,
      belt_level,
      media_url,
      display_order,
      status,
      academy_id,
    } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy operations are forbidden' });
    }

    const technique = SyllabusService.createTechnique(db, req.academy.id, {
      category_id,
      sport_id,
      name,
      code,
      description,
      level,
      belt_level,
      media_url,
      display_order,
      status,
    });

    res.status(201).json({ success: true, message: 'Technique created successfully', technique });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/syllabus-techniques/:id
 */
academyRouter.put('/syllabus-techniques/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const techniqueId = Number(req.params.id);
    const { academy_id, ...updates } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy operations are forbidden' });
    }

    const updated = SyllabusService.updateTechnique(db, req.academy.id, techniqueId, updates);
    res.json({ success: true, message: 'Technique updated successfully', technique: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/syllabus-techniques/:id
 */
academyRouter.delete('/syllabus-techniques/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const techniqueId = Number(req.params.id);
    const result = SyllabusService.deleteTechnique(db, req.academy.id, techniqueId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/syllabus-techniques/reorder
 */
academyRouter.post('/syllabus-techniques/reorder', (req, res) => {
  try {
    const db = req.tenantDb;
    const { orderIds } = req.body;
    const result = SyllabusService.reorderTechniques(db, req.academy.id, orderIds);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// STUDENT TECHNIQUE TRACKING & HISTORY
// ==========================================

/**
 * GET /api/academy/students/:id/technique-history
 */
academyRouter.get('/students/:id/technique-history', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.id);

    const student = db.prepare('SELECT id, academy_id FROM students WHERE id = ?').get(studentId);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in this academy' });
    }
    if (student.academy_id == null || Number(student.academy_id) !== Number(req.academy.id)) {
      db.prepare('UPDATE students SET academy_id = ? WHERE id = ?').run(Number(req.academy.id), student.id);
      student.academy_id = Number(req.academy.id);
    }

    const progress = SyllabusService.getStudentTechniqueHistory(db, studentId);
    res.json({ success: true, studentId, ...progress });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/:id/assign-technique
 * Assigns or transitions student technique (upgrade, downgrade, direct_jump)
 */
academyRouter.post('/students/:id/assign-technique', (req, res) => {
  try {
    const db = req.tenantDb;
    const studentId = Number(req.params.id);
    const { technique_id, start_date, remarks, action = 'initial', academy_id } = req.body;

    if (academy_id && Number(academy_id) !== req.academy.id) {
      return res.status(403).json({ success: false, error: 'Cross-academy operations are forbidden' });
    }

    if (!technique_id) {
      return res.status(400).json({ success: false, error: 'technique_id is required' });
    }

    const assigned = SyllabusService.assignStudentTechnique(db, req.academy.id, studentId, {
      technique_id: Number(technique_id),
      assigned_by: req.user.userId,
      start_date,
      remarks,
      action,
    });

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details, ip_address)
      VALUES (?, ?, ?, 'TECHNIQUE_ASSIGNMENT', 'students', ?, ?, ?)
    `).run(
      req.user.userId,
      req.user.name,
      req.user.role,
      String(studentId),
      `Assigned technique '${assigned.technique_name}' (${action.toUpperCase()}). Remarks: ${remarks || 'None'}`,
      req.ip
    );

    res.json({ success: true, message: `Successfully assigned technique: ${assigned.technique_name}`, assignment: assigned });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// SYLLABUS REPORTS
// ==========================================

/**
 * GET /api/academy/syllabus-reports
 */
academyRouter.get('/syllabus-reports', (req, res) => {
  try {
    const db = req.tenantDb;
    const reports = SyllabusService.getSyllabusReports(db, req.academy.id);
    res.json({ success: true, ...reports });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/domains
 * Returns registered domains and primary subdomain for the current academy
 */
academyRouter.get('/domains', (req, res) => {
  try {
    const centralDb = getCentralDb();
    const domains = centralDb.prepare(`
      SELECT id, domain, is_primary, is_custom, status, created_at
      FROM domains
      WHERE academy_id = ?
      ORDER BY is_primary DESC, created_at ASC
    `).all(req.academy.id);

    res.json({
      success: true,
      academy: {
        id: req.academy.id,
        name: req.academy.name,
        slug: req.academy.slug,
      },
      defaultSubdomain: `${req.academy.slug}.${config.baseDomain || 'internationalsportssolutions.com'}`,
      domains,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// STAFF PAYROLL & SALARY STATEMENTS
// ==========================================

/**
 * GET /api/academy/payroll/my-salary
 * Employee view of their own salary statement (respects 25th-of-month visibility policy)
 */
academyRouter.get('/payroll/my-salary', (req, res) => {
  try {
    const db = req.tenantDb;
    const yearMonth = req.query.year_month || new Date().toISOString().slice(0, 7);

    const statementData = PayrollService.getEmployeeStatement(db, req.user.userId, yearMonth, req.academy.id);
    res.json({ success: true, ...statementData });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/periods
 * Lists payroll periods for the academy
 */
academyRouter.get('/payroll/periods', requirePermission(['view_payroll', 'manage_staff_payroll']), (req, res) => {
  try {
    const db = req.tenantDb;
    const periods = db.prepare(`
      SELECT p.*,
             COUNT(s.id) as statements_count,
             COALESCE(SUM(s.net_earnings), 0) as total_net_payroll,
             COALESCE(SUM(s.paid_amount), 0) as total_paid
      FROM staff_payroll_periods p
      LEFT JOIN staff_salary_statements s ON s.payroll_period_id = p.id
      WHERE p.academy_id = ?
      GROUP BY p.id
      ORDER BY p.year_month DESC
    `).all(req.academy.id);

    res.json({ success: true, periods });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/periods/:id/statements
 * Admin view of all statements for a given period
 */
academyRouter.get('/payroll/periods/:id/statements', requirePermission(['view_payroll', 'manage_staff_payroll']), (req, res) => {
  try {
    const db = req.tenantDb;
    const periodId = Number(req.params.id);

    const period = db.prepare('SELECT * FROM staff_payroll_periods WHERE id = ?').get(periodId);
    if (!period) {
      return res.status(404).json({ success: false, error: 'Payroll period not found' });
    }

    const statements = db.prepare(`
      SELECT s.*, u.name as employee_name, u.email as employee_email, u.role as employee_role
      FROM staff_salary_statements s
      JOIN users u ON s.user_id = u.id
      WHERE s.payroll_period_id = ?
      ORDER BY u.name ASC
    `).all(periodId);

    res.json({ success: true, period, statements });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/periods/:id/calculate
 * Recalculates statements for a period
 */
academyRouter.post('/payroll/periods/:id/calculate', requirePermission(['calculate_payroll', 'manage_staff_payroll']), (req, res) => {
  try {
    const db = req.tenantDb;
    const periodId = Number(req.params.id);

    const result = PayrollService.calculatePeriod(db, periodId, req.academy.id);
    res.json({ success: true, message: `Calculated statements for ${result.statementsCount} staff members`, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/periods/:id/finalize
 * Finalizes monthly payroll period, creating immutable calculation snapshot
 */
academyRouter.post('/payroll/periods/:id/finalize', requirePermission(['finalize_payroll', 'manage_staff_payroll']), (req, res) => {
  try {
    const db = req.tenantDb;
    const periodId = Number(req.params.id);

    const result = PayrollService.finalizePayrollPeriod(db, periodId, req.user.userId);
    res.json({ success: true, message: `Payroll for period ${result.yearMonth} finalized successfully. Historical snapshot locked.`, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/periods/:id/approve
 * Approves a payroll period before finalization
 */
academyRouter.post('/payroll/periods/:id/approve', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required to approve payroll.' });
    }
    const periodId = Number(req.params.id);
    const result = PayrollService.approvePayrollPeriod(db, periodId, req.user.userId);
    res.json({ success: true, message: `Payroll period ${result.yearMonth} approved successfully`, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/periods/:id/reopen
 * Reopens a finalized payroll period through an authorized correction workflow
 */
academyRouter.post('/payroll/periods/:id/reopen', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required to reopen payroll.' });
    }
    const periodId = Number(req.params.id);
    const { reason } = req.body;
    const result = PayrollService.reopenPayrollPeriod(db, periodId, reason, req.user.userId);
    res.json({ success: true, message: `Payroll period ${result.yearMonth} reopened for authorized correction`, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/statements/:id/payslip
 * Printable payslip data with attendance summary, earnings breakdown, deductions & payment history
 */
academyRouter.get('/payroll/statements/:id/payslip', (req, res) => {
  try {
    const db = req.tenantDb;
    const statementId = Number(req.params.id);

    const statement = db.prepare(`
      SELECT s.*,
             u.name as employee_name,
             u.email as employee_email,
             u.role as employee_role,
             b.name as branch_name,
             p.year_month,
             p.start_date as period_start_date,
             p.end_date as period_end_date,
             p.status as period_status
      FROM staff_salary_statements s
      JOIN users u ON s.user_id = u.id
      JOIN staff_payroll_periods p ON s.payroll_period_id = p.id
      LEFT JOIN user_branch_assignments uba ON uba.user_id = u.id AND uba.is_primary = 1
      LEFT JOIN coaches c ON c.user_id = u.id
      LEFT JOIN employment_records er ON er.user_id = u.id AND er.status = 'active'
      LEFT JOIN branches b ON b.id = COALESCE(uba.branch_id, c.branch_id, er.branch_id)
      WHERE s.id = ?
    `).get(statementId);

    if (!statement) {
      return res.status(404).json({ success: false, error: 'Salary statement not found' });
    }

    const isSelf = req.user.userId === statement.user_id;
    const isManager = req.user.isSuperAdmin || req.user.role === 'academy_admin' || (req.user.permissions && req.user.permissions.includes('view_coaches'));
    if (!isSelf && !isManager) {
      return res.status(403).json({ success: false, error: 'Unauthorized to view this payslip' });
    }

    const adjustments = db.prepare(`
      SELECT * FROM staff_salary_adjustments
      WHERE statement_id = ?
      ORDER BY created_at ASC
    `).all(statementId);

    const payments = db.prepare(`
      SELECT * FROM staff_salary_payments
      WHERE statement_id = ?
      ORDER BY payment_date ASC
    `).all(statementId);

    let snapshot = null;
    if (statement.calculation_snapshot) {
      try {
        snapshot = JSON.parse(statement.calculation_snapshot);
      } catch (_) { }
    }

    res.json({
      success: true,
      payslip: {
        statement,
        adjustments,
        payments,
        snapshot,
        academy: {
          name: req.academy.name,
          slug: req.academy.slug,
        }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/audit-logs
 * Retrieves payroll audit trail history
 */
academyRouter.get('/payroll/audit-logs', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Admin privileges required' });
    }

    const { period_id, user_id } = req.query;
    let query = `
      SELECT al.*, u.name as actor_name, u.email as actor_email
      FROM payroll_audit_logs al
      LEFT JOIN users u ON al.actor_id = u.id
      WHERE al.academy_id = ?
    `;
    const params = [req.academy.id];

    if (period_id) {
      query += ` AND al.entity_type = 'payroll_period' AND al.entity_id = ?`;
      params.push(Number(period_id));
    }
    if (user_id) {
      query += ` AND al.entity_type = 'salary_statement' AND al.entity_id = ?`;
      params.push(Number(user_id));
    }

    query += ` ORDER BY al.created_at DESC LIMIT 100`;

    const logs = db.prepare(query).all(...params);
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/statements/:id/adjustments
 * Adds an itemized addition (bonus/overtime) or deduction (unpaid leave/penalty)
 */
academyRouter.post('/payroll/statements/:id/adjustments', requirePermission('manage_staff_payroll'), (req, res) => {
  try {
    const db = req.tenantDb;
    const statementId = Number(req.params.id);
    const { type, category, amount, reason } = req.body;

    const result = PayrollService.addSalaryAdjustment(db, {
      statementId,
      type,
      category,
      amount: Number(amount),
      reason,
      createdBy: req.user.userId,
    });

    res.status(201).json({ success: true, message: 'Salary adjustment added successfully', ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/statements/:id/payments
 * Records salary payment disbursement
 */
academyRouter.post('/payroll/statements/:id/payments', requirePermission(['record_payroll_payment', 'manage_staff_payroll']), (req, res) => {
  try {
    const db = req.tenantDb;
    const statementId = Number(req.params.id);
    const { payment_date, amount, payment_method, reference_number, notes } = req.body;

    const result = PayrollService.recordSalaryPayment(db, {
      statementId,
      paymentDate: payment_date,
      amount: Number(amount),
      paymentMethod: payment_method,
      referenceNumber: reference_number,
      notes,
      createdBy: req.user.userId,
    });

    res.status(201).json({ success: true, message: 'Salary payment recorded successfully', ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/settings
 * Retrieves academy-level default payroll calculation settings
 */
academyRouter.get('/payroll/settings', requirePermission(['view_payroll', 'manage_staff_payroll', 'view_academy_settings']), (req, res) => {
  try {
    const db = req.tenantDb;
    const settings = PayrollService.getAcademyPayrollSettings(db, req.academy.id);
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/payroll/settings
 * Updates academy-level default payroll calculation settings
 */
academyRouter.put('/payroll/settings', (req, res, next) => {
  if (req.user.role === 'academy_admin' || req.user.isSuperAdmin) {
    return next();
  }
  requirePermission('manage_staff_payroll')(req, res, next);
}, (req, res) => {
  try {
    const db = req.tenantDb;
    const updated = PayrollService.updateAcademyPayrollSettings(db, req.academy.id, req.body, req.user.userId);
    res.json({
      success: true,
      message: 'Academy-level payroll calculation settings updated successfully',
      settings: updated,
    });
  } catch (err) {
    const isValidationError = err.message.includes('Invalid') || err.message.includes('requires');
    res.status(isValidationError ? 400 : 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/profiles
 * Lists staff salary profiles
 */
academyRouter.get('/payroll/profiles', requirePermission(['view_payroll', 'manage_staff_payroll']), (req, res) => {
  try {
    const db = req.tenantDb;
    const profiles = db.prepare(`
      SELECT sp.*, u.name as staff_name, u.email as staff_email, u.role as staff_role
      FROM staff_salary_profiles sp
      JOIN users u ON sp.user_id = u.id
      WHERE sp.academy_id = ?
      ORDER BY u.name ASC
    `).all(req.academy.id);

    res.json({ success: true, profiles });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/payroll/profiles
 * Creates or updates a staff salary profile (backwards-compatible alias)
 */
academyRouter.post('/payroll/profiles', requirePermission('manage_staff_payroll'), (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      user_id,
      salary_mode,
      base_rate,
      currency,
      scheduled_daily_hours,
      scheduled_days_per_week,
      overtime_eligible,
      overtime_rate_multiplier,
      deduction_policy,
      salary_divisor,
      custom_divisor_value,
      paid_leave_policy,
      short_attendance_policy,
      effective_from,
      effective_to,
      notes,
    } = req.body;

    if (!user_id || !salary_mode || base_rate === undefined) {
      return res.status(400).json({ success: false, error: 'user_id, salary_mode, and base_rate are required' });
    }

    const effFrom = effective_from || new Date().toISOString().split('T')[0];
    const effTo = effective_to || null;

    if (!effTo) {
      const prev = db.prepare(`
        SELECT id FROM staff_salary_profiles
        WHERE user_id = ? AND effective_to IS NULL AND effective_from < ?
      `).all(Number(user_id), effFrom);

      const dayBefore = new Date(new Date(effFrom + 'T00:00:00').getTime() - 86400000).toISOString().split('T')[0];
      for (const p of prev) {
        db.prepare('UPDATE staff_salary_profiles SET effective_to = ? WHERE id = ?').run(dayBefore, p.id);
      }
    }

    const cleanDivisor = (salary_divisor === 'academy_default' || salary_divisor === 'inherit' || !salary_divisor) ? null : salary_divisor;
    const cleanPaidLeave = (paid_leave_policy === 'academy_default' || paid_leave_policy === 'inherit' || !paid_leave_policy) ? null : paid_leave_policy;
    const cleanShortAtt = (short_attendance_policy === 'academy_default' || short_attendance_policy === 'inherit' || !short_attendance_policy) ? null : short_attendance_policy;
    const cleanCustomDiv = custom_divisor_value !== undefined && custom_divisor_value !== null ? Number(custom_divisor_value) : null;

    const ins = db.prepare(`
      INSERT INTO staff_salary_profiles (
        academy_id, user_id, salary_mode, base_rate, currency, scheduled_daily_hours,
        scheduled_days_per_week, overtime_eligible, overtime_rate_multiplier,
        deduction_policy, salary_divisor, custom_divisor_value, paid_leave_policy, short_attendance_policy,
        effective_from, effective_to, is_active, notes, created_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      req.academy.id,
      Number(user_id),
      salary_mode,
      Number(base_rate),
      currency || 'INR',
      scheduled_daily_hours !== undefined ? Number(scheduled_daily_hours) : 8.0,
      scheduled_days_per_week !== undefined ? Number(scheduled_days_per_week) : 6,
      overtime_eligible !== undefined ? (overtime_eligible ? 1 : 0) : 1,
      overtime_rate_multiplier !== undefined ? Number(overtime_rate_multiplier) : 1.0,
      deduction_policy || 'working_days',
      cleanDivisor,
      cleanCustomDiv,
      cleanPaidLeave,
      cleanShortAtt,
      effFrom,
      effTo,
      notes || null,
      req.user.userId,
      req.user.userId
    );

    res.status(201).json({
      success: true,
      message: 'Staff salary profile saved successfully',
      profileId: ins.lastInsertRowid,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// WORK SCHEDULES & COMPENSATION POLICIES
// ==========================================

/**
 * GET /api/academy/schedules/branch/:branchId
 * Returns branch working schedule and weekly off rules
 */
academyRouter.get('/schedules/branch/:branchId', (req, res) => {
  try {
    const db = req.tenantDb;
    const branchId = Number(req.params.branchId);
    const dateStr = req.query.date || new Date().toISOString().split('T')[0];

    const schedule = ScheduleService.getBranchSchedule(db, branchId, dateStr);
    res.json({ success: true, schedule });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/schedules/branch/:branchId
 * Configures branch working schedule with weekly off rules and shifts
 */
academyRouter.post('/schedules/branch/:branchId', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    const branchId = Number(req.params.branchId);
    const { schedule_name, effective_from, effective_to, notes, days } = req.body;

    if (!Array.isArray(days) || days.length === 0) {
      return res.status(400).json({ success: false, error: 'Day-wise schedule configuration is required.' });
    }

    const result = ScheduleService.saveBranchSchedule(
      db,
      req.academy.id,
      branchId,
      { schedule_name, effective_from, effective_to, notes },
      days,
      req.user.userId
    );

    res.status(201).json({
      success: true,
      message: 'Branch working schedule configured successfully',
      ...result,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/schedules/work-exceptions
 * Lists authorized work exceptions (work on weekly off or holiday)
 */
academyRouter.get('/schedules/work-exceptions', (req, res) => {
  try {
    const db = req.tenantDb;
    const { user_id, branch_id, date, month } = req.query;

    let query = `
      SELECT we.*, u.name as user_name, u.role as user_role, b.name as branch_name,
             approver.name as approver_name
      FROM employee_work_exceptions we
      JOIN users u ON we.user_id = u.id
      LEFT JOIN branches b ON we.branch_id = b.id
      LEFT JOIN users approver ON we.approved_by = approver.id
      WHERE we.academy_id = ?
    `;
    const params = [req.academy.id];

    if (user_id) {
      query += ` AND we.user_id = ?`;
      params.push(Number(user_id));
    }
    if (branch_id) {
      query += ` AND we.branch_id = ?`;
      params.push(Number(branch_id));
    }
    if (date) {
      query += ` AND we.date = ?`;
      params.push(date);
    }
    if (month) {
      query += ` AND strftime('%Y-%m', we.date) = ?`;
      params.push(month);
    }

    query += ` ORDER BY we.date DESC`;

    const exceptions = db.prepare(query).all(...params);
    res.json({ success: true, exceptions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/schedules/work-exceptions
 * Records an authorized work exception with comp-off or overtime compensation
 */
academyRouter.post('/schedules/work-exceptions', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    const result = ScheduleService.recordWorkException(db, req.academy.id, req.body, req.user.userId);
    res.status(201).json({
      success: true,
      message: 'Work exception recorded successfully',
      ...result,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/schedules/employee/:userId
 * Returns effective work schedule, shifts, and historical versions
 */
academyRouter.get('/schedules/employee/:userId', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);

    const isSelf = req.user.userId === targetUserId;
    const isManager = req.user.isSuperAdmin || req.user.role === 'academy_admin' || (req.user.permissions && req.user.permissions.includes('view_coaches'));
    if (!isSelf && !isManager) {
      return res.status(403).json({ success: false, error: 'Unauthorized to view this schedule' });
    }

    const effectiveSchedule = ScheduleService.getEffectiveSchedule(db, targetUserId);
    const history = db.prepare(`
      SELECT * FROM employee_work_schedules
      WHERE user_id = ?
      ORDER BY effective_from DESC
    `).all(targetUserId);

    res.json({
      success: true,
      effectiveSchedule,
      history,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/schedules/employee/:userId
 * Configures an employee's work schedule with shifts, break rules, and effective dates
 */
academyRouter.post('/schedules/employee/:userId', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);

    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required to configure work schedules.' });
    }

    const { schedule_name, branch_id, effective_from, effective_to, notes, shifts } = req.body;

    if (!Array.isArray(shifts) || shifts.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one shift entry is required.' });
    }

    const targetUser = db.prepare('SELECT name, role FROM users WHERE id = ?').get(targetUserId);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'Employee not found.' });
    }

    const result = ScheduleService.saveEmployeeSchedule(
      db,
      req.academy.id,
      targetUserId,
      {
        schedule_name,
        branch_id,
        effective_from,
        effective_to,
        notes,
      },
      shifts,
      req.user.userId
    );

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
      VALUES (?, ?, ?, 'UPDATE_SCHEDULE', 'employee_work_schedules', ?, ?)
    `).run(
      req.user.userId,
      req.user.name,
      req.user.role,
      `Configured work schedule for ${targetUser.name} (${result.workingDaysCount} days/wk, ${result.expectedDailyHours}h/day, ${result.expectedWeeklyHours}h/wk)`,
      req.ip
    );

    res.status(201).json({
      success: true,
      message: `Work schedule configured successfully for ${targetUser.name}`,
      ...result,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/compensation/employee/:userId
 * Returns effective compensation policy and historical compensation profiles
 */
academyRouter.get('/compensation/employee/:userId', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);

    const isSelf = req.user.userId === targetUserId;
    const isManager = req.user.isSuperAdmin || req.user.role === 'academy_admin' || (req.user.permissions && req.user.permissions.includes('view_coaches'));
    if (!isSelf && !isManager) {
      return res.status(403).json({ success: false, error: 'Unauthorized to view compensation details' });
    }

    const effectiveProfile = PayrollService.getEffectiveSalaryProfile(db, targetUserId);
    const history = db.prepare(`
      SELECT * FROM staff_salary_profiles
      WHERE user_id = ?
      ORDER BY effective_from DESC
    `).all(targetUserId);

    res.json({
      success: true,
      effectiveProfile,
      history,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/compensation/employee/:userId
 * Configures an employee's compensation policy independently from their work schedule
 */
academyRouter.post('/compensation/employee/:userId', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);

    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required to configure compensation policies.' });
    }

    const {
      salary_mode,
      base_rate,
      currency,
      scheduled_daily_hours,
      scheduled_days_per_week,
      overtime_eligible,
      overtime_rate_multiplier,
      deduction_policy,
      salary_divisor,
      custom_divisor_value,
      paid_leave_policy,
      short_attendance_policy,
      effective_from,
      effective_to,
      notes,
    } = req.body;

    const validModes = ['monthly', 'hourly', 'per_day', 'daily', 'per_session', 'per_minute', 'per_batch', 'hybrid'];
    if (!salary_mode || !validModes.includes(salary_mode)) {
      return res.status(400).json({
        success: false,
        error: `Invalid compensation type. Must be one of: ${validModes.join(', ')}`,
      });
    }

    if (base_rate === undefined || Number(base_rate) < 0) {
      return res.status(400).json({ success: false, error: 'A valid non-negative rate is required.' });
    }

    const targetUser = db.prepare('SELECT name, role FROM users WHERE id = ?').get(targetUserId);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'Employee not found.' });
    }

    const effFrom = effective_from || new Date().toISOString().split('T')[0];
    const effTo = effective_to || null;

    if (!effTo) {
      const prev = db.prepare(`
        SELECT id FROM staff_salary_profiles
        WHERE user_id = ? AND effective_to IS NULL AND effective_from < ?
      `).all(targetUserId, effFrom);

      const dayBefore = new Date(new Date(effFrom + 'T00:00:00').getTime() - 86400000).toISOString().split('T')[0];
      for (const p of prev) {
        db.prepare('UPDATE staff_salary_profiles SET effective_to = ? WHERE id = ?').run(dayBefore, p.id);
      }
    }

    const cleanDivisor = (salary_divisor === 'academy_default' || salary_divisor === 'inherit' || !salary_divisor) ? null : salary_divisor;
    const cleanPaidLeave = (paid_leave_policy === 'academy_default' || paid_leave_policy === 'inherit' || !paid_leave_policy) ? null : paid_leave_policy;
    const cleanShortAtt = (short_attendance_policy === 'academy_default' || short_attendance_policy === 'inherit' || !short_attendance_policy) ? null : short_attendance_policy;
    const cleanCustomDiv = custom_divisor_value !== undefined && custom_divisor_value !== null ? Number(custom_divisor_value) : null;

    const ins = db.prepare(`
      INSERT INTO staff_salary_profiles (
        academy_id, user_id, salary_mode, base_rate, currency, scheduled_daily_hours,
        scheduled_days_per_week, overtime_eligible, overtime_rate_multiplier,
        deduction_policy, salary_divisor, custom_divisor_value, paid_leave_policy, short_attendance_policy,
        effective_from, effective_to, is_active, notes, created_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      req.academy.id,
      targetUserId,
      salary_mode,
      Number(base_rate),
      currency || 'INR',
      scheduled_daily_hours !== undefined ? Number(scheduled_daily_hours) : 8.0,
      scheduled_days_per_week !== undefined ? Number(scheduled_days_per_week) : 6,
      overtime_eligible !== undefined ? (overtime_eligible ? 1 : 0) : 1,
      overtime_rate_multiplier !== undefined ? Number(overtime_rate_multiplier) : 1.0,
      deduction_policy || 'working_days',
      cleanDivisor,
      cleanCustomDiv,
      cleanPaidLeave,
      cleanShortAtt,
      effFrom,
      effTo,
      notes || null,
      req.user.userId,
      req.user.userId
    );

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
      VALUES (?, ?, ?, 'UPDATE_COMPENSATION', 'staff_salary_profiles', ?, ?)
    `).run(
      req.user.userId,
      req.user.name,
      req.user.role,
      `Configured compensation policy for ${targetUser.name}: ${salary_mode} @ ₹${base_rate}`,
      req.ip
    );

    res.status(201).json({
      success: true,
      message: `Compensation policy configured successfully for ${targetUser.name}`,
      profileId: ins.lastInsertRowid,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/compensation/preview
 * Interactive calculation and reference preview of employee setup
 */
academyRouter.post('/compensation/preview', (req, res) => {
  try {
    const {
      compensation_type,
      scheduled_hours,
      working_days_per_week,
      rate,
      allow_overtime,
      currency = 'INR',
    } = req.body;

    const numHours = Number(scheduled_hours) || 4;
    const numDays = Number(working_days_per_week) || 6;
    const numRate = Number(rate) || 0;
    const symbol = currency === 'INR' ? '₹' : (currency || '₹');

    const weeklyScheduledHours = Number((numHours * numDays).toFixed(1));
    const monthlyScheduledHours = Math.round((weeklyScheduledHours * 52) / 12);

    let referenceText = '';
    let estimatedMonthly = 0;

    if (compensation_type === 'monthly') {
      estimatedMonthly = numRate;
      referenceText = `${symbol}${numRate.toLocaleString()}/month: Fixed monthly salary for a scheduled ${numHours}-hour day (${numDays} days/week). Working hours are not multiplied by monthly salary; attendance deductions and proration follow the assigned policy.`;
    } else if (compensation_type === 'hourly') {
      estimatedMonthly = Number((monthlyScheduledHours * numRate).toFixed(2));
      referenceText = `${symbol}${numRate.toLocaleString()}/hour: Hourly rate based on approved payable hours. Estimated monthly earnings: ${symbol}${estimatedMonthly.toLocaleString()} (based on ${monthlyScheduledHours} scheduled hours/month).`;
    } else if (compensation_type === 'per_day') {
      const approxMonthlyDays = Math.round((numDays * 52) / 12);
      estimatedMonthly = approxMonthlyDays * numRate;
      referenceText = `${symbol}${numRate.toLocaleString()}/day: Daily rate based on eligible payable working days. Estimated monthly earnings: ${symbol}${estimatedMonthly.toLocaleString()} (~${approxMonthlyDays} scheduled days/month).`;
    } else if (compensation_type === 'per_session') {
      referenceText = `${symbol}${numRate.toLocaleString()}/session: Per completed or eligible coaching session. Cancellations and absent sessions are handled per academy policy.`;
    } else if (compensation_type === 'per_minute') {
      estimatedMonthly = Math.round(monthlyScheduledHours * 60 * numRate);
      referenceText = `${symbol}${numRate}/minute: Payable for approved active duty minutes.`;
    }

    const summaryText = `[Employee Setup Summary]\nCompensation: ${(compensation_type || 'monthly').toUpperCase()} @ ${symbol}${numRate}\nSchedule: ${numHours}h/day, ${numDays} days/week\nWeekly Hours: ${weeklyScheduledHours}h | Monthly Avg: ${monthlyScheduledHours}h\nOvertime: ${allow_overtime ? 'Eligible' : 'Not Permitted'}\nPolicy Rule: ${referenceText}`;

    res.json({
      success: true,
      preview: {
        weeklyScheduledHours,
        monthlyScheduledHours,
        estimatedMonthly,
        referenceText,
        summaryText,
        overtimeAllowed: !!allow_overtime,
      },
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/holidays
 * Returns list of academy & branch holidays with optional filtering
 */
academyRouter.get('/holidays', (req, res) => {
  try {
    const db = req.tenantDb;
    const { year, month, branch_id } = req.query;
    let query = `
      SELECT h.*, b.name as branch_name 
      FROM academy_holidays h
      LEFT JOIN branches b ON h.branch_id = b.id
      WHERE h.academy_id = ?
    `;
    const params = [req.academy.id];

    if (branch_id) {
      query += ` AND (h.branch_id IS NULL OR h.branch_id = ?)`;
      params.push(Number(branch_id));
    }
    if (year) {
      if (month) {
        const padMonth = String(month).padStart(2, '0');
        query += ` AND strftime('%Y-%m', h.holiday_date) = ?`;
        params.push(`${year}-${padMonth}`);
      } else {
        query += ` AND strftime('%Y', h.holiday_date) = ?`;
        params.push(String(year));
      }
    }
    query += ` ORDER BY h.holiday_date ASC`;

    const holidays = db.prepare(query).all(...params);
    res.json({ success: true, holidays });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/holidays
 * Adds a holiday (or date range) to the academy calendar
 */
academyRouter.post('/holidays', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    const {
      holiday_date,
      start_date,
      end_date,
      name,
      branch_id,
      is_paid = 1,
      category = 'public',
      is_closed = 1,
      is_recurring = 0,
      description,
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Holiday name is required' });
    }

    // Support single holiday_date OR start_date & end_date range
    const dates = [];
    let normEndDate = null;
    if (start_date && end_date) {
      const normStart = normalizeDate(start_date, 'start_date');
      normEndDate = normalizeDate(end_date, 'end_date');
      if (DateUtils.compareDates(normStart, normEndDate) > 0) {
        return res.status(400).json({ success: false, error: 'End Date cannot be before Start Date' });
      }
      dates.push(...DateUtils.getDateRange(normStart, normEndDate));
    } else if (holiday_date) {
      dates.push(normalizeDate(holiday_date, 'holiday_date'));
      if (end_date) {
        normEndDate = normalizeDate(end_date, 'end_date');
      }
    } else {
      return res.status(400).json({ success: false, error: 'holiday_date or start_date & end_date are required' });
    }

    const ins = db.prepare(`
      INSERT INTO academy_holidays (
        academy_id, branch_id, holiday_date, end_date, name, category,
        is_paid, is_closed, is_recurring, status, description, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)
    `);

    let lastId = null;
    let addedCount = 0;
    const insertMany = db.transaction((dateList) => {
      for (const d of dateList) {
        // Prevent accidental duplicate holidays on the same date for the same branch/academy
        const exists = db.prepare(`
          SELECT id FROM academy_holidays
          WHERE academy_id = ? AND (branch_id = ? OR (branch_id IS NULL AND ? IS NULL)) AND holiday_date = ? AND name = ?
        `).get(req.academy.id, branch_id || null, branch_id || null, d, name.trim());

        if (!exists) {
          const result = ins.run(
            req.academy.id,
            branch_id || null,
            d,
            normEndDate || null,
            name.trim(),
            category || 'public',
            is_paid ? 1 : 0,
            is_closed !== undefined ? (is_closed ? 1 : 0) : 1,
            is_recurring ? 1 : 0,
            description || null,
            req.user.userId
          );
          lastId = result.lastInsertRowid;
          addedCount++;
        }
      }
    });

    insertMany(dates);

    res.status(201).json({
      success: true,
      message: addedCount > 1
        ? `Added ${addedCount} holiday days for '${name.trim()}'`
        : `Holiday '${name.trim()}' added successfully`,
      holidayId: lastId,
      daysCount: addedCount,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/holidays/populate-recurring
 * Generates dated holiday records for a target year from configured recurring holidays
 */
academyRouter.post('/holidays/populate-recurring', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    const targetYear = Number(req.body.target_year || new Date().getFullYear());
    const recurringHolidays = db.prepare(`
      SELECT * FROM academy_holidays
      WHERE academy_id = ? AND is_recurring = 1
    `).all(req.academy.id);

    let generatedCount = 0;
    const ins = db.prepare(`
      INSERT INTO academy_holidays (
        academy_id, branch_id, holiday_date, end_date, name, category,
        is_paid, is_closed, is_recurring, status, description, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'approved', ?, ?)
    `);

    db.transaction(() => {
      for (const h of recurringHolidays) {
        const origDate = h.holiday_date;
        const mmdd = origDate.slice(5);
        const newDate = `${targetYear}-${mmdd}`;

        let newEndDate = null;
        if (h.end_date) {
          const endMmdd = h.end_date.slice(5);
          newEndDate = `${targetYear}-${endMmdd}`;
        }

        const exists = db.prepare(`
          SELECT id FROM academy_holidays
          WHERE academy_id = ? AND holiday_date = ? AND name = ?
        `).get(req.academy.id, newDate, h.name);

        if (!exists) {
          ins.run(
            req.academy.id,
            h.branch_id || null,
            newDate,
            newEndDate,
            h.name,
            h.category || 'public',
            h.is_paid !== undefined ? h.is_paid : 1,
            h.is_closed !== undefined ? h.is_closed : 1,
            h.description || null,
            req.user.userId
          );
          generatedCount++;
        }
      }
    })();

    res.json({
      success: true,
      message: `Generated ${generatedCount} recurring holidays for year ${targetYear}`,
      targetYear,
      generatedCount
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/holidays/batch
 * Batch populates standard or multiple holidays in one transaction
 */
academyRouter.post('/holidays/batch', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    const { holidays } = req.body;
    if (!Array.isArray(holidays) || holidays.length === 0) {
      return res.status(400).json({ success: false, error: 'Array of holidays is required' });
    }

    const ins = db.prepare(`
      INSERT INTO academy_holidays (
        academy_id, branch_id, holiday_date, end_date, name, category,
        is_paid, is_closed, is_recurring, status, description, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)
    `);

    let count = 0;
    const insertBatch = db.transaction((list) => {
      for (const h of list) {
        if (!h.holiday_date || !h.name) continue;
        const branchVal = h.branch_id || null;
        const exists = db.prepare(`
          SELECT id FROM academy_holidays 
          WHERE academy_id = ? AND holiday_date = ? AND name = ?
        `).get(req.academy.id, h.holiday_date, h.name.trim());

        if (!exists) {
          ins.run(
            req.academy.id,
            branchVal,
            h.holiday_date,
            h.end_date || null,
            h.name.trim(),
            h.category || 'public',
            h.is_paid !== undefined ? (h.is_paid ? 1 : 0) : 1,
            h.is_closed !== undefined ? (h.is_closed ? 1 : 0) : 1,
            h.is_recurring ? 1 : 0,
            h.description || null,
            req.user.userId
          );
          count++;
        }
      }
    });

    insertBatch(holidays);

    res.json({
      success: true,
      message: `Successfully populated ${count} holiday(s)`,
      count
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/holidays/:id
 * Updates an existing holiday
 */
academyRouter.put('/holidays/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    const {
      holiday_date,
      end_date,
      name,
      branch_id,
      is_paid,
      category,
      is_closed,
      is_recurring,
      description
    } = req.body;

    db.prepare(`
      UPDATE academy_holidays 
      SET holiday_date = COALESCE(?, holiday_date),
          end_date = COALESCE(?, end_date),
          name = COALESCE(?, name),
          branch_id = ?,
          is_paid = COALESCE(?, is_paid),
          category = COALESCE(?, category),
          is_closed = COALESCE(?, is_closed),
          is_recurring = COALESCE(?, is_recurring),
          description = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND academy_id = ?
    `).run(
      holiday_date ? normalizeDate(holiday_date, 'holiday_date') : null,
      end_date ? normalizeDate(end_date, 'end_date') : null,
      name ? name.trim() : null,
      branch_id !== undefined ? (branch_id || null) : null,
      is_paid !== undefined ? (is_paid ? 1 : 0) : null,
      category || null,
      is_closed !== undefined ? (is_closed ? 1 : 0) : null,
      is_recurring !== undefined ? (is_recurring ? 1 : 0) : null,
      description !== undefined ? description : null,
      Number(req.params.id),
      req.academy.id
    );

    res.json({ success: true, message: 'Holiday updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/holidays/:id
 * Removes a holiday from the academy calendar
 */
academyRouter.delete('/holidays/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    if (!req.user.isSuperAdmin && req.user.role !== 'academy_admin') {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin privileges required.' });
    }

    db.prepare('DELETE FROM academy_holidays WHERE id = ? AND academy_id = ?').run(Number(req.params.id), req.academy.id);
    res.json({ success: true, message: 'Holiday removed successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// OVERTIME & APPROVAL WORKFLOW
// ==========================================

/**
 * POST /api/academy/overtime/requests
 * Submits an overtime event (auto-approved <= threshold, pending > threshold)
 */
academyRouter.post('/overtime/requests', (req, res) => {
  try {
    const db = req.tenantDb;
    const {
      branch_id,
      user_id,
      session_id,
      date,
      scheduled_start_time,
      scheduled_end_time,
      actual_start_time,
      actual_end_time,
      overtime_minutes,
      reason,
    } = req.body;

    const targetUserId = user_id ? Number(user_id) : req.user.userId;

    const result = OvertimeService.recordOvertime(db, {
      academyId: req.academy.id,
      branchId: branch_id ? Number(branch_id) : null,
      userId: targetUserId,
      sessionId: session_id ? Number(session_id) : null,
      date: date || new Date().toISOString().split('T')[0],
      scheduledStartTime: scheduled_start_time,
      scheduledEndTime: scheduled_end_time,
      actualStartTime: actual_start_time,
      actualEndTime: actual_end_time,
      overtimeMinutes: overtime_minutes !== undefined ? Number(overtime_minutes) : null,
      reason,
      requestedBy: req.user.userId,
    });

    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/overtime/requests
 * Lists overtime requests with role-based filtering
 */
academyRouter.get('/overtime/requests', (req, res) => {
  try {
    const db = req.tenantDb;
    const { branch_id, status, year_month, user_id } = req.query;

    let targetUserId = null;
    if (req.user.role === 'coach') {
      targetUserId = req.user.userId;
    } else if (user_id) {
      targetUserId = Number(user_id);
    }

    const requests = OvertimeService.getOvertimeRequests(db, {
      academyId: req.academy.id,
      userId: targetUserId,
      branchId: branch_id ? Number(branch_id) : null,
      status: status || null,
      yearMonth: year_month || null,
    });

    res.json({ success: true, requests });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/overtime/requests/:id
 * Approves or rejects overtime request (branch admin or academy admin)
 */
academyRouter.put('/overtime/requests/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const requestId = Number(req.params.id);
    const { status, reviewer_notes } = req.body;

    // Check authority: must be academy_admin, branch_admin, or super_admin
    const allowedRoles = ['academy_admin', 'branch_admin', 'super_admin'];
    if (!allowedRoles.includes(req.user.role) && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Unauthorized: Only authorized branch or academy admins may approve overtime.' });
    }

    const result = OvertimeService.reviewOvertime(db, requestId, {
      status,
      reviewerId: req.user.userId,
      reviewerNotes: reviewer_notes || null,
      academyId: req.academy.id,
    });

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// UNIFIED APPROVALS INBOX
// ==========================================

/**
 * GET /api/academy/approvals
 * Returns pending attendance corrections and pending overtime requests for admins
 */
academyRouter.get('/approvals', (req, res) => {
  try {
    const db = req.tenantDb;

    const pendingCorrections = db.prepare(`
      SELECT ac.*, b.name as batch_name, s.first_name, s.last_name, u.name as requester_name
      FROM attendance_corrections ac
      JOIN batches b ON ac.batch_id = b.id
      LEFT JOIN students s ON ac.student_id = s.id
      JOIN users u ON ac.requested_by = u.id
      WHERE ac.status = 'pending'
      ORDER BY ac.created_at DESC
    `).all();

    const pendingOvertime = db.prepare(`
      SELECT o.*, u.name as employee_name, u.email as employee_email, u.role as employee_role,
             b.name as branch_name
      FROM overtime_requests o
      JOIN users u ON o.user_id = u.id
      LEFT JOIN branches b ON o.branch_id = b.id
      WHERE o.academy_id = ? AND o.status = 'pending'
      ORDER BY o.created_at DESC
    `).all(req.academy.id);

    res.json({
      success: true,
      pendingCorrections,
      pendingOvertime,
      totalPending: pendingCorrections.length + pendingOvertime.length,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/approvals/approve-all
 * Automatically approves all pending attendance corrections, overtime requests, fee pauses, leaves, etc.
 */
academyRouter.post('/approvals/approve-all', (req, res) => {
  try {
    const db = req.tenantDb;
    const userId = req.user.userId || 1;
    const results = AutoApprovalService.autoApproveAcademy(db, req.academy.id, userId);

    res.json({
      success: true,
      message: `Auto-approved ${results.totalApproved} pending items successfully!`,
      results,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// ACADEMY SETTINGS & LOGO BRANDING
// ==========================================

const uploadLogoMiddleware = StorageService.getLogoUploadMiddleware().single('logo');

/**
 * GET /api/academy/settings/profile
 * Returns academy profile, branding info, and current logo_url
 */
academyRouter.get('/settings/profile', (req, res) => {
  try {
    const centralDb = getCentralDb();
    const academy = centralDb.prepare(`
      SELECT id, name, slug, logo_url, contact_email, contact_phone,
             address, city, country, plan, status, created_at,
             is_gst_registered, gst_number, gst_rate, legal_business_name,
             hsn_sac_code, gst_state_code
      FROM academies WHERE id = ?
    `).get(req.academy.id);

    const tenantDb = req.tenantDb;
    const tenantSettings = {};
    try {
      const rows = tenantDb.prepare('SELECT key, value FROM tenant_settings').all();
      for (const r of rows) {
        tenantSettings[r.key] = r.value;
      }
    } catch (e) { }

    const logo_url = tenantSettings.logo_url || (academy && academy.logo_url) || null;
    const profileData = {
      ...academy,
      logo_url,
    };

    res.json({
      success: true,
      profile: profileData,
      academy: profileData,
      tenantSettings,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/settings/logo
 * Uploads academy logo to storage/academies/{id}/{YYYY-MM-DD}/academy_logo_{id}_{timestamp}.{ext}
 */
academyRouter.post('/settings/logo', (req, res) => {
  if (req.user.role !== 'academy_admin' && !req.user.isSuperAdmin) {
    return res.status(403).json({ success: false, error: 'Only Academy Admins can update the academy logo.' });
  }

  uploadLogoMiddleware(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No logo image file was uploaded.' });
    }

    try {
      const today = new Date().toISOString().slice(0, 10);
      const publicUrl = `/storage/academies/${req.academy.id}/${today}/${req.file.filename}`;

      // 1. Update central DB
      const centralDb = getCentralDb();
      centralDb.prepare('UPDATE academies SET logo_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(publicUrl, req.academy.id);

      // 2. Update tenant DB settings
      const tenantDb = req.tenantDb;
      tenantDb.prepare(`
        INSERT INTO tenant_settings (key, value, updated_at)
        VALUES ('logo_url', ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `).run(publicUrl);

      // 3. Audit log
      tenantDb.prepare(`
        INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
        VALUES (?, ?, ?, 'UPDATE_LOGO', 'academies', ?, ?)
      `).run(
        req.user.userId,
        req.user.name,
        req.user.role,
        `Uploaded academy logo: ${req.file.filename}`,
        req.ip
      );

      res.json({
        success: true,
        message: 'Academy logo updated successfully!',
        logo_url: publicUrl,
        filename: req.file.filename,
      });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
});

/**
 * DELETE /api/academy/settings/logo
 * Removes academy logo from central & tenant settings
 */
academyRouter.delete('/settings/logo', (req, res) => {
  try {
    if (req.user.role !== 'academy_admin' && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Only Academy Admins can remove the academy logo.' });
    }

    const centralDb = getCentralDb();
    centralDb.prepare('UPDATE academies SET logo_url = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(req.academy.id);

    const tenantDb = req.tenantDb;
    tenantDb.prepare("DELETE FROM tenant_settings WHERE key = 'logo_url'").run();

    tenantDb.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
      VALUES (?, ?, ?, 'REMOVE_LOGO', 'academies', 'Removed academy logo', ?)
    `).run(
      req.user.userId,
      req.user.name,
      req.user.role,
      req.ip
    );

    res.json({
      success: true,
      message: 'Academy logo removed successfully.',
      logo_url: null,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/settings/profile
 * Updates academy contact info and legal business profile
 */
academyRouter.put('/settings/profile', (req, res) => {
  try {
    if (req.user.role !== 'academy_admin' && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Only Academy Admins can update academy profile settings.' });
    }

    const {
      name,
      contact_email,
      contact_phone,
      address,
      city,
      country,
      legal_business_name,
      gst_number,
      gst_rate,
      hsn_sac_code,
      gst_state_code,
      is_gst_registered,
    } = req.body;

    const trimmedName = name ? name.trim() : null;
    const trimmedEmail = contact_email ? contact_email.trim() : null;
    const trimmedPhone = contact_phone ? contact_phone.trim() : null;
    const trimmedAddress = address !== undefined ? (address ? address.trim() : '') : null;
    const trimmedCity = city ? city.trim() : null;
    const trimmedCountry = country ? country.trim() : 'India';
    const trimmedLegalName = legal_business_name !== undefined ? (legal_business_name ? legal_business_name.trim() : '') : null;
    const trimmedGst = gst_number !== undefined ? (gst_number ? gst_number.trim().toUpperCase() : '') : null;
    const parsedGstRate = gst_rate !== undefined ? Number(gst_rate) : null;
    const trimmedHsn = hsn_sac_code !== undefined ? (hsn_sac_code ? hsn_sac_code.trim() : '999293') : null;
    const parsedIsGst = is_gst_registered !== undefined ? (is_gst_registered ? 1 : 0) : (trimmedGst && trimmedGst.length >= 15 ? 1 : 0);

    const centralDb = getCentralDb();
    centralDb.prepare(`
      UPDATE academies SET
        name = COALESCE(?, name),
        contact_email = COALESCE(?, contact_email),
        contact_phone = COALESCE(?, contact_phone),
        address = COALESCE(?, address),
        city = COALESCE(?, city),
        country = COALESCE(?, country),
        legal_business_name = COALESCE(?, legal_business_name),
        gst_number = COALESCE(?, gst_number),
        gst_rate = COALESCE(?, gst_rate),
        hsn_sac_code = COALESCE(?, hsn_sac_code),
        gst_state_code = COALESCE(?, gst_state_code),
        is_gst_registered = COALESCE(?, is_gst_registered),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      trimmedName,
      trimmedEmail,
      trimmedPhone,
      trimmedAddress,
      trimmedCity,
      trimmedCountry,
      trimmedLegalName,
      trimmedGst,
      parsedGstRate,
      trimmedHsn,
      gst_state_code ? gst_state_code.trim() : null,
      parsedIsGst,
      req.academy.id
    );

    // Sync into tenant_settings for tenant-level queries
    const tenantDb = req.tenantDb;
    const settingsToSync = {
      academy_name: trimmedName,
      contact_email: trimmedEmail,
      contact_phone: trimmedPhone,
      address: trimmedAddress,
      city: trimmedCity,
      legal_business_name: trimmedLegalName,
      gst_number: trimmedGst,
      gst_rate: parsedGstRate !== null ? String(parsedGstRate) : null,
      hsn_sac_code: trimmedHsn,
      is_gst_registered: String(parsedIsGst),
    };
    for (const [k, v] of Object.entries(settingsToSync)) {
      if (v !== null && v !== undefined) {
        tenantDb.prepare(`
          INSERT INTO tenant_settings (key, value, updated_at)
          VALUES (?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
        `).run(k, String(v));
      }
    }

    const updatedAcademy = centralDb.prepare(`
      SELECT id, name, slug, logo_url, contact_email, contact_phone,
             address, city, country, plan, status, created_at,
             is_gst_registered, gst_number, gst_rate, legal_business_name,
             hsn_sac_code, gst_state_code
      FROM academies WHERE id = ?
    `).get(req.academy.id);

    res.json({
      success: true,
      message: 'Academy profile updated successfully!',
      profile: updatedAcademy,
      academy: updatedAcademy,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// ACADEMY POLICY SETTINGS
// ==========================================

/**
 * GET /api/academy/settings/policy
 */
academyRouter.get('/settings/policy', (req, res) => {
  try {
    const db = req.tenantDb;
    const userRole = req.user.role;
    const userPerms = req.user.permissions || [];
    if (userRole !== 'academy_admin' && !req.user.isSuperAdmin && !userPerms.includes('view_academy_settings') && !userPerms.includes('all')) {
      return res.status(403).json({ success: false, error: 'Unauthorized to view academy policy settings.' });
    }

    const policy = OvertimeService.getAcademyPolicy(db, req.academy.id);
    res.json({ success: true, policy });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/settings/policy
 */
academyRouter.put('/settings/policy', (req, res) => {
  try {
    const db = req.tenantDb;
    const userRole = req.user.role;
    const userPerms = req.user.permissions || [];
    if (userRole !== 'academy_admin' && !req.user.isSuperAdmin && !userPerms.includes('edit_academy_settings') && !userPerms.includes('all')) {
      return res.status(403).json({ success: false, error: 'Only Academy Admins may update policy settings.' });
    }

    let {
      attendance_cutoff_days,
      cutoff_days,
      overtime_threshold_minutes,
      ot_threshold_minutes,
      statement_visibility_day,
      statement_release_day,
      expected_payday,
      payday_day,
      overtime_compensation_mode,
      ot_rate_type,
      timezone,
      allow_future_attendance,
      default_color_theme,
      default_salary_divisor,
      monthly_salary_divisor,
      custom_divisor_value,
      paid_leave_policy,
      short_attendance_policy,
      fee_grace_period_days,
      allow_fee_pauses,
      default_currency,
      standard_shift_hours,
      late_attendance_threshold_mins,
      checkin_window_before_mins,
      checkin_window_after_mins,
      allow_wrong_batch_checkin,
      auto_approve_corrections,
      allow_student_portal_leaves,
      reset_to_defaults,
    } = req.body;

    // Support parameter aliases
    if (attendance_cutoff_days === undefined && cutoff_days !== undefined) attendance_cutoff_days = cutoff_days;
    if (overtime_threshold_minutes === undefined && ot_threshold_minutes !== undefined) overtime_threshold_minutes = ot_threshold_minutes;
    if (statement_visibility_day === undefined && statement_release_day !== undefined) statement_visibility_day = statement_release_day;
    if (expected_payday === undefined && payday_day !== undefined) expected_payday = payday_day;
    if (overtime_compensation_mode === undefined && ot_rate_type !== undefined) {
      overtime_compensation_mode = ot_rate_type === 'time_and_a_half' ? 'overtime_rate' : (ot_rate_type === 'standard' ? 'standard_rate' : ot_rate_type);
    }

    const previousPolicy = OvertimeService.getAcademyPolicy(db, req.academy.id);

    // If reset requested
    if (reset_to_defaults) {
      db.prepare(`
        INSERT INTO academy_policy_settings (
          academy_id, attendance_cutoff_days, overtime_threshold_minutes,
          statement_visibility_day, expected_payday, overtime_compensation_mode,
          timezone, allow_future_attendance, default_color_theme,
          default_salary_divisor, custom_divisor_value, paid_leave_policy, short_attendance_policy,
          fee_grace_period_days, allow_fee_pauses, default_currency, standard_shift_hours,
          late_attendance_threshold_mins, checkin_window_before_mins, checkin_window_after_mins,
          allow_wrong_batch_checkin, auto_approve_corrections, allow_student_portal_leaves, updated_at
        ) VALUES (?, 2, 30, 25, 1, 'standard_rate', 'Asia/Kolkata', 0, 'blue', 'actual_scheduled_minutes', NULL, 'credit_scheduled_minutes', 'deduct_proportionate_minutes', 7, 1, 'INR', 8.0, 15, 30, 60, 0, 0, 1, CURRENT_TIMESTAMP)
        ON CONFLICT(academy_id) DO UPDATE SET
          attendance_cutoff_days = 2,
          overtime_threshold_minutes = 30,
          statement_visibility_day = 25,
          expected_payday = 1,
          overtime_compensation_mode = 'standard_rate',
          timezone = 'Asia/Kolkata',
          allow_future_attendance = 0,
          default_color_theme = 'blue',
          default_salary_divisor = 'actual_scheduled_minutes',
          custom_divisor_value = NULL,
          paid_leave_policy = 'credit_scheduled_minutes',
          short_attendance_policy = 'deduct_proportionate_minutes',
          fee_grace_period_days = 7,
          allow_fee_pauses = 1,
          default_currency = 'INR',
          standard_shift_hours = 8.0,
          late_attendance_threshold_mins = 15,
          checkin_window_before_mins = 30,
          checkin_window_after_mins = 60,
          allow_wrong_batch_checkin = 0,
          auto_approve_corrections = 0,
          allow_student_portal_leaves = 1,
          updated_at = CURRENT_TIMESTAMP
      `).run(req.academy.id);

      const resetPolicy = OvertimeService.getAcademyPolicy(db, req.academy.id);

      try {
        db.prepare(`
          INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details, ip_address, created_at)
          VALUES (?, ?, ?, 'RESET_POLICY_SETTINGS', 'academy_policy_settings', ?, ?, ?, CURRENT_TIMESTAMP)
        `).run(
          req.user.id || req.user.userId || 1,
          req.user.name || 'Administrator',
          req.user.role || 'academy_admin',
          req.academy.id,
          JSON.stringify({ previous: previousPolicy, action: 'RESET_TO_DEFAULTS' }),
          req.ip || '::1'
        );
      } catch (_) { }

      return res.json({ success: true, message: 'Policy settings reset to system recommended defaults', policy: resetPolicy });
    }

    // Input Validation
    if (attendance_cutoff_days !== undefined && attendance_cutoff_days !== null) {
      const days = Number(attendance_cutoff_days);
      if (isNaN(days) || !Number.isInteger(days) || days < 0 || days > 14) {
        return res.status(400).json({ success: false, error: 'attendance_cutoff_days must be an integer between 0 and 14 days.' });
      }
    }

    if (overtime_threshold_minutes !== undefined && overtime_threshold_minutes !== null) {
      const ot = Number(overtime_threshold_minutes);
      if (isNaN(ot) || !Number.isInteger(ot) || ot < 5 || ot > 240) {
        return res.status(400).json({ success: false, error: 'overtime_threshold_minutes must be an integer between 5 and 240 minutes.' });
      }
    }

    if (statement_visibility_day !== undefined && statement_visibility_day !== null) {
      const vis = Number(statement_visibility_day);
      if (isNaN(vis) || !Number.isInteger(vis) || vis < 1 || vis > 31) {
        return res.status(400).json({ success: false, error: 'statement_visibility_day must be an integer between 1 and 31.' });
      }
    }

    if (expected_payday !== undefined && expected_payday !== null) {
      const pay = Number(expected_payday);
      if (isNaN(pay) || !Number.isInteger(pay) || pay < 1 || pay > 31) {
        return res.status(400).json({ success: false, error: 'expected_payday must be an integer between 1 and 31.' });
      }
    }

    const validOtModes = ['standard_rate', 'overtime_rate', 'none'];
    if (overtime_compensation_mode && !validOtModes.includes(overtime_compensation_mode)) {
      return res.status(400).json({ success: false, error: `Invalid overtime_compensation_mode: ${overtime_compensation_mode}. Allowed: ${validOtModes.join(', ')}` });
    }

    if (timezone) {
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: timezone });
      } catch (_) {
        return res.status(400).json({ success: false, error: `Invalid timezone identifier: '${timezone}'. Must be a valid IANA timezone (e.g. 'Asia/Kolkata', 'UTC').` });
      }
    }

    const resolvedDivisor = default_salary_divisor || monthly_salary_divisor || undefined;
    const validDivisors = [
      'actual_scheduled_minutes',
      'actual_scheduled_days',
      'working_days',
      'fixed_26',
      'calendar_days',
      'custom',
      'academy_defined'
    ];
    if (resolvedDivisor && !validDivisors.includes(resolvedDivisor)) {
      return res.status(400).json({ success: false, error: `Invalid default_salary_divisor: ${resolvedDivisor}. Allowed: ${validDivisors.join(', ')}` });
    }

    if ((resolvedDivisor === 'custom' || resolvedDivisor === 'academy_defined')) {
      const customVal = Number(custom_divisor_value);
      if (isNaN(customVal) || customVal <= 0 || customVal > 365) {
        return res.status(400).json({ success: false, error: 'custom_divisor_value must be a positive number between 1 and 365 when custom divisor is selected.' });
      }
    }

    const validPaidLeave = ['credit_scheduled_minutes', 'employee_policy'];
    if (paid_leave_policy && !validPaidLeave.includes(paid_leave_policy)) {
      return res.status(400).json({ success: false, error: `Invalid paid_leave_policy: ${paid_leave_policy}. Allowed: ${validPaidLeave.join(', ')}` });
    }

    const validShortAttendance = ['deduct_proportionate_minutes', 'daily_deduction', 'employee_policy'];
    if (short_attendance_policy && !validShortAttendance.includes(short_attendance_policy)) {
      return res.status(400).json({ success: false, error: `Invalid short_attendance_policy: ${short_attendance_policy}. Allowed: ${validShortAttendance.join(', ')}` });
    }

    const validThemes = ['blue', 'emerald', 'amber', 'rose', 'purple', 'cyan', 'orange', 'slate'];
    if (default_color_theme && !validThemes.includes(default_color_theme)) {
      return res.status(400).json({ success: false, error: `Invalid default_color_theme: ${default_color_theme}. Allowed: ${validThemes.join(', ')}` });
    }

    if (fee_grace_period_days !== undefined && fee_grace_period_days !== null) {
      const fg = Number(fee_grace_period_days);
      if (isNaN(fg) || fg < 0 || fg > 90) {
        return res.status(400).json({ success: false, error: 'fee_grace_period_days must be between 0 and 90 days.' });
      }
    }

    if (standard_shift_hours !== undefined && standard_shift_hours !== null) {
      const sh = Number(standard_shift_hours);
      if (isNaN(sh) || sh < 1 || sh > 24) {
        return res.status(400).json({ success: false, error: 'standard_shift_hours must be between 1 and 24 hours.' });
      }
    }

    if (late_attendance_threshold_mins !== undefined && late_attendance_threshold_mins !== null) {
      const lm = Number(late_attendance_threshold_mins);
      if (isNaN(lm) || lm < 0 || lm > 180) {
        return res.status(400).json({ success: false, error: 'late_attendance_threshold_mins must be between 0 and 180 minutes.' });
      }
    }

    if (checkin_window_before_mins !== undefined && checkin_window_before_mins !== null) {
      const wb = Number(checkin_window_before_mins);
      if (isNaN(wb) || wb < 0 || wb > 180) {
        return res.status(400).json({ success: false, error: 'checkin_window_before_mins must be between 0 and 180 minutes.' });
      }
    }

    if (checkin_window_after_mins !== undefined && checkin_window_after_mins !== null) {
      const wa = Number(checkin_window_after_mins);
      if (isNaN(wa) || wa < 0 || wa > 240) {
        return res.status(400).json({ success: false, error: 'checkin_window_after_mins must be between 0 and 240 minutes.' });
      }
    }

    db.prepare(`
      INSERT INTO academy_policy_settings (
        academy_id, attendance_cutoff_days, overtime_threshold_minutes,
        statement_visibility_day, expected_payday, overtime_compensation_mode,
        timezone, allow_future_attendance, default_color_theme,
        default_salary_divisor, custom_divisor_value, paid_leave_policy, short_attendance_policy,
        fee_grace_period_days, allow_fee_pauses, default_currency, standard_shift_hours,
        late_attendance_threshold_mins, checkin_window_before_mins, checkin_window_after_mins,
        allow_wrong_batch_checkin, auto_approve_corrections, allow_student_portal_leaves, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(academy_id) DO UPDATE SET
        attendance_cutoff_days = COALESCE(excluded.attendance_cutoff_days, attendance_cutoff_days),
        overtime_threshold_minutes = COALESCE(excluded.overtime_threshold_minutes, overtime_threshold_minutes),
        statement_visibility_day = COALESCE(excluded.statement_visibility_day, statement_visibility_day),
        expected_payday = COALESCE(excluded.expected_payday, expected_payday),
        overtime_compensation_mode = COALESCE(excluded.overtime_compensation_mode, overtime_compensation_mode),
        timezone = COALESCE(excluded.timezone, timezone),
        allow_future_attendance = COALESCE(excluded.allow_future_attendance, allow_future_attendance),
        default_color_theme = COALESCE(excluded.default_color_theme, default_color_theme),
        default_salary_divisor = COALESCE(excluded.default_salary_divisor, default_salary_divisor),
        custom_divisor_value = COALESCE(excluded.custom_divisor_value, custom_divisor_value),
        paid_leave_policy = COALESCE(excluded.paid_leave_policy, paid_leave_policy),
        short_attendance_policy = COALESCE(excluded.short_attendance_policy, short_attendance_policy),
        fee_grace_period_days = COALESCE(excluded.fee_grace_period_days, fee_grace_period_days),
        allow_fee_pauses = COALESCE(excluded.allow_fee_pauses, allow_fee_pauses),
        default_currency = COALESCE(excluded.default_currency, default_currency),
        standard_shift_hours = COALESCE(excluded.standard_shift_hours, standard_shift_hours),
        late_attendance_threshold_mins = COALESCE(excluded.late_attendance_threshold_mins, late_attendance_threshold_mins),
        checkin_window_before_mins = COALESCE(excluded.checkin_window_before_mins, checkin_window_before_mins),
        checkin_window_after_mins = COALESCE(excluded.checkin_window_after_mins, checkin_window_after_mins),
        allow_wrong_batch_checkin = COALESCE(excluded.allow_wrong_batch_checkin, allow_wrong_batch_checkin),
        auto_approve_corrections = COALESCE(excluded.auto_approve_corrections, auto_approve_corrections),
        allow_student_portal_leaves = COALESCE(excluded.allow_student_portal_leaves, allow_student_portal_leaves),
        updated_at = CURRENT_TIMESTAMP
    `).run(
      req.academy.id,
      attendance_cutoff_days !== undefined && attendance_cutoff_days !== null ? Number(attendance_cutoff_days) : 2,
      overtime_threshold_minutes !== undefined && overtime_threshold_minutes !== null ? Number(overtime_threshold_minutes) : 30,
      statement_visibility_day !== undefined && statement_visibility_day !== null ? Number(statement_visibility_day) : 25,
      expected_payday !== undefined && expected_payday !== null ? Number(expected_payday) : 1,
      overtime_compensation_mode || 'standard_rate',
      timezone || 'Asia/Kolkata',
      allow_future_attendance !== undefined && allow_future_attendance !== null ? (allow_future_attendance ? 1 : 0) : 0,
      default_color_theme || 'blue',
      resolvedDivisor || 'actual_scheduled_minutes',
      custom_divisor_value !== undefined && custom_divisor_value !== null ? Number(custom_divisor_value) : null,
      paid_leave_policy || 'credit_scheduled_minutes',
      short_attendance_policy || 'deduct_proportionate_minutes',
      fee_grace_period_days !== undefined && fee_grace_period_days !== null ? Number(fee_grace_period_days) : 7,
      allow_fee_pauses !== undefined && allow_fee_pauses !== null ? (allow_fee_pauses ? 1 : 0) : 1,
      default_currency || 'INR',
      standard_shift_hours !== undefined && standard_shift_hours !== null ? Number(standard_shift_hours) : 8.0,
      late_attendance_threshold_mins !== undefined && late_attendance_threshold_mins !== null ? Number(late_attendance_threshold_mins) : 15,
      checkin_window_before_mins !== undefined && checkin_window_before_mins !== null ? Number(checkin_window_before_mins) : 30,
      checkin_window_after_mins !== undefined && checkin_window_after_mins !== null ? Number(checkin_window_after_mins) : 60,
      allow_wrong_batch_checkin !== undefined && allow_wrong_batch_checkin !== null ? (allow_wrong_batch_checkin ? 1 : 0) : 0,
      auto_approve_corrections !== undefined && auto_approve_corrections !== null ? (auto_approve_corrections ? 1 : 0) : 0,
      allow_student_portal_leaves !== undefined && allow_student_portal_leaves !== null ? (allow_student_portal_leaves ? 1 : 0) : 1
    );

    // Sync with smart attendance default settings if table exists
    try {
      db.prepare(`
        UPDATE smart_attendance_settings
        SET checkin_window_before_mins = COALESCE(?, checkin_window_before_mins),
            checkin_window_after_mins = COALESCE(?, checkin_window_after_mins),
            late_threshold_mins = COALESCE(?, late_threshold_mins),
            allow_wrong_batch_checkin = COALESCE(?, allow_wrong_batch_checkin),
            updated_at = CURRENT_TIMESTAMP
        WHERE academy_id = ? AND branch_id IS NULL
      `).run(
        checkin_window_before_mins !== undefined ? Number(checkin_window_before_mins) : null,
        checkin_window_after_mins !== undefined ? Number(checkin_window_after_mins) : null,
        late_attendance_threshold_mins !== undefined ? Number(late_attendance_threshold_mins) : null,
        allow_wrong_batch_checkin !== undefined ? (allow_wrong_batch_checkin ? 1 : 0) : null,
        req.academy.id
      );
    } catch (_) { }

    const updated = OvertimeService.getAcademyPolicy(db, req.academy.id);

    // Audit Log
    try {
      db.prepare(`
        INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details, ip_address, created_at)
        VALUES (?, ?, ?, 'UPDATE_POLICY_SETTINGS', 'academy_policy_settings', ?, ?, ?, CURRENT_TIMESTAMP)
      `).run(
        req.user.id || req.user.userId || 1,
        req.user.name || 'Administrator',
        req.user.role || 'academy_admin',
        req.academy.id,
        JSON.stringify({ previous: previousPolicy, updated }),
        req.ip || '::1'
      );
    } catch (_) { }

    res.json({ success: true, message: 'Academy policy settings updated successfully', policy: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// EVENTS & STUDENT PARTICIPATION
// ==========================================

/**
 * GET /api/academy/events
 */
academyRouter.get('/events', (req, res) => {
  try {
    const db = req.tenantDb;
    const { status, type, search, page, limit } = req.query;

    let baseQuery = `FROM events e WHERE e.academy_id = ?`;
    const params = [req.academy.id];

    if (status) {
      baseQuery += ` AND e.status = ?`;
      params.push(status);
    }
    if (type) {
      baseQuery += ` AND e.type = ?`;
      params.push(type);
    }
    if (search) {
      baseQuery += ` AND (e.title LIKE ? OR e.description LIKE ? OR e.venue LIKE ? OR e.location LIKE ?)`;
      const term = `%${search}%`;
      params.push(term, term, term, term);
    }

    const countRow = db.prepare(`SELECT COUNT(*) as total ${baseQuery}`).get(...params);
    const total = countRow ? countRow.total : 0;

    let selectQuery = `
      SELECT e.*,
             MAX(
               (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id),
               CASE 
                 WHEN e.manual_participants IS NOT NULL AND e.manual_participants != '' AND json_valid(e.manual_participants) 
                   THEN json_array_length(e.manual_participants)
                 ELSE 0
               END
             ) as total_invited,
             MAX(
               (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id),
               CASE 
                 WHEN e.manual_participants IS NOT NULL AND e.manual_participants != '' AND json_valid(e.manual_participants) 
                   THEN json_array_length(e.manual_participants)
                 ELSE 0
               END
             ) as participant_count,
             MAX(
               (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id),
               CASE 
                 WHEN e.manual_participants IS NOT NULL AND e.manual_participants != '' AND json_valid(e.manual_participants) 
                   THEN json_array_length(e.manual_participants)
                 ELSE 0
               END
             ) as invited_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.status = 'interested') as interested_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.status = 'not_interested') as not_interested_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.status = 'invited') as no_response_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.registration_status = 'confirmed') as confirmed_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.registration_status = 'pending') as pending_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.registration_status = 'rejected') as rejected_count,
             (SELECT COUNT(*) FROM event_participants ep WHERE ep.event_id = e.id AND ep.registration_status = 'waitlisted') as waitlisted_count
      ${baseQuery}
      ORDER BY e.event_date DESC, e.id DESC
    `;

    if (page || limit) {
      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.max(1, parseInt(limit) || 20);
      const offset = (p - 1) * l;
      selectQuery += ` LIMIT ? OFFSET ?`;
      const events = db.prepare(selectQuery).all(...params, l, offset);
      return res.json({
        success: true,
        events,
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      });
    } else {
      const events = db.prepare(selectQuery).all(...params);
      return res.json({ success: true, events, total, page: 1, limit: total, totalPages: 1 });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/events/candidates
 * Returns eligible students for manual selection across branches and batches
 */
academyRouter.get('/events/candidates', (req, res) => {
  try {
    const db = req.tenantDb;
    const academyId = req.academy ? req.academy.id : null;
    const candidates = db.prepare(`
      SELECT s.id, s.student_code, s.first_name, s.last_name,
             TRIM(s.first_name || ' ' || COALESCE(s.last_name, '')) as name,
             s.email, s.phone,
             b.name as branch_name, bt.name as batch_name
      FROM students s
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN student_batch_enrollments sbe ON sbe.student_id = s.id AND sbe.status = 'active'
      LEFT JOIN batches bt ON bt.id = sbe.batch_id
      WHERE s.status = 'active' AND (s.academy_id IS NULL OR s.academy_id = ?)
      ORDER BY s.first_name ASC
    `).all(academyId);

    res.json({ success: true, candidates });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/events
 */
academyRouter.post('/events', (req, res) => {
  try {
    const db = req.tenantDb;
    const result = EventService.createEvent(db, req.academy.id, req.body, req.user.userId);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/events/:id
 */
academyRouter.get('/events/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const result = EventService.getEventWithRoster(db, req.academy.id, eventId);

    if (!result) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/events/:id
 */
academyRouter.put('/events/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const result = EventService.updateEvent(db, req.academy.id, eventId, req.body, req.user.userId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/events/:id/publish
 */
academyRouter.post('/events/:id/publish', (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const result = EventService.publishEvent(db, req.academy.id, eventId, req.user.userId);
    res.json(result);
  } catch (err) {
    const statusCode = err.statusCode || (err.errors ? 422 : 400);
    res.status(statusCode).json({ success: false, error: err.message, errors: err.errors || [err.message] });
  }
});

/**
 * POST /api/academy/events/:id/cancel
 */
academyRouter.post('/events/:id/cancel', (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const reason = req.body.reason || req.body.cancellation_reason;
    const result = EventService.cancelEvent(db, req.academy.id, eventId, reason, req.user.userId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/events/:id/participants
 */
academyRouter.get('/events/:id/participants', (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const result = EventService.getEventWithRoster(db, req.academy.id, eventId);

    if (!result) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
/**
 * POST or PUT /api/academy/events/:id/participants/:participantId/status
 * Moderates student registration: confirmed (approved), rejected, waitlisted
 */
const handleParticipantStatusModeration = (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const participantId = Number(req.params.participantId);
    const status = req.body.registration_status || req.body.status;
    const reason = req.body.reason || req.body.notes;

    const result = EventService.moderateRegistration(
      db,
      req.academy.id,
      eventId,
      participantId,
      status,
      req.user.userId,
      reason
    );

    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
};

academyRouter.post('/events/:id/participants/:participantId/status', handleParticipantStatusModeration);
academyRouter.put('/events/:id/participants/:participantId/status', handleParticipantStatusModeration);
academyRouter.post('/dashboard/events/:id/participants/:participantId/status', handleParticipantStatusModeration);

/**
 * GET /api/academy/events/:id/export
 */
academyRouter.get('/events/:id/export', (req, res) => {
  try {
    const db = req.tenantDb;
    const eventId = Number(req.params.id);
    const csvContent = EventService.exportRosterCsv(db, req.academy.id, eventId);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="event_${eventId}_participants.csv"`);
    res.send(csvContent);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// ACADEMY SUBSCRIPTION & QUOTA USAGE (READ-ONLY FOR ACADEMY ADMIN)
// ==========================================

/**
 * GET /api/academy/quota-summary
 * Allows Academy Admin to view effective limits, current usage, and over-limit warnings
 */
academyRouter.get('/quota-summary', (req, res) => {
  try {
    const summary = QuotaService.getAcademyQuotaSummary(req.academy.id);
    res.json({ success: true, summary });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/permissions
 * Lists catalog of all available permissions grouped by category
 */
academyRouter.get('/permissions', (req, res) => {
  try {
    const permissionsCatalog = [
      {
        category: 'Batches & Schedules',
        icon: 'fa-layer-group',
        description: 'Class training batches, timings, and schedules',
        permissions: [
          { key: 'view_batches', label: 'View Batches', desc: 'View training schedules, times, and days of week' },
          { key: 'create_batches', label: 'Create Batches', desc: 'Schedule new training batches for branches' },
          { key: 'edit_batches', label: 'Edit Batches', desc: 'Modify batch times, capacities, and assigned coaches' },
          { key: 'delete_batches', label: 'Delete Batches', desc: 'Remove empty training batches' },
          { key: 'export_batches', label: 'Export Batches', desc: 'Download batch schedules and enrolled student rosters' },
          { key: 'import_batches', label: 'Import Batches', desc: 'Bulk upload batch schedules via CSV or Excel' },
          { key: 'download_batches_sample', label: 'Download Batch Sample CSV', desc: 'Download pre-formatted batch sample import template' },
        ],
      },
      {
        category: 'Branches & Locations',
        icon: 'fa-code-branch',
        description: 'Branch locations, dojos, training facilities and geofences',
        permissions: [
          { key: 'view_branches', label: 'View Branches', desc: 'Access list of branch locations and training facilities' },
          { key: 'create_branches', label: 'Create Branches', desc: 'Register new training branches and dojos' },
          { key: 'edit_branches', label: 'Edit Branches', desc: 'Modify branch facilities, GPS geofences, and contact info' },
          { key: 'delete_branches', label: 'Delete Branches', desc: 'Deactivate or remove branch locations' },
          { key: 'export_branches', label: 'Export Branches', desc: 'Download branch directory and operational data' },
          { key: 'import_branches', label: 'Import Branches', desc: 'Bulk import branches via CSV spreadsheet' },
          { key: 'download_branches_sample', label: 'Download Branch Sample CSV', desc: 'Download branch sample import template' },
          { key: 'manage_branches', label: 'Manage Branches [Legacy Alias]', desc: 'Full branch creation, update, and deletion capability' },
        ],
      },
      {
        category: 'Students & Admissions',
        icon: 'fa-graduation-cap',
        description: 'Student profiles, admissions, transfers, and roster imports/exports',
        permissions: [
          { key: 'view_students', label: 'View Students Directory', desc: 'Browse student records, profiles, and batches' },
          { key: 'create_students', label: 'Enroll New Students', desc: 'Add new student profiles to the academy' },
          { key: 'edit_students', label: 'Edit Student Details', desc: 'Update contact info, guardians, and medical notes' },
          { key: 'delete_students', label: 'Delete / Archive Students', desc: 'Remove or deactivate student records from the roster' },
          { key: 'transfer_students', label: 'Batch Transfers', desc: 'Transfer students between training batches and branches' },
          { key: 'export_students', label: 'Export Students', desc: 'Download full student directories and CSV/Excel rosters' },
          { key: 'import_students', label: 'Bulk Import Students', desc: 'Import student rosters via CSV or Excel spreadsheets' },
          { key: 'download_students_sample', label: 'Download Student Sample CSV', desc: 'Download student import template with branch/batch references' },
          { key: 'manage_students', label: 'Manage Students [Legacy Alias]', desc: 'Full student registration, update, and lifecycle management' },
        ],
      },
      {
        category: 'Coaches & Staff Management',
        icon: 'fa-user-ninja',
        description: 'Coach registry, staff onboarding, role assignment, and compensation',
        permissions: [
          { key: 'view_coaches', label: 'View Coaches & Staff', desc: 'View coach directories, assignments, and sports' },
          { key: 'create_coaches', label: 'Register New Staff', desc: 'Onboard coaches, instructors, and office staff' },
          { key: 'edit_coaches', label: 'Edit Staff Details', desc: 'Update coach specializations, bios, and staff profiles' },
          { key: 'delete_staff', label: 'Delete / Deactivate Staff', desc: 'Deactivate employee access and archive staff records' },
          { key: 'export_staff', label: 'Export Coaches & Staff', desc: 'Download staff directories and employee contact rosters' },
          { key: 'import_staff', label: 'Bulk Import Staff', desc: 'Import coach and staff records via CSV spreadsheet' },
          { key: 'download_staff_sample', label: 'Download Staff Sample CSV', desc: 'Download staff import template' },
          { key: 'assign_user_roles', label: 'Assign Staff Roles', desc: 'Change employee roles and custom permission overrides' },
          { key: 'manage_staff_payroll', label: 'Staff Compensation & Schedules', desc: 'Set employee salary schemes and work schedules' },
          { key: 'manage_coaches', label: 'Manage Coaches [Legacy Alias]', desc: 'Full coach and staff profile administration' },
        ],
      },
      {
        category: 'Class Attendance & Progression',
        icon: 'fa-clipboard-user',
        description: 'Daily class roll call, syllabus technique tracking, and late approvals',
        permissions: [
          { key: 'view_attendance', label: 'View Attendance', desc: 'Access daily and historical attendance registers' },
          { key: 'mark_attendance', label: 'Take Attendance / Roll Call', desc: 'Take roll call and tag practiced syllabus techniques' },
          { key: 'edit_attendance', label: 'Edit Past Attendance', desc: 'Update or correct past session attendance records' },
          { key: 'delete_attendance', label: 'Delete Attendance Sessions', desc: 'Remove erroneous attendance session logs' },
          { key: 'export_attendance', label: 'Export Attendance', desc: 'Export session attendance records to Excel via SheetJS' },
          { key: 'download_attendance_report', label: 'Download Attendance Reports', desc: 'Download monthly attendance summary reports' },
          { key: 'approve_late_attendance', label: 'Approve Beyond 2-Day Cutoff', desc: 'Authorize retroactive attendance correction requests' },
        ],
      },
      {
        category: 'Sports & Disciplines',
        icon: 'fa-medal',
        description: 'Athletic disciplines, karate programs, and sports configurations',
        permissions: [
          { key: 'view_sports', label: 'View Sports & Disciplines', desc: 'Browse available athletic sports programs' },
          { key: 'create_sports', label: 'Create Sports Disciplines', desc: 'Add new sports disciplines e.g. Karate, Taekwondo' },
          { key: 'edit_sports', label: 'Edit Sports Disciplines', desc: 'Modify sports descriptions, rules, and default categories' },
          { key: 'delete_sports', label: 'Delete Sports Disciplines', desc: 'Deactivate or delete unreferenced sports disciplines' },
          { key: 'export_sports', label: 'Export Sports Catalog', desc: 'Download sports catalog and configuration reports' },
          { key: 'import_sports', label: 'Bulk Import Sports', desc: 'Import multiple sports disciplines via CSV' },
          { key: 'download_sports_sample', label: 'Download Sports Sample CSV', desc: 'Download sports import template' },
          { key: 'manage_sports', label: 'Manage Sports [Legacy Alias]', desc: 'Full sports disciplines creation, edit, and deletion' },
        ],
      },
      {
        category: 'Sports Syllabus & Belt Grading',
        icon: 'fa-book-open-reader',
        description: 'Curriculum categories, technique progression, and belt evaluations',
        permissions: [
          { key: 'view_syllabus', label: 'View Curriculum', desc: 'Browse syllabus categories, techniques, and belts' },
          { key: 'create_syllabus', label: 'Create Syllabus Techniques', desc: 'Add new techniques, kata, kumite, and belt requirements' },
          { key: 'edit_syllabus', label: 'Edit Syllabus & Techniques', desc: 'Modify techniques, grading criteria, and descriptions' },
          { key: 'delete_syllabus', label: 'Delete Syllabus Items', desc: 'Remove syllabus categories or unassigned techniques' },
          { key: 'evaluate_progression', label: 'Belt Evaluations & Grading', desc: 'Promote students and issue belt level rank certificates' },
          { key: 'export_syllabus', label: 'Export Syllabus', desc: 'Download syllabus curriculum guides and technique lists' },
          { key: 'import_syllabus', label: 'Bulk Import Syllabus', desc: 'Import curriculum techniques via CSV/Excel' },
          { key: 'download_syllabus_sample', label: 'Download Syllabus Sample CSV', desc: 'Download syllabus curriculum import template' },
          { key: 'manage_syllabus', label: 'Manage Syllabus [Legacy Alias]', desc: 'Full syllabus and technique progression management' },
        ],
      },
      {
        category: 'Inquiries & Admission Leads',
        icon: 'fa-address-book',
        description: 'Prospective students, trial class bookings, and admission conversion',
        permissions: [
          { key: 'view_inquiries', label: 'View Inquiries', desc: 'Browse prospective students and admission leads' },
          { key: 'create_inquiries', label: 'Create Inquiries', desc: 'Log new prospective leads, inquiries, and follow-ups' },
          { key: 'edit_inquiries', label: 'Edit Inquiries', desc: 'Update lead status, follow-up notes, and guardian details' },
          { key: 'delete_inquiries', label: 'Delete / Archive Inquiries', desc: 'Remove invalid or spam inquiry records' },
          { key: 'convert_inquiries', label: 'Convert Inquiry to Admission', desc: 'Directly admit inquiry lead into student roster' },
          { key: 'export_inquiries', label: 'Export Inquiries', desc: 'Download lead pipeline reports to CSV/Excel' },
          { key: 'import_inquiries', label: 'Bulk Import Leads', desc: 'Import leads pipeline from marketing campaigns' },
          { key: 'download_inquiries_sample', label: 'Download Inquiries Sample CSV', desc: 'Download leads import template' },
          { key: 'manage_inquiries', label: 'Manage Inquiries [Legacy Alias]', desc: 'Full inquiry and leads pipeline management' },
        ],
      },
      {
        category: 'Fee Collection & Invoices',
        icon: 'fa-file-invoice-dollar',
        description: 'Fee structures, invoices, payment collection, receipts, and overrides',
        permissions: [
          { key: 'view_fees', label: 'View Fees & Invoices', desc: 'Inspect fee ledgers, balances, and collection history' },
          { key: 'collect_fees', label: 'Collect Fees & Payments', desc: 'Record payments, generate invoices, and print receipts' },
          { key: 'edit_fees', label: 'Edit Invoices & Structures', desc: 'Modify fee plans, invoices, and payment records' },
          { key: 'delete_fees', label: 'Void / Cancel Invoices', desc: 'Void unpaid invoices or reverse erroneous transactions' },
          { key: 'override_fees', label: 'Fee Overrides & Discounts', desc: 'Apply student-specific rate overrides and discount caps' },
          { key: 'pause_fees', label: 'Fee Pause Management', desc: 'Request or approve fee billing pauses' },
          { key: 'export_fees', label: 'Export Fees Ledger', desc: 'Export financial ledgers, balances, and collection reports' },
          { key: 'download_fee_receipts', label: 'Download Invoices & Receipts', desc: 'Download printable PDF tax invoices and receipts' },
        ],
      },
      {
        category: 'Staff Payroll & Overtime',
        icon: 'fa-money-check-dollar',
        description: 'Staff payroll dashboards, salary slips, overtime approvals, and payouts',
        permissions: [
          { key: 'view_payroll', label: 'Staff Payroll Dashboard', desc: 'View academy-wide payroll records and statements' },
          { key: 'view_my_salary', label: 'View Personal Salary', desc: 'Access personal monthly salary statements and payouts' },
          { key: 'calculate_payroll', label: 'Calculate Monthly Payroll', desc: 'Run attendance-backed multi-mode payroll calculations' },
          { key: 'finalize_payroll', label: 'Finalize Monthly Payroll', desc: 'Lock payroll periods and process disbursements' },
          { key: 'record_payroll_payment', label: 'Record Salary Disbursements', desc: 'Record employee payout transactions' },
          { key: 'approve_overtime', label: 'Approve Overtime (>30m)', desc: 'Review and approve coach overtime requests' },
          { key: 'export_payroll', label: 'Export Payroll Register', desc: 'Download monthly payroll registers and bank payout sheets' },
          { key: 'download_salary_slip', label: 'Download Salary Slips', desc: 'Download individual staff monthly pay slips' },
        ],
      },
      {
        category: 'Staff Leaves & Approvals',
        icon: 'fa-calendar-check',
        description: 'Staff leave applications, approval inbox, and absence records',
        permissions: [
          { key: 'view_leaves', label: 'View Leaves', desc: 'View coach and staff leave applications' },
          { key: 'apply_leave', label: 'Apply Personal Leave', desc: 'Submit leave requests for personal absence' },
          { key: 'edit_leaves', label: 'Edit Leave Requests', desc: 'Update leave dates, categories, or reasons' },
          { key: 'delete_leaves', label: 'Delete Leave Requests', desc: 'Cancel or remove personal/staff leave applications' },
          { key: 'manage_leaves', label: 'Approve / Reject Leaves', desc: 'Authorize or reject staff leave requests' },
          { key: 'export_leaves', label: 'Export Leaves Log', desc: 'Download leave summaries and absence tracking logs' },
        ],
      },
      {
        category: 'Staff Attendance & GPS Self-Punch',
        icon: 'fa-map-location-dot',
        description: 'GPS geofenced punch clock, mobile duty shifts, and location logs',
        permissions: [
          { key: 'punch_attendance', label: 'GPS Geofenced Punch In/Out', desc: 'Record duty shifts via mobile GPS location' },
          { key: 'view_my_punches', label: 'View Personal Punch Logs', desc: 'Inspect personal shift punch history' },
          { key: 'view_staff_punches', label: 'View All Staff Punches', desc: 'Supervise academy-wide staff duty timestamps' },
          { key: 'edit_punches', label: 'Manual Punch Corrections', desc: 'Adjust staff duty punch-in or punch-out times' },
          { key: 'export_punches', label: 'Export Punch Logs', desc: 'Export time card reports and GPS location logs' },
        ],
      },
      {
        category: 'Events & Tournaments',
        icon: 'fa-trophy',
        description: 'Tournaments, seminars, camps, registrations, and competitor rosters',
        permissions: [
          { key: 'view_events', label: 'View Events', desc: 'Browse upcoming tournaments, seminars, and camps' },
          { key: 'create_events', label: 'Create Events', desc: 'Create new tournaments, workshops, and belt tests' },
          { key: 'edit_events', label: 'Edit Events', desc: 'Update event schedules, eligibility rules, and venues' },
          { key: 'delete_events', label: 'Cancel / Delete Events', desc: 'Cancel upcoming events and notify attendees' },
          { key: 'approve_event_registrations', label: 'Moderate Participant Registrations', desc: 'Confirm, waitlist, or reject registrations' },
          { key: 'export_events', label: 'Export Event Rosters', desc: 'Export attendee rosters and tournament brackets' },
          { key: 'download_event_roster', label: 'Download Event Roster PDF/CSV', desc: 'Download attendance sheets for tournament day' },
          { key: 'manage_events', label: 'Manage Events [Legacy Alias]', desc: 'Full event creation, editing, and roster administration' },
        ],
      },
      {
        category: 'Holiday Calendar',
        icon: 'fa-calendar-days',
        description: 'Scheduled academy holidays, closures, and seasonal breaks',
        permissions: [
          { key: 'view_holidays', label: 'View Holidays', desc: 'Inspect academy scheduled holiday calendar' },
          { key: 'create_holidays', label: 'Add New Holidays', desc: 'Schedule holiday dates, festivals, and academy closures' },
          { key: 'edit_holidays', label: 'Edit Holidays', desc: 'Modify holiday dates, descriptions, and branch scopes' },
          { key: 'delete_holidays', label: 'Delete Holidays', desc: 'Remove scheduled holiday dates' },
          { key: 'export_holidays', label: 'Export Holiday Calendar', desc: 'Export annual holiday schedule to Excel or PDF' },
          { key: 'manage_holidays', label: 'Manage Holidays [Legacy Alias]', desc: 'Full holiday scheduling, editing, and deletion' },
        ],
      },
      {
        category: 'Facilities & Equipment',
        icon: 'fa-dumbbell',
        description: 'Sports courts, dojo training mats, athletic gear, and physical inventory',
        permissions: [
          { key: 'view_facilities', label: 'View Facilities & Equipment', desc: 'Inspect court schedules, dojo halls, and inventory' },
          { key: 'create_facilities', label: 'Add Facilities & Equipment', desc: 'Register sports courts, mats, pads, and gear' },
          { key: 'edit_facilities', label: 'Edit Facilities & Equipment', desc: 'Update equipment condition, counts, and maintenance' },
          { key: 'delete_facilities', label: 'Delete Facilities & Equipment', desc: 'Decommission sports gear or remove facility records' },
          { key: 'export_facilities', label: 'Export Asset Inventory', desc: 'Export facilities inventory and equipment lists' },
          { key: 'manage_facilities', label: 'Manage Facilities [Legacy Alias]', desc: 'Full physical facility and inventory administration' },
        ],
      },
      {
        category: 'Roles & Access Control',
        icon: 'fa-shield-halved',
        description: 'Operational roles, staff capabilities, and access control matrices',
        permissions: [
          { key: 'view_roles', label: 'View Roles & Access Control', desc: 'Inspect role matrix and staff assignments' },
          { key: 'create_roles', label: 'Create Custom Roles', desc: 'Define new operational roles with tailored capability sets' },
          { key: 'edit_roles', label: 'Edit Roles & Capabilities', desc: 'Update permissions, display names, and theme colors' },
          { key: 'delete_roles', label: 'Delete Custom Roles', desc: 'Remove unassigned custom roles' },
          { key: 'export_roles', label: 'Export Roles Matrix', desc: 'Download role and capability mapping documentation' },
          { key: 'manage_roles', label: 'Manage Roles [Legacy Alias]', desc: 'Full role creation and permission matrix management' },
        ],
      },
      {
        category: 'Tenant Audit Log & Security',
        icon: 'fa-fingerprint',
        description: 'Chronological activity trail, security stamps, and compliance logs',
        permissions: [
          { key: 'view_audit_logs', label: 'View Audit Logs', desc: 'Inspect chronological tenant audit trail' },
          { key: 'export_audit_logs', label: 'Export Audit Logs', desc: 'Export audit trail records for compliance and audits' },
        ],
      },
      {
        category: 'Academy Settings & Policies',
        icon: 'fa-building-columns',
        description: 'Academy registration profile, tax info, and operational policy rules',
        permissions: [
          { key: 'view_academy_settings', label: 'View Academy Settings', desc: 'View academy registration, GST, and contact info' },
          { key: 'edit_academy_settings', label: 'Edit Academy Settings', desc: 'Update academy name, logo crest, GSTIN, and contacts' },
          { key: 'manage_policies', label: 'Manage Policy Settings', desc: 'Configure cutoff thresholds, paydays, and rules' },
        ],
      },
      {
        category: 'Branding & Dynamic Themes',
        icon: 'fa-palette',
        description: 'Academy logo, personal theme colors, and UI accents',
        permissions: [
          { key: 'customize_theme', label: 'Customize Personal Theme', desc: 'Allows users to personalize their UI accent color theme' },
          { key: 'manage_branding', label: 'Manage Academy Theme & Defaults', desc: 'Configure default brand color theme for all academy users' },
        ],
      },
    ];

    res.json({ success: true, categories: permissionsCatalog });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/roles
 * Lists all academy roles with user counts and permissions
 */
academyRouter.get('/roles', requirePermission(['view_roles', 'manage_roles']), (req, res) => {
  try {
    const db = req.tenantDb;
    const roles = db.prepare('SELECT * FROM academy_roles ORDER BY id ASC').all();

    const rolesWithCounts = roles.map(r => {
      let perms = [];
      try {
        perms = JSON.parse(r.permissions || '[]');
      } catch (e) {
        perms = [];
      }

      const userCount = db.prepare('SELECT COUNT(*) as c FROM users WHERE role = ?').get(r.name).c;

      return {
        id: r.id,
        name: r.name,
        display_name: r.display_name || r.name.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
        description: r.description || '',
        permissions: perms,
        theme_color: r.theme_color || 'blue',
        is_system: Number(r.is_system) === 1 || ['academy_admin', 'academy_staff', 'coach', 'student'].includes(r.name),
        user_count: userCount,
      };
    });

    res.json({ success: true, roles: rolesWithCounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/roles
 * Creates a new custom role
 */
academyRouter.post('/roles', requirePermission('manage_roles'), (req, res) => {
  try {
    const db = req.tenantDb;
    const { name, display_name, description, permissions, theme_color } = req.body;

    if (!name && !display_name) {
      return res.status(400).json({ success: false, error: 'Role name or display name is required' });
    }

    const cleanName = (name || display_name).toLowerCase().trim().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    const cleanDisplayName = display_name || cleanName.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

    const existing = db.prepare('SELECT id FROM academy_roles WHERE LOWER(name) = ?').get(cleanName);
    if (existing) {
      return res.status(400).json({ success: false, error: `A role with identifier '${cleanName}' already exists` });
    }

    const permsArray = Array.isArray(permissions) ? permissions : [];

    // Centralized Security Guard: Validate delegated authority and prevent 'all' wildcard escalation
    SecurityGuardService.assertCanCreateOrModifyRole({
      db,
      actor: req.user,
      roleName: cleanName,
      permissions: permsArray,
      displayName: cleanDisplayName
    });

    const insert = db.prepare(`
      INSERT INTO academy_roles (name, display_name, description, permissions, is_system, theme_color)
      VALUES (?, ?, ?, ?, 0, ?)
    `);

    const result = insert.run(cleanName, cleanDisplayName, description || '', JSON.stringify(permsArray), theme_color || 'blue');

    // Immutable authorization audit log
    SecurityGuardService.recordAuthorizationAudit(db, {
      action: 'ROLE_CREATED',
      actor: req.user,
      target: { roleId: result.lastInsertRowid, name: cleanName, display_name: cleanDisplayName },
      before: null,
      after: { name: cleanName, display_name: cleanDisplayName, permissions: permsArray, theme_color: theme_color || 'blue' },
      reason: `Custom role '${cleanDisplayName}' created`,
      ipAddress: req.ip || '127.0.0.1'
    });

    res.status(201).json({
      success: true,
      roleId: result.lastInsertRowid,
      message: `Custom role '${cleanDisplayName}' created successfully`,
    });
  } catch (err) {
    res.status(err.message.startsWith('Access denied') ? 403 : 500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/roles/:id
 * Updates role display name, description, permissions, and theme_color
 */
academyRouter.put('/roles/:id', requirePermission('manage_roles'), (req, res) => {
  try {
    const db = req.tenantDb;
    const roleId = Number(req.params.id);
    const { display_name, description, permissions, theme_color } = req.body;

    const existing = db.prepare('SELECT * FROM academy_roles WHERE id = ?').get(roleId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Role not found' });
    }

    const cleanDisplayName = display_name || existing.display_name || existing.name;
    const permsArray = Array.isArray(permissions) ? permissions : (existing.name === 'academy_admin' ? ['all'] : []);

    // Centralized Security Guard: Validate delegated authority
    SecurityGuardService.assertCanCreateOrModifyRole({
      db,
      actor: req.user,
      roleId,
      roleName: existing.name,
      permissions: permsArray,
      displayName: cleanDisplayName
    });

    let prevPerms = [];
    try { prevPerms = JSON.parse(existing.permissions || '[]'); } catch (_) { }

    db.prepare(`
      UPDATE academy_roles 
      SET display_name = ?, description = ?, permissions = ?, theme_color = COALESCE(?, theme_color)
      WHERE id = ?
    `).run(cleanDisplayName, description || existing.description || '', JSON.stringify(permsArray), theme_color || null, roleId);

    // Immutable authorization audit log
    SecurityGuardService.recordAuthorizationAudit(db, {
      action: 'ROLE_UPDATED',
      actor: req.user,
      target: { roleId, name: existing.name, display_name: cleanDisplayName },
      before: { display_name: existing.display_name, description: existing.description, permissions: prevPerms },
      after: { display_name: cleanDisplayName, description: description || existing.description, permissions: permsArray },
      reason: `Role '${cleanDisplayName}' updated`,
      ipAddress: req.ip || '127.0.0.1'
    });

    res.json({
      success: true,
      message: `Role '${cleanDisplayName}' updated successfully`,
    });
  } catch (err) {
    res.status(err.message.startsWith('Access denied') ? 403 : 500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/roles/:id
 * Safely deletes custom role
 */
academyRouter.delete('/roles/:id', requirePermission('manage_roles'), (req, res) => {
  try {
    const db = req.tenantDb;
    const roleId = Number(req.params.id);

    const existing = db.prepare('SELECT * FROM academy_roles WHERE id = ?').get(roleId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Role not found' });
    }

    if (existing.is_system || ['academy_admin', 'academy_staff', 'coach', 'student'].includes(existing.name)) {
      return res.status(400).json({ success: false, error: `System role '${existing.name}' is essential and cannot be deleted` });
    }

    const assignedUsers = db.prepare('SELECT COUNT(*) as c FROM users WHERE role = ?').get(existing.name).c;
    if (assignedUsers > 0) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete role '${existing.display_name || existing.name}' because ${assignedUsers} employee(s) are currently assigned to it. Reassign them first.`,
      });
    }

    db.prepare('DELETE FROM academy_roles WHERE id = ?').run(roleId);

    // Immutable authorization audit log
    SecurityGuardService.recordAuthorizationAudit(db, {
      action: 'ROLE_DELETED',
      actor: req.user,
      target: { roleId, name: existing.name, display_name: existing.display_name },
      before: { name: existing.name, display_name: existing.display_name },
      after: null,
      reason: `Role '${existing.display_name || existing.name}' deleted`,
      ipAddress: req.ip || '127.0.0.1'
    });

    res.json({ success: true, message: `Role '${existing.display_name || existing.name}' deleted successfully` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/users
 * Lists staff users belonging to this academy with custom permissions and coach status
 */
academyRouter.get('/users', requirePermission(['view_coaches', 'manage_coaches', 'assign_user_roles']), (req, res) => {
  try {
    const db = req.tenantDb;
    const users = db.prepare(`
      SELECT u.id, u.name, u.email, u.role, u.phone, u.status, u.custom_permissions, u.theme_color, u.created_at,
             c.id as coach_id, c.specializations, c.salary_type, c.salary_amount, s.name as sport_name
      FROM users u
      LEFT JOIN coaches c ON c.user_id = u.id OR LOWER(c.email) = LOWER(u.email)
      LEFT JOIN sports s ON s.id = c.sport_id
      ORDER BY u.id DESC
    `).all();

    const parsedUsers = users.map(u => {
      let customPerms = [];
      try {
        customPerms = JSON.parse(u.custom_permissions || '[]');
      } catch (e) {
        customPerms = [];
      }
      return {
        ...u,
        custom_permissions: customPerms,
        theme_color: u.theme_color || null,
      };
    });

    res.json({ success: true, users: parsedUsers });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/users
 * Creates a new staff user with quota enforcement (users quota and coaches subset)
 */
academyRouter.post('/users', requirePermission(['create_coaches', 'manage_coaches', 'assign_user_roles']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { name, email, password, role, phone, custom_permissions, theme_color } = req.body;

    if (!name || !email) {
      return res.status(400).json({ success: false, error: 'Name and email are required' });
    }

    const assignedRole = role || 'academy_staff';

    // Centralized Security Guard: Validate delegated authority and prevent privilege escalation
    SecurityGuardService.assertCanCreateOrImportUser({
      db,
      actor: req.user,
      role: assignedRole,
      custom_permissions
    });

    // Enforce total users quota
    QuotaService.assertCanCreate(req.academy.id, 'users', 1);

    // If role is coach, enforce coach quota subset
    if (assignedRole === 'coach') {
      QuotaService.assertCanCreate(req.academy.id, 'coaches', 1);
    }

    const passwordHash = bcrypt.hashSync(password || 'password123', 10);
    const customPermsJson = Array.isArray(custom_permissions) ? JSON.stringify(custom_permissions) : '[]';

    const result = db.prepare(`
      INSERT INTO users (name, email, password_hash, role, phone, status, custom_permissions, theme_color)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(name.trim(), email.trim().toLowerCase(), passwordHash, assignedRole, phone || null, customPermsJson, theme_color || null);

    const centralDb = getCentralDb();
    centralDb.prepare(`
      INSERT OR REPLACE INTO academy_users_lookup (email, academy_id, role)
      VALUES (?, ?, ?)
    `).run(email.trim().toLowerCase(), req.academy.id, assignedRole);

    // Immutable authorization audit log
    SecurityGuardService.recordAuthorizationAudit(db, {
      action: 'USER_CREATED',
      actor: req.user,
      target: { id: result.lastInsertRowid, name: name.trim(), email: email.trim().toLowerCase() },
      before: null,
      after: { role: assignedRole, custom_permissions: custom_permissions || [] },
      reason: 'Staff user created with login account',
      ipAddress: req.ip || '127.0.0.1'
    });

    res.status(201).json({
      success: true,
      userId: result.lastInsertRowid,
      message: 'Staff user created successfully',
    });
  } catch (err) {
    res.status(err.message.startsWith('Access denied') ? 403 : 400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/users/:id/role
 * Changes user role and updates custom permissions with role-transition quota check
 */
academyRouter.put('/users/:id/role', requirePermission('assign_user_roles'), (req, res) => {
  try {
    const db = req.tenantDb;
    const userId = Number(req.params.id);
    const { role, custom_permissions, theme_color, reason } = req.body;

    if (!role) {
      return res.status(400).json({ success: false, error: 'Role is required' });
    }

    // Centralized Security Guard: Validate self-escalation and delegated scope
    const guard = SecurityGuardService.assertCanModifyUserRole({
      db,
      actor: req.user,
      targetUserId: userId,
      newRole: role,
      reason
    });

    // If custom permissions are also being modified:
    if (custom_permissions !== undefined) {
      SecurityGuardService.assertCanGrantPermissions({
        db,
        actor: req.user,
        targetUserId: userId,
        permissionsToGrant: custom_permissions,
        reason
      });
    }

    const existingUser = guard.targetUser;

    // Role conversion check: if converting to coach, verify coaches quota!
    if (existingUser.role !== 'coach' && role === 'coach') {
      QuotaService.assertCanCreate(req.academy.id, 'coaches', 1);
    }

    const customPermsJson = Array.isArray(custom_permissions)
      ? JSON.stringify(custom_permissions)
      : (custom_permissions !== undefined ? JSON.stringify(custom_permissions) : (existingUser.custom_permissions || '[]'));

    let updateTheme = existingUser.theme_color;
    if (theme_color !== undefined) {
      updateTheme = (theme_color === '' || theme_color === 'inherit' || theme_color === null) ? null : theme_color;
    }

    db.prepare('UPDATE users SET role = ?, custom_permissions = ?, theme_color = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(role, customPermsJson, updateTheme, userId);

    const centralDb = getCentralDb();
    centralDb.prepare('UPDATE academy_users_lookup SET role = ? WHERE email = ? AND academy_id = ?')
      .run(role, existingUser.email, req.academy.id);

    // Record immutable audit trail
    SecurityGuardService.recordAuthorizationAudit(db, {
      action: 'ROLE_AND_PERMISSIONS_UPDATED',
      actor: req.user,
      target: { id: userId, name: existingUser.name, email: existingUser.email },
      before: { role: existingUser.role, custom_permissions: existingUser.custom_permissions },
      after: { role, custom_permissions: customPermsJson },
      reason: reason || `Role updated from ${existingUser.role} to ${role}`,
      ipAddress: req.ip || '127.0.0.1'
    });

    res.json({
      success: true,
      message: `User '${existingUser.name}' updated to role '${role}' with permissions synced`,
    });
  } catch (err) {
    res.status(err.message.startsWith('Access denied') ? 403 : 400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/users/:id/reset-password
 * Academy Admin or Super Admin resets the password of a staff member, coach, or fellow administrator
 */
academyRouter.post('/users/:id/reset-password', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.id);
    const { password } = req.body;

    // Check permissions: Must be super admin, academy admin, or have manage_users permission
    const isAcademyAdmin = req.user.role === 'academy_admin';
    const isSuperAdmin = Boolean(req.user.isSuperAdmin);
    let userPermissions = [];
    try {
      userPermissions = Array.isArray(req.user.permissions) ? req.user.permissions : [];
    } catch (e) { }

    const hasPermission = isSuperAdmin || isAcademyAdmin || userPermissions.includes('all') || userPermissions.includes('manage_users');
    if (!hasPermission) {
      return res.status(403).json({ success: false, error: 'Access denied: Only Academy Administrators or Super Admins can reset user passwords' });
    }

    if (!password || String(password).trim().length < 4) {
      return res.status(400).json({ success: false, error: 'Password must be at least 4 characters long' });
    }

    const targetUser = db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(targetUserId);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found in this academy' });
    }

    const hash = bcrypt.hashSync(String(password).trim(), 10);
    db.prepare('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(hash, targetUserId);

    // Keep central lookup synchronized
    const centralDb = getCentralDb();
    centralDb.prepare(`
      INSERT OR REPLACE INTO academy_users_lookup (email, academy_id, role)
      VALUES (?, ?, ?)
    `).run(targetUser.email.toLowerCase(), req.academy.id, targetUser.role);

    // Audit log in tenant DB
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
      VALUES (?, ?, ?, 'RESET_PASSWORD', 'users', ?, ?)
    `).run(
      req.user.userId,
      req.user.name,
      req.user.role,
      `Reset password for user #${targetUserId} (${targetUser.name}, ${targetUser.email}, role: ${targetUser.role})`,
      req.ip
    );

    res.json({
      success: true,
      message: `Password reset successfully for ${targetUser.name} (${targetUser.email})`,
      user: targetUser,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==========================================
// STAFF TIME PUNCHES & OVERTIME TRACKING
// ==========================================

function parseIsoTime(str) {
  if (!str) return new Date();
  const s = String(str).trim();
  if (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) {
    return new Date(s);
  }
  return new Date(s.replace(' ', 'T') + 'Z');
}

/**
 * GET /api/academy/punches/status
 * Returns current punch state, today's logged hours, and active live session
 */
academyRouter.get('/punches/status', (req, res) => {
  try {
    const db = req.tenantDb;
    const userId = req.user.userId;
    const today = new Date().toISOString().split('T')[0];

    // Find any active punch
    const activePunch = db.prepare(`
      SELECT * FROM staff_time_punches 
      WHERE user_id = ? AND status = 'in_progress' 
      ORDER BY id DESC LIMIT 1
    `).get(userId);

    // Find all punches for today
    const todayPunches = db.prepare(`
      SELECT * FROM staff_time_punches 
      WHERE user_id = ? AND punch_date = ? 
      ORDER BY id ASC
    `).all(userId, today);

    // Sum completed duration
    let completedMinutes = 0;
    let totalOvertime = 0;
    for (const p of todayPunches) {
      if (p.status === 'completed') {
        completedMinutes += (p.duration_minutes || 0);
        totalOvertime += (p.overtime_minutes || 0);
      }
    }

    let activeDurationMinutes = 0;
    if (activePunch) {
      const inTime = parseIsoTime(activePunch.punch_in_time).getTime();
      const now = Date.now();
      if (!isNaN(inTime) && now >= inTime) {
        activeDurationMinutes = Math.floor((now - inTime) / 60000);
      }
    }

    const totalMinutesToday = completedMinutes + activeDurationMinutes;
    // Policy settings check (standard shift = 480 mins / 8 hrs)
    const policy = db.prepare('SELECT overtime_threshold_minutes FROM academy_policy_settings WHERE academy_id = ?').get(req.academy.id);
    const standardDailyMinutes = 480;
    const calculatedOvertime = Math.max(0, totalMinutesToday - standardDailyMinutes);

    // Enrich today punches with calculated time differences
    const enrichedTodayPunches = todayPunches.map(p => {
      const inDate = parseIsoTime(p.punch_in_time);
      const outDate = p.punch_out_time ? parseIsoTime(p.punch_out_time) : (p.status === 'in_progress' ? new Date() : null);
      let mins = p.duration_minutes;
      if (p.status === 'in_progress') {
        mins = Math.max(0, Math.floor((Date.now() - inDate.getTime()) / 60000));
      } else if (mins === null || mins === undefined) {
        mins = outDate ? Math.max(0, Math.round((outDate.getTime() - inDate.getTime()) / 60000)) : 0;
      }
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return {
        ...p,
        duration_minutes: mins,
        time_difference_text: hrs > 0 ? `${hrs}h ${remMins}m` : `${remMins}m`,
      };
    });

    res.json({
      success: true,
      isPunchedIn: !!activePunch,
      activePunch: activePunch ? {
        ...activePunch,
        currentDurationMinutes: activeDurationMinutes,
        timeDifferenceText: `${Math.floor(activeDurationMinutes / 60)}h ${activeDurationMinutes % 60}m`,
      } : null,
      todayPunches: enrichedTodayPunches,
      stats: {
        completedMinutes,
        activeDurationMinutes,
        totalMinutesToday,
        standardDailyMinutes,
        overtimeMinutes: calculatedOvertime,
        punchesCountToday: todayPunches.length,
      },
      policy: {
        overtimeThresholdMinutes: policy ? policy.overtime_threshold_minutes : 30,
        standardShiftMinutes: standardDailyMinutes,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/punches/in
 * Punches in the authenticated staff member
 */
academyRouter.post('/punches/in', (req, res) => {
  try {
    const db = req.tenantDb;
    const userId = req.user.userId;

    const existingActive = db.prepare(`
      SELECT id, punch_in_time FROM staff_time_punches 
      WHERE user_id = ? AND status = 'in_progress'
    `).get(userId);

    if (existingActive) {
      return res.status(400).json({
        success: false,
        error: `Already punched in since ${existingActive.punch_in_time}. Please punch out first.`
      });
    }

    const now = new Date();
    const today = now.toISOString().split('T')[0];
    const nowIso = now.toISOString();
    const notes = req.body.notes || null;
    const punchType = req.body.punch_type || 'duty';

    const insert = db.prepare(`
      INSERT INTO staff_time_punches 
        (academy_id, user_id, punch_date, punch_in_time, status, punch_type, ip_address, notes)
      VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?)
    `).run(req.academy.id, userId, today, nowIso, punchType, req.ip, notes);

    const newPunch = db.prepare('SELECT * FROM staff_time_punches WHERE id = ?').get(insert.lastInsertRowid);

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
      VALUES (?, ?, ?, 'PUNCH_IN', 'staff_time_punches', ?, ?)
    `).run(userId, req.user.name, req.user.role, `Punched in at ${nowIso}`, req.ip);

    res.json({
      success: true,
      message: `Punched in successfully at ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      punch: newPunch,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/punches/out
 * Punches out the authenticated staff member and calculates duration + overtime
 */
academyRouter.post('/punches/out', (req, res) => {
  try {
    const db = req.tenantDb;
    const userId = req.user.userId;

    const activePunch = db.prepare(`
      SELECT * FROM staff_time_punches 
      WHERE user_id = ? AND status = 'in_progress' 
      ORDER BY id DESC LIMIT 1
    `).get(userId);

    if (!activePunch) {
      return res.status(400).json({ success: false, error: 'No active punch found to punch out.' });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const inDate = parseIsoTime(activePunch.punch_in_time);
    const durationMinutes = Math.max(1, Math.round((now.getTime() - inDate.getTime()) / 60000));
    const durHrs = Math.floor(durationMinutes / 60);
    const durMins = durationMinutes % 60;
    const timeDifferenceFormatted = durHrs > 0 ? `${durHrs}h ${durMins}m` : `${durMins}m`;

    // Calculate prior completed minutes today to detect overtime
    const prev = db.prepare(`
      SELECT COALESCE(SUM(duration_minutes), 0) as total 
      FROM staff_time_punches 
      WHERE user_id = ? AND punch_date = ? AND id != ? AND status = 'completed'
    `).get(userId, activePunch.punch_date, activePunch.id);

    const priorTotal = prev.total || 0;
    const cumulativeDayMinutes = priorTotal + durationMinutes;
    let overtimeMinutes = 0;
    if (cumulativeDayMinutes > 480) {
      const priorOvertime = Math.max(0, priorTotal - 480);
      const totalOvertimeNow = cumulativeDayMinutes - 480;
      overtimeMinutes = Math.max(0, totalOvertimeNow - priorOvertime);
    }

    const appendNotes = req.body.notes
      ? (activePunch.notes ? `${activePunch.notes} | ${req.body.notes}` : req.body.notes)
      : activePunch.notes;

    db.prepare(`
      UPDATE staff_time_punches 
      SET punch_out_time = ?, duration_minutes = ?, overtime_minutes = ?, status = 'completed', notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nowIso, durationMinutes, overtimeMinutes, appendNotes, activePunch.id);

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, details, ip_address)
      VALUES (?, ?, ?, 'PUNCH_OUT', 'staff_time_punches', ?, ?)
    `).run(userId, req.user.name, req.user.role, `Punched out at ${nowIso} (Time difference: ${timeDifferenceFormatted})`, req.ip);

    res.json({
      success: true,
      message: `Punched out successfully. Time difference (session duration): ${timeDifferenceFormatted}`,
      durationMinutes,
      timeDifferenceFormatted,
      punchInTime: activePunch.punch_in_time,
      punchOutTime: nowIso,
      cumulativeDayMinutes,
      overtimeMinutes,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/punches/history
 * Returns punch log history for the current user or academy
 */
academyRouter.get('/punches/history', (req, res) => {
  try {
    const db = req.tenantDb;
    const isManager = req.user.isSuperAdmin || req.user.role === 'academy_admin' || (req.user.permissions && req.user.permissions.includes('view_coaches'));
    const viewAll = req.query.all === 'true' && isManager;

    let punches;
    if (viewAll) {
      punches = db.prepare(`
        SELECT p.*, u.name as user_name, u.role as user_role, u.email as user_email
        FROM staff_time_punches p
        JOIN users u ON p.user_id = u.id
        WHERE p.academy_id = ?
        ORDER BY p.punch_date DESC, p.id DESC
        LIMIT 60
      `).all(req.academy.id);
    } else {
      punches = db.prepare(`
        SELECT p.*, u.name as user_name, u.role as user_role, u.email as user_email
        FROM staff_time_punches p
        JOIN users u ON p.user_id = u.id
        WHERE p.user_id = ?
        ORDER BY p.punch_date DESC, p.id DESC
        LIMIT 40
      `).all(req.user.userId);
    }

    const enrichedPunches = punches.map(p => {
      const inDate = parseIsoTime(p.punch_in_time);
      const outDate = p.punch_out_time ? parseIsoTime(p.punch_out_time) : (p.status === 'in_progress' ? new Date() : null);
      let mins = p.duration_minutes;
      if (mins === null || mins === undefined || p.status === 'in_progress') {
        mins = outDate ? Math.max(0, Math.round((outDate.getTime() - inDate.getTime()) / 60000)) : 0;
      }
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return {
        ...p,
        duration_minutes: mins,
        time_difference_text: hrs > 0 ? `${hrs}h ${remMins}m` : `${remMins}m`,
      };
    });

    res.json({
      success: true,
      punches: enrichedPunches,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/punches/map
 * Returns all GPS check-in and check-out records with coordinates for map visualization across all employees
 */
academyRouter.get('/punches/map', (req, res) => {
  try {
    const db = req.tenantDb;
    const { date, user_id, punch_type, branch_id } = req.query;

    let query = `
      SELECT sp.*, 
             u.name as user_name, u.role as user_role, u.email as user_email, u.avatar_url as user_avatar,
             b.name as branch_name, b.latitude as branch_latitude, b.longitude as branch_longitude,
             b.geofence_radius_meters
      FROM staff_punches sp
      JOIN users u ON sp.user_id = u.id
      LEFT JOIN branches b ON sp.branch_id = b.id
      WHERE 1=1
    `;
    const params = [];

    if (date) {
      query += ` AND date(sp.punched_at) = ?`;
      params.push(date);
    }
    if (user_id) {
      query += ` AND sp.user_id = ?`;
      params.push(Number(user_id));
    }
    if (punch_type) {
      query += ` AND sp.punch_type = ?`;
      params.push(punch_type);
    }
    if (branch_id) {
      query += ` AND sp.branch_id = ?`;
      params.push(Number(branch_id));
    }

    query += ` ORDER BY sp.punched_at DESC LIMIT 250`;

    const punches = db.prepare(query).all(...params);

    // Fetch branches with coordinates for map overlays
    const branches = db.prepare(`
      SELECT id, name, latitude, longitude, geofence_radius_meters, is_geofence_enforced
      FROM branches
      WHERE latitude IS NOT NULL AND longitude IS NOT NULL
    `).all();

    // Compute Sign-In / Sign-Out Attendance Status for each staff member
    const targetDate = date || new Date().toISOString().split('T')[0];
    const staffMembers = db.prepare(`
      SELECT id, name, email, role, avatar_url
      FROM users
      WHERE role IN ('coach', 'academy_staff', 'branch_admin', 'academy_admin')
      ORDER BY name ASC
    `).all();

    const datePunches = db.prepare(`
      SELECT sp.*, b.name as branch_name 
      FROM staff_punches sp 
      LEFT JOIN branches b ON sp.branch_id = b.id 
      WHERE date(sp.punched_at) = ?
      ORDER BY sp.punched_at ASC
    `).all(targetDate);

    const employeeStatuses = staffMembers.map(emp => {
      const empPunches = datePunches.filter(p => p.user_id === emp.id);
      const firstIn = empPunches.find(p => p.punch_type === 'punch_in');
      const lastOut = [...empPunches].reverse().find(p => p.punch_type === 'punch_out');
      const latestPunch = empPunches.length > 0 ? empPunches[empPunches.length - 1] : null;

      let status = 'not_signed_in';
      if (latestPunch) {
        status = latestPunch.punch_type === 'punch_in' ? 'signed_in' : 'signed_out';
      }

      return {
        user_id: emp.id,
        name: emp.name,
        email: emp.email,
        role: emp.role,
        avatar_url: emp.avatar_url,
        status,
        first_sign_in: firstIn || null,
        last_sign_out: lastOut || null,
        latest_punch: latestPunch || null,
        total_punches_today: empPunches.length,
      };
    });

    // Summary metrics
    const totalPunches = punches.length;
    const checkIns = punches.filter(p => p.punch_type === 'punch_in').length;
    const checkOuts = punches.filter(p => p.punch_type === 'punch_out').length;
    const outOfGeofence = punches.filter(p => !p.is_within_geofence).length;
    const signedInCount = employeeStatuses.filter(e => e.status === 'signed_in').length;
    const signedOutCount = employeeStatuses.filter(e => e.status === 'signed_out').length;

    res.json({
      success: true,
      punches,
      branches,
      employee_statuses: employeeStatuses,
      summary: {
        total_punches: totalPunches,
        check_ins: checkIns,
        check_outs: checkOuts,
        out_of_geofence: outOfGeofence,
        unique_employees: new Set(punches.map(p => p.user_id)).size,
        total_staff: staffMembers.length,
        currently_signed_in: signedInCount,
        currently_signed_out: signedOutCount,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// AUTOMATIC SHIFT CHECKOUT & SHIFT POLICIES
// ==========================================

/**
 * GET /api/academy/shifts/policy
 * View automatic shift checkout policy settings
 */
academyRouter.get('/shifts/policy', requireRole(['academy_admin', 'super_admin']), (req, res) => {
  try {
    const policy = ShiftCheckoutService.getPolicySettings(req.tenantDb);
    res.json({ success: true, policy });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/shifts/policy
 * Configure automatic shift checkout settings
 */
academyRouter.put('/shifts/policy', requireRole(['academy_admin', 'super_admin']), (req, res) => {
  try {
    const updated = ShiftCheckoutService.updatePolicySettings(req.tenantDb, req.body);
    res.json({ success: true, policy: updated, message: 'Shift auto-checkout settings updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/auto-checkout
 * Executes automatic shift checkout for all open in-progress punches past threshold
 */
academyRouter.post('/shifts/auto-checkout', requireRole(['academy_admin', 'super_admin']), (req, res) => {
  try {
    const result = ShiftCheckoutService.processAutomaticShiftCheckouts(req.tenantDb, req.academy.id, req.body);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// INQUIRIES & ADMISSION WIZARD WORKFLOW
// ==========================================

/**
 * GET /api/academy/inquiries
 */
academyRouter.get('/inquiries', requirePermission('view_inquiries'), (req, res) => {
  try {
    const db = req.tenantDb;
    const result = InquiryService.listInquiries(db, req.academy.id, req.query);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/inquiries/check-duplicates
 */
academyRouter.get('/inquiries/check-duplicates', (req, res) => {
  try {
    const db = req.tenantDb;
    const { phone, student_name, current_inquiry_id } = req.query;
    const check = InquiryService.checkDuplicates(db, {
      phone,
      student_name,
      current_inquiry_id: current_inquiry_id ? Number(current_inquiry_id) : null,
    });
    res.json({ success: true, ...check });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/inquiries/qr-info
 * Returns public inquiry / self-registration URL, pre-generated QR code, and academy branding
 */
academyRouter.get('/inquiries/qr-info', async (req, res) => {
  try {
    const db = req.tenantDb;
    const centralDb = getCentralDb();
    const academy = centralDb.prepare('SELECT id, name, slug, logo_url, city, address, contact_phone, contact_email FROM academies WHERE id = ?').get(req.academy.id);

    const protocol = req.protocol || 'http';
    const host = req.get('host') || 'localhost:3005';
    const baseDomain = config.baseDomain || 'internationalsportssolutions.com';

    const branchId = req.query.branch_id || req.query.branch || null;
    const branchParam = branchId ? `&branch=${encodeURIComponent(branchId)}` : '';

    // Find local LAN IPv4 for mobile phone camera scanning on local Wi-Fi
    let lanIp = 'localhost';
    try {
      const nets = os.networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const net of nets[name]) {
          if (net.family === 'IPv4' && !net.internal) {
            lanIp = net.address;
            break;
          }
        }
        if (lanIp !== 'localhost') break;
      }
    } catch (_) { }

    const portSuffix = (config.port && config.port !== 80) ? `:${config.port}` : '';

    // 1. Production domain direct slug URL (works 100% reliably everywhere in the world)
    const prodUrl = `https://${baseDomain}/inquiry.html?academy=${academy.slug}${branchParam}`;

    // 2. Production subdomain URL
    const subdomainUrl = `https://${academy.slug}.${baseDomain}/inquiry.html${branchId ? '?branch=' + encodeURIComponent(branchId) : ''}`;

    // 3. Local Wi-Fi LAN URL (scannable by any mobile phone connected to the same Wi-Fi)
    const lanUrl = `http://${lanIp}${portSuffix}/inquiry.html?academy=${academy.slug}${branchParam}`;

    // 4. Localhost URL
    const slugUrl = `${protocol}://${host}/inquiry.html?academy=${academy.slug}${branchParam}`;

    // Active URL based on current context
    let activeUrl = prodUrl;
    if (host.includes(baseDomain)) {
      activeUrl = prodUrl;
    } else if (host.includes('localhost') || host.includes('127.0.0.1')) {
      // Use LAN IP so mobile phones scanning the QR on screen can connect!
      activeUrl = lanIp !== 'localhost' ? lanUrl : slugUrl;
    } else {
      activeUrl = slugUrl;
    }

    // Generate high-resolution QR code
    const qrDataUrl = await QRCode.toDataURL(activeUrl, {
      width: 450,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff'
      },
      errorCorrectionLevel: 'H'
    });

    const qrSvg = await QRCode.toString(activeUrl, {
      type: 'svg',
      width: 450,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff'
      },
      errorCorrectionLevel: 'H'
    });

    // Branches & Sports for quick reference
    const branches = db.prepare("SELECT id, name, city, address FROM branches WHERE is_active = 1").all();
    const sports = db.prepare("SELECT id, name, description FROM sports WHERE is_active = 1").all();

    res.json({
      success: true,
      academy,
      activeUrl,
      prodUrl,
      subdomainUrl,
      lanUrl,
      slugUrl,
      qrDataUrl,
      qrSvg,
      selectedBranchId: branchId,
      branches,
      sports
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/inquiries/:id
 */
academyRouter.get('/inquiries/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const inquiry = db.prepare(`
      SELECT 
        i.*,
        b.name as branch_name,
        sp.name as sport_name,
        bt.name as preferred_batch_name
      FROM inquiries i
      LEFT JOIN branches b ON b.id = i.branch_id
      LEFT JOIN sports sp ON sp.id = i.sport_id
      LEFT JOIN batches bt ON bt.id = i.preferred_batch_id
      WHERE i.id = ? AND i.academy_id = ?
    `).get(Number(req.params.id), req.academy.id);

    if (!inquiry) {
      return res.status(404).json({ success: false, error: 'Inquiry not found' });
    }

    res.json({ success: true, inquiry });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/inquiries
 */
academyRouter.post('/inquiries', (req, res) => {
  try {
    const db = req.tenantDb;
    const inquiry = InquiryService.createInquiry(db, req.academy.id, req.body, req.user?.userId);
    res.status(201).json({ success: true, inquiry, message: 'Inquiry created successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/inquiries/import
 */
academyRouter.post('/inquiries/import', requirePermission(['import_inquiries', 'manage_inquiries', 'create_inquiries', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { inquiries } = req.body;

    if (!Array.isArray(inquiries) || inquiries.length === 0) {
      return res.status(400).json({ success: false, error: 'inquiries array is required and must not be empty' });
    }

    const imported = [];
    const errors = [];

    // Preload branches and sports for flexible name matching
    const branches = db.prepare('SELECT id, name FROM branches').all();
    const sports = db.prepare('SELECT id, name FROM sports').all();

    const resolveBranchId = (val) => {
      if (!val) return branches[0]?.id || 1;
      const numeric = Number(val);
      if (!isNaN(numeric) && branches.some(b => b.id === numeric)) return numeric;
      const match = branches.find(b => b.name.toLowerCase() === String(val).trim().toLowerCase());
      return match ? match.id : (branches[0]?.id || 1);
    };

    const resolveSportId = (val) => {
      if (!val) return sports[0]?.id || 1;
      const numeric = Number(val);
      if (!isNaN(numeric) && sports.some(s => s.id === numeric)) return numeric;
      const match = sports.find(s => s.name.toLowerCase() === String(val).trim().toLowerCase());
      return match ? match.id : (sports[0]?.id || 1);
    };

    inquiries.forEach((item, index) => {
      const rowNum = index + 1;
      try {
        const student_name = item.student_name || item.name;
        if (!student_name || !student_name.trim()) {
          errors.push({ row: rowNum, error: 'Student/Lead name is required' });
          return;
        }

        const phone = item.phone || item.mobile || item.guardian_phone || '0000000000';
        const guardian_name = item.guardian_name || item.parent_name || '';
        const email = item.email || null;
        const branch_id = resolveBranchId(item.branch_id || item.branch);
        const sport_id = resolveSportId(item.sport_id || item.sport);
        const status = item.status || 'new';
        const notes = item.notes || item.remarks || '';

        const created = InquiryService.createInquiry(db, req.academy.id, {
          student_name: student_name.trim(),
          guardian_name,
          phone,
          email,
          branch_id,
          sport_id,
          status,
          notes,
        }, req.user?.userId);

        imported.push(created);
      } catch (err) {
        errors.push({ row: rowNum, error: err.message });
      }
    });

    if (imported.length === 0 && errors.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Import failed: ${errors.map(e => `Row ${e.row}: ${e.error}`).join('; ')}`,
        importedCount: 0,
        errors,
      });
    }

    res.status(201).json({
      success: true,
      importedCount: imported.length,
      errors,
      message: `Successfully imported ${imported.length} inquiry/lead(s).`,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/inquiries/:id
 */
academyRouter.put('/inquiries/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const inquiryId = Number(req.params.id);
    const { student_name, guardian_name, phone, email, date_of_birth, dob, gender, status, lost_reason, notes, next_followup_date, assigned_to_user_id, preferred_batch_id, branch_id, sport_id } = req.body;
    const resolvedDob = (date_of_birth || dob) ? (normalizeDate(date_of_birth || dob) || null) : null;
    const resolvedFollowup = next_followup_date ? (normalizeDate(next_followup_date) || null) : null;

    db.prepare(`
      UPDATE inquiries
      SET student_name = COALESCE(?, student_name),
          guardian_name = COALESCE(?, guardian_name),
          phone = COALESCE(?, phone),
          email = COALESCE(?, email),
          date_of_birth = COALESCE(?, date_of_birth),
          gender = COALESCE(?, gender),
          status = COALESCE(?, status),
          lost_reason = COALESCE(?, lost_reason),
          notes = COALESCE(?, notes),
          next_followup_date = COALESCE(?, next_followup_date),
          assigned_to_user_id = COALESCE(?, assigned_to_user_id),
          preferred_batch_id = COALESCE(?, preferred_batch_id),
          branch_id = COALESCE(?, branch_id),
          sport_id = COALESCE(?, sport_id),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND academy_id = ?
    `).run(
      student_name || null,
      guardian_name || null,
      phone || null,
      email || null,
      resolvedDob,
      gender || null,
      status || null,
      lost_reason || null,
      notes || null,
      resolvedFollowup,
      assigned_to_user_id ? Number(assigned_to_user_id) : null,
      preferred_batch_id ? Number(preferred_batch_id) : null,
      branch_id ? Number(branch_id) : null,
      sport_id ? Number(sport_id) : null,
      inquiryId,
      req.academy.id
    );

    const updated = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(inquiryId);
    res.json({ success: true, inquiry: updated, message: 'Inquiry updated successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/inquiries/:id
 */
academyRouter.delete('/inquiries/:id', (req, res) => {
  try {
    const db = req.tenantDb;
    const inquiryId = Number(req.params.id);
    db.prepare('DELETE FROM inquiry_trials WHERE inquiry_id = ?').run(inquiryId);
    db.prepare('DELETE FROM inquiries WHERE id = ?').run(inquiryId);
    res.json({ success: true, message: 'Inquiry deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/inquiries/:id/trials
 * Schedules a trial class (Does NOT create fee liability)
 */
academyRouter.post('/inquiries/:id/trials', (req, res) => {
  try {
    const db = req.tenantDb;
    const trial = InquiryService.scheduleTrial(db, Number(req.params.id), req.body);
    res.status(201).json({ success: true, trial, message: 'Trial class scheduled successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/inquiries/:id/trials/:trialId
 * Updates trial attendance & feedback
 */
academyRouter.put('/inquiries/:id/trials/:trialId', (req, res) => {
  try {
    const db = req.tenantDb;
    const trialId = Number(req.params.trialId);
    const { attendance_status, feedback, coach_notes } = req.body;

    db.prepare(`
      UPDATE inquiry_trials
      SET attendance_status = COALESCE(?, attendance_status),
          feedback = COALESCE(?, feedback),
          coach_notes = COALESCE(?, coach_notes)
      WHERE id = ?
    `).run(attendance_status || null, feedback || null, coach_notes || null, trialId);

    if (attendance_status === 'attended') {
      db.prepare("UPDATE inquiries SET status = 'trial_completed', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status NOT IN ('converted')")
        .run(Number(req.params.id));
    }

    const updated = db.prepare('SELECT * FROM inquiry_trials WHERE id = ?').get(trialId);
    res.json({ success: true, trial: updated, message: 'Trial record updated' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/inquiries/:id/convert
 * Converts inquiry to student with batch assignment, fee setup, and checklist initialization
 */
academyRouter.post('/inquiries/:id/convert', (req, res) => {
  try {
    const db = req.tenantDb;
    const result = InquiryService.convertInquiryToAdmission(db, req.academy.id, Number(req.params.id), req.body, req.user);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/admission-wizard
 * Direct comprehensive 7-step admission wizard
 */
academyRouter.post('/students/admission-wizard', (req, res) => {
  try {
    const db = req.tenantDb;
    const result = InquiryService.createAdmission(db, req.academy.id, req.body, req.user);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/students/:id/rejoin
 * Rejoining workflow for returning former students
 */
academyRouter.post('/students/:id/rejoin', (req, res) => {
  try {
    const db = req.tenantDb;
    const student = InquiryService.rejoinStudent(db, req.academy.id, Number(req.params.id), req.body, req.user);
    res.json({ success: true, student, message: 'Student successfully reactivated and assigned new batch' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/students/:id/checklist
 */
academyRouter.get('/students/:id/checklist', (req, res) => {
  try {
    const db = req.tenantDb;
    const checklist = db.prepare(`
      SELECT ac.*, u.name as verified_by_name
      FROM admission_checklists ac
      LEFT JOIN users u ON u.id = ac.verified_by_user_id
      WHERE ac.student_id = ? AND ac.academy_id = ?
      ORDER BY ac.id ASC
    `).all(Number(req.params.id), req.academy.id);
    res.json({ success: true, checklist });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/students/:id/checklist/:itemId
 */
academyRouter.put('/students/:id/checklist/:itemId', (req, res) => {
  try {
    const db = req.tenantDb;
    const itemId = Number(req.params.itemId);
    const { is_completed, notes } = req.body;

    db.prepare(`
      UPDATE admission_checklists
      SET is_completed = ?,
          verified_by_user_id = ?,
          verified_at = ?,
          notes = COALESCE(?, notes)
      WHERE id = ? AND student_id = ?
    `).run(
      is_completed ? 1 : 0,
      is_completed ? req.user?.userId : null,
      is_completed ? new Date().toISOString() : null,
      notes || null,
      itemId,
      Number(req.params.id)
    );

    const updated = db.prepare('SELECT * FROM admission_checklists WHERE id = ?').get(itemId);
    res.json({ success: true, item: updated, message: 'Checklist item updated' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/admission-checklist/templates
 * Lists customizable admission checklist templates
 */
academyRouter.get('/admission-checklist/templates', requirePermission(['view_students', 'manage_students']), (req, res) => {
  try {
    const db = req.tenantDb;
    const templates = db.prepare(`
      SELECT * FROM admission_checklist_templates
      WHERE academy_id = ? AND is_active = 1
      ORDER BY sort_order ASC, id ASC
    `).all(req.academy.id);
    res.json({ success: true, templates });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/admission-checklist/templates
 * Adds a customizable admission checklist item template
 */
academyRouter.post('/admission-checklist/templates', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const { item_name, is_mandatory = 0, sort_order = 0 } = req.body;
    if (!item_name || !item_name.trim()) {
      return res.status(400).json({ success: false, error: 'Checklist item name is required' });
    }
    const key = req.body.item_key || item_name.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 40);
    const ins = db.prepare(`
      INSERT INTO admission_checklist_templates (
        academy_id, item_key, item_name, is_mandatory, sort_order, is_active
      ) VALUES (?, ?, ?, ?, ?, 1)
    `).run(req.academy.id, key, item_name.trim(), is_mandatory ? 1 : 0, Number(sort_order) || 0);

    const created = db.prepare('SELECT * FROM admission_checklist_templates WHERE id = ?').get(ins.lastInsertRowid);
    res.status(201).json({ success: true, template: created, message: 'Checklist item template added successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/admission-checklist/templates/:id
 * Updates an admission checklist template
 */
academyRouter.put('/admission-checklist/templates/:id', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    const { item_name, is_mandatory, sort_order } = req.body;
    db.prepare(`
      UPDATE admission_checklist_templates
      SET item_name = COALESCE(?, item_name),
          is_mandatory = COALESCE(?, is_mandatory),
          sort_order = COALESCE(?, sort_order),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND academy_id = ?
    `).run(
      item_name ? item_name.trim() : null,
      is_mandatory !== undefined ? (is_mandatory ? 1 : 0) : null,
      sort_order !== undefined ? Number(sort_order) : null,
      id,
      req.academy.id
    );

    const updated = db.prepare('SELECT * FROM admission_checklist_templates WHERE id = ?').get(id);
    res.json({ success: true, template: updated, message: 'Checklist template updated' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/academy/admission-checklist/templates/:id
 * Removes or deactivates an admission checklist template
 */
academyRouter.delete('/admission-checklist/templates/:id', requireRole('academy_admin', 'super_admin'), (req, res) => {
  try {
    const db = req.tenantDb;
    const id = Number(req.params.id);
    db.prepare('UPDATE admission_checklist_templates SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND academy_id = ?')
      .run(id, req.academy.id);
    res.json({ success: true, message: 'Checklist template removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ==========================================================================
   ADVANCED SHIFT MANAGEMENT, MULTIPLE DAILY SLOTS, STAFF AVAILABILITY & SWAPS
   ========================================================================== */

/**
 * GET /api/academy/shifts/slots
 * Returns all configured shift templates / slots in the academy
 */
academyRouter.get('/shifts/slots', requirePermission(['view_schedules', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const branchId = req.query.branch_id ? Number(req.query.branch_id) : null;
    let query = `
      SELECT DISTINCT shift_name, start_time, end_time, shift_type, scheduled_hours, branch_id
      FROM employee_schedule_shifts
      WHERE is_working_day = 1
    `;
    const params = [];
    if (branchId) {
      query += ' AND (branch_id = ? OR branch_id IS NULL)';
      params.push(branchId);
    }
    query += ' ORDER BY start_time ASC';
    const slots = db.prepare(query).all(...params);
    res.json({ success: true, slots });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/slots
 * Creates or configures a new shift slot
 */
academyRouter.post('/shifts/slots', requirePermission(['create_shifts', 'edit_shifts', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const { shift_name, start_time, end_time, shift_type = 'regular', branch_id, break_duration_minutes = 0 } = req.body;
    if (!shift_name || !start_time || !end_time) {
      return res.status(400).json({ success: false, error: 'Shift name, start time, and end time are required' });
    }
    let grossMinutes = ScheduleService.timeToMinutes(end_time) - ScheduleService.timeToMinutes(start_time);
    if (grossMinutes < 0) grossMinutes += 1440; // overnight
    const scheduled_hours = Number(((grossMinutes - (Number(break_duration_minutes) || 0)) / 60).toFixed(2));
    res.status(201).json({
      success: true,
      slot: {
        shift_name,
        start_time,
        end_time,
        shift_type,
        branch_id: branch_id ? Number(branch_id) : null,
        scheduled_hours
      },
      message: 'Shift slot configured successfully'
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/shifts/employee/:userId
 * Retrieves effective work schedule, weekday shifts, and overrides for a staff member
 */
academyRouter.get('/shifts/employee/:userId', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);

    // Self-access or authorization check
    if (req.user.userId !== targetUserId && !hasPermission(req, ['view_schedules', 'manage_staff_payroll', 'all'])) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only view your own schedule' });
    }

    const dateStr = req.query.date || new Date().toISOString().split('T')[0];
    const schedule = ScheduleService.getEffectiveSchedule(db, targetUserId, dateStr);
    const overrides = db.prepare('SELECT * FROM employee_schedule_overrides WHERE user_id = ? ORDER BY override_date DESC LIMIT 50').all(targetUserId);

    res.json({ success: true, schedule, overrides });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/employee/:userId
 * Configures full schedule with multiple daily slots for an employee
 */
academyRouter.post('/shifts/employee/:userId', requirePermission(['create_shifts', 'edit_shifts', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);
    const { schedule_name, effective_from, effective_to, branch_id, shifts, notes } = req.body;

    if (!shifts || !Array.isArray(shifts) || shifts.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one shift slot is required' });
    }

    const result = ScheduleService.saveEmployeeSchedule(
      db,
      req.academy.id,
      targetUserId,
      { schedule_name, effective_from, effective_to, branch_id, notes },
      shifts,
      req.user.userId
    );

    res.status(201).json({ success: true, result, message: 'Employee work schedule saved successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/shifts/employee/:userId/day/:dayOfWeek
 * Modifies only a specific weekday's shifts without affecting other weekdays
 */
academyRouter.put('/shifts/employee/:userId/day/:dayOfWeek', requirePermission(['create_shifts', 'edit_shifts', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);
    const dayOfWeek = Number(req.params.dayOfWeek);
    const { shifts, schedule_id } = req.body;

    if (!shifts || !Array.isArray(shifts)) {
      return res.status(400).json({ success: false, error: 'Array of shifts is required' });
    }

    let schedId = schedule_id ? Number(schedule_id) : null;
    if (!schedId) {
      const activeSched = db.prepare('SELECT id FROM employee_work_schedules WHERE user_id = ? AND is_active = 1 ORDER BY effective_from DESC LIMIT 1').get(targetUserId);
      if (!activeSched) {
        return res.status(404).json({ success: false, error: 'No active schedule found for this employee to update' });
      }
      schedId = activeSched.id;
    }

    const result = ScheduleService.updateEmployeeScheduleShiftsForDay(
      db,
      schedId,
      targetUserId,
      dayOfWeek,
      shifts,
      req.user.userId
    );

    res.json({ success: true, result, message: `Shifts for day ${dayOfWeek} updated successfully` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/overrides
 * Creates a date-specific schedule override
 */
academyRouter.post('/shifts/overrides', requirePermission(['create_shifts', 'edit_shifts', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { user_id, override_date, schedule_action, shift_name, start_time, end_time, shift_type, reason, branch_id } = req.body;

    if (!user_id || !override_date) {
      return res.status(400).json({ success: false, error: 'User ID and override date are required' });
    }

    const result = ScheduleService.saveScheduleOverride(
      db,
      req.academy.id,
      Number(user_id),
      { override_date, schedule_action, shift_name, start_time, end_time, shift_type, reason, branch_id },
      req.user.userId
    );

    res.status(201).json({ success: true, result, message: 'Date schedule override created successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/shifts/overrides
 * Lists date schedule overrides
 */
academyRouter.get('/shifts/overrides', requirePermission(['view_schedules', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const userId = req.query.user_id ? Number(req.query.user_id) : null;
    const date = req.query.date || null;
    let query = `
      SELECT eso.*, u.name as user_name, br.name as branch_name
      FROM employee_schedule_overrides eso
      JOIN users u ON eso.user_id = u.id
      LEFT JOIN branches br ON eso.branch_id = br.id
      WHERE 1=1
    `;
    const params = [];
    if (userId) {
      query += ' AND eso.user_id = ?';
      params.push(userId);
    }
    if (date) {
      query += ' AND eso.override_date = ?';
      params.push(date);
    }
    query += ' ORDER BY eso.override_date DESC';
    const overrides = db.prepare(query).all(...params);
    res.json({ success: true, overrides });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/check-conflict
 * Real-time schedule and travel buffer conflict detection
 */
academyRouter.post('/shifts/check-conflict', requirePermission(['view_staff_availability', 'view_schedules', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const { user_id, coach_id, date, start_time, end_time, branch_id, travel_buffer_minutes } = req.body;

    if ((!user_id && !coach_id) || !date || !start_time || !end_time) {
      return res.status(400).json({ success: false, error: 'User/Coach ID, date, start time, and end time are required' });
    }

    const normDate = DateUtils.parseAndNormalizeDate(date, { fieldName: 'Date', required: true });
    const result = StaffAvailabilityService.checkSlotConflict(db, {
      userId: user_id ? Number(user_id) : null,
      coachId: coach_id ? Number(coach_id) : null,
      date: normDate,
      startTime: start_time,
      endTime: end_time,
      branchId: branch_id ? Number(branch_id) : null,
      travelBufferMinutes: travel_buffer_minutes !== undefined ? Number(travel_buffer_minutes) : 30
    });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/shifts/availability
 * Evaluates coach availability or searches available coaches for a given time window
 */
academyRouter.get('/shifts/availability', requirePermission(['view_staff_availability', 'view_schedules', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const date = req.query.date || DateUtils.getCurrentDateString();
    const startTime = req.query.start_time || '09:00';
    const endTime = req.query.end_time || '10:00';
    const branchId = req.query.branch_id ? Number(req.query.branch_id) : null;
    const coachId = req.query.coach_id ? Number(req.query.coach_id) : null;
    const userId = req.query.user_id ? Number(req.query.user_id) : null;

    if (coachId || userId) {
      const avail = StaffAvailabilityService.getCoachAvailability(db, {
        coachId,
        userId,
        date,
        startTime,
        endTime,
        branchId
      });
      return res.json({ success: true, availability: avail });
    }

    const availableCoaches = StaffAvailabilityService.findAvailableCoaches(
      db,
      req.academy.id,
      date,
      startTime,
      endTime,
      branchId
    );

    res.json({ success: true, date, startTime, endTime, coaches: availableCoaches });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/shifts/slot-attendance
 * Lists slot attendance records
 */
academyRouter.get('/shifts/slot-attendance', (req, res) => {
  try {
    const db = req.tenantDb;
    const date = req.query.date || null;
    const userId = req.query.user_id ? Number(req.query.user_id) : null;
    const branchId = req.query.branch_id ? Number(req.query.branch_id) : null;
    const status = req.query.status || null;

    // Permissions check
    if (userId && req.user.userId !== userId && !hasPermission(req, ['view_attendance', 'view_schedules', 'manage_staff_payroll', 'all'])) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only view your own attendance' });
    }

    let query = `
      SELECT sa.*, u.name as user_name, br.name as branch_name, b.name as batch_name
      FROM staff_slot_attendance sa
      JOIN users u ON sa.user_id = u.id
      LEFT JOIN branches br ON sa.branch_id = br.id
      LEFT JOIN batches b ON sa.batch_id = b.id
      WHERE 1=1
    `;
    const params = [];
    if (date) {
      query += ' AND sa.attendance_date = ?';
      params.push(date);
    }
    if (userId) {
      query += ' AND sa.user_id = ?';
      params.push(userId);
    }
    if (branchId) {
      query += ' AND sa.branch_id = ?';
      params.push(branchId);
    }
    if (status) {
      query += ' AND sa.status = ?';
      params.push(status);
    }
    query += ' ORDER BY sa.attendance_date DESC, sa.scheduled_start_time ASC';

    const records = db.prepare(query).all(...params);
    res.json({ success: true, records });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/slot-attendance/check-in
 * Records check-in to a specific work slot
 */
academyRouter.post('/shifts/slot-attendance/check-in', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = req.body.user_id ? Number(req.body.user_id) : req.user.userId;

    if (req.user.userId !== targetUserId && !hasPermission(req, ['modify_slot_attendance', 'manage_staff_payroll', 'all'])) {
      return res.status(403).json({ success: false, error: 'Access denied: Cannot check in for another employee' });
    }

    const record = ScheduleService.recordSlotCheckIn(db, req.academy.id, {
      ...req.body,
      user_id: targetUserId
    }, req.user.userId);

    res.status(201).json({ success: true, record, message: 'Slot check-in recorded successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/slot-attendance/check-out
 * Records check-out from a specific work slot
 */
academyRouter.post('/shifts/slot-attendance/check-out', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = req.body.user_id ? Number(req.body.user_id) : req.user.userId;

    if (req.user.userId !== targetUserId && !hasPermission(req, ['modify_slot_attendance', 'manage_staff_payroll', 'all'])) {
      return res.status(403).json({ success: false, error: 'Access denied: Cannot check out for another employee' });
    }

    const record = ScheduleService.recordSlotCheckOut(db, req.academy.id, {
      ...req.body,
      user_id: targetUserId
    }, req.user.userId);

    res.json({ success: true, record, message: 'Slot check-out recorded successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/slot-attendance/adjust
 * Authorized manual adjustment of slot attendance record
 */
academyRouter.post('/shifts/slot-attendance/adjust', requirePermission(['modify_slot_attendance', 'approve_attendance_adjustments', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const record = ScheduleService.adjustSlotAttendance(db, req.academy.id, req.body, req.user.userId);
    res.json({ success: true, record, message: 'Slot attendance adjusted successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/slot-attendance/auto-checkout
 * Automated slot check-out for expired slots
 */
academyRouter.post('/shifts/slot-attendance/auto-checkout', requirePermission(['modify_slot_attendance', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const result = ScheduleService.processAutomaticSlotCheckout(db, req.academy.id, req.body || {});
    res.json({ success: true, result, message: `Auto checkout processed ${result.processedCount} slot(s)` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/academy/shifts/swaps
 * Submit a shift swap request
 */
academyRouter.post('/shifts/swaps', async (req, res) => {
  try {
    const db = req.tenantDb;
    const requesterId = req.body.requester_id ? Number(req.body.requester_id) : req.user.userId;
    const recipientId = Number(req.body.recipient_id);

    if (req.user.userId !== requesterId && !hasPermission(req, ['manage_staff_payroll', 'all'])) {
      return res.status(403).json({ success: false, error: 'Access denied: Cannot request swap on behalf of another coach' });
    }

    const swap = await ScheduleService.requestShiftSwap(db, req.academy.id, {
      ...req.body,
      requester_id: requesterId,
      recipient_id: recipientId
    }, req.user.userId);

    res.status(201).json({ success: true, swap, message: 'Shift swap request submitted successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/shifts/swaps
 * Lists shift swap requests
 */
academyRouter.get('/shifts/swaps', (req, res) => {
  try {
    const db = req.tenantDb;
    const status = req.query.status || null;
    let query = `
      SELECT ss.*, req.name as requester_name, rec.name as recipient_name, br.name as branch_name
      FROM staff_shift_swaps ss
      JOIN users req ON ss.requester_id = req.id
      JOIN users rec ON ss.recipient_id = rec.id
      LEFT JOIN branches br ON ss.branch_id = br.id
      WHERE 1=1
    `;
    const params = [];
    if (status) {
      query += ' AND ss.status = ?';
      params.push(status);
    }
    // If not admin, only show swaps involving the logged-in user
    if (!hasPermission(req, ['approve_shift_swaps', 'manage_staff_payroll', 'all'])) {
      query += ' AND (ss.requester_id = ? OR ss.recipient_id = ?)';
      params.push(req.user.userId, req.user.userId);
    }
    query += ' ORDER BY ss.swap_date DESC';

    const swaps = db.prepare(query).all(...params);
    res.json({ success: true, swaps });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/academy/shifts/swaps/:id/review
 * Approves or rejects a shift swap request
 */
academyRouter.put('/shifts/swaps/:id/review', requirePermission(['approve_shift_swaps', 'manage_staff_payroll', 'all']), async (req, res) => {
  try {
    const db = req.tenantDb;
    const swapId = Number(req.params.id);
    const { status, rejection_reason } = req.body;

    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, error: "Status must be 'approved' or 'rejected'" });
    }

    const swap = await ScheduleService.reviewShiftSwap(db, req.academy.id, swapId, {
      status,
      rejectionReason: rejection_reason
    }, req.user.userId);

    res.json({ success: true, swap, message: `Shift swap ${status} successfully` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/shifts/reports/workload
 * Workload, daily/weekly schedules, and branch staffing report
 */
academyRouter.get('/shifts/reports/workload', requirePermission(['export_shift_reports', 'view_schedules', 'manage_staff_payroll', 'all']), (req, res) => {
  try {
    const db = req.tenantDb;
    const date = req.query.date || DateUtils.getCurrentDateString();
    const branchId = req.query.branch_id ? Number(req.query.branch_id) : null;

    // 1. Staff schedules for date
    const users = db.prepare(`
      SELECT u.id, u.name, u.role,
             COALESCE(uba.branch_id, c.branch_id, er.branch_id) as branch_id,
             b.name as branch_name
      FROM users u
      LEFT JOIN user_branch_assignments uba ON uba.user_id = u.id AND uba.is_primary = 1
      LEFT JOIN coaches c ON c.user_id = u.id
      LEFT JOIN employment_records er ON er.user_id = u.id AND er.status = 'active'
      LEFT JOIN branches b ON b.id = COALESCE(uba.branch_id, c.branch_id, er.branch_id)
      WHERE u.role IN ('coach', 'head_coach', 'academy_staff')
    `).all();
    const staffSchedules = [];

    for (const u of users) {
      if (branchId && Number(u.branch_id) !== branchId) continue;
      const dayExp = ScheduleService.getDayScheduleExpectation(db, u.id, date);
      staffSchedules.push({
        userId: u.id,
        name: u.name,
        role: u.role,
        branchId: u.branch_id,
        branchName: u.branch_name,
        dayType: dayExp.dayType,
        scheduledHours: dayExp.scheduledHours,
        shiftsCount: (dayExp.shifts || []).length,
        shifts: dayExp.shifts || []
      });
    }

    // 2. Branch-wise staffing summary
    const branchStaffing = db.prepare(`
      SELECT b.id as branch_id, b.name as branch_name,
             COUNT(DISTINCT COALESCE(uba.user_id, c.user_id)) as staff_count
      FROM branches b
      LEFT JOIN user_branch_assignments uba ON uba.branch_id = b.id
      LEFT JOIN coaches c ON c.branch_id = b.id
      GROUP BY b.id
    `).all();

    // 3. Today's slot attendance stats
    const slotStats = db.prepare(`
      SELECT 
        COUNT(*) as total_slots,
        SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) as present_count,
        SUM(CASE WHEN status = 'late' THEN 1 ELSE 0 END) as late_count,
        SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) as absent_count,
        SUM(attended_minutes) as total_attended_minutes
      FROM staff_slot_attendance
      WHERE attendance_date = ?
    `).get(date) || { total_slots: 0, present_count: 0, late_count: 0, absent_count: 0, total_attended_minutes: 0 };

    res.json({
      success: true,
      date,
      staffSchedules,
      branchStaffing,
      slotStats
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/academy/payroll/salary-breakdown/:userId
 * Detailed employee salary breakdown for a period
 */
academyRouter.get('/payroll/salary-breakdown/:userId', (req, res) => {
  try {
    const db = req.tenantDb;
    const targetUserId = Number(req.params.userId);

    if (req.user.userId !== targetUserId && !hasPermission(req, ['view_staff_salaries', 'manage_staff_payroll', 'all'])) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only view your own salary breakdown' });
    }

    const yearMonth = req.query.month || new Date().toISOString().slice(0, 7);
    const period = PayrollService.getOrCreatePeriod(db, req.academy.id, yearMonth);
    const statement = PayrollService.calculateEmployeeStatement(db, period.id, targetUserId, req.academy.id);

    let snapshot = {};
    if (statement.calculation_snapshot) {
      try {
        snapshot = JSON.parse(statement.calculation_snapshot);
      } catch (_) { }
    }

    res.json({
      success: true,
      userId: targetUserId,
      yearMonth,
      statement,
      snapshot
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});



