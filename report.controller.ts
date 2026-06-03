import e, { Request, Response } from "express";
import { Brackets, Between } from "typeorm";
import path from 'path';
import fs from 'fs';
import { Any, In } from "typeorm";
import { CustomError } from "../errors/custom.error";
import { sendErrorResponse } from "../errors/send-error-response.error";
import { ReportHdr } from "../entity/common/report-hdr";
import { ReportDetails } from '../entity/common/report-detail'
import { VENUE_ADMIN } from '../constants/user-roles'
import {
    CUSTOM_MONTHLY_REPOST_SUCCESS,
    MONTHLY_REPORT_SUCCESS,
    SITE_SUMMRY_SUCCESS,
    PLEASE_ADD_ALL_REQUIRE_FIELDS,
    SCORECART_LIST_SUCCESS,
    QUESTION_REPORT_SUCCESS,
    INVALID_QUESTION_PARAMS,
    PDF_GENERATED_SUCCESS,
    RESOURCE_NOT_FOUND
} from "../constants/general";
import {
    getQuistionByClientEntity,
    getQuistionByVenue,
    getQuistionByQuestionId
} from '../apis/question.api';
import { getCategoryById, getEntityDetails, getEntityType } from "../apis/client.api"
import { scorecardPdfDownload } from '../apis/report.api'
import dayjs from "dayjs";
import { getCategory } from "../apis/category.api"
import { APPROVE_TO_CLIENT, REPORT_STATUS_APPROVED, REPORT_STATUS_RELEASE } from "../constants/report-status";
import { getEntity } from "../utils/getEntity";
import { getReportChart } from "../apis/mm-client.api";
import { renderTestHTML } from "../handlebars/test";
import { generatePDF } from "../services/pdfGenerate.service";
import { getIndustryAverage } from "../apis/entityType.api";
import { renderCalenderHTML } from "../handlebars/calender.pdf";
import { renderFinancialHTML } from "../handlebars/financial.pdf";
import { getVenueId } from "../apis/venue.api";
import { send } from "process";
import { FLEET_NO } from "../constants/const-text";
import { renderCombinePDFHTML } from "../handlebars/combine-monthly-pdf";
import { promises } from "dns";
import { getUserDetailByUserId } from "../apis/user.api";
import { runAnalytics } from "../analytics/analytics.service";
import { convertAnalyticsToText, getAnalyticsIntent } from "../services/openai.service";
import { getStatusByRole } from "../lib/statusManage";
import { getApprovedReportStatusIds } from "../utils/reportStatusHelper";

interface UserDetails {
    role: string;
    userId?: number;
    clientId?: number;
    email?: string;
}
interface Venue {
    long: null;
    lat: null;
    venueId: number;
    venueName: string;
    clientEntityId: number;
}

