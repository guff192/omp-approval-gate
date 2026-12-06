# Approval gate

An extension that decides whether each tool call of the agent runs, using rules and the user's answers.

## Language

**Gate**:
The extension that stops a **Gated call** and decides whether it runs.
_Avoid_: Guard, hook, filter

**Gated call**:
A call to a tool the **Gate** covers. It runs only after a **Rule** or an **Approval** allows it.
_Avoid_: Request, action

**Read tools**:
The tools that read files or search them without changing anything: read, grep and glob.
_Avoid_: Search tools, viewers

**Rule**:
One allow or deny entry for a tool or command word, with optional folders. A deny **Rule** with folders creates a **Protected folder**.
_Avoid_: Policy, permission

**Protected folder**:
A folder named in a deny **Rule**. A **Gated call** that touches it is blocked without a **Prompt**.
_Avoid_: Blocked path, NDA folder, restricted folder

**Prompt**:
The question the **Gate** shows the user for a **Gated call** that no **Rule** or **Approval** settles.
_Avoid_: Dialog, confirmation

**Approval**:
The user's answer to a **Prompt**. It covers one call, one exact call, or every call of one tool, until omp exits.
_Avoid_: Permission, grant

**Alert**:
The sound and the banner that tell the user a **Prompt** is waiting.
_Avoid_: Notification, ping
