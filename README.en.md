# Dream Skin for Magpie

A [Magpie](https://github.com/yetone/magpie) plugin that applies a complete theme to Codex on Windows. It includes a theme manager and a community market. After installation, open **Codex Dream Skin** from the Magpie sidebar.

<p align="center">
  <img src="./docs/screenshot.png" alt="Dream Skin for Magpie management page" width="860">
</p>

> English documentation · [中文说明](./README.md)

## What this plugin does

Codex has no built-in theme manager, and its normal launch path does not open the debugging port required by the skin injector. This plugin completes the whole chain:

1. Deploys the theme engine and bundled themes after installation.
2. Creates a `Codex` shortcut on the current user's Desktop and in the Start Menu.
3. Starts Codex with the debugging port when that shortcut is used.
4. Connects the background injector to that port and applies the selected theme.
5. Checks the debugging port and injector identity after Codex updates or restarts, then rebuilds or reconnects when needed.

From the Magpie sidebar you can switch themes, restore the stock appearance, edit local themes, or install themes from the community market.

## Requirements

| Item | Requirement |
| --- | --- |
| OS | Windows 10 / 11 |
| Codex | Official Microsoft Store / MSIX package named `OpenAI.Codex` |
| Magpie | Installed and running |
| Node.js | No separate installation required; the plugin uses the local Node.js runtime or Magpie's runtime |
| Permissions | Normal user; administrator rights are not required |

Only the official Store build of Codex is supported. Portable or non-store installs are not recognized.

## Installation

### Install from Magpie's plugin market (recommended)

1. Open **Plugins → Discover** in Magpie.
2. Search for `Dream Skin for Magpie` or `codex-dream-skin`.
3. Check the author and repository. Magpie marks this GitHub plugin as **unreviewed**. Read the installation prompt and install and enable the plugin if you trust the source.
4. Open **Codex Dream Skin** from the Magpie sidebar.

The version shown in Discover can lag behind GitHub. To update an existing copy, select **Update** for this plugin under **Plugins → Installed**, then reopen the page from the sidebar. If actions keep returning `主题服务尚未就绪` after an update, restart Magpie first. If an older worker is still running, save your work, sign out of Windows, sign back in, and open Magpie.

If the market entry is not visible yet, add the GitHub repository directly:

```text
github:Zyd-cloud/codex-dream-skin
```

### Install from a command line

```powershell
magpie plugin add github:Zyd-cloud/codex-dream-skin
magpie plugin on codex-dream-skin
```

If `magpie` is not in `PATH`, use the full path to the Magpie executable.

## What happens after the first install

The background worker performs initial setup automatically:

- Copies the engine to `%LOCALAPPDATA%\CodexDreamSkin\engine\`.
- Imports bundled themes and activates the default theme, **周青眉**.
- Creates `Codex.lnk` on the current user's Desktop.
- Creates `Codex.lnk` in the current user's Start Menu.
- Starts the background injector and process watcher.

Shortcut paths are resolved from the current user profile. They are never hard-coded to a particular username:

```text
C:\Users\<your username>\Desktop\Codex.lnk
C:\Users\<your username>\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Codex.lnk
```

If your Desktop is redirected to OneDrive or another folder, the shortcut is created in the actual Desktop folder.

The shortcut points to `%LOCALAPPDATA%\CodexDreamSkin\launch-codex-hidden.vbs` for the current user. The hidden launcher then starts the real launcher, which:

- Waits for the previous Codex instance to release its profile lock.
- Starts Codex through Windows package activation so the taskbar icon is correct.
- Adds `--remote-debugging-port=9335` so the injector can connect.
- Reuses an existing healthy debugging port instead of starting a second Codex.

The plugin repeats bootstrap every six hours. If you delete the shortcut, it will be recreated. To stop shortcut creation, create this marker before enabling the plugin:

```powershell
New-Item "$env:LOCALAPPDATA\CodexDreamSkin\no-shortcuts.flag"
```

The marker only prevents future creation; it does not remove existing shortcuts.

## Daily use

### Start Codex

Use the new `Codex` shortcut on the Desktop or in the Start Menu.

Starting Codex from the original entry may still recover automatically, but the first attempt can wait while the plugin detects the missing debugging port and rebuilds Codex. Use the plugin-created shortcut for immediate results.

### Open the management page

Find **Codex Dream Skin** in the Magpie sidebar and click it.

Starting with 1.1.9, the page uses Magpie's local page service when available. Switching themes and loading previews through this service avoids repeated option saves that can restart the plugin host. Keep the service page's full address and the plugin's `page/connection.js` file private. Both contain a connection key for your installation.

The page header shows:

- Number of local themes
- Active theme
- Codex and injector status

### Manage local themes

| Action | Result |
| --- | --- |
| **Use** | Switches the theme immediately; Codex does not restart |
| **Edit** | Changes name, appearance, task mode, safe area, focus point, and related settings |
| **Delete** | Removes a local theme; the active theme must be switched out first |
| **Apply skin** / **Apply again** | Re-injects the current theme; Codex is not restarted when it already runs with the debugging port |
| **Restore stock appearance** | Temporarily removes all skin changes and returns Codex to its native UI |
| **Refresh** | Reloads state and refreshes previews |

**Apply skin** and **Apply again** first check how Codex was started:

- Running with the debugging port (CDP): the plugin re-attaches the injector and applies the theme without restarting Codex.
- Running without the debugging port: the plain instance is closed, Codex is started again in CDP mode, and the theme is applied afterwards. The page says a restart is needed and it takes about half a minute.

The Codex status in the page header shows which case currently applies.

### Use the community market

1. Click **Load market**.
2. Search by theme name or author.
3. Open a theme card to preview it.
4. Click **Install**. The plugin downloads the package, verifies its size and SHA-256, installs it, and applies it.

The catalog comes from [dreamskin.cc](https://dreamskin.cc/gallery). Licenses are declared by theme authors in `manifest.json`. Check the author's page and the package manifest before reusing a theme. This plugin verifies package integrity and installs it; it does not change licensing information.

## Automatic recovery after Codex updates

Codex may restart itself after an update without the debugging port the plugin needs. The plugin then:

1. Detects that the port disappeared.
2. Rebuilds Codex immediately if an already-running Codex process has settled without a debugging port.
3. Waits briefly if Codex is still starting.
4. Starts Codex with the correct arguments.
5. If the old instance does not exit during the graceful-close window, force-closes only processes belonging to the official Codex package, then starts the debugging instance.

This applies only to the official Store build and waits for a normal close first. If an external window manager starts a plain Codex again, the plugin detects and cleans up that replacement before retrying the debugging launch.
6. Replaces the injector when it is still bound to an obsolete browser identity, then reconnects.

You normally do not need to restart Codex manually. The page may briefly show the injector as stale; it returns to normal automatically after recovery.

## If the Magpie plugin host restarts

While the plugin is enabled, the host checks the background worker periodically and tries to start it again if it exits. The page retries status checks automatically. After a restart, the worker reads saved results and can retry interrupted refreshes, catalog requests, and preview downloads.

If the worker cannot confirm whether a switch, edit, deletion, or installation took effect, it will not repeat the operation automatically. If you see `无法确认上次操作结果` or a timeout, wait for the page to reconnect, then click **Refresh**. Check the active theme and local library before trying again.

## Where data is stored

The default directory for themes, settings, and worker records is shown below.

```text
%LOCALAPPDATA%\CodexDreamSkin\
```

| Path | Description |
| --- | --- |
| `engine\` | Deployed engine scripts and assets |
| `themes\<id>\` | Local theme library |
| `active-theme\` | Currently active theme |
| `images\` | Archived background copies; cleaned up automatically |
| `paused` | Present while stock appearance is active |
| `settings.json` | Debugging port and other small settings |
| `launch-codex.ps1` | Codex launcher |
| `launch-codex-hidden.vbs` | Console-free launcher wrapper |
| `launch.log` | Launcher decision log |
| `plugin-autostart.log` | Plugin, injector, and health-check log |
| `codex-watch.log` | Codex process lifecycle log |
| `state.json` | Cached Codex and injector identity |
| `page-command.json` and `claims` | Latest page request and recent operation results |
| `page-service.json` | Local page service connection key. Keep this file private. |

## Uninstall

1. Choose **Restore stock appearance** on the plugin page, then remove the plugin in Magpie.
2. Allow about two minutes for the worker to confirm removal and exit. This gives Magpie time to complete an update.
3. Keep your local themes and settings for a future install, or delete `%LOCALAPPDATA%\CodexDreamSkin\` and the Desktop and Start Menu shortcuts created by this plugin.

To temporarily return to Codex's native UI, use **Restore stock appearance** in the page. No uninstall is needed.

## Troubleshooting

Check the status in the page header first. If the injector is shown as stale, click **Refresh**. If it does not recover, inspect the logs.

```powershell
$s = "$env:LOCALAPPDATA\CodexDreamSkin"
Get-Content "$s\plugin-autostart.log" -Tail 30
Get-Content "$s\launch.log" -Tail 20
Get-Content "$s\codex-watch.log" -Tail 30
```

| Symptom | Likely cause and action |
| --- | --- |
| `暂时无法连接主题服务` or `主题服务尚未就绪` | Wait for the page to reconnect. If it stays offline or shows `主题服务连接已失效`, check that the plugin is enabled and reopen it from the Magpie sidebar. |
| `另一项操作正在进行` | Wait for the previous operation to finish. If you have multiple pages open, check the result in one of them first. |
| Page keeps showing `state.js 尚未生成` | The plugin worker did not start. Confirm the plugin is enabled in Magpie, then restart Magpie. |
| Skin does not apply and status shows `injector=stale` | Codex identity changed after an update or restart. Click **Refresh** and wait for automatic recovery. |
| Taskbar shows the blue badge icon | Codex did not start through package activation. Restart it with the plugin-created `Codex` shortcut. |
| Market fails to load | Network unavailable or dreamskin.cc is temporarily down. Click **Load market** again later. |
| Installing a market theme fails with `cannot find an overload for "ExtractToDirectory"` | Older releases unpacked through a system module that breaks when a PowerShell 7 module path is inherited. Since 1.1.7 the plugin unpacks packages itself and keeps PowerShell 7 modules away from Windows PowerShell. |
| The page says `未就绪` | Check the error at the top, the official Store build of Codex and the installed plugin files. Click **Refresh** after fixing the problem. The plugin also retries failed setup every minute. |
| Codex closes and will not reopen | Check `launch.log` for `waiting`. The launcher waits for the old instance to release its profile lock. |

The health check runs every ten minutes by default and writes a baseline once per day when everything is normal. To run it more often while debugging:

```powershell
$env:CODEX_DREAM_SKIN_HEALTH_MS = "3000"
```

## Local page service and debugging ports

The page service listens only on `127.0.0.1:34974` by default. If `plugin-autostart.log` keeps reporting `page service unavailable` with `EADDRINUSE`, set the plugin's `port` option to an unused port (1024–65535) and reopen the page from the sidebar.

The injector connects to Codex's debugging port, which defaults to `9335`. The `CODEX_DREAM_SKIN_PORT` environment variable overrides this setting.

Most users do not need to change this port. If another program occupies `9335`, close it, then restart Magpie and the plugin.

## Project layout

```text
index.mjs                 Magpie entry point that starts the page service and checks the worker
page-service.mjs          Local page service for status, previews, and commands
worker.mjs                Long-lived process for bootstrap, supervision, commands, state, and health checks
psenv.mjs                 Picks the PowerShell module path for child processes
proclive.mjs              Liveness checks for the worker lock
page/                     Management page
engine/assets/            Rendering assets
engine/scripts/           Injector, control, bootstrap, supervision, and Codex watcher scripts
launcher/                 Codex launcher and console-free wrapper
themes/                   Bundled themes
docs/screenshot.png       README screenshot
tests/                    Headless browser tests and engine regression tests
```

The page runs in a sandboxed Magpie iframe. Magpie Web proxies requests to the local page service. If the initial page cannot load the service connection details, it can still read `state.js` and submit commands through `options.request`. This fallback can restart the plugin host on Windows.

## License

[AGPL-3.0-only](./LICENSE). Third-party attribution and modification details are in [THIRD_PARTY.md](./THIRD_PARTY.md).

Unofficial. Not affiliated with OpenAI.
