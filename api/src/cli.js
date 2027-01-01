#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { pipeline } from "node:stream/promises";

const usage = `usage: cobalt [options] <link> [more links...]

options:
  -f, --format <format>    audio format: best, mp3, ogg, wav, opus (default: best)
  -b, --bitrate <kbps>     bitrate of converted audio: 320, 256, 128, 96, 64, 8 (default: 320)
  -a, --audio              download only the audio of a video
  -q, --quality <quality>  video quality: max, 2160, 1440, 1080, 720, ... (default: 1080)
  -o, --output <folder>    where to save files (default: ~/Downloads)
  -h, --help               show this message

links that contain "?" or "&" have to be wrapped in quotes.`;

const die = (message) => {
    console.error(message);
    process.exit(1);
}

const parseCLI = () => {
    try {
        return parseArgs({
            allowPositionals: true,
            options: {
                format: { type: "string", short: "f", default: "best" },
                bitrate: { type: "string", short: "b", default: "320" },
                audio: { type: "boolean", short: "a", default: false },
                quality: { type: "string", short: "q", default: "1080" },
                output: { type: "string", short: "o", default: path.join(os.homedir(), "Downloads") },
                help: { type: "boolean", short: "h", default: false },
            }
        });
    } catch (e) {
        die(`${e.message}\n\n${usage}`);
    }
}

const { values: options, positionals: links } = parseCLI();

if (options.help) {
    console.log(usage);
    process.exit();
}

if (!links.length) die(usage);

const outputDir = path.resolve(options.output);

// the api expects to be started from its own directory, and reads its
// config on import, so everything below has to happen before that
const apiRoot = fileURLToPath(new URL("..", import.meta.url));
process.chdir(apiRoot);

const { default: dotenv } = await import("dotenv");
dotenv.config({ quiet: true });

// these only make sense for a server
for (const key of ["API_REDIS_URL", "API_INSTANCE_COUNT", "API_ENV_FILE", "FORCE_LOCAL_PROCESSING"]) {
    delete process.env[key];
}
process.env.API_URL = "http://127.0.0.1/";
process.env.DURATION_LIMIT = String(60 * 60 * 24 * 7);

const { default: ffmpeg } = await import("ffmpeg-static");
if (!ffmpeg || !fs.existsSync(ffmpeg)) {
    die("ffmpeg is missing. run `pnpm install` in the cobalt folder and try again.");
}

const { Agent, EnvHttpProxyAgent, setGlobalDispatcher } = await import("undici");
const { env, genericUserAgent } = await import("./config.js");
const { default: match } = await import("./processing/match.js");
const { extract } = await import("./processing/url.js");
const { normalizeRequest } = await import("./processing/request.js");
const { setupTunnelHandler } = await import("./core/itunnel.js");
const { randomizeCiphers } = await import("./misc/randomize-ciphers.js");
const { verifyStream } = await import("./stream/manage.js");
const { default: stream } = await import("./stream/stream.js");
const { sanitizeString } = await import("./processing/create-filename.js");
const { createProgress, formatSize, formatTime } = await import("./misc/cli-progress.js");

const loadErrors = () => {
    try {
        return JSON.parse(
            fs.readFileSync(path.join(apiRoot, "../web/i18n/en/error/api.json"), "utf8")
        );
    } catch {
        return {};
    }
}

const describeError = ({ code, context } = {}) => {
    const text = loadErrors()[code?.replace(/^error\.api\./, "")];
    if (!text) return code ?? "unknown error";

    return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => context?.[key] ?? key);
}

let activeStream;

