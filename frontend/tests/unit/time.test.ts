/**
 * Coverage for the one date-format unit, `lib/time.ts`.
 *
 * New file because no test covered `lib/time.ts` at all and the two
 * regressions it guards cannot be seen from a component test in CI: CI runs in
 * UTC, where a due date stored as a viewer's local midnight shows the same day
 * in any format, and the whole suite runs with an English default locale,
 * where formatting with the browser's locale looks right. So every case pins
 * its own time zone, its own clock where the current year decides the label,
 * and (in the last block) the environment's default locale.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  formatShortDate,
  formatAbsoluteDate,
  toLocalDayInput,
  formatRelativeTime,
} from "../../src/lib/time";

/** ICU puts a no-break or narrow no-break space before AM/PM in some versions. */
const flat = (s: string): string => s.replace(/[\u00a0\u202f]/g, " ");

function withTimeZone<T>(tz: string, body: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

/**
 * A due date the viewer entered as `day` (YYYY-MM-DD): the forms store local
 * midnight (`new Date("2026-10-25T00:00:00")`), which is a different instant in
 * every time zone. Read with the zone set, so this is the stored value of a
 * viewer entering in that same zone.
 */
function storedEnteredDay(day: string): string {
  return new Date(`${day}T00:00:00`).toISOString();
}

/** Zones on both sides of UTC; the day shift is invisible in UTC alone. */
const ZONES: Array<[string, string]> = [
  ["Asia/Tokyo", "UTC+9"],
  ["Europe/Berlin", "UTC+2 in June"],
  ["UTC", "the CI zone"],
  ["America/New_York", "UTC-4 in June"],
  ["Pacific/Honolulu", "UTC-10"],
];

// The short form drops the year when it is the current one, so the clock is
// pinned: 2026, mid-year, so a label of Oct 25 has to carry no year.
const NOW = new Date("2026-06-15T09:00:00");

beforeEach(() => {
  vi.useFakeTimers({ now: NOW.getTime() });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("formatShortDate: the viewer's own local day", () => {
  it.each(ZONES)(
    "shows Oct 25 in %s (%s) for a due date entered there as Oct 25",
    (tz) => {
      withTimeZone(tz, () => {
        expect(flat(formatShortDate(storedEnteredDay("2026-10-25")))).toBe("Oct 25");
      });
    },
  );

  it.each(ZONES)(
    "shows the year in %s when the date is not in the current year",
    (tz) => {
      withTimeZone(tz, () => {
        expect(flat(formatShortDate(storedEnteredDay("2027-10-25")))).toBe("Oct 25, 2027");
        expect(flat(formatShortDate(storedEnteredDay("2025-10-25")))).toBe("Oct 25, 2025");
      });
    },
  );

  it.each(ZONES)(
    "shows the new year in %s for Jan 1 of the next year (the UTC year is still the old one east of UTC)",
    (tz) => {
      withTimeZone(tz, () => {
        expect(flat(formatShortDate(storedEnteredDay("2027-01-01")))).toBe("Jan 1, 2027");
        expect(flat(formatShortDate(storedEnteredDay("2026-12-31")))).toBe("Dec 31");
      });
    },
  );

  it("names the day before in a zone west of the zone the date was entered in", () => {
    // Entered as Oct 25 in Berlin (00:00 CEST = Oct 24, 22:00 UTC): a viewer in
    // Honolulu is still in Oct 24, and that is their local calendar day.
    withTimeZone("Europe/Berlin", () => {
      const stored = storedEnteredDay("2026-10-25");
      withTimeZone("Pacific/Honolulu", () => {
        expect(flat(formatShortDate(stored))).toBe("Oct 24");
      });
      withTimeZone("Europe/Berlin", () => {
        expect(flat(formatShortDate(stored))).toBe("Oct 25");
      });
    });
  });

  it("returns nothing for a missing or unreadable timestamp", () => {
    expect(formatShortDate("not a date")).toBe("");
    expect(formatShortDate(undefined as unknown as string)).toBe("");
  });
});

describe("formatAbsoluteDate: the viewer's own local day and time", () => {
  it("shows the local time of one instant, per zone", () => {
    const instant = "2026-06-25T17:06:54.000Z"; // June, so no DST transition on the day
    const expected: Array<[string, string]> = [
      ["UTC", "June 25, 2026 at 5:06 PM"],
      ["Europe/Berlin", "June 25, 2026 at 7:06 PM"],
      ["America/New_York", "June 25, 2026 at 1:06 PM"],
      ["Asia/Tokyo", "June 26, 2026 at 2:06 AM"],
    ];
    for (const [tz, text] of expected) {
      withTimeZone(tz, () => {
        expect(flat(formatAbsoluteDate(instant))).toBe(text);
      });
    }
  });

  it.each(ZONES)(
    "shows midnight of the entered day in %s (%s)",
    (tz) => {
      withTimeZone(tz, () => {
        expect(flat(formatAbsoluteDate(storedEnteredDay("2026-10-25")))).toBe(
          "October 25, 2026 at 12:00 AM",
        );
      });
    },
  );

  it("always carries the year, including the current one", () => {
    withTimeZone("UTC", () => {
      expect(flat(formatAbsoluteDate("2026-06-15T09:00:00Z"))).toBe(
        "June 15, 2026 at 9:00 AM",
      );
    });
  });

  it("returns nothing for an unreadable timestamp", () => {
    expect(formatAbsoluteDate("")).toBe("");
  });
});

describe("toLocalDayInput: the date field of the edit form", () => {
  it.each(ZONES)(
    "reads Oct 25 back out of the stored instant in %s (%s)",
    (tz) => {
      withTimeZone(tz, () => {
        // The pair the form relies on: the day read out of the stored value
        // re-submits the same local midnight, so a save cannot move the day.
        const stored = storedEnteredDay("2026-10-25");
        const day = toLocalDayInput(stored);
        expect(day).toBe("2026-10-25");
        expect(new Date(`${day}T00:00:00`).toISOString()).toBe(stored);
      });
    },
  );

  it.each(ZONES)(
    "keeps the month and the year of a due date on the first of a month and of a year in %s (%s)",
    (tz) => {
      withTimeZone(tz, () => {
        for (const day of ["2026-11-01", "2026-12-31", "2027-01-01"]) {
          expect(toLocalDayInput(storedEnteredDay(day))).toBe(day);
        }
      });
    },
  );

  it("pads a short year to four digits so the date field accepts it", () => {
    withTimeZone("UTC", () => {
      expect(toLocalDayInput(storedEnteredDay("0026-10-25"))).toBe("0026-10-25");
    });
  });

  it("returns nothing for a missing or unreadable value", () => {
    expect(toLocalDayInput(null)).toBe("");
    expect(toLocalDayInput(undefined)).toBe("");
    expect(toLocalDayInput("")).toBe("");
    expect(toLocalDayInput("not a date")).toBe("");
  });
});

/**
 * Runs `body` with the environment's default locale switched to German, the
 * way a browser set to German presents it: any formatting that leaves the
 * locale out comes out in German. Node cannot switch the ICU default locale of
 * a running process, so the two entry points that read it are switched here and
 * put back afterwards.
 */
function withGermanDefaultLocale<T>(body: () => T): T {
  const RealDateTimeFormat = Intl.DateTimeFormat;
  const methods = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"] as const;
  const originals = methods.map((m) => Date.prototype[m]);

  class GermanDateTimeFormat extends RealDateTimeFormat {
    constructor(locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      super(locale ?? "de-DE", options);
    }
  }
  Object.defineProperty(Intl, "DateTimeFormat", {
    value: GermanDateTimeFormat,
    configurable: true,
    writable: true,
  });
  methods.forEach((method, i) => {
    const real = originals[i]!;
    Date.prototype[method] = function (
      this: Date,
      locale?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return real.call(this, locale ?? "de-DE", options);
    };
  });

  try {
    return body();
  } finally {
    Object.defineProperty(Intl, "DateTimeFormat", {
      value: RealDateTimeFormat,
      configurable: true,
      writable: true,
    });
    methods.forEach((method, i) => {
      Date.prototype[method] = originals[i]!;
    });
  }
}

describe("the fixed locale: a German browser shows the same English text", () => {
  const instant = "2026-10-25T17:06:54.000Z";

  it("leaves the German default locale to every caller that omits the locale", () => {
    // Proves the switch above is real: the way the UI formatted dates before
    // (no locale passed) comes out German here, as it does in a German browser.
    withGermanDefaultLocale(() => {
      expect(new Date(instant).toLocaleString(undefined)).toMatch(/^\d{2}\.\d{2}\.\d{4}/);
      expect(flat(new Date(instant).toLocaleDateString(undefined, { month: "short", day: "numeric" }))).toContain(
        "Okt",
      );
    });
  });

  it("keeps both formats English under a German default locale", () => {
    withTimeZone("UTC", () => {
      withGermanDefaultLocale(() => {
        expect(flat(formatShortDate(instant))).toBe("Oct 25");
        expect(flat(formatAbsoluteDate(instant))).toBe("October 25, 2026 at 5:06 PM");
        expect(flat(toLocalDayInput(instant))).toBe("2026-10-25");
      });
    });
  });

  it("keeps the day/month label that formatRelativeTime ends in English", () => {
    withGermanDefaultLocale(() => {
      const olderThanAMonth = "2026-05-02T09:00:00Z"; // clock: 2026-06-15
      expect(flat(formatRelativeTime(olderThanAMonth))).toBe("May 2");
      expect(formatRelativeTime(new Date(NOW.getTime() - 5 * 60_000).toISOString())).toBe("5m ago");
    });
  });
});
