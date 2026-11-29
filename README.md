# Send to Download Station

A Chrome (Manifest V3) extension that adds **Send to Download Station** to the right-click menu. It creates a task in Synology Download Station, the same as **Create → Enter URL**.

> **Use at your own risk.** This extension was written entirely by Claude (Anthropic's AI) via Claude Code, as a personal tool. It's shared as-is: no support, no issue tracker, and no promise of fixes or updates. Read the code before you give it your DSM password.

Works on:

- **Links**, including `magnet:`, `.torrent`, `ftp://` and `ed2k://` links
- **Images, video and audio**: sends the element's source URL. Page-generated `blob:` and `data:` media can't be sent.
- **Selected text**: every URL in the selection becomes its own task

Links that only work while you're logged in are handled too, as long as they redirect to a temporary file URL (e.g. a `…/download/…` link that redirects to a signed CDN URL). See [Resolving links in Chrome](#resolving-links-in-chrome).

Some sites have download buttons with no URL behind them. Clicking asks the site's API for a temporary link, and only then does the browser start downloading. For those, use **capture mode**; see [Sites whose download buttons have no link](#sites-whose-download-buttons-have-no-link).

A desktop notification reports success or the DSM error, e.g. a wrong password or a missing destination folder.

## Setup

### 1. Create a DSM account for the extension

In DSM go to **Control Panel → User & Group → Create**:

- Name it e.g. `downloader` and give it a strong password.
- **Applications**: allow **Download Station** only.
- **Permissions**: Read/Write on the shared folders where downloads go (e.g. `downloads`).
- Optional: also allow **File Station** if you want **Test connection** to check your destination folders and create missing ones. Without it, the test says it couldn't check them, and a missing folder only shows up as an error when you send a download.
- Leave 2-factor sign-in **off** for this account. The extension can't answer OTP prompts.

### 2. Load the extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder. If the folder is in WSL, open it from Windows as
   `\\wsl$\<distro>\<path to this folder>`.
3. The options page opens automatically. You can reopen it later by right-clicking the toolbar icon and choosing **Options**.

### 3. Configure

| Setting | Example | Notes |
|---|---|---|
| DSM address | `https://nas.example.com` | Your DSM address, e.g. `http://192.168.1.10:5000`. Chrome asks for access to that host the first time you save or test. |
| Username / password | `downloader` | Stored unencrypted in this Chrome profile's extension storage. That's why the account should be limited to Download Station. |
| Destination folders | `downloads/incoming` | One row per folder: shared folder plus sub-folders, without `/volume1`. Each folder must already exist. Pick one as **Default**. Leave the list empty to use Download Station's own default. |
| Resolve links in Chrome first | on | See below. Turn it off to send links exactly as clicked. |

Click **Test connection**, then **Save**. The test also looks up each destination folder and creates any missing sub-folders (e.g. `incoming` in `downloads/incoming`, plus missing parents). It can't create shared folders themselves, so it warns about those, about paths that are files, and about folders it couldn't create. This needs File Station access, see step 1. Later, reach the options by right-clicking the toolbar icon and choosing **Options**.

## Choosing a folder

With two or more destination folders, both right-click items get a submenu listing the folders, default first:

- **Send to Download Station → *folder***: sends the link, media or selected URLs to that folder.
- **Send next download to Download Station → *folder***: arms capture mode; the captured download goes to that folder.

The toolbar icon and **Alt+Shift+D** always use the default folder. With a single folder (or none) the items have no submenu. The notification says which folder a download went to.

Settings from before 1.4 (a single destination folder) carry over as the one, default, folder.

## Resolving links in Chrome

Download Station fetches URLs from the NAS, which doesn't have your browser logins. With this option on, each http(s) link is first opened through Chrome's own downloader. That uses your cookies and follows redirects exactly as if you had clicked the link. Once the site answers, the extension:

1. reads the final URL (e.g. a signed `cdn.example.com/...mp4?Policy=...&Signature=...` URL),
2. cancels the Chrome download and erases it from `chrome://downloads`, so nothing is saved on the PC,
3. sends the final URL to Download Station.

You may see the download appear for a moment in Chrome's download bubble. If the site refuses Chrome (e.g. you're logged out), you get a notification and nothing is sent. If Chrome can't reach the site at all, or the site takes more than 30 seconds to respond, the original link goes to Download Station as before.

