---
description: Choose the synced folder (Google Drive, OneDrive, Dropbox, iCloud) that holds Agent Drive memory on this device
argument-hint: "[folder]"
---

Set up where Agent Drive keeps memory on this device.

1. If a folder was given ("$ARGUMENTS" is not empty), call the agent-drive `memory_setup` tool with `data_dir` set to it and skip to step 4.
2. Otherwise call `memory_setup` with no arguments. It shows the current folder and the cloud folders found on this device.
3. Show the user the options in a short numbered list and ask which one to use. Recommend the first suggested folder. Tell them to use the same folder on every device. Wait for their answer, then call `memory_setup` with `data_dir` set to the chosen path.
4. Report the result in one or two lines. Mention that other devices need Agent Drive installed and pointed at the same folder, and that Codex can share the memory by running `node <plugin folder>/install.mjs --agents codex --data "<that folder>"`.
