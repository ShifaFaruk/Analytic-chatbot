import { buildQuery } from "./queryBuilder";
import { normalizeTimeRange } from "./timeResolver";

export async function runAnalytics(dbConnection, llmResponse, context, userMessage) {
    const normalizedLLM = normalizeTimeRange(llmResponse, userMessage);
    const dbName = dbConnection?.options?.database;

    const { sql, params } = buildQuery(normalizedLLM, context, dbName);

    const result = await dbConnection.query(sql, params);

    // Depending on your driver, result might be [rows, fields] or just rows
    const rows = Array.isArray(result) ? (Array.isArray(result[0]) ? result[0] : result) : [];

    return rows;
}