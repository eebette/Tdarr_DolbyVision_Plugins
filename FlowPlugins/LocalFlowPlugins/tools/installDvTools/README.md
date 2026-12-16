# Install DV Tools
- Installs MP4Box (GPAC), dovi_tool, dotnet runtime, PgsToSrt, tessdata into a user dir.
- Default install dir: `$HOME/opt` or the provided `Install Directory` input.
- MP4Box and libjpeg are extracted to `gpac/usr/bin` and `gpac/usr/lib` under the install dir.
- Output variables: `mp4boxBin`, `mp4boxLibDir`, `mp4boxCommand`, `doviToolBin`, `dotnetBin`, `pgsToSrtDll`, `dvToolsInstalled`.
- Input `Install Directory` (string, default empty) chooses the root install path.
- Input `MP4Box Command` (string, default empty) runs MP4Box through a command of your choice instead of the local install, typically a container. See below.
- MP4Box is run once (`-version`) after it is set up. If it cannot start, the flow fails here instead of after the remux.
- Requires outbound network to download archives; uses `wget`, `dpkg-deb`, `tar`, `unzip`.

## MP4Box Command

The local install extracts the GPAC nightly `.deb` and relies on the Tdarr image to provide the shared libraries it links (`libGLU`, `libmad`, `liba52`, `libfaad`, `libavfilter`, `libavdevice`, ...). When the image does not ship them, MP4Box cannot start. Running MP4Box from the official GPAC image avoids that dependency:

```
docker run --rm --user 1000:1000 -v /media:/media gpac/ubuntu:v26.07.0 MP4Box
```

- The command is split on whitespace, so no argument may contain a space.
- `--user`: use the uid:gid Tdarr runs as. Without it the MP4 is written as root; the builders fail the flow when the owner changes.
- `-v`: mount the Tdarr cache at the same path inside the container, the builders pass absolute paths.
- Pin a release tag. `latest` is a nightly build.
- With the command set, GPAC and libjpeg are not downloaded, `mp4boxBin` and `mp4boxLibDir` are empty and `mp4boxCommand` carries the command to `Build DV8.1 MP4` and `Build DV8.1 MP4 (FFmpeg)`.
- From inside a Dockerized Tdarr this needs the same Docker-in-Docker setup as `extractSubtitlesPgsPlus` (see its README).
