# How it works behind the scenes

## The way of a note

```mermaid
flowchart TB
  A["This device<br>merges, encrypts, decrypts"] <-->|"encrypted only"| C[("Your own Cloudflare<br>stores, and refuses outdated changes")]
  C <-->|"encrypted only"| B["Phone and other computers<br>merge, encrypt, decrypt"]
```

There is no server of the author in between. Names and contents are encrypted with AES-256-GCM, and the key is protected by your password. All comparing and merging happens on your devices, because the cloud cannot read anything.

## What one sync does

```mermaid
flowchart TB
  S["A note was edited, the time has come,<br>Obsidian was opened or the button pressed"] --> Q{"Is the last one<br>still running?"}
  Q -->|yes| X["Does not start twice"]
  Q -->|no| A{"Did either side change?"}
  A -->|no| E["Ends after one question,<br>the cloud writes nothing"]
  A -->|yes| D["Downloads the changes,<br>compares note by note"]
  D --> M["Merges what both sides edited,<br>what is replaced goes into the history first"]
  M --> U["Encrypts and uploads the changed notes"]
  U --> V{"Was another device<br>just faster?"}
  V -->|yes| D
  V -->|no| K["Remembers this version,<br>where the next comparison starts"]
```

## What happens when

- **You keep pressing the button:** As long as there is nothing new, the pause between two syncs doubles, from 2 seconds to 4, 8, 16, 32 and at most 60. As soon as something changes, the pause is gone. The last press is never lost.
- **The time has come, but the last sync is still running:** It is skipped. Two never run at once, and the running one carries on with what is left.
- **Two devices edited the same note:** Changes in different places are both kept. If both rewrote the same sentence, the later one stays and the other can be brought back from the history. There is no conflict copy.
- **Two devices upload at the same moment:** The cloud takes the first. The second is turned away, downloads, merges and uploads again. It never overwrites by force.
- **The connection breaks halfway:** What has arrived is not sent again. Once online, it continues where it stopped.
- **The cloud got it, but its answer was lost:** Every batch has a number. The device first asks whether that batch arrived, instead of sending it twice.
- **Obsidian is killed in the middle of writing a note:** The write was noted down beforehand, and the next start completes that note first.
- **Many notes are suddenly gone:** If 50 or more are missing, or 10 or more that make up a fifth of all, it stops and asks you before deleting them everywhere.
- **The clock of a device is wrong:** The cloud's clock is used to work out which edit came later.
- **The cloud never answers:** After 6 minutes without any progress it gives up and starts over.
- **The free quota is used up:** You are told once, right away. Syncing goes on by itself when the quota is back.

## How every version is tested before it is released

- **Random destruction.** Two or three simulated devices with wrong clocks edit, delete and rename at random, while at any step the network fails, an answer is lost, the app is killed or the disk pretends to be full. 6 simulated worlds, 200 rounds each. Then every word is accounted for: all devices must be exactly the same, and every word that nobody deleted must be in a note or in the history.
- **Nothing twice.** During a very slow upload, syncs are triggered again and again. Every note must be there once, with exactly as many messages as without the disturbance.
- **The real Obsidian.** In a real window the button is pressed 5,000 times in a row, and no more than 2 syncs are allowed.
- **No old mistakes.** Every problem that was ever found left a test behind, which each later version has to pass.

No amount of testing can promise that nothing will ever go wrong. This is why the old content goes into the history before anything is overwritten. Please keep a backup of your own as well.

The source code and all tests are public: [github.com/Antisubmissivist/antist-simple-sync](https://github.com/Antisubmissivist/antist-simple-sync)
