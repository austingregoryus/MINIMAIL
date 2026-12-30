<p align="center">
  <img src="docs/media/banner.png" alt="Minimail — all your web mail, in one light window" width="100%">
</p>

<p align="center"><strong>One window for all your web mail.</strong> Gmail, Proton Mail, Outlook, Yahoo and AOL — each account in its own tab, signed in on its own — in a shell that gets out of the way.</p>

<p align="center">
  <a href="#why-minimail">Why Minimail</a> &middot;
  <a href="#services">Services</a> &middot;
  <a href="#memory">Memory</a> &middot;
  <a href="#install">Install</a> &middot;
  <a href="#how-it-works">How it works</a> &middot;
  <a href="#development">Development</a>
</p>

<img src="docs/media/window.png" alt="Minimail's window: a title bar with the logo, the active account and the unread total; a sidebar of three accounts, each with its service's badge and unread count, one of them dimmed because it is asleep; and a sample inbox page with made-up messages" width="100%">
<p align="center"><sub>Every account, address and message in these pictures is made up. The inbox is a sample page standing in for a service's own.</sub></p>

*Three accounts, two Gmail and one Proton Mail, each with its service's badge and unread count. The mail is pixelated for the screenshot; the account names are made up.*

## Why Minimail

- **Every account in one window.** A column of accounts down the side, one click, <kbd>Ctrl</kbd>+<kbd>1</kbd>…<kbd>9</kbd> or <kbd>Ctrl</kbd>+<kbd>Tab</kbd> to switch. A small badge on each avatar says which service it is, and an account can be given a name and a colour to tell it from another on the same service.
- **Light on memory.** The mail pages are what a mail app costs, so Minimail loads as few of them as you tell it to, and unloads the ones you are not using — without going quiet. [Measured below](#memory).
- **Nothing between you and your mail.** No ads layer, no AI, no analytics, no account of your own to create. Mail pages load exactly as their service serves them: no preload, nothing added to them, and nothing of yours passes through anyone but your mail providers.
- **Notifications that land in the right place.** For Gmail, new mail is notified even with that account's page closed, and says who it is from — with the sender's picture where Gmail shows one — and what it is about. Clicking a notification opens the message it announced on Gmail, and switches to the account elsewhere; a Gmail one goes away once its message has been read. Each account has its own switches, and one button mutes them all for a while.
- **Kept apart, as it should be.** Every account lives in its own session. Signing in to a second Gmail account never touches the first.
- **The ways of a browser, where they help.** Find in page, a zoom that each account keeps for itself, Back and Forward by key or mouse button, and a window that comes back where you left it.
- **It looks after itself.** An account that has signed out is marked at a glance, the unread count is on an icon next to the clock, and a window you close can leave Minimail checking for mail. Once a day — and only while the switch is on — it asks GitHub whether a newer release is out, and then leaves installing to you.
- **A Windows app, not a browser tab.** Its own taskbar icon and unread badge, a place in the Start menu, Windows' own minimize, maximize and close. It can be the default mail app: an email link clicked anywhere opens a small picker over the window that asks which account to send from.

## Services

| Service | Unread count | New-mail notification | Compose from `mailto:` | Tried with a real account |
| --- | --- | --- | --- | --- |
| Gmail | from the page, and from Gmail's feed with the page closed | sender and subject, with the sender's picture where Gmail shows one | yes | yes, in daily use |
| Proton Mail | from the page | count | built, not tried | yes — signed in, count and title confirmed |
| Outlook (personal, work or school) | from the page | count | built, not tried | no |
| Yahoo Mail | from the page | count | built, not tried | no |
| AOL Mail | from the page | count | — | no |

**Gmail and Proton Mail are the only services that have been used with real accounts.** The other three are adapters kept ready: where to start and which hosts stay in the app are set, but their page-title formats are assumed and nothing has been confirmed. Adding a service is one entry in `src/providers.js`.

Gmail is also the one service that can be checked with its page closed, because it has a feed that accepts the account's own cookies. That is what lets it unload when idle and still notify, and what gives its notifications a sender and a subject. The others can only be watched while their page is open.

In Proton Mail, leave its own **"Show unread count in favicon"** setting off: with it on, Proton drops the count from its title and Minimail would always read zero.

## Memory

Minimail is a shell around web apps, and the web apps are what it costs. Measured on Windows with two Gmail accounts and one Proton Mail account, all loaded and the window hidden (private working set, the number Task Manager shows):

| What | Memory |
| --- | --- |
| Gmail, personal account | 216–245 MB |
| Gmail, Workspace account | 197–237 MB |
| Proton Mail | 224–294 MB (briefly 460 MB while it starts) |
| Minimail itself: main process, GPU, network, shell window | about 155 MB |

All three loaded: 1.1–1.2 GB. Two of them: about 640 MB. With the window in use rather than hidden it was about 40% higher in one measurement, mostly in the GPU process. Idle CPU is about 0.1%.

What Minimail itself adds is the last row, and it is close to the floor for Electron. The Chromium settings tried were not worth taking: reserving no spare renderer changed nothing, another graphics backend saved 9 MB, and forcing a hidden page to release memory saved 5%. The rest is the pages, so what helps is loading fewer of them, and that is left to you:

- **Prefetch background accounts, off.** Only the account you start on is loaded; the others load when first clicked.
- **Auto-sleep.** A Gmail account you have not used for 10 minutes unloads, keeps checking for new mail, and reloads when clicked.
- **Also unload Proton, Outlook, Yahoo and AOL accounts.** They unload too, and reload out of sight every 5 minutes to look for new mail instead of staying loaded. Their notifications can then be up to 5 minutes late.
- **Also unload the account on screen when away.** Once the window has been minimized or fully covered for 10 minutes, the Gmail account being shown unloads too, and comes back when the window is seen again. Never while you are composing.
- **In Gmail itself**, turn *Chat and Meet* off for any account that has them: about 200 MB per account.

Auto-sleep is on by default. The two *Also unload…* switches are off, because each trades something: the first makes notifications up to 5 minutes late, the second reloads the account you were on when you come back. An account's memory is back within about a minute of it unloading.

## Install

Minimail runs on Windows 10 and 11, [Linux](#linux) and [macOS](#macos). The [latest GitHub release](https://github.com/austingregoryus/MINIMAIL/releases/latest) has an installer for each:

| System | Download |
|---|---|
| Windows (x64) | `Minimail.Setup.<version>.exe` |
| Linux (x64) | `minimail_<version>_amd64.deb` (Debian, Ubuntu) or `Minimail-<version>-x86_64.AppImage` |
| macOS, Apple silicon | `Minimail-<version>-arm64.dmg` |
| macOS, Intel | `Minimail-<version>-x64.dmg` |

### Windows

Download the installer, or build it from source:

```
npm install
npm run dist        # -> dist/Minimail Setup <version>.exe
```

The installer installs for the current user only and is unsigned, so Windows SmartScreen asks the first time. To run straight from the source instead, `npm start`. Both use the same profile, `%APPDATA%\minimail`, so settings and sign-ins carry over.

### Linux

Minimail also builds for 64-bit Linux, as an AppImage and a `.deb`. Build it on Linux (or in WSL on Windows):

```
npm ci
npm run dist:linux  # -> dist/Minimail-<version>-x86_64.AppImage and dist/minimail_<version>_amd64.deb
```

The `.deb` installs to `/opt/Minimail`, puts `minimail` on the PATH and adds Minimail to the system's apps as a handler for email links, so Settings → Email links can make it the default. On Ubuntu 24.04 and later the `.deb` also installs the AppArmor profile Electron's sandbox needs. The AppImage needs no install, but it needs `libfuse2` (or run it with `--appimage-extract-and-run`). On systems that restrict user namespaces, such as Ubuntu 24.04, it may not start without that AppArmor profile, so the `.deb` is the safer choice there. The AppImage is not listed as a mail app unless a tool such as AppImageLauncher adds it. The profile is `~/.config/minimail`. So far both packages have been tried on Ubuntu 22.04 under WSL only.

Some things depend on the desktop:

- **Tray icon.** It shows the unread count and a menu with Open, the accounts and Quit. KDE and most desktops show it; stock GNOME needs the AppIndicator extension. Without a tray, keep "Keep running when the window is closed" off, or start Minimail again to get the window back.
- **Unread count on the launcher.** Only where the desktop shows counts (Unity, KDE).
- **Start at login.** This writes `~/.config/autostart/minimail.desktop`.

### macOS

The DMGs are signed with a Developer ID and notarized by Apple, so macOS opens Minimail without a warning. Open the DMG and drag Minimail to Applications. To build them yourself, on a Mac:

```
npm ci
npm run dist:mac    # -> dist/Minimail-<version>-arm64.dmg and dist/Minimail-<version>-x64.dmg
```

Signing needs a "Developer ID Application" certificate in the keychain; electron-builder finds it. To notarize as well, store your Apple credentials with `xcrun notarytool store-credentials <profile>` and build with `APPLE_KEYCHAIN_PROFILE=<profile> npm run dist:mac`. The build then signs, notarizes and staples the DMG files themselves as well (scripts/notarize-dmg.js), so they pass Gatekeeper with no steps after it. Without that variable the app is signed but not notarized, and the DMGs are left unsigned. The profile is `~/Library/Application Support/minimail`.

On a Mac, Minimail works the way Mac apps do:

- **Title bar.** The window buttons are at the left of the bar, with the logo and account at the right.
- **Closing the window** only hides it. Click the Dock icon to bring it back, and quit with Cmd+Q.
- **Menu bar icon.** An envelope, with the unread count beside it, and a menu with Open, the accounts and Quit.
- **Dock badge.** It shows the unread count.
- **Default mail app.** Settings → Email links can make Minimail the app that opens email links.

## More of it

<table>
<tr>
<td width="50%"><img src="docs/media/welcome.png" alt="Minimail the first time it runs: the wordmark, 'One window for all your web mail', and an Add an account button"></td>
<td width="50%" align="center"><img src="docs/media/picker.png" alt="Minimail's Send email from window: who the email is for, one row per account with its avatar and service badge, an Always use this account box, and Cancel" width="300"></td>
</tr>
<tr>
<td align="center"><sub>The first run.</sub></td>
<td align="center"><sub>An email link clicked outside Minimail: which account should send?</sub></td>
</tr>
</table>

### Settings

<table>
<tr>
<td width="50%"><img src="docs/media/settings.png" alt="Minimail's Settings on Accounts: its sections listed down the left, and a name and a colour for each account beside them"></td>
<td width="50%"><img src="docs/media/settings-notifications.png" alt="Minimail's Settings on Notifications: one row per account with its Unread count, Sound and Pop-up switches"></td>
</tr>
<tr>
<td align="center"><sub>Accounts: a name and a colour for each, and their order.</sub></td>
<td align="center"><sub>Notifications: what each account does when mail arrives.</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/media/settings-memory.png" alt="Minimail's Settings on Memory: prefetch, auto-sleep and how long until it, and the switches that unload more"></td>
<td width="50%"><img src="docs/media/settings-about.png" alt="Minimail's Settings on About: the logo and version, whether a newer release is out, the Check for new releases switch, and Copy activity"></td>
</tr>
<tr>
<td align="center"><sub>Memory: which pages unload, and when.</sub></td>
<td align="center"><sub>About: the version, updates, and troubleshooting.</sub></td>
</tr>
</table>

## How it works

- **Accounts.** One shell window (title bar and sidebar) with a `WebContentsView` per account, each in its own `persist:` session partition, so sign-ins never mix. The active account loads at launch; the others load 3 seconds later unless *Prefetch background accounts* is off, in which case they load when first clicked. Click **+** to choose a service.
- **Unread counts.** The app uses the count from the Inbox title when available. For Gmail, a `~` marks a last known count when the Inbox is closed or on another page. The feed keeps checking for new mail in the background.
- **Notifications.** Gmail compares unread thread IDs against recent feed history. Other providers use a confirmed rise in the Inbox count. Clicking a Gmail pop-up opens the message it announced, in its account. Clicking any other pop-up switches to that account. Minimail handles notifications for each service.
- **A pop-up's message.** The message is found from the feed entry the pop-up came with: the message's number, written into Gmail's own address for that mailbox, or else the link the entry carries. Where the Inbox is already showing, that is a move inside the page and nothing loads again; where the account was unloaded, its page opens on the message. A Gmail pop-up is taken out of the notification centre once every message it announced has left the feed — read, archived or moved on all count the same — at the next check for new mail, so within about a minute. One that only says mail arrived ("3 new messages") has no message to open and stays until Windows clears it.
- **Signed out.** When an account's session has ended, its avatar in the sidebar is dimmed and gets an amber `!`, its tooltip and its row in Settings say so, and one silent pop-up says it too, addressed to that account — unless its sign-in page is already in front of you. For Gmail the feed says so, with the page open or closed. For the other services the page does, once it has been on the service's sign-in address for a few seconds: a page only passing through on its way to the mail does not count, and neither does being offline. An account that has not signed in yet is never marked.
- **Sender pictures.** A Gmail new-mail pop-up shows the picture Gmail gives the sender where there is one: eBay’s logo, a contact’s photo. Minimail reads it off the Inbox page while that page is open (as it starts up, again with every check for new mail, and once more when a pop-up is waiting), remembers it per sender until it closes, and fetches that one public image from Google’s picture host without your account. Where there is none, the pop-up shows your account’s picture as before.
- **Per account.** Each account has three switches: *Unread count* (the red number on its avatar), *Sound* and *Pop-up*. With the pop-up off but sound on, Minimail plays a short chime of its own.
- **Mute.** The speaker under the gear silences sound and pop-ups for every account at once, for 15 minutes, 1 hour, 4 hours, or until you turn it back on. It survives a restart, and a timed mute runs out on its own. Unread counts keep counting.
- **Auto-sleep.** A background Gmail account can unload after 10 minutes. An open draft or pop-out keeps it loaded. Mail notifications continue, and selecting the account reloads it.
- **Also unload the other services.** Proton, Outlook, Yahoo and AOL accounts unload like Gmail ones do, and since nothing can check them with their page closed, their page is loaded out of sight every 5 minutes instead: not in the window, read once its count has settled, closed again. A rise is real, and so is a drop, except a drop to zero, which has to hold for a while after the page finished loading, because these pages report zero while starting up. A check that lands on a sign-in page is never repeated: that is what puts passkey prompts on screen. It waits for the account to be opened.
- **Also unload the account on screen when away.** Chromium reports when a window has gone out of sight — minimized, or fully covered — through the page's visibility, the same signal it throttles pages on. After 10 minutes of that, the Gmail account being shown unloads too, and comes back when the window is seen again. Only a service with a feed can be, so that nothing stops notifying, and never while something is in progress: a compose box in the page, a focused text field, or a window of that account open.
- **Email links.** The first time it runs, Minimail registers itself with Windows as a mail app, so Windows lists it among the choices for `mailto:` links. Settings has a *Default mail app* row at the top of **Email links** with a **Set as default** button; it opens Windows' own Settings on Minimail's page, because Windows keeps that choice to itself. Once Minimail is the default, an email link clicked anywhere opens a small window over the top of the main one: **Send email from**, one row per account. Pick one, or tick *Always use this account* to skip the question from then on; *Compose from* in Settings changes or undoes that. With one account, the compose opens at once. An email link inside a mail page opens a compose in that account, without asking.
- **Links.** The mail service's own pages stay in Minimail. Other HTTP and HTTPS links go to the default browser, which decides how to open them. So does a link that only reaches an outside page by a redirect, when the redirect follows a click; one a page starts on its own is stopped. An empty window a page opened for an address that then went to the browser is closed again. Camera and microphone requests from supported mail pages ask for approval.
- **Signing in.** It is never sent to the browser. A sign-in page a service opens as a window opens in the account itself instead, switched to if it was not in front, so that no second copy of the mailbox is left behind it. Signing in to Gmail passes through a sign-out on Google's main site; that stays inside too, while any other page of that site still goes to the browser.
- **Downloads.** Attachments are saved to your `Downloads` folder. A toast offers *Open* and *Folder* and reports failures. Concurrent downloads with the same name get separate paths. It does not matter how a page starts one: a hidden frame, a new window, a link in the page, a form, a file that takes its time.
- **Unsaved changes, and downloads still running.** When a page says it has changes that are not saved, closing its window, reloading it or quitting asks first: *Keep editing* or *Leave anyway*. Quitting with a download under way asks as well. Either answer that means "wait" leaves everything open, the main window included.
- **When a link or a download misbehaves.** Minimail keeps the last 300 link, download and compose steps in memory, never on disk. *Copy activity* in Settings puts them on the clipboard to paste into a bug report. An address is noted by its site and page only: what a link carries (a token, a search, who a mail is to) is left out. Names of downloaded files are in it. It also notes which of a page's controls could pop a compose out (their labels only, read only, as a Gmail photo is for the avatar): groundwork for an option that pops replies out automatically. When a pop-up had no sender picture, the same list says what each read of the Inbox page found, in counts only.
- **When Minimail itself misbehaves.** Errors, crashed page or helper processes, and a few app-level events (start, settings that could not be saved, Windows signing out) are written to `%APPDATA%\minimail\logs\main.log`. It holds no addresses, subjects or links, only account ids. Past 512 KB it becomes `main.old.log` and a new one starts. An account page that crashes again right after being reloaded is left unloaded and marked *could not load* in the sidebar; selecting it tries again.
- **Popups.** A page's own windows (pop-out compose, print) open as child windows in the same session. Gmail can open a compose or a reply that way on request: hold <kbd>Shift</kbd> while clicking **Compose**, or while clicking a reply's pop-out arrows. Minimail does not do it for you.
- **Avatars.** Gmail accounts show your Google profile photo, cached in `settings.json`. Other accounts show the first letter of what they are called: their name where they have one, else their address. Until an address is known, the avatar is the service's mark (Gmail, Proton Mail) or its initial.
- **Names and colours.** Under **Accounts** in Settings an account can be given a name and a colour, to tell two on the same service apart. The name is used wherever the account is called for: the title bar, its tooltip (which then goes on to give the address), its pop-ups, the icon's menu and the *Compose from* list. The colour is worn as a ring inside the avatar. Neither changes the address, which stays what the account signs in with and what *Remove account* asks about. A name is one line of at most 40 characters; a colour is one of the eight offered, or any written `#rrggbb` in `settings.json`.
- **Service badge.** A small badge on the lower-left of each avatar says which service the account is on: the Gmail or Proton Mail outline in the service's colour, or the service's initial where it has no outline.
- **Title bar.** The logo and the wordmark on the left, then the active account (by its name where it has one, else its address) and the unread total as a small chip. The minimize, maximize and close buttons are Windows' own, drawn over the right end of the bar: Minimail sets their height and symbol colour, but Windows decides their shape and hover colours.
- **Window.** Size, position and whether it was maximized are remembered between runs. A window saved on a screen that is no longer attached comes back on the nearest one.
- **Zoom.** Each account keeps its own zoom: `Ctrl+=`, `Ctrl+-`, `Ctrl+0`, or Ctrl with the wheel. It is saved with the account and applied again whenever its page is loaded. Minimail's own bar does not zoom.
- **Find.** A box slides into the title bar. The page does the looking itself, so what it finds is marked the way the service's own page marks it; the box says how many there are and which one is in front. It closes when you switch accounts, and gives the page the focus back when it goes.
- **Icon next to the clock.** Minimail puts an icon in the notification area, with the unread count on it in red. Click it to bring the window in front; right-click it for every account, the mute choices, Settings and *Quit Minimail* — and, when a newer release has been heard of, a line that opens its page.
- **Keep running.** With *Keep running when the window is closed* on, the X and `Ctrl+W` only take the window out of sight. Minimail goes on checking for mail, a click on a pop-up or on the icon brings the window back, and quitting is *Quit Minimail* on the icon's menu. With *Start hidden when Windows starts Minimail* also on, a Minimail that Windows starts at login is only the icon. Both are off to begin with, so closing the window quits, as it always did.
- **New releases.** Once a day Minimail asks GitHub which release is the newest: a minute after it starts, and each hour after that only if the day has come round. It is one request to the repository's public list, made without an account and carrying nothing about you or your mail. When a newer release is found, **Updates** in Settings and the icon's menu say so, and both only open the release page in your browser. Nothing is downloaded and nothing is installed. *Check for new releases* under **Updates** turns the asking off.

## Shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl+1` … `Ctrl+9` | Switch to account N |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next account / previous account |
| `Ctrl+F` | Find in the mail window that has focus, else the active account. `Enter` and `Shift+Enter` step through what it found, `Esc` closes it |
| `Ctrl+W` | Close the window in front: a pop-out of its own, else Minimail's window — which, with *Keep running* on, only leaves the screen |
| `Alt+Left` / `Alt+Right` | Back / forward in the mail window that has focus |
| `Ctrl+=`, `Ctrl+-`, `Ctrl+0`, `Ctrl+wheel` | Zoom the mail window that has focus, else the active account. Kept per account |
| `Ctrl+Shift+B` | Hide or show the sidebar when Minimail's controls have focus. Mail pages keep their own shortcuts |
| `F5` / `Ctrl+R` | Reload the mail window that has focus, or the active account |
| `F12` / `Ctrl+Shift+I` | DevTools for the focused view |

<img src="docs/media/find.png" alt="Minimail's title bar with the find box open at its right end: the word looked for, how many were found and which one is in front, arrows to step through them, and a close button" width="720">

*Find in page: a box in the title bar, here over an account named Work.*

The Back and Forward buttons of a mouse do what `Alt+Left` and `Alt+Right` do.

Right-click for Cut, Copy and Paste, and for link and image actions. Right-click an account for *Load/Reload*, *Refresh avatar* (Gmail) and *Remove account* (it asks first, then clears that account's saved sign-in).

## Settings

The gear at the bottom of the sidebar. As in Windows' own Settings, the sections are listed down the left and one is shown at a time; Settings opens on the one last looked at. The arrow keys move through the list, and <kbd>Ctrl</kbd>+<kbd>Tab</kbd> steps through the sections from anywhere in the window. **Accounts** has one row per account: a box for its name, over its address, and the colours it can wear. **Notifications** has one row per account, drawn as in the sidebar, with its *Unread count*, *Sound* and *Pop-up* switches. **Email links** has *Default mail app* (making Minimail the one Windows opens for email links) and *Compose from* (which account email links open in). **Memory** has prefetch, how long until an idle account sleeps, and the unloading switches. **General** has the taskbar badge and *Keep running when the window is closed*, then start at login and *Start hidden when Windows starts Minimail*. **About** has the version, says whether a newer release is out (its entry in the list wears a dot while one is), with a button for its page or to check now, the *Check for new releases* switch, and *Copy activity*. The window keeps one size whichever section is showing; a section with more than fits scrolls.

`%APPDATA%\minimail\settings.json` (the previous version is kept as `settings.bak.json`):

```json
{
  "accounts": [{
    "id": "…", "provider": "gmail", "label": "you@gmail.com",
    "name": "Work", "color": "#f9ab00",
    "notify": { "count": true, "sound": true, "banner": true },
    "avatar": "data:image/jpeg;base64,…", "avatarSize": 128,
    "zoom": 1.25
  }],
  "activeId": "…",
  "sidebarCollapsed": false,
  "prefetchAccounts": true,
  "showBadge": true,
  "sleepAccounts": true,
  "dozeOthers": false,
  "sleepWhenAway": false,
  "launchOnStartup": false,
  "composeFrom": null,
  "mutedUntil": 0,
  "closeToTray": false,
  "startHidden": false,
  "checkUpdates": true,
  "update": { "checkedAt": 0, "latest": null, "available": null, "page": null, "failedAt": 0 },
  "winBounds": { "x": 120, "y": 80, "width": 1200, "height": 820, "maximized": false }
}
```

A missing `notify` switch means "on". `composeFrom` is the account email links from outside the app open in; `null` asks each time. `mutedUntil` is when the mute ends, in milliseconds; `0` is not muted, and `8640000000000000` is "until I turn it back on". An account's `zoom` is a factor (`1.25` is 125%), and a missing one is 100%. `winBounds` is where the window was last put, and `null` until it has been. `closeToTray` and `startHidden` are the two switches in **Windows** for running on past the window. An account's `name` and `color` are what **Accounts** in Settings sets, and either is left out while it has none. `checkUpdates` is the switch in **Updates**; `update` is what the last ask found — when it was (`checkedAt`), the newest release, and the one newer than this if there is — and `0` or `null` until there has been one.

## Known limits

- Minimail shows each service's own website, so its look and its speed are that website's.
- Accounts of services other than Gmail are shown as "Outlook", "Yahoo Mail" and so on until an address shows up in their page title. The service's own page goes on showing the address whatever the account is called in Minimail.
- The Gmail count marked `~` refreshes when the account next shows its Inbox.
- Gmail's feed reports its own total, which counts differently and can be far higher than the Inbox number. It is only shown for a Gmail account that has not displayed its Inbox since the app started.
- Reading the count from the title needs the service's interface language to be English ("Inbox").
- New mail that arrives while you have a conversation open is notified when you go back to the Inbox.
- With *Also unload the other services* on, the count of a Proton, Outlook, Yahoo or AOL account is only as fresh as its last check. Each check loads the page for about 10 seconds.
- With *Also unload the account on screen when away* on, coming back to Minimail after more than 10 minutes away reloads the account you were on. A compose box in the page, or a pop-out window of that account, keeps it loaded; a conversation you had open does not.
- Pasting images into a compose box, and attachment downloads, have only been tried with Gmail. Every way a page can start a download is exercised against a test service, but not with Proton Mail.
- Windows keeps the choice of default mail app in its own Settings. Minimail puts itself on the list and opens that page; the click is yours.
- Composing from an email link in Proton Mail follows the link format in Proton's own source. It has not been tried on a signed-in account.
- A sender’s picture on a pop-up is Gmail only, and only once that sender has been on the Inbox list in Minimail since it started: a pop-up often comes before the page has the new row, so one seen for the first time gets your account’s picture, and the next one for that sender has its own. It has been exercised against a test service laid out like Gmail’s Inbox, and read out of Gmail’s own code, but not yet watched on a live one.
- Which addresses a sign-in passes through is a list per service. An address outside it would still go to the browser; *Copy activity* in Settings says which one, in a line starting `navigate external`, `redirect external` or `window.open external`.
- For a service without a feed, the signed-out mark depends on its sign-in page being on an address Minimail keeps inside the app. What Proton Mail does when its session runs out has not been seen yet.
- The Back and Forward buttons of a mouse are taken from the commands Windows passes on. Whether a given mouse sends them that way has not been tried on a real one.
- Ctrl with the wheel zooms by the request the page passes on, which a test cannot produce: it has been tried with the keys, not with a wheel.
- Find has no switch for matching capital letters or whole words: it looks for the letters as typed, which is what the page itself is asked for.
- The icon next to the clock, *Keep running* and *Start hidden* have been exercised against a stand-in for the icon, so that no test puts one in a real notification area. What Windows does with `--hidden` at login has not been watched either.
- With *Keep running* on, Minimail ends for good through *Quit Minimail* on the icon's menu, or when `Minimail --quit` asks it to. Windows only.
- The ask for the newest release has been exercised against a stand-in for GitHub's answer on this machine, not made to GitHub itself from a test. GitHub answers it 60 times an hour from one address without an account; Minimail asks once a day, and once more after an hour when an ask came to nothing. A failed ask is also what being offline looks like.
- The message a Gmail pop-up opens is worked out from how Gmail writes its feed, and from the form of Gmail's addresses for one message. Both have been exercised against a test service, not watched on a live account. Where it misses, the Inbox opens, as it always did, and *Copy activity* says which of the two it went by, in a line starting `banner open`.
- Windows only.

## Development

Plain CommonJS and vanilla JavaScript on Electron, with no build step: `src/main.js` is the app. There is nothing to compile and no runtime dependency beyond Electron itself.

| Where | What |
| --- | --- |
| `src/main.js` | The app: window, sessions, account views, IPC, unread counts, unloading, links, downloads, email links, sender pictures, find, the icon next to the clock, the release check |
| `src/providers.js` | One entry per service: where to start, which hosts stay, which bridges signing in passes through, how to read its title, its colour and mark, where an email link composes, whether an account is signed out, where a feed entry's message is |
| `src/parsers.js` | Pure functions — titles, Gmail's feed, new-mail detection, the check-in rule, where a window goes, the zoom steps, what an account may be called — with the unit tests next door |
| `src/mailclient.js` | Pure data: what Windows needs in its registry to list Minimail as a mail app. `build/installer.nsh` takes it back out on uninstall (written, not yet exercised) |
| `src/updatecheck.js` | Pure rules for the newest release: what counts as a version, what GitHub's answer has to look like to be taken for one, when to ask (once a day), and what is kept — with the unit tests next door |
| `src/shell/`, `src/settings/`, `src/picker/` | The title bar and sidebar, the Settings window, and the *Send email from* picker |
| `src/preloads/shell.js` | The only bridge into a page. Mail pages get none. |
| `src/badge.js`, `src/png.js`, `src/marks.js` | The taskbar badge, the icon next to the clock, a small PNG encoder, the service outlines |
| `src/diagnostics.js` | The offline test harness |
| `src/bench.js` | The memory measurement, and the `senders` look at how Gmail’s Inbox page shows a sender’s picture |
| `scripts/` | The icon, the banner, the outlines, the demo settings for screenshots |

### Tests

```
npm test            # unit tests: no browser, no dependencies
npm run autotest    # smoke test: the bridge, layout, IPC guards, a name and a colour, the download toast
npm run leavetest   # short: unsaved changes and running downloads when closing or quitting, what Copy activity tells of a link, an account put to sleep while loading, what counts as a click
npm run experiment  # end to end: downloads, links, signing in, counts, toasts, a sender's picture on them, email links and the account picker, unloading, a signed-out account, where the window goes, the browser keys and zoom, a banner's message and its being taken back, a name and a colour for an account, the icon next to the clock, the newest release, the Windows registration
```

The last three are **offline**, and it is enforced rather than intended: they run in a throwaway profile against services that exist only on this machine (`127.0.0.1`, `127.0.0.2` and `localhost`), and cancel and report any request that tries to leave the machine.

The end-to-end run opens a window for about eight minutes, and whatever you type or click meanwhile reaches it. To keep it out of your way, start it on a desktop of its own (on Windows, `CreateDesktopW`) and set `MINIMAIL_EXPERIMENT_LOG` to a file: every line the run prints is written there as well, since nothing on that desktop has a console.

All four run on Windows, Linux and macOS for every push (`.github/workflows/test.yml`).

Diagnostics are available when running from source. `--probe` and `--bench` load mail pages from a separate profile copy. Both require `MINIMAIL_ALLOW_ACCOUNT_PAGES=1`. Set `MINIMAIL_PROBE_PROFILE` for `--probe` or `MINIMAIL_BENCH_PROFILE` for `--bench`. The benchmark keeps its window hidden by default and blocks known sign-in hosts. `--online` can show real sign-in and passkey prompts and requires `MINIMAIL_ALLOW_SIGNIN_PAGES=1`.

### Measuring memory

```
MINIMAIL_ALLOW_ACCOUNT_PAGES=1 MINIMAIL_BENCH_PROFILE=<a copy of the profile> npx electron . --bench
```

`--bench` prints what each process costs over a fixed timeline, so two runs compare: `MINIMAIL_BENCH_PLAN=plain` just settles, `frames` lists which process holds what, `doze` watches accounts unload and check in, `linger` times how soon an unloaded account's memory is back. `MINIMAIL_BENCH_SWITCHES` passes Chromium switches to try. The copy holds sign-ins: delete it afterwards. The numbers in [Memory](#memory) came from here.

`MINIMAIL_BENCH_PLAN=senders` is a look, not a measurement: it draws one Gmail Inbox off screen, never shows it, and writes down only the shape of what it finds: how many senders have a picture, the structure of a row, the shape of the picture addresses. `MINIMAIL_BENCH_LOG` is a file for what it says, for when it is run where it has no console. It shows a page only with `MINIMAIL_BENCH_SHOW=1`, which is safe only on a desktop nobody sees.

### The images

```
npm run banner      # docs/media/banner.png, from the app's own logo, wordmark and marks
```

`npx electron . --shot` renders the sidebar with the synthetic accounts in `scripts/demo-settings.json`, whose `previewCount` and `previewLoaded` say what unread count each shows and whether it shows as loaded rather than asleep. Set `SHOT_PAGE=scripts/demo-inbox.html` to put the made-up inbox page where the account being shown would be (`docs/media/window.png` is that shot). Set `SHOT=settings` to capture Settings (with `SHOT_SECTION` set to `accounts`, `notifications`, `email`, `memory`, `general` or `about` for the section shown, and `SHOT_MAIL_STATUS` set to `registered`, `default` or `none` for what its mail-app row says), `SHOT=welcome` to capture the welcome screen, or `SHOT=picker` to capture the *Send email from* window (with `SHOT_MAILTO` for the link it asks about), and `SHOT_FIND=1` to capture the window with the find box open (`docs/media/find.png` is that picture's title bar). Use synthetic fixtures for screenshots intended for publication. The benchmark's `shot` plan captures offscreen and may contain provider-specific content from the profile copy.

### Timing overrides, for tests

`MINIMAIL_SLEEP_MS` and `MINIMAIL_POLL_MS` (auto-sleep delay and polling interval), `MINIMAIL_DOZE_MS` (time between checks), `MINIMAIL_SETTLE_MS` and `MINIMAIL_ZERO_MS` (how long a checked page's count must hold, and how long a zero must), `MINIMAIL_CHECKIN_MS` (how long a check may last), `MINIMAIL_SIGNIN_MS` (how long a sign-in page has to stay before its account counts as signed out), `MINIMAIL_RELEASE_MS` (how long an answer about the newest release may take) and `MINIMAIL_RELEASE_START_MS` (how long after it starts that Minimail first asks). `MINIMAIL_DEBUG=1` enables verbose logging. `MINIMAIL_DOWNLOADS_DIR` saves attachments somewhere other than `Downloads`; the tests set it, so nothing they download reaches the real folder.

## Licence

MIT — see [LICENSE](LICENSE). Anyone may use, change and redistribute Minimail for anything, commercially included, on two conditions: the copyright and permission notice stays with it, and it comes with no warranty.

It covers Minimail's own code. The names and marks of Gmail, Proton Mail, Outlook, Yahoo Mail and AOL are not covered by it: they belong to their owners.

## Credits

Inspired by Kiwi for Gmail.

The Gmail and Proton Mail outlines come from [Simple Icons](https://simpleicons.org), released into the public domain. Gmail, Proton Mail, Outlook, Yahoo Mail and AOL are names and marks of their owners, and Minimail is not affiliated with or endorsed by any of them: it shows each service's own website, where you sign in as you would in a browser.
