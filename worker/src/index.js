import { Limiter } from "./limiter.js";

// Toast to Go: one slot per instance UUID. Media lives as one object per file and moves
// straight between the app and R2 through presigned links, so a push or pull only ever
// transfers the files the other side is missing. The Worker signs links and commits pushes;
// it never parses the media list, since the free plan allows about 10ms of CPU per request.
//
// Slot layout:
//   <id>/db                 database zip, custom metadata { token }
//   <id>/index              media list, custom metadata { token, total }
//   <id>/m/<subdir>/<file>  one object per media file
//   staging/<id>/<token>    database of a push that hasn't committed yet, outside the slot so
//                           one bucket lifecycle rule can clear the ones nobody comes back to

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MEDIA_RE = /^(cards|pages)\/(images|audio)\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_DB_BYTES = 512 * 1024 * 1024;
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_SIGN_BATCH = 100;
const MAX_DELETE_BATCH = 1000;
const URL_TTL_SECS = 3600;
const TOKEN_TTL_SECS = 2 * 3600;

const stagingKeyOf = (id, token) => `staging/${id}/${token}`;

const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });

const err = (status, message) => json({ error: message }, status);

const tooMany = (message = "Too many requests. Try again in a minute.", retryAfter = 60) =>
    new Response(JSON.stringify({ error: message }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": String(retryAfter) },
    });

export default {
    async fetch(request, env) {
        const { pathname } = new URL(request.url);
        const seg = pathname.split("/").filter(Boolean); // ["p", uuid, action]

        if (seg[0] !== "p" || !seg[1]) return err(404, "Not found");

        // Key validation must stay first: it's what stops the bucket being open storage.
        const id = seg[1];
        if (!UUID_RE.test(id)) return err(400, "Malformed ID");

        const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
        const action = seg[2] ?? "";

        // Signing gets its own budget, since a cold sync asks for links in many small batches
        const limiter = action === "sign" ? env.SIGN_LIMIT : env.IP_LIMIT;
        if (!(await limiter.limit({ key: ip })).success) return tooMany();

        const signer = new Signer(env);

        if (seg.length === 2 && request.method === "HEAD") return handleHead(env, id);
        if (seg.length !== 3 || request.method !== "POST") return err(404, "Not found");

        switch (action) {
            case "push":
                return handlePush(request, env, signer, id, ip);
            case "sign":
                return handleSign(request, signer, id);
            case "commit":
                return handleCommit(request, env, signer, id);
            case "pull":
                return handlePull(env, signer, id);
            default:
                return err(404, "Not found");
        }
    },
};

async function readJson(request) {
    try {
        return await request.json();
    } catch {
        return null;
    }
}

async function handleHead(env, id) {
    const head = await env.PACKAGES.head(`${id}/index`);
    if (!head) return new Response(null, { status: 404 });
    const headers = {
        "x-package-size": String(Number(head.customMetadata?.total ?? 0)),
        "x-package-uploaded": head.uploaded.toISOString(),
    };
    // Pushed by older apps these are missing, and the app then skips the early checks
    if (head.customMetadata?.date) headers["x-package-date"] = head.customMetadata.date;
    if (head.customMetadata?.version) headers["x-package-version"] = head.customMetadata.version;
    return new Response(null, { status: 200, headers });
}

async function handlePush(request, env, signer, id, ip) {
    const soft = await env.UPLOAD_IP_LIMIT.limit({ key: ip });
    if (!soft.success) return tooMany();

    // Only a new slot claims storage out of nothing, so repeat pushes skip the hourly quota
    const index = await env.PACKAGES.head(`${id}/index`);
    if (!index) {
        const stub = env.LIMITER.get(env.LIMITER.idFromName("global"));
        const verdict = await stub.fetch("https://limiter/check", {
            method: "POST",
            body: JSON.stringify({ ip, slot: id, fresh: true }),
        });
        const v = await verdict.json();
        if (!v.ok) {
            return v.reason === "quota"
                ? tooMany("Your network has set up too many new Toast to Go IDs today. Try again tomorrow.", 86400)
                : tooMany();
        }
    }

    await sweepStaging(env, id);
    const token = await signer.token(id);
    return json({
        token,
        db_url: await signer.presign("PUT", stagingKeyOf(id, token)),
        index_url: index ? await signer.presign("GET", `${id}/index`) : null,
    });
}

