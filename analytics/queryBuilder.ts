import { resolveTimeRange } from "./timeResolver";


export function buildQuery(llm, context, dbName) {
  const { start, end } = resolveTimeRange(llm.time_range);

  const startYear = start.getFullYear();
  const endYear = end.getFullYear();
  const startMonth = start.getMonth() + 1;
  const endMonth = end.getMonth() + 1;

  const isSpecificMonth = llm.time_range?.type === "specific_month";

  let monthCol = "";
  let yearCol = "";

  if (llm.entity === "category") {
    monthCol = "vcs.month";
    yearCol = "vcs.year";
  } else {
    monthCol = "rh.reportMonth";
    yearCol = "rh.reportYear";
  }

  /* =====================================================
     CATEGORY QUERY (SEPARATE & SAFE)
     ===================================================== */
  if (llm.entity === "category") {
    const params: any[] = [context.clientEntityId];

    let timeFilter = "";

    if (isSpecificMonth) {
      timeFilter = `
        AND vcs.year = ?
        AND vcs.month = ?
      `;
      params.push(startYear, startMonth);
    } else {
      timeFilter = `
        AND vcs.year BETWEEN ? AND ?
        AND vcs.month BETWEEN ? AND ?
      `;
      params.push(startYear, endYear, startMonth, endMonth);
    }

    const sql = `
      SELECT
        c.categoryName AS name,
        AVG(monthly_avg) AS value
      FROM (
        SELECT
          vcs.categoryId,
          rh.reportYear,
          rh.reportMonth,
          AVG(vcs.score) AS monthly_avg
        FROM ${dbName}.report_hdr rh
        JOIN ${dbName}.venue_category_score vcs
          ON vcs.reportHeaderId = rh.reportHeaderId
        WHERE rh.clientEntityId = ?
          AND vcs.score > 0
          ${timeFilter}
        GROUP BY vcs.categoryId, rh.reportYear, rh.reportMonth
      ) AS monthly_scores
      JOIN mm_management.category c
        ON c.categoryId = monthly_scores.categoryId
      GROUP BY c.categoryId
      ORDER BY value ${llm.sort === "ascending" ? "ASC" : "DESC"}
    `;

    console.log("Executing SQL:\n", formatQuery(sql, params));
    return { sql, params };
  }

  /* =====================================================
     COMMON BASE QUERY (VENUE / QUESTION)
     ===================================================== */
  let params: any[] = [context.clientEntityId];

  let joins = `
    FROM ${dbName}.report_hdr rh
    JOIN ${dbName}.report_details rd
      ON rd.reportHdrId = rh.reportHeaderId
    JOIN ${dbName}.venue_category_score vcs
      ON vcs.reportHeaderId = rh.reportHeaderId
    JOIN mm_management.venue v
      ON v.venueId = rh.venueId
  `;

  let where = `
    WHERE rh.clientEntityId = ?
  `;

  if (isSpecificMonth) {
    where += `
      AND ${yearCol} = ?
      AND ${monthCol} = ?
    `;
    params.push(startYear, startMonth);
  } else {
    where += `
      AND ${yearCol} BETWEEN ? AND ?
      AND ${monthCol} BETWEEN ? AND ?
    `;
    params.push(startYear, endYear, startMonth, endMonth);
  }

  if (context.venueId) {
    where += ` AND v.venueId = ? `;
    params.push(context.venueId);
  }

  let select = "";
  let groupBy = "";
  let orderBy = "";

  // NEW: category filter for question entity
  if (llm.entity === "question" && context.categoryId) {
    where += ` AND vcs.categoryId = ? `;
    params.push(context.categoryId);
  }

  /* =====================================================
     QUESTION ENTITY
     ===================================================== */
  if (llm.entity === "question") {
    joins += `
      JOIN mm_management.questions q
        ON q.questionId = rd.QID
    `;

    select = `
      SELECT
        q.questions AS name,
        (SUM(rd.score) / SUM(rd.maxScore)) * 100 AS value
    `;
    groupBy = ` GROUP BY q.questionId `;
  }

  /* =====================================================
     VENUE ENTITY
     ===================================================== */
  else if (llm.entity === "venue") {
    select = `
      SELECT
        v.venueName AS name,
        AVG(rh.finalScore) AS value
    `;
    groupBy = ` GROUP BY v.venueId `;
  }

  else if (llm.entity === "overall") {
  select = `
    SELECT
      'Overall Score' AS name,
      AVG(rh.finalScore) AS value
  `;
}
  /* =====================================================
     ORDER & LIMIT
     ===================================================== */
  orderBy = ` ORDER BY value ${llm.sort === "ascending" ? "ASC" : "DESC"} `;

  // if (llm.limit) {
  //   limit = ` LIMIT ? `;
  //   params.push(llm.limit);
  // }

  const sql = `
    ${select}
    ${joins}
    ${where}
    ${groupBy}
    ${orderBy}
  `;

  console.log("Executing SQL:\n", formatQuery(sql, params));

  return { sql, params };
}

/* =====================================================
   DEBUG QUERY FORMATTER
   ===================================================== */
function formatQuery(sql, params) {
  let i = 0;
  return sql.replace(/\?/g, () => {
    const val = params[i++];
    if (val === null || val === undefined) return "NULL";
    if (typeof val === "number") return val;
    if (typeof val === "string") return `'${val.replace(/'/g, "''")}'`;
    if (val instanceof Date)
      return `'${val.toISOString().slice(0, 19).replace("T", " ")}'`;
    return val.toString();
  });
}

export async function getCategoryByName(
  dbConnection,
  clientEntityId,
  venueId,
  categoryName
) {

  let sql = `
    SELECT c.categoryId, c.categoryName
    FROM mm_management.category c
    JOIN venue_category_score vcs
      ON vcs.categoryId = c.categoryId
    JOIN report_hdr rh
      ON rh.reportHeaderId = vcs.reportHeaderId
    WHERE rh.clientEntityId = ?
      AND c.categoryName = ?
  `;

  const params: any[] = [clientEntityId, categoryName];

  // Add venue filter only if venueId exists
  if (venueId) {
    sql += ` AND rh.venueId = ?`;
    params.push(venueId);
  }

  sql += ` LIMIT 1`;

  const [rows] = await dbConnection.execute(sql, params);

  return rows.length ? rows[0] : null;
}