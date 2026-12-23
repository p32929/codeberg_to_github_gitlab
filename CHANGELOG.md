# Changelog

What changed in c2gg (Codeberg to GitHub and GitLab), newest first. c2gg has no releases yet and its version number has not changed, so changes are grouped by month.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2026-12

### Added

- First version: a small local web app that lists every repository you own on Codeberg and gives each one a private copy on GitHub and on GitLab.
- For each repository it creates the private GitHub repo and GitLab project (on your profile, an organization or a group), adds two push mirrors on Codeberg that sync on every push, runs the first sync and checks that both copies worked.
- The work runs on the server, so you can close or reload the page and come back later to see live progress or the result.
- No dependencies: one `node server.js`, one page.
