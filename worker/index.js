// EnglishRush — Cloudflare Worker.
// Статика (папка public/) отдаётся Cloudflare автоматически,
// а сюда попадают только запросы /api/*.
//
// Нужно в настройках воркера:
//   - секрет BOT_TOKEN  (токен бота из @BotFather)
//   - KV-привязка DB    (хранилище слов, по ключу на пользователя Telegram)

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TASKS = 1000;
const MAX_WORDS_PER_TASK = 10000;
const AUTH_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        if (url.pathname === "/api/sync") {
            return handleSync(request, env);
        }

        if (url.pathname.startsWith("/api/")) {
            return json({ error: "not_found" }, 404);
        }

        return env.ASSETS.fetch(request);
    }
};

async function handleSync(request, env) {
    if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405);
    }

    if (!env.BOT_TOKEN || !env.DB) {
        return json({ error: "server_not_configured" }, 500);
    }

    const header = request.headers.get("Authorization") || "";

    if (!header.startsWith("tma ")) {
        return json({ error: "unauthorized" }, 401);
    }

    const auth = await verifyInitData(header.slice(4), env.BOT_TOKEN);

    if (!auth.ok) {
        return json({ error: auth.reason }, 401);
    }

    const bodyText = await request.text();

    if (bodyText.length > MAX_BODY_BYTES) {
        return json({ error: "too_large" }, 413);
    }

    let incoming;

    try {
        incoming = normalizeState(JSON.parse(bodyText).state);
    } catch {
        return json({ error: "bad_request" }, 400);
    }

    if (!withinLimits(incoming)) {
        return json({ error: "too_large" }, 413);
    }

    const key = "u:" + auth.userId;
    const stored = await env.DB.get(key, "json");

    let storedState = emptyState();

    if (stored) {
        try {
            storedState = normalizeState(stored);
        } catch {
            storedState = emptyState();
        }
    }

    const merged = mergeStates(storedState, incoming);

    // Пишем в KV только при реальных изменениях (экономим лимит записей).
    if (stableStringify(merged) !== stableStringify(storedState)) {
        await env.DB.put(key, JSON.stringify(merged));
    }

    return json({ state: merged });
}

// ---------- Проверка подписи Telegram (initData) ----------

async function verifyInitData(initData, botToken) {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");

    if (!hash) return { ok: false, reason: "unauthorized" };

    params.delete("hash");

    const dataCheckString = [...params.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join("\n");

    const encoder = new TextEncoder();

    const secretBase = await crypto.subtle.importKey(
        "raw", encoder.encode("WebAppData"),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );

    const secret = await crypto.subtle.sign(
        "HMAC", secretBase, encoder.encode(botToken)
    );

    const signKey = await crypto.subtle.importKey(
        "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );

    const signature = await crypto.subtle.sign(
        "HMAC", signKey, encoder.encode(dataCheckString)
    );

    const expected = [...new Uint8Array(signature)]
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");

    if (!safeEqual(expected, hash)) return { ok: false, reason: "unauthorized" };

    const authDate = Number(params.get("auth_date"));

    if (!authDate || Date.now() / 1000 - authDate > AUTH_MAX_AGE_SECONDS) {
        return { ok: false, reason: "expired" };
    }

    let user;

    try {
        user = JSON.parse(params.get("user") || "null");
    } catch {
        user = null;
    }

    if (!user || !Number.isSafeInteger(user.id)) {
        return { ok: false, reason: "unauthorized" };
    }

    return { ok: true, userId: user.id };
}

function safeEqual(a, b) {
    if (a.length !== b.length) return false;

    let diff = 0;

    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }

    return diff === 0;
}

// ---------- Состояние и слияние (то же самое делает приложение) ----------

function emptyState() {
    return { version: 1, tasks: [], deleted: {} };
}

function normalizeState(data) {
    if (!data || !Array.isArray(data.tasks)) {
        throw new Error("invalid state");
    }

    const deleted = {};

    if (data.deleted && typeof data.deleted === "object" && !Array.isArray(data.deleted)) {
        for (const [id, at] of Object.entries(data.deleted)) {
            if (typeof at === "string") deleted[id] = at;
        }
    }

    return {
        version: 1,
        deleted,
        tasks: data.tasks
            .filter(task => task && typeof task.id === "string")
            .map(task => ({
                ...task,
                words: Array.isArray(task.words)
                    ? task.words.filter(word => word && typeof word.id === "string")
                    : []
            }))
    };
}

function withinLimits(state) {
    return (
        state.tasks.length <= MAX_TASKS &&
        state.tasks.every(task => task.words.length <= MAX_WORDS_PER_TASK)
    );
}

function itemTime(item) {
    const time = Date.parse(item && (item.updatedAt || item.createdAt));
    return Number.isFinite(time) ? time : 0;
}

function mergeStates(a, b) {
    const deleted = {};

    for (const source of [a, b]) {
        for (const [id, at] of Object.entries(source.deleted || {})) {
            if (!deleted[id] || String(at) > String(deleted[id])) deleted[id] = at;
        }
    }

    const taskMap = new Map();

    for (const source of [a, b]) {
        for (const task of source.tasks || []) {
            if (deleted[task.id]) continue;

            let entry = taskMap.get(task.id);

            if (!entry) {
                entry = { meta: task, words: new Map() };
                taskMap.set(task.id, entry);
            } else if (itemTime(task) >= itemTime(entry.meta)) {
                entry.meta = task;
            }

            for (const word of task.words || []) {
                if (deleted[word.id]) continue;

                const existing = entry.words.get(word.id);

                if (!existing || itemTime(word) >= itemTime(existing)) {
                    entry.words.set(word.id, word);
                }
            }
        }
    }

    const byCreated = (x, y) =>
        String(x.createdAt || "").localeCompare(String(y.createdAt || "")) ||
        String(x.id).localeCompare(String(y.id));

    const tasks = [...taskMap.values()]
        .map(entry => ({
            ...entry.meta,
            words: [...entry.words.values()].sort(byCreated)
        }))
        .sort(byCreated);

    return JSON.parse(JSON.stringify({ version: 1, deleted, tasks }));
}

function stableStringify(value) {
    if (Array.isArray(value)) {
        return "[" + value.map(stableStringify).join(",") + "]";
    }

    if (value && typeof value === "object") {
        return "{" + Object.keys(value).sort().map(key =>
            JSON.stringify(key) + ":" + stableStringify(value[key])
        ).join(",") + "}";
    }

    return JSON.stringify(value);
}

function json(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
        }
    });
}
