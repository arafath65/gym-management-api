"use strict";

const MAX_ROWS = 10000;
const FOLLOW_UP_DAYS = 30;
const MEASURES = Object.freeze({
  weight_kg: "Weight (kg)",
  bmi: "BMI (kg/m2)",
  height_cm: "Height (cm)",
  waist_cm: "Waist (cm)",
  arms_cm: "Arms (cm)",
  chest_cm: "Chest (cm)",
  hips_cm: "Hips (cm)",
  thigh_cm: "Thigh (cm)",
  calves_cm: "Calves (cm)",
});
const CHANGE_MEASURES = Object.freeze({
  weight_kg: ["weight_change_kg", "Weight change (kg)"],
  bmi: ["bmi_change", "BMI change"],
  waist_cm: ["waist_change_cm", "Waist change (cm)"],
});

function scopePlaceholders(ids) {
  if (!Array.isArray(ids) || ids.length === 0 ||
      ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw Object.assign(new Error("No authorized branch was selected."), { statusCode: 403 });
  }
  return ids.map(() => "?").join(", ");
}

function ensureComplete(rows) {
  if (rows.length > MAX_ROWS) {
    throw Object.assign(new Error(
      "The fitness report exceeds 10,000 rows. Choose a shorter period or a single branch."
    ), { statusCode: 422 });
  }
}

function valueOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function buildProgressQuery({ organizationId, ids, from, to }) {
  const branches = scopePlaceholders(ids);
  return {
    sql: `SELECT p.id AS assessment_id, p.member_id,
        DATE_FORMAT(p.measurement_date, '%Y-%m-%d') AS measurement_date,
        DATE_FORMAT(p.measurement_date, '%Y-%m') AS measurement_month,
        m.full_name AS member_name, m.member_code, b.name AS branch_name,
        ${Object.keys(MEASURES).map(key => "p." + key).join(", ")}
      FROM member_fitness_progress p
      JOIN members m ON m.organization_id = p.organization_id AND m.id = p.member_id
      JOIN branches b ON b.organization_id = p.organization_id AND b.id = p.branch_id
      WHERE p.organization_id = ? AND p.branch_id IN (${branches})
        AND p.measurement_date >= ? AND p.measurement_date <= ?
      ORDER BY p.measurement_date ASC, p.id ASC LIMIT ?`,
    args: [organizationId, ...ids, from, to, MAX_ROWS + 1],
  };
}

async function loadProgress(ctx, queryDb) {
  const { sql, args } = buildProgressQuery(ctx);
  const [assessments] = await queryDb(sql, args);
  ensureComplete(assessments);
  const baselines = new Map();
  const rows = assessments.map(entry => {
    const id = String(entry.member_id);
    if (!baselines.has(id)) baselines.set(id, {});
    const baseline = baselines.get(id);
    const row = {
      measurement_date: entry.measurement_date,
      measurement_month: entry.measurement_month,
      member_name: entry.member_name,
      member_code: entry.member_code,
      branch_name: entry.branch_name,
    };
    for (const key of Object.keys(MEASURES)) row[key] = valueOrNull(entry[key]);
    for (const [source, [key]] of Object.entries(CHANGE_MEASURES)) {
      const value = row[source];
      row[key] = value == null || baseline[source] == null ? null :
        Number((value - baseline[source]).toFixed(2));
      if (value != null && baseline[source] == null) baseline[source] = value;
    }
    return row;
  });
  return {
    rows: rows.reverse(),
    columns: {
      measurement_date: "Assessment date",
      member_name: "Member name",
      member_code: "Member code",
      branch_name: "Assessment branch",
      ...MEASURES,
      ...Object.fromEntries(Object.values(CHANGE_MEASURES)),
    },
    groupings: { measurement_month: "Assessment month", branch_name: "Assessment branch" },
    chartMetrics: { ...MEASURES },
    chartIdentity: "member_code",
    chartDate: "measurement_date",
    numericColumns: [...Object.keys(MEASURES), ...Object.values(CHANGE_MEASURES).map(([key]) => key)],
    totals: { Assessments: rows.length, "Assessed members": baselines.size },
    note: "Changes compare each member's recorded weight, BMI and waist with their first available value in the selected period and branches. Missing values stay blank. For photo comparisons, open the member's Fitness tab.",
  };
}

function buildCoverageQuery({ organizationId, ids, from, to }) {
  const branches = scopePlaceholders(ids);
  return {
    sql: `SELECT m.full_name AS member_name, m.member_code, b.name AS branch_name,
        DATE_FORMAT(history.last_assessment, '%Y-%m-%d') AS last_assessment,
        DATEDIFF(?, history.last_assessment) AS days_since,
        COALESCE(history.assessments_in_period, 0) AS assessments_in_period
      FROM members m
      JOIN branches b ON b.organization_id = m.organization_id AND b.id = m.registration_branch_id
      LEFT JOIN (
        SELECT p.organization_id, p.member_id, MAX(p.measurement_date) AS last_assessment,
          SUM(CASE WHEN p.measurement_date >= ? THEN 1 ELSE 0 END) AS assessments_in_period
        FROM member_fitness_progress p
        WHERE p.organization_id = ? AND p.branch_id IN (${branches}) AND p.measurement_date <= ?
        GROUP BY p.organization_id, p.member_id
      ) history ON history.organization_id = m.organization_id AND history.member_id = m.id
      WHERE m.organization_id = ? AND m.registration_branch_id IN (${branches})
        AND m.status = 'active' AND m.created_at < DATE_ADD(?, INTERVAL 1 DAY)
      ORDER BY history.last_assessment IS NOT NULL, history.last_assessment ASC, m.full_name, m.id
      LIMIT ?`,
    args: [to, from, organizationId, ...ids, to, organizationId, ...ids, to, MAX_ROWS + 1],
  };
}

async function loadCoverage(ctx, queryDb) {
  const { sql, args } = buildCoverageQuery(ctx);
  const [members] = await queryDb(sql, args);
  ensureComplete(members);
  const totals = { "Active members": members.length, "No assessment in scope": 0, "Over 30 days": 0, "Within 30 days": 0 };
  const rows = members.map(entry => {
    const days = entry.days_since == null ? null : Number(entry.days_since);
    const status = days == null ? "No assessment in scope" :
      days > FOLLOW_UP_DAYS ? "Over 30 days" : "Within 30 days";
    totals[status] += 1;
    return {
      member_name: entry.member_name,
      member_code: entry.member_code,
      branch_name: entry.branch_name,
      last_assessment: entry.last_assessment ?? null,
      days_since: days,
      assessments_in_period: Number(entry.assessments_in_period || 0),
      status,
    };
  });
  return {
    rows,
    columns: {
      member_name: "Member name",
      member_code: "Member code",
      branch_name: "Registration branch",
      last_assessment: "Last assessment",
      days_since: "Days since assessment",
      assessments_in_period: "Assessments in period",
      status: "Follow-up status",
    },
    numericColumns: ["days_since", "assessments_in_period"],
    groupings: { status: "Follow-up status", branch_name: "Registration branch" },
    totals,
    note: "Active profiles registered in scope by the selected end date. Last assessment is as of that date in the selected branches. More than 30 days is a follow-up indicator, not a scheduled deadline.",
  };
}

const reports = {
  "fitness-progress": { permissions: ["member_fitness.view"], load: loadProgress },
  "fitness-coverage": { permissions: ["member_fitness.view", "members.view"], load: loadCoverage },
};

module.exports = { reports, buildProgressQuery, buildCoverageQuery };