// Get Monthly Site Scorecard Percentage 
export const getMonthlySiteScore = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { year, month, regionId, clientGroupName, isGroupScore } = req.query;

        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const entityManager = dbConnection.manager;
        const user = req.tokenData as UserDetails;
        const token = req.headers.authorization?.split(" ")[1];
        const { userRole, canAreaManagerSeeApproveReport } = req;
        const userIdInt = Number(user.userId);
        const areaIdInt = null;

        // Fetch all venue IDs
        let venueList = req.venues;
        let venueIds = venueList.map(e => e.venueId);

        if (isGroupScore === 'true') {
            // Fetch all venues by Owner Business
            const rawVenues = await entityManager.query(`CALL getAllVenuesByRole(?, ?, ?, ?)`, [
                user.role, user.email, userIdInt, areaIdInt
            ]);
            const allVenues: Venue[] = rawVenues[0] || [];

            // Fetch all venue IDs
            venueList = allVenues;
            venueIds = allVenues.map(e => e.venueId);
        }

        if (!venueIds || (Array.isArray(venueIds) && venueIds.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: {}
            });
        }

        // Optional region filtering
        if (regionId && regionId !== 'null' && regionId !== 'undefined') {
            const venueIdsJSON = JSON.stringify(venueIds);
            const venueIDS = await dbConnection.query(`CALL getVenueIdByRegionId(?, ?)`, [venueIdsJSON, regionId]);
            venueIds = venueIDS[0].map((e: any) => e.venueId);

            if (!venueIds || (Array.isArray(venueIds) && venueIds.length === 0)) {
                return res.status(200).json({
                    status: true,
                    message: "You have no venues",
                    data: {}
                });
            }
        }

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        let addOnQuestions: { fleetNo: string; reportHeaderId: number }[] = [];

        if (clientGroupName === "TRANSPORT") {
            const reportAddOnQuestion = await getEntity(domain, "report-add-on-questions");

            const addOnQuery = dbConnection
                .getRepository(reportAddOnQuestion)
                .createQueryBuilder("raq")
                .innerJoin("raq.reportHeaderId", "rh")
                .select([
                    "TRIM(raq.addOnQuestionValue) AS fleetNo",
                    "rh.reportHeaderId AS reportHeaderId"
                ])
                .where("rh.reportMonth = :month", { month })
                .andWhere("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueIds)", { venueIds })
                .andWhere("raq.addOnQuestionText = :addOnQuestionText", { addOnQuestionText: FLEET_NO });


            addOnQuery.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });

            addOnQuestions = await addOnQuery.getRawMany();
        }



        // Fetch the report data
        const ReportHdr = await getEntity(domain, 'report-hdr');
        const query = await dbConnection
            .getRepository(ReportHdr)
            .createQueryBuilder("r")
            .where("r.venueId IN (:...venueIds)", { venueIds })
            .andWhere("r.reportYear = :year", { year })
            .andWhere("r.reportMonth = :month", { month })
            .select([
                "r.venueId AS venueId",
                "r.finalScore AS finalScore",
                "r.reportHeaderId AS reportHeaderId",
                "r.allocationId AS allocationId",
                "r.clientEntityId AS clientEntityId"
            ])
            .orderBy("r.finalScore", "DESC");

        query.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const reportData = await query.getRawMany();

        const clientEntityIds = Array.from(new Set(reportData.map((item) => item.clientEntityId)));


        const entityTypeDetails = await entityManager.query(
            `SELECT 
                ce.clientEntityId,
                et.entityTypeName
            FROM
                 mm_management.client_entity ce
                 JOIN mm_management.entity_type et ON et.entityTypeId = ce.entityTypeId
            where clientEntityId IN (?)`
            , [clientEntityIds]);


        // Merge venueName from venueList
        const mergedData = reportData.map(report => {
            const venue = venueList.find(v => v.venueId === report.venueId);
            const fleetNo = addOnQuestions?.find(a => a.reportHeaderId === report.reportHeaderId)?.fleetNo ?? null;
            const entityTypeName = entityTypeDetails?.find((et: any) => et.clientEntityId === report.clientEntityId)?.entityTypeName || null;
            return {
                venueId: report.venueId,
                finalScore: report.finalScore,
                venueName: venue?.venueName || null,
                fleetNo,
                allocationId: report.allocationId,
                reportHeaderId: report.reportHeaderId,
                lat: venue?.lat || null,
                long: venue?.long || null,
                entityTypeName
            };
        });

        const userDetails = await getUserDetailByUserId(user.userId, token);
        const clientId = userDetails.data[0].clientId;

        // ==============  Static color data =================
        let clientEntityId;
        const defaultColorData = [
            { minPercentage: 0, maxPercentage: 80, color: "red" },
            { minPercentage: 80, maxPercentage: 90, color: "amber" },
            { minPercentage: 90, maxPercentage: 100, color: "green" }
        ];

        const colorDataForRedcape = [
            { minPercentage: 0, maxPercentage: 70, color: "red" },
            { minPercentage: 70, maxPercentage: 85, color: "amber" },
            { minPercentage: 85, maxPercentage: 100, color: "green" }
        ];


        return res.status(200).json({
            status: true,
            message: MONTHLY_REPORT_SUCCESS,
            data: mergedData,
            colorData: clientId === 25 ? colorDataForRedcape : defaultColorData
        });
    } catch (error) {
        console.error("Error in getMonthlySiteScorecardPercentage:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get Custom Month Report By each Venue
export const getCustomMonthReportByVenue = async (req: Request, res: Response): Promise<Response> => {
    try {
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const { s_year, s_month, e_year, e_month, regionId } = req.query;
        const { userRole, canAreaManagerSeeApproveReport } = req;

        // Parse dates
        const startDate = dayjs(`${s_year}-${s_month}-01`);
        const endDate = dayjs(`${e_year}-${e_month}-01`).endOf('month');

        // Inclusive month difference
        const monthDiff = endDate.diff(startDate, "month") + 1;

        // Calculate previous range
        const prevEnd = startDate.subtract(1, "month").endOf("month");
        const prevStart = prevEnd.subtract(monthDiff - 1, "month").startOf("month");

        // Convert to numeric for easy filtering
        const currentStartNum = startDate.year() * 100 + (startDate.month() + 1);
        const currentEndNum = endDate.year() * 100 + (endDate.month() + 1);
        const prevStartNum = prevStart.year() * 100 + (prevStart.month() + 1);
        const prevEndNum = prevEnd.year() * 100 + (prevEnd.month() + 1);

        // Get venue IDs
        const venueList = req.venues;
        let venueIds = venueList.map(e => e.venueId);

        if (!venueIds || (Array.isArray(venueIds) && venueIds.length === 0)) {
            // No venues at all
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: {}
            });
        }

        // Optional region filtering
        if (regionId && regionId !== 'null' && regionId !== 'undefined') {
            const venueIdsJSON = JSON.stringify(venueIds);
            const venueIDS = await dbConnection.query(`CALL getVenueIdByRegionId(?, ?)`, [venueIdsJSON, regionId]);
            venueIds = venueIDS[0].map((e: any) => e.venueId);

            if (!venueIds || (Array.isArray(venueIds) && venueIds.length === 0)) {
                return res.status(200).json({
                    status: true,
                    message: "You have no venues",
                    data: {}
                })
            }
        }

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        // Current average
        const ReportHdr = await getEntity(domain, 'report-hdr');
        const query = await dbConnection
            .getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select("r.venueId", "venueId")
            .addSelect("AVG(r.finalScore)", "currentAverage")
            .where("r.venueId IN (:...venueIds)", { venueIds })
            .andWhere("(r.reportYear * 100 + r.reportMonth) BETWEEN :start AND :end", {
                start: currentStartNum,
                end: currentEndNum
            })
            .groupBy("r.venueId");

        query.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const currentData = await query.getRawMany();

        // Previous average
        const previousQuery = dbConnection
            .getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select("r.venueId", "venueId")
            .addSelect("AVG(r.finalScore)", "previousAverage")
            .where("r.venueId IN (:...venueIds)", { venueIds })
            .andWhere("(r.reportYear * 100 + r.reportMonth) BETWEEN :start AND :end", {
                start: prevStartNum,
                end: prevEndNum,
            });


        previousQuery.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });


        previousQuery.groupBy("r.venueId");

        const previousData = await previousQuery.getRawMany();


        const currentVenueIds = currentData.map(item => item.venueId);

        // Merge and compute change
        const currentMap = new Map(currentData.map(d => [d.venueId, parseFloat(d.currentAverage)]));
        const previousMap = new Map(previousData.map(d => [d.venueId, parseFloat(d.previousAverage)]));
        const venueMap = new Map(venueList.map(v => [v.venueId, v.venueName]));

        const result = currentVenueIds.map(venueId => {
            const currentAvg = currentMap.get(venueId) ?? null;
            const previousAvg = previousMap.get(venueId) ?? null;

            const change =
                currentAvg !== null && previousAvg !== null
                    ? parseFloat(String(currentAvg)) - parseFloat(String(previousAvg))
                    : currentAvg !== null && previousAvg === null
                        ? currentAvg
                        : null;

            return {
                venueId,
                venueName: venueMap.get(venueId) || null,
                currentAverage: currentAvg,
                previousAverage: previousAvg,
                change
            };
        }).sort((a, b) => (a.venueName || "").localeCompare(b.venueName || ""));

        return res.status(200).json({
            status: "success",
            message: CUSTOM_MONTHLY_REPOST_SUCCESS,
            data: result
        });

    } catch (error) {
        console.error("Error in getCustomAndPreviousAvgByVenue:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get site summary By venue
export const getSiteSummaryByVenue = async (req: Request, res: Response): Promise<Response> => {
    try {
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const { month } = req.query;
        const venueId = req.venueId.toString();
        const { userRole, canAreaManagerSeeApproveReport } = req;

        if (!month || !venueId) {
            const error = CustomError.conflictError(PLEASE_ADD_ALL_REQUIRE_FIELDS);
            return sendErrorResponse(res, error);
        }

        const monthsToFetch = parseInt(month as string);
        const venueIdNum = parseInt(venueId as string);

        const currentDate = dayjs();

        const startDate = currentDate.subtract(monthsToFetch - 1, "month").startOf("month");

        const startNum = startDate.year() * 100 + (startDate.month() + 1);
        const endNum = currentDate.year() * 100 + (currentDate.month() + 1);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        // Fetch average score for the last N months
        const ReportHdr = await getEntity(domain, 'report-hdr');
        const subQuery = dbConnection
            .getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select("r.finalScore", "r_finalScore")
            .where("r.venueId = :venueId", { venueId: venueIdNum })
            .orderBy("r.reportYear", "DESC")
            .addOrderBy("r.reportMonth", "DESC")
            .limit(monthsToFetch);


        subQuery.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });


        const reportData = await dbConnection
            .createQueryBuilder()
            .select("AVG(sub.r_finalScore)", "averageScore")
            .from("(" + subQuery.getQuery() + ")", "sub")
            .setParameters(subQuery.getParameters())
            .getRawOne();

        // Fetch average score of last month only
        const lastMonth = currentDate.subtract(1, "month").startOf("month");
        const lastMonthNum = lastMonth.year() * 100 + (lastMonth.month() + 1);
        let previousMonthAverageScore = null;

        const lastMonthQuery = dbConnection
            .getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select("r.venueId", "venueId")
            .addSelect("AVG(r.finalScore)", "averageScore")
            .where("r.venueId = :venueId", { venueId: venueIdNum })
            .andWhere("(r.reportYear * 100 + r.reportMonth) = :lastMonth", { lastMonth: endNum });

        lastMonthQuery.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });


        lastMonthQuery.groupBy("r.venueId");

        const lastMonthData = await lastMonthQuery.getRawOne();

        if (lastMonthData) {
            previousMonthAverageScore = parseFloat(lastMonthData.averageScore);
        } else {
            const lastMonthNum = endNum;

            // Build subquery for last available score
            const subQuery = dbConnection
                .getRepository(ReportHdr)
                .createQueryBuilder("r")
                .select("r.finalScore", "finalScore")
                .where("r.venueId = :venueId", { venueId: venueIdNum })
                .andWhere("(r.reportYear * 100 + r.reportMonth) < :lastMonth", { lastMonth: lastMonthNum })
                .orderBy("r.reportYear", "DESC")
                .addOrderBy("r.reportMonth", "DESC");
            // .limit(1);


            subQuery.andWhere("r.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds, });


            // Execute directly → no need to wrap in AVG()
            const lastScore = await subQuery.getRawOne();

            previousMonthAverageScore = lastScore?.finalScore
                ? parseFloat(lastScore.finalScore)
                : null;
        }



        // Fetch final scores of each of the last N months
        const monthlyScoresQuery = dbConnection
            .getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select([
                "r.venueId AS venueId",
                "r.reportMonth AS month",
                "r.reportYear AS year",
                "r.inspectionDateTime AS date"
            ])
            .addSelect("AVG(r.finalScore)", "averageScore")
            .where("r.venueId = :venueId", { venueId: venueIdNum });

        monthlyScoresQuery.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });


        monthlyScoresQuery
            .groupBy("r.venueId, r.reportYear, r.reportMonth")
            .orderBy("r.reportYear", "DESC")
            .addOrderBy("r.reportMonth", "DESC")
            .limit(monthsToFetch);

        const monthlyScores = await monthlyScoresQuery.getRawMany();


        // Identify lowest and highest scoring months
        let lowest = null;
        let highest = null;

        monthlyScores.forEach(score => {
            const avg = parseFloat(score.averageScore);
            if (lowest === null || avg < lowest.averageScore) {
                lowest = { month: `${score.month}-${score.year}`, averageScore: avg };
            }
            if (highest === null || avg > highest.averageScore) {
                highest = { month: `${score.month}-${score.year}`, averageScore: avg };
            }
        });

        const changeBetweenHighLow =
            lowest && highest ? parseFloat((highest.averageScore - lowest.averageScore).toFixed(2)) : null;

        return res.status(200).json({
            status: "success",
            message: SITE_SUMMRY_SUCCESS,
            data: {
                venueId: venueIdNum,
                averageScore: reportData ? parseFloat(reportData.averageScore) : null,
                lastMonthAverageScore: lastMonthData ? parseFloat(lastMonthData.averageScore) : null,
                previousMonthAverageScore: previousMonthAverageScore ? parseFloat(previousMonthAverageScore).toFixed(2) : null,
                lowestMonth: lowest,
                highestMonth: highest,
                changeBetweenHighLow,
                monthlyScores: monthlyScores
                    .sort((a, b) => (a.date) - (b.date))
                    .map(m => ({
                        month: `${m.date}`,
                        averageScore: parseFloat(m.averageScore)
                    }))


            }
        });

    } catch (error) {
        console.error("Error in getSiteSummaryByVenue:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get Scorecard Data
export const getScoreCardList = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { month, year, clientEntityId, regionId, clientGroupName, sortBy } = req.query;
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const token = req.headers.authorization?.split(" ")[1];
        const { venues, userRole, canAreaManagerSeeApproveReport } = req;


        // Ensure venueIds is always an array
        const venueIdsRaw = req.venueId.toString();
        let venueIds = venueIdsRaw
            ? venueIdsRaw.split(',').map(id => Number(id.trim()))
            : [];

        if (!venueIds || (Array.isArray(venueIds) && venueIds.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: {

                }
            })
        }

        // Optional region filtering
        if (regionId && regionId !== 'null' && regionId !== 'undefined') {
            const venueIdsJSON = JSON.stringify(venueIds);
            const venueIDS = await dbConnection.query(`CALL getVenueIdByRegionId(?, ?)`, [venueIdsJSON, regionId]);
            venueIds = venueIDS[0].map((e: any) => e.venueId);

            if (!venueIds || (Array.isArray(venueIds) && venueIds.length === 0)) {
                return res.status(200).json({
                    status: true,
                    message: "You have no venues",
                    data: {}
                })
            }
        }

        // fatch relese statusId
        const ReportStatus = await getEntity(domain, 'report-status');
        const status = await dbConnection.getRepository(ReportStatus).findOne({
            where: { statusCode: REPORT_STATUS_RELEASE }
        });
        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );;

        let addOnQuestions: { FleetNo: string; reportHeaderId: number }[] = [];
        if (clientGroupName === 'TRANSPORT') {
            const reportAddOnQuestion = await getEntity(domain, 'report-add-on-questions');
            const query2 = await dbConnection.getRepository(reportAddOnQuestion)
                .createQueryBuilder("raq")
                .innerJoin("raq.reportHeaderId", "rh")
                .select([
                    "raq.addOnQuestionValue AS FleetNo",
                    "rh.reportHeaderId AS reportHeaderId"
                ])
                .where("rh.reportMonth = :month", { month })
                .andWhere("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueIds)", { venueIds })
                .andWhere("rh.reportStatusId = :reportStatusId", { reportStatusId: status?.statusId }) // fixed alias
                .andWhere("raq.addOnQuestionText = :addOnQuestionText", { addOnQuestionText: FLEET_NO })

            query2.andWhere("rh.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds });


            addOnQuestions = await query2.getRawMany();

        }

        // Fetch report data
        const ReportHdr = await getEntity(domain, 'report-hdr');
        const ReportfeedbackHdr = await getEntity(domain, 'report-feedback-hdr');
        const query = dbConnection.getRepository(ReportHdr)
            .createQueryBuilder("r")
            .leftJoin("r.reportStatusId", "rs")
            .select([
                "r.reportHeaderId AS reportHeaderId",
                "r.reportMonth AS month",
                "r.reportYear AS year",
                "r.finalScore AS Score",
                "r.createdOn AS Date",
                "r.venueId AS venueId",
                "r.clientEntityId AS clientEntityId",
                "r.allocationId AS allocationId",
                "r.downloadDate AS downloadDate",
                "r.submitDate AS submitDate",
                "r.inspectionDateTime AS inspectionDateTime",
                "r.allocationClientGroup AS allocationClientGroup",
                "rs.statusId AS StatusId",
                "rs.statusDesc AS statusDesc",
                "DATEDIFF(r.downloadDate, r.submitDate) AS pendingDays" // calculate days pending
            ])
            .where("r.venueId IN (:...venueIds)", { venueIds })
            .andWhere("r.reportMonth = :month", { month })
            .andWhere("r.reportYear = :year", { year });


        query.andWhere("r.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds });


        const scorecard = await query.getRawMany();


        const start = (Number(year) - 1 * 100 + Number(month));
        const end = (Number(year) * 100 + Number(month));
        const query1 = await dbConnection.getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select([
                "r.venueId AS venueId",
                "r.reportMonth AS month",
                "r.reportYear AS year",
                "r.finalScore AS Score"
            ])
            .addSelect(`
        ROW_NUMBER() OVER (
            PARTITION BY r.venueId
            ORDER BY r.reportYear DESC, r.reportMonth DESC)`, "rn")
            .where("r.venueId IN (:...venueIds)", { venueIds })
            .andWhere("(r.reportYear * 100 + r.reportMonth) BETWEEN :start AND :end", { start, end })


        query1.andWhere("r.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds });

        const lastReport = await query1.getRawMany();


        //Fetch Feedback Scorecard Data
        const reportHdrIds = scorecard.map((item) => item.reportHeaderId);
        const feedbackQuery = await dbConnection.getRepository(ReportfeedbackHdr)
            .find({
                where: { reportHdrId: In(reportHdrIds) },
                relations: ["reportHdrId"]
            });

        // filter top 3 per venue
        const filtered = lastReport.filter(r => r.rn <= 3);

        if (!scorecard || scorecard === undefined || !lastReport || lastReport.length === 0) {
            return res.status(404).json({
                status: false,
                message: RESOURCE_NOT_FOUND
            })
        }
        const clientEntityIds = scorecard.map(e => e.clientEntityId)

        const clientEntityRes = await getEntityDetails(clientEntityIds, token);
        const clientEntityDetails = Array.isArray(clientEntityRes)
            ? clientEntityRes
            : clientEntityRes?.data ?? [];



        // Add venueName in Final response
        const scoreCardData = scorecard.map(item => {
            const venueName = venues.find(v => v.venueId === item.venueId)?.venueName || null;
            const fleetNo = addOnQuestions?.find(a => a.reportHeaderId === item.reportHeaderId)?.FleetNo ?? null;
            const feedbackData = feedbackQuery.find(fb => fb.reportHdrId.reportHeaderId === item.reportHeaderId);
            let feedbackStatus = "pending";
            if (feedbackData) {
                feedbackStatus = feedbackData.responseStatus === "pending" ? "incomplete" : "completed";
            }


            const canClientEditReports = clientEntityDetails.find(e => e.clientEntityId === item.clientEntityId)?.canClientEditReports ?? false;

            const lastReports = filtered.filter(e => e.venueId == item.venueId) ?? [];

            return {
                ...item,
                venueName,
                fleetNo,
                feedbackStatus: feedbackStatus,
                canClientEditReports,
                lastReports
            };
        })

        // Sorting
        if (sortBy === 'venue') {
            scoreCardData.sort((a, b) => (a.venueName || "").localeCompare(b.venueName || ""));
        } else if (sortBy === 'score') {
            scoreCardData.sort((a, b) => (b.Score || 0) - (a.Score || 0));
        } else {
            scoreCardData.sort((a, b) => (b.Score || 0) - (a.Score || 0));
        }

        return res.status(200).json({
            status: true,
            message: SCORECART_LIST_SUCCESS,
            data: scoreCardData
        });

    } catch (error) {
        console.error("Error in Get Scorecard Data :", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

export const downloadScorecard = async (req: Request, res: Response): Promise<Response> => {
    try {
        const user = req.tokenData as UserDetails;
        const token = req.headers.authorization?.split(" ")[1];
        const { allocationId, clientEntityId, isHtmlContent, isDownloadWithoutComments } = req.query;
        const userRole = user.role;
        let isAllowDownloadWithoutComments = false;
        let isNeedToHideDateTime = false;

        if (!allocationId) {
            const customError = CustomError.badRequestError("Missing allocationId");
            return sendErrorResponse(res, customError);
        }

        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (userRole === VENUE_ADMIN) {
            const clientEntityDetails = await getEntityType(clientEntityId, token);
            isAllowDownloadWithoutComments = clientEntityDetails.data[0]?.isAllowDownloadWithoutComments || false;
            isNeedToHideDateTime = clientEntityDetails.data[0]?.isNeedToHideDateTimeOnRelease || false;

            const ReportHdr = await getEntity(domain, 'report-hdr');
            const reportRepo = dbConnection.getRepository(ReportHdr);

            const pdfData = await reportRepo
                .createQueryBuilder('report')
                .select(['report.reportHeaderId', 'report.downloadDate'])
                .where('report.allocationId = :allocationId', { allocationId })
                .getOne();

            if (pdfData && pdfData.downloadDate === null) {
                pdfData.downloadDate = new Date();
                await reportRepo.save(pdfData);
            }
        }

        if (isDownloadWithoutComments) {
            isAllowDownloadWithoutComments = isDownloadWithoutComments === 'true'
        }

        const { stream, headers } = await scorecardPdfDownload(allocationId, isAllowDownloadWithoutComments, isHtmlContent, isNeedToHideDateTime, token, domain);

        const disposition = headers["content-disposition"];
        if (disposition) {
            res.setHeader("Content-Disposition", disposition);
        }

        res.setHeader("Content-Type", headers["content-type"] || "application/pdf");
        stream.pipe(res);

    } catch (error) {
        console.error("Error in Download Scorecard data:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};


//Get Question Summary Report
export const getQuestonReport = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { month, year } = req.query;
        const { venueId, clientEntityId } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;


        // Case 1: Fetch questions by only clientEntityId
        if (clientEntityId && !month && !year && !venueId) {
            const { data } = await getQuistionByClientEntity(clientEntityId.toString(), token);

            const questions = data.map(item => ({
                questionId: item.questionId.questionId,
                maxScore: item.questionId.maxScore,
                questions: item.questionId.questions,
                questionWeightage: item.questionId.questionWeightage,
                categoryId: item.questionId.categoryId.categoryId,
                categoryName: item.questionId.categoryId.categoryName,
            }));

            return res.status(200).json({
                status: true,
                message: QUESTION_REPORT_SUCCESS,
                data: questions
            });
        }

        // Case 2: Fetch questions by clientEntityId and venueId only
        if (clientEntityId && venueId && !month && !year) {
            const { data } = await getQuistionByVenue(venueId.toString(), token);

            const questions = data.map(item => ({
                questionId: item.questionId.questionId,
                maxScore: item.questionId.maxScore,
                questions: item.questionId.questions,
                questionWeightage: item.questionId.questionWeightage,
                categoryId: item.questionId.categoryId.categoryId,
                categoryName: item.questionId.categoryId.categoryName,
            }));

            return res.status(200).json({
                status: true,
                message: QUESTION_REPORT_SUCCESS,
                data: questions
            });
        }

        // Case 3: Fetch report details by month, year, and venueId
        if (month && year && venueId) {
            const ReportDetails = await getEntity(domain, 'report-detail');
            const questionIds = await dbConnection.getRepository(ReportDetails)
                .createQueryBuilder("rd")
                .leftJoin("rd.reportHdrId", "r")
                .select("rd.QID AS questionId")
                .where("r.reportMonth = :month", { month })
                .andWhere("r.reportYear = :year", { year })
                .andWhere("r.venueId = :venueId", { venueId })
                .getRawMany();

            const questionId = questionIds.map(item => item.questionId);

            let rawQuestions;

            if (questionId.length > 0) {
                const { data } = await getQuistionByQuestionId(questionId, token);

                rawQuestions = data.map(item => ({
                    questionId: item.questionId,
                    maxScore: item.maxScore,
                    questions: item.questions,
                    questionWeightage: item.questionWeightage,
                    categoryId: item.categoryId.categoryId,
                    categoryName: item.categoryId.categoryName,
                }));

            } else {
                const { data } = await getQuistionByClientEntity(clientEntityId.toString(), token);

                rawQuestions = data.map(item => ({
                    questionId: item.questionId.questionId,
                    maxScore: item.questionId.maxScore,
                    questions: item.questionId.questions,
                    questionWeightage: item.questionId.questionWeightage,
                    categoryId: item.questionId.categoryId.categoryId,
                    categoryName: item.questionId.categoryId.categoryName,
                }));
            }

            return res.status(200).json({
                status: true,
                message: QUESTION_REPORT_SUCCESS,
                data: rawQuestions
            });
        }

        // Case 4: Invalid or insufficient data
        return res.status(400).json({
            status: false,
            message: INVALID_QUESTION_PARAMS
        });

    } catch (error) {
        console.error("Error in getQuestonReport:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get question-summary-report percentage
export const getQuestionPercentage = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_month, s_year, e_month, e_year, regionId } = req.query;
        let { venueId, userRole, canAreaManagerSeeApproveReport } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: {

                }
            })
        }

        // Optional region filtering
        if (regionId && regionId !== 'null' && regionId !== 'undefined') {
            const venueIdsJSON = JSON.stringify(venueId);
            const venueIDS = await dbConnection.query(`CALL getVenueIdByRegionId(?, ?)`, [venueIdsJSON, regionId]);
            venueId = venueIDS[0].map((e: any) => e.venueId);

            if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
                return res.status(200).json({
                    status: true,
                    message: "You have no venues",
                    data: {}
                })
            }
        }

        const startDate = Number(s_year) * 100 + (s_month ? Number(s_month) : 0);
        const endDate = Number(e_year) * 100 + (e_month ? Number(e_month) : 0);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        const ReportDetails = await getEntity(domain, 'report-detail');
        const ReportDetail = dbConnection.getRepository(ReportDetails);

        // Get questionId-wise percentage
        const questionPercentageQuery = ReportDetail
            .createQueryBuilder("rd")
            .innerJoin("rd.reportHdrId", "reportHdr")
            .where("reportHdr.venueId IN (:...venueId)", { venueId })
            .andWhere("(reportHdr.reportYear * 100 + reportHdr.reportMonth) BETWEEN :start AND :end", {
                start: startDate,
                end: endDate,
            });

        questionPercentageQuery.andWhere("reportHdr.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const questionPercentage = await questionPercentageQuery
            .select("rd.QID", "questionId")
            .addSelect("rd.questionLabel", "questionLabel")
            .addSelect("rd.displayOrder", "displayOrder")
            .addSelect(
                "CASE WHEN SUM(rd.maxScore) > 0 THEN SUM(rd.score) / SUM(rd.maxScore) * 100 ELSE 0 END",
                "percentage"
            )
            .groupBy("rd.QID")
            .getRawMany();

        // Fetch question metadata
        const questionIds = questionPercentage.map(item => item.questionId);
        if (questionIds.length === 0) {
            return res.status(404).json({
                status: false,
                message: "No questions with score found for the given criteria."
            });
        }
        const { data } = await getQuistionByQuestionId(questionIds, token);
        if (!data || data.length === 0) {
            return res.status(404).json({
                status: false,
                message: "No questions found for the given criteria."
            });
        }

        // Merge percentage with metadata
        const mergedResults = questionPercentage.map(qp => {
            const questionMeta = data.find(q => q.questionId === qp.questionId);
            const percentageValue = parseFloat(qp.percentage) === 0 ? null : parseFloat(qp.percentage);
            return {
                questionId: qp.questionId,
                percentage: percentageValue,
                maxScore: questionMeta?.maxScore ?? null,
                question: questionMeta?.questions ?? null,
                questionWeightage: questionMeta?.questionWeightage ?? null,
                questionLabel: qp.questionLabel,
                categoryId: questionMeta?.categoryId?.categoryId ?? null,
                categoryName: questionMeta?.categoryId?.categoryName ?? null,
                displayOrder: qp.displayOrder ? Number(qp.displayOrder) : null
            };
        });

        mergedResults.sort((a, b) => {
        const aOrder = a.displayOrder;
        const bOrder = b.displayOrder;

        if (aOrder !== null && bOrder !== null) {
            return aOrder - bOrder;
        }

        if (aOrder === null && bOrder !== null) {
            return 1;
        }

        if (aOrder !== null && bOrder === null) {
            return -1;
        }

        return 0;
    });

        return res.status(200).json({
            status: true,
            message: QUESTION_REPORT_SUCCESS,
            data: mergedResults
        });

    } catch (error) {
        console.error("Error in getQuestionPercentage:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

export const getQuestionPercentageforVenues = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_month, s_year, e_month, e_year, regionId } = req.query;
        let { venues, userRole, clientEntityId, canAreaManagerSeeApproveReport } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        let venueId = venues
            .filter((v: any) => v.isActive === 1)
            .map((v: any) => v.venueId);

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: {

                }
            })
        }

        // Optional region filtering
        if (regionId && regionId !== 'null' && regionId !== 'undefined') {
            const venueIdsJSON = JSON.stringify(venueId);
            const venueIDS = await dbConnection.query(`CALL getVenueIdByRegionId(?, ?)`, [venueIdsJSON, regionId]);
            venueId = venueIDS[0].map((e: any) => e.venueId);

            if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
                return res.status(200).json({
                    status: true,
                    message: "You have no venues",
                    data: {}
                })
            }
        }


        // fetych clientEntityDetails
        const clientEntityIds =
            Array.isArray(clientEntityId)
                ? clientEntityId
                : typeof clientEntityId === "string"
                    ? (clientEntityId as string).split(",").map(id => id.trim())
                    : [];


        const clientEntityDetails = await getEntityDetails(clientEntityIds, token);

        const entityTypeMap = new Map();
        clientEntityDetails.data.forEach((entity: any) => {
            entityTypeMap.set(entity.clientEntityId, entity.entityTypeId.entityTypeName);
        });

        const venueMap = new Map();
        venues.forEach(v => venueMap.set(v.venueId, { venueName: v.venueName, clientEntityId: v.clientEntityId }));


        const startDate = Number(s_year) * 100 + (s_month ? Number(s_month) : 0);
        const endDate = Number(e_year) * 100 + (e_month ? Number(e_month) : 0);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        const ReportDetails = await getEntity(domain, 'report-detail');
        const ReportDetail = dbConnection.getRepository(ReportDetails);

        // Get questionId-wise percentage
        const questionPercentageQuery = ReportDetail
            .createQueryBuilder("rd")
            .innerJoin("rd.reportHdrId", "reportHdr")
            .where("reportHdr.venueId IN (:...venueId)", { venueId })
            .andWhere("(reportHdr.reportYear * 100 + reportHdr.reportMonth) BETWEEN :start AND :end", {
                start: startDate,
                end: endDate,
            });

        questionPercentageQuery.andWhere("reportHdr.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });


        const questionPercentage = await questionPercentageQuery
            .select("rd.QID", "questionId")
            .addSelect("reportHdr.venueId", "venueId")
            .addSelect("rd.questionLabel", "questionLabel")
            .addSelect(
                "CASE WHEN SUM(rd.maxScore) > 0 THEN SUM(rd.score) / SUM(rd.maxScore) * 100 ELSE 0 END",
                "percentage"
            )
            .groupBy("rd.QID")
            .addGroupBy("reportHdr.venueId")
            .getRawMany();

        // Fetch question metadata
        const questionIds = questionPercentage.map(item => item.questionId);
        if (questionIds.length === 0) {
            return res.status(404).json({
                status: false,
                message: "No questions with score found for the given criteria."
            });
        }
        const { data } = await getQuistionByQuestionId(questionIds, token);

        if (!data || data.length === 0) {
            return res.status(404).json({
                status: false,
                message: "No questions found for the given criteria."
            });
        }

        // Merge percentage with metadata
        const mergedResults = questionPercentage.map(qp => {
            const questionMeta = data.find(q => q.questionId === qp.questionId);
            const percentageValue = parseFloat(qp.percentage) === 0 ? null : parseFloat(qp.percentage);
            return {
                venueId: qp.venueId,
                questionId: qp.questionId,
                percentage: percentageValue,
                maxScore: questionMeta?.maxScore ?? null,
                question: questionMeta?.questions ?? null,
                questionWeightage: questionMeta?.questionWeightage ?? null,
                displayOrder: questionMeta?.displayOrder != null ? Number(questionMeta.displayOrder): Number.MAX_SAFE_INTEGER,
                questionLabel: qp.questionLabel,
                categoryId: questionMeta?.categoryId?.categoryId ?? null,
                categoryName: questionMeta?.categoryId?.categoryName ?? null
            };

        });

        const groupedByVenue: any = {};

        mergedResults.forEach(item => {
            const vId = item.venueId;

            const venueInfo = venueMap.get(vId);
            const venueName = venueInfo?.venueName || "Unknown Venue";
            const clientEntityId = venueInfo?.clientEntityId;

            const entityType = entityTypeMap.get(clientEntityId) || "";

            if (!groupedByVenue[vId]) {
                groupedByVenue[vId] = {
                    venueId: vId,
                    venueName: venueName,
                    VenueNameWithEntityType: entityType
                        ? `${venueName} (${entityType})`
                        : venueName,
                    questions: []
                };
            }

            // Push question (remove venueId before pushing)
            const { venueId, ...questionObj } = item;
            groupedByVenue[vId].questions.push(questionObj);
        });



        return res.status(200).json({
            status: true,
            message: QUESTION_REPORT_SUCCESS,
            data: Object.values(groupedByVenue)
        });

    } catch (error) {
        console.error("Error in getQuestionPercentage:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get question-summary-report by Date Range 
export const getQuestionDataByRange = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_month, e_month, s_year, e_year, regionId } = req.query;
        let { venueId } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: {

                }
            })
        }

        // Optional region filtering
        if (regionId && regionId !== 'null' && regionId !== 'undefined') {
            const venueIdsJSON = JSON.stringify(venueId);
            const venueIDS = await dbConnection.query(`CALL getVenueIdByRegionId(?, ?)`, [venueIdsJSON, regionId]);
            venueId = venueIDS[0].map((e: any) => e.venueId);

            if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
                return res.status(200).json({
                    status: true,
                    message: "You have no venues",
                    data: {}
                })
            }
        }

        const startDate = dayjs(`${s_year}-${s_month}-01`).startOf("month");
        const endDate = dayjs(`${e_year}-${e_month}-01`).endOf("month");
        const startNumeric = startDate.year() * 100 + (startDate.month() + 1);
        const endNumeric = endDate.year() * 100 + (endDate.month() + 1);


        const ReportDetails = await getEntity(domain, 'report-detail');
        const ReportDetail = dbConnection.getRepository(ReportDetails);

        // Get questionId-wise percentage
        const questionPercentage = await ReportDetail
            .createQueryBuilder("rd")
            .leftJoin("rd.reportHdrId", "reportHdr")
            .where("reportHdr.venueId IN (:...venueId)", { venueId })
            .andWhere("(reportHdr.reportYear * 100 + reportHdr.reportMonth) BEtWEEN :startNumeric AND :endNumeric ", { startNumeric, endNumeric })
            .select("rd.QID", "questionId")
            .addSelect("SUM(rd.score) / SUM(rd.maxScore)*100.0", "percentage")
            .groupBy("rd.QID")
            .getRawMany();

        // Fetch question metadata
        const questionIds = questionPercentage.map(item => item.questionId);
        if (questionIds.length === 0) {
            return res.status(404).json({
                status: false,
                message: "No questions with score found for the given criteria."
            });
        }
        const { data } = await getQuistionByQuestionId(questionIds, token);
        if (!data || data.length === 0) {
            return res.status(404).json({
                status: false,
                message: "No questions found for the given criteria."
            });
        }

        // Step 1: Merge percentage with metadata
        const mergedResults = questionPercentage.map(qp => {
            const questionMeta = data.find(q => q.questionId === qp.questionId);
            return {
                questionId: qp.questionId,
                percentage: parseFloat(qp.percentage),
                maxScore: questionMeta?.maxScore ?? null,
                question: questionMeta?.questions ?? null,
                questionWeightage: questionMeta?.questionWeightage ?? null,
                categoryId: questionMeta?.categoryId?.categoryId ?? null,
                categoryName: questionMeta?.categoryId?.categoryName ?? null
            };
        });

        // Step 2: Group by category
        const groupedByCategory: Record<string, any> = {};

        mergedResults.forEach(item => {
            const key = item.categoryId ?? 'unknown';
            if (!groupedByCategory[key]) {
                groupedByCategory[key] = {
                    categoryId: item.categoryId,
                    categoryName: item.categoryName,
                    questions: []
                };
            }

            groupedByCategory[key].questions.push({
                questionId: item.questionId,
                percentage: item.percentage,
                maxScore: item.maxScore,
                question: item.question,
                questionWeightage: item.questionWeightage
            });
        });

        // Step 3: Convert grouped object to array
        const finalGroupedOutput = Object.values(groupedByCategory);


        return res.status(200).json({
            status: true,
            message: QUESTION_REPORT_SUCCESS,
            data: finalGroupedOutput
        });

    } catch (error) {
        console.error("Error in getQuestionPercentage:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get Monthly Report PDF
export const getMonthlyGroupReportData = async (req: Request, res: Response): Promise<Response> => {
    try {
        const user = req.tokenData as UserDetails;
        let role = user.role;

        const { month, year, isVenueVisibleToClient } = req.query;
        const { clientEntityId, venues, userRole, canAreaManagerSeeApproveReport } = req;
        const accessebleVenueIds = req.venueId;
        const areaId = req.areaId;

        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const isVisible =
            isVenueVisibleToClient === 'true';
        if (isVisible) {
            role = 'venueadmin';
        }

        if ((role === 'clientadmin' || role === 'cliententityadmin') && areaId) {
            role = 'areaManager';
        }

        const venuesRes = await getVenueId(clientEntityId.toString(), token);
        const venueData = venuesRes.data;

        const venueId = venueData.map((venue: any) => venue.venueId);

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no vanues",
                data: {

                }
            })
        } else {


            // Fatch clientEntity Detail
            const { data } = await getEntityType(clientEntityId, token);
            const clientEntityName = data[0].entityName;
            const reportLogo = data[0].reportLogo;
            const reportCoverImage = data[0].reportCoverImage;
            const reportHeaderImage = data[0].reportHeaderImage;

            // Fetch All Category Details
            const { data: categoryDetails } = await getCategory(token);
            const categoryMap = new Map<number, string>();
            categoryDetails.forEach((cat: any) => categoryMap.set(cat.categoryId, cat.categoryName));

            const thisMonth = Number(month);
            const thisYear = Number(year);
            const { prevMonth, prevYear } = getPreviousMonthAndYear(thisMonth, thisYear);
            const lastYear = prevYear - 1;
            const startDate = lastYear * 100 + prevMonth;
            const endDate = prevYear * 100 + prevMonth;

            // const previousMonths = getAllPreviousMonthsOfYear(thisMonth, thisYear);
            const previousMonths = getPreviousNMonths(thisMonth, thisYear, 3);
            const previousMonth = getPreviousNMonths(thisMonth + 1, thisYear, 4);
            const previous12Month = getPrevious12Months(thisMonth, thisYear);

            const [ReportHdr, VenueCategoryScore] = await Promise.all([
                getEntity(domain, 'report-hdr'),
                getEntity(domain, 'venue-category-score')
            ]);

            const reportRepo = dbConnection.getRepository(ReportHdr);
            const categoryRepo = dbConnection.getRepository(VenueCategoryScore);

            const statusIds = await getStatusByRole(
                { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
            );

            const venueNameMap = new Map<number, string>();
            venues.forEach((v: any) => {
                venueNameMap.set(v.venueId, v.venueName);
            });

            let attachVenueName: (arr: any[]) => any[];
            let siteNumber = 0;
            if (role === 'areaManager' || role === 'venueadmin' || isVisible) {
                attachVenueName = (arr: any[]) =>
                    arr.map(item => {
                        const venueName = venueNameMap.get(item.venueId);
                        siteNumber++;
                        return {
                            ...item,
                            venueName: `SITE ${siteNumber} ${venueName || ''}`.trim()
                        };
                    });
            } else {
                attachVenueName = (arr: any[]) => arr.map(item => ({
                    ...item,
                    venueName: venueNameMap.get(item.venueId) || null
                }));
            }

            const attachCategoryName = (arr: any[]) => arr.map(item => ({
                ...item,
                categoryName: categoryMap.get(item.categoryId) || null
            }));

            const chartData = (month: number, year: number) => {
                const query = reportRepo
                    .createQueryBuilder("reportHdr")
                    .where("reportHdr.venueId IN (:...venueId)", { venueId: accessebleVenueIds })
                    .andWhere("reportHdr.reportYear = :year", { year })
                    .andWhere("reportHdr.reportMonth = :month", { month });


                query.andWhere("reportHdr.reportStatusId IN (:...reportStatusIds)", {
                    reportStatusIds: statusIds,
                });

                return query
                    .select("reportHdr.reportMonth", "reportMonth")
                    .addSelect("ROUND(AVG(reportHdr.finalScore), 2)", "avgScore")
                    .groupBy("reportHdr.reportMonth")
                    .orderBy("reportHdr.reportMonth", "ASC");
            };


            const getAvgScore = (month: number, year: number) => {
                const query = reportRepo
                    .createQueryBuilder('rh')
                    .select("AVG(rh.finalScore)", "avgScore")
                    .where("rh.reportMonth = :month", { month })
                    .andWhere("rh.reportYear = :year", { year })
                    .andWhere("rh.venueId IN (:...venueId)", { venueId: accessebleVenueIds });

                query.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                    reportStatusIds: statusIds,
                });

                return query.getRawOne().then((result: { avgScore: string | null }) => {
                    const avg = parseFloat(result?.avgScore || "");
                    return isNaN(avg) ? "N/A" : avg.toFixed(2);
                });
            };

            const buildCategoryQuery = (
                month: number,
                year: number,
                limit?: number,
                order: 'ASC' | 'DESC' = 'DESC'
            ) => {
                const qb = categoryRepo.createQueryBuilder('vc')
                    .leftJoin('vc.reportHeaderId', 'rh')
                    .select('vc.categoryId', 'categoryId')
                    .addSelect('ROUND(AVG(vc.score), 2)', 'score')
                    .where("rh.reportMonth = :month", { month })
                    .andWhere("rh.reportYear = :year", { year })
                    .andWhere("rh.venueId IN (:...venueId)", { venueId: accessebleVenueIds })
                    .andWhere("vc.isNonScoring = 0")
                    // .having("AVG(vc.score) > 0")
                    .groupBy('vc.categoryId')
                    .orderBy('score', order);

                if (limit) qb.limit(limit);

                qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                    reportStatusIds: statusIds,
                });


                return qb;
            };

            const buildSiteScoreQuery = (
                month: number,
                year: number,
                limit?: number,
                order: 'ASC' | 'DESC' = 'DESC'
            ) => {
                const qb = reportRepo.createQueryBuilder('rh')
                    .select("rh.venueId", "venueId")
                    .addSelect("ROUND(AVG(rh.finalScore), 2)", "avgScore")
                    .where("rh.reportMonth = :month", { month })
                    .andWhere("rh.reportYear = :year", { year })
                    .andWhere("rh.venueId IN (:...venueId)", { venueId })
                    .groupBy("rh.venueId")
                    .orderBy("avgScore", order);

                if (limit) qb.limit(limit);

                qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                    reportStatusIds: statusIds,
                });

                return qb;
            };


            const [
                currentAvg,
                prevAvg,
                pre12MonthAvg,
                overallReportData,
                // topCategorys,
                // bottomCategorys,
                allCategorys,
                // topSites,
                // bottomSites,
                allSites
            ] = await Promise.all([
                getAvgScore(thisMonth, thisYear),
                getAvgScore(prevMonth, prevYear),
                Promise.all(previous12Month.map(({ month, year }) =>
                    getAvgScore(month, year).then(avg => ({
                        month,
                        year,
                        avgScore: parseFloat(avg).toFixed(2)
                    }))
                )),
                Promise.all(previousMonth.map(({ month, year }) =>

                    chartData(month, year).getRawMany().then(data => ({
                        reportMonth: data[0]?.reportMonth || month,
                        avgScore: data[0]?.avgScore || "0.00"
                    }))
                )),

                // getReportChart(clientEntityId, year, month, token, domain),
                // buildCategoryQuery(thisMonth, thisYear, 5, 'DESC').getRawMany(),
                // buildCategoryQuery(thisMonth, thisYear, 5, 'ASC').getRawMany(),
                buildCategoryQuery(thisMonth, thisYear).getRawMany(),
                // buildSiteScoreQuery(thisMonth, thisYear, 5, 'DESC').getRawMany(),
                // buildSiteScoreQuery(thisMonth, thisYear, 5, 'ASC').getRawMany(),
                buildSiteScoreQuery(thisMonth, thisYear).getRawMany()
            ]);
            const venueIds = allSites.map(site => site.venueId);
            const categoryIds = allCategorys.map((cat: any) => cat.categoryId);

            if (!currentAvg || isNaN(Number(currentAvg)) || Number(currentAvg) === 0) {
                return res.status(200).json({
                    status: true,
                    message: "You have no Report this",
                    data: {

                    }
                })
            }

            //  Now use slice() after sorting
            const topCategorys = allCategorys.slice(0, 5);
            const bottomCategorys = allCategorys.slice(-5).reverse();
            const topSites = allSites.slice(0, 5);
            const bottomSites = allSites.slice(-5).reverse();


            const query = `
                  WITH ranked AS (
                    SELECT
                        rh.venueId,
                        ROUND(AVG(rh.finalScore), 2) AS avgScore,
                        rh.reportMonth  AS month,
                        rh.reportYear   AS year,
                        ROW_NUMBER() OVER (PARTITION BY rh.venueId
                                           ORDER BY rh.reportYear DESC, rh.reportMonth DESC) AS rn
                    FROM mmcommon.report_hdr rh
                    WHERE (rh.reportYear * 100 + rh.reportMonth)between ? AND ? 
                      AND rh.venueId IN (?)
                      AND rh.reportStatusId IN (?)
                    GROUP BY rh.venueId, rh.reportMonth, rh.reportYear              
                        )
                SELECT venueId, avgScore, month, year
                FROM   ranked
                WHERE  rn <= 3
                ORDER  BY year DESC, month DESC;
                `;
            let siteRows;

            siteRows = await dbConnection.query(query, [startDate, endDate, venueIds, statusIds]);


            type GroupedType = { month: number; year: number; scores: { venueId: number; score: number }[] };
            const grouped: Record<string, GroupedType> = siteRows
                .reduce((acc: Record<string, GroupedType>, { venueId, avgScore, month, year }) => {
                    const key = `${year}-${month}`;
                    acc[key] = acc[key] || { month, year, scores: [] };
                    acc[key].scores.push({ venueId, score: avgScore });
                    return acc;
                }, {} as Record<string, GroupedType>);

            Object.values(grouped).forEach((g: GroupedType) =>
                g.scores.sort((a, b) => Number(b.score) - Number(a.score))
            );

            const previousSiteScoress = Object.values(grouped)
                .sort((a, b) => {                 // optional: sort the groups themselves
                    if (b.year !== a.year) return b.year - a.year;
                    return b.month - a.month;
                });


            const categoryQuery = `
           WITH ranked AS (
                SELECT
                    vc.categoryId,
                    ROUND(AVG(vc.score), 2) AS score,
                    rh.reportMonth  AS month,
                    rh.reportYear   AS year,
                    /* per-category ranking by most-recent report */
                    ROW_NUMBER() OVER (PARTITION BY vc.categoryId
                                       ORDER BY rh.reportYear DESC, rh.reportMonth DESC) AS rn
                FROM mmcommon.venue_category_score vc
                JOIN mmcommon.report_hdr rh
                  ON rh.reportHeaderId = vc.reportHeaderId
                WHERE rh.venueId IN (?)
                AND (rh.reportYear * 100 + rh.reportMonth)between ? AND ?             
                  AND rh.reportStatusId IN (?)
                  AND vc.categoryId IN (?)
                GROUP BY vc.categoryId, rh.reportMonth, rh.reportYear
                HAVING AVG(vc.score) > 0
            )
            SELECT categoryId, score, month, year
            FROM   ranked
            WHERE  rn <= 3            -- last 3 reports per category
            ORDER  BY categoryId, year DESC, month DESC
            `;

            let categoryRows;

            categoryRows = await dbConnection.query(categoryQuery, [accessebleVenueIds, startDate, endDate, statusIds, categoryIds]);

            type categoryGroupedType = { month: number; year: number; scores: { categoryId: number; score: number }[] };
            const categoryGrouped: Record<string, categoryGroupedType> = categoryRows
                .reduce((acc: Record<string, categoryGroupedType>, { categoryId, score, month, year }) => {
                    const key = `${year}-${month}`;
                    acc[key] = acc[key] || { month, year, scores: [] };
                    acc[key].scores.push({ categoryId, score });
                    return acc;
                }, {} as Record<string, categoryGroupedType>);

            Object.values(categoryGrouped).forEach((g: categoryGroupedType) =>
                g.scores.sort((a, b) => Number(b.score) - Number(a.score))
            );

            const previousAvgScoress = Object.values(categoryGrouped)
                .sort((a, b) => {
                    if (b.year !== a.year) return b.year - a.year;
                    return b.month - a.month;
                });

            const categoryReport = buildCategoryTrackingReport(
                thisMonth,
                thisYear,
                allCategorys.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score).toFixed(2)
                })),
                previousAvgScoress
            );

            const siteReport = buildSiteTrackingReport(
                thisMonth,
                thisYear,
                allSites.map(item => ({
                    venueId: parseInt(item.venueId),
                    score: parseFloat(item.avgScore).toFixed(2)
                })),
                previousSiteScoress
            );

            const qb = categoryRepo.createQueryBuilder('vc')
                .leftJoin('vc.reportHeaderId', 'rh')
                .select('vc.categoryId', 'categoryId')
                .addSelect('rh.venueId', 'venueId')
                .addSelect('ROUND(AVG(vc.score), 2)', 'score')
                .where("rh.reportMonth = :month", { month })
                .andWhere("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueId)", { venueId })
                .andWhere("vc.isNonScoring = 0") // only scoring categories
                .groupBy('rh.venueId, vc.categoryId')
                .having('AVG(vc.score) > 0')
                .orderBy('score', 'DESC');

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });


            const allCategorysScore = await qb.getRawMany();

            let result: any[] = [];

            if (role === 'areaManager' || role === 'venueadmin' || isVisible) {
                const groupedByCategory: Record<number, {
                    categoryId: number;
                    venue: { venueId: number; score: number; venueName?: string }[];
                    totalScore: number;
                    count: number;
                    siteNumberCounter: number;
                    siteScore: number;
                    siteCount: number;
                }> = {};

                allCategorysScore.forEach(item => {
                    const categoryId = item.categoryId;
                    const venueId = parseInt(item.venueId);
                    const score = parseFloat(item.score);

                    if (!groupedByCategory[categoryId]) {
                        groupedByCategory[categoryId] = {
                            categoryId,
                            venue: [],
                            totalScore: 0,
                            count: 0,
                            siteNumberCounter: 1, // Initialize the counter
                            siteScore: 0,
                            siteCount: 0
                        };
                    }

                    const baseName = venueNameMap.get(venueId) || '';
                    const siteNumber = groupedByCategory[categoryId].siteNumberCounter++;
                    const siteLabel = `SITE ${siteNumber}${baseName ? ' ' + baseName : ''}`;

                    // Push venue with site label
                    groupedByCategory[categoryId].venue.push({
                        venueId,
                        score,
                        venueName: siteLabel
                    });

                    // Always add to total
                    groupedByCategory[categoryId].totalScore += score;
                    groupedByCategory[categoryId].count += 1;

                    // Only add to siteScore if venueName is not null in map
                    if (baseName) {
                        groupedByCategory[categoryId].siteScore += score;
                        groupedByCategory[categoryId].siteCount += 1;
                    }
                });

                // Build final result
                result = Object.values(groupedByCategory)
                    .filter(group => group.siteCount > 0)
                    .map(group => ({
                        categoryId: group.categoryId,
                        categoryName: categoryMap.get(group.categoryId) || null,
                        venue: group.venue,
                        average: Number((group.totalScore / group.count).toFixed(2)),
                        siteAverage: Number((group.siteScore / group.siteCount).toFixed(2))
                    }));

            } else {
                const groupedByCategory: Record<number, {
                    categoryId: number;
                    venue: { venueId: number; score: number; venueName?: string }[];
                    totalScore: number;
                    count: number;
                }> = {};

                allCategorysScore.forEach(item => {
                    const categoryId = item.categoryId;
                    const venueId = parseInt(item.venueId);
                    const score = parseFloat(item.score);

                    if (!groupedByCategory[categoryId]) {
                        groupedByCategory[categoryId] = {
                            categoryId,
                            venue: [],
                            totalScore: 0,
                            count: 0
                        };
                    }

                    groupedByCategory[categoryId].venue.push({
                        venueId,
                        score,
                        venueName: venueNameMap.get(venueId) || null
                    });

                    groupedByCategory[categoryId].totalScore += score;
                    groupedByCategory[categoryId].count += 1;
                });


                result = Object.values(groupedByCategory).map(group => ({
                    categoryId: group.categoryId,
                    categoryName: categoryMap.get(group.categoryId) || null,
                    venue: group.venue,
                    average: parseFloat((group.totalScore / group.count).toFixed(2))
                }));

            }


            let PerformanceThisMonth, ComparisonReport, AnnualReport, CategoryPerformance;

            if (role === 'clientadmin' || role === 'cliententityadmin') {
                PerformanceThisMonth = {
                    role,
                    reportLogo,
                    reportCoverImage,
                    reportHeaderImage,
                    Month: month,
                    Year: year,
                    thisMonthAverageScore: currentAvg,
                    previousMonthAverageScore: prevAvg,
                    difference: (currentAvg - prevAvg).toFixed(2),
                    overallReportData: overallReportData ?? null,
                    topCategorys: attachCategoryName(topCategorys),
                    bottomCategorys: attachCategoryName(bottomCategorys),
                    topSites: attachVenueName(topSites),
                    bottomSites: attachVenueName(bottomSites),
                    GroupCategoryScores: attachCategoryName(allCategorys),
                    GroupSiteScores: attachVenueName(allSites),
                }

                ComparisonReport = {
                    GroupCategoryTrackingReport: categoryReport.map(c => ({
                        ...c,
                        categoryName: categoryMap.get(c.categoryId) || null
                    })),
                    GroupSiteTrackingReport: siteReport.map(site => ({
                        ...site,
                        venueName: venueNameMap.get(site.venueId) || null
                    })).sort((a, b) => {
                        const nameA = a.venueName?.toLowerCase() || '';
                        const nameB = b.venueName?.toLowerCase() || '';
                        return nameA.localeCompare(nameB);
                    })
                }

                AnnualReport = {
                    GroupMonthlyProgressReport: pre12MonthAvg,
                }

                CategoryPerformance = result

            } else if (role === 'areaManager' || role === 'venueadmin' || isVisible) {
                let siteNumber = 0;

                PerformanceThisMonth = {
                    role,
                    reportLogo,
                    reportCoverImage,
                    reportHeaderImage,
                    Month: month,
                    Year: year,
                    thisMonthAverageScore: currentAvg,
                    previousMonthAverageScore: prevAvg,
                    difference: (currentAvg - prevAvg).toFixed(2),
                    overallReportData: overallReportData ?? null,
                    topCategorys: attachCategoryName(topCategorys),
                    bottomCategorys: attachCategoryName(bottomCategorys),
                    topSites: null,
                    bottomSites: null,
                    GroupCategoryScores: attachCategoryName(allCategorys),
                    GroupSiteScores: attachVenueName(allSites),
                }

                ComparisonReport = {
                    GroupCategoryTrackingReport: categoryReport.map(c => ({
                        ...c,
                        categoryName: categoryMap.get(c.categoryId) || null
                    })),

                    GroupSiteTrackingReport: siteReport.map(site => {
                        const venueName = venueNameMap.get(site.venueId);
                        siteNumber++;
                        return {
                            ...site,
                            venueName: `SITE ${siteNumber} ${venueName || ''}`.trim()
                        };
                    })

                }

                AnnualReport = {
                    GroupMonthlyProgressReport: pre12MonthAvg,
                }

                CategoryPerformance = result

            }



            // return res.status(200).json({
            //     status: true,
            //     message: PDF_GENERATED_SUCCESS,
            //     PerformanceThisMonth,
            //     ComparisonReport,
            //     AnnualReport,
            //     CategoryPerformance
            // });

            const htmlContent = await renderTestHTML({
                PerformanceThisMonth,
                ComparisonReport,
                AnnualReport,
                CategoryPerformance
            });

            const pdfFileName = `${clientEntityName} Group Monthly Report ${month}-${year}.pdf`;
            const pdfPath = await generatePDF(htmlContent, pdfFileName);
            res.download(pdfPath, pdfFileName);
            return
        }
    } catch (error) {
        console.error("Error in getMonthlyReportPdf:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Get previous month and year
export const getPreviousMonthAndYear = (month: number, year: number) => {
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    return { prevMonth, prevYear };
};

// Get all previous months of the same year (up to but not including the current month)
const getAllPreviousMonthsOfYear = (month: number, year: number) => {
    const months = [];
    for (let m = 1; m < month; m++) {
        months.push({ month: m, year });
    }
    return months;
};

// Get previous N months
export const getPreviousNMonths = (month: number, year: number, count: number) => {
    const result = [];

    for (let i = 1; i <= count; i++) {
        let newMonth = month - i;
        let newYear = year;

        if (newMonth <= 0) {
            newMonth += 12;
            newYear -= 1;
        }

        result.push({ month: newMonth, year: newYear });
    }

    return result.reverse(); // optional: to return in chronological order
};


// get Previous 12 Months
type MonthYear = { month: number; year: number };
export const getPrevious12Months = (currentMonth: number, currentYear: number): MonthYear[] => {
    const months: MonthYear[] = [];

    for (let i = 0; i < 12; i++) {
        months.push({ month: currentMonth, year: currentYear });

        // Move to previous month
        if (currentMonth === 1) {
            currentMonth = 12;
            currentYear -= 1;
        } else {
            currentMonth -= 1;
        }
    }

    return months; // No reverse, newest to oldest
};

// fatch category tracking report
export function buildCategoryTrackingReport(
    currentMonth: number,
    currentYear: number,
    currentScores: { categoryId: number; score: number }[],
    previousScoresData: {
        month: number;
        year: number;
        scores: { categoryId: number; score: number }[];
    }[]
) {
    const categoryMap: Record<number, { month: number; year: number; score: number }[]> = {};

    // 🟢 Build last 4 months list (current + 3 previous)
    const monthsToInclude: { month: number; year: number }[] = [];

    for (let i = 0; i < 4; i++) {
        let month = currentMonth - i;
        let year = currentYear;

        if (month <= 0) {
            month += 12;
            year -= 1;
        }

        monthsToInclude.push({ month, year });
    }

    // Add current scores
    currentScores.forEach(({ categoryId, score }) => {
        if (!categoryMap[categoryId]) categoryMap[categoryId] = [];
        categoryMap[categoryId].push({
            month: currentMonth,
            year: currentYear,
            score: parseFloat(score.toString()),
        });
    });

    // Add previous scores
    previousScoresData.forEach(({ month, year, scores }) => {
        scores.forEach(({ categoryId, score }) => {
            if (!categoryMap[categoryId]) categoryMap[categoryId] = [];
            categoryMap[categoryId].push({
                month,
                year,
                score: parseFloat(score.toString()),
            });
        });
    });

    // Final Report
    const finalReport = Object.entries(categoryMap).map(([categoryId, entries]) => {
        const numericCategoryId = parseInt(categoryId);

        // Create month-wise score map
        const scoreMap = new Map(
            entries.map(e => [`${e.month}-${e.year}`, e.score])
        );

        // Build fixed month array
        const fullScores = monthsToInclude.map(({ month, year }) => {
            const key = `${month}-${year}`;
            const score = scoreMap.has(key) ? scoreMap.get(key) : "";

            return {
                month,
                year,
                score,
            };
        });

        // Current score = first month (always current)
        const currentScore = fullScores[0]?.score;

        // Previous numeric scores only
        const previousNumericScores = fullScores
            .slice(1)
            .filter(s => typeof s.score === "number")
            .map(s => s.score as number);

        const previousAverage =
            previousNumericScores.length > 0
                ? previousNumericScores.reduce((a, b) => a + b, 0) /
                previousNumericScores.length
                : null;

        let formattedChange: string | null = null;

        if (
            typeof currentScore === "number" &&
            previousAverage !== null
        ) {
            const change = currentScore - previousAverage;
            const fixed = parseFloat(change.toFixed(2));
            formattedChange = fixed > 0 ? `+${fixed}` : `${fixed}`;
        }

        return {
            categoryId: numericCategoryId,
            scores: fullScores,
            average:
                previousAverage !== null
                    ? parseFloat(previousAverage.toFixed(2))
                    : null,
            change: formattedChange,
        };
    });

    return finalReport;
}

// fatch site tracking report
function buildSiteTrackingReport(
    currentMonth: number,
    currentYear: number,
    currentScores: { venueId: number; score: number }[],
    previousScoresData: {
        month: number;
        year: number;
        scores: { venueId: number; score: number }[];
    }[]
) {
    const siteMap: Record<number, { month: number; year: number; score: number | null }[]> = {};

    // Build a set of all months we want (current + previous from input)
    const allMonths: { month: number; year: number }[] = [];
    allMonths.push({ month: currentMonth, year: currentYear });
    previousScoresData.forEach(p => {
        allMonths.push({ month: p.month, year: p.year });
    });

    // Sort descending by year+month
    allMonths.sort((a, b) => {
        if (b.year !== a.year) return b.year - a.year;
        return b.month - a.month;
    });

    // Collect all venue IDs
    const allVenueIds = new Set<number>();
    currentScores.forEach(s => allVenueIds.add(s.venueId));
    previousScoresData.forEach(p => {
        p.scores.forEach(s => allVenueIds.add(s.venueId));
    });

    // Map of scores for quick lookup
    const scoreLookup: Record<string, number | string> = {};
    currentScores.forEach(({ venueId, score }) => {
        scoreLookup[`${venueId}-${currentYear}-${currentMonth}`] = score;
    });
    previousScoresData.forEach(({ month, year, scores }) => {
        scores.forEach(({ venueId, score }) => {
            scoreLookup[`${venueId}-${year}-${month}`] = score;
        });
    });

    // Build siteMap with continuous months
    allVenueIds.forEach(venueId => {
        siteMap[venueId] = allMonths.map(({ month, year }) => {
            const val = scoreLookup[`${venueId}-${year}-${month}`];
            let score: number | null = null;
            if (val !== undefined) {
                if (typeof val === "string") {
                    const parsed = parseFloat(val);
                    score = isNaN(parsed) ? null : parsed;
                } else if (typeof val === "number") {
                    score = val;
                }
            }
            return {
                month,
                year,
                score
            };
        });
    });

    // Calculate averages + change (current vs previous average)
    return Object.entries(siteMap).map(([venueId, entries]) => {
        // current score = first entry (most recent)
        const currentScore = entries[0]?.score ?? null;

        // collect previous scores (excluding first entry)
        const previousScores = entries.slice(1).map(e => e.score);

        // filter out nulls
        const validPreviousScores = previousScores.filter(s => s !== null) as number[];

        // average of previous months only
        const previousAverage = validPreviousScores.length > 0
            ? validPreviousScores.reduce((a, b) => a + b, 0) / validPreviousScores.length
            : null;

        // change = current − previousAverage
        let rawChange: number | null = null;
        if (currentScore !== null && previousAverage !== null) {
            rawChange = (currentScore as number) - previousAverage;
        }

        let formattedChange: string | null = null;
        if (rawChange !== null) {
            const numericChange = parseFloat(rawChange.toFixed(2));
            formattedChange = numericChange > 0
                ? `+${numericChange}`
                : `${numericChange}`;
        }

        return {
            venueId: parseInt(venueId),
            scores: entries,
            average: previousAverage !== null ? parseFloat(previousAverage.toFixed(2)) : null,
            change: formattedChange,
        };
    });
}


// get Previous Year 
const getPreviousYear = (year: number) => {
    return year - 1;
};

// fetch Yearly category tracking report
export function buildYearlyCategoryComparisonReport(
    scores: {
        year: number;
        scores: { categoryId: number; score: number }[];
    }[]
) {
    const categoryYearMap: Record<number, Record<number, number[]>> = {};

    // Step 1: Group scores by categoryId and year
    scores.forEach(({ year, scores }) => {
        scores.forEach(({ categoryId, score }) => {
            if (!categoryYearMap[categoryId]) categoryYearMap[categoryId] = {};
            if (!categoryYearMap[categoryId][year]) categoryYearMap[categoryId][year] = [];
            categoryYearMap[categoryId][year].push(parseFloat(score.toString()));
        });
    });

    // Determine all years present in the data (e.g., 2022, 2023)
    const allYears = Array.from(
        new Set(scores.map(s => s.year))
    ).sort((a, b) => b - a); // descending

    // Step 2: Calculate yearly averages and changes
    const finalReport = Object.entries(categoryYearMap).map(([categoryIdStr, yearlyData]) => {
        const categoryId = parseInt(categoryIdStr);

        const yearlyAverages = allYears.map(year => {
            const scores = yearlyData[year];
            if (!scores || scores.length === 0) {
                return { year, average: null };
            }
            const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
            return { year, average: parseFloat(avg.toFixed(2)) };
        });

        // Calculate change if both years have non-null values
        let change: string | null = null;
        if (
            yearlyAverages.length > 1 &&
            yearlyAverages[0].average !== null &&
            yearlyAverages[1].average !== null
        ) {
            const diff = yearlyAverages[0].average - yearlyAverages[1].average;
            const formattedDiff = parseFloat(diff.toFixed(2));
            change = formattedDiff >= 0 ? `+${formattedDiff}` : `${formattedDiff}`;
        }

        return {
            categoryId,
            yearlyAverages,
            change
        };
    });

    return finalReport;
}

// Fetch Yearly site tracking report
export function buildYearlySiteComparisonReport(
    scores: {
        year: number;
        scores: { venueId: number; score: number }[];
    }[]
) {
    const siteYearMap: Record<number, Record<number, number[]>> = {};

    // Step 1: Group scores by venueId and year
    scores.forEach(({ year, scores }) => {
        scores.forEach(({ venueId, score }) => {
            if (!siteYearMap[venueId]) siteYearMap[venueId] = {};
            if (!siteYearMap[venueId][year]) siteYearMap[venueId][year] = [];
            siteYearMap[venueId][year].push(parseFloat(score.toString()));
        });
    });

    // Step 2: Get all years used in any scores
    const allYears = Array.from(new Set(scores.map(s => s.year))).sort((a, b) => b - a); // descending

    // Step 3: Generate final report
    const finalReport = Object.entries(siteYearMap).map(([venueIdStr, yearlyData]) => {
        const venueId = parseInt(venueIdStr);

        const yearlyAverages = allYears.map(year => {
            const yearScores = yearlyData[year];
            if (!yearScores || yearScores.length === 0) return { year, average: null };

            const avg = yearScores.reduce((a, b) => a + b, 0) / yearScores.length;
            return { year, average: parseFloat(avg.toFixed(2)) };
        });

        let change: string | null = null;
        if (
            yearlyAverages.length > 1 &&
            yearlyAverages[0].average !== null &&
            yearlyAverages[1].average !== null
        ) {
            const diff = yearlyAverages[0].average - yearlyAverages[1].average;
            const formattedDiff = parseFloat(diff.toFixed(2));
            change = formattedDiff >= 0 ? `+${formattedDiff}` : `${formattedDiff}`;
        }

        return {
            venueId,
            yearlyAverages,
            change
        };
    });

    // 🔽 Sort by current year (first entry in yearlyAverages)
    finalReport.sort((a, b) => {
        const aAvg = a.yearlyAverages[0]?.average ?? -Infinity;
        const bAvg = b.yearlyAverages[0]?.average ?? -Infinity;
        return bAvg - aAvg;
    });

    return finalReport;
}

export const getCalenderYearReportData = async (req: Request, res: Response): Promise<Response> => {
    try {
        const user = req.tokenData as UserDetails;
        const role = user.role;

        const { month, year } = req.query;
        const { clientEntityId, venues, userRole, canAreaManagerSeeApproveReport } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const venuesRes = await getVenueId(clientEntityId.toString(), token);
        const venueData = venuesRes.data;

        const venueId = venueData.map((venue: any) => venue.venueId);

        let areaId = req.areaId

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no vanues",
                data: {}
            })
        }
        let clientEntityIds: number[] = [];

        if (Array.isArray(clientEntityId)) {
            clientEntityIds = clientEntityId.map(Number);
        } else if (typeof clientEntityId === "string") {
            clientEntityIds = (clientEntityId as string)
                .split(",")
                .map(id => Number(id.trim()))
                .filter(id => !isNaN(id));
        }

        const isWholeGroup = clientEntityIds.length > 1;

        // Fatch clientEntity Detail
        const { data } = await getEntityType(clientEntityId, token);
        const clientEntityName = data[0].entityName;
        const reportLogo = data[0].reportLogo;
        const reportCoverImage = data[0].reportCoverImage;
        const reportHeaderImage = data[0].reportHeaderImage;

        // Fetch All Category Details
        const { data: categoryDetails } = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.forEach((cat: any) => categoryMap.set(cat.categoryId, cat.categoryName));

        // const thisMonth = Number(month);
        const thisYear = Number(year);

        const previousYear = getPreviousYear(thisYear);
        // const { prevMonth, prevYear } = getPreviousMonthAndYear(thisMonth, thisYear);
        // const previousMonths = getAllPreviousMonthsOfYear(thisMonth, thisYear);
        // const previous12Month = getPrevious12Months(thisMonth, thisYear);

        const [ReportHdr, VenueCategoryScore] = await Promise.all([
            getEntity(domain, 'report-hdr'),
            getEntity(domain, 'venue-category-score')
        ]);

        const reportRepo = dbConnection.getRepository(ReportHdr);
        const categoryRepo = dbConnection.getRepository(VenueCategoryScore);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        let venueNameMap: Map<number, string> = new Map();

        if (isWholeGroup) {
            venueData.forEach((v: any) => {
                venueNameMap.set(v.venueId, `${v.venueName}-${v.shopTypeId.shopTypeName}`);
            });
        } else {
            venues.forEach((v: any) => {
                venueNameMap.set(v.venueId, v.venueName);
            });
        }

        let attachVenueName: (arr: any[]) => any[];
        let siteNumber = 0;
        if (role === 'areaManager' || role === 'venueadmin') {
            attachVenueName = (arr: any[]) =>
                arr.map(item => {
                    const venueName = venueNameMap.get(item.venueId);
                    siteNumber++;
                    return {
                        ...item,
                        venueName: `SITE ${siteNumber} ${venueName || ''}`.trim()
                    };
                });
        } else {
            attachVenueName = (arr: any[]) => arr.map(item => ({
                ...item,
                venueName: venueNameMap.get(item.venueId) || null
            }));
        }



        const attachCategoryName = (arr: any[]) => arr.map(item => ({
            ...item,
            categoryName: categoryMap.get(item.categoryId) || null
        }));

        const getAnnualScore = async (year: number) => {
            const qb = reportRepo.createQueryBuilder('rh')
                .select("AVG(rh.finalScore)", "avgScore")
                .addSelect("rh.reportMonth", "reportMonth")
                .where("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueId)", { venueId });

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });


            const results = await qb
                .groupBy("rh.reportMonth")
                .orderBy("reportMonth", "DESC")
                .getRawMany();

            return results.map(row => ({
                reportMonth: row.reportMonth,
                avgScore: parseFloat(row.avgScore || "0"),
            }));
        };


        const getAvgScore = async (year: number) => {
            const qb = reportRepo.createQueryBuilder('rh')
                .select("AVG(rh.finalScore)", "avgScore")
                .andWhere("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueId)", { venueId });

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });


            const result = await qb.getRawOne();
            return Number(parseFloat(result?.avgScore || "0").toFixed(2));
        };


        const buildCategoryQuery = (
            year: number,
            limit?: number,
            order: 'ASC' | 'DESC' = 'DESC'
        ) => {
            const qb = categoryRepo.createQueryBuilder('vc')
                .leftJoin('vc.reportHeaderId', 'rh')
                .select('vc.categoryId', 'categoryId')
                .addSelect('ROUND(AVG(vc.score), 2)', 'score')
                .andWhere("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueId)", { venueId })
                .andWhere("vc.isNonScoring = 0")
                .having("AVG(vc.score) > 0")
                .groupBy('vc.categoryId')
                .orderBy('score', order);

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });


            if (limit) qb.limit(limit);

            return qb;
        };

        const buildSiteScoreQuery = (
            year: number,
            limit?: number,
            order: 'ASC' | 'DESC' = 'DESC'
        ) => {
            const qb = reportRepo.createQueryBuilder('rh')
                .select("rh.venueId", "venueId")
                .addSelect("ROUND(AVG(rh.finalScore), 2)", "avgScore")
                .andWhere("rh.reportYear = :year", { year })
                .andWhere("rh.venueId IN (:...venueId)", { venueId });

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });

            qb.groupBy("rh.venueId")
                .orderBy("avgScore", order);

            if (limit) qb.limit(limit);

            return qb;
        };

        const [
            currentAvg,
            prevAvg,
            pre12MonthAvg,
            overallReportData,
            // topCategorys,
            // bottomCategorys,
            allCategorys,
            // topSites,
            // bottomSites,
            allSites
        ] = await Promise.all([
            getAvgScore(thisYear),
            getAvgScore(previousYear),
            // Promise.all(previous12Month.map(({ month, year }) =>
            getAnnualScore(thisYear).then(avgArr =>
                avgArr.map(avg => ({
                    Month: avg.reportMonth,
                    thisYear,
                    avgScore: parseFloat(avg.avgScore).toFixed(2)
                }))
            ),
            // )),
            getReportChart(clientEntityId, year, '', token, domain, areaId),
            // buildCategoryQuery(thisYear, 5, 'DESC').getRawMany(),
            // buildCategoryQuery(thisYear, 5, 'ASC').getRawMany(),
            buildCategoryQuery(thisYear).getRawMany(),
            // buildSiteScoreQuery(thisYear, 5, 'DESC').getRawMany(),
            // buildSiteScoreQuery(thisYear, 5, 'ASC').getRawMany(),
            buildSiteScoreQuery(thisYear).getRawMany()
        ]);

        //  Now use slice() after sorting
        const topCategorys = allCategorys.slice(0, 5);
        const bottomCategorys = allCategorys.slice(-5).reverse();
        const topSites = allSites.slice(0, 5);
        const bottomSites = allSites.slice(-5).reverse();


        const [previousAvgScores, previousSiteScores] = await Promise.all([
            // Promise.all(previousMonths.map(({ month, year }) =>
            buildCategoryQuery(previousYear).getRawMany().then(avg => ({
                // month,
                previousYear,
                scores: avg.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score)
                }))
            })),
            // )),
            // Promise.all(previousMonths.map(({ month, year }) =>
            buildSiteScoreQuery(previousYear).getRawMany().then(siteAvg => ({
                // month, 
                previousYear,
                scores: siteAvg.map(item => ({
                    venueId: parseInt(item.venueId),
                    score: parseFloat(item.avgScore),
                }))
            }))
            // ))
        ]);

        const categoryReport = buildYearlyCategoryComparisonReport([
            {
                year: thisYear,
                scores: allCategorys.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score).toFixed(2)
                }))
            },
            {
                year: previousYear,
                scores: previousAvgScores.scores.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score).toFixed(2)
                }))
            }
        ]);


        const siteReport = buildYearlySiteComparisonReport([
            {
                year: thisYear,
                scores: allSites.map(item => ({
                    venueId: parseInt(item.venueId),
                    score: parseFloat(item.avgScore).toFixed(2)
                }))
            },
            {
                year: previousYear,
                scores: previousSiteScores.scores.map(item => ({
                    venueId: item.venueId, // ✅ FIXED
                    score: parseFloat(item.score).toFixed(2)
                }))
            }
        ]);


        const query = await categoryRepo.createQueryBuilder('vc')
            .leftJoin('vc.reportHeaderId', 'rh')
            .select('vc.categoryId', 'categoryId')
            .addSelect('rh.venueId', 'venueId')
            .addSelect('ROUND(AVG(vc.score), 2)', 'score')
            .andWhere("rh.reportYear = :year", { year })
            .andWhere("rh.venueId IN (:...venueId)", { venueId });

        query.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const allCategorysScore = await query
            .groupBy('rh.venueId, vc.categoryId')
            .having('ROUND(AVG(vc.score), 2) > 0')
            .orderBy('score', 'DESC')
            .getRawMany();


        let result: any[] = [];

        if (role === 'areaManager' || role === 'venueadmin') {
            const groupedByCategory: Record<number, {
                categoryId: number;
                venue: { venueId: number; score: number; venueName?: string }[];
                totalScore: number;
                count: number;
                siteNumberCounter: number;
                siteScore: number;
                siteCount: number;
            }> = {};

            allCategorysScore.forEach(item => {
                const categoryId = item.categoryId;
                const venueId = parseInt(item.venueId);
                const score = parseFloat(item.score);

                if (!groupedByCategory[categoryId]) {
                    groupedByCategory[categoryId] = {
                        categoryId,
                        venue: [],
                        totalScore: 0,
                        count: 0,
                        siteNumberCounter: 1, // Initialize the counter
                        siteScore: 0,
                        siteCount: 0
                    };
                }

                const baseName = venueNameMap.get(venueId) || '';
                const siteNumber = groupedByCategory[categoryId].siteNumberCounter++;
                const siteLabel = `SITE ${siteNumber}${baseName ? ' ' + baseName : ''}`;

                // Push venue with site label
                groupedByCategory[categoryId].venue.push({
                    venueId,
                    score,
                    venueName: siteLabel
                });

                // Always add to total
                groupedByCategory[categoryId].totalScore += score;
                groupedByCategory[categoryId].count += 1;

                // Only add to siteScore if venueName is not null in map
                if (baseName) {
                    groupedByCategory[categoryId].siteScore += score;
                    groupedByCategory[categoryId].siteCount += 1;
                }
            });

            // Build final result
            result = Object.values(groupedByCategory).map(group => ({
                categoryId: group.categoryId,
                categoryName: categoryMap.get(group.categoryId) || null,
                venue: group.venue,
                average: parseFloat((group.totalScore / group.count).toFixed(2)),
                siteAverage: group.siteCount > 0
                    ? parseFloat((group.siteScore / group.siteCount).toFixed(2))
                    : 0
            }));

        } else {
            const groupedByCategory: Record<number, {
                categoryId: number;
                venue: { venueId: number; score: number; venueName?: string }[];
                totalScore: number;
                count: number;
            }> = {};

            allCategorysScore.forEach(item => {
                const categoryId = item.categoryId;
                const venueId = parseInt(item.venueId);
                const score = parseFloat(item.score);

                if (!groupedByCategory[categoryId]) {
                    groupedByCategory[categoryId] = {
                        categoryId,
                        venue: [],
                        totalScore: 0,
                        count: 0
                    };
                }

                groupedByCategory[categoryId].venue.push({
                    venueId,
                    score,
                    venueName: venueNameMap.get(venueId) || null
                });

                groupedByCategory[categoryId].totalScore += score;
                groupedByCategory[categoryId].count += 1;
            });


            result = Object.values(groupedByCategory).map(group => ({
                categoryId: group.categoryId,
                categoryName: categoryMap.get(group.categoryId) || null,
                venue: group.venue,
                average: parseFloat((group.totalScore / group.count).toFixed(2))
            }));

        }

        let PerformanceThisMonth, ComparisonReport, AnnualReport, CategoryPerformance;

        if (role === 'clientadmin' || role === 'cliententityadmin') {
            PerformanceThisMonth = {
                reportLogo,
                reportCoverImage,
                reportHeaderImage,
                Year: year,
                thisYearAverageScore: currentAvg,
                previousYearAverageScore: prevAvg,
                difference: (currentAvg - prevAvg).toFixed(2),
                overallReportData: overallReportData?.data ?? null,
                topCategorys: attachCategoryName(topCategorys),
                bottomCategorys: attachCategoryName(bottomCategorys),
                topSites: attachVenueName(topSites),
                bottomSites: attachVenueName(bottomSites),
                GroupCategoryScores: attachCategoryName(allCategorys),
                GroupSiteScores: attachVenueName(allSites),
            }

            ComparisonReport = {
                GroupCategoryTrackingReport: categoryReport.map(c => ({
                    ...c,
                    categoryName: categoryMap.get(c.categoryId) || null
                })),
                GroupSiteTrackingReport: siteReport.map(site => ({
                    ...site,
                    venueName: venueNameMap.get(site.venueId) || null
                }))
            }

            AnnualReport = {
                GroupMonthlyProgressReport: pre12MonthAvg,
            }

            CategoryPerformance = result

        } else if (role === 'areaManager' || role === 'venueadmin') {
            let siteNumber = 0;

            PerformanceThisMonth = {
                reportLogo,
                reportCoverImage,
                reportHeaderImage,
                Year: year,
                thisYearAverageScore: currentAvg,
                previousYearAverageScore: prevAvg,
                difference: (currentAvg - prevAvg).toFixed(2),
                overallReportData: overallReportData?.data ?? null,
                topCategorys: attachCategoryName(topCategorys),
                bottomCategorys: attachCategoryName(bottomCategorys),
                topSites: null,
                bottomSites: null,
                GroupCategoryScores: attachCategoryName(allCategorys),
                GroupSiteScores: attachVenueName(allSites),
            }

            ComparisonReport = {
                GroupCategoryTrackingReport: categoryReport.map(c => ({
                    ...c,
                    categoryName: categoryMap.get(c.categoryId) || null
                })),

                GroupSiteTrackingReport: siteReport.map(site => {
                    const venueName = venueNameMap.get(site.venueId);
                    siteNumber++;
                    return {
                        ...site,
                        venueName: `SITE ${siteNumber} ${venueName || ''}`.trim()
                    };
                })

            }

            AnnualReport = {
                GroupMonthlyProgressReport: pre12MonthAvg,
            }

            CategoryPerformance = result

        }

        // return res.status(200).json({
        //     status: true,
        //     message: PDF_GENERATED_SUCCESS,
        //     PerformanceThisMonth: {
        //         thisYearAverageScore: currentAvg,
        //         previousYearAverageScore: prevAvg,
        //         difference: (currentAvg - prevAvg).toFixed(2),
        //         overallReportData: overallReportData?.data ?? null,
        //         topCategorys: attachCategoryName(topCategorys),
        //         bottomCategorys: attachCategoryName(bottomCategorys),
        //         topSites: attachVenueName(topSites),
        //         bottomSites: attachVenueName(bottomSites),
        //         GroupCategoryScores: attachCategoryName(allCategorys),
        //         GroupSiteScores: attachVenueName(allSites),
        //     },
        //     ComparisonReport: {
        //         GroupCategoryTrackingReport: categoryReport.map(c => ({
        //             ...c,
        //             categoryName: categoryMap.get(c.categoryId) || null
        //         })),
        //         GroupSiteTrackingReport: siteReport.map(site => ({
        //             ...site,
        //             venueName: venueNameMap.get(site.venueId) || null
        //         }))
        //     },
        //     AnnualReport: {
        //         GroupMonthlyProgressReport: pre12MonthAvg,
        //     },
        //     CategoryPerformance: result
        // });

        const htmlContent = await renderCalenderHTML({
            PerformanceThisMonth,
            ComparisonReport,
            AnnualReport,
            CategoryPerformance
        });

        const pdfFileName = `${clientEntityName} Group Calender Report ${year}.pdf`;
        const pdfPath = await generatePDF(htmlContent, pdfFileName);
        res.download(pdfPath, pdfFileName);
        return

    } catch (error) {
        console.error("Error in getCalenderYearReportData:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
}


// Get Financial Year Month Function
function getFinancialYearMonths(year: number): { month: number; year: number }[] {
    const result: { month: number; year: number }[] = [];

    // July (7) to December (12) → year - 1
    for (let month = 7; month <= 12; month++) {
        result.push({ month, year: year - 1 });
    }

    // January (1) to June (6) → year
    for (let month = 1; month <= 6; month++) {
        result.push({ month, year });
    }

    return result;
}

//  fetch financial Year category tracking report
export function buildFinancialYearCategoryComparisonReport(
    scores: {
        year: string; // e.g., "2024/25"
        scores: { categoryId: number; score: number }[];
    }[]
) {
    const categoryYearMap: Record<number, Record<string, number[]>> = {};

    // Step 1: Group scores by categoryId and year
    scores.forEach(({ year, scores }) => {
        scores.forEach(({ categoryId, score }) => {
            if (!categoryYearMap[categoryId]) categoryYearMap[categoryId] = {};
            if (!categoryYearMap[categoryId][year]) categoryYearMap[categoryId][year] = [];
            categoryYearMap[categoryId][year].push(parseFloat(score.toString()));
        });
    });

    // Step 2: Determine all unique financial years across all categories
    const allYears = Array.from(new Set(scores.map(s => s.year))).sort().reverse();

    // Step 3: Build the report
    const finalReport = Object.entries(categoryYearMap).map(([categoryIdStr, yearlyData]) => {
        const categoryId = parseInt(categoryIdStr);

        const yearlyAverages = allYears.map(year => {
            const yearScores = yearlyData[year];
            if (!yearScores || yearScores.length === 0) return { year, average: null };

            const avg = yearScores.reduce((a, b) => a + b, 0) / yearScores.length;
            return { year, average: parseFloat(avg.toFixed(2)) };
        });

        // Calculate change only if both years are available
        let change: string | null = null;
        if (
            yearlyAverages.length > 1 &&
            yearlyAverages[0].average !== null &&
            yearlyAverages[1].average !== null
        ) {
            const diff = yearlyAverages[0].average - yearlyAverages[1].average;
            const formattedDiff = parseFloat(diff.toFixed(2));
            change = formattedDiff >= 0 ? `+${formattedDiff}` : `${formattedDiff}`;
        }

        return {
            categoryId,
            yearlyAverages,
            change
        };
    });

    return finalReport;
}

// Fetch financial Year site tracking report
export function buildFinancialYearSiteComparisonReport(
    scores: {
        year: string; // e.g. "2023/24"
        scores: { venueId: number; score: number }[];
    }[]
) {
    const siteYearMap: Record<number, Record<string, number[]>> = {};

    // Step 1: Group scores by venueId and year
    scores.forEach(({ year, scores }) => {
        scores.forEach(({ venueId, score }) => {
            if (!siteYearMap[venueId]) siteYearMap[venueId] = {};
            if (!siteYearMap[venueId][year]) siteYearMap[venueId][year] = [];
            siteYearMap[venueId][year].push(parseFloat(score.toString()));
        });
    });

    // Step 2: Collect all unique years across all venues
    const allYears = Array.from(new Set(scores.map(s => s.year))).sort((a, b) => {
        const startA = parseInt(a.split('/')[0]);
        const startB = parseInt(b.split('/')[0]);
        return startB - startA; // Descending by start year
    });

    // Step 3: Build the report
    const finalReport = Object.entries(siteYearMap).map(([venueIdStr, yearlyData]) => {
        const venueId = parseInt(venueIdStr);

        const yearlyAverages = allYears.map(year => {
            const yearScores = yearlyData[year];
            if (!yearScores || yearScores.length === 0) return { year, average: null };

            const avg = yearScores.reduce((a, b) => a + b, 0) / yearScores.length;
            return { year, average: parseFloat(avg.toFixed(2)) };
        });

        let change: string | null = null;
        if (
            yearlyAverages.length > 1 &&
            yearlyAverages[0].average !== null &&
            yearlyAverages[1].average !== null
        ) {
            const diff = yearlyAverages[0].average - yearlyAverages[1].average;
            const formattedDiff = parseFloat(diff.toFixed(2));
            change = formattedDiff >= 0 ? `+${formattedDiff}` : `${formattedDiff}`;
        }

        return {
            venueId,
            yearlyAverages,
            change
        };
    });
    const latestYear = allYears[0];

    finalReport.sort((a, b) => {
        const aAvg = a.yearlyAverages.find(y => y.year === latestYear)?.average ?? -Infinity;
        const bAvg = b.yearlyAverages.find(y => y.year === latestYear)?.average ?? -Infinity;
        return bAvg - aAvg;
    });



    return finalReport;
}

export const getFinancialYearReportData = async (req: Request, res: Response): Promise<Response> => {
    try {
        const user = req.tokenData as UserDetails;
        const role = user.role;

        const { month, year } = req.query;
        const { clientEntityId, venues, userRole, canAreaManagerSeeApproveReport } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        const venuesRes = await getVenueId(clientEntityId.toString(), token);
        const venueData = venuesRes.data;

        const venueId = venueData.map((venue: any) => venue.venueId);

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no vanues",
                data: {}
            })
        }

        let clientEntityIds: number[] = [];

        if (Array.isArray(clientEntityId)) {
            clientEntityIds = clientEntityId.map(Number);
        } else if (typeof clientEntityId === "string") {
            clientEntityIds = (clientEntityId as string)
                .split(",")
                .map(id => Number(id.trim()))
                .filter(id => !isNaN(id));
        }

        const isWholeGroup = clientEntityIds.length > 1;


        // Fetch clientEntity Detail
        const { data } = await getEntityType(clientEntityId, token);
        const clientEntityName = data[0].entityName;
        const reportLogo = data[0].reportLogo;
        const reportCoverImage = data[0].reportCoverImage;
        const reportHeaderImage = data[0].reportHeaderImage;

        // Fetch All Category Details
        const { data: categoryDetails } = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.forEach((cat: any) => categoryMap.set(cat.categoryId, cat.categoryName));

        // const thisMonth = Number(month);
        const thisYear = Number(year);

        // get Financial Month & Year
        const financialmonthYear = await getFinancialYearMonths(thisYear);


        // const previousYear = await getPreviousYear(thisYear);
        const previousYear = thisYear;
        const startYear = previousYear;
        const endYear = startYear + 1;

        const previous_startYear = startYear - 1;
        const previous_endYear = previous_startYear + 1;

        // const { prevMonth, prevYear } = getPreviousMonthAndYear(thisMonth, thisYear);
        // const previousMonths = getAllPreviousMonthsOfYear(thisMonth, thisYear);
        // const previous12Month = getPrevious12Months(thisMonth, thisYear);

        const [ReportHdr, VenueCategoryScore] = await Promise.all([
            getEntity(domain, 'report-hdr'),
            getEntity(domain, 'venue-category-score')
        ]);

        const reportRepo = dbConnection.getRepository(ReportHdr);
        const categoryRepo = dbConnection.getRepository(VenueCategoryScore);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        let venueNameMap: Map<number, string> = new Map();

        if (isWholeGroup) {
            venueData.forEach((v: any) => {
                venueNameMap.set(v.venueId, `${v.venueName}-${v.shopTypeId.shopTypeName}`);
            });
        } else {
            venues.forEach((v: any) => {
                venueNameMap.set(v.venueId, v.venueName);
            });
        }

        let attachVenueName: (arr: any[]) => any[];
        let siteNumber = 0;
        if (role === 'areaManager' || role === 'venueadmin') {
            attachVenueName = (arr: any[]) =>
                arr.map(item => {
                    const venueName = venueNameMap.get(item.venueId);
                    siteNumber++;
                    return {
                        ...item,
                        venueName: `SITE ${siteNumber} ${venueName || ''}`.trim()
                    };
                });
        } else {
            attachVenueName = (arr: any[]) => arr.map(item => ({
                ...item,
                venueName: venueNameMap.get(item.venueId) || null
            }));
        }

        const attachCategoryName = (arr: any[]) => arr.map(item => ({
            ...item,
            categoryName: categoryMap.get(item.categoryId) || null
        }));

        const getAnnualScore = (startYear: number, endYear: number) => {
            const qb = reportRepo.createQueryBuilder('rh')
                .select("AVG(rh.finalScore)", "avgScore")
                .addSelect("rh.reportMonth", "reportMonth")
                .addSelect("rh.reportYear", "reportYear")
                .where(new Brackets(qb => {
                    qb.where("rh.reportYear = :startYear AND rh.reportMonth >= 7", { startYear })
                        .orWhere("rh.reportYear = :endYear AND rh.reportMonth <= 6", { endYear });
                }))
                .andWhere("rh.venueId IN (:...venueId)", { venueId });

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });

            return qb.groupBy("rh.reportMonth");
        };


        const getAvgScore = async (startYear: number, endYear: number): Promise<number> => {
            const qb = reportRepo.createQueryBuilder("rh")
                .select("AVG(rh.finalScore)", "avgScore")
                .where(new Brackets(qb => {
                    qb.where("rh.reportYear = :startYear AND rh.reportMonth >= 7", { startYear })
                        .orWhere("rh.reportYear = :endYear AND rh.reportMonth <= 6", { endYear });
                }))
                .andWhere("rh.venueId IN (:...venueId)", { venueId });

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });

            const result = await qb.getRawOne();
            return Number(parseFloat(result?.avgScore || "0").toFixed(2));
        };



        const buildCategoryQuery = (
            startYear: number,
            endYear: number,
            limit?: number,
            order: 'ASC' | 'DESC' = 'DESC'
        ) => {
            const qb = categoryRepo.createQueryBuilder('vc')
                .leftJoin('vc.reportHeaderId', 'rh')
                .select('vc.categoryId', 'categoryId')
                .addSelect('ROUND(AVG(vc.score), 2)', 'score')
                .where(new Brackets(qb => {
                    qb.where("rh.reportYear = :startYear AND rh.reportMonth >= 7", { startYear })
                        .orWhere("rh.reportYear = :endYear AND rh.reportMonth <= 6", { endYear });
                }))
                .andWhere("rh.venueId IN (:...venueId)", { venueId })
                .andWhere("vc.isNonScoring = 0")
                .having("AVG(vc.score) > 0")
                .groupBy('vc.categoryId')
                .orderBy('score', order);

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });

            if (limit) qb.limit(limit);

            return qb;
        };

        const buildSiteScoreQuery = (
            startYear: number,
            endYear: number,
            limit?: number,
            order: 'ASC' | 'DESC' = 'DESC'
        ) => {
            const qb = reportRepo.createQueryBuilder('rh')
                .select("rh.venueId", "venueId")
                .addSelect("ROUND(AVG(rh.finalScore),2)", "avgScore")
                .where(new Brackets(qb => {
                    qb.where("rh.reportYear = :startYear AND rh.reportMonth >= 7", { startYear })
                        .orWhere("rh.reportYear = :endYear AND rh.reportMonth <= 6", { endYear });
                }))
                .andWhere("rh.venueId IN (:...venueId)", { venueId })
                .groupBy("rh.venueId")
                .orderBy("avgScore", order);

            qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            });

            if (limit) qb.limit(limit);

            return qb;
        };

        const [
            currentAvg,
            prevAvg,
            annualScores,
            allCategorys,
            allSites
        ] = await Promise.all([
            getAvgScore(startYear, endYear),
            getAvgScore(previous_startYear, previous_endYear),
            getAnnualScore(startYear, endYear).getRawMany(),
            buildCategoryQuery(startYear, endYear).getRawMany(),
            buildSiteScoreQuery(startYear, endYear).getRawMany()
        ]);

        // Sort in-memory
        const pre12MonthAvg = [...annualScores]
            .sort((a, b) => {
                if (a.reportYear !== b.reportYear) return b.reportYear - a.reportYear;
                return b.reportMonth - a.reportMonth;
            })
            .map(avg => ({
                Month: avg.reportMonth,
                year: avg.reportYear,
                avgScore: parseFloat(avg.avgScore).toFixed(2),
            }));

        const overallReportData = [...annualScores]
            .sort((a, b) => {
                if (a.reportYear !== b.reportYear) return a.reportYear - b.reportYear;
                return a.reportMonth - b.reportMonth;
            })
            .map(avg => ({
                Month: avg.reportMonth,
                year: avg.reportYear,
                avgScore: parseFloat(avg.avgScore).toFixed(2),
            }));


        // Now use slice() after sorting
        const topCategorys = allCategorys.slice(0, 5);
        const bottomCategorys = allCategorys.slice(-5).reverse();
        const topSites = allSites.slice(0, 5);
        const bottomSites = allSites.slice(-5).reverse();


        const [previousAvgScores, previousSiteScores] = await Promise.all([
            // Promise.all(previousMonths.map(({ month, year }) =>
            buildCategoryQuery(previous_startYear, previous_endYear).getRawMany().then(avg => ({
                // month,
                previousYear,
                scores: avg.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score)
                }))
            })),
            // )),
            // Promise.all(previousMonths.map(({ month, year }) =>
            buildSiteScoreQuery(previous_startYear, previous_endYear).getRawMany().then(siteAvg => ({
                // month, 
                previousYear,
                scores: siteAvg.map(item => ({
                    venueId: parseInt(item.venueId),
                    score: parseFloat(item.avgScore),
                }))
            }))
            // ))
        ]);

        const categoryReport = buildFinancialYearCategoryComparisonReport([
            {
                year: `${startYear}/${endYear}`, // -> e.g., "2025/24"
                scores: allCategorys.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score)
                }))
            },
            {
                year: `${previous_startYear}/${previous_endYear}`, // -> e.g., "2024/23"
                scores: previousAvgScores.scores.map(item => ({
                    categoryId: item.categoryId,
                    score: parseFloat(item.score)
                }))
            }
        ]);


        const siteReport = buildFinancialYearSiteComparisonReport([
            {
                year: `${startYear}/${endYear}`,
                scores: allSites.map(item => ({
                    venueId: parseInt(item.venueId),
                    score: parseFloat(item.avgScore)
                }))
            },
            {
                year: `${previous_startYear}/${previous_endYear}`,
                scores: previousSiteScores.scores.map(item => ({
                    venueId: item.venueId,
                    score: parseFloat(item.score)
                }))
            }
        ]);

        const allCategorysScoreQuery = categoryRepo.createQueryBuilder('vc')
            .leftJoin('vc.reportHeaderId', 'rh')
            .select('vc.categoryId', 'categoryId')
            .addSelect('rh.venueId', 'venueId')
            .addSelect('ROUND(AVG(vc.score), 2)', 'score')
            .where(new Brackets(qb => {
                qb.where("rh.reportYear = :startYear AND rh.reportMonth >= 7", { startYear })
                    .orWhere("rh.reportYear = :endYear AND rh.reportMonth <= 6", { endYear });
            }))
            .andWhere("rh.venueId IN (:...venueId)", { venueId });

        allCategorysScoreQuery.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const allCategorysScore = await allCategorysScoreQuery
            .groupBy('rh.venueId, vc.categoryId')
            .having('ROUND(AVG(vc.score), 2) > 0')
            .orderBy('score', 'DESC')
            .getRawMany();

        let result: any[] = [];

        if (role === 'areaManager' || role === 'venueadmin') {
            const groupedByCategory: Record<number, {
                categoryId: number;
                venue: { venueId: number; score: number; venueName?: string }[];
                totalScore: number;
                count: number;
                siteNumberCounter: number;
                siteScore: number;
                siteCount: number;
            }> = {};

            allCategorysScore.forEach(item => {
                const categoryId = item.categoryId;
                const venueId = parseInt(item.venueId);
                const score = parseFloat(item.score);

                if (!groupedByCategory[categoryId]) {
                    groupedByCategory[categoryId] = {
                        categoryId,
                        venue: [],
                        totalScore: 0,
                        count: 0,
                        siteNumberCounter: 1, // Initialize the counter
                        siteScore: 0,
                        siteCount: 0
                    };
                }

                const baseName = venueNameMap.get(venueId) || '';
                const siteNumber = groupedByCategory[categoryId].siteNumberCounter++;
                const siteLabel = `SITE ${siteNumber}${baseName ? ' ' + baseName : ''}`;

                // Push venue with site label
                groupedByCategory[categoryId].venue.push({
                    venueId,
                    score,
                    venueName: siteLabel
                });

                // Always add to total
                groupedByCategory[categoryId].totalScore += score;
                groupedByCategory[categoryId].count += 1;

                // Only add to siteScore if venueName is not null in map
                if (baseName) {
                    groupedByCategory[categoryId].siteScore += score;
                    groupedByCategory[categoryId].siteCount += 1;
                }
            });

            // Build final result
            result = Object.values(groupedByCategory).map(group => ({
                categoryId: group.categoryId,
                categoryName: categoryMap.get(group.categoryId) || null,
                venue: group.venue,
                average: parseFloat((group.totalScore / group.count).toFixed(2)),
                siteAverage: group.siteCount > 0
                    ? parseFloat((group.siteScore / group.siteCount).toFixed(2))
                    : 0
            }));

        } else {
            const groupedByCategory: Record<number, {
                categoryId: number;
                venue: { venueId: number; score: number; venueName?: string }[];
                totalScore: number;
                count: number;
            }> = {};

            allCategorysScore.forEach(item => {
                const categoryId = item.categoryId;
                const venueId = parseInt(item.venueId);
                const score = parseFloat(item.score);

                if (!groupedByCategory[categoryId]) {
                    groupedByCategory[categoryId] = {
                        categoryId,
                        venue: [],
                        totalScore: 0,
                        count: 0
                    };
                }

                groupedByCategory[categoryId].venue.push({
                    venueId,
                    score,
                    venueName: venueNameMap.get(venueId) || null
                });

                groupedByCategory[categoryId].totalScore += score;
                groupedByCategory[categoryId].count += 1;
            });


            result = Object.values(groupedByCategory).map(group => ({
                categoryId: group.categoryId,
                categoryName: categoryMap.get(group.categoryId) || null,
                venue: group.venue,
                average: parseFloat((group.totalScore / group.count).toFixed(2))
            }));

        }

        let PerformanceThisMonth, ComparisonReport, AnnualReport, CategoryPerformance;

        if (role === 'clientadmin' || role === 'cliententityadmin') {
            PerformanceThisMonth = {
                reportLogo,
                reportCoverImage,
                reportHeaderImage,
                year: `${startYear}/${endYear}`,
                thisFinancialYearAverageScore: currentAvg,
                previousFinancialYearhAverageScore: prevAvg,
                difference: (currentAvg - prevAvg).toFixed(2),
                overallReportData: overallReportData ?? null,
                topCategorys: attachCategoryName(topCategorys),
                bottomCategorys: attachCategoryName(bottomCategorys),
                topSites: attachVenueName(topSites),
                bottomSites: attachVenueName(bottomSites),
                GroupCategoryScores: attachCategoryName(allCategorys),
                GroupSiteScores: attachVenueName(allSites),
            }

            ComparisonReport = {
                GroupCategoryTrackingReport: categoryReport.map(c => ({
                    ...c,
                    categoryName: categoryMap.get(c.categoryId) || null
                })),
                GroupSiteTrackingReport: siteReport.map(site => ({
                    ...site,
                    venueName: venueNameMap.get(site.venueId) || null
                })).sort((a, b) => {
                    const nameA = a.venueName?.toLowerCase() || '';
                    const nameB = b.venueName?.toLowerCase() || '';
                    return nameA.localeCompare(nameB);
                })
            }

            AnnualReport = {
                GroupMonthlyProgressReport: pre12MonthAvg,
            }

            CategoryPerformance = result

        } else if (role === 'areaManager' || role === 'venueadmin') {
            let siteNumber = 0;

            PerformanceThisMonth = {
                reportLogo,
                reportCoverImage,
                reportHeaderImage,
                year: `${startYear}/${endYear}`,
                thisFinancialYearAverageScore: currentAvg,
                previousFinancialYearhAverageScore: prevAvg,
                difference: (currentAvg - prevAvg).toFixed(2),
                overallReportData: overallReportData ?? null,
                topCategorys: attachCategoryName(topCategorys),
                bottomCategorys: attachCategoryName(bottomCategorys),
                topSites: null,
                bottomSites: null,
                GroupCategoryScores: attachCategoryName(allCategorys),
                GroupSiteScores: attachVenueName(allSites),
            }

            ComparisonReport = {
                GroupCategoryTrackingReport: categoryReport.map(c => ({
                    ...c,
                    categoryName: categoryMap.get(c.categoryId) || null
                })),

                GroupSiteTrackingReport: siteReport.map(site => {
                    const venueName = venueNameMap.get(site.venueId);
                    siteNumber++;
                    return {
                        ...site,
                        venueName: `SITE ${siteNumber} ${venueName || ''}`.trim()
                    };
                })

            }

            AnnualReport = {
                GroupMonthlyProgressReport: pre12MonthAvg,
            }

            CategoryPerformance = result

        }

        // return res.status(200).json({
        //     status: true,
        //     message: PDF_GENERATED_SUCCESS,
        //     PerformanceThisMonth: {
        //         thisFinancialYearAverageScore: currentAvg,
        //         previousFinancialYearhAverageScore: prevAvg,
        //         difference: (currentAvg - prevAvg).toFixed(2),
        //         overallReportData: overallReportData ?? null,
        //         topCategorys: attachCategoryName(topCategorys),
        //         bottomCategorys: attachCategoryName(bottomCategorys),
        //         topSites: attachVenueName(topSites),
        //         bottomSites: attachVenueName(bottomSites),
        //         GroupCategoryScores: attachCategoryName(allCategorys),
        //         GroupSiteScores: attachVenueName(allSites),
        //     },
        //     ComparisonReport: {
        //         GroupCategoryTrackingReport: categoryReport.map(c => ({
        //             ...c,
        //             categoryName: categoryMap.get(c.categoryId) || null
        //         })),
        //         GroupSiteTrackingReport: siteReport.map(site => ({
        //             ...site,
        //             venueName: venueNameMap.get(site.venueId) || null
        //         }))
        //     },
        //     AnnualReport: {
        //         GroupMonthlyProgressReport: pre12MonthAvg,
        //     },
        //     CategoryPerformance: result
        // });

        const htmlContent = await renderFinancialHTML({
            PerformanceThisMonth,
            ComparisonReport,
            AnnualReport,
            CategoryPerformance
        });

        const pdfFileName = `${clientEntityName} Group Financial Report ${year}.pdf`;
        const pdfPath = await generatePDF(htmlContent, pdfFileName);
        res.download(pdfPath, pdfFileName);
        return

    } catch (error) {
        console.error("Error in getMonthlyReportPdf:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};



//                             <<------         APIS For Web        ------>>


// Fetch start-rating-performance-report Data
export const getStarRatingPerformanceReport = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { month, year } = req.query;
        const { venueId, venues, userRole, canAreaManagerSeeApproveReport } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({
                status: true,
                message: "You have no venues",
                data: []
            });
        }

        const [ReportStarRating] = await Promise.all([
            getEntity(domain, 'report-star-rating')
        ]);

        const starRatingRepo = dbConnection.getRepository(ReportStarRating);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        const rawResultsQuery = starRatingRepo.createQueryBuilder('sr')
            .leftJoin('sr.reportHeaderId', 'rh')
            .leftJoin('sr.starRatingId', 's')
            .select([
                'rh.venueId AS venueId',
                's.starRatingId AS categoryId',
                's.starRatingDesc AS categoryName',
                'sr.starRatingScore AS score'
            ])
            .where("rh.reportMonth = :month", { month })
            .andWhere("rh.reportYear = :year", { year })
            .andWhere("rh.venueId IN (:...venueId)", { venueId });

        rawResultsQuery.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const rawResults = await rawResultsQuery.getRawMany();

        const venueNameMap = new Map<number, string>(
            (venues || []).map((v: any) => [v.venueId, v.venueName])
        );

        const categoryNameMap = new Map<number, string>();
        rawResults.forEach(row => {
            categoryNameMap.set(parseInt(row.categoryId), row.categoryName);
        });

        const groupedByVenue = rawResults.reduce((acc: any[], curr) => {
            let venueGroup = acc.find(v => v.venueId === curr.venueId);
            if (!venueGroup) {
                venueGroup = {
                    venueId: curr.venueId,
                    venueName: venueNameMap.get(curr.venueId) || "",
                    categories: [],
                    averageScore: 0,
                    _scoreSum: 0,
                    _scoreCount: 0,
                };
                acc.push(venueGroup);
            }

            const score = parseFloat(curr.score);
            const categoryId = parseInt(curr.categoryId);
            venueGroup.categories.push({
                categoryId,
                categoryName: curr.categoryName,
                categoryScore: score,
            });

            venueGroup._scoreSum += score;
            venueGroup._scoreCount += 1;

            return acc;
        }, []);

        groupedByVenue.forEach(venue => {
            venue.averageScore = venue._scoreCount > 0
                ? parseFloat((venue._scoreSum / venue._scoreCount).toFixed(1))
                : 0;
            delete venue._scoreSum;
            delete venue._scoreCount;
        });
        groupedByVenue.sort((a, b) => b.averageScore - a.averageScore);

        const overallScore = groupedByVenue.length > 0
            ? parseFloat((groupedByVenue.reduce((sum, venue) => sum + venue.averageScore, 0) / groupedByVenue.length).toFixed(1))
            : 0;

        const groupedByCategory: any[] = [];

        groupedByVenue.forEach(venue => {
            venue.categories.forEach(category => {
                let catGroup = groupedByCategory.find(c => c.categoryId === category.categoryId);

                const venueEntry = {
                    venueId: venue.venueId,
                    venueName: venue.venueName,
                    score: category.categoryScore
                };

                if (catGroup) {
                    catGroup.venues.push(venueEntry);
                } else {
                    groupedByCategory.push({
                        categoryId: category.categoryId,
                        categoryName: category.categoryName,
                        venues: [venueEntry]
                    });
                }
            });
        });

        // 🔽 Sort each category's venues by score in descending order
        groupedByCategory.forEach(category => {
            category.venues.sort((a, b) => b.score - a.score);
        });

        return res.status(200).json({
            status: true,
            message: "Fetched star rating performance report successfully",
            data: {
                overallScore,
                starRatingPerformanceReport: groupedByVenue,
                categoryReport: groupedByCategory
            }
        });

    } catch (error) {
        console.error("Error in star-rating-performance-report:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

// Fetch start-rating-group-comparision-by-month-range Data
export const getStartRatingGroupComparisionByMonthRangeData = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_year, s_month, e_year, e_month } = req.query;
        const { venueId, venues, clientEntityId, userRole, canAreaManagerSeeApproveReport } = req;
        const token = req.headers.authorization?.split(" ")[1];
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!s_year || !s_month || !e_year || !e_month) {
            return res.status(400).json({ status: false, message: "Start year/month and end year/month are required" });
        }

        if (!venueId || (Array.isArray(venueId) && venueId.length === 0)) {
            return res.status(200).json({ status: true, message: "Fetched star rating comparison successfully", data: null });
        }

        const startDate = dayjs(`${s_year}-${s_month}-01`).startOf("month");
        const endDate = dayjs(`${e_year}-${e_month}-01`).endOf("month");
        const startNumeric = startDate.year() * 100 + (startDate.month() + 1);
        const endNumeric = endDate.year() * 100 + (endDate.month() + 1);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        const ReportHdr = await getEntity(domain, "report-hdr");

        const qb1 = dbConnection.getRepository(ReportHdr)
            .createQueryBuilder("r")
            .select([
                "r.venueId AS venueId",
                "AVG(r.averageRatingScore) AS avgStarRating",
                "COUNT(r.reportHeaderId) AS reportCount"
            ])
            .where("r.venueId IN (:...venueId)", { venueId })
            .andWhere("(r.reportYear * 100 + r.reportMonth) BETWEEN :startNumeric AND :endNumeric", { startNumeric, endNumeric });

        qb1.andWhere("r.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });


        // ✅ Optional ordering
        qb1.groupBy("r.venueId")
            .orderBy("avgStarRating", "DESC");

        const rawReportData = await qb1.getRawMany();

        if (!rawReportData.length) return res.status(200).json({ status: true, message: "Fetched star rating comparison successfully", data: null });

        const venueNameMap = new Map<number, string>((venues || []).map((v: any) => [v.venueId, v.venueName]));

        let totalRatings = 0, totalReports = 0;
        const processedData = rawReportData.map(({ venueId, avgStarRating, reportCount }) => {
            const vId = Number(venueId);
            const avg = parseFloat(avgStarRating);
            const count = parseInt(reportCount, 10);
            totalRatings += avg;
            totalReports += count;
            return { venueId: vId, venueName: venueNameMap.get(vId) || "", avgStarRating: avg, reportCount: count };
        });

        const businessAverage = processedData.length ? parseFloat((totalRatings / processedData.length).toFixed(2)) : 0;
        const primaryVenueId = Array.isArray(venueId) ? Number(venueId[0]) : Number(venueId);
        const businessRow = processedData.find(v => v.venueId === primaryVenueId);
        const yourBusinessAverage = businessRow ? parseFloat(businessRow.avgStarRating.toFixed(2)) : 0;

        const [clientEntityInfo] = await Promise.all([getEntityType(clientEntityId, token)]);
        const entityTypeId = clientEntityInfo?.data?.[0]?.entityTypeId?.entityTypeId;
        const industryAverage = entityTypeId ? await getIndustryAverage(entityTypeId, startDate, endDate, "",null, token, dbConnection, userRole) : { clientEntityAverages: [], allVenueAverages: [], allCategoryAverage: [] };

        const clientAverages = [
            ...industryAverage.clientEntityAverages,
            { clientEntityId, entityName: "Your Business", average: yourBusinessAverage.toFixed(6) },
        ].sort((a, b) => parseFloat(b.average) - parseFloat(a.average));

        const yourBusinessRank = clientAverages.findIndex(e => e.clientEntityId === clientEntityId) + 1;

        const allVenueAverages = industryAverage.allVenueAverages || [];
        const sortedVenueRanks = allVenueAverages.map(v => ({ venueId: v.venueId, industryAvg: parseFloat(v.avgStarRating) })).sort((a, b) => b.industryAvg - a.industryAvg);

        const venueRanks = new Map<number, number>();
        let currentRank = 1;
        sortedVenueRanks.forEach((v, i) => {
            if (i > 0 && v.industryAvg === sortedVenueRanks[i - 1].industryAvg) {
                venueRanks.set(v.venueId, venueRanks.get(sortedVenueRanks[i - 1].venueId)!);
            } else {
                venueRanks.set(v.venueId, currentRank);
            }
            currentRank++;
        });

        const totalVenues = sortedVenueRanks.length;

        const reportStarRatingRepo = await getEntity(domain, 'report-star-rating');
        const qb = dbConnection.getRepository(reportStarRatingRepo)
            .createQueryBuilder('rs')
            .innerJoin('rs.reportHeaderId', 'rh')
            .innerJoin('rs.starRatingId', 'starRating')
            .select([
                'rs.starRatingId AS starRatingId',
                'starRating.starRatingDesc AS categoryName',
                'AVG(rs.starRatingScore) AS averageScore'
            ])
            .where("rh.venueId IN (:...venueId)", { venueId })
            .andWhere("(rh.reportYear * 100 + rh.reportMonth) BETWEEN :startNumeric AND :endNumeric", {
                startNumeric,
                endNumeric
            });

        qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds
        });


        qb.groupBy("rs.starRatingId, starRating.starRatingDesc");

        const starRatingData = await qb.getRawMany();


        const sortedCategoryScores = [...starRatingData]
            .map(c => ({
                starRatingId: Number(c.starRatingId),
                categoryName: c.categoryName,
                averageScore: parseFloat(c.averageScore),
            }))
            .sort((a, b) => b.averageScore - a.averageScore);

        const categoryRanks = new Map<number, number>();
        currentRank = 1;
        sortedCategoryScores.forEach((cat, i) => {
            if (i > 0 && cat.averageScore === sortedCategoryScores[i - 1].averageScore) {
                categoryRanks.set(cat.starRatingId, categoryRanks.get(sortedCategoryScores[i - 1].starRatingId)!);
            } else {
                categoryRanks.set(cat.starRatingId, currentRank);
            }
            currentRank++;
        });

        const totalCategories = sortedCategoryScores.length;

        // 🆕 Industry rank logic
        const sortedIndustryCategories = (industryAverage.allCategoryAverage || [])
            .map(c => ({
                starRatingId: Number(c.starRatingId),
                averageScore: parseFloat(c.averageScore)
            }))
            .sort((a, b) => b.averageScore - a.averageScore);

        const industryCategoryRanks = new Map<number, number>();
        currentRank = 1;
        sortedIndustryCategories.forEach((cat, i) => {
            if (i > 0 && cat.averageScore === sortedIndustryCategories[i - 1].averageScore) {
                industryCategoryRanks.set(cat.starRatingId, industryCategoryRanks.get(sortedIndustryCategories[i - 1].starRatingId)!);
            } else {
                industryCategoryRanks.set(cat.starRatingId, currentRank);
            }
            currentRank++;
        });

        const totalIndustryCategories = sortedIndustryCategories.length;

        const categoryReportWithRank = sortedCategoryScores.map(c => {
            const industryEntry = (industryAverage.allCategoryAverage || []).find(i => Number(i.starRatingId) === c.starRatingId);
            return {
                starRatingId: c.starRatingId,
                categoryName: c.categoryName,
                averageScore: c.averageScore.toFixed(2),
                industryAvg: industryEntry ? parseFloat(industryEntry.averageScore).toFixed(2) : null,

                rank: industryCategoryRanks.get(c.starRatingId),
                rankOutOf: totalIndustryCategories
            };
        });

        const venueComparisonReport = processedData.map(v => {
            const industryEntry = allVenueAverages.find(av => av.venueId === v.venueId);
            const industryAvg = industryEntry ? parseFloat(industryEntry.avgStarRating) : null;
            return {
                venueId: v.venueId,
                venueName: v.venueName,
                avgStarRating: v.avgStarRating.toFixed(2),
                reportCount: v.reportCount,
                industryAvg: industryAvg?.toFixed(2) || null,
                rank: industryAvg ? venueRanks.get(v.venueId) : null,
                rankOutOf: totalVenues,
            };
        });

        const groupComparisonReport = {
            rank: yourBusinessRank,
            reportCount: totalReports,
            rating: businessAverage.toFixed(2),
        };

        return res.status(200).json({
            status: true,
            message: "Fetched star rating comparison successfully",
            data: {
                groupComparisonReport,
                venueComparisonReport,
                categoryReport: categoryReportWithRank
            },
        });
    } catch (error) {
        console.error("Error in star rating group comparison:", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

// Fetch category-comparision-by-year Data
export const getCategoryComparisionByYearData = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_year, s_month, e_year, e_month } = req.query;
        const { venueId, venues, userRole, canAreaManagerSeeApproveReport } = req;
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!s_year || !s_month || !e_year || !e_month) {
            return res.status(400).json({
                status: false,
                message: "Start year/month and end year/month are required",
            });
        }

        const startDate = dayjs(`${s_year}-${s_month}-01`).startOf("month");
        const endDate = dayjs(`${e_year}-${e_month}-01`).endOf("month");
        const startNumeric = startDate.year() * 100 + (startDate.month() + 1);
        const endNumeric = endDate.year() * 100 + (endDate.month() + 1);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        const ReportHdr = await getEntity(domain, "report-hdr");
        const venueNameMap = new Map<number, string>((venues || []).map((v: any) => [v.venueId, v.venueName]));

        const rawDataQuery = await dbConnection.getRepository(ReportHdr)
            .createQueryBuilder("r")
            .innerJoin("r.reportStarRatings", "rs")
            .select([
                "r.venueId AS venueId",
                "r.reportMonth AS reportMonth",
                "r.reportYear AS reportYear",
                "AVG(r.averageRatingScore) AS avgStarRating"
            ])
            .where("r.venueId IN (:...venueId)", { venueId })
            .andWhere("(r.reportYear * 100 + r.reportMonth) BETWEEN :startNumeric AND :endNumeric", { startNumeric, endNumeric });

        rawDataQuery.andWhere("r.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds });

        rawDataQuery.groupBy("r.venueId, r.reportMonth, r.reportYear")
            .orderBy("r.venueId, r.reportYear, r.reportMonth");
        const rawData = await rawDataQuery.getRawMany();

        const venueMap = new Map<number, { scores: any[]; sum: number; count: number }>();

        rawData.forEach(({ venueId, reportMonth, reportYear, avgStarRating }) => {
            const vId = Number(venueId);
            const avg = parseFloat(avgStarRating);
            if (!venueMap.has(vId)) venueMap.set(vId, { scores: [], sum: 0, count: 0 });
            const venue = venueMap.get(vId)!;
            venue.scores.push({
                reportMonth: Number(reportMonth),
                reportYear: Number(reportYear),
                avgStarRating: parseFloat(avg.toFixed(2))
            });
            venue.sum += avg;
            venue.count++;
        });

        const finalRows = Array.from(venueMap.entries()).map(([venueId, data]) => ({
            venueId,
            venueName: venueNameMap.get(venueId) || "",
            score: data.scores,
            average: parseFloat((data.sum / data.count).toFixed(2))
        }));

        finalRows.sort((a, b) => b.average - a.average);
        const overallScore = finalRows.length
            ? parseFloat((finalRows.reduce((sum, { average }) => sum + (average || 0), 0) / finalRows.length).toFixed(2))
            : null;

        const reportStarRatingRepo = await getEntity(domain, 'report-star-rating');
        const qb = dbConnection.getRepository(reportStarRatingRepo)
            .createQueryBuilder('rs')
            .innerJoin('rs.reportHeaderId', 'rh')
            .innerJoin('rs.starRatingId', 'starRating')
            .select([
                'rh.venueId AS venueId',
                'rs.starRatingId AS starRatingId',
                'starRating.starRatingDesc AS categoryName',
                'rh.reportYear AS reportYear',
                'rh.reportMonth AS reportMonth',
                'rs.starRatingScore AS score'
            ])
            .where("rh.venueId IN (:...venueId)", { venueId })
            .andWhere("(rh.reportYear * 100 + rh.reportMonth) BETWEEN :startNumeric AND :endNumeric", {
                startNumeric,
                endNumeric,
            });

        qb.andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
            reportStatusIds: statusIds,
        });

        const starRatingData = await qb.getRawMany();


        const categoryMap = new Map<number, { categoryName: string, venueMap: Map<number, { venueName: string, reportData: any[] }> }>();

        starRatingData.forEach(({ starRatingId, categoryName, venueId, reportMonth, reportYear, score }) => {
            const srId = Number(starRatingId);
            const vId = Number(venueId);
            if (!categoryMap.has(srId)) categoryMap.set(srId, { categoryName, venueMap: new Map() });
            const category = categoryMap.get(srId)!;
            if (!category.venueMap.has(vId)) category.venueMap.set(vId, { venueName: venueNameMap.get(vId) || `Venue ${vId}`, reportData: [] });
            category.venueMap.get(vId)!.reportData.push({
                reportMonth: Number(reportMonth),
                reportYear: Number(reportYear),
                score: Number(score)
            });
        });

        const formattedCategoryReport = Array.from(categoryMap.entries()).map(([starRatingId, category]) => ({
            starRatingId,
            categoryName: category.categoryName,
            data: Array.from(category.venueMap.entries()).map(([venueId, venue]) => ({
                venueId,
                venueName: venue.venueName,
                reportData: venue.reportData.sort((a, b) =>
                    a.reportYear !== b.reportYear ? a.reportYear - b.reportYear : a.reportMonth - b.reportMonth
                ),
                avgScore: venue.reportData.reduce((sum, r) => sum + r.score, 0) / venue.reportData.length || 0
            }))
        }));

        formattedCategoryReport.forEach(cat => {
            cat.data.sort((a, b) => b.avgScore - a.avgScore);
        })

        return res.status(200).json({
            status: true,
            message: "Fetched category comparison by year successfully",
            data: {
                overallScore,
                starRatingPerformanceReport: finalRows,
                categoryComparisionReport: formattedCategoryReport
            }
        });
    } catch (error) {
        console.error("Error in category-comparision-by-year Data:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

export const topBottomstores = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { reportMonth, reportYear, reportType } = req.query;
        const { clientEntityId, venues, userRole } = req;
        const user = req.tokenData as UserDetails;
        const role = user.role;

        if (!venues || venues.length === 0) {
            return res.status(200).json({
                status: true,
                message: "No venues available for your role/clientEntity.",
                data: { top: [], bottom: [] }
            });
        }

        const venueIdList = venues.map(v => v.venueId);

        const venueNameMap = new Map<number, string>();
        venues.forEach((v: any) => {
            venueNameMap.set(v.venueId, v.venueName || "Unknown");
        });

        const dbConnection = res.locals.dbConnection;
        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        if (!reportType) {
            return sendErrorResponse(res, CustomError.badRequestError("Please provide reportType."));
        }

        const domain = dbConnection.options.domain;
        const ReportHdr = await getEntity(domain, "report-hdr");
        const reportRepo = dbConnection.getRepository(ReportHdr);

        let reports: any[] = [];

        if (reportType === "MTD") {
            if (!reportMonth || !reportYear) {
                return sendErrorResponse(res, CustomError.badRequestError("Please provide reportMonth and reportYear for MTD."));
            }

            const month = parseInt(reportMonth as string);
            const year = parseInt(reportYear as string);

            reports = await reportRepo.find({
                where: {
                    reportMonth: month,
                    reportYear: year,
                    venueId: In(venueIdList)
                },
                select: ["venueId", "finalScore"]
            });

        } else if (reportType === "YTD") {
            const today = new Date();
            const currentMonth = today.getMonth() + 1;
            const currentYear = today.getFullYear();

            reports = await reportRepo.find({
                where: {
                    reportMonth: Between(1, currentMonth),
                    reportYear: currentYear,
                    venueId: In(venueIdList)
                },
                select: ["venueId", "finalScore"]
            });

        } else {
            return sendErrorResponse(res, CustomError.badRequestError("Invalid reportType."));
        }

        if (!reports.length) {
            return res.status(200).json({
                status: true,
                message: "Fetched TopBottom Data Successfully.",
                data: {
                    top: [],
                    bottom: []
                },
            });
        }

        const venueScores: Record<number, number[]> = {};
        for (const report of reports) {
            const venueId = report.venueId;
            if (!venueScores[venueId]) {
                venueScores[venueId] = [];
            }
            venueScores[venueId].push(report.finalScore);
        }

        const isYTD = reportType === "YTD";

        const scores = Object.entries(venueScores)
            .map(([venueId, rawScores]) => {
                const validScores = rawScores
                    .filter(s => !isNaN(s));

                if (!validScores.length) return null;

                const score = isYTD
                    ? validScores.reduce((a, b) => a + b, 0) / validScores.length
                    : validScores[validScores.length - 1];

                return {
                    venueId: parseInt(venueId),
                    score: parseFloat(score.toFixed(2))
                };
            })
            .filter(item => item !== null);


        const sortedScores = scores
            .filter(s => s.score !== null)
            .sort((a, b) => b.score - a.score);

        const top = sortedScores.slice(0, 5);
        const bottom = sortedScores.slice(-5).reverse();

        const topWithNames = top.map((item, idx) => ({
            venueId: item.venueId,
            venueName:
                role === 'areaManager' || role === 'venueadmin'
                    ? `SITE ${idx + 1} ${venueNameMap.get(item.venueId)}`
                    : venueNameMap.get(item.venueId),
            score: item.score
        }));

        const bottomWithNames = bottom.map((item, idx) => ({
            venueId: item.venueId,
            venueName:
                role === 'areaManager' || role === 'venueadmin'
                    ? `SITE ${top.length + idx + 1} ${venueNameMap.get(item.venueId)}`
                    : venueNameMap.get(item.venueId),
            score: item.score
        }));

        return res.status(200).json({
            status: true,
            message: "Fetched TopBottom Data Successfully.",
            data: {
                top: topWithNames,
                bottom: bottomWithNames
            },
        });

    } catch (error) {
        console.error("Error Getting Top-Bottom Stores Report.", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

export const categorywiseReport = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { venueId, startMonth, startYear, endMonth, endYear } = req.query;
        const token = req.headers.authorization?.split(" ")[1];
        const { clientEntityId } = req;
        const user = req.tokenData as UserDetails;
        const role = user.role;
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        const startDate = dayjs(`${startYear}-${startMonth}-01`).startOf("month");
        const endDate = dayjs(`${endYear}-${endMonth}-01`).endOf("month");

        const startNumeric = startDate.year() * 100 + (startDate.month() + 1);
        const endNumeric = endDate.year() * 100 + (endDate.month() + 1);

        const VenueCategoryScore = await getEntity(domain, 'venue-category-score');
        const VenueCategoryScoreRepo = dbConnection.getRepository(VenueCategoryScore);

        const query = await VenueCategoryScoreRepo
            .createQueryBuilder('vcs')
            .leftJoin('vcs.reportHeaderId', 'reportHdr')
            .select('vcs.categoryId', 'categoryId')
            .addSelect('ROUND(AVG(vcs.score), 2)', 'score')
            .where('(reportHdr.reportYear * 100 + reportHdr.reportMonth) BETWEEN :startNumeric AND :endNumeric', {
                startNumeric,
                endNumeric
            });

        if (venueId) {
            query.andWhere('reportHdr.venueId = :venueId', { venueId });
            query.andWhere("vcs.isNonScoring = 0");
        }

        const result = await query
            .groupBy('vcs.categoryId')
            .getRawMany();

        const finalResult = await Promise.all(result.map(async (item) => {
            const categoryDetails = await getCategoryById(item.categoryId, token);

            return {
                categoryId: item.categoryId,
                categoryName: categoryDetails?.data?.[0]?.categoryName || 'Unknown',
                score: item.score
            };
        }));
        return res.status(200).json({ success: true, data: finalResult });
    } catch (error) {
        console.error("Error Generating Categorywise Report.", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};




// Fetch combinedMonthly PDF Data
export const getCombineMonthlyPDFData = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { clientEntityId, venueId, venues, canAreaManagerSeeApproveReport, userRole } = req;
        const { month, year } = req.query;
        const clientEntityIds = clientEntityId ? clientEntityId.toString().split(",") : [];

        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const token = req.headers.authorization?.split(" ")[1];
        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        //Fetch clientEntity Details
        const clientEntityRes = await getEntityDetails(clientEntityIds, token);
        const clientEntityDetails = clientEntityRes.data || [];

        const reportLogo = clientEntityDetails[0].reportLogo;
        const reportCoverImage = clientEntityDetails[0].reportCoverImage;
        const reportHeaderImage = clientEntityDetails[0].reportHeaderImage;

        // Fetch All Category Details
        const { data: categoryDetails } = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.forEach((cat: any) => categoryMap.set(cat.categoryId, cat.categoryName));


        // Get Previous N Month and Year
        const previousThreeMonths = getPreviousNMonths(Number(month) + 1, Number(year), 3);
        const prvMonths = previousThreeMonths.map(m => m.month);
        const prvYears = previousThreeMonths.map(m => m.year);

        const previousFourMonths = getPreviousNMonths(Number(month) + 1, Number(year), 4);

        const previousTwoMonths = getPreviousNMonths(Number(month), Number(year), 2);

        // get Previous Month And Year
        const { prevMonth, prevYear } = getPreviousMonthAndYear(Number(month), Number(year));


        const ReportHeader = await getEntity(domain, "report-hdr");
        const venueCategoryScore = await getEntity(domain, "venue-category-score");

        const reportHeaderRepository = dbConnection.getRepository(ReportHeader);
        const venueCategoryScoreRepo = dbConnection.getRepository(venueCategoryScore);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );

        let monthlyEntityWiseData: any = [];
        let monthlyEntityWiseCategoryData: any = [];
        let monthlySiteRankings: any = [];
        const groupedByCategory = {};

        // Fetch Monthly Entity Wise Data
        for (const clientEntityId of clientEntityIds) {
            const clientEntityName = clientEntityDetails.find((ce: any) => ce.clientEntityId.toString() === clientEntityId)?.entityName || "Unknown";

            const monthlyData = await reportHeaderRepository
                .createQueryBuilder("rh")
                .select("rh.reportMonth", "reportMonth")
                .addSelect("rh.reportYear", "reportYear")
                .addSelect("ROUND(AVG(rh.finalScore), 2)", "averageFinalScore")
                .where("rh.clientEntityId = :clientEntityId", { clientEntityId })
                .andWhere("rh.reportStatusId IN (:...reportStatusId)", { reportStatusId: statusIds })
                .andWhere("rh.reportMonth In (:...reportMonth)", { reportMonth: prvMonths })
                .andWhere("rh.reportYear In (:...reportYear)", { reportYear: prvYears })
                .groupBy("rh.reportYear, rh.reportMonth")
                .addGroupBy("rh.clientEntityId")
                .getRawMany();

            monthlyEntityWiseData.push({
                clientEntityId,
                clientEntityName,
                monthlyData
            });

        }

        // Fetch Monthly Category Score
        const MonthlyCategoryScore = await venueCategoryScoreRepo
            .createQueryBuilder("vc")
            .innerJoin("vc.reportHeaderId", "rh")
            .select("vc.categoryId", "categoryId")
            .addSelect("ROUND(AVG(vc.score), 2)", "averageCategoryScore")
            .where("rh.clientEntityId IN (:...clientEntityIds)", { clientEntityIds })
            .andWhere("rh.reportStatusId IN (:...reportStatusId)", { reportStatusId: statusIds })
            .andWhere("rh.reportMonth = :reportMonth", { reportMonth: month })
            .andWhere("rh.reportYear = :reportYear", { reportYear: year })
            .andWhere("vc.isNonScoring = 0")
            .groupBy("rh.reportYear, rh.reportMonth, vc.categoryId")
            .orderBy("averageCategoryScore", "DESC")
            .getRawMany();

        MonthlyCategoryScore.forEach((item: any) => {
            item.categoryName = categoryMap.get(Number(item.categoryId)) || "Unknown";
        });

        // Fetch last 3 Months Category Scores
        const last3MonthsCategoryScores = await venueCategoryScoreRepo
            .createQueryBuilder("vc")
            .innerJoin("vc.reportHeaderId", "rh")
            .select("vc.categoryId", "categoryId")
            .addSelect("ROUND(AVG(vc.score), 2)", "averageCategoryScore")
            .where("rh.clientEntityId IN (:...clientEntityIds)", { clientEntityIds })
            .andWhere("rh.reportStatusId IN (:...reportStatusId)", { reportStatusId: statusIds })
            .andWhere("rh.reportMonth IN (:...reportMonth)", { reportMonth: prvMonths })
            .andWhere("rh.reportYear IN (:...reportYear)", { reportYear: prvYears })
            .andWhere("vc.isNonScoring = 0")
            .groupBy("vc.categoryId")
            .orderBy("averageCategoryScore", "DESC")
            .getRawMany();

        last3MonthsCategoryScores.forEach((item: any) => {
            item.categoryName = categoryMap.get(Number(item.categoryId)) || "Unknown";
        });

        // Entity Wise Monthly Category Data
        for (const clientEntityId of clientEntityIds) {
            const clientEntityName = clientEntityDetails.find((ce: any) => ce.clientEntityId.toString() === clientEntityId)?.entityName || "Unknown";

            const MonthlyCategoryScore = await venueCategoryScoreRepo
                .createQueryBuilder("vc")
                .innerJoin("vc.reportHeaderId", "rh")
                .select("vc.categoryId", "categoryId")
                .addSelect("ROUND(AVG(vc.score), 2)", "averageCategoryScore")
                .where("rh.clientEntityId = :clientEntityId", { clientEntityId })
                .andWhere("rh.reportStatusId IN (:...reportStatusId)", { reportStatusId: statusIds })
                .andWhere("rh.reportMonth = :reportMonth", { reportMonth: month })
                .andWhere("rh.reportYear = :reportYear", { reportYear: year })
                .andWhere("vc.isNonScoring = 0")
                .groupBy("rh.reportYear, rh.reportMonth, vc.categoryId")
                .orderBy("averageCategoryScore", "DESC")
                .getRawMany();

            MonthlyCategoryScore.forEach((item: any) => {
                item.categoryName = categoryMap.get(Number(item.categoryId)) || "Unknown";
            });

            monthlyEntityWiseCategoryData.push({
                clientEntityId,
                clientEntityName,
                topCategories: MonthlyCategoryScore.slice(0, 5),
                bottomCategories: MonthlyCategoryScore.slice(-5).reverse()
            });

        }

        const getAvgScore = (month: number, year: number) => {

            const overallScores = reportHeaderRepository
                .createQueryBuilder("rh")
                .select("ROUND(AVG(rh.finalScore), 2)", "overallAverageScore")
                .addSelect("rh.reportMonth", "reportMonth")
                .addSelect("rh.reportYear", "reportYear")
                .where("rh.clientEntityId IN (:...clientEntityIds)", { clientEntityIds })
                .andWhere("rh.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds })
                .andWhere("rh.reportMonth = :reportMonth", { reportMonth: month })
                .andWhere("rh.reportYear = :reportYear", { reportYear: year })
                .groupBy("rh.reportYear, rh.reportMonth")
                .getRawOne();
            return overallScores;

        }

        const [
            currentAvg,
            lastMonthAvg,
        ] = await Promise.all([
            getAvgScore(Number(month), Number(year)),
            getAvgScore(Number(prevMonth), Number(prevYear))
        ]);

        // Calculate Change
        let change: number | null = null;
        if (currentAvg !== null && lastMonthAvg !== null) {
            change = Number((currentAvg.overallAverageScore - lastMonthAvg.overallAverageScore).toFixed(2));
        }



        // All Category Scores
        const allCategoryDetails = async (month: number, year: number) => {
            const allCategoryScore = await venueCategoryScoreRepo
                .createQueryBuilder("vc")
                .innerJoin("vc.reportHeaderId", "rh")
                .select("vc.categoryId", "categoryId")
                .addSelect("ROUND(AVG(vc.score), 2)", "averageCategoryScore")
                .where("rh.clientEntityId IN (:...clientEntityIds)", { clientEntityIds })
                .andWhere("rh.reportStatusId IN (:...reportStatusId)", { reportStatusId: statusIds })
                .andWhere("rh.reportMonth = :reportMonth", { reportMonth: month })
                .andWhere("rh.reportYear = :reportYear", { reportYear: year })
                .groupBy("rh.reportYear, rh.reportMonth, vc.categoryId")
                .orderBy("averageCategoryScore", "DESC")
                .getRawMany();

            const withCategoryNames = allCategoryScore.map((item: any) => ({
                categoryId: Number(item.categoryId),
                categoryName: categoryMap.get(Number(item.categoryId)) || "Unknown",
                month,
                year,
                averageCategoryScore: Number(item.averageCategoryScore)
            }));
            return withCategoryNames;
        }

        const [
            allCategoryScoreThisMonth,
            allCategoryScoreLast2Months,
        ] = await Promise.all([
            allCategoryDetails(Number(month), Number(year)),
            Promise.all(previousTwoMonths.map(({ month: m, year: y }) => allCategoryDetails(m, y)))
        ]);

        const categoryComparitionData = getCategoryWiseAvgWithChange(allCategoryScoreThisMonth, allCategoryScoreLast2Months);

        const siteScore = async (month: number, year: number) => {
            // Fetch Monthly Site Rankings
            const MonthlySiteRankings = await reportHeaderRepository
                .createQueryBuilder("rh")
                .select("rh.venueId", "venueId")
                .addSelect("rh.reportMonth", "reportMonth")
                .addSelect("rh.reportYear", "reportYear")
                .addSelect("ROUND(AVG(rh.finalScore), 2)", "averageFinalScore")
                .where("rh.venueId IN (:...venueIds)", { venueIds: venueId })
                .andWhere("rh.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds })
                .andWhere("rh.reportMonth = :reportMonth", { reportMonth: month })
                .andWhere("rh.reportYear = :reportYear", { reportYear: year })
                .groupBy("rh.reportYear, rh.reportMonth, rh.venueId")
                .orderBy("averageFinalScore", "DESC")
                .getRawMany();

            MonthlySiteRankings.forEach((item: any) => {
                item.venueName = venues.find((v: any) => v.venueId === item.venueId)?.venueName || "Unknown";
            });
            return MonthlySiteRankings;
        }

        const [
            siteScoreThisMonth,
            siteScoreLastMonth
        ] = await Promise.all([
            siteScore(Number(month), Number(year)),
            Promise.all(previousFourMonths.map(({ month: m, year: y }) => siteScore(m, y))),
        ]);

        const comparitionSiteScore = transformVenueAverages(siteScoreLastMonth);

        // Fetch last 3 Months Site Rankings
        const last3MonthsSiteRankings = await reportHeaderRepository
            .createQueryBuilder("rh")
            .select("rh.venueId", "venueId")
            .addSelect("ROUND(AVG(rh.finalScore), 2)", "averageFinalScore")
            .where("rh.venueId IN (:...venueIds)", { venueIds: venueId })
            .andWhere("rh.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds })
            .andWhere("rh.reportMonth IN (:...reportMonths)", { reportMonths: prvMonths })
            .andWhere("rh.reportYear IN (:...reportYears)", { reportYears: prvYears })
            .groupBy("rh.reportYear, rh.reportMonth, rh.venueId")
            .orderBy("averageFinalScore", "DESC")
            .getRawMany();

        last3MonthsSiteRankings.forEach((item: any) => {
            item.venueName = venues.find((v: any) => v.venueId === item.venueId)?.venueName || "Unknown";
        });

        // Entity Wise Monthly Site Rankings
        for (const clientEntityId of clientEntityIds) {
            const clientEntityName = clientEntityDetails.find((ce: any) => ce.clientEntityId.toString() === clientEntityId)?.entityName || "Unknown";

            const MonthlySiteRankings = await reportHeaderRepository
                .createQueryBuilder("rh")
                .select("rh.venueId", "venueId")
                .addSelect("ROUND(AVG(rh.finalScore), 2)", "averageFinalScore")
                .where("rh.clientEntityId = :clientEntityId", { clientEntityId })
                .andWhere("rh.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds })
                .andWhere("rh.reportMonth IN (:...reportMonths)", { reportMonths: prvMonths })
                .andWhere("rh.reportYear IN (:...reportYears)", { reportYears: prvYears })
                .groupBy("rh.reportYear, rh.reportMonth, rh.venueId")
                .orderBy("averageFinalScore", "DESC")
                .getRawMany();

            MonthlySiteRankings.forEach((item: any) => {
                item.venueName = venues.find((v: any) => v.venueId === item.venueId)?.venueName || "Unknown";
            });
            monthlySiteRankings.push({
                clientEntityId,
                clientEntityName,
                topSites: MonthlySiteRankings.slice(0, 5),
                bottomSites: MonthlySiteRankings.slice(-5).reverse()
            });

        }


        const chartData = (month: number, year: number) => {
            const query = reportHeaderRepository
                .createQueryBuilder("reportHdr")
                .where("reportHdr.venueId IN (:...venueId)", { venueId })
                .andWhere("reportHdr.reportYear = :year", { year })
                .andWhere("reportHdr.reportMonth = :month", { month })
                .andWhere("reportHdr.reportStatusId IN (:...reportStatusIds)", { reportStatusIds: statusIds })
                .select("reportHdr.reportMonth", "reportMonth")
                .addSelect("ROUND(AVG(reportHdr.finalScore), 2)", "avgScore")
                .groupBy("reportHdr.reportMonth")
                .orderBy("reportHdr.reportMonth", "ASC");
            return query.getRawMany();
        };

        const fourMonthsChartData = await Promise.all(
            previousFourMonths.map(({ month: m, year: y }) =>
                chartData(m, y).then(results => ({
                    month: m,
                    year: y,
                    data: results[0]?.avgScore || null
                }))
            )
        );

        // get site wise category score
        const siteWiseCategoryScore = await venueCategoryScoreRepo
            .createQueryBuilder('vc')
            .innerJoin('vc.reportHeaderId', 'rh')
            .select('rh.venueId', 'venueId')
            .addSelect('vc.categoryId', 'categoryId')
            .addSelect('ROUND(AVG(vc.score), 2)', 'averageCategoryScore')
            // .where('rh.venueId IN (:...venueIds)', { venueIds: venueId })
            .where('rh.clientEntityId IN (:...clientEntityIds)', { clientEntityIds })
            .andWhere('rh.reportStatusId IN (:...reportStatusIds)', { reportStatusIds: statusIds })
            .andWhere('rh.reportMonth = :reportMonth', { reportMonth: month })
            .andWhere('rh.reportYear = :reportYear', { reportYear: year })
            .andWhere('vc.isNonScoring = 0')
            .groupBy('vc.categoryId, rh.venueId, rh.reportMonth, rh.reportYear')
            .getRawMany();

        const monthlySiteCategoryData = siteWiseCategoryScore.map((item: any) => ({
            categoryId: item.categoryId,
            categoryName: categoryMap.get(Number(item.categoryId)) || "Unknown",
            averageCategoryScore: item.averageCategoryScore,
            venueId: item.venueId,
            venueName: venues.find((v: any) => v.venueId === item.venueId)?.venueName || "Unknown",
            monthlyCategoryScore: allCategoryScoreThisMonth.find((cat: any) => Number(cat.categoryId) === Number(item.categoryId))?.averageCategoryScore ?? null
        }));

        // Group by categoryId

        monthlySiteCategoryData.forEach((item: any) => {
            if (!groupedByCategory[item.categoryId]) {
                groupedByCategory[item.categoryId] = {
                    categoryId: item.categoryId,
                    categoryName: item.categoryName,
                    venueData: [],
                    monthlyCategoryScore: item.monthlyCategoryScore
                };
            }

            groupedByCategory[item.categoryId].venueData.push({
                venueId: item.venueId,
                venueName: item.venueName,
                averageCategoryScore: Number(item.averageCategoryScore)
            });
        });

        let monthlySiteCategoryFinalResponse = Object.values(groupedByCategory);
        monthlySiteCategoryFinalResponse.forEach((category: any) => {
            category.venueData.sort((a: any, b: any) => b.averageCategoryScore - a.averageCategoryScore);
        });

        monthlySiteCategoryFinalResponse = monthlySiteCategoryFinalResponse.sort(
            (a: any, b: any) => a.monthlyCategoryScore - b.monthlyCategoryScore
        );

        const VenueShoppingReport = {
            reportLogo,
            reportCoverImage,
            reportHeaderImage,
            month: month,
            year: year,
            monthlyEntityWiseData: monthlyEntityWiseData,
            monthlyTopCategorys: MonthlyCategoryScore.slice(0, 5),
            monthlyBottomCategorys: MonthlyCategoryScore.slice(-5).reverse(),
            last3MonthsTopCategoryScores: last3MonthsCategoryScores.slice(0, 5),
            last3MonthsBottomCategoryScores: last3MonthsCategoryScores.slice(-5).reverse(),
            monthlyEntityWiseCategoryData: monthlyEntityWiseCategoryData,
            monthlyTopSiteRankings: siteScoreThisMonth.slice(0, 5),
            monthlyBottomSiteRankings: siteScoreThisMonth.slice(-5).reverse(),
            last3MonthsTopSiteRankings: last3MonthsSiteRankings.slice(0, 5),
            last3MonthsBottomSiteRankings: last3MonthsSiteRankings.slice(-5).reverse(),
            monthlyEntityWiseSiteRankings: monthlySiteRankings,

        }

        const PerformanceThisMonth = {
            overallScoresThisMonth: currentAvg,
            allCategoryScore: allCategoryScoreThisMonth,
        }

        const performanceComparision = {
            overallScoresThisMonth: currentAvg,
            overallScoresLastMonth: lastMonthAvg,
            change: change,
            chartData: fourMonthsChartData,
            categoryComparitionData: categoryComparitionData,
            siteComparitionData: comparitionSiteScore,
            monthlySiteComparitionData: siteScoreThisMonth
        }

        const categoryReport = {
            monthlySiteCategoryData: monthlySiteCategoryFinalResponse
        }

        // return res.status(200).json({
        //     success: true,
        //     message: "Fetched Combined Monthly PDF Data Successfully.",
        //     VenueShoppingReport,
        //     PerformanceThisMonth,
        //     performanceComparision,
        //     categoryReport
        // });

        const html = await renderCombinePDFHTML({
            VenueShoppingReport,
            PerformanceThisMonth,
            performanceComparision,
            categoryReport
        });

        const pdfFileName = `Combined Monthly Report ${month}-${year}.pdf`;
        const pdfPath = await generatePDF(html, pdfFileName);
        res.download(pdfPath, pdfFileName);
        return;


    }
    catch (error) {
        console.error("Error in combinedMonthly PDF Data:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
}

const getCategoryWiseAvgWithChange = (currentMonthData: any[], lastTwoMonthsData: any[][]) => {
    // Flatten last 2 months data
    const flatLast = lastTwoMonthsData.flat();

    const last2Map = new Map<number, any[]>();

    flatLast.forEach(item => {
        if (!last2Map.has(item.categoryId)) {
            last2Map.set(item.categoryId, [item]);
        } else {
            last2Map.get(item.categoryId)!.push(item);
        }
    });

    // Extract the two month objects (to preserve order)
    const [month1, month2] = lastTwoMonthsData;

    return currentMonthData.map(curr => {
        const last1 = month1.find(m => m.categoryId === curr.categoryId);
        const last2 = month2.find(m => m.categoryId === curr.categoryId);

        // Create last2MonthScores array in correct order
        const last2MonthScores = [
            last1
                ? {
                    month: last1.month,
                    year: last1.year,
                    averageCategoryScore: last1.averageCategoryScore,
                }
                : {
                    month: month1[0]?.month,
                    year: month1[0]?.year,
                    averageCategoryScore: null,
                },
            last2
                ? {
                    month: last2.month,
                    year: last2.year,
                    averageCategoryScore: last2.averageCategoryScore,
                }
                : {
                    month: month2[0]?.month,
                    year: month2[0]?.year,
                    averageCategoryScore: null,
                },
        ];

        // Calculate average of valid scores
        const validScores = last2MonthScores
            .map(s => s.averageCategoryScore)
            .filter(v => v !== null);

        const last2MonthsAvg =
            validScores.length > 0
                ? Number(
                    (validScores.reduce((a, b) => a + b, 0) / validScores.length).toFixed(2)
                )
                : null;

        return {
            categoryId: curr.categoryId,
            categoryName: curr.categoryName,

            currentMonthScore: {
                month: curr.month,
                year: curr.year,
                averageCategoryScore: curr.averageCategoryScore,
            },

            last2MonthScores,

            last2MonthsAvg,

            change:
                last2MonthsAvg !== null
                    ? Number((curr.averageCategoryScore - last2MonthsAvg).toFixed(2))
                    : null,
        };
    });
};

function transformVenueAverages(siteScoreLastMonth: any[]) {
    const venueMap = new Map();

    // Find all unique months present in the input
    const monthSet = new Set<number>();
    for (const monthData of siteScoreLastMonth) {
        for (const entry of monthData) {
            monthSet.add(entry.reportMonth);
        }
    }

    // Sort months descending (latest first)
    const allMonths = Array.from(monthSet).sort((a, b) => b - a);

    // Loop through each month group (siteScoreLastMonth)
    for (const monthData of siteScoreLastMonth) {
        for (const entry of monthData) {
            const venueId = entry.venueId;
            const score = parseFloat(entry.averageFinalScore);

            if (!venueMap.has(venueId)) {
                venueMap.set(venueId, {
                    venueId,
                    venueName: entry.venueName,
                    monthlyData: [],
                    scoreMap: {}, // to detect missing months
                    totalScore: 0,
                    count: 0
                });
            }

            const venue = venueMap.get(venueId);

            // Save month in map
            venue.scoreMap[entry.reportMonth] = entry.averageFinalScore;

            // For overall avg
            venue.totalScore += score;
            venue.count += 1;
        }
    }

    // Build final response
    const finalResult = [];

    for (const venue of venueMap.values()) {
        const monthlyDataFinal = [];

        for (const month of allMonths) {
            monthlyDataFinal.push({
                reportMonth: month,
                reportYear: 2025,
                averageFinalScore: venue.scoreMap[month] ?? null
            });
        }

        const overallAvg = venue.totalScore / venue.count;

        finalResult.push({
            venueId: venue.venueId,
            venueName: venue.venueName,
            monthlyData: monthlyDataFinal,
            overallAverage: parseFloat(overallAvg.toFixed(2))
        });
    }

    return finalResult;
}

// Fetch Category Comparison Report
export const getCategoryComparisonReport = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_year, s_month, e_year, e_month } = req.query;
        const token = req.headers.authorization?.split(" ")[1];
        const { venueId, clientEntityId, canAreaManagerSeeApproveReport, userRole } = req;
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!dbConnection) {
            const customError = CustomError.databaseConnectionError();
            return sendErrorResponse(res, customError);
        }

        if (!clientEntityId || !s_month || !s_year || !e_month || !e_year) {
            const customError = CustomError.badRequestError("Missing required parameters.");
            return sendErrorResponse(res, customError);
        }

        // Fetch category details
        const categoryDetails = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.data.forEach((cat: any) =>
            categoryMap.set(cat.categoryId, cat.categoryName)
        );

        // Load entity
        const VenueCategoryScoreEntity = await getEntity(domain, 'venue-category-score');
        const venueCategoryRepo = dbConnection.getRepository(VenueCategoryScoreEntity);

        // Date range
        const startDate = (Number(s_year) * 100) + Number(s_month);
        const endDate = (Number(e_year) * 100) + Number(e_month);

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );


        // Query category scores
        const categoryScores = await venueCategoryRepo
            .createQueryBuilder('vcs')
            .innerJoin('vcs.reportHeaderId', 'rh')
            .select('vcs.categoryId', 'categoryId')
            .addSelect('rh.reportMonth', 'reportMonth')
            .addSelect('rh.reportYear', 'reportYear')
            .addSelect('ROUND(AVG(vcs.score), 2)', 'averageScore')
            .where('(rh.reportYear * 100 + rh.reportMonth) BETWEEN :startDate AND :endDate', { startDate, endDate })
            .andWhere('rh.venueId IN (:...venueId)', { venueId })
            .andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            })
            .andWhere('vcs.isNonScoring = 0')
            .groupBy('vcs.categoryId')
            .addGroupBy('rh.reportMonth')
            .addGroupBy('rh.reportYear')
            .getRawMany();

        // Grouping output
        const grouped: any = {};

        categoryScores.forEach((row: any) => {
            const catId = Number(row.categoryId);

            if (!grouped[catId]) {
                grouped[catId] = {
                    categoryId: catId,
                    categoryName: categoryMap.get(catId) || "Unknown",
                    monthlyScores: [],
                    categoryAverage: 0
                };
            }

            grouped[catId].monthlyScores.push({
                month: row.reportMonth,
                year: row.reportYear,
                score: Number(row.averageScore)
            });
        });

        // --- Build dynamic month range ---
        const monthsList = [];
        let cy = Number(s_year);
        let cm = Number(s_month);

        while (cy * 100 + cm <= endDate) {
            monthsList.push({ year: cy, month: cm });

            cm++;
            if (cm === 13) {
                cm = 1;
                cy++;
            }
        }

        // --- Insert missing months as "N/A" ---
        Object.values(grouped).forEach((cat: any) => {
            const filledScores: any[] = [];

            monthsList.forEach(({ year, month }) => {
                const found = cat.monthlyScores.find(
                    (m: any) => m.year === year && m.month === month
                );

                if (found) {
                    filledScores.push(found);
                } else {
                    filledScores.push({
                        month,
                        year,
                        score: "N/A"
                    });
                }
            });

            cat.monthlyScores = filledScores;

            // Compute average only for numeric values
            const numericScores = filledScores
                .filter((m: any) => typeof m.score === "number")
                .map((m: any) => m.score);

            cat.categoryAverage =
                numericScores.length > 0
                    ? Number(
                        (
                            numericScores.reduce((a: number, b: number) => a + b, 0) /
                            numericScores.length
                        ).toFixed(2)
                    )
                    : "N/A";
        });


        return res.status(200).json({
            status: true,
            message: "Category Comparison Report fetched successfully.",
            data: Object.values(grouped)
        });

    } catch (error) {
        console.error("Error fetching category comparison report:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

export const getCategoryComparisonReportByWeeklly = async (req: Request, res: Response): Promise<Response> => {
    try {
        const {
            period1StartDate,
            period1EndDate,
            period2StartDate,
            period2EndDate,
            period3StartDate,
            period3EndDate,
            period4StartDate,
            period4EndDate
        } = req.query;

        const token = req.headers.authorization?.split(" ")[1];
        const { venueId, clientEntityId, canAreaManagerSeeApproveReport, userRole } = req;

        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection?.options?.domain;

        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        if (
            !clientEntityId ||
            !period1StartDate ||
            !period1EndDate ||
            !period2StartDate ||
            !period2EndDate
        ) {
            return sendErrorResponse(
                res,
                CustomError.badRequestError("At least 2 time periods are required.")
            );
        }

        // -----------------------------------------------------
        // Create Dynamic Period List
        // -----------------------------------------------------
        const periods = [
            { label: "period1", start: period1StartDate, end: period1EndDate },
            { label: "period2", start: period2StartDate, end: period2EndDate }
        ];

        if (period3StartDate && period3EndDate) {
            periods.push({ label: "period3", start: period3StartDate, end: period3EndDate });
        }

        if (period4StartDate && period4EndDate) {
            periods.push({ label: "period4", start: period4StartDate, end: period4EndDate });
        }

        // -----------------------------------------------------
        // Category Map
        // -----------------------------------------------------
        const categoryDetails = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.data.forEach((cat: any) =>
            categoryMap.set(cat.categoryId, cat.categoryName)
        );

        const VenueCategoryScoreEntity = await getEntity(domain, 'venue-category-score');
        const repo = dbConnection.getRepository(VenueCategoryScoreEntity);

        const statusIds = await getStatusByRole({
            dbConnection,
            domain,
            userRole,
            canAreaManagerSeeApproveReport
        });

        // -----------------------------------------------------
        // Fetch Data for All Periods
        // -----------------------------------------------------
        const periodResults: Record<string, any[]> = {};

        for (const period of periods) {
            periodResults[period.label] = await repo
                .createQueryBuilder('vcs')
                .innerJoin('vcs.reportHeaderId', 'rh')
                .select('vcs.categoryId', 'categoryId')
                .addSelect('ROUND(AVG(vcs.score), 2)', 'score')
                .where('rh.inspectionDateTime BETWEEN :start AND :end', {
                    start: period.start,
                    end: period.end
                })
                .andWhere('rh.venueId IN (:...venueId)', { venueId })
                .andWhere('rh.reportStatusId IN (:...statusIds)', { statusIds })
                .andWhere('vcs.isNonScoring = 0')
                .groupBy('vcs.categoryId')
                .getRawMany();
        }

        const formatDate = (d: any) => {
            const date = new Date(d);
            const day = String(date.getDate()).padStart(2, "0");
            const month = String(date.getMonth() + 1).padStart(2, "0");
            const year = date.getFullYear();
            return `${day}-${month}-${year}`;
        };

        const metaRanges: Record<string, string> = {};
        periods.forEach((p, index) => {
            metaRanges[`period${index + 1}`] =
                `${formatDate(p.start)} to ${formatDate(p.end)}`;
        });

        const categorySet = new Set<number>();

        Object.values(periodResults).forEach((arr) => {
            arr.forEach((item: any) => {
                categorySet.add(Number(item.categoryId));
            });
        });

        const categoryIds = Array.from(categorySet);

        const finalData = categoryIds.map((categoryId) => {

            let scores: number[] = [];

            periods.forEach((p) => {
                const r = periodResults[p.label].find(
                    (x: any) => Number(x.categoryId) === categoryId
                );
                scores.push(r ? Number(r.score) : null);
            });

            const firstScore = scores[0];
            const lastScore = scores[scores.length - 1];

            const difference =
                firstScore != null && lastScore != null
                    ? Number((lastScore - firstScore).toFixed(2))
                    : null;

            let trend: "up" | "down" | "same" = "same";
            if (firstScore != null && lastScore != null) {
                if (lastScore > firstScore) trend = "up";
                else if (lastScore < firstScore) trend = "down";
            }

            const validScores = scores.filter((s) => s !== null);
            const averagePercentage =
                validScores.length > 0
                    ? Number(
                        (
                            validScores.reduce((a, b) => a + b, 0) /
                            validScores.length
                        ).toFixed(2)
                    )
                    : null;

            return {
                categoryId,
                categoryName: categoryMap.get(categoryId) || "Unknown",
                scores,
                difference,
                trend,
                averagePercentage
            };
        });

        return res.status(200).json({
            status: true,
            message: "Category Multi-Period Comparison Report fetched successfully.",
            meta: metaRanges,
            data: finalData
        });

    } catch (error) {
        console.error("Error fetching category comparison report:", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

// Fetch Category Comparison Report by venue
export const getCategoryComparisonReportByVenue = async (req: Request, res: Response): Promise<Response> => {
    try {
        const { s_year, s_month, e_year, e_month, clientEntityId } = req.query;
        const token = req.headers.authorization?.split(" ")[1];
        const { venues } = req;
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;
        const venueId = venues
            .filter((v: any) => v.isActive === 1)
            .map((v: any) => v.venueId);
        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        if (!clientEntityId || !s_month || !s_year || !e_month || !e_year) {
            return sendErrorResponse(res, CustomError.badRequestError("Missing required parameters."));
        }

        // fetych clientEntityDetails
        const clientEntityIds =
            Array.isArray(clientEntityId)
                ? clientEntityId
                : typeof clientEntityId === "string"
                    ? (clientEntityId as string).split(",").map(id => id.trim())
                    : [];


        const clientEntityDetails = await getEntityDetails(clientEntityIds, token);

        const entityTypeMap = new Map();
        clientEntityDetails.data.forEach((entity: any) => {
            entityTypeMap.set(entity.clientEntityId, entity.entityTypeId.entityTypeName);
        });

        // -----------------------------
        // Fetch category details
        // -----------------------------
        const categoryDetails = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.data.forEach((cat: any) =>
            categoryMap.set(cat.categoryId, cat.categoryName)
        );

        // Venue map
        const venueMap = new Map(
            (venues || []).map((v: any) => [
                v.venueId,
                {
                    venueName: v.venueName,
                    clientEntityId: v.clientEntityId
                }
            ])
        );


        // -----------------------------
        // Load entity
        // -----------------------------
        const VenueCategoryScoreEntity = await getEntity(domain, 'venue-category-score');
        const venueCategoryRepo = dbConnection.getRepository(VenueCategoryScoreEntity);

        // Date range
        const startDate = Number(s_year) * 100 + Number(s_month);
        const endDate = Number(e_year) * 100 + Number(e_month);

        // -----------------------------
        // Fetch data
        // -----------------------------
        const rows = await venueCategoryRepo
            .createQueryBuilder('vcs')
            .innerJoin('vcs.reportHeaderId', 'rh')
            .select('vcs.categoryId', 'categoryId')
            .addSelect('rh.venueId', 'venueId')
            .addSelect('rh.reportMonth', 'reportMonth')
            .addSelect('rh.reportYear', 'reportYear')
            .addSelect('ROUND(AVG(vcs.score), 2)', 'averageScore')
            .where('(rh.reportYear * 100 + rh.reportMonth) BETWEEN :startDate AND :endDate', { startDate, endDate })
            .andWhere('rh.venueId IN (:...venueId)', { venueId })
            .andWhere('vcs.isNonScoring = 0')
            .groupBy('vcs.categoryId')
            .addGroupBy('rh.venueId')
            .addGroupBy('rh.reportMonth')
            .addGroupBy('rh.reportYear')
            .getRawMany();

        // -----------------------------
        // Group Data: category → venue → scores
        // -----------------------------
        // -----------------------------
        // Group Data: category → venues[] → scores
        // -----------------------------
        const result: any = {};

        rows.forEach((row: any) => {
            const catId = Number(row.categoryId);
            const venue = Number(row.venueId);

            if (!result[catId]) {
                result[catId] = {
                    categoryId: catId,
                    categoryName: categoryMap.get(catId) || "Unknown",
                    venues: {} // temp object, later converted to array
                };
            }

            const venueInfo = venueMap.get(venue);
            const venueName = venueInfo?.venueName || "Unknown Venue";
            const clientEntityIdOfVenue = venueInfo?.clientEntityId;
            const entityTypeName = entityTypeMap.get(clientEntityIdOfVenue) || "";

            if (!result[catId].venues[venue]) {
                result[catId].venues[venue] = {
                    venueId: venue,
                    venueName: venueName,
                    VenueNameWithEntityType: entityTypeName
                        ? `${venueName} (${entityTypeName})`
                        : venueName,
                    monthlyScores: [],
                    venueAverage: 0
                };
            }

            result[catId].venues[venue].monthlyScores.push({
                month: row.reportMonth,
                year: row.reportYear,
                score: Number(row.averageScore)
            });
        });

        // -----------------------------
        // Calculate venue averages + convert venues object → array
        // -----------------------------
        Object.values(result).forEach((cat: any) => {
            const venueArray: any[] = [];

            Object.values(cat.venues).forEach((venue: any) => {
                if (venue.monthlyScores.length > 0) {
                    const total = venue.monthlyScores.reduce((s: number, m: any) => s + m.score, 0);
                    venue.venueAverage = Number((total / venue.monthlyScores.length).toFixed(2));
                } else {
                    venue.venueAverage = 0;
                }

                venueArray.push(venue);
            });

            cat.venues = venueArray; // <-- convert to array
        });


        return res.status(200).json({
            status: true,
            message: "Venue-wise Category Comparison fetched successfully.",
            data: Object.values(result)
        });

    } catch (error) {
        console.error("Error fetching category comparison report:", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

export const getVenueComparisonReport = async (
    req: Request,
    res: Response
): Promise<Response> => {
    try {
        const { s_year, s_month, e_year, e_month } = req.query;
        const token = req.headers.authorization?.split(" ")[1];
        const { venueId, clientEntityId, userRole, canAreaManagerSeeApproveReport } = req;
        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection.options.domain;

        if (!dbConnection) {
            const customError = CustomError.databaseConnectionError();
            return sendErrorResponse(res, customError);
        }

        if (!clientEntityId || !s_month || !s_year || !e_month || !e_year) {
            const customError = CustomError.badRequestError("Missing required parameters.");
            return sendErrorResponse(res, customError);
        }

        // Fetch category details
        const categoryDetails = await getCategory(token);
        const categoryMap = new Map<number, string>();
        categoryDetails.data.forEach((cat: any) =>
            categoryMap.set(cat.categoryId, cat.categoryName)
        );

        const statusIds = await getStatusByRole(
            { dbConnection, domain, userRole, canAreaManagerSeeApproveReport }
        );


        // Load entity
        const ReportHeaderEntity = await getEntity(domain, 'report-hdr');
        const reportHeaderRepo = dbConnection.getRepository(ReportHeaderEntity);



        // Date range
        const startDate = (Number(s_year) * 100) + Number(s_month);
        const endDate = (Number(e_year) * 100) + Number(e_month);

        const rawVenueList = await getVenueId(String(clientEntityId), token);

        const venueList = Array.isArray(rawVenueList)
            ? rawVenueList
            : rawVenueList?.data ?? [];

        let venueIds: number[] = [];

        if (req.query.venueId) {
            venueIds = String(req.query.venueId)
                .split(",")
                .map((id) => Number(id))
                .filter((id) => !isNaN(id));
        } else {
            venueIds = venueList.map((v: any) => Number(v.venueId));
        }

        if (!venueIds.length) {
            return res.status(200).json({
                status: true,
                message: "No venues found for this client.",
                data: []
            });
        }

        // Query category scores
        const venueScore = await reportHeaderRepo
            .createQueryBuilder('rh')
            .addSelect('rh.reportMonth', 'reportMonth')
            .addSelect('rh.reportYear', 'reportYear')
            .addSelect('ROUND(AVG(rh.finalScore), 2)', 'averageScore')
            .where(
                '(rh.reportYear * 100 + rh.reportMonth) BETWEEN :startDate AND :endDate',
                { startDate, endDate }
            )
            .andWhere('rh.venueId IN (:...venueId)', { venueId })
            .andWhere("rh.reportStatusId IN (:...reportStatusIds)", {
                reportStatusIds: statusIds,
            })
            .groupBy('rh.venueId')
            .addGroupBy('rh.reportMonth')
            .addGroupBy('rh.reportYear')
            .getRawMany();

        const grouped: any = {};
        venueScore.forEach((row: any) => {
            const rh_venueId = Number(row.rh_venueId);

            if (!grouped[rh_venueId]) {
                const venue = venueList.find(
                    (v: any) => Number(v.venueId) === rh_venueId
                );

                grouped[rh_venueId] = {
                    venueId: rh_venueId,
                    venueName: venue?.venueName ?? "N/A",
                    monthlyScores: [],
                    scoreAverage: 0
                };
            }

            grouped[rh_venueId].monthlyScores.push({
                month: row.reportMonth,
                year: row.reportYear,
                score: Number(row.averageScore)
            });
        });

        // --- Build dynamic month range ---
        const monthsList = [];
        let cy = Number(s_year);
        let cm = Number(s_month);

        while (cy * 100 + cm <= endDate) {
            monthsList.push({ year: cy, month: cm });

            cm++;
            if (cm === 13) {
                cm = 1;
                cy++;
            }
        }

        // --- Insert missing months as "N/A" ---
        Object.values(grouped).forEach((cat: any) => {
            const filledScores: any[] = [];

            monthsList.forEach(({ year, month }) => {
                const found = cat.monthlyScores.find(
                    (m: any) => m.year === year && m.month === month
                );

                if (found) {
                    filledScores.push(found);
                } else {
                    filledScores.push({
                        month,
                        year,
                        score: "N/A"
                    });
                }
            });

            cat.monthlyScores = filledScores;

            // Compute average only for numeric values
            const numericScores = filledScores
                .filter((m: any) => typeof m.score === "number")
                .map((m: any) => m.score);

            cat.scoreAverage =
                numericScores.length > 0
                    ? Number(
                        (
                            numericScores.reduce((a: number, b: number) => a + b, 0) /
                            numericScores.length
                        ).toFixed(2)
                    )
                    : "N/A";
        });

        const sortedData = Object.values(grouped).sort((a: any, b: any) =>
            a.venueName.toLowerCase().localeCompare(b.venueName.toLowerCase())
        );

        return res.status(200).json({
            status: true,
            message: "Venue Comparison Report fetched successfully.",
            data: sortedData
        });

    } catch (error) {
        console.error("Error fetching venue comparison report:", error);
        const customError = CustomError.internalServerError();
        return sendErrorResponse(res, customError);
    }
};

export const getVenueComparisonReportWeeklly = async (
    req: Request,
    res: Response
): Promise<Response> => {
    try {
        const {
            period1StartDate,
            period1EndDate,
            period2StartDate,
            period2EndDate,
            period3StartDate,
            period3EndDate,
            period4StartDate,
            period4EndDate
        } = req.query;

        const token = req.headers.authorization?.split(" ")[1];
        const { venueId, clientEntityId, userRole, canAreaManagerSeeApproveReport } = req;

        const dbConnection = res.locals.dbConnection;
        const domain = dbConnection?.options?.domain;

        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        if (
            !clientEntityId ||
            !period1StartDate ||
            !period1EndDate ||
            !period2StartDate ||
            !period2EndDate
        ) {
            return sendErrorResponse(
                res,
                CustomError.badRequestError("At least 2 time periods are required.")
            );
        }

        const venueList = req.venues ?? [];
        const venueIds: number[] = Array.isArray(req.venueId) 
            ? req.venueId 
            : req.venueId != null ? [req.venueId] : [];

        if (!venueIds.length) {
            return res.status(200).json({
                status: true,
                message: "No venues found.",
                data: []
            });
        }

        // -----------------------------------------------------
        // Create Dynamic Period List
        // -----------------------------------------------------
        const periods = [
            {
                label: "period1",
                start: period1StartDate,
                end: period1EndDate
            },
            {
                label: "period2",
                start: period2StartDate,
                end: period2EndDate
            }
        ];

        if (period3StartDate && period3EndDate) {
            periods.push({
                label: "period3",
                start: period3StartDate,
                end: period3EndDate
            });
        }

        if (period4StartDate && period4EndDate) {
            periods.push({
                label: "period4",
                start: period4StartDate,
                end: period4EndDate
            });
        }

        // const rawVenueList = await getVenueId(String(clientEntityId), token);
        // const venueList = Array.isArray(rawVenueList)
        //     ? rawVenueList
        //     : rawVenueList?.data ?? [];

        // let venueIds: number[] = [];

        // if (req.query.venueId) {
        //     venueIds = String(req.query.venueId)
        //         .split(",")
        //         .map((id) => Number(id))
        //         .filter((id) => !isNaN(id));
        // } else {
        //     venueIds = venueList.map((v: any) => Number(v.venueId));
        // }

        

        const statusIds = await getStatusByRole({
            dbConnection,
            domain,
            userRole,
            canAreaManagerSeeApproveReport
        });

        const ReportHeaderEntity = await getEntity(domain, "report-hdr");
        const repo = dbConnection.getRepository(ReportHeaderEntity);

        // -----------------------------------------------------
        // Fetch data for all periods 
        // -----------------------------------------------------
        const periodResults: Record<string, any[]> = {};

        for (const period of periods) {
            periodResults[period.label] = await repo
                .createQueryBuilder("rh")
                .select("rh.venueId", "venueId")
                .addSelect("ROUND(AVG(rh.finalScore), 2)", "score")
                .where("DATE(rh.inspectionDateTime) BETWEEN :start AND :end", {
                    start: period.start,
                    end: period.end
                })
                .andWhere("rh.venueId IN (:...venueIds)", { venueIds })
                .andWhere("rh.reportStatusId IN (:...statusIds)", { statusIds })
                .groupBy("rh.venueId")
                .getRawMany();
        }

        const formatDate = (d: any) => {
            const date = new Date(d);
            const day = String(date.getDate()).padStart(2, "0");
            const month = String(date.getMonth() + 1).padStart(2, "0");
            const year = date.getFullYear();
            return `${day}-${month}-${year}`;
        };

        const metaRanges: Record<string, string> = {};
        periods.forEach((p, index) => {
            metaRanges[`period${index + 1}`] =
                `${formatDate(p.start)} to ${formatDate(p.end)}`;
        });

        const finalData = venueIds.map((venueId) => {
            const venue = venueList.find((v: any) => Number(v.venueId) === venueId);

            let scores: number[] = [];

            periods.forEach((p) => {
                const r = periodResults[p.label].find(
                    (x: any) => Number(x.venueId) === venueId
                );
                scores.push(r ? Number(r.score) : null);
            });

            // -------------------------------------------------
            // Calculate difference
            // -------------------------------------------------
            const firstScore = scores[0];
            const lastScore = scores[scores.length - 1];

            const difference =
                firstScore != null && lastScore != null
                    ? Number((lastScore - firstScore).toFixed(2))
                    : null;

            let trend: "up" | "down" | "same" = "same";
            if (firstScore != null && lastScore != null) {
                if (lastScore > firstScore) trend = "up";
                else if (lastScore < firstScore) trend = "down";
                else trend = "same";
            }

            // -------------------------------------------------
            // Average Percentage = average of scores[]
            // -------------------------------------------------
            const validScores = scores.filter((s) => s !== null);
            const averagePercentage =
                validScores.length > 0
                    ? Number(
                        (
                            validScores.reduce((a, b) => a + b, 0) /
                            validScores.length
                        ).toFixed(2)
                    )
                    : null;

            return {
                venueId,
                venueName: venue?.venueName || "N/A",
                scores,           
                difference,        
                trend,         
                averagePercentage 
            };
        });

        return res.status(200).json({
            status: true,
            message: "Venue Multi-Period Comparison Report fetched successfully.",
            meta: metaRanges,
            data: finalData
        });
    } catch (error) {
        console.error("Error fetching venue comparison report:", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

export const getVenueComparisonReportByVenue = async (
    req: Request,
    res: Response
): Promise<Response> => {
    try {
        const { s_year, s_month, e_year, e_month, clientEntityId } = req.query;
        const token = req.headers.authorization?.split(" ")[1];
        const { venues } = req;

        const dbConnection = res.locals.dbConnection;
        if (!dbConnection) {
            return sendErrorResponse(res, CustomError.databaseConnectionError());
        }

        if (!clientEntityId || !s_month || !s_year || !e_month || !e_year) {
            return sendErrorResponse(
                res,
                CustomError.badRequestError("Missing required parameters.")
            );
        }

        const domain = dbConnection.options.domain;

        // -----------------------------
        // Active venueIds (optional)
        // -----------------------------
        const venueIds: number[] = (venues || [])
            .filter((v: any) => v.isActive === 1)
            .map((v: any) => v.venueId);

        // -----------------------------
        // Client Entity Details
        // -----------------------------
        const clientEntityIds = Array.isArray(clientEntityId)
            ? clientEntityId
            : String(clientEntityId).split(",").map(id => id.trim());

        const clientEntityDetails = await getEntityDetails(clientEntityIds, token);

        const clientEntityMap = new Map<number, string>();
        const entityTypeMap = new Map<number, string>();

        clientEntityDetails.data.forEach((entity: any) => {
            clientEntityMap.set(entity.clientEntityId, entity.entityName);
            entityTypeMap.set(
                entity.clientEntityId,
                entity.entityTypeId?.entityTypeName || ""
            );
        });

        const venueMap = new Map(
            (venues || []).map((v: any) => [
                v.venueId,
                {
                    venueName: v.venueName,
                    clientEntityId: v.clientEntityId
                }
            ])
        );

        const ReportHeaderEntity = await getEntity(domain, "report-hdr");
        const reportHeaderRepo = dbConnection.getRepository(ReportHeaderEntity);

        const validStatusIds = await getApprovedReportStatusIds(dbConnection, domain);

        const startDate = Number(s_year) * 100 + Number(s_month);
        const endDate = Number(e_year) * 100 + Number(e_month);

        const qb = reportHeaderRepo
            .createQueryBuilder("rh")
            .select("rh.venueId", "venueId")
            .addSelect("rh.reportMonth", "reportMonth")
            .addSelect("rh.reportYear", "reportYear")
            .addSelect("ROUND(AVG(rh.finalScore), 2)", "averageScore")
            .where(
                "(rh.reportYear * 100 + rh.reportMonth) BETWEEN :startDate AND :endDate",
                { startDate, endDate }
            )
            .andWhere("rh.reportStatusId IN (:...statusIds)", { statusIds: validStatusIds });

        if (venueIds.length > 0) {
            qb.andWhere("rh.venueId IN (:...venueIds)", { venueIds });
        }

        const rows = await qb
            .groupBy("rh.venueId")
            .addGroupBy("rh.reportMonth")
            .addGroupBy("rh.reportYear")
            .getRawMany();

        const venueResultMap = new Map<number, any>();

        rows.forEach((row: any) => {
            const venueId = Number(row.venueId);
            const venueInfo = venueMap.get(venueId);
            if (!venueInfo) return;

            if (!venueResultMap.has(venueId)) {
                const entityTypeName =
                    entityTypeMap.get(venueInfo.clientEntityId) || "";

                venueResultMap.set(venueId, {
                    venueId,
                    venueName: entityTypeName
                        ? `${venueInfo.venueName} (${entityTypeName})`
                        : venueInfo.venueName,
                    monthlyScores: [],
                    venueAverage: 0
                });
            }

            venueResultMap.get(venueId).monthlyScores.push({
                month: row.reportMonth,
                year: row.reportYear,
                score: Number(row.averageScore)
            });
        });

        // -----------------------------
        // Calculate Venue Averages
        // -----------------------------
        const venuesFinal = Array.from(venueResultMap.values()).map(
            (venue: any) => {
                if (venue.monthlyScores.length) {
                    const total = venue.monthlyScores.reduce(
                        (sum: number, m: any) => sum + m.score,
                        0
                    );
                    venue.venueAverage = Number(
                        (total / venue.monthlyScores.length).toFixed(2)
                    );
                }
                return venue;
            }
        );

        // -----------------------------
        // Group by Client Entity
        // -----------------------------
        const clientEntityResultMap = new Map<number, any>();

        venuesFinal.forEach((venue: any) => {
            const venueInfo = venueMap.get(venue.venueId);
            const ceId = venueInfo?.clientEntityId;
            if (!ceId) return;

            if (!clientEntityResultMap.has(ceId)) {
                clientEntityResultMap.set(ceId, {
                    clientEntityId: ceId,
                    clientEntityName:
                        clientEntityMap.get(ceId) || "Unknown",
                    venues: []
                });
            }

            clientEntityResultMap.get(ceId).venues.push(venue);
        });
        clientEntityResultMap.forEach((entity) => {
            entity.venues.sort((a: any, b: any) =>
                a.venueName.localeCompare(b.venueName)
            );
        });

        // -----------------------------
        // Response
        // -----------------------------
        return res.status(200).json({
            status: true,
            message: "Venue-wise comparison fetched successfully.",
            data: Array.from(clientEntityResultMap.values())
        });
    } catch (error) {
        console.error("Error fetching venue comparison report:", error);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

export const analyticsChatbot = async (req: Request, res: Response) => {
    try {
        const { question, clientEntityId, venueId } = req.body;

        if (!question) {
            return sendErrorResponse(
                res,
                CustomError.conflictError("question is required")
            );
        }

        const dbConnection = res.locals.dbConnection;
        const llmResponse = await getAnalyticsIntent(question);

        const context = {
            clientEntityId,
            venueId: venueId ?? null
        };

        const data = await runAnalytics(
            dbConnection,
            llmResponse,
            context,
            question
        );

        const analyticsPayload = {
            question,
            intent: llmResponse,
            result: data
        };

        const gptText = await convertAnalyticsToText(analyticsPayload);

        return res.status(200).json({
            status: true,
            answer: gptText,
            intent: llmResponse,
            data
        });

    } catch (err) {
        console.error("Analytics chatbot error", err);
        return sendErrorResponse(res, CustomError.internalServerError());
    }
};

