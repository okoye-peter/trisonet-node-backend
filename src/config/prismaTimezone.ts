import { Prisma } from '@prisma/client';
import { toPhpWallClock, fromPhpWallClock } from '../utils/phpClock.js';

/**
 * Keeps every DateTime Node writes on the same clock as the PHP app.
 *
 * PHP stores naive Africa/Lagos time; Prisma would store UTC, an hour early (confirmed on prod
 * 2026-12-11: e.g. activations through Node landed in the previous migration week). This extension:
 *  - converts every DateTime in query args (data, where, nested writes) to PHP wall-clock time,
 *  - fills `@default(now())` and `@updatedAt` fields itself, as Prisma would fill them in UTC,
 *  - converts every DateTime in results back to the real instant.
 * So app code always uses real instants: `new Date()`, never toPhpWallClock().
 *
 * DATE columns (@db.Date, e.g. birth_date) hold a calendar day, not an instant, and are left alone.
 * Raw SQL ($queryRaw) is not converted: use toPhpWallClock / fromPhpWallClock there.
 */

type ModelInfo = {
    /** DateTime fields that hold an instant (not @db.Date) */
    instants: Set<string>;
    /** every scalar field, DateTime or not */
    scalars: Set<string>;
    /** relation field -> related model */
    relations: Map<string, string>;
    /** fields Prisma fills with now() on create: @default(now()) and @updatedAt */
    onCreate: string[];
    /** @updatedAt fields */
    onUpdate: string[];
};

const models = new Map<string, ModelInfo>();
for (const model of Prisma.dmmf.datamodel.models) {
    const info: ModelInfo = { instants: new Set(), scalars: new Set(), relations: new Map(), onCreate: [], onUpdate: [] };
    for (const field of model.fields) {
        if (field.kind === 'object') {
            info.relations.set(field.name, field.type);
            continue;
        }
        info.scalars.add(field.name);
        if (field.type !== 'DateTime' || field.nativeType?.[0] === 'Date') continue;
        info.instants.add(field.name);
        const defaultsToNow = typeof field.default === 'object' && field.default !== null && !Array.isArray(field.default)
            && (field.default as { name?: string }).name === 'now';
        if (field.isUpdatedAt) info.onUpdate.push(field.name);
        if (field.isUpdatedAt || defaultsToNow) info.onCreate.push(field.name);
    }
    models.set(model.name, info);
}

const isPlainObject = (v: unknown): v is Record<string, any> => {
    if (v === null || typeof v !== 'object') return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/** Converts the value of a DateTime field (a Date, an ISO string, or a filter like { gte, in, not }). */
const convertInstant = (value: any, convert: (d: Date) => Date): any => {
    if (value instanceof Date) return isNaN(value.getTime()) ? value : convert(value);
    if (typeof value === 'string' && ISO_DATE.test(value)) {
        const d = new Date(value);
        return isNaN(d.getTime()) ? value : convert(d);
    }
    if (Array.isArray(value)) return value.map((v) => convertInstant(v, convert));
    if (isPlainObject(value)) {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(value)) out[k] = convertInstant(v, convert);
        return out;
    }
    return value;
};

/**
 * Copies query args, converting every instant field of `model` (and of related models, through
 * relation keys) to PHP wall-clock time. Never mutates the caller's args - they may be reused.
 */
const argsToDb = (model: string | undefined, value: any): any => {
    const info = model ? models.get(model) : undefined;
    if (Array.isArray(value)) return value.map((v) => argsToDb(model, v));
    if (!isPlainObject(value)) return value;

    const out: Record<string, any> = {};
    for (const [key, v] of Object.entries(value)) {
        if (info?.instants.has(key)) out[key] = convertInstant(v, toPhpWallClock);
        else if (info?.scalars.has(key)) out[key] = v; // other scalars, incl. Json: never look inside
        else if (info?.relations.has(key)) out[key] = argsToDb(info.relations.get(key), v);
        else out[key] = argsToDb(model, v); // operators: where, data, AND, OR, create, update, ...
    }
    return out;
};

