# Approval gate

`approval-gate.ts` asks you before the agent runs `bash`, `write`, `edit`, `ast_edit`, `eval`, `read`, `grep` or `glob`. Rule files can allow or deny calls by path, so the gate asks only about the rest. A deny rule can protect a folder, for example one covered by an NDA.

## Install

Requires omp with extension support.

```
omp install github:guff192/omp-approval-gate
```

To work on the extension, clone the repo and link it instead. The link follows your edits, and the repo stays the only copy:

```
git clone git@github.com:guff192/omp-approval-gate.git
omp plugin link ./omp-approval-gate
```

Restart omp after installing. To remove it, run `omp plugin uninstall omp-approval-gate`.

Do not also copy `approval-gate.ts` into `~/.omp/agent/extensions/`. omp would load the gate twice and ask twice.

The sound and the desktop banner need macOS (`afplay`, `osascript`). On other systems the gate asks and applies rules as usual, and `/gate-sound` and `/gate-notify` say they need macOS.

## What happens on a gated call

1. The gate reads the paths the call touches.
2. It reads the rule files. A matching deny rule blocks the call with the reason `Blocked by rule: ...`.
3. A call you approved earlier in this session runs.
4. A call that the allow rules fully cover runs.
5. Any other call needs your answer. With no UI (print mode, subagents) the gate blocks it with "approval required and no UI is available".

Approvals from the prompt last until omp exits. Main agent and subagents share them. A subagent cannot show a prompt, so approve the tool or the call in the main agent first.

## Prompt choices

| Choice | Effect |
|---|---|
| Yes | Runs this call. The gate asks again next time. |
| Yes, this exact call for this session | Runs this call, and skips the prompt for a call with the same tool and the same input. |
| Yes, any call of this tool for this session | Skips the prompt for every call of this tool. Deny rules still apply. |
| Yes, and always allow `<folder>` for `<tool>` | Saves an allow rule to the user rule file. Shown only when the gate can read every path of the call. |
| No | Blocks the call with the reason "Blocked by user". |
| No, with a reason | Asks for a text. The model gets your text as the block reason. An empty text gives "Blocked by user". |

Escape counts as No.

The "always allow" choice names the folder of each path. A bash call with one command word, such as `git`, saves the rule under that word. A call with several command words saves it under `bash`. A call with several folders saves one rule per folder.

## Prompt sound

While a prompt waits, the gate stays quiet for 20 seconds. Then it plays `Glass.aiff` with `afplay` every 15 seconds until you answer. A prompt you answer within 20 seconds makes no sound.

| Command | Effect |
|---|---|
| `/gate-sound off` | Turns the sound off. |
| `/gate-sound on` | Turns the sound on. |
| `/gate-sound` | Switches between on and off. |

The setting lives in memory. Every new omp process starts with the sound on. A change applies to the open prompt too: if you turn the sound off while a prompt waits, the next ping is skipped.

To change the sound, the delay or the repeat time, edit `ALERT_SOUND`, `ALERT_DELAY_MS` and `ALERT_REPEAT_MS` near the top of `approval-gate.ts`.

## Prompt notification

When a prompt opens, the gate shows a macOS banner at once with `osascript`. The banner has three lines:

- Title: `omp: <session>`. The session is the name you set, or the first 8 characters of the session id. A subagent adds its name, for example `omp: work (explore)`.
- Subtitle: `Allow <tool>?`
- Text: the first line of the command, code or path.

| Command | Effect |
|---|---|
| `/gate-notify off` | Turns the banner off. |
| `/gate-notify on` | Turns the banner on. |
| `/gate-notify` | Switches between on and off. |

The setting lives in memory, and a new omp process starts with the banner on. `/gate-sound` does not change it. macOS may ask for notification permission for your terminal app the first time. If no banner shows, check System Settings, Notifications.

### Closing the banner after you answer

When you answer, cancel with Escape, or the prompt fails, the gate closes its banner. It finds the banner in Notification Center by its title and runs the banner's Close action. Two settings must be in place:

1. System Settings, Notifications, Script Editor, Alert Style: **Persistent**. A Temporary banner fades by itself and stays in the Notification Center list, where the gate cannot reach it.
2. System Settings, Privacy and Security, Automation: your terminal app may control System Events.

Without the second setting the gate shows one warning in the UI and leaves the banner. A prompt you answer in under half a second can close before the banner draws. The gate waits 0.5 seconds before it closes the banner, which covers most of those cases.

## Rule files

| File | Relative paths |
|---|---|
| `~/.omp/agent/approval-gate.json` | Not allowed. Use an absolute path or `~`. |
| `<project>/.omp/approval-gate.json` | Resolved against the project root, the folder that holds `.omp`. |

