# Terms of use and privacy

Antist Simple Sync, effective 2027-01-01.

**By installing, connecting or using this plugin you agree to everything below.** If you do not agree, please disable and remove it.

## Privacy

**The author collects nothing.** The plugin contains no analytics and no advertising, and there is no server of the author. The author does not receive, cannot see and does not store your notes, your password, your account or how you use the plugin.

**Your notes are in two places only:**

- On your own devices.
- In your own Cloudflare account. Names and contents are encrypted on your device with your password before they are uploaded. Without the password neither the author nor Cloudflare can read them. A very simple password could be guessed, so please choose a longer one.

**What Cloudflare can see:** As your storage provider it sees when you connect, your IP address, and the size and number of the encrypted items. How it handles this is set out in [its privacy policy](https://www.cloudflare.com/privacypolicy/).

**What the plugin connects to:** Only your own cloud, and `api.cloudflare.com` for setting the cloud up and for checking the connection. To confirm your cloud, it opens a page of Cloudflare in your browser.

**What stays on your device:** The address of your cloud and the key are kept in Obsidian's secret storage. The records used for comparing, including the text of your notes as last synced, are kept outside the vault. Figures such as the number of syncs stay on this device too. Your password is not stored.

**How to delete it:** Delete the Worker named `antist-simple-sync` and its Durable Object data in the Cloudflare dashboard. This removes all notes and their history from the cloud and cannot be undone. "Disconnect" in the plugin removes the address and the key from this device; the sync records remain until Obsidian's app data is cleared.

The author holds no data about you, so there is nothing to look up, correct, delete or hand over. Anything you write on GitHub yourself is public, so please do not post note contents or your connection link there.

## Terms of use

1. **License.** The plugin is free and its source code is public, under the [MIT License](https://github.com/Antisubmissivist/antist-simple-sync/blob/main/LICENSE).
2. **Your account.** The cloud belongs to you and is yours to manage. Cloudflare's terms, quotas and possible charges are between you and Cloudflare.
3. **Your password.** It cannot be recovered. If it is lost, nobody can open the notes in the cloud, and neither can the author.
4. **Your backup.** Syncing is not a backup. Please keep a separate backup of your vault, and do not let two sync tools work on the same vault.
5. **Lawful use.** Use the plugin only as the law allows. You are responsible for what you store.
6. **No warranty.** The plugin is provided as is. Every version is tested before it is released, but the author does not promise that it will always work without errors or interruption, or that it suits a particular purpose.
7. **Limitation of liability.** As far as the law allows, the author is not liable for any loss caused by using the plugin or being unable to use it, including loss of data. Liability that cannot be excluded by law is not affected.
8. **No affiliation.** This plugin is not a product of Obsidian or Cloudflare and is not endorsed by them.
9. **Changes.** Changed terms are published together with a new version, with a new date above. Continuing to use the plugin after that means that you agree to them.
10. **Language.** If the language versions differ, the English one applies.

Questions are welcome on [GitHub](https://github.com/Antisubmissivist/antist-simple-sync/issues).
