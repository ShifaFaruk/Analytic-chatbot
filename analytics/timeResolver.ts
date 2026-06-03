export function resolveTimeRange(time_range) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();

  // 🔹 RELATIVE
  if (time_range.value === "this_year") {
    return {
      start: new Date(currentYear, 0, 1),
      end: new Date(currentYear, 11, 31, 23, 59, 59)
    };
  }

  if (time_range.value === "last_year") {
    const lastYear = currentYear - 1;
    return {
      start: new Date(lastYear, 0, 1),
      end: new Date(lastYear, 11, 31, 23, 59, 59)
    };
  }

  if (time_range.value === "this_month") {
    return {
      start: new Date(currentYear, currentMonth, 1),
      end: new Date(currentYear, currentMonth + 1, 0, 23, 59, 59)
    };
  }

  if (time_range.value === "last_month") {
    const lastMonthDate = new Date(currentYear, currentMonth - 1, 1);
    return {
      start: new Date(lastMonthDate.getFullYear(), lastMonthDate.getMonth(), 1),
      end: new Date(lastMonthDate.getFullYear(), lastMonthDate.getMonth() + 1, 0, 23, 59, 59)
    };
  }

  if (time_range.type === "specific_month") {
    const { year, month } = time_range; // month = 1–12
    return {
      start: new Date(year, month - 1, 1),
      end: new Date(year, month, 0, 23, 59, 59)
    };
  }

  if (time_range.type === "specific_year") {
    const year = Number(time_range.value);
    return {
      start: new Date(year, 0, 1),
      end: new Date(year, 11, 31, 23, 59, 59)
    };
  }

  throw new Error("Unsupported time range");
}
export function normalizeTimeRange(llmResponse, userQuestion: string) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const lowerQ = userQuestion.toLowerCase();

  // Detect explicit year
  const yearMatch = lowerQ.match(/\b(20\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : null;

  // Month map
  const monthMap: Record<string, number> = {
    january: 1, february: 2, march: 3, april: 4,
    may: 5, june: 6, july: 7, august: 8,
    september: 9, october: 10, november: 11, december: 12
  };

  // Detect month
  const monthEntry = Object.entries(monthMap)
    .find(([name]) => lowerQ.includes(name));

  if (monthEntry) {
    llmResponse.time_range = {
      type: "specific_month",
      year: year ?? currentYear,
      month: monthEntry[1]
    };
    return llmResponse;
  }

  // Relative year overrides
  if (lowerQ.includes("this year")) {
    llmResponse.time_range = { type: "specific_year", value: currentYear.toString() };
    return llmResponse;
  }

  if (lowerQ.includes("last year")) {
    llmResponse.time_range = { type: "specific_year", value: (currentYear - 1).toString() };
    return llmResponse;
  }

  // Explicit numeric year
  if (year) {
    llmResponse.time_range = { type: "specific_year", value: year.toString() };
    return llmResponse;
  }

  // Default fallback
  if (!llmResponse.time_range) {
    llmResponse.time_range = { type: "specific_year", value: currentYear.toString() };
  }

  return llmResponse;
}