// Pushes that never committed leave their database in staging, so expired ones go when the slot pushes again
async function sweepStaging(env, id) {
    const now = Date.now() / 1000;
    const listed = await env.PACKAGES.list({ prefix: stagingKeyOf(id, ""), limit: 100 });
    const stale = listed.objects
        .map((o) => o.key)
        .filter((key) => Number(key.slice(key.lastIndexOf("/") + 1).split(".")[0]) < now);
    if (stale.length) await env.PACKAGES.delete(stale);
}

async function handleSign(request, signer, id) {
    const body = await readJson(request);

    // The database link is signed with its size, so the upload can't grow past the cap
    if (body?.op === "db") {
        if (!(await signer.checkToken(id, body.token))) return err(403, "Push expired. Try again.");
        if (!Number.isInteger(body.size) || body.size < 0) return err(400, "Malformed size");
        if (body.size > MAX_DB_BYTES) return err(413, "Your database is too large to push.");
        return json({ url: await signer.presign("PUT", stagingKeyOf(id, body.token), body.size) });
    }

    const files = body?.files;
    if (!Array.isArray(files) || files.length === 0 || files.length > MAX_SIGN_BATCH) {
        return err(400, "Malformed sign request");
    }

    if (body.op === "put") {
        if (!(await signer.checkToken(id, body.token))) return err(403, "Push expired. Try again.");
        const ok = files.every(
            (f) => typeof f?.p === "string" && MEDIA_RE.test(f.p) &&
                Number.isInteger(f.s) && f.s >= 0 && f.s <= MAX_FILE_BYTES
        );
        if (!ok) return err(400, "Malformed file list");
        const urls = [];
        for (const f of files) urls.push(await signer.presign("PUT", `${id}/m/${f.p}`, f.s));
        return json({ urls });
    }

    if (body.op === "get") {
        if (!files.every((p) => typeof p === "string" && MEDIA_RE.test(p))) {
            return err(400, "Malformed file list");
        }
        const urls = [];
        for (const p of files) urls.push(await signer.presign("GET", `${id}/m/${p}`));
        return json({ urls });
    }

    return err(400, "Malformed sign request");
}

async function handleCommit(request, env, signer, id) {
    const body = await readJson(request);
    if (!body || !(await signer.checkToken(id, body.token))) return err(403, "Push expired. Try again.");
    const { token, index, deleted, total, base, date, version } = body;
    if (typeof index !== "string" || index.length > MAX_INDEX_BYTES) return err(400, "Malformed index");
    if (!Array.isArray(deleted) || !deleted.every((p) => typeof p === "string" && MEDIA_RE.test(p))) {
        return err(400, "Malformed delete list");
    }
    if (!Number.isInteger(total) || total < 0) return err(400, "Malformed total");
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return err(400, "Malformed date");
    if (version !== undefined && !/^\d{1,4}\.\d{1,4}\.\d{1,4}(-beta\.\d{1,4})?$/.test(version)) return err(400, "Malformed version");

    const stagingKey = stagingKeyOf(id, token);
    // A push that committed after this one began would have its media deleted by this list, so this one starts over.
    // Older apps don't send base and skip the check.
    if (base !== undefined) {
        const current = (await env.PACKAGES.head(`${id}/index`))?.customMetadata?.token ?? null;
        if (current !== base) {
            await env.PACKAGES.delete(stagingKey);
            return err(409, "Another device pushed to this ID at the same time. Try again.");
        }
    }
    const staged = await env.PACKAGES.get(stagingKey);
    if (!staged) return err(409, "The push didn't finish uploading. Try again.");
    if (staged.size > MAX_DB_BYTES) {
        await env.PACKAGES.delete(stagingKey);
        return err(413, "Your database is too large to push.");
    }

    // Database first and index last, so a pull that lands between the two sees mismatched
    // tokens and simply asks again
    await env.PACKAGES.put(`${id}/db`, staged.body, { customMetadata: { token } });
    const meta = { token, total: String(total) };
    if (date) meta.date = date;
    if (version) meta.version = version;
    // Tried again once, since a new database beside an old list can't be pulled until the next push
    const putIndex = () => env.PACKAGES.put(`${id}/index`, index, { customMetadata: meta });
    await putIndex().catch(putIndex);

    const keys = deleted.map((p) => `${id}/m/${p}`);
    keys.push(stagingKey, `${id}/media-id`, id);
    for (let i = 0; i < keys.length; i += MAX_DELETE_BATCH) {
        await env.PACKAGES.delete(keys.slice(i, i + MAX_DELETE_BATCH));
    }
    return json({});
}

