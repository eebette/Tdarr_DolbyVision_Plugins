"use strict";

(function () {

    Object.defineProperty(exports, "__esModule", { value: true });
    exports.plugin = exports.details = void 0;

    /**
     * Remove file(s) Radarr/Sonarr holds for movie/episode(s) of original library file.
     *
     * For flow branch that builds no new file for that arr instance (e.g. source
     * replaced by release without Dolby Vision): file built from earlier release
     * would stay in its library, nothing else removes it.
     *
     * Movie/series from [tmdbid-N]/[tvdbid-N] tag in original file name, episodes
     * from arr's own parse of that name. Arr deletes file and its record.
     */

    const path = require("path");
    const http = require("http");
    const https = require("https");

    // First [tvdbid-N]/[tmdbid-N] tag found across the given names, as a number.
    function idTag(re, ...names) {
        for (const n of names) {
            const m = re.exec(n || "");
            if (m) return Number(m[1]);
        }
        return null;
    }

    function log(jobLog, msg) {
        jobLog(msg);
        console.log(msg);
    }

    // Minimal JSON HTTP client on node built-ins; no dependency on Tdarr's bundled axios.
    function httpJson(method, url, headers, body, timeoutMs = 60000) {
        return new Promise((resolve, reject) => {
            const u = new URL(url);
            const mod = u.protocol === "https:" ? https : http;
            const payload = body === undefined ? null : JSON.stringify(body);
            const req = mod.request(
                {
                    method,
                    hostname: u.hostname,
                    port: u.port || (u.protocol === "https:" ? 443 : 80),
                    path: u.pathname + u.search,
                    headers: {
                        Accept: "application/json",
                        ...headers,
                        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
                    },
                    timeout: timeoutMs,
                },
                (res) => {
                    let data = "";
                    res.setEncoding("utf8");
                    res.on("data", (chunk) => { data += chunk; });
                    res.on("end", () => {
                        let parsed = null;
                        if (data) {
                            try { parsed = JSON.parse(data); } catch (_) { parsed = data; }
                        }
                        if (res.statusCode < 200 || res.statusCode >= 300) {
                            const detail = typeof parsed === "string" ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300);
                            return reject(new Error(`${method} ${u.pathname} -> HTTP ${res.statusCode}: ${detail}`));
                        }
                        resolve(parsed);
                    });
                }
            );
            req.on("timeout", () => req.destroy(new Error(`${method} ${u.pathname} timed out after ${timeoutMs} ms`)));
            req.on("error", reject);
            if (payload) req.write(payload);
            req.end();
        });
    }

    const details = () => ({
        name: "Remove File from Radarr/Sonarr",
        description:
            "Deletes the file(s) the Radarr/Sonarr instance holds for the movie or episode(s) of the original library "
            + "file. Use on a branch that builds no new file for that instance, so a file built from an earlier "
            + "release does not stay behind. Nothing held, or title unknown to the instance: continues without change.",
        style: { borderColor: "red" },
        tags: "arr,radarr,sonarr,delete",
        isStartPlugin: false,
        pType: "",
        requiresVersion: "2.11.01",
        sidebarPosition: 9,
        icon: "faTrash",
        inputs: [
            {
                label: "Arr",
                name: "arr",
                tooltip: "Radarr or Sonarr",
                inputType: "string",
                defaultValue: "radarr",
                inputUI: { type: "dropdown", options: ["radarr", "sonarr"] },
            },
            {
                label: "Arr API Key",
                name: "arr_api_key",
                tooltip: "API key of the arr instance whose file is removed.",
                inputType: "string",
                defaultValue: "",
                inputUI: { type: "text" },
            },
            {
                label: "Arr Host",
                name: "arr_host",
                tooltip: "Base URL of the arr instance, e.g. http://192.168.1.1:7878. Every file this instance holds for the title's movie/episode(s) is deleted: never point it at the instance that owns the original file.",
                inputType: "string",
                defaultValue: "http://192.168.1.1:7878",
                inputUI: { type: "text" },
            },
        ],
        outputs: [{ number: 1, tooltip: "Continue" }],
    });
    exports.details = details;

    const plugin = async (args) => {
        const lib = require("../../../../../methods/lib")();
        args.inputs = lib.loadDefaultValues(args.inputs, details);

        const jobLog = args.jobLog;
        log(jobLog, "=== Arr Remove File Start ===");

        const arr = String(args.inputs.arr || "").trim().toLowerCase();
        if (arr !== "radarr" && arr !== "sonarr") throw new Error(`Unsupported arr '${arr}'`);
        const hostRaw = String(args.inputs.arr_host || "").trim();
        const host = hostRaw.endsWith("/") ? hostRaw.slice(0, -1) : hostRaw;
        if (!host) throw new Error("Arr Host is empty");
        const apiKey = String(args.inputs.arr_api_key || "").trim();
        if (!apiKey) throw new Error("Arr API Key is empty");
        const headers = { "X-Api-Key": apiKey };

        const name = path.basename(String(args.originalLibraryFile?._id || args.inputFileObj._id));
        log(jobLog, `🔗 ${arr} at ${host} | ${name}`);

        // file id -> path, as arr reports it
        const held = new Map();
        if (arr === "sonarr") {
            const tvdbId = idTag(/\[tvdbid-(\d+)\]/i, name);
            if (!tvdbId) throw new Error(`No [tvdbid-N] tag in "${name}"`);
            const series = await httpJson("GET", `${host}/api/v3/series?tvdbId=${tvdbId}`, headers);
            const s = Array.isArray(series) ? series[0] : null;
            if (s?.id) {
                const parsed = await httpJson("GET", `${host}/api/v3/parse?title=${encodeURIComponent(name)}`, headers);
                const pi = parsed?.parsedEpisodeInfo || {};
                const season = pi.seasonNumber;
                const numbers = pi.episodeNumbers || [];
                if (season === undefined || season === null || !numbers.length) {
                    throw new Error(`sonarr could not parse season/episode from "${name}"`);
                }
                const eps = await httpJson("GET", `${host}/api/v3/episode?seriesId=${s.id}&seasonNumber=${season}&includeEpisodeFile=true`, headers);
                for (const e of eps || []) {
                    if (numbers.includes(e.episodeNumber) && e.episodeFileId > 0) held.set(e.episodeFileId, e.episodeFile?.path || "");
                }
            } else {
                log(jobLog, `ℹ sonarr has no series with tvdbId ${tvdbId}`);
            }
        } else {
            const tmdbId = idTag(/\[tmdbid-(\d+)\]/i, name);
            if (!tmdbId) throw new Error(`No [tmdbid-N] tag in "${name}"`);
            const movies = await httpJson("GET", `${host}/api/v3/movie?tmdbId=${tmdbId}`, headers);
            const m = Array.isArray(movies) ? movies[0] : null;
            if (m?.movieFile?.id) held.set(m.movieFile.id, m.movieFile.path || "");
            if (!m?.id) log(jobLog, `ℹ radarr has no movie with tmdbId ${tmdbId}`);
        }

        const resource = arr === "sonarr" ? "episodefile" : "moviefile";
        for (const [id, filePath] of held) {
            await httpJson("DELETE", `${host}/api/v3/${resource}/${id}`, headers);
            log(jobLog, `🗑 Removed: ${filePath || `${resource} ${id}`}`);
        }
        if (!held.size) log(jobLog, "✅ Nothing held, nothing removed");
        log(jobLog, "=== Arr Remove File End ===");

        return {
            outputFileObj: args.inputFileObj,
            outputNumber: 1,
            variables: args.variables,
        };
    };

    exports.plugin = plugin;

})();
