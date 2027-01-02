# Antist Simple Sync

Keeps the notes in your vault the same on your computer and your phone, through storage that belongs to you. The interface is in English, Japanese or Chinese, whichever Obsidian is set to; in all other languages it is in English.

- **One note stays one note.** If both devices changed different places, both changes are kept. If both rewrote the same sentence, the later one stays and the other goes into the history. No conflict copies, no questions.
- **Nothing is thrown away silently.** Replaced sentences, deleted notes and versions that were cut down at once can be brought back in the settings, one by one or all that were deleted together.
- **Encrypted on your device.** Names and contents are encrypted with your password before they leave (PBKDF2, AES-256-GCM). The server cannot read them. If the password is lost, nobody can open the stored copy.
- **Little to set up.** Sign in to Cloudflare on every device, choose the vault and type its password. Vaults can be added and deleted in the plugin.

## What it needs, and what it connects to

- **Your own Cloudflare account.** The plugin talks to the small server in the `server` folder, which runs in your account, and for signing in and managing your vaults to `api.cloudflare.com` and `dash.cloudflare.com`. Your notes never pass through a server of the author, and there is no telemetry and no advertising. It is not related to the plugins called "Simple Sync" and "SimpleSync", which need servers of another kind.
- Cloudflare's [free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/) was enough in testing: the first upload of 4,600 files used 28% of one day's free writes. Cloudflare also sells paid plans; the plugin does not need one.
- By using the plugin you agree to its [terms of use and privacy](docs/terms.en.md) ([中文](docs/terms.zh.md), [日本語](docs/terms.ja.md)). In short: the author collects nothing and never receives your notes.
- The connection data and the key are kept in Obsidian's secret storage. What the device remembers about earlier syncs is kept outside the vault.

## Setting up

1. Install the plugin, open its settings and choose "Sign in to Cloudflare". Your browser opens; sign in, or sign up first, and authorize the plugin. The browser then brings you back to Obsidian.
2. On the first device choose "Make new", give the vault a name and a password. A new address takes some minutes to work; then syncing starts by itself.
3. On every other device install the plugin, sign in to the same Cloudflare account, choose the vault from the list and type its password. An empty vault that is not stored in iCloud is the safest start on an iPhone.

If you would rather not sign in on a device, choose "Show QR code" or "Copy link" on one that is connected already.

Under "Vaults in the cloud" in the settings you can see all vaults in your account, add one, move this device to another one, or delete one. Deleting removes the notes and their history from the cloud for good, which is why the name has to be typed; the notes on your devices stay. Vaults that earlier versions of the plugin made are found too. Joining one gives it the current server program, and devices that already use it stay connected.

If there is more than one vault, usually by mistake, "Merge into one" at the top of that list puts them together. The vault with the most files takes in the others. Notes that are missing are added; of two notes with the same name but different content, the one changed later stays and the other goes into the history for good. No note is deleted, and the other devices come over by themselves the next time they sync, as soon as they have version 1.7.0; until then they stop and report a problem. The vaults that were put in stay in the list, marked, until you delete them; their own history is not put in. A vault that is meant to be separate can be switched off first.

