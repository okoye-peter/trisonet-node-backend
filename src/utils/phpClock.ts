/**
 * The database is shared with the PHP app, which stores naive timestamps in its own timezone
 * (config/app.php: Africa/Lagos), while Prisma on its own reads/writes DateTime as UTC.
 *
 * The Prisma client in config/prisma.ts converts every DateTime with these helpers (see
 * config/prismaTimezone.ts), so app code always works with real instants (`new Date()`).
 * Call them directly only for raw SQL ($queryRaw), which that conversion does not see.
 */
const PHP_TIMEZONE = process.env.PHP_APP_TIMEZONE || "Africa/Lagos";

const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: PHP_TIMEZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
});

const HOUR_MS = 60 * 60 * 1000;
const offsetCache = new Map<number, number>();

/** PHP's UTC offset (ms) at the given instant; cached per hour, as offsets only change on the hour. */
const offsetAt = (ms: number): number => {
    const hour = Math.floor(ms / HOUR_MS);
    let offset = offsetCache.get(hour);
    if (offset === undefined) {
        const at = new Date(hour * HOUR_MS);
        const p = Object.fromEntries(formatter.formatToParts(at).map((x) => [x.type, x.value]));
        offset = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - at.getTime();
        if (offsetCache.size > 10_000) offsetCache.clear();
        offsetCache.set(hour, offset);
    }
    return offset;
};

/** The given instant expressed as PHP's wall-clock time, in the form Prisma will store verbatim. */
export const toPhpWallClock = (date: Date = new Date()): Date => new Date(date.getTime() + offsetAt(date.getTime()));

/**
 * The inverse of toPhpWallClock: a timestamp read from a PHP-clock column (wall-clock time that Prisma
 * presents as UTC) turned back into the real instant.
 */
export const fromPhpWallClock = (wall: Date): Date => {
    const guess = wall.getTime() - offsetAt(wall.getTime());
    return new Date(wall.getTime() - offsetAt(guess));
};
