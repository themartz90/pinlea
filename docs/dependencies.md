# Selected application dependencies

Pinned on 13 November 2026. The lockfile is authoritative for transitive versions and integrity hashes.

| Area | Versions | Package licenses |
| --- | --- | --- |
| Runtime | Node.js 24.14.0 image; pnpm 11.22.0; TypeScript 5.9.3 | Node.js and pnpm MIT; TypeScript Apache-2.0 |
| Web | React 19.3.1; React Router 7.18.5; Vite 8.3.8 | MIT |
| Content | Tiptap 3.33.1; Marked 18.2.0 | MIT |
| Local data | Dexie 4.4.7 | Apache-2.0 |
| Interface | Tabler Icons React 3.51.0 | MIT |
| Interface font | DM Sans, locally bundled Latin and Latin Extended WOFF2 | [SIL Open Font License 1.1](../apps/web/public/fonts/DM-Sans-OFL.txt) |
| Development sample board | Resized copy of Gorgo's photograph of Moraine Lake | [Public domain, source and original image](https://commons.wikimedia.org/wiki/File:Moraine_Lake_17092005.jpg) |
| Accessibility tests | axe-core Playwright 4.14.0 | MPL-2.0 |
| Server | Fastify 5.12.8; Fastify cookie 11.1.5; rate-limit 11.2.2; swagger 9.9.3; swagger-ui 6.1.3; TypeBox provider 6.3.0; static 10.1.10; tsup 9.0.0 | MIT |
| Contracts | TypeBox 0.34.52; openapi-typescript 7.13.0; OpenAPI schema validator 2.11.0 | MIT |
| Data | Kysely 0.29.9; node-postgres 8.23.1 | MIT |
| Identity | argon2 0.45.2 | MIT |
| Media | sharp 0.35.5; FFprobe installer 2.1.2; FFmpeg installer 1.1.0 | sharp Apache-2.0; installers LGPL-2.1; bundled FFprobe/FFmpeg binaries retain their upstream FFmpeg licensing and notices |
| Notifications | web-push 4.0.0 | MPL-2.0 |
| Import/export | fflate 0.8.3; node-html-parser 9.0.7 | MIT |
| Link preview address checks | ipaddr.js 2.5.0, added 18 November 2026 | MIT |
| Capture | Fastify multipart 10.1.8 | MIT |
| Optional processing | Tesseract.js 7.0.0; Transformers.js 4.3.2; ONNX Runtime 1.30.0 | Tesseract.js and Transformers.js Apache-2.0; ONNX Runtime MIT |
| Processing model | Xenova/whisper-base revision 64da57285918e20ea79ea5c88eed7197933abaa8 | Apache-2.0, based on OpenAI Whisper base |
| Tests | Vitest 5.1.0; Playwright 1.65.0; embedded-postgres 18.6.0-beta.19 | Vitest MIT; Playwright Apache-2.0; embedded wrapper MIT |
| Database image | PostgreSQL 18.6 | PostgreSQL License |

Run `pnpm licenses list` to inspect the installed transitive tree. CP02 selects no Google service, hosted authentication, analytics, paid editor, or cloud AI dependency. Exact image digests are in `Dockerfile` and `compose.yaml`.
