"use strict";

(function () {

    Object.defineProperty(exports, "__esModule", {value: true});
    exports.plugin = exports.details = void 0;

    /**
     * Final MP4Box DV8.1 Remux Plugin (Async Spawn)
     * - Reads audio.exports + subtitles.exports metadata
     * - Uses metadata to assign clean names + conversion indicators
     */

    const fs = require("fs");
    const path = require("path");
    const {spawn} = require("child_process");

    // Log helper (mirrors console + job log)
    function log(jobLog, msg) {
        jobLog(msg);
        console.log(msg);
    }

    // Resolve inputs that may be wrapped in {{{ }}} to reference args.* values
    function resolveInput(value, args) {
        if (typeof value !== "string") return value;
        const match = value.match(/^\{\{\{\s*(.+?)\s*\}\}\}$/);
        if (!match) return value;

        const baseExpr = match[1].trim();
        const attempts = [baseExpr];

        // Support both args.variables.user.* (old) and args.variables.* (new)
        const userPrefixes = ["args.variables.user.", "variables.user."];
        userPrefixes.forEach((prefix) => {
            if (baseExpr.startsWith(prefix)) {
                attempts.push(baseExpr.replace(prefix, prefix.replace(".user", "")));
            }
        });

        for (const expr of attempts) {
            try {
                const fn = new Function("args", `return ${expr};`);
                const resolved = fn(args);
                if (resolved !== undefined && resolved !== null) return resolved;
            } catch (err) {
                console.warn(`Failed to resolve placeholder ${value} with expr "${expr}": ${err.message}`);
            }
        }

        // Unresolved placeholders should not propagate as literal "{{{...}}}"
        return "";
    }

    // Safely format MP4Box name flag (pass raw spaces; spawn bypasses shell)
    function formatNameFlag(title, suffix = "") {
        if (!title) return "";
        const raw = `${title}${suffix}`.replace(/"/g, "");
        return `:name=${raw}`;
    }

    // Build a sensible audio title when none was supplied in the manifest
    function buildAudioTitle(title, lang, codec) {
        const cleaned = (title || "").trim();
        if (cleaned) return cleaned;

        const langPart = (lang || "").trim();
        const prettyLang = langPart ? langPart.toUpperCase() : "Audio";
        const labelMap = {
            eac3: "Dolby Digital Plus",
            ac3: "Dolby Digital",
            truehd: "TrueHD",
            dts: "DTS",
            flac: "FLAC",
            aac: "AAC"
        };
        const codecLabel = labelMap[(codec || "").toLowerCase()] || (codec ? codec.toUpperCase() : "");
        return codecLabel ? `${prettyLang} - ${codecLabel}` : prettyLang;
    }

    // MP4Box invocation: configured command (e.g. container, split on whitespace)
    // wins over local binary path
    function resolveMp4box(command, binPath) {
        const parts = (command || "").toString().trim().split(/\s+/).filter(Boolean);
        if (parts.length > 0) return {program: parts[0], prefixArgs: parts.slice(1)};
        return {program: binPath, prefixArgs: []};
    }

    function runMP4Box(mp4boxPath, args) {
        const libPathPrefix = "/home/Tdarr/opt/gpac/usr/lib";
        const env = {
            ...process.env,
            LD_LIBRARY_PATH: `${libPathPrefix}:${process.env.LD_LIBRARY_PATH || ""}`
        };
        return new Promise((resolve, reject) => {
            const child = spawn(mp4boxPath, args, {stdio: "pipe", env});
            const stderrLines = [];

            child.on("error", (err) => {
                reject(new Error(`Failed to start MP4Box (${mp4boxPath}): ${err.message}`));
            });

            child.stdout.on("data", (data) => {
                console.log(`[MP4Box] ${data.toString().trim()}`);
            });

            child.stderr.on("data", (data) => {
                const output = data.toString().trim();
                if (output) {
                    console.log(`[MP4Box] ${output}`);
                    stderrLines.push(output);
                }
            });

            child.on("close", (code) => {
                if (code === 0) return resolve();
                // stderr tail into the error: job log shows why, not only the code
                reject(new Error(`MP4Box exited with code ${code}\n${stderrLines.slice(-20).join("\n")}`));
            });
        });
    }

    // Track kind (DASH role scheme): ffmpeg and ffprobe read it as the "forced"
    // disposition. MP4Box has no "forced" import option.
    const FORCED_KIND = "urn:mpeg:dash:role:2011=forced-subtitle";

    // Read chapters from the source container via ffprobe. Returns [{start, title}].
    function readChapters(inputPath) {
        return new Promise((resolve, reject) => {
            const child = spawn("ffprobe", ["-v", "error", "-show_chapters", "-of", "json", inputPath], {stdio: "pipe"});
            let stdout = "";
            let stderr = "";
            child.on("error", (err) => reject(new Error(`Failed to start ffprobe: ${err.message}`)));
            child.stdout.on("data", (data) => { stdout += data.toString(); });
            child.stderr.on("data", (data) => { stderr += data.toString(); });
            child.on("close", (code) => {
                if (code !== 0) return reject(new Error(`ffprobe -show_chapters exited with code ${code}: ${stderr.trim()}`));
                try {
                    const chapters = (JSON.parse(stdout).chapters || []).map((c, i) => ({
                        start: parseFloat(c.start_time || 0),
                        title: String(c.tags?.title || `Chapter ${i + 1}`).replace(/[\r\n]+/g, " ").trim(),
                    }));
                    resolve(chapters);
                } catch (err) {
                    reject(new Error(`Failed to parse ffprobe chapter output: ${err.message}`));
                }
            });
        });
    }

    // Write chapters in the Nero simple text format MP4Box -chap reads:
    //   CHAPTER01=00:10:01.120
    //   CHAPTER01NAME=Chapter 1
    function writeNeroChapters(chapters, filePath) {
        const lines = [];
        chapters.forEach((c, i) => {
            const totalMs = Math.max(0, Math.round(c.start * 1000));
            const h = Math.floor(totalMs / 3600000);
            const m = Math.floor((totalMs % 3600000) / 60000);
            const s = Math.floor((totalMs % 60000) / 1000);
            const ms = totalMs % 1000;
            const n = String(i + 1).padStart(2, "0");
            lines.push(`CHAPTER${n}=${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`);
            lines.push(`CHAPTER${n}NAME=${c.title}`);
        });
        fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf-8");
    }

    const details = () => ({
        name: "Build DV8.1 MP4",
        description: "Remux DV8.1 BL, audio, and subtitles into MP4 via MP4Box.",
        style: {borderColor: "purple"},
        tags: "video",
        isStartPlugin: false,
        pType: "",
        requiresVersion: "2.11.01",
        sidebarPosition: 8,
        icon: "faFilm",
        inputs: [
            {
                label: "BL DV8.1 HEVC Path",
                name: "blDv81HevcPath",
                tooltip: "Path to BL DV8.1 HEVC file (e.g., from Convert HEVC). Leave empty to use Tdarr cache directory + <basename>.hevc.",
                inputType: "string",
                defaultValue: "",
                inputUI: { type: "directory" },
            },
            {
                label: "Audio Exports Path",
                name: "audioExportsPath",
                tooltip: "Path to audio exports manifest (from Extract Audio Tracks). Leave empty to use Tdarr cache directory + <basename>_audio.exports.",
                inputType: "string",
                defaultValue: "",
                inputUI: { type: "directory" },
            },
            {
                label: "Subtitle Exports Path",
                name: "subtitleExportsPath",
                tooltip: "Path to subtitle exports manifest (optional). Leave empty to use Tdarr cache directory + <basename>_subtitles.exports.",
                inputType: "string",
                defaultValue: "",
                inputUI: { type: "directory" },
            },
            {
                label: "RPU Path",
                name: "rpuPath",
                tooltip: "Path to RPU file (from Extract RPU). Leave empty to use Tdarr cache directory + <basename>_RPU.bin.",
                inputType: "string",
                defaultValue: "",
                inputUI: { type: "directory" },
            },
            {
                label: "MP4Box Path",
                name: "mp4boxPath",
                tooltip: "Full path to MP4Box executable (Install DV Tools sets this).",
                inputType: "string",
                defaultValue: "{{{args.variables.mp4boxBin}}}",
                inputUI: { type: "directory" },
            },
            {
                label: "MP4Box Command",
                name: "mp4boxCommand",
                tooltip: "Full command that runs MP4Box, split on whitespace (Install DV Tools sets this from its MP4Box Command input). When set it is used instead of MP4Box Path.",
                inputType: "string",
                defaultValue: "{{{args.variables.mp4boxCommand}}}",
                inputUI: { type: "text" },
            },
            {
                label: "Delete Sources After Remux",
                name: "deleteSourcesAfterRemux",
                tooltip: "Delete the source files used to build the MP4 after remux completes (BL HEVC, audio/subtitle exports and tracks, RPU).",
                inputType: "boolean",
                defaultValue: "true",
                inputUI: { type: "switch" },
            },
        ],
        outputs: [{number: 1, tooltip: "Continue to next step"}],
    });
    exports.details = details;

    const plugin = async (args) => {
        const lib = require("../../../../../methods/lib")();
        args.inputs = lib.loadDefaultValues(args.inputs, details);

        const jobLog = args.jobLog;
        log(jobLog, "=== Final DV8.1 MP4Box Remux Start (Async) ===");

        const inputFileObj = args.inputFileObj;
        const inputPath = inputFileObj.file;
        const baseName = path.basename(inputPath, path.extname(inputPath));
        const workDir = args.workDir;

        const blHevc = (resolveInput(args.inputs.blDv81HevcPath, args)?.toString().trim()) || path.join(args.workDir, `${baseName}.hevc`);
        const audioExportsFile = (resolveInput(args.inputs.audioExportsPath, args)?.toString().trim()) || path.join(args.workDir, `${baseName}_audio.exports`);

        const userSubtitleExportsInput = (resolveInput(args.inputs.subtitleExportsPath, args) || "").toString().trim() || "";
        const subtitleExportsFile = userSubtitleExportsInput.length > 0
            ? userSubtitleExportsInput
            : path.join(args.workDir, `${baseName}_subtitles.exports`);

        const userRpuInput = (resolveInput(args.inputs.rpuPath, args) || "").toString().trim() || "";
        const defaultRpuPath = path.join(args.workDir, `${baseName}_RPU.bin`);
        let rpuFilePath = userRpuInput.length > 0 ? userRpuInput : defaultRpuPath;
        const mp4boxPath = (resolveInput(args.inputs.mp4boxPath, args) || "").toString().trim();
        const mp4box = resolveMp4box(resolveInput(args.inputs.mp4boxCommand, args), mp4boxPath);

        if (!blHevc) {
            log(jobLog, "🚫 Missing BL DV8.1 video path (input: BL DV8.1 HEVC Path).");
            return {outputFileObj: inputFileObj, outputNumber: 1, variables: args.variables};
        }
        if (!audioExportsFile) {
            log(jobLog, "🚫 Missing audio exports path (input: Audio Exports Path).");
            return {outputFileObj: inputFileObj, outputNumber: 1, variables: args.variables};
        }
        if (!mp4box.program) {
            log(jobLog, "🚫 Missing MP4Box path (inputs: MP4Box Path, MP4Box Command).");
            return {outputFileObj: inputFileObj, outputNumber: 1, variables: args.variables};
        }

        if (!fs.existsSync(blHevc)) {
            log(jobLog, `🚫 BL DV8.1 video not found: ${blHevc}`);
            return {outputFileObj: inputFileObj, outputNumber: 1, variables: args.variables};
        }

        if (!fs.existsSync(audioExportsFile)) {
            log(jobLog, `🚫 Audio exports not found: ${audioExportsFile}`);
            return {outputFileObj: inputFileObj, outputNumber: 1, variables: args.variables};
        }

        const subtitleExists = subtitleExportsFile && fs.existsSync(subtitleExportsFile);
        if (userSubtitleExportsInput && !subtitleExists) {
            log(jobLog, `⚠ Subtitle exports path provided but file not found: ${subtitleExportsFile}`);
        }

        const rpuExists = rpuFilePath && fs.existsSync(rpuFilePath);
        if (userRpuInput && !rpuExists) {
            log(jobLog, `🚫 RPU file not found: ${rpuFilePath}`);
            return {outputFileObj: inputFileObj, outputNumber: 1, variables: args.variables};
        }
        if (!userRpuInput && !rpuExists) {
            rpuFilePath = "";
        }

        const audioLines = fs.readFileSync(audioExportsFile, "utf-8").trim().split("\n").filter(Boolean);
        const subtitleLines = subtitleExists
            ? fs.readFileSync(subtitleExportsFile, "utf-8").trim().split("\n").filter(Boolean)
            : [];
        const deleteSources = String(resolveInput(args.inputs.deleteSourcesAfterRemux, args)) === "true";

        const audioBaseDir = path.dirname(audioExportsFile);
        const subBaseDir = subtitleExists ? path.dirname(subtitleExportsFile) : workDir;

        const outputFile = path.join(workDir, `${baseName}.mp4`);

        // Build MP4Box args list
        // -tmp: MP4Box temp files go next to the output, not into the process
        // working directory (unwritable inside a container image)
        const mp4Args = [...mp4box.prefixArgs, "-tmp", workDir, "-new", outputFile];

        // --- Video Track ---
        // Raw Annex-B carries no timestamps. Without :fps MP4Box takes the rate from the
        // SPS VUI (or 25 Hz if absent). Use the source container's declared rate instead.
        const videoStream = (inputFileObj.ffProbeData?.streams || []).find((s) => s.codec_type === "video");
        const fps = videoStream?.avg_frame_rate;
        if (!/^[1-9]\d*\/[1-9]\d*$/.test(fps || "")) {
            throw new Error(`Source container declares no video frame rate (avg_frame_rate=${fps}); refusing to guess`);
        }
        log(jobLog, `🎬 Video: ${blHevc} | fps=${fps} (container)`);
        // :dvp sets sample description 1 only. Parameter set change mid-stream opens
        // another one, compat id auto-detected there (6 for BT.2020 PQ, top-left chroma).
        // sopt pins profile + compat id in the reframer: every description gets 8.1.
        // sopt must stay last.
        mp4Args.push("-add", `${blHevc}#video:dvp=8.1:fps=${fps}:sopt:dv_profile=8:dv_compatid=hdr10`);

        // --- Audio Tracks ---
        // MP4Box enables every added track, ffprobe reports enabled track as default.
        // Keep working copy's default. None marked = first track, as ffmpeg mov muxer does.
        const audioStreams = (inputFileObj.ffProbeData?.streams || []).filter((s) => s.codec_type === "audio");
        const audioDefaults = audioLines.map((line) => audioStreams[Number(line.split("|")[1])]?.disposition?.default === 1);
        if (!audioDefaults.includes(true)) audioDefaults[0] = true;

        audioLines.forEach((line, audioIdx) => {
            const [filename, , newCodec, origCodec, delay, lang, title] = line.split("|");
            const filePath = path.join(audioBaseDir, filename);
            const langFlag = lang ? `:lang=${lang}` : "";
            const disableFlag = audioDefaults[audioIdx] ? "" : ":disable";

            // Convert delay from seconds to milliseconds for MP4Box
            const delaySeconds = parseFloat(delay || 0);
            const delayMs = Math.round(delaySeconds * 1000);
            const delayFlag = delayMs !== 0 ? `:delay=${delayMs}` : "";

            const isConverted = newCodec !== origCodec;
            const convMark = isConverted ? " (Converted)" : "";
            const name = formatNameFlag(buildAudioTitle(title, lang, newCodec), convMark);

            // #audio: import only the audio track(s). Containerised exports (.m4a from the
            // FLAC->ALAC branch) also carry a chapter text track that MP4Box would otherwise
            // import as a junk subtitle track named after the audio.
            mp4Args.push("-add", `${filePath}#audio${langFlag}${disableFlag}${delayFlag}${name}`);

            const delayInfo = delayMs > 0 ? ` | delay=${delaySeconds.toFixed(3)}s (${delayMs}ms)` : "";
            log(jobLog, `🎧 Audio: ${filename} | lang=${lang} | converted=${isConverted} | default=${audioDefaults[audioIdx]}${delayInfo}`);
        });

        // --- Subtitle Tracks ---
        // Manifest order from extractAllSubtitles determines track order (default subtitle is first)
        // Manifest format: file|index|lang|codec|delay|forced|title|hearing_impaired|visual_impaired|default|comment
        subtitleLines.forEach((line, subIdx) => {
            const [filename, , lang, codec, delay, forced, title, hearingImpaired, visualImpaired, isDefault, isComment] = line.split("|");
            const srtPath = path.join(subBaseDir, filename);
            const langFlag = lang ? `:lang=${lang}` : "";
            // Forced: kind set by track number. Tracks come out in -add order:
            // video, one per audio line, one per subtitle line.
            const kindArgs = forced === "1" ? ["-kind", `n${audioLines.length + subIdx + 2}=${FORCED_KIND}`] : [];
            const disableFlag = isDefault !== "1" ? ":disable" : "";

            // Convert delay from seconds to milliseconds for MP4Box
            const delaySeconds = parseFloat(delay || 0);
            const delayMs = Math.round(delaySeconds * 1000);
            const delayFlag = delayMs !== 0 ? `:delay=${delayMs}` : "";

            const codecLower = (codec || "").toLowerCase();
            const isOcr = codecLower.includes("pgs") || codecLower.includes("hdmv");
            const baseTitle = title || (lang ? lang.toUpperCase() : "Subtitle");
            const convMark = isOcr && !/\bocr\b/i.test(baseTitle) ? " (OCR)" : "";
            const forcedMark = forced === "1" && !/\bforced\b/i.test(baseTitle) ? " (Forced)" : "";
            const hiMark = hearingImpaired === "1" && !/\bsdh\b/i.test(baseTitle) ? " [SDH]" : "";
            const viMark = visualImpaired === "1" && !/\bad\b/i.test(baseTitle) ? " [AD]" : "";
            const commentMark = isComment === "1" && !/\bcommentary\b/i.test(baseTitle) ? " [Commentary]" : "";
            const name = formatNameFlag(`${baseTitle}${forcedMark}${hiMark}${viMark}${commentMark}`, convMark);

            mp4Args.push("-add", `${srtPath}${langFlag}${disableFlag}${delayFlag}${name}`, ...kindArgs);
            const delayInfo = delayMs !== 0 ? ` | delay=${delaySeconds.toFixed(3)}s (${delayMs}ms)` : "";
            log(jobLog, `💬 Subtitle: ${filename} | lang=${lang} | OCR=${isOcr} | forced=${forced === "1"} | HI=${hearingImpaired === "1"} | VI=${visualImpaired === "1"} | default=${isDefault === "1"} | comment=${isComment === "1"}${delayInfo}`);
        });

        if (rpuFilePath) {
            log(jobLog, `ℹ RPU file provided: ${rpuFilePath} (not directly consumed by MP4Box command)`);
        }

        // --- Chapters ---
        // Carry the source container's chapters over as a Nero chapter list (chpl box).
        const chapters = await readChapters(inputPath);
        let chaptersFile = "";
        if (chapters.length > 0) {
            chaptersFile = path.join(workDir, `${baseName}_chapters.txt`);
            writeNeroChapters(chapters, chaptersFile);
            mp4Args.push("-chap", chaptersFile);
            log(jobLog, `📑 Chapters: ${chapters.length} from source container`);
        } else {
            log(jobLog, "📑 Chapters: none in source container");
        }

        log(jobLog, `MP4Box: ${mp4box.program} args: ${mp4Args.join(" ")}`);

        try {
            await runMP4Box(mp4box.program, mp4Args);
        } catch (err) {
            console.error("🚨 MP4Box remux FAILED:", err.message);
            throw err;
        }

        // Work dir is made by Tdarr: its owner is the user the MP4 must belong to
        const ownerUid = fs.statSync(workDir).uid;
        const outputUid = fs.statSync(outputFile).uid;
        if (outputUid !== ownerUid) {
            throw new Error(`MP4Box wrote the MP4 as uid ${outputUid}, Tdarr work directory belongs to uid ${ownerUid}. Run the MP4Box command as the Tdarr user (docker: --user ${ownerUid}:<gid>).`);
        }
        // MP4Box in container ignores Tdarr umask
        fs.chmodSync(outputFile, 0o666 & ~process.umask());

        log(jobLog, `🎉 SUCCESS — MP4 Created: ${outputFile}`);

        if (deleteSources) {
            log(jobLog, "🧹 Deleting source files used for remux...");

            const toDelete = new Set();
            toDelete.add(blHevc);
            toDelete.add(audioExportsFile);
            if (subtitleExists) toDelete.add(subtitleExportsFile);
            if (rpuFilePath) toDelete.add(rpuFilePath);
            if (chaptersFile) toDelete.add(chaptersFile);

            audioLines.forEach((line) => {
                const [filename] = line.split("|");
                toDelete.add(path.join(audioBaseDir, filename));
            });

            subtitleLines.forEach((line) => {
                const [filename] = line.split("|");
                toDelete.add(path.join(subBaseDir, filename));
            });

            for (const filePath of toDelete) {
                if (!filePath) continue;
                try {
                    if (fs.existsSync(filePath)) {
                        fs.unlinkSync(filePath);
                        log(jobLog, `🗑 Deleted: ${filePath}`);
                    }
                } catch (err) {
                    log(jobLog, `⚠️ Failed to delete ${filePath}: ${err.message}`);
                }
            }
        }

        log(jobLog, "=== Final DV8.1 MP4Box Remux End ===");

        return {
            outputFileObj: {_id: outputFile},
            outputNumber: 1,
            variables: {
                ...args.variables,
                generatedMp4Path: outputFile
            }
        };
    };

    exports.plugin = plugin;

})();
