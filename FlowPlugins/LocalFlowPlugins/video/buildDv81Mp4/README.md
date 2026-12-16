# Build DV8.1 MP4
- Remuxes DV8.1 HEVC, audio exports, subtitle exports, and RPU into an MP4 via MP4Box.
- Inputs:
  - `BL DV8.1 HEVC Path` (string, defaults to Tdarr cache `<basename>.hevc`).
  - `Audio Exports Path` (string, defaults to Tdarr cache `<basename>_audio.exports`).
  - `Subtitle Exports Path` (string, defaults to Tdarr cache `<basename>_subtitles.exports`).
  - `RPU Path` (string, defaults to Tdarr cache `<basename>_RPU.bin`).
  - `MP4Box Path` (string, default `{{{args.variables.mp4boxBin}}}`).
  - `MP4Box Command` (string, default `{{{args.variables.mp4boxCommand}}}`): full command that runs MP4Box, split on whitespace. When set it is used instead of `MP4Box Path`.
  - `Delete Sources After Remux` (boolean, default true).
- Output MP4: `<basename>.mp4` in the working directory.
- Applies track language; names are unquoted with spaces escaped.
- Forced subtitle tracks get the track kind `urn:mpeg:dash:role:2011` = `forced-subtitle` (MP4Box `-kind`), read by ffmpeg/ffprobe as the `forced` disposition.
- MP4Box temp files go to the working directory (`-tmp`).
- Fails the flow when MP4Box fails, or when the MP4 comes out owned by another user than the working directory (MP4Box command run as root).
- Dependencies: MP4Box, either local with libs available at `/home/Tdarr/opt/gpac/usr/lib` (set via
  LD_LIBRARY_PATH) or through `MP4Box Command`. Both are set up by the Install DV Tools plugin.
