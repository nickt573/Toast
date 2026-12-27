# Toast

Learning a language takes a lot of work, and there are an overwhelming number of tools and resources online. Toast is a desktop app that helps you learn a language and keep your studying organized. It isn't meant to be an all-in-one study tool. It's a place to keep track of all the language-learning resources you already like. It also has a few optional study features of its own, such as flashcard decks and notebooks, along with daily planning so you can see what you need to review each day. Your data is stored on your computer. There are no accounts, and nothing leaves your machine unless you choose to sync it with Toast to Go.

## Features

You can study flashcard decks with images and audio on a spaced repetition schedule, so the cards you know well come up less often than the ones you miss. If you already use Anki, you can import your decks (.apkg files) and choose how they should look in Toast. You can also import cards from CSV, TSV, TXT and JSON files.

Notebooks support formatting, tables, images, and audio recordings. You might use one to practice writing, keep a journal, or answer practice questions.

Plans are where you set up your daily studying. You can add todo items for each language skill (reading, speaking, grammar, and so on), keep track of external resources, and link decks to review. Each day, Toast shows you what's due.

The stats page has your retention rates, study streaks, time spent, and charts of your progress over time. Stats are kept even if you delete what they came from, so you decide what gets counted.

You don't have to use all of these. If you like another flashcard app better than Toast's decks, you can add it as an external resource and use that instead.

## Similar Cards and Support

You can turn on Show similar for a card to compare it with the rest of its deck. While you study that card, Toast looks for other cards that share a term with it and lists them beside it, which helps with words that look alike or mean similar things. It compares the text on the front and back of each card. Separate multiple terms with commas or semicolons. Anything in parentheses is ignored. Cards that match the front are listed before cards that only match the back.

Cards also have an optional support field, which appears below the back after you flip the card. It's useful for example sentences, mnemonics, pronunciation guides, and notes. The similar cards panel doesn't search this field, so a long example sentence won't fill the panel with unrelated cards. If you make a flipped copy of a card, both copies keep the same support.

When importing a deck, you can map any of its fields to support, and edit them afterwards like on any other card.

## Toast to Go

Toast to Go copies your Toast from one machine to another without an account. Each install has its own ID. When you push, your decks, notebooks, plans, stats, and media are uploaded under that ID, replacing your previous push. When you pull, you enter the ID of another machine, and everything on the current machine is replaced with that machine's last push. Pulling does not merge the two, so anything that was only on the current machine is erased. Before this happens, Toast shows you what it found at that ID and warns you.

Anyone who has your ID can read and copy your data, so only share it with your own machines. The app hides IDs the way it would a password, and you can copy yours without revealing it.

A pull is refused if the data was pushed from a newer version of Toast than the one you're running, or if its push date is later than the date your copy of Toast is on. You can also choose whether Toast pushes when you close it. The options are always, ask, or never.

Uploads are stored in Cloudflare R2 behind a small Worker (see `worker/`). Each one is limited to 1 GB, and uploads are rate limited. If you're building from source, you can deploy your own Worker from the `worker/` directory with `npx wrangler deploy`, then set the `TOAST_TOGO_ENDPOINT` environment variable at build time to point the app at it.

## Download and Updates

Download the latest version here: https://github.com/nickt573/Toast/releases/latest

Scroll down to Assets and pick the file for your computer.

| Computer | File |
|---|---|
| Mac* | `Toast_x.x.x_aarch64.dmg` or `Toast_x.x.x_x64.dmg` |
| Windows | `Toast_x.x.x_x64-setup.exe` |
| Linux | `Toast_x.x.x_amd64.AppImage` |

\*Toast isn't signed with an Apple certificate yet, so macOS won't open it normally the first time. After trying to open it, go to System Settings -> Privacy & Security and click Open Anyway.

You can ignore any other files in the list (`.sig`, `.tar.gz`, `latest.json`).

Toast checks for updates when it starts. If there's a new version, it asks whether you want to update, then installs it and restarts. You only need to download it yourself the first time.

## Running from Source

If you'd like to clone the repo and contribute, Toast is a [Tauri 2](https://v2.tauri.app/) app, so you'll need [Node.js](https://nodejs.org/) and [Rust](https://rustup.rs/) installed. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform.

```bash
git clone https://github.com/nickt573/Toast.git
cd Toast
npm install

# Run the desktop app in development with hot-reload
npm run app

# Build a release binary
npm run tauri build
```

`npm run app` uses a separate dev identifier, so development won't touch the database or media of an installed copy of Toast.

The code for Toast was planned and created entirely by me, with help from Claude Code for frontend design and backend cleanup. A special thanks to Bryana for designing the Toast icon!

Toast is dedicated to my aunt Michele, who passed away during its development. She always motivated me to be curious and learn different languages of the world. Toast would not exist today without her support.