Limits: this works when the final URL is self-authorising, as signed or tokenised URLs are. It can't help when the final file URL *itself* still requires your login cookie. Download Station's API has no way to pass cookies. Signed URLs also expire, but Download Station starts right away, so that's normally fine.

## Sites whose download buttons have no link

1. Arm capture, using any of these:
   - **click the toolbar icon** (the badge shows **REC**),
   - right-click anywhere on the page and choose **Send next download to Download Station** (then a folder, if you have several),
   - press **Alt+Shift+D** (change it at `chrome://extensions/shortcuts`).
2. Click the site's own download button as usual.
3. Chrome starts the download. The extension cancels it straight away, erases it from Chrome's list, and sends its final URL (e.g. a signed `cdn.example.com/…mp4?…Signature=…` link) to Download Station.

Capture is one-shot. It turns off after the first download, after 60 seconds, or when you click the icon again. Downloads the page builds itself (`blob:`/`data:`) can't be fetched by the NAS, so they're left to finish in Chrome and you get a notification.

The toolbar icon now arms capture. To reach the settings, right-click the icon and choose **Options**.

## How it works

The extension calls the DSM Web API from its service worker:

1. `SYNO.API.Info` (`webapi/query.cgi`) finds the API paths.
2. `SYNO.API.Auth` `login` (session `DownloadStation`, `format=sid`). The session ID is cached in `chrome.storage.session` and cleared when Chrome closes. When DSM says the session expired, the extension logs in again and retries once.
3. `SYNO.DownloadStation2.Task` `create` (version 2), once per URL, with JSON-encoded `type="url"`, `url=[…]`, `destination` and `create_list=false`. These are the same parameters Download Station 4.x's own **Enter URL** dialog sends. With no destination set, it uses the account's default from `SYNO.DownloadStation2.Settings.Location`, as the DS UI does. If the account has no default yet, the extension sets it (`Settings.Location` `set`) to the destination folder first. Without that, DS 4.x leaves the account's tasks on **Waiting**.
   - Older Download Station versions without the DS2 API fall back to the legacy `SYNO.DownloadStation.Task` `create`.

Requests use `credentials: 'omit'`, so they never touch any DSM login you have open in a browser tab.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest |
| `background.js` | Context menus (rebuilt when the folder list changes), notifications |
| `resolver.js` | Resolves a link through Chrome's downloader to get the final URL |
| `capture.js` | One-shot "send the next Chrome download to Download Station" mode |
| `dsm.js` | DSM Web API client (auth, session cache, task create, connection test, folder check and creation) |
| `urls.js` | URL detection in links and selections |
| `options.html/.js/.css` | Settings page |
| `tools/make-icons.py` | Regenerates `icons/*.png` (standard library only) |
| `tests/*.test.mjs` | Unit tests against a fake DSM and fake `chrome.downloads`: `node --test tests/*.test.mjs` |

## Troubleshooting

- **"Can't reach DSM"**: check the address, and that you can reach the NAS from where you are (e.g. over a VPN when away from home).
- **"DSM has blocked this IP address"**: too many failed logins. If DSM is behind a reverse proxy, the auto-block sees the proxy's IP, not the PC's, so it can block everyone who uses that address. Unblock it in **Control Panel → Security → Protection → Allow/Block List**, and consider adding the proxy's IP to the allow list.
- **Tasks stay on "Waiting" with an Unknown size**: on Download Station 4.x this happens when the account has no *default download folder*. The DS log (`/var/packages/DownloadStation/var/log/downloadstation.log`, root only) then shows `Failed to get default download destination of user [...]`. DS's UI makes each user choose one on first use, but an account that isn't allowed into DSM never sees that prompt. The extension now sets it automatically, to your destination folder, before the first download, and **Test connection** shows its current value. Delete any tasks that were already stuck and send them again.
- **"The destination folder does not exist"** or **"cannot write to the destination folder"**: create the folder, or give the account Read/Write on that share.

## Licence

[MIT](LICENSE). Provided "as is", without warranty of any kind.
