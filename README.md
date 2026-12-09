# X Quick Save

A small Chrome extension (Manifest V3) for **x.com**: long-press an image, GIF or video in a post, drag toward a folder in the radial menu, release, and the full-quality original is saved into that folder.

No framework, no build step, no dependencies.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `x-quick-save` folder.
4. The settings page opens automatically. Add at least one folder and click **Save**.

Requires Chrome 111 or newer.

## Usage

| Action | Result |
|---|---|
| Short click on media | Works as usual (X's lightbox or video playback) |
| Press and hold for 400 ms on an image, GIF or video | The radial menu opens around the pointer |
| Keep holding, drag toward a slice, release | Saves to that folder |
| Release in the centre circle | Cancels |
| `Esc` | Cancels |
| `1`–`8` while the menu is open | Saves directly to folder *n* |

Toasts at the bottom of the page confirm each step: "Saving to *Art*…", then "Saved to *Art* ✓", "Already saved in *Art*", or "Failed: …".

Files are saved to `Downloads/{root folder}/{folder}/{author}_{tweetId}_{n}.{ext}`, for example `Downloads/X Saves/Art/alice_1790000000000000000_2.jpg`. When the author or post ID can't be found, the name falls back to `{mediaId}.{ext}`.

- **Images** are saved as the `name=orig` original, keeping its own format (`jpg` or `png`).
- **GIFs** are saved as the MP4 that X actually serves (`video.twimg.com/tweet_video/…`).
- **Videos** are saved as the highest-bitrate MP4 variant.

## Options

Open the settings by clicking the toolbar icon, or from `chrome://extensions` → Details → Extension options.

- **Root folder:** a subfolder of Downloads. The default is `X Saves`.
- **Folders:** 1 to 8. Each has a name (required, and unique without regard to case), an optional emoji and a colour. Use ▲/▼ to reorder and ✕ to remove. Each row shows the path it resolves to.
- **Saved history:** shows how many files are remembered, with a **Clear saved history** button.

Invalid path characters (`\ / : * ? " < > |`, control characters, leading or trailing dots and spaces) are removed. Each path segment is limited to 100 characters.

### Saving outside Downloads

Chrome extensions can only write inside the Downloads directory. To store files elsewhere, make the folder a link:

- **Windows:** `mklink /J "%USERPROFILE%\Downloads\X Saves\Art" "D:\Pictures\Art"`
- **macOS/Linux:** `ln -s ~/Pictures/Art ~/Downloads/"X Saves"/Art`

## How duplicate skipping works

`chrome.downloads` has no "skip if exists" option, so the extension keeps its own history in `chrome.storage.local`. It is keyed by relative path (`X Saves/Art/alice_123_1.jpg`) and holds up to 10,000 entries; the oldest are dropped first.

1. Before downloading, the service worker checks the history.
2. If the path is there, it asks Chrome whether the recorded file still exists on disk (`chrome.downloads.search` with `exists: true`).
   - It exists: the save is skipped and you see "Already saved in *Folder*".
   - It was deleted: the entry is removed and the file is downloaded again.
3. Downloads use `conflictAction: "uniquify"` as a safety net. A path is recorded only after its download reaches `complete`, and the real final filename is stored with it.

Caveats:

- Chrome checks whether a file exists at most once every 10 seconds. If you delete a file and save it again within about 10 seconds, the save may still be skipped.
- If you clear Chrome's download list (`chrome://downloads` → Clear all), Chrome can no longer confirm which files exist. Saving one again then writes a copy with a `(1)` suffix.

## Video interception caveat

The page only shows videos as `blob:` URLs. `page-hook.js` runs in the page's MAIN world and watches (without changing) the JSON responses from X's internal GraphQL API. It records the best MP4 variant for every video and GIF it sees. It also reads the post data X builds into the page itself: on a fresh load or reload, X puts the data in inline `<script>` tags and doesn't request it from the API. Media is found under `media_entities2` (current format) or `extended_entities.media` (older format). As a result:

- A video can only be saved after X has loaded its post data. This normally happens as soon as the post appears in the timeline. If you get "Video not ready — scroll it into view or open the post, then try again", do what it says.
- **This depends on X's private API and may break when X changes it.** The JSON walker searches generically for `extended_entities.media[]` and doesn't hard-code paths, so it should hold up reasonably well. `page-hook.js` is the first file to check if videos stop saving.

The same data is used as a fallback for author, post ID and position. This matters most for media inside quoted posts, which have no permalink in the DOM.

## Known limitations

- Only `x.com` is supported (not `twitter.com` or `mobile.x.com`). DMs, banners and avatars are not handled.
- X's DOM changes often. All X-specific selectors are in the `SELECTORS` constant at the top of `content.js`.
- An image whose URL says `format=webp` is saved as `jpg`, because a WebP `orig` is a re-encode. A PNG original served only as WebP would be saved as JPEG.
- Sensitive-media detection is a heuristic (a blur filter or warning element over the media). Blurred media is ignored until it is revealed.
- Touch works through pointer events, but no touch-specific layout tuning was done. If the browser takes over a touch drag (for example to scroll), the menu stays open and the next tap picks a slice; a tap well outside the ring cancels.

## Verification checklist

1. A fresh install opens the settings page. Long-pressing with 0 folders shows the setup toast, and its link opens the settings.
2. With 1, 3 and 8 folders, the slices are evenly spaced, and the menu stays on screen near every viewport edge.
3. A short click on an image still opens X's lightbox; a long-press does not.
4. Drag-and-release saves; releasing in the centre cancels; `Esc` cancels; number keys work.
5. A saved image is `name=orig` quality with the correct extension (check both a jpg and a png source).
6. Filenames are `author_tweetId_n.ext`, with the correct `n` in a 4-image grid. Media inside a quoted post and in the photo viewer gets the correct author and ID.
7. Saving the same image twice shows "Already saved" the second time, and no file is written. After you delete the file on disk, saving works again.
8. A GIF saves as `.mp4` from `video.twimg.com/tweet_video/`.
9. A video saves as its highest-bitrate MP4. A video not seen yet shows the "not ready" toast. A long-press doesn't toggle playback.
10. Everything works on the timeline, a single post, the profile Media tab, search results, and after SPA navigation without a reload.
11. The light, dim and lights-out themes all render legibly.
12. No errors appear in the page console or the service-worker console during normal use.

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest |
| `background.js` | Service worker: save pipeline, duplicate check, history, opening the settings page |
| `content.js` | Long-press gesture, target and metadata resolution, radial menu, toasts (closed Shadow DOM) |
| `page-hook.js` | MAIN world: GraphQL response observer for video variants and media metadata |
| `options.html/.js/.css` | Settings page |
| `icons/` | Toolbar and extension icons |

`content.css` from the original plan is not needed: all styles live inside the shadow root.
