# Third-party notices

Pinlea is licensed under the [MIT License](LICENSE). Third-party libraries, icons, fonts, and system binaries keep their own licenses and notices.

## Container image and media binaries

- **FFmpeg and FFprobe (GPL-3.0 / LGPL-2.1+):** The production Docker image installs Debian Bookworm's `ffmpeg` package (`/usr/bin/ffmpeg` and `/usr/bin/ffprobe`) and removes bundled `@ffmpeg-installer` and `@ffprobe-installer` binaries from `/app/node_modules`. Full Debian package copyright and source correspondence details are present in the image at `/usr/share/doc/ffmpeg/copyright`.
- **`@ffmpeg-installer/ffmpeg` and `@ffprobe-installer/ffprobe`:** Used as local development fallbacks when `PINLEA_FFMPEG_PATH` and `PINLEA_FFPROBE_PATH` are not set. Their platform packages distribute static FFmpeg/FFprobe builds under GPL-3.0.

## UI assets

- **Tabler Icons** (`@tabler/icons-react`): MIT License.
- **DM Sans** font files bundled under `apps/web/src/fonts.css`: SIL Open Font License 1.1.

## Runtime and library dependencies

Pinlea's JavaScript and TypeScript dependencies are pinned in `pnpm-lock.yaml`, including:

- **React and React DOM**: MIT License.
- **Tiptap and ProseMirror** (`@tiptap/*`, `prosemirror-*`): MIT License.
- **Marked**: MIT License.
- **Dexie**: Apache-2.0 License.
- **Fastify and `@fastify/*` plugins**: MIT License.
- **TypeBox** (`@sinclair/typebox`): MIT License.
- **Kysely and `pg`**: MIT License.
- **Argon2** (`argon2`): MIT License (wrapping the PHC Argon2 reference implementation, CC0 / Apache-2.0).
- **Sharp** (`sharp`): Apache-2.0 License (prebuilds include `libvips`, LGPL-3.0).
- **fflate**: MIT License.
- **web-push**: MIT License.
- **ipaddr.js** and **node-html-parser**: MIT License.

## Optional processing worker dependencies

Used only when running the optional `processing` Compose profile:

- **Tesseract.js**: Apache-2.0 License. Language data downloaded at runtime follows the upstream Tesseract `tessdata` Apache-2.0 license.
- **`@huggingface/transformers` and `onnxruntime-node`**: Apache-2.0 / MIT Licenses. The default pinned speech model (`Xenova/whisper-base`) derives from OpenAI Whisper (MIT License).
