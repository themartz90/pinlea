# Product scope, version 1

This document outlines Pinlea's core requirements, interface direction, and deliberate v1 scope boundaries.

## What OpenKeep should feel like

OpenKeep is for someone who wants to capture a thought, check a list, or find a saved detail quickly, on their own server. The note board and editor should stay close to Keep's familiar structure. A modern interface should come from better spacing, typography, focus states, and feedback without making ordinary note-taking more complicated.

The main loop is capture, see the note immediately, find it on another device, and retrieve it later. Saving, reconnecting, and recovery are part of that loop.

## Requirements from Martin

- Open source under MIT, self-hostable with Docker Compose. Keep the GitHub repository private for now.
- Keep-style masonry, an additional responsive grid with **aligned rows of equal-height cards**, and the usual list view.
- A larger palette of note colors.
- Markdown inside notes, alongside familiar editing controls.
- No collaboration, invitations, shared notebooks, live co-editing, or collaborator UI.
- A modern, minimal interface close to Keep, with light and dark themes.
- A fully supported API for integrations and alternative clients.
- Tabler Icons may be used. Use original branding and artwork.
- Cover Keep's other useful functions with OpenKeep's own implementation. The mapping below makes any deferral or replacement explicit.

The aligned grid interpretation was confirmed on 4 November 2026. It is a normal responsive board, with cards sharing a consistent height, rather than a horizontal strip.

## Proposed defaults

These keep the first build concrete. They can change at the named checkpoint without restarting the whole plan.

| Topic | Default | Revisit |
| --- | --- | --- |
| Accounts | One owner per note; allow several isolated accounts on an instance. First-run owner setup, closed registration, no email requirement. | CP02 |
| Privacy | Trust the server operator. No telemetry or mandatory hosted service. End-to-end encryption is outside v1. | Before CP02 if that trust model is unsuitable |
| Clients | Responsive web app and installable PWA first. Desktop and mobile browsers are release targets. | CP11 browser capability checks |
| Colors | Start with 24 named color choices plus a neutral default. Store stable color IDs and define separate light/dark values. | CP05 contrast and usability review |
| Grid | One consistent card height at each density/breakpoint; previews clip safely and open into a full editor. | CP05 with realistic notes |
| Trash | Seven-day recovery by default, configurable by the operator and visible to users. | CP06 |
| Content history | Retain text/checklist snapshots, with a proposed 30-day default and documented operator limits. Deleted content must follow the deletion policy. | CP10 storage measurements |
| Reminders | Native OpenKeep date/time and repeat reminders, in-app inbox first; Web Push is optional. | CP09 |
| OCR/transcription | Local processing in optional Compose workers, English and Czech evaluation first. Recording and images remain usable without those workers. | CP08 |
| Decorative backgrounds | A small set of original or permissively licensed backgrounds, optional per note and checked in both themes. | CP05 |

Self-hosting means the operator controls the server and storage. It does not hide note contents from that operator, protect an unlocked browser, or guarantee that browser storage cannot be evicted.

## Keep coverage and deliberate differences

The K identifiers below map core Google Keep behaviors to their current Pinlea scope.

| Research IDs | OpenKeep treatment | Checkpoint |
| --- | --- | --- |
| K01, K02 | Titles, text, undo/redo, bold/italic/underline/headings; add Markdown editing and portable export. | CP01, CP03 |
| K03, K04, K05 | Checklists, nesting, reorder, checked sections, new-item and checked-item settings, safe text/list conversion. | CP03, CP06 |
| K06 | Multiple images with text, thumbnails, progress and retry. | CP07 |
| K07 | Drawings, image annotation, pen/marker/highlighter/eraser, selection and guides. Persist editable strokes and a preview. | CP07 |
| K08 | Audio capture and playback, subject to browser permissions and format support; local transcription through an optional worker. | CP07, CP08 |
| K09 | Extract and search image text through optional local OCR. Quality and language support must be documented from tests. | CP08 |
| K10, K12, K14, K15, K16, K17 | Labels, pinning, manual/date sorting, multi-select, archive and recoverable trash. | CP03, CP06 |
| K11, K13, K19 | Expanded colors, original backgrounds, masonry/aligned grid/list, light/dark/system themes. Optional link previews need explicit outbound-fetch controls. | CP05, CP11 |
| K18 | Text, label, color, note/media type, URL and reminder filters. People filters do not apply. Automatic semantic categories are deferred. | CP06, CP08, CP09; later for automatic categories |
| K20, K21, K22, K23 | Collaborative ownership and invitations are excluded. Organization belongs to the note's sole owner. Sending an exported copy is allowed; shared live links are excluded. | Product boundary |
| K24, K25, K26 | Native scheduled/repeating reminders, presets, upcoming view, and documented archive/delete/complete behavior. No Google Tasks dependency; no location reminders in v1. | CP09 |
| K27, K28 | Recoverable text/list history and preserved device conflicts. Do not silently overwrite a conflicting edit. | CP04, CP10 |
| K29 | Offline web capture/editing and replay after reconnect, within documented browser-storage limits. | CP04, CP11 |
| K30, K31 | Native phone widgets and watch apps require separate clients. They are explicitly outside web v1, with the API prepared for later clients. | Later client study |
| K32 | Browser clipping via a small extension and supported web share targets. Store submission is a separate release action. | CP11 |
| K33 | Copy, Markdown/plain-text/HTML export and downloadable archives replace Google Docs/Workspace coupling. A Google-specific adapter may come later. | CP10, CP11 |
| K34 | Takeout import with preview, reports, attachments and metadata preservation where the source contains them. Collaboration fields are reported and ignored. | CP10 |
| K35, K36 | Keyboard capture/navigation/actions, accessible reordering, screen-reader labels and announced errors. | Throughout; CP05, CP12 gates |
| K37, K38 | AI-generated titles/lists and generative voice editing are deferred. Basic audio/transcription are covered above. Any future provider must be optional and explicit about data leaving the host. | Later proposal |

