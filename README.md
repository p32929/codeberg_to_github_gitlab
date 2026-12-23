# c2gg

**Codeberg → GitHub + GitLab.** A small local web app that gives every one of your Codeberg repositories a private copy on GitHub and on GitLab, kept in sync by Codeberg on every push.

No dependencies. One `node server.js`, one page.

![Dashboard](docs/screenshots/dashboard.png)

## Why this exists

In July 2026 Codeberg changed its Terms of Use: projects that **mostly consist of code written by generative AI tools** (Claude, OpenAI Codex and similar) are no longer allowed on Codeberg and can be removed.

Many of my own apps were built mostly with AI. I didn't want to lose any of that code if one of them got removed, so I built c2gg as a backup plan: every Codeberg repo also lives on GitHub and GitLab, privately, and stays up to date without me doing anything.

Read more:

- [Codeberg Terms of Use, § 2 (1) 7](https://codeberg.org/codeberg/org/src/branch/main/TermsOfUse.md)
- [OMG! Ubuntu: Codeberg bans AI-generated code](https://www.omgubuntu.co.uk/2026/07/codeberg-bans-ai-generated-code)

## What it does

1. Lists every repository you own on Codeberg.
2. For each one that isn't backed up yet, it:
   1. creates a **private** repo on GitHub (your profile or an organization),
   2. creates a **private** project on GitLab (your profile or a group),
   3. adds two **push mirrors** on Codeberg, set to sync on every push,
   4. runs the first sync and checks that both copies worked.
3. The work runs **on the server**, not in the page. You can close or reload the page and open it again later to see live progress or the result.
4. After that, Codeberg itself pushes every change to both copies. c2gg doesn't need to keep running.

Press **Start** again any time you create new repos on Codeberg. Repos that are already done are skipped.

## Requirements

1. Node.js 18 or newer.
2. A Codeberg account, a GitHub account and a GitLab account.

## How to use it

1. Install [Node.js](https://nodejs.org) 18 or newer.
2. Get the code and start it:

   ```sh
   git clone https://github.com/p32929/codeberg_to_github_gitlab.git
   cd codeberg_to_github_gitlab
   npm start
   ```

3. Open <http://127.0.0.1:8987>.
4. Paste the three [tokens](#tokens), or press **Import config** to load a file exported from another c2gg. Optionally set a GitHub organization and a GitLab group. Choose a password and press **Check & save**.

   ![Setup](docs/screenshots/setup.png)

5. Press **Check**. c2gg signs in to all three sites and shows what it found. **Start** stays off until every token passes.

   ![Check](docs/screenshots/check.png)

   If something is wrong, the page says what and how to fix it.

   ![Check failed](docs/screenshots/check-failed.png)

6. Press **Start**. It only looks first and shows exactly what will happen to each repo. Nothing changes until you press **Confirm & start**.

   ![Confirm](docs/screenshots/confirm.png)

7. Wait for it to finish. You can close the page; the server keeps going.

   ![Progress](docs/screenshots/progress.png)

8. Done. Every push to Codeberg now goes to GitHub and GitLab too.

Next time, start the server, unlock it with your password once, then press **Check** and **Start**.

## Tokens

| Site | Where | Permissions |
| --- | --- | --- |
| Codeberg | Settings → Applications → Generate new token | Repository and Organization Access: **All**. Permission **repository**: Read and write |
| GitHub | Settings → Developer settings → Personal access tokens → Tokens (classic) | **repo** and **workflow**. Expiration: No expiration |
| GitLab | Avatar → Edit profile → Access tokens | **api** and **write_repository**. Pick the latest expiry date allowed |

GitHub needs a **classic** token (`ghp_…`). Fine-grained tokens can't be checked, because GitHub gives no way to read their permissions, so c2gg refuses them.

Codeberg stores the GitHub and GitLab tokens inside each push mirror and uses them on every sync. When a token expires, the copies stop updating. Make a new token, press **Edit** and paste only that one (the other fields can stay empty, they keep their saved value), save, then run **Check** and **Start** again with "Re-check all repos" ticked.

## Features

1. **Check first, then confirm.** Start only looks. Nothing changes until you press **Confirm & start**.
2. **Tokens are tested before every run.** **Check** tests all three tokens (GitHub `repo` + `workflow`, GitLab scopes and expiry, Codeberg read and write). The server tests them again before every run, so nothing can start with a broken token.
3. **Runs on the server.** Close the tab, reload, or open another one: the page reattaches to the running job and shows its progress, or the result when it finished.
4. **Only does what's missing.** Repos that are already mirrored are remembered and skipped. Tick "Re-check all repos" to look at every repo again.
5. **Clear problems.** If something can't be done, the row says what happened and what to do, for example:
   1. GitLab doesn't allow `__` in a project path, so `my__scripts` is saved there as `my_scripts`.
   2. GitHub refuses repos with `.github/workflows` files when the token has no `workflow` permission.
6. **Profile or organization.** Leave the GitHub organization / GitLab group empty to use your own profile. You can paste a full link like `https://github.com/orgs/my-org/dashboard`, and c2gg keeps just `my-org`.
7. **Change one token.** When editing, leave a token field empty to keep the saved one.
8. **Force pushes are copied too.** c2gg allows force push on the GitLab copies' protected default branch, so history rewrites on Codeberg reach both copies.
9. **Tokens are encrypted.** They're stored on your computer only, encrypted with a password you choose (AES-256-GCM, key from scrypt). The password is never saved.
10. **Unlock once.** The server asks for your password once. After that, every tab and reload stays unlocked (the password is kept in memory only) until you press **Lock** or restart the server. After **5 wrong passwords in a row**, the server stops answering anyone until it is restarted.
11. **Export / import config.** Download your settings as one file (tokens stay encrypted with your password) and import it on another computer. Import asks for the password of that file.
12. **This computer only.** By default it only listens on `127.0.0.1`.
13. **Zero dependencies.** Only Node's built-in `http`, `crypto`, `fs` and `fetch`.

A light theme is included too:

![Light mode](docs/screenshots/dashboard-light.png)

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `PORT` | `8987` | The port to listen on, e.g. `PORT=9000 npm start` |
| `HOST` | `127.0.0.1` | Where to listen. `127.0.0.1` = this computer only. `HOST=0.0.0.0 npm start` = your whole network, e.g. to open it from your phone |

With `HOST=0.0.0.0`, anyone on your network can reach the page, and once you have unlocked it, can use it. Then only your password protects it. Until tokens are saved, the setup page is open to anyone who can reach it, so do the first setup right away (or import a config).

## Files

```
server.js      the server and all the API calls
index.html     the page
package.json   only a start script
data/          your encrypted tokens and the list of finished repos (git-ignored)
```

Self-check (link parser, GitHub scope and GitLab expiry rules, mirror logic):

```sh
node server.js test
```

## Limits

1. Only Git data is copied: code, branches, tags and history. Issues, pull requests, wikis and releases are not.
2. New Codeberg repos are picked up when you press **Start**. There is no background schedule.
3. Only repos you own on Codeberg are included, not repos from organizations you belong to.
4. Works with codeberg.org, github.com and gitlab.com.
5. The password is asked again after a server restart. Jobs and the page's progress are kept in memory, so a restart forgets them (the mirrors themselves stay).

## License

MIT, see [LICENSE](LICENSE).

## You might also like

<p><a href="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/0"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/0-dark.svg"><img src="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/0-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (1)"></picture></a><a href="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/1"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/1-dark.svg"><img src="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/1-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (2)"></picture></a><br><a href="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/2"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/2-dark.svg"><img src="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/2-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (3)"></picture></a><a href="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/3"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/3-dark.svg"><img src="https://openstore.cc.cd/more/p32929/codeberg_to_github_gitlab/personal/3-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (4)"></picture></a></p>

<p><a href="https://p32929.github.io/share/?repo=codeberg_to_github_gitlab"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-share-dark.svg"><img src="https://p32929.github.io/readme/footer-share-light.svg" width="50%" align="top" alt="Share this project with your friends in one click"></picture></a><a href="https://p32929.github.io/support/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-support-dark.svg"><img src="https://p32929.github.io/readme/footer-support-light.svg" width="50%" align="top" alt="If you like my work and want to support me, feel free to support"></picture></a><br><a href="https://openstore.cc.cd/add"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-join-dark.svg"><img src="https://p32929.github.io/readme/footer-join-light.svg" width="100%" align="top" alt="Put your own apps on OpenStore: free, your listing lives in your own repo"></picture></a></p>