// serves the same purpose as /tunnel in the api, but only for this process
const startTunnel = async () => {
    const server = http.createServer(async (req, res) => {
        // the stream module relies on these helpers from express
        res.status = (code) => (res.statusCode = code, res);
        res.sendStatus = (code) => res.status(code).end();

        const query = new URL(req.url, env.apiURL).searchParams;
        const info = await verifyStream(
            ...["id", "sig", "exp", "sec", "iv"].map(key => query.get(key) ?? "")
        );

        if (!info?.service) {
            return res.sendStatus(info?.status ?? 500);
        }

        activeStream = info;
        return stream(res, info);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    env.apiURL = `http://127.0.0.1:${server.address().port}/`;
}

const estimateSize = (headers) => {
    if (headers["content-length"]) return Number(headers["content-length"]);

    const { type, duration, audioCopy, audioFormat, audioBitrate } = activeStream;
    if (type === "audio" && duration && !audioCopy) {
        const bitrate = audioFormat === "wav" ? 1411.2 : audioBitrate;
        return duration * bitrate * 1000 / 8;
    }

    // the api adds 10% on top of the size of original files.
    // its estimates for gifs are too far off to be useful
    const estimate = Number(headers["estimated-content-length"]);
    if (estimate > 0 && type !== "gif") return estimate / 1.1;
}

const open = async (url) => {
    if (new URL(url).origin === new URL(env.apiURL).origin) {
        // node:http never goes through a proxy, unlike fetch
        const [ response ] = await once(http.get(url), "response");
        return {
            ok: response.statusCode === 200,
            total: estimateSize(response.headers),
            body: response
        };
    }

    const response = await fetch(url, { headers: { "user-agent": genericUserAgent } });
    return {
        ok: response.ok,
        total: Number(response.headers.get("content-length")),
        body: response.body
    };
}

const findFreePath = (filename) => {
    const { name, ext } = path.parse(filename);

    let result = path.join(outputDir, filename);
    for (let i = 1; fs.existsSync(result); i++) {
        result = path.join(outputDir, `${name} (${i})${ext}`);
    }

    return result;
}

let progress;
const partialFiles = new Set();
const removePartialFiles = () => {
    for (const file of partialFiles) {
        fs.rmSync(file, { force: true });
    }
    partialFiles.clear();
}

const finalizeArgs = {
    ".m4a": ["-movflags", "+faststart", "-f", "ipod"],
    // many portable players can't read id3v2.4, which is ffmpeg's default
    ".mp3": ["-id3v2_version", "3", "-f", "mp3"],
    ".wav": ["-f", "wav"],
}

// files are streamed by ffmpeg, so it can't go back to fill in the duration
// and index in their headers. computers don't mind, but simple devices often
// refuse to play such files, so they're rewritten (without re-encoding)
const finalize = async (input, output, args) => {
    const ffmpegProcess = spawn(
        ffmpeg,
        ["-v", "error", "-y", "-i", input, "-map", "0", "-c", "copy", ...args, output],
        { stdio: "ignore" }
    );

    const [ code ] = await once(ffmpegProcess, "close");
    return code === 0;
}

const save = async (url, filename) => {
    const target = findFreePath(sanitizeString(filename));
    const startTime = Date.now();
    const { ok, body, total } = await open(url);
    if (!ok) throw "the download couldn't be started. try again!";

    let size = 0;
    progress = createProgress(path.basename(target), total);
    const showProgress = async function* (source) {
        for await (const chunk of source) {
            size += chunk.length;
            progress.add(chunk.length);
            yield chunk;
        }
    }

    const partialFile = `${target}.part`;
    const finalizedFile = `${target}.final.part`;
    partialFiles.add(partialFile).add(finalizedFile);

    const args = finalizeArgs[path.extname(target)];
    let finalized;
    try {
        await pipeline(body, showProgress, fs.createWriteStream(partialFile));
        if (size === 0) throw "the downloaded file is empty. try again!";

        finalized = args && await finalize(partialFile, finalizedFile, args);
        const source = finalized ? finalizedFile : partialFile;
        size = fs.statSync(source).size;
        fs.renameSync(source, target);
    } finally {
        removePartialFiles();
        progress.stop();
    }

    if (args && !finalized) {
        console.error("couldn't finalize the file, so it may not play on some devices.");
    }

    const time = formatTime((Date.now() - startTime) / 1000);
    console.log(`✓ saved ${target} (${formatSize(size)} in ${time})`);
}

const download = async (link) => {
    const request = await normalizeRequest({
        url: link,
        audioFormat: options.format,
        audioBitrate: options.bitrate,
        videoQuality: options.quality,
        downloadMode: options.audio ? "audio" : "auto",
        alwaysProxy: true,
    });

    if (!request.success) {
        const field = request.error?.issues?.[0]?.path?.[0];
        const flag = { audioFormat: "--format", audioBitrate: "--bitrate", videoQuality: "--quality" }[field];
        throw flag ? `unknown value for ${flag}. see cobalt --help` : "this doesn't look like a link.";
    }

    const parsed = extract(request.data.url);
    if (parsed.error) {
        throw describeError({ code: parsed.error, context: parsed.context });
    }

    const { body } = await match({ ...parsed, params: request.data, authType: "none" });

    switch (body.status) {
        case "tunnel":
        case "redirect":
            return save(body.url, body.filename);

        case "picker":
            for (const [ i, item ] of body.picker.entries()) {
                const ext = { photo: "jpg", gif: "gif" }[item.type] ?? "mp4";
                await save(item.url, `${parsed.host}_${Object.values(parsed.patternMatch).join("_")}_${i + 1}.${ext}`);
            }
            return;

        default:
            throw describeError(body.error);
    }
}

process.on("SIGINT", () => {
    progress?.stop();
    removePartialFiles();
    process.exit(130);
});

try {
    fs.mkdirSync(outputDir, { recursive: true });
} catch (e) {
    die(`can't use ${outputDir}: ${e.message}`);
}

// the proxy agent prints a warning when created, so avoid it if possible
const usesProxy = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].some(key => process.env[key]);
setGlobalDispatcher(usesProxy ? new EnvHttpProxyAgent() : new Agent());
randomizeCiphers();

if (env.cookiePath) {
    const Cookies = await import("./processing/cookie/manager.js");
    await Cookies.setup(env.cookiePath);
}

await once(setupTunnelHandler({ quiet: true }), "listening");
await startTunnel();

let failed = false;
for (const link of links) {
    try {
        await download(link);
    } catch (e) {
        failed = true;
        console.error(`${link}: ${e?.message ?? e}`);
    }
}

process.exit(Number(failed));
