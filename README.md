# Claude Auto Shutdown

Shuts Windows down automatically once Claude Code (in the Claude desktop app or the CLI) has finished working.

## Usage

1. Double-click **Claude Auto Shutdown** on the Desktop (or open `release\Claude Auto Shutdown-win32-x64\Claude Auto Shutdown.exe`).
2. Press **Start watching** before you go to bed and leave the app running. You can close the window: the app keeps watching from the tray.
3. Once Claude has been idle for 5 minutes in a row, the app counts down 5 minutes, checks once more, then runs `shutdown /s /f /t 0`. That is about 10 minutes after the work finishes.

During the countdown, the app cancels by itself if Claude starts working again or someone moves the mouse. Everything is adjustable under **Settings**, including the language: English (the default) or Thai.

### Running in the background

With **Run in background** on (the default), closing the window never quits the app. It stays in the tray, under the **^** arrow next to the clock:

- Click its icon to open the window again. Starting the app again from the Desktop shortcut also brings the window back.
- To quit, right-click the icon and choose **Quit**.

With the setting off, closing the window quits the app, unless it is watching. While it runs in the background without watching, the app does not check Claude at all; checks resume when the window opens or watching starts.

## How detection works

- Each session writes `%USERPROFILE%\.claude\sessions\<pid>.json` with the status `busy`, `idle`, `waiting` or `shell`. The app also checks that the session's process is really still running.
- **Waiting for an answer** (a permission prompt, a question, a plan or an MCP input request; status `waiting`): counts as finished after 5 minutes.
- **Background commands**: the app waits as long as they show activity (CPU, disk or network I/O, output, new processes). A command that ends by itself, such as a test or a build, is waited for until it is done, even while it is quiet; only after 3 hours with no activity at all does it count as stuck. A server left running (it listens on a port) stops counting after 20 quiet minutes. Each command is judged by itself.
- **Detached work** (`nohup ... &`, `Start-Process`) is traced back to the session that started it and waited for while it is active, up to 20 quiet minutes. Programs with a window, such as a browser Claude opened, do not count.
- **Subagents and workflows** that are still working keep the app waiting. So does a `/loop`, whether it uses ScheduleWakeup or CronCreate, until its next run.
- **Remote Control** (`claude rc`, or a session driven from the Claude mobile app or claude.ai) runs on this PC and is detected like any other session. On top of that:
  - a reminder or scheduled task Claude sets for itself (`send_later`, `create_trigger`) keeps the app waiting until it runs;
  - a PR it watches for CI results and reviews (`subscribe_pr_activity`) keeps it waiting for an hour after the last activity.
- A session that says `busy` but has been silent for more than 45 minutes, and fits none of the cases above, counts as finished. While a tool call (a long MCP call, say) still has no result, that is 3 hours.
- If the status cannot be read, the PC is never shut down.

Every case, the test that covers it, and the known limits are listed in [docs/detection-cases.md](docs/detection-cases.md).

## Limitations

- Work that does not run as a Windows process Claude started (`docker run -d`, jobs left in WSL, remote machines) cannot be seen. Neither can detached work whose session has closed.
- If Claude runs as administrator but this app does not, command lines may be unreadable. The app then relies on the `shell` status and process creation times.
- Claude in WSL, or with another `CLAUDE_CONFIG_DIR`, is not seen. You can point "Claude folder" in Settings at one folder at a time.
- The app reads Claude Code's internal file formats, which can change in an update. It watches for that by itself: a session status it does not know, or a transcript still mid-turn with no status file, keeps the PC on and shows a warning in the window and the log. `npm run detect -- --full` shows everything the detector sees.
- While watching, the app keeps Windows from sleeping (the screen can still turn off). Closing the lid or pressing the power button still puts the PC to sleep.
- Shutting down ends Remote Control, since it runs on this PC: the phone can no longer reach it. Press **Stop watching** on nights you want to keep sending work from the phone.

## Log

While watching, the log also says when each chat finished, by its title: which one ended, which counts as finished and why (an unanswered prompt, a weekly limit), which went on after that, and which was closed. A chat that was already done when you started watching is not listed.

The log is stored in SQLite at `%APPDATA%\Claude Auto Shutdown\logs.sqlite` and kept for 7 days. Older entries are deleted when the app starts and every hour after that.

The table is `events`, with the columns `id, at, level, message, code, params`. `code` and `params` let the window show each entry in the selected language. `message` holds an English copy for reading the file directly.

## Development

```bash
npm install
node node_modules/electron/install.js   # Electron 45 does not download its binary during npm install
npm start            # run the app
npm run start:dry    # run in test mode (never really shuts down)
npm test             # unit tests plus accelerated overnight simulations
npm run e2e          # one full dry-run cycle of the real app
npm run detect       # show what the detector sees right now (--full also inspects processes)
npm run package      # build the .exe folder in release/
npm run shortcut     # create a Desktop shortcut (after package)
```

All user-facing text lives in `src/shared/i18n.ts`, in English and Thai. A test checks that every text exists in both languages with the same parameters.

The icon: `assets/icon.svg` is the favicon. The `.ico` and `.png` files are drawn from the same shape in `src/main/icon.ts` on every `npm run build`.

App flags: `--dry-run` forces test mode, and `--hidden` starts the app hidden in the tray.
