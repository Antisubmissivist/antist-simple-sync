# Antist Simple Sync

Keeps the notes in your vault the same on your computer and your phone, through storage that belongs to you. The interface is in English, Japanese or Chinese, whichever Obsidian is set to; in all other languages it is in English.

- **One note stays one note.** If both devices changed different places, both changes are kept. If both rewrote the same sentence, the later one stays and the other goes into the history. No conflict copies, no questions.
- **Nothing is thrown away silently.** Replaced sentences, deleted notes and versions that were cut down at once can be brought back in the settings, one by one or all that were deleted together.
- **Encrypted on your device.** Names and contents are encrypted with your password before they leave (PBKDF2, AES-256-GCM). The server cannot read them. If the password is lost, nobody can open the stored copy.
- **Little to set up.** Connect the first device once, then scan a QR code on the next one and type the password.

## What it needs, and what it connects to

- **Your own Cloudflare account.** The plugin talks only to the small server in the `server` folder, which you put into your account. There is no server of the author, no telemetry and no advertising. It is not related to the plugins called "Simple Sync" and "SimpleSync", which need servers of another kind.
- Cloudflare's [free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/) was enough in testing: the first upload of 4,600 files used 28% of one day's free writes. Cloudflare also sells paid plans; the plugin does not need one.
- The connection data and the key are kept in Obsidian's secret storage. What the device remembers about earlier syncs is kept outside the vault.

## Setting up

You need [Node.js](https://nodejs.org) once, on a computer.

1. Download this repository and run `npm install` in its folder.
2. In the `server` folder run `npx wrangler login`, then `npx wrangler deploy`. It prints the address of your server.
3. Run `node server/make-code.mjs <that address>`. It prints an access token and a connection code.
4. In the `server` folder run `npx wrangler secret put ACCESS_TOKEN` and paste the access token.
5. Install the plugin, open its settings, paste the connection code and choose a password.
6. On the phone install the plugin too. On the computer open the plugin's settings, show the QR code, scan it with the phone and type the same password. An empty vault that is not stored in iCloud is the safest start on an iPhone.

## Good to know

- Syncing is automatic. The button in the left bar syncs at once. Press it as often as you like: the pauses between real syncs double from 2 to 60 seconds, unless there is something new.
- Phones do not let apps run in the background, so a phone syncs while Obsidian is open.
- The settings folder (themes, plugins, hotkeys) is not synced, only notes and attachments up to 100 MB each.
- Do not let two sync tools work on the same vault. Make a backup before you switch.
- Characters that Windows does not allow in file names, such as `?`, are replaced by their wide twins on every device.

## 中文说明

电脑和手机上的 Obsidian 笔记自动保持一致，存在你自己的 Cloudflare 账号里。笔记先在设备上加密再上传，云端看不懂。两边改了不同地方会合成一篇；改了同一句，留后改的，另一句放进历史记录。不会生成冲突副本。

部署一次云端，在第一台设备填连接码、设密码；之后的设备扫二维码、输同一个密码就行。忘了密码，云端的笔记谁也打不开。主题、插件和设置不同步。手机只在 Obsidian 打开时同步。

## 日本語の説明

パソコンとスマートフォンの Obsidian のノートを自動で同じ状態に保ちます。保存先は自分の Cloudflare アカウントです。ノートはデバイス上で暗号化してから送信するため、クラウド側では読めません。両方のデバイスで別の場所を編集した場合はひとつにまとめ、同じ文を編集した場合は後から編集したほうを残し、もう一方は履歴に入れます。競合コピーは作りません。

最初に一度だけクラウド側を用意し、1 台目で接続コードとパスワードを入力します。2 台目からは QR コードを読み取り、同じパスワードを入力するだけです。パスワードを忘れると、クラウドのノートは誰にも開けません。テーマ、プラグイン、設定は同期しません。スマートフォンでは Obsidian を開いている間だけ同期します。

## For developers

`src/core` holds merging, encryption and the sync itself and does not depend on Obsidian. `src/plugin` is the Obsidian side, with every text it shows in `words.ts`, `server` a Cloudflare Worker with one SQLite Durable Object.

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
