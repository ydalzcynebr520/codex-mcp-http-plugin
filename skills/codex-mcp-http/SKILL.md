---
name: codex-mcp-http
version: 1.0.0
description: Guide Codex to use the codex_http_tools MCP server exposed by the local Codex MCP HTTP plugin.
author:
  name: ydalzcynebr520
  url: https://github.com/ydalzcynebr520
---

# Codex MCP HTTP

Use the `codex_http_tools` MCP server when the user wants to inspect or control the Windows machine that runs the plugin.

## Tools

- `get_system_info` — hostname, OS version, CPU, memory and disk summary.
- `run_powershell` — run a PowerShell command and return stdout and stderr.
- `read_file` / `write_file` — read or write text files.
- `list_directory` — list files and folders.
- `take_screenshot` — capture the current desktop session to a PNG file.
- `clipboard` — read or write the Windows clipboard.
- `http_fetch` — fetch an HTTP or HTTPS URL and return its body.
- `open_url` — open a URL in the default browser.
- `wait` — pause for a number of milliseconds.

## Guidance

1. Call `get_system_info` first when you need quick host details.
2. Keep `run_powershell` commands small and non-destructive; confirm with the user before writing or deleting files outside the task workspace.
3. Prefer `http_fetch` when only text content from a URL is needed.
4. Summarize large tool output instead of pasting it verbatim.
