import mongoose from "mongoose";
import Attendance from "../models/Attendance.model.js";
import Teacher from "../models/Teacher.model.js";
import Student from "../models/Student.model.js";
import ClassModel from "../models/Class.model.js";
import Session from "../models/Session.model.js";
import User from "../models/User.model.js";
import AppSetting from "../models/AppSetting.model.js";
import Holiday from "../models/Holiday.model.js";
import { sendPushNotificationToTokens } from "./notification.service.js";

function normalizeString(value) {
  return String(value || "").trim();
}

function normalizeDateKeyInput(value = "") {
  const raw = normalizeString(value);
  if (!raw) {
    return "";
  }

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  const displayMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (displayMatch) {
    return `${displayMatch[3]}-${displayMatch[2]}-${displayMatch[1]}`;
  }

  return raw;
}

function isValidObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value);
}

function toUtcDateKey(dateValue = new Date()) {
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid date");
  }

  const year = date.getUTCFullYear();
  const month = `${date.getUTCMonth() + 1}`.padStart(2, "0");
  const day = `${date.getUTCDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function dateKeyToUtcDate(dateKey) {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

function getTodayUtcDateKey() {
  return toUtcDateKey(new Date());
}

function toLocalDateKey(dateValue = new Date()) {
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid date");
  }

  // Use Asia/Kolkata (IST) explicitly so the server's system timezone does not
  // affect date calculations. Keeps "today" consistent for Indian schools
  // regardless of where the backend is hosted.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return `${year}-${month}-${day}`;
}

function getTodayLocalDateKey() {
  return toLocalDateKey(new Date());
}

function parseLocalDateKeyToTimestamp(dateKey) {
  const normalized = normalizeDateKeyInput(dateKey);
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error("date must be in YYYY-MM-DD or DD/MM/YYYY format");
  }

  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, monthIndex, day, 0, 0, 0, 0);
  return date.getTime();
}

function compareDateKeys(leftDateKey, rightDateKey) {
  const left = parseLocalDateKeyToTimestamp(leftDateKey);
  const right = parseLocalDateKeyToTimestamp(rightDateKey);
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

function formatDisplayDateKey(dateKey) {
  const normalized = normalizeDateKeyInput(dateKey);
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return normalized;
  }
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function parseDateInputOrToday(rawDate) {
  const value = normalizeDateKeyInput(rawDate);
  const dateKey = value || getTodayLocalDateKey();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error("date must be in YYYY-MM-DD or DD/MM/YYYY format");
  }
  return dateKey;
}

function parseDateRange(query = {}) {
  const from = normalizeDateKeyInput(query.from);
  const to = normalizeDateKeyInput(query.to);

  const fromKey = from || null;
  const toKey = to || null;

  if (fromKey && !/^\d{4}-\d{2}-\d{2}$/.test(fromKey)) {
    throw new Error("from must be in YYYY-MM-DD or DD/MM/YYYY format");
  }

  if (toKey && !/^\d{4}-\d{2}-\d{2}$/.test(toKey)) {
    throw new Error("to must be in YYYY-MM-DD or DD/MM/YYYY format");
  }

  if (fromKey && toKey && compareDateKeys(fromKey, toKey) > 0) {
    throw new Error("from cannot be greater than to");
  }

  return { fromKey, toKey };
}

function calculatePercentage(present, total) {
  if (!total) return 0;
  return Number(((present / total) * 100).toFixed(2));
}

async function getGlobalAppSetting() {
  return AppSetting.findOneAndUpdate(
    { key: "global" },
    {
      $setOnInsert: {
        key: "global",
        teacherPastAttendanceEnabled: false,
        allowTeacherHolidayMark: false,
      },
    },
    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: true,
    }
  ).lean();
}

async function isTeacherPastAttendanceEnabled() {
  const settings = await getGlobalAppSetting();
  return Boolean(settings?.teacherPastAttendanceEnabled);
}

async function isTeacherHolidayMarkEnabled() {
  const settings = await getGlobalAppSetting();
  return Boolean(settings?.allowTeacherHolidayMark);
}

function formatTeacherAttendancePolicy(settings) {
  return {
    canMarkPastDates: Boolean(settings?.teacherPastAttendanceEnabled),
    allowTeacherHolidayMark: Boolean(settings?.allowTeacherHolidayMark),
    updatedAt: settings?.updatedAt || null,
    updatedByName: String(settings?.teacherPastAttendanceUpdatedByName || "").trim(),
    holidayUpdatedByName: String(settings?.allowTeacherHolidayMarkUpdatedByName || "").trim(),
  };
}

async function getClassOrThrow(classId) {
  if (!isValidObjectId(classId)) {
    throw new Error("Invalid class ID");
  }

  const row = await ClassModel.findById(classId).lean();
  if (!row) throw new Error("Class not found");
  return row;
}

async function getTeacherClassAuthOrThrow(teacherId, classId) {
  if (!isValidObjectId(teacherId)) {
    throw new Error("Invalid teacher ID");
  }

  const teacher = await Teacher.findById(teacherId).select("_id name classTeacherOf status").lean();
  if (!teacher) throw new Error("Teacher not found");
  if (teacher.status !== "active") throw new Error("Account inactive");

  if (String(teacher.classTeacherOf) !== String(classId)) {
    throw new Error("You can only manage attendance for your class");
  }

  return teacher;
}

async function getSessionByDateKeyOrThrow(dateKey) {
  const session = await getSessionByDateKey(dateKey);
  if (!session) {
    throw new Error("No academic session found for selected date");
  }
  return session;
}

async function getSessionByDateKey(dateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error("date must be in YYYY-MM-DD format");
  }

  const date = dateKeyToUtcDate(dateKey);
  const dayStart = new Date(date);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayEnd = new Date(date);
  dayEnd.setUTCHours(23, 59, 59, 999);

  return Session.findOne({
    startDate: { $lte: dayEnd },
    endDate: { $gte: dayStart },
  })
    .sort({ startDate: -1 })
    .lean();
}

async function getActiveSession() {
  return Session.findOne({ isActive: true }).lean();
}

async function resolveSessionForClassAttendance(dateKey) {
  const todayKey = getTodayLocalDateKey();
  const [activeSession, sessionByDate] = await Promise.all([
    getActiveSession(),
    getSessionByDateKey(dateKey),
  ]);

  if (dateKey === todayKey && activeSession?._id) {
    return activeSession;
  }

  if (sessionByDate?._id) {
    return sessionByDate;
  }

  if (activeSession?._id) {
    return activeSession;
  }

  throw new Error("No academic session found for selected date");
}

async function resolveSummarySessionOrThrow(query = {}, dateKey) {
  const requestedSessionId = normalizeString(query.sessionId);

  if (requestedSessionId) {
    if (!isValidObjectId(requestedSessionId)) {
      throw new Error("Invalid session ID");
    }
    const row = await Session.findById(requestedSessionId).lean();
    if (!row) throw new Error("Session not found");
    return row;
  }

  const activeSession = await getActiveSession();
  if (activeSession?._id) {
    return activeSession;
  }

  return getSessionByDateKeyOrThrow(dateKey);
}

async function getStudentsByClassSession(classId, sessionId) {
  return Student.find({
    classId,
    sessionId,
    status: "active",
  })
    .select("_id name scholarNumber classId sessionId fcmToken")
    .sort({ name: 1 })
    .lean();
}

function buildClassAttendanceResponse(classRow, attendanceDoc, students, holidayDoc = null) {
  const isHoliday = Boolean(holidayDoc);
  const records = isHoliday ? [] : attendanceDoc?.records || [];
  const presentStudents = records.filter((item) => item.status === "present");
  const absentStudents = records.filter((item) => item.status === "absent");
  const statusByStudentId = new Map(records.map((item) => [String(item.studentId), item.status]));
  const allStudents = students.map((student) => ({
    studentId: student._id,
    studentName: student.name,
    scholarNumber: student.scholarNumber,
    status: isHoliday ? "holiday" : statusByStudentId.get(String(student._id)) || "not_marked",
  }));

  const totalStudents = students.length || records.length;
  const presentCount = presentStudents.length;
  const absentCount = absentStudents.length;

  return {
    class: {
      id: classRow._id,
      name: classRow.name,
      section: classRow.section,
    },
    isHoliday,
    attendanceTaken: isHoliday ? false : Boolean(attendanceDoc),
    date: holidayDoc?.dateKey || attendanceDoc?.dateKey || null,
    presentCount,
    absentCount,
    totalStudents,
    presentPercentage: calculatePercentage(presentCount, totalStudents),
    presentStudents,
    absentStudents,
    allStudents,
  };
}

function resolveStatusMap(students, payload = {}) {
  const attendanceArray = Array.isArray(payload.attendance) ? payload.attendance : [];
  const presentStudentIds = Array.isArray(payload.presentStudentIds)
    ? payload.presentStudentIds.map((item) => normalizeString(item))
    : [];

  if (attendanceArray.length === 0 && presentStudentIds.length === 0) {
    throw new Error("Provide attendance array or presentStudentIds");
  }

  const studentMap = new Map(students.map((row) => [String(row._id), row]));
  const statusMap = new Map(students.map((row) => [String(row._id), "absent"]));

  for (const studentId of presentStudentIds) {
    if (!studentMap.has(studentId)) {
      throw new Error(`Student ${studentId} does not belong to this class`);
    }
    statusMap.set(studentId, "present");
  }

  for (const item of attendanceArray) {
    const studentId = normalizeString(item.studentId);
    const status = normalizeString(item.status).toLowerCase();

    if (!studentMap.has(studentId)) {
      throw new Error(`Student ${studentId} does not belong to this class`);
    }
    if (!["present", "absent"].includes(status)) {
      throw new Error("status must be present or absent");
    }

    statusMap.set(studentId, status);
  }

  return students.map((student) => ({
    studentId: student._id,
    studentName: student.name,
    scholarNumber: student.scholarNumber,
    status: statusMap.get(String(student._id)) || "absent",
  }));
}

function buildAttendanceRangeFilter(fromKey, toKey) {
  if (!fromKey && !toKey) return {};

  if (fromKey && toKey) {
    return { dateKey: { $gte: fromKey, $lte: toKey } };
  }

  if (fromKey) {
    return { dateKey: { $gte: fromKey } };
  }

  return { dateKey: { $lte: toKey } };
}

async function dispatchAttendanceNotifications({ classRow, dateKey, records, students }) {
  const tokenEntries = records
    .map((record) => {
      const student = students.find((item) => String(item._id) === String(record.studentId));
      const token = normalizeString(student?.fcmToken);
      if (!token) return null;
      return {
        token,
        status: record.status,
      };
    })
    .filter(Boolean);

  if (!tokenEntries.length) {
    return;
  }

  const presentTokens = [...new Set(tokenEntries.filter((item) => item.status === "present").map((item) => item.token))];
  const absentTokens = [...new Set(tokenEntries.filter((item) => item.status === "absent").map((item) => item.token))];

  const commonData = {
    type: "attendance_marked",
    targetTab: "attendance",
    classId: String(classRow?._id || ""),
    className: String(classRow?.name || ""),
    classSection: String(classRow?.section || ""),
    date: String(dateKey || ""),
  };

  const [presentDelivery, absentDelivery] = await Promise.all([
    presentTokens.length
      ? sendPushNotificationToTokens(presentTokens, {
        title: "Attendance Marked",
        body: `Marked Present for ${classRow?.name || "class"} ${classRow?.section || ""} on ${dateKey}.`,
        data: { ...commonData, attendanceStatus: "present" },
      })
      : Promise.resolve(null),
    absentTokens.length
      ? sendPushNotificationToTokens(absentTokens, {
        title: "Attendance Marked",
        body: `Marked Absent for ${classRow?.name || "class"} ${classRow?.section || ""} on ${dateKey}.`,
        data: { ...commonData, attendanceStatus: "absent" },
      })
      : Promise.resolve(null),
  ]);

  const invalidTokens = [
    ...(Array.isArray(presentDelivery?.invalidTokens) ? presentDelivery.invalidTokens : []),
    ...(Array.isArray(absentDelivery?.invalidTokens) ? absentDelivery.invalidTokens : []),
  ];

  if (invalidTokens.length > 0) {
    await Student.updateMany({ fcmToken: { $in: invalidTokens } }, { $set: { fcmToken: null } });
  }
}

async function resolveReportDateRange(query = {}) {
  const { fromKey, toKey } = parseDateRange(query);

  if (fromKey || toKey) {
    return { fromKey, toKey };
  }

  const activeSession = await getActiveSession();
  if (activeSession?._id) {
    return { fromKey: null, toKey: null };
  }

  const todayKey = getTodayUtcDateKey();
  const session = await getSessionByDateKeyOrThrow(todayKey);

  return {
    fromKey: toUtcDateKey(session.startDate),
    toKey: toUtcDateKey(session.endDate),
  };
}

async function resolveSessionRowForStudentReport(query = {}, student = {}) {
  const requestedSessionId = normalizeString(query.sessionId);

  if (requestedSessionId) {
    if (!isValidObjectId(requestedSessionId)) {
      throw new Error("Invalid session ID");
    }

    const sessionRow = await Session.findById(requestedSessionId).lean();
    if (!sessionRow) {
      throw new Error("Session not found");
    }

    return {
      sessionRow,
      sessionFilter: { sessionId: new mongoose.Types.ObjectId(requestedSessionId) },
    };
  }

  const activeSession = await getActiveSession();
  if (activeSession?._id) {
    return {
      sessionRow: activeSession,
      sessionFilter: { sessionId: activeSession._id },
    };
  }

  const studentSessionId = String(student?.sessionId || "");
  if (!studentSessionId) {
    return { sessionRow: null, sessionFilter: {} };
  }

  if (!isValidObjectId(studentSessionId)) {
    throw new Error("Invalid session ID");
  }

  const sessionRow = await Session.findById(studentSessionId).lean();
  if (!sessionRow) {
    throw new Error("Session not found");
  }

  return {
    sessionRow,
    sessionFilter: { sessionId: new mongoose.Types.ObjectId(studentSessionId) },
  };
}

async function resolveReportDateRangeForQuery(query = {}, sessionRow = null) {
  const { fromKey, toKey } = parseDateRange(query);
  if (fromKey || toKey) {
    return { fromKey, toKey };
  }

  // Session-scoped reports should include all marked dates for that session.
  // Calendar session endDate can be earlier than real attendance dates.
  if (sessionRow?._id) {
    return { fromKey: null, toKey: null };
  }

  return resolveReportDateRange(query);
}

export async function markMyClassAttendance(teacherId, classId, payload = {}) {
  const teacher = await getTeacherClassAuthOrThrow(teacherId, classId);
  const classRow = await getClassOrThrow(classId);

  const dateKey = parseDateInputOrToday(payload.date);
  const todayKey = getTodayLocalDateKey();
  const canEditPastDates = await isTeacherPastAttendanceEnabled();

  if (compareDateKeys(dateKey, todayKey) > 0) {
    throw new Error(`Attendance cannot be marked for future dates. Today is ${formatDisplayDateKey(todayKey)}`);
  }

  if (compareDateKeys(dateKey, todayKey) < 0 && !canEditPastDates) {
    throw new Error("Past date attendance is locked by admin settings");
  }

  const session = await resolveSessionForClassAttendance(dateKey);
  const holiday = await Holiday.findOne({ classId, sessionId: session._id, dateKey }).lean();
  if (holiday) {
    throw new Error("This day is marked as holiday. Remove holiday first to mark attendance");
  }

  const students = await getStudentsByClassSession(classId, session._id);

  if (students.length === 0) {
    throw new Error("No active students found in this class for the selected session");
  }

  const records = resolveStatusMap(students, payload);

  const attendance = await Attendance.findOneAndUpdate(
    {
      classId,
      sessionId: session._id,
      dateKey,
    },
    {
      $set: {
        classId,
        sessionId: session._id,
        date: dateKeyToUtcDate(dateKey),
        dateKey,
        markedBy: teacherId,
        markedByModel: "Teacher",
        markedByRole: "teacher",
        markedByName: teacher?.name || "",
        records,
      },
    },
    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: true,
    }
  ).lean();

  await dispatchAttendanceNotifications({ classRow, dateKey, records, students });

  return buildClassAttendanceResponse(classRow, attendance, students);
}

export async function getTeacherAttendancePolicy() {
  const settings = await getGlobalAppSetting();
  return formatTeacherAttendancePolicy(settings);
}

export async function updateTeacherAttendancePolicy(adminId, payload = {}) {
  const admin = await User.findById(adminId).select("_id name role status").lean();
  if (!admin) {
    throw new Error("Admin not found");
  }
  if (admin.role !== "admin") {
    throw new Error("Admin access only");
  }
  if (admin.status !== "active") {
    throw new Error("Account inactive");
  }

  const hasPast = typeof payload?.canMarkPastDates === "boolean";
  const hasHoliday = typeof payload?.allowTeacherHolidayMark === "boolean";
  if (!hasPast && !hasHoliday) {
    throw new Error("Provide canMarkPastDates or allowTeacherHolidayMark");
  }

  const $set = {};
  if (hasPast) {
    $set.teacherPastAttendanceEnabled = payload.canMarkPastDates;
    $set.teacherPastAttendanceUpdatedBy = admin._id;
    $set.teacherPastAttendanceUpdatedByName = admin.name || "Admin";
  }
  if (hasHoliday) {
    $set.allowTeacherHolidayMark = payload.allowTeacherHolidayMark;
    $set.allowTeacherHolidayMarkUpdatedBy = admin._id;
    $set.allowTeacherHolidayMarkUpdatedByName = admin.name || "Admin";
  }

  const settings = await AppSetting.findOneAndUpdate(
    { key: "global" },
    {
      $set,
      $setOnInsert: {
        key: "global",
      },
    },
    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: true,
    }
  ).lean();

  return formatTeacherAttendancePolicy(settings);
}

export async function getMyClassAttendanceByDate(teacherId, classId, query = {}) {
  await getTeacherClassAuthOrThrow(teacherId, classId);
  const classRow = await getClassOrThrow(classId);

  const dateKey = parseDateInputOrToday(query.date);
  const session = await resolveSessionForClassAttendance(dateKey);

  const [attendance, holiday, students] = await Promise.all([
    Attendance.findOne({ classId, sessionId: session._id, dateKey }).lean(),
    Holiday.findOne({ classId, sessionId: session._id, dateKey }).lean(),
    getStudentsByClassSession(classId, session._id),
  ]);

  return buildClassAttendanceResponse(classRow, attendance, students, holiday);
}

export async function markMyClassHoliday(teacherId, classId, payload = {}) {
  const teacher = await getTeacherClassAuthOrThrow(teacherId, classId);
  const classRow = await getClassOrThrow(classId);

  if (!(await isTeacherHolidayMarkEnabled())) {
    throw new Error("Holiday marking is locked by admin settings");
  }

  const dateKey = parseDateInputOrToday(payload.date);
  const todayKey = getTodayLocalDateKey();
  if (compareDateKeys(dateKey, todayKey) > 0) {
    throw new Error(`Holiday cannot be marked for future dates. Today is ${formatDisplayDateKey(todayKey)}`);
  }

  const session = await resolveSessionForClassAttendance(dateKey);
  const students = await getStudentsByClassSession(classId, session._id);

  const holiday = await Holiday.findOneAndUpdate(
    { classId, sessionId: session._id, dateKey },
    {
      $set: {
        classId,
        sessionId: session._id,
        date: dateKeyToUtcDate(dateKey),
        dateKey,
        markedBy: teacherId,
        markedByName: teacher?.name || "",
      },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();

  await Attendance.deleteOne({ classId, sessionId: session._id, dateKey });
  return buildClassAttendanceResponse(classRow, null, students, holiday);
}

export async function unmarkMyClassHoliday(teacherId, classId, query = {}) {
  await getTeacherClassAuthOrThrow(teacherId, classId);
  const classRow = await getClassOrThrow(classId);

  if (!(await isTeacherHolidayMarkEnabled())) {
    throw new Error("Holiday marking is locked by admin settings");
  }

  const dateKey = parseDateInputOrToday(query.date);
  const session = await resolveSessionForClassAttendance(dateKey);
  const deleted = await Holiday.findOneAndDelete({ classId, sessionId: session._id, dateKey }).lean();
  if (!deleted) {
    throw new Error("No holiday found for selected date");
  }

  const students = await getStudentsByClassSession(classId, session._id);
  return buildClassAttendanceResponse(classRow, null, students, null);
}

export async function getMyStudentAttendanceReport(teacherId, classId, studentId, query = {}) {
  await getTeacherClassAuthOrThrow(teacherId, classId);
  await getClassOrThrow(classId);

  if (!isValidObjectId(studentId)) {
    throw new Error("Invalid student ID");
  }

  const student = await Student.findById(studentId)
    .select("_id name scholarNumber classId sessionId status")
    .lean();

  if (!student) throw new Error("Student not found");
  if (String(student.classId) !== String(classId)) {
    throw new Error("Student does not belong to this class");
  }

  const { fromKey, toKey } = await resolveReportDateRange(query);
  const dateFilter = buildAttendanceRangeFilter(fromKey, toKey);

  const attendanceDocs = await Attendance.find({
    classId,
    ...dateFilter,
  })
    .select("dateKey records")
    .sort({ dateKey: 1 })
    .lean();

  const daily = attendanceDocs.map((doc) => {
    const studentRecord = (doc.records || []).find(
      (item) => String(item.studentId) === String(student._id)
    );

    return {
      date: doc.dateKey,
      status: studentRecord?.status || "absent",
    };
  });

  const totalDays = daily.length;
  const presentDays = daily.filter((item) => item.status === "present").length;
  const absentDays = totalDays - presentDays;

  return {
    student: {
      id: student._id,
      name: student.name,
      scholarNumber: student.scholarNumber,
      classId: student.classId,
      sessionId: student.sessionId,
    },
    from: fromKey,
    to: toKey,
    totalDays,
    presentDays,
    absentDays,
    presentPercentage: calculatePercentage(presentDays, totalDays),
    daily,
  };
}

export async function getAdminAttendanceDateSummary(query = {}) {
  const dateKey = parseDateInputOrToday(query.date);
  const session = await resolveSummarySessionOrThrow(query, dateKey);

  const [classes, attendanceDocs, studentCounts] = await Promise.all([
    ClassModel.find({}).select("_id name section").sort({ name: 1, section: 1 }).lean(),
    Attendance.find({ sessionId: session._id, dateKey }).select("classId records dateKey").lean(),
    Student.aggregate([
      {
        $match: {
          sessionId: new mongoose.Types.ObjectId(String(session._id)),
          status: "active",
        },
      },
      {
        $group: {
          _id: "$classId",
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const attendanceMap = new Map(attendanceDocs.map((doc) => [String(doc.classId), doc]));
  const studentCountMap = new Map(studentCounts.map((item) => [String(item._id), item.count]));

  const rows = classes.map((classRow) => {
    const attendance = attendanceMap.get(String(classRow._id));
    const totalStudents = studentCountMap.get(String(classRow._id)) || 0;
    const presentCount = attendance
      ? (attendance.records || []).filter((item) => item.status === "present").length
      : 0;
    const absentCount = attendance
      ? (attendance.records || []).filter((item) => item.status === "absent").length
      : 0;

    return {
      class: {
        id: classRow._id,
        name: classRow.name,
        section: classRow.section,
      },
      attendanceTaken: Boolean(attendance),
      date: dateKey,
      totalStudents,
      presentCount,
      absentCount,
      presentPercentage: calculatePercentage(presentCount, totalStudents),
    };
  });

  return {
    date: dateKey,
    session: {
      id: session._id,
      name: session.name,
      startDate: session.startDate,
      endDate: session.endDate,
    },
    data: rows,
  };
}

export async function getAdminDashboardSummary(query = {}) {
  const requestedDate = normalizeString(query.date);
  const todayKey = getTodayLocalDateKey();

  if (requestedDate && compareDateKeys(parseDateInputOrToday(requestedDate), todayKey) !== 0) {
    throw new Error(`Dashboard summary is only available for today (${formatDisplayDateKey(todayKey)})`);
  }

  const dateKey = todayKey;
  const session = await resolveSummarySessionOrThrow(query, dateKey);

  const [totalStudents, totalTeachers, totalClasses, attendanceDocs] = await Promise.all([
    Student.countDocuments({ status: "active", sessionId: session._id }),
    Teacher.countDocuments({ status: "active" }),
    ClassModel.countDocuments({}),
    Attendance.find({ sessionId: session._id, dateKey }).select("records").lean(),
  ]);

  const presentCount = attendanceDocs.reduce((sum, doc) => {
    const presentInClass = (doc.records || []).filter((item) => item.status === "present").length;
    return sum + presentInClass;
  }, 0);

  const absentCount = attendanceDocs.reduce((sum, doc) => {
    const absentInClass = (doc.records || []).filter((item) => item.status === "absent").length;
    return sum + absentInClass;
  }, 0);

  return {
    totalStudents,
    totalTeachers,
    totalClasses,
    todayAttendance: {
      date: dateKey,
      attendanceTaken: attendanceDocs.length > 0,
      presentCount,
      absentCount,
      totalStudents,
      presentPercentage: calculatePercentage(presentCount, totalStudents),
    },
  };
}

export async function getAdminClassAttendanceByDate(classId, query = {}) {
  const classRow = await getClassOrThrow(classId);
  const dateKey = parseDateInputOrToday(query.date);
  // Keep admin class detail aligned with admin date-summary session selection.
  // Otherwise summary can show counts while detail resolves another session and returns 0/0/0.
  const session = await resolveSummarySessionOrThrow(query, dateKey);

  let [attendance, holiday, students] = await Promise.all([
    Attendance.findOne({ classId, sessionId: session._id, dateKey }).lean(),
    Holiday.findOne({ classId, sessionId: session._id, dateKey }).lean(),
    getStudentsByClassSession(classId, session._id),
  ]);

  // Safety fallback:
  // In some environments class summary can reflect attendance from a different
  // resolved session for the same date. If that happens, return the most recent
  // attendance for this class/date so admin modal still shows actual student list.
  if (!attendance && !holiday) {
    const fallbackAttendance = await Attendance.findOne({ classId, dateKey })
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean();

    if (fallbackAttendance) {
      attendance = fallbackAttendance;
      students = await getStudentsByClassSession(classId, fallbackAttendance.sessionId);
    }
  }

  if (!holiday) {
    holiday = await Holiday.findOne({ classId, dateKey }).sort({ updatedAt: -1, createdAt: -1 }).lean();
  }

  return buildClassAttendanceResponse(classRow, attendance, students, holiday);
}

export async function updateAdminStudentAttendanceByDate(adminId, classId, studentId, payload = {}) {
  await getClassOrThrow(classId);

  if (!isValidObjectId(studentId)) {
    throw new Error("Invalid student ID");
  }

  const dateKey = parseDateInputOrToday(payload.date);
  const requestedStatus = normalizeString(payload.status).toLowerCase();
  if (!["present", "absent"].includes(requestedStatus)) {
    throw new Error("status must be present or absent");
  }

  const session = await resolveSessionForClassAttendance(dateKey);
  const students = await getStudentsByClassSession(classId, session._id);
  if (!students.length) {
    throw new Error("No active students found in this class for selected session");
  }

  const targetStudent = students.find((item) => String(item._id) === String(studentId));
  if (!targetStudent) {
    throw new Error("Student does not belong to this class for selected session");
  }

  const admin = await User.findById(adminId).select("_id name").lean();
  if (!admin) {
    throw new Error("Admin not found");
  }

  const existing = await Attendance.findOne({
    classId,
    sessionId: session._id,
    dateKey,
  }).lean();

  const statusMap = new Map(
    (existing?.records || []).map((item) => [String(item.studentId), item.status])
  );
  statusMap.set(String(targetStudent._id), requestedStatus);

  const records = students.map((student) => ({
    studentId: student._id,
    studentName: student.name,
    scholarNumber: student.scholarNumber,
    status: statusMap.get(String(student._id)) || "absent",
  }));

  const attendance = await Attendance.findOneAndUpdate(
    {
      classId,
      sessionId: session._id,
      dateKey,
    },
    {
      $set: {
        classId,
        sessionId: session._id,
        date: dateKeyToUtcDate(dateKey),
        dateKey,
        markedBy: admin._id,
        markedByModel: "User",
        markedByRole: "admin",
        markedByName: admin.name || "Admin",
        records,
      },
    },
    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: true,
    }
  ).lean();

  const classRow = await getClassOrThrow(classId);
  return buildClassAttendanceResponse(classRow, attendance, students);
}

export async function getAdminStudentAttendanceReport(classId, studentId, query = {}) {
  if (!isValidObjectId(studentId)) {
    throw new Error("Invalid student ID");
  }

  const student = await Student.findById(studentId)
    .select("_id name scholarNumber classId sessionId status")
    .lean();

  if (!student) throw new Error("Student not found");
  if (!student.classId) throw new Error("Student class not assigned");

  const effectiveClassId = student.classId;
  await getClassOrThrow(effectiveClassId);

  const { sessionRow, sessionFilter } = await resolveSessionRowForStudentReport(query, student);
  // Prefer full active-session history. Calendar endDate can lag behind real marked dates.
  const requestedRange = parseDateRange(query);
  const hasExplicitRange = Boolean(requestedRange.fromKey || requestedRange.toKey);
  const { fromKey, toKey } = hasExplicitRange
    ? requestedRange
    : { fromKey: null, toKey: null };
  const dateFilter = hasExplicitRange ? buildAttendanceRangeFilter(fromKey, toKey) : {};

  let attendanceDocs = await Attendance.find({
    classId: effectiveClassId,
    ...sessionFilter,
    ...dateFilter,
  })
    .select("dateKey records sessionId")
    .sort({ dateKey: 1 })
    .lean();

  // If date filter hid valid session marks, fall back to full session history.
  if (!attendanceDocs.length && Object.keys(sessionFilter).length > 0) {
    attendanceDocs = await Attendance.find({
      classId: effectiveClassId,
      ...sessionFilter,
    })
      .select("dateKey records sessionId")
      .sort({ dateKey: 1 })
      .lean();
  }

  if (!attendanceDocs.length) {
    const activeSession = await getActiveSession();
    if (activeSession?._id) {
      attendanceDocs = await Attendance.find({
        classId: effectiveClassId,
        sessionId: activeSession._id,
      })
        .select("dateKey records sessionId")
        .sort({ dateKey: 1 })
        .lean();
    }
  }

  // Last resort: class attendance for this student across any session.
  if (!attendanceDocs.length) {
    attendanceDocs = await Attendance.find({
      classId: effectiveClassId,
      "records.studentId": student._id,
    })
      .select("dateKey records sessionId")
      .sort({ dateKey: 1 })
      .lean();
  }

  const daily = attendanceDocs
    .map((doc) => {
      const studentRecord = (doc.records || []).find(
        (item) => String(item.studentId) === String(student._id)
      );

      if (!studentRecord) {
        return null;
      }

      return {
        date: doc.dateKey,
        status: studentRecord.status,
      };
    })
    .filter(Boolean);

  const totalDays = daily.length;
  const presentDays = daily.filter((item) => item.status === "present").length;
  const absentDays = totalDays - presentDays;

  return {
    student: {
      id: student._id,
      name: student.name,
      scholarNumber: student.scholarNumber,
      classId: student.classId,
      sessionId: student.sessionId,
    },
    session: sessionRow
      ? {
          id: sessionRow._id,
          name: sessionRow.name,
          startDate: sessionRow.startDate,
          endDate: sessionRow.endDate,
        }
      : null,
    from: fromKey,
    to: toKey,
    totalDays,
    presentDays,
    absentDays,
    presentPercentage: calculatePercentage(presentDays, totalDays),
    daily,
  };
}

export async function getStudentMyAttendanceReport(studentId, query = {}) {
  if (!isValidObjectId(studentId)) {
    throw new Error("Invalid student ID");
  }

  const student = await Student.findById(studentId)
    .select("_id name scholarNumber classId sessionId status")
    .lean();

  if (!student) throw new Error("Student not found");

  const { fromKey, toKey } = await resolveReportDateRange(query);
  const dateFilter = buildAttendanceRangeFilter(fromKey, toKey);

  const [attendanceDocs, holidayDocs] = await Promise.all([
    Attendance.find({
      classId: student.classId,
      ...dateFilter,
    })
      .select("dateKey records")
      .sort({ dateKey: 1 })
      .lean(),
    Holiday.find({
      classId: student.classId,
      ...dateFilter,
    })
      .select("dateKey")
      .lean(),
  ]);

  const holidayKeys = new Set(holidayDocs.map((item) => item.dateKey));
  const attendanceByDate = new Map(attendanceDocs.map((doc) => [doc.dateKey, doc]));
  const dateKeys = [...new Set([...attendanceByDate.keys(), ...holidayKeys])].sort();

  const daily = dateKeys.map((dateKey) => {
    if (holidayKeys.has(dateKey)) {
      return { date: dateKey, status: "holiday" };
    }

    const doc = attendanceByDate.get(dateKey);
    const studentRecord = (doc?.records || []).find(
      (item) => String(item.studentId) === String(student._id)
    );

    return {
      date: dateKey,
      status: studentRecord?.status || "absent",
    };
  });

  const countedDays = daily.filter((item) => item.status !== "holiday");
  const totalDays = countedDays.length;
  const presentDays = countedDays.filter((item) => item.status === "present").length;
  const absentDays = totalDays - presentDays;
  const holidayDays = daily.filter((item) => item.status === "holiday").length;

  return {
    student: {
      id: student._id,
      name: student.name,
      scholarNumber: student.scholarNumber,
      classId: student.classId,
      sessionId: student.sessionId,
    },
    from: fromKey,
    to: toKey,
    totalDays,
    presentDays,
    absentDays,
    holidayDays,
    presentPercentage: calculatePercentage(presentDays, totalDays),
    daily,
  };
}
