# Changelog

All notable changes to Kip are documented in this file.

Format: a `## [<version>] - <date>` heading per release. The release workflow reads the section
matching the tag and uses it both as the GitHub Release body and as the in-app update prompt
(`latest.json` → `notes`). Keep the first ~500 characters user-facing and self-contained — that is
what the update prompt shows.

If a tag has no matching section here, the workflow falls back to GitHub's generated release
notes, so a release never ships with an empty body. Adding the section is still preferred.

How to write the next entry — copy the shape below, replace the version and date, and describe
only what users will notice (no internal refactors, no commit hashes):

    ## [0.2.24] - YYYY-MM-DD

    One sentence that stands on its own — this is what the in-app update prompt shows.

    ### Added
    - ...

    ### Fixed
    - ...

Keep that template indented by four spaces. The workflow extracts a section by literal `## ` heading
match and does not strip HTML comments, so an unindented example heading here would be published as
release notes for a future tag.

## [0.2.24] - 2026-12-07

Kip 0.2.24 refreshes the app icon to the unified family design; nothing else changes.

### Changed
- App icon updated to the unified family design.

## [0.2.25] - 2026-12-09

Kip 0.2.25 refines typography and surface polish with offline Space Grotesk, tabular numerals, subtle top rim highlights, quintic motion, and crisp Lucide SVG icons in the update pill.

### Changed
- **Visual polish** — adopted offline Space Grotesk typography, tabular numerals for counters and timings, subtle top rim highlights, and quintic press motion.
- **Crisp SVG icons** — replaced Unicode symbols in the update pill with Lucide SVG icons.

## [0.2.26] - 2026-12-14

Kip 0.2.26 fixes CJK sizing inside Markdown inline code and aligns keyboard shortcut badges cleanly with system modifier symbols, while preserving updater relaunch logs on failure.

### Fixed
- **Inline code CJK sizing:** Markdown inline code now uses a `size-adjust` monospace alias at `1em` so Chinese and other CJK characters render at full body size instead of shrinking alongside monospace Latin text.
- **Shortcut badge alignment:** keyboard shortcut `<kbd>` badges now use the system sans-serif stack so modifier symbols (`⌘`, `⌥`, `⇧`, `⌃`, `↵`) align cleanly with key labels.
- **Self-updater diagnostics:** retained `apply.log` when relaunching after an update fails.

## [0.3.1] - 2026-12-26

Kip 0.3.1 stops the sidebar running dot from relighting after a turn ends, keeps the workspace you picked when background sync or rapid switching is involved, and refines chat typography.

### Fixed
- **Running dot:** the sidebar conversation dot no longer turns off then gets lit again by a background refresh for up to 15 seconds after a turn ends, including turns that end with an error.
- **Workspace switching:** rapidly switching workspaces no longer shows the previous workspace's conversation list, and background sync no longer switches you back to the workspace you left.

### Improved
- **Chat typography and layout:** automatic spacing between Chinese and Latin text, strict line breaks and balanced headings in chat markdown; the reading column stays at its original width.

## [0.3.0] - 2026-12-15

Kip 0.3.0 adds full Model Context Protocol (MCP) support, reusable Skills, and a one-click `cue` Computer Use preset for native desktop automation with explicit per-action safety approval.

### Added
- **MCP client & management UI:** connect external MCP servers over `stdio`, Streamable HTTP (`2025-03-26`), or Legacy SSE (`2024-11-05`) with `~/.kip/mcp.json` persistence (Claude/Cursor compatible), tool inspection, connection testing, and per-server isolation.
- **Skills discovery & on-demand loading:** automatically scan `~/.kip/skills`, project `.kip/skills`, `skills/`, and `SKILL.md` with YAML frontmatter; enable/disable skills in Settings and load full instructions on demand via `load_skill`.
- **`cue` Computer Use preset:** one-click integration with open-source `cue-mcp`, automatic binary detection, non-prompting macOS Accessibility / Screen Recording TCC status checks, and mandatory high-risk approval on every desktop action.
