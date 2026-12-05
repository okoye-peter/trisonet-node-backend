/**
 * Who can use the cooperative on the customer side while it's being shown in production.
 *
 * COOP_FEATURE_USERS is a comma-separated list. A number matches a user id; anything else matches a username.
 * Prefer ids: usernames aren't unique (the constraint was dropped), so a username lets in every account that has it.
 * "*" opens it to everyone. Unset also means everyone (opened to all customers on 2026-12-05);
 * set a list such as "dev_user" to close it again. Infants and non-customers are still kept out elsewhere.
 */
const DEFAULT_USERS = "*";

function allowList(): { all: boolean; ids: Set<string>; usernames: Set<string> } {
    const raw = (process.env.COOP_FEATURE_USERS ?? DEFAULT_USERS).trim();
    const entries = raw.split(",").map((e) => e.trim()).filter(Boolean);
    return {
        all: entries.includes("*"),
        ids: new Set(entries.filter((e) => /^[0-9]+$/.test(e))),
        usernames: new Set(entries.filter((e) => !/^[0-9]+$/.test(e)).map((e) => e.toLowerCase())),
    };
}

export function canUseCoop(user: { id?: unknown; username?: string | null } | null | undefined): boolean {
    if (!user) return false;
    const { all, ids, usernames } = allowList();
    if (all) return true;
    if (user.id != null && ids.has(String(user.id))) return true;
    return !!user.username && usernames.has(user.username.toLowerCase());
}
