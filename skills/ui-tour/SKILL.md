---
name: ui-tour
description: Write plans for the ui_tour tool, which records a before/after video walkthrough of a UI change. Use when asked to show, demo, record or tour a UI change, or to attach a video or before/after images to a pull or merge request.
---

# UI tours

A tour is a short video that plays the same steps on the base revision and on the current checkout, at the same time. You write a plan; `ui_tour` records and edits it.

**It never takes over the screen.** The app runs in a headless browser: no window, no focus change, no real pointer or keyboard input. Keep it that way: never set `browser` to a program that opens a window, and never put `open`, `--open` or similar in `start`.

## Write the plan

1. Read the diff against the base branch and find what a person would see change.
2. Save the plan as `.ui-tour/<short-name>.plan.json`.
3. Run `ui_tour`, then **look at the contact sheet**. Each step should make its point without the caption. If one does not, fix the plan and run it again.

```json
{
  "title": "Saving settings now confirms it worked",
  "steps": [
    {
      "title": "Change a setting and save",
      "caption": "Before, nothing says the change was saved. Now a green toast slides in at the bottom right.",
      "actions": [
        { "goto": "/settings" },
        { "click": "[role=switch]" },
        { "click": "[data-testid=save]" },
        { "expect": "#toast", "text": "Settings saved", "only": "after" }
      ]
    }
  ]
}
```

The video goes in a pull or merge request, so it opens straight on the first step and shows nothing but the change. `title` only names the tour in the summary.

### Keep it brief

Aim for **under 10 seconds, and never more than 20**. `ui_tour` reports the length. When it is too long, cut it and run it again:

- Drop steps first. Keep the one that shows the change.
- Drop actions that only lead up to it: `goto` the right page, and use `mocks` or `storageState` instead of clicking through a setup.
- Shorten the caption. A step stays on screen long enough to read it.

### Steps

- **One change per step.** One step is often enough. Add another only for something a reviewer would otherwise miss.
- **Start from a real interaction.** Show how someone reaches the change, not only its final state.
- Steps continue in the same page, so the second one starts where the first ended. Start a step with `goto` for a clean page; loading is cut from the video.
- End the step when the change is visible. Add `expect` for it, so a tour that shows nothing fails instead of passing quietly.
- `settle` is how long the recording runs after the last action, 800 ms by default. Raise it for slow animations.

### Captions

- Say what was wrong or missing before, then what to look at now, and where it is.
- Write for someone who has not read the code. No component names, ticket numbers or file names.
- Keep it under 25 words. A viewer reads it while watching.

### Actions

Each action has exactly one of these:

| Action                           | Does                                                 |
| -------------------------------- | ---------------------------------------------------- |
| `goto`                           | Opens a path                                         |
| `click`, `hover`, `scrollTo`     | Moves the pointer to, or scrolls to, one element     |
| `type` with `into`               | Replaces a field's text, letter by letter            |
| `select` with `into`             | Chooses an option by value or text                   |
| `press`                          | Presses a key: `Enter`, `Escape`, `Meta+k`           |
| `waitFor`, `waitForGone`         | Waits for an element                                 |
| `expect`, optionally with `text` | Fails unless the element is there                    |
| `wait`                           | Waits for a number of milliseconds; prefer `waitFor` |
| `theme`                          | Switches to `light` or `dark`                        |

Add `"only": "before"` or `"only": "after"` when an action is possible in one revision only.

### Selectors

Use CSS, or `text=Exact text`. A selector must match exactly one visible element **in both revisions**. Prefer test ids, roles, labels and names. Avoid generated class names and `nth-child`, and anything the change itself renames.

### Highlight

By default the tool compares the last frames of both recordings and puts a spotlight on what differs. Override it when that points at the wrong thing:

- `"highlight": "#toast"` points at an element.
- `"highlight": false` points at nothing. Use it when the step shows that something did not change.

## Make both recordings match

Anything else that differs between the two runs distracts, and misplaces the highlight.

- The page's clock is fixed by default. Set `"now": null` only if the app needs real time.
- Use `mocks` for data that changes between requests: `{ "url": "*/api/user", "json": { "name": "Ada" } }`.
- Use invented data. The video may be published, so it must show no real names, addresses or tokens.
- Keep one viewport for the whole tour.
- When colors changed, add a step with `{ "theme": "dark" }`. This sets `prefers-color-scheme`; if the app has its own theme switch, click that instead.

## Settings

Put what is the same for every tour in `.ui-tour.json` at the repository root, and what one tour needs under `settings` in its plan. The README lists every key. The defaults start a Vite app with `npm run dev`; set `start`, `url` and `directory` for anything else.

For pages behind a login, `storageState` names a file with cookies and local storage. Ask the user for one. Never write credentials into a plan, and never commit that file.

Choose the `layout` by what the change is:

- `focus`, the default, shows the change large and the old version small beside it. It suits most changes, which add or fix something.
- `side-by-side` gives both the same room. Use it for redesigns, where the old version matters as much.
- `one-after-the-other` plays the old version, then the new one, at a larger size than side by side.

## Publish

Only when the user asks, call `ui_tour_publish`. It asks them to confirm, uploads the video and stills, and replaces the "UI tour" section if the description already has one.

Once the tour is in the review, **delete the local copy**: its folder, `.ui-tour/<short-name>/`, and the plan you wrote for it, `.ui-tour/<short-name>.plan.json`. The review has its own copy of the video and stills. Do the same when you add the files to a review some other way.

- Delete only after `ui_tour_publish` says it published. If the user declined or it failed, keep everything.
- Delete only that tour. Leave other tours, and any plan that is committed to the repository.
