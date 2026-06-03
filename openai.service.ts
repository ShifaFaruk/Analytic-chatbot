import OpenAI from "openai";

const client = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
});

export async function getAnalyticsIntent(userMessage: string) {
    const response = await client.chat.completions.create({
        model: "gpt-5.2",
        temperature: 0,
        response_format: {
            type: "json_schema",
            json_schema: {
                name: "analytics_intent",
                strict: false,
                schema: {
                    type: "object",
                    additionalProperties: false,
                    required: [
                        "entity",
                        "metric",
                        "time_range",
                        "sort"
                    ],
                    properties: {
                        // intent: {
                        //     type: "string",
                        //     enum: [
                        //         "performance_analysis",
                        //         "trend_analysis",
                        //         "comparison",
                        //         "summary"
                        //     ]
                        // },
                        entity: {
                            type: "string",
                            enum: ["venue", "category", "question","overall"]
                        },
                        metric: {
                            type: "string",
                            enum: ["final_score", "average_percentage"]
                        },
                        time_range: {
                            type: "object",
                            additionalProperties: false,
                            required: ["type", "value"],
                            properties: {
                                type: {
                                    type: "string",
                                    enum: [
                                        "relative",
                                        "specific_year",
                                    ]
                                },
                                value: {
                                    type: "string",
                                    enum: [
                                        "this_year",
                                        "last_year",
                                        "this_month",
                                        "last_month"
                                    ]
                                }
                            }
                        },
                        sort: {
                            type: "string",
                            enum: ["ascending", "descending"]
                        },
                        limit: {
                            type: "number",
                            minimum: 1,
                            maximum: 1000
                        },
                        categoryName: { type: "string" }
                    }
                }
            }
        },
        messages: [
            {
                role: "system",
                content: `
You are a mystery shopping analytics planner.

Determine performance direction based on meaning:

If the user is asking about negative or weak performance,
return sort="ascending" and limit=1.

If the user is asking about best or strong performance,
return sort="descending" and limit=1.

If the user asks for top or bottom results, return limit=1.

If the user explicitly asks for a number (e.g., top 5, top 10),
return that number as limit.

Otherwise do not include limit.

If the question asks "where", "which venue", "which category",
or implies identifying a location of poor or strong performance,
the entity should be "venue" or "category", not "overall".

Use "overall" only when the user explicitly asks for
overall performance or total score.

Do not rely on specific keywords.
Infer intent from overall meaning.
Return ONLY JSON matching the schema.
Never generate SQL.
If unsure:
intent=summary
entity=overall
metric=final_score
time_range=relative:this_month

`
            },
            {
                role: "user",
                content: userMessage
            }
        ]
    });

    console.log(response)

    return JSON.parse(response.choices[0].message.content!);
}

export async function convertAnalyticsToText(payload: any, context?: { venueName?: string; categoryName?: string }) {

    const contextText = context
        ? `Analysis context: ${context.venueName ? context.venueName : "All venues"}${context.categoryName ? " → " + context.categoryName : ""}`
        : "";


    const prompt = `
You are a mystery shopping analytics chatbot.

${contextText}

Your task:
- Answer the user's question clearly and professionally.
- Use the question text to shape the wording of your answer.
- Base your answer ONLY on the analytics result provided.
- Do NOT invent numbers, venues, or insights.
- Do NOT mention JSON, intent, or internal processing.

Rules:
- If there is exactly ONE result, directly answer the question.
- If there are MULTIPLE results, summarize the overall trend.
- Keep the response short, confident, and easy to understand.

User question:
"${payload.question}"

Analytics result:
${JSON.stringify(payload.result, null, 2)}

Return ONLY the final chatbot reply.
`;

    const response = await client.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
            {
                role: "system",
                content: "You explain analytics results to business users in a conversational way."
            },
            {
                role: "user",
                content: prompt
            }
        ]
    });

    return response.choices[0].message.content;
}