The gate reads both files on every gated call, so an edit applies at once. Project rules add to user rules.

```json
{
  "rules": [
    { "tool": "write", "effect": "allow", "paths": ["~/Projects/evm-site"] },
    { "tool": "git",   "effect": "allow", "paths": ["~/Projects"] },
    { "tool": "bash",  "effect": "deny",  "paths": ["~/.ssh", "/etc"] },
    { "tool": "eval",  "effect": "allow" },
    { "tool": "*",     "effect": "deny",  "paths": ["~/.omp/agent"] }
  ]
}
```

### Fields

| Field | Required | Meaning |
|---|---|---|
| `tool` | yes | A tool name (`write`, `edit`, `ast_edit`, `eval`, `bash`, `read`, `grep`, `glob`), a bash command word (`git`, `rm`), or `*` for every gated call. |
| `effect` | yes | `allow` or `deny`. |
| `paths` | no | A list of folders. A rule covers a folder and everything below it. Without `paths`, the rule matches every call of its `tool`. |

### How rules combine

- Deny wins over allow, and over an approval from the prompt.
- A deny rule with `paths` blocks a call when any path of the call is inside one of those folders.
- An allow rule with `paths` covers a call only when every path of the call is inside an allowed folder. Several allow rules for the same tool add up.
- A call that no allow rule covers goes to the prompt.

### Protecting a folder from reading

A deny rule makes its folder a protected folder. For `read`, `grep` and `glob`, the gate also blocks a call that would expose the protected folder without naming it:

| Call | Blocked when the protected folder is |
|---|---|
| `read` of a folder | Within the two levels the listing shows. A listing shows names, not contents. |
| `grep` or `glob` | Anywhere below the searched folder, at any depth. |

The reason tells the model to use a narrower path. `bash`, `write` and `edit` do not use this check, because the working folder always counts as a path of a bash call, and every command run in the parent project would then be blocked.

A rule with `"tool": "*"` covers the read tools too. This blocks every gated tool for `~/Work/nda`:

```json
{ "rules": [ { "tool": "*", "effect": "deny", "paths": ["~/Work/nda"] } ] }
```

### Which paths a call touches

| Tool | Paths |
|---|---|
| `write` | The `path` field. |
| `edit` | Each `[path#TAG]` header of the edit input. |
| `ast_edit` | Each entry of `paths`. A glob counts as its leading folder, so `src/**/*.ts` is `src`. |
| `eval` | None. The gate cannot read code. Only a rule with no `paths` covers an `eval` call. |
| `bash` | The working folder, plus every word of the command that has a `/`, is `.` or `..`, or names an existing file. |
| `read` | Each entry of `path`, a list separated by `;`. A selector such as `file.ts:50-100` is cut off. URLs and internal URLs such as `https://...` and `skill://x` are not files, so a call with only those is not gated. A `file://` URL counts as its file. |
| `grep`, `glob` | The same as `read`. With no `path`, the working folder. A glob counts as its leading folder. An entry that starts with `!` is an exclusion and is ignored. |

The gate expands `~`, resolves relative paths against the working folder, and follows symlinks before it compares. On macOS `/tmp` becomes `/private/tmp`. A rule you write as `/tmp/x` still matches.

### Bash commands

The gate splits a command at `&&`, `||`, `;` and newlines, and checks each part by itself. Every part needs an allow rule, and one deny match blocks the whole call.

The gate cannot read these, so the call goes to the prompt. Only a rule with no `paths` covers it, or a deny rule with no `paths`:

- pipes, redirects, subshells, `$(...)`, backticks, variables, globs and braces
- an open quote, or a comment
- a leading variable assignment such as `FOO=1 cmd`
- wrapper commands: `cd`, `pushd`, `popd`, `source`, `.`, `eval`, `exec`, `sudo`, `env`, `xargs`, `sh`, `bash`, `zsh`, `nohup`, `time`, `command`, `builtin`, `watch`

The working folder always counts as a path of a bash call. To allow `ls` in a folder, allow that folder.

### A bad rule file

If a file has bad JSON or a bad rule, the gate ignores every rule in that file and shows a warning that names the file. Its deny rules stop working until you fix it. The gate then prompts as if the file did not exist.

## Not covered

- Tools other than the eight above are not gated, such as `todo`, `task` and `web_search`.
- Reading a protected folder through `bash` is blocked only when its path appears in the command text. Pipes, variables and globs go to the prompt, so you decide.
- The gate does not stop a command from touching a path it cannot read from the command text.
- Approvals from the prompt are not saved, except through the "always allow" choice.
