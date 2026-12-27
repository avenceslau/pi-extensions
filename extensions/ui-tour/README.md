# UI tour

Records a video walkthrough of a UI change: the same steps on the base revision and on your checkout, playing together, with a caption per step and a spotlight on what changed.

```text
/tour saving the settings now shows a toast
```

Pi reads the diff, writes a plan, and calls `ui_tour`, which writes an MP4, a still per step and a contact sheet to `.ui-tour/`.

## It never takes over your screen

A tour runs entirely in the background. It opens no window, adds nothing to the Dock, never takes focus, and never moves your pointer or types on your desktop. The app runs in a headless browser; the pointer in the video is drawn afterwards from recorded coordinates.

To check it, run `swift extensions/ui-tour/watch-screen.swift 90` on a Mac while a tour records. It prints every change of the front app, new Dock app and new window.

## Requirements

Node 24 or later, Git, `ffmpeg` with libx264, and a headless browser:

```sh
npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer
```

An installed Google Chrome or Chromium also works, but starts slower and uses about twice the memory.

### Bloodshot

[Bloodshot](https://github.com/anomalyco/bloodshot) edits the video. Without it, `ffmpeg` composes a plainer tour, without the spotlight or motion, and the result says so.

```sh
curl -fsSL https://anoma.ly/release/bloodshot/cli/stable/install | sh
./extensions/ui-tour/build-bloodshot-renderer.sh
```

The second command is needed because released Bloodshot builds (0.1.1) can edit projects but not render them. It builds the missing 5 MB program from source in about two minutes, on macOS 15 or later with Apple silicon.

## Plans

See [the skill](../../skills/ui-tour/SKILL.md) for how to write one.

```text
/tour .ui-tour/toast.plan.json
```

The base revision is the plan's `base`, or else where the branch left the remote's default branch, `main` or `master`. It is checked out in a temporary worktree, through [Shirei](https://github.com/avenceslau/shirei) when installed, and removed afterwards.

## Settings

Set these in `.ui-tour.json` at the repository root, or under `settings` in a plan, which wins.

| Key            | Default                                     |                                                                                                |
| -------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `directory`    | `.`                                         | App directory in the repository                                                                |
| `install`      | from the lockfile                           | Installs dependencies in the base checkout; `null` skips it                                    |
| `start`        | `npm run dev -- --port {port} --strictPort` | Serves the app                                                                                 |
| `url`          | `http://localhost:{port}`                   | Where it is served                                                                             |
| `viewport`     | `{ "width": 1280, "height": 800 }`          | Recorded at twice this resolution                                                              |
| `theme`        | `light`                                     | `light` or `dark`                                                                              |
| `storageState` |                                             | Signed-in cookies and local storage, in Playwright's format                                    |
| `now`          | `2026-01-15T10:00:00Z`                      | The page's fixed time; `null` uses the real clock                                              |
| `mocks`        | `[]`                                        | Responses to use instead of the network                                                        |
| `layout`       | `focus`                                     | The change large, with what it replaces beside it. Or `side-by-side`, or `one-after-the-other` |
| `browser`      | found automatically                         | Path of a headless browser                                                                     |
| `output`       | `.ui-tour`                                  | Each new tour directory in it is ignored by Git                                                |
| `publish`      | `false`                                     | Offer to publish after each tour                                                               |

`start` and `install` run as shell commands, so the tool only works in projects you trust in Pi.

## Publishing

`ui_tour_publish` adds a "UI tour" section to the branch's pull or merge request, or replaces the one from an earlier run. It always asks first, and refuses in sessions that cannot ask.

Hosts other than github.com and gitlab.com need an entry under [`forges`](../../README.md#configuration).

- **GitLab**, through `glab`: files go to the project's uploads, and the video plays in the description.
- **GitHub**, through `gh`: GitHub has no API for attachments, so files go to a branch named `ui-tour/pr-<number>` that holds nothing else. The stills show in the description; the video is a link.

## Why not Playwright

The browser is driven over the Chrome DevTools Protocol directly. Playwright's `recordVideo` uses less processor time and memory, but only records at half this resolution: asked for more, it pads the picture with gray. These are medians of three runs of about six seconds of the example app on an M4 Pro, each through to a finished video file:

|                              | This package | Playwright | Playwright, 2x size |
| ---------------------------- | ------------ | ---------- | ------------------- |
| Page resolution in the video | 2560x1600    | 1280x800   | 1280x800, padded    |
| Processor time               | 4.6 s        | 2.5 s      | 8.4 s               |
| Peak memory                  | 890 MB       | 299 MB     | 592 MB              |

## Limits

- Web pages only. Elements inside iframes and closed shadow roots cannot be selected.
- `theme` sets `prefers-color-scheme`, not an app's own theme switch.
- The highlight compares pixels, so other differences between the runs can mislead it. Name an element in `highlight` when that happens.