/** Converts instants in a result (rows, nested relations, aggregates) back to real instants, in place. */
const resultFromDb = (model: string | undefined, value: any): any => {
    const info = model ? models.get(model) : undefined;
    if (!info) return value;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = resultFromDb(model, value[i]);
        return value;
    }
    if (!isPlainObject(value)) return value;

    for (const [key, v] of Object.entries(value)) {
        if (info.instants.has(key)) {
            if (v instanceof Date && !isNaN(v.getTime())) value[key] = fromPhpWallClock(v);
        } else if (info.relations.has(key)) {
            value[key] = resultFromDb(info.relations.get(key), v);
        } else if (key === '_min' || key === '_max') {
            value[key] = resultFromDb(model, v);
        }
    }
    return value;
};

// ---- now() defaults: Prisma fills these in UTC, so fill them ourselves (args are already copied) ----

const fill = (data: any, fields: string[], now: Date) => {
    if (!isPlainObject(data)) return;
    for (const f of fields) if (data[f] === undefined) data[f] = now;
};

const each = (v: any, fn: (x: any) => void) => (Array.isArray(v) ? v.forEach(fn) : v !== undefined && fn(v));

/** Fills now() fields in a create payload of `model`, and in its nested writes. */
const fillCreate = (model: string, data: any, now: Date) => {
    const info = models.get(model);
    if (!info || !isPlainObject(data)) return;
    fill(data, info.onCreate, now);
    fillNested(info, data, now);
};

/** Fills @updatedAt in an update payload of `model`, and handles its nested writes. */
const fillUpdate = (model: string, data: any, now: Date) => {
    const info = models.get(model);
    if (!info || !isPlainObject(data)) return;
    fill(data, info.onUpdate, now);
    fillNested(info, data, now);
};

const fillNested = (info: ModelInfo, data: Record<string, any>, now: Date) => {
    for (const [key, ops] of Object.entries(data)) {
        const rel = info.relations.get(key);
        if (!rel || !isPlainObject(ops)) continue;
        const relInfo = models.get(rel)!;

        each(ops.create, (d) => fillCreate(rel, d, now));
        each(ops.createMany?.data, (d) => fill(d, relInfo.onCreate, now));
        each(ops.connectOrCreate, (c) => fillCreate(rel, c?.create, now));
        each(ops.upsert, (u) => {
            fillCreate(rel, u?.create, now);
            fillUpdate(rel, u?.update, now);
        });
        // to-many: { where, data } (or a list of them); to-one: { where?, data } or the data itself
        each(ops.update, (u) => fillUpdate(rel, isPlainObject(u) && 'data' in u && !relInfo.scalars.has('data') ? u.data : u, now));
        each(ops.updateMany, (u) => fill(u?.data, relInfo.onUpdate, now));
    }
};

const fillDefaults = (model: string, operation: string, args: any) => {
    const info = models.get(model);
    if (!info || !isPlainObject(args)) return;
    const now = toPhpWallClock();

    switch (operation) {
        case 'create':
            fillCreate(model, args.data, now);
            break;
        case 'createMany':
        case 'createManyAndReturn':
            each(args.data, (d) => fill(d, info.onCreate, now));
            break;
        case 'update':
            fillUpdate(model, args.data, now);
            break;
        case 'updateMany':
        case 'updateManyAndReturn':
            fill(args.data, info.onUpdate, now);
            break;
        case 'upsert':
            fillCreate(model, args.create, now);
            fillUpdate(model, args.update, now);
            break;
    }
};

/** Exposed for tests. */
export const __timezoneInternals = { argsToDb, resultFromDb, fillDefaults };

export const phpTimezoneExtension = Prisma.defineExtension({
    name: 'php-timezone',
    query: {
        $allModels: {
            async $allOperations({ model, operation, args, query }) {
                const dbArgs = argsToDb(model, args);
                fillDefaults(model, operation, dbArgs);
                return resultFromDb(model, await query(dbArgs));
            },
        },
    },
});
