import { env } from "../../config.js";
import { resolveRedirectingURL } from "../url.js";

const cachedID = {
    version: '',
    id: ''
}

const findInScripts = async (html) => {
    const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/[^"]+)"/g)];

    // client_id is usually in one of the last scripts
    for (const [, url] of scripts.reverse()) {
        const script = await fetch(url).then(r => r.text()).catch(() => {});
        const id = script?.match(/client_id\s*:\s*"([A-Za-z0-9]{32})"/)?.[1];
        if (id) return id;
    }
}

async function findClientID() {
    try {
        const sc = await fetch('https://soundcloud.com/').then(r => r.text());

        // this id expires independently of the web app's version,
        // so it must never be cached
        const hydratedID = sc.match(/"hydratable"\s*:\s*"apiClient"\s*,\s*"data"\s*:\s*\{\s*"id"\s*:\s*"([^"]+)"/)?.[1];
        if (hydratedID) return hydratedID;

        const scVersion = sc.match(/window\.__sc_version\s*=\s*"([0-9]+)"/)?.[1];
        if (scVersion && cachedID.id && cachedID.version === scVersion) {
            return cachedID.id;
        }

        const clientid = await findInScripts(sc);
        if (clientid) {
            cachedID.version = scVersion;
            cachedID.id = clientid;
        }

        return clientid;
    } catch {}
}

const getBitrate = (entry) => Number(entry.preset.match(/_(\d+)k$/)?.[1]) || 0;

const findBestForPreset = (transcodings, preset) => {
    return transcodings
        .filter(entry =>
            entry?.url
            && !entry.snipped
            && !entry.format?.protocol?.includes('encrypted')
            && entry.preset?.startsWith(`${preset}_`)
        )
        .sort((a, b) =>
            getBitrate(b) - getBitrate(a)
            || (b.format?.protocol === 'progressive') - (a.format?.protocol === 'progressive')
        )[0];
}

// soundcloud is replacing mp3 & opus with aac, so older
// formats may be missing, or listed but no longer available
const getCandidates = (transcodings, preferredFormat) => {
    const presets = preferredFormat === "mp3"
                    ? ["mp3", "aac", "opus"]
                    : ["aac", "opus", "mp3"];

    return presets
        .map(preset => ({
            // aac is always served in an mp4 container
            bestAudio: preset === "aac" ? "m4a" : preset,
            stream: findBestForPreset(transcodings, preset),
        }))
        .filter(({ stream }) => stream);
}

const getFileURL = async (stream, clientId, trackAuthorization) => {
    try {
        const url = new URL(stream.url);
        url.searchParams.set("client_id", clientId);
        url.searchParams.set("track_authorization", trackAuthorization);

        const response = await fetch(url);
        if (!response.ok) return;

        return new URL((await response.json()).url);
    } catch {}
}

export default async function(obj) {
    const clientId = await findClientID();
    if (!clientId) return { error: "fetch.fail" };

    let link;

    if (obj.shortLink) {
        obj = {
            ...obj,
            ...await resolveRedirectingURL(
                `https://on.soundcloud.com/${obj.shortLink}`
            )
        }
    }

    if (obj.author && obj.song) {
        link = `https://soundcloud.com/${obj.author}/${obj.song}`;
        if (obj.accessKey) {
            link += `/s-${obj.accessKey}`;
        }
    }

    if (!link && obj.shortLink) return { error: "fetch.short_link" };
    if (!link) return { error: "link.unsupported" };

    const resolveURL = new URL("https://api-v2.soundcloud.com/resolve");
    resolveURL.searchParams.set("url", link);
    resolveURL.searchParams.set("client_id", clientId);

    const json = await fetch(resolveURL).then(r => r.json()).catch(() => {});
    if (!json) return { error: "fetch.fail" };

    if (json.duration > env.durationLimit * 1000) {
        return { error: "content.too_long" };
    }

    if (json.policy === "BLOCK") {
        return { error: "content.region" };
    }

    if (json.policy === "SNIP") {
        return { error: "content.paid" };
    }

    if (!json.media?.transcodings?.length) {
        return { error: "fetch.empty" };
    }

    let file, bestAudio, isHLS;
    for (const candidate of getCandidates(json.media.transcodings, obj.format)) {
        file = await getFileURL(candidate.stream, clientId, json.track_authorization);

        if (file) {
            bestAudio = candidate.bestAudio;
            isHLS = candidate.stream.format?.protocol === "hls"
                    || file.pathname.endsWith(".m3u8");
            break;
        }
    }

    if (!file) return { error: "fetch.empty" };

    const artist = json.user?.username?.trim();
    const fileMetadata = {
        title: json.title?.trim(),
        album: json.publisher_metadata?.album_title?.trim(),
        artist,
        album_artist: artist,
        composer: json.publisher_metadata?.writer_composer?.trim(),
        genre: json.genre?.trim(),
        date: json.display_date?.trim().slice(0, 10),
        copyright: json.license?.trim(),
    }

    let cover;
    if (json.artwork_url) {
        const coverUrl = json.artwork_url.replace(/-large/, "-t1080x1080");
        const testCover = await fetch(coverUrl)
            .then(r => r.status === 200)
            .catch(() => {});

        if (testCover) {
            cover = coverUrl;
        }
    }

    return {
        urls: file.toString(),
        cover,
        filenameAttributes: {
            service: "soundcloud",
            id: json.id,
            ...fileMetadata
        },
        bestAudio,
        duration: json.duration / 1000,
        fileMetadata,
        isHLS,
    }
}