Native widgets, watch apps, automatic categories, generative AI, and Google's own integrations are not included in the v1 release claim. Their deferral is a proposed scope boundary, not a claim that a PWA already provides them. Full feature-for-feature parity across every Keep client would require later projects.

## Interface direction

Retain a search bar, quick capture, a collapsible navigation area, pinned notes above the main board, and an editor that opens without losing the board's position. Navigation covers notes, reminders, labels, archive, and trash. Account and API-token settings belong in settings, not in the capture flow.

Use a restrained neutral shell so note colors carry meaning. Start with system fonts, thin Tabler outline icons, modest corners, and clear selected/focus states. Avoid decorative dashboards, large welcome panels, or statistics that displace notes.

The UX1 board uses measured grid rows for masonry, fixed-height cards for the aligned grid, and a centered reading column for list view. Compact density changes card height/padding in every layout. The palette has 24 named colors plus neutral, with separate light/dark values. Optional dot, grid, and diagonal backgrounds are original CSS patterns. Layout/density stay on the device; theme follows the account preference. Martin approved the visual direction on 18 November and requested the saving and dragging behavior specified below.

| Area | Required behavior |
| --- | --- |
| Masonry | Variable-height cards with stable placement. Reading and keyboard order must be understandable. Do not implement it by blindly moving DOM nodes on every edit. |
| Aligned grid | Equal-height previews, consistent image bounds, clear overflow, and a stable footer. The full note remains available in the editor. No nested scrolling inside each small card. |
| List | A single vertical reading column, usable on narrow screens and with assistive technology. |
| View preferences | Remember layout, sort and density without changing note content or manual ranks. Each device may choose its own layout. |
| Colors | Named, keyboard-accessible swatches; selected state uses more than hue. Text, controls and focus indicators must pass contrast checks in both themes. |
| Editor | Rich editing by default with a Markdown source mode, small formatting controls, reliable paste, IME and undo. Mobile editing must work with the on-screen keyboard. |
| Saving | Save every ordinary edit automatically on the device and sync it promptly. Keep typing active during saves. Closing a note finishes pending local writes. Routine capture and editing have no Save button or draft workflow. Preserve unsynced changes and show actionable recovery when persistence, validation or conflict resolution requires attention. |
| Dragging | The lifted card follows the pointer or touch contact, and neighboring cards reflow while it is held. Commit the previewed order on release. Escape cancels. Keep the pinned boundary and keyboard reordering. |
| Incoming updates | Preserve selection, scroll and active editor content. Apply clean updates; surface conflicts without replacing a dirty draft. |
| Touch and keyboard | Controls work without hover. Reordering and bulk actions have non-drag alternatives. Escape, focus return and dialog labels work consistently. |
| Media | Reserve preview space, lazy-load thumbnails, and keep uploads separate from text saving. Do not load remote note images automatically. |

Desktop cards expose direct actions for color and background, reminders, labels, images, archive and trash, with Pin at the top right. Touch users tap once to reveal actions and again to open the note. Checkboxes have transparent backgrounds. With Move checked items enabled, completed rows appear below a separator and can be collapsed in the editor. Grouping preserves stored item IDs and hierarchy. The named palette uses 25 WCAG-checked colors across both themes alongside 13 original offline card backgrounds.

Selection uses a direct top-left card control with a sticky batch toolbar. Open notes and capture show removable label chips. The label picker can search existing labels or create and assign one. Dragging the card body and keyboard reordering move notes in manual order.

Link previews are off by default. Settings can enable previews for text notes whose body is one written HTTP(S) URL. The server fetches a title and optional thumbnail, and the browser loads the cached image from OpenKeep. Named links inside prose, multiple URLs and authenticated pages are outside this first version. A blocked or unavailable site falls back to the link. Disabling previews removes the current server cache; ordinary note capture and editing do not depend on previews.

CP05 should render long notes, short notes, nested lists, Czech text, emoji, images, empty results and failed sync at phone, tablet and desktop sizes. Test 200% zoom, reduced motion, both themes, keyboard-only operation, and a representative screen reader flow.

## Boundaries that protect the project

Do not copy Google's branding, background artwork, or private APIs. Do not require Google login, paid editor services, cloud sync, analytics, or cloud AI for normal use. Do not describe planned behavior as implemented, measured, secure, or fully compatible before its checks pass.

Use the [architecture decisions](architecture.md) and [API design](api.md) to implement these requirements. A new feature should have a clear place in the checkpoint plan instead of entering through an incidental dependency.