async function handlePull(env, signer, id) {
    const index = await env.PACKAGES.head(`${id}/index`);
    if (!index) return err(404, "No data was found at that ID.");
    return json({
        db_url: await signer.presign("GET", `${id}/db`),
        index_url: await signer.presign("GET", `${id}/index`),
    });
}

// SigV4 query presigning for R2's S3 endpoint, deriving the key once per request

const enc = (s) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

const utf8 = (s) => new TextEncoder().encode(s);

async function hmacRaw(key, data) {
    const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return crypto.subtle.sign("HMAC", k, utf8(data));
}

class Signer {
    constructor(env) {
        this.env = env;
        this.host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
        this.cached = null;
    }

    async scope() {
        const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
        const date = amzDate.slice(0, 8);
        if (this.cached?.date !== date) {
            let key = utf8(`AWS4${this.env.R2_SECRET_ACCESS_KEY}`);
            for (const part of [date, "auto", "s3", "aws4_request"]) key = await hmacRaw(key, part);
            const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
            this.cached = { date, cryptoKey };
        }
        return { amzDate, date, cryptoKey: this.cached.cryptoKey };
    }

    async presign(method, key, contentLength) {
        const { amzDate, date, cryptoKey } = await this.scope();
        const scope = `${date}/auto/s3/aws4_request`;
        const path = `/${this.env.R2_BUCKET}/${key.split("/").map(enc).join("/")}`;
        const signedHeaders = contentLength === undefined ? "host" : "content-length;host";
        const params = {
            "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
            "X-Amz-Credential": `${this.env.R2_ACCESS_KEY_ID}/${scope}`,
            "X-Amz-Date": amzDate,
            "X-Amz-Expires": String(URL_TTL_SECS),
            "X-Amz-SignedHeaders": signedHeaders,
        };
        const query = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join("&");
        const headers = contentLength === undefined
            ? `host:${this.host}\n`
            : `content-length:${contentLength}\nhost:${this.host}\n`;
        const canonical = [method, path, query, headers, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
        const digest = hex(await crypto.subtle.digest("SHA-256", utf8(canonical)));
        const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, digest].join("\n");
        const sig = hex(await crypto.subtle.sign("HMAC", cryptoKey, utf8(toSign)));
        return `https://${this.host}${path}?${query}&X-Amz-Signature=${sig}`;
    }

    // Binds signing and commit to one rate-limited push without storing anything
    // A random part keeps two pushes in the same second from sharing one staging upload
    async token(id) {
        const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECS;
        const nonce = hex(crypto.getRandomValues(new Uint8Array(8)));
        return `${exp}.${nonce}.${await this.mac(`${id}.${exp}.${nonce}`)}`;
    }

    async checkToken(id, token) {
        if (typeof token !== "string") return false;
        const [exp, nonce, mac] = token.split(".");
        if (!exp || !nonce || !mac || Number(exp) < Date.now() / 1000) return false;
        const want = await this.mac(`${id}.${exp}.${nonce}`);
        if (want.length !== mac.length) return false;
        let diff = 0;
        for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ mac.charCodeAt(i);
        return diff === 0;
    }

    async mac(data) {
        return hex(await hmacRaw(utf8(`${this.env.R2_SECRET_ACCESS_KEY}:push-token`), data));
    }
}

export { Limiter };
