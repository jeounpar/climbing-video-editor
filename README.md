# Climb Cut

A desktop app that automatically edits climbing videos. Drop in a clip shot from a phone on a tripod, and Climb Cut finds the climber and turns the wide shot into footage that looks like someone followed them with a hand-held camera, sized for Instagram Reels or feed posts.

Everything runs on your own computer. Your videos are never uploaded anywhere. Works on Windows and macOS (Apple Silicon).

## Download

Get the installer for your computer from the [latest release](https://github.com/jeounpar/climbing-video-editor/releases/latest) (under **Assets**). No account needed.

| Computer | File |
| --- | --- |
| Windows (64-bit) | `Climb-Cut-<version>-win-x64.exe` |
| Mac (Apple Silicon, M1 or later) | `Climb-Cut-<version>-mac-arm64.dmg` |

### Windows

1. Run the downloaded `.exe`. It installs and opens the app.
2. If "Windows protected your PC" appears, click **More info**, then **Run anyway**. The warning shows because the app is not signed with a paid certificate.

### Mac

1. Open the downloaded `.dmg` and drag Climb Cut into the Applications folder.
2. If macOS says the app cannot be opened, go to **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**. The warning shows because the app is not registered with Apple.
3. If macOS says the app "is damaged and can't be opened", run this in Terminal and open the app again:

   ```
   xattr -cr "/Applications/Climb Cut.app"
   ```

The app has been run from source and as a packaged `.app` on an Apple Silicon Mac; the `.dmg` installer itself has not been tried yet. If something does not work, please open an [issue](https://github.com/jeounpar/climbing-video-editor/issues). There is no build for Intel Macs yet.

### How to use

1. Drag climbing videos into the window. Finding the climber takes about as long as the video itself.
2. Pick the format (Reels or post) and the camera feel on the right. Changes show up in the preview immediately.
3. Adjust the section to keep with the handles on the timeline.
4. Click the export button. The video is saved to a `Climb Cut` folder inside your Videos (Movies on Mac) folder.

The app's interface is in Korean.

## Features

- **Follow the climber**: finds the climber and builds a smooth camera move that follows them. People standing and watching are not mistaken for the climber. If it still picks the wrong person, switch to the source view and click the person to follow.
- **Whole body in the shot**: the zoom is set once per clip, wide enough for the widest pose and for a swing, so the picture never pumps in and out and the climber is not cut off during fast moves.
- **Static or dynamic**: the app looks at how fast the climber moves and frames dynamic problems (dynos, swings) wider with a quicker camera. The preview shows which one it chose.
- **Camera feel**: choose calm, natural, or lively, or set follow smoothness, hand-held sway, and zoom yourself.
- **Formats**: Reels 9:16 (1080×1920), posts 4:5 (1080×1350), 3:4 (1080×1440), and 1:1 (1080×1080). Saved as H.264 MP4.
- **Frame rate**: auto (60 fps when the source is 60 fps, otherwise 30), 30, or 60.
- **Reels safe zone**: shows the parts of a reel that Instagram covers with the account name, caption, and buttons.
- **Automatic trimming**: finds the part where the climber is off the ground and trims the rest. You can adjust it by hand.
- **Beat sync**: analyzes the tempo of your music and fits clip lengths and cuts to the beat.
- **Batch export**: add many videos and export each one in one go.
- **Attempt compilation**: joins the selected videos in list order into one video, with an optional "attempt 1/3" label on each.

## Run from source

Requires Node.js 20 or later.

```
npm install
npm start
```

`npm install` also downloads FFmpeg and the person-detection model (about 38 MB).

## Build installers

```
npm run dist:win   # on Windows: creates the .exe installer in dist/
npm run dist:mac   # on a Mac: creates the Apple Silicon .dmg in dist/
```

The Mac installer can only be built on a Mac. Pushing a tag such as `v0.2.0` makes GitHub Actions build both installers and attach them to a release.

## How it works

1. FFmpeg makes a small preview copy of the video.
2. A YOLO26s person-detection model finds people in each sampled frame. It runs through ONNX Runtime Web on the graphics card (WebGPU) and falls back to the CPU when that is not available. For a still camera, the app also compares each frame with a background picture of the scene, so a climber the model misses (tiny, twisted, or half hidden) is still followed by their movement. Shadows are told apart by color and ignored.
3. The person who moves up and down the wall the most and sits highest in the frame is taken to be the climber; time in view only scales that, so a bystander who stands there for the whole clip does not win.
4. A virtual camera follows the climber: wrong boxes (a hold or another person merged in) are dropped, the camera holds still while the climber stays near the middle, starts and stops are rounded with no overshoot, and wherever the body would leave the picture the camera is pushed just enough, spread over about a second. A slow sway like a hand-held camera goes on top.
5. FFmpeg crops and scales the original video along that path to produce the final video. The crop position for every frame is written into the filter graph itself, because some FFmpeg builds ignore crop commands sent while the video runs.

## Known limitations

- Tracking works best on videos shot from a camera that stands still. With a hand-held source, a climber who appears small can be lost.
- Without a graphics card that supports WebGPU, finding the climber runs on the CPU and is much slower.
- Zoom stays within the quality of the source. Low-resolution videos get soft when zoomed in.
- Beat sync assumes music with a steady tempo.
- HDR videos can come out with slightly washed-out colors.
- On a Mac, reading a video's details uses an Intel-only helper (ffprobe), so Rosetta 2 must be installed.

## Development

```
npm test                                                  # unit tests: camera path, trimming, beats, tracking
npx electron scripts/dev/analyze.js <video> <result.json>  # dump tracking results and a check sheet
```

## License

Climb Cut is free software under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). You may use, study, share, and modify it; if you distribute it or a modified version, you must make the source available under the same license.

It is AGPL because it ships the YOLO26s model by [Ultralytics](https://github.com/ultralytics/ultralytics) (AGPL-3.0), in the ONNX export published by [onnx-community](https://huggingface.co/onnx-community/yolo26s-ONNX). ONNX Runtime is MIT. FFmpeg is covered by the license of each bundled build.

Version 0.2.0 and earlier were released under the MIT license.