The plugin signs in through [Cloudflare's OAuth](https://developers.cloudflare.com/fundamentals/oauth/). It never sees your Cloudflare password. Cloudflare has no permission that is limited to single Workers a plugin made itself, so the page asks for all Workers in the accounts you select. The plugin only works with Workers named `antist-simple-sync` that hold a vault, keeps the sign-in in memory, and gives it back when you close the list.

### By hand

If you would rather put the server into your account yourself, you need [Node.js](https://nodejs.org) on a computer. Download this repository and run `npm install` in its folder. In the `server` folder run `npx wrangler login` and `npx wrangler deploy`, which prints the address of your server. Run `node server/make-code.mjs <that address>`, then `npx wrangler secret put ACCESS_TOKEN` in the `server` folder, and paste the access token it printed. Open the link it printed on your first device.

## Good to know

- Syncing is automatic: when you open Obsidian or switch to or from it, a few seconds after each edit, and once a minute. With "Minutes between syncs" you choose a longer interval for this device, up to a day; edits then wait for it and go up together. Two syncs never run at once: if one takes longer than the interval, the next turn is skipped.
- If Cloudflare's free quota is used up, a message tells you at once and stays until you click it. If Obsidian is not in front, the computer shows it as a system notification as well. Phones do not run Obsidian in the background, so there you see it when you open Obsidian. The daily quota comes back at 00:00 UTC; a full storage does not empty itself, and the message says which of the two it is.
- [How it works behind the scenes](docs/how.en.md) ([中文](docs/how.zh.md), [日本語](docs/how.ja.md)) explains the architecture, what happens when things go wrong, and how every version is tested. The same page is in the plugin's settings, with a button to try out.
- The round arrows sync at once: on a computer in the left bar, on a phone at the top right of every note. Press them as often as you like: the pauses between real syncs double from 2 to 60 seconds, unless there is something new.
- On a phone the arrows also show how things stand: with a tick everything is synced, struck out something is wrong. Press them to read what it is.
- On a phone, pulling a note down syncs too. The plugin changes Obsidian's setting "Pull-down command" for this once, and only if it still opens the command palette. Choose another command there and it stays that way. Switching the plugin off changes it back.
- Phones do not let apps run in the background, so a phone syncs while Obsidian is open.
- The settings folder (themes, plugins, hotkeys) is not synced, only notes and attachments up to 100 MB each.
- Do not let two sync tools work on the same vault. Make a backup before you switch.
- Characters that Windows does not allow in file names, such as `?`, are replaced by their wide twins on every device.

## 中文说明

电脑和手机上的 Obsidian 笔记自动保持一致，存在你自己的 Cloudflare 账号里。笔记先在设备上加密再上传，云端看不懂。两边改了不同地方会合成一篇；改了同一句，留后改的，另一句放进历史记录。不会生成冲突副本。

在插件设置里点“登录 Cloudflare”，到自动打开的网页上登录并授权，就会回到 Obsidian，看到账号里的笔记库。第一台设备点“新建”，起个名字，设一个密码；其他设备登录同一个账号，选同一个笔记库，输同一个密码。不想登录的设备，可以扫二维码或用链接。在设置的“云端的笔记库”里，可以新建、换一个或删除。账号里有好几个笔记库时，点“合成一个”，就会合到文件最多的那个里：缺的笔记加进去，同名但内容不同的留下后改的，另一份一直留在历史记录里，不删任何笔记；其他设备更新到 1.7.0 后会自动换过来。删除笔记库后云端的笔记和历史找不回来，设备上的笔记还在。忘了密码，云端的笔记谁也打不开。主题、插件和设置不同步。手机只在 Obsidian 打开时同步。

想马上同步，就点圆箭头：电脑上在左侧栏，手机上在每篇笔记的右上角。手机上箭头中间有对勾，表示已经同步；有斜杠，表示出了问题，点一下就能看到原因。在手机上把笔记往下拉也会同步；想让下拉做别的事，可以在 Obsidian 设置里改“下拉命令”。

平时每分钟自动同步一次，改完几秒后也会同步。想少用一点免费额度，可以在设置里填“每隔几分钟同步一次”，每台设备各填各的。Cloudflare 的免费额度用完时会马上通知你，通知点掉才会消失；电脑上 Obsidian 不在最前面时，还会发一条系统通知。手机在后台时收不到，打开 Obsidian 才会看到。

[背后是怎么工作的](docs/how.zh.md) · [使用条款和隐私说明](docs/terms.zh.md)：作者不收集任何信息，也收不到你的笔记。使用这个插件，就表示你同意这份条款。

## 日本語の説明

パソコンとスマートフォンの Obsidian のノートを自動で同じ状態に保ちます。保存先は自分の Cloudflare アカウントです。ノートはデバイス上で暗号化してから送信するため、クラウド側では読めません。両方のデバイスで別の場所を編集した場合はひとつにまとめ、同じ文を編集した場合は後から編集したほうを残し、もう一方は履歴に入れます。競合コピーは作りません。

プラグインの設定で「Cloudflare にログイン」を押し、開いたページでログインして許可すると、Obsidian に戻り、アカウントにある保管庫の一覧が表示されます。1 台目では「新しく作る」を押し、名前とパスワードを決めます。ほかのデバイスでは同じアカウントでログインし、同じ保管庫を選んで、同じパスワードを入力します。ログインしたくないデバイスでは、QR コードかリンクも使えます。設定の「クラウドの保管庫」では、保管庫を新しく作る、切り替える、削除することができます。保管庫が複数あるときは「ひとつにまとめる」を押すと、ファイルが最も多い保管庫にまとまります。足りないノートは追加し、同じ名前で内容の違うノートは後から編集したほうを残して、もう一方は履歴にずっと保存します。ノートは削除しません。ほかのデバイスは、1.7.0 に更新すると自動で切り替わります。削除すると、クラウドのノートと履歴は元に戻せませんが、デバイスのノートは残ります。パスワードを忘れると、クラウドのノートは誰にも開けません。テーマ、プラグイン、設定は同期しません。スマートフォンでは Obsidian を開いている間だけ同期します。

すぐに同期したいときは丸い矢印を押します。パソコンでは左のバー、スマートフォンでは各ノートの右上にあります。スマートフォンでは、矢印の中にチェックがあれば同期済み、斜線があれば問題が起きています。押すと理由が表示されます。スマートフォンでは、ノートを下に引っ張っても同期します。別の動作にしたい場合は、Obsidian の設定の「プルダウンコマンド」で変更できます。

通常は 1 分ごとと編集の数秒後に自動で同期します。無料枠の使用を減らしたいときは、設定の「同期の間隔（分）」でデバイスごとに変更できます。Cloudflare の無料枠を使い切ると、すぐにお知らせします。お知らせは押すまで消えません。パソコンで Obsidian が手前にないときは、システムの通知も表示します。スマートフォンではバックグラウンドで動かないため、Obsidian を開いたときに表示されます。

[裏側のしくみ](docs/how.ja.md) · [利用規約とプライバシー](docs/terms.ja.md)：作者は情報を一切収集せず、ノートを受け取ることもありません。このプラグインを使用すると、この規約に同意したことになります。

## For developers

`src/core` holds merging, encryption and the sync itself and does not depend on Obsidian. `src/plugin` is the Obsidian side, with every text it shows in `words.ts` and the longer ones in `docs`, `server` a Cloudflare Worker with one SQLite Durable Object.

```
npm run check    # types
npm run lint     # Obsidian's review rules
npm test         # all automatic tests
npm run build    # writes main.js, and dist/ for the tests
```

`test/chaos.test.ts` lets several simulated devices edit, delete and rename at random while the network fails and the app is killed, and accounts for every single word. `test/regress.test.ts` holds one test for every problem that reviews found. `test/webkit` runs the core in Safari's engine, `test/obsidian` drives real, isolated Obsidian windows.

Rules that every change has to keep:

1. What is about to be replaced goes into the history first.
2. `base`, the last agreed version, moves on only after the file really has that content. An unfinished write is recorded and completed.
3. The server refuses changes based on an outdated version. The client fetches and merges again and never overwrites by force.
4. A commit is noted on the device before it is sent. If the answer is lost, the device asks what became of it.

## License

[MIT](LICENSE). The plugin includes [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, also under the MIT license.
