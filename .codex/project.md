# Voice Live Comment project guidance

## Work boundaries

- Create a GitHub Issue before starting implementation and use a non-`main` branch associated with that Issue.
- Use `git mv` to move tracked files and `git rm` to delete them.

## Voice Live Comment requirements

- Use the shared Tauri build, quality checks and release workflows from `mizucopo/repo-template`.
- Keep GUI and audio recognition code under `src/`. Keep the Tauri commands, managed Chrome session and OS speech under `src-tauri/src/`. Treat `dist/` as generated output.
- Keep `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` versions equal. Follow `CONTRIBUTING.md` and `docs/release.md` for release classification and numbering.
- Keep Chrome operations in the Rust browser module and the companion DOM adapter. Use only the app-owned browser profile and the verified YouTube watch page. Keep automatic posting off by default and stop posting if the destination changes.
- Test observable behavior through Vitest and Cargo tests, using fixtures instead of sending to a public live chat.
- Update the README and related guides when user-visible behavior or interfaces change.
