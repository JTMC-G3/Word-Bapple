# Word Quackle

A party word game. Go around the circle naming words that start with the letter in the bubble. If you run out of time, you're out, and the next round starts on a new random letter. Last player standing wins.

## Ways to play
- **Single player**
  - **Vs bots**: play 1–5 computer players on Easy, Medium or Hard. You can watch the bots type their words. Easy bots are slow, use short words and freeze often. Hard bots are fast, know long words and rarely freeze. If you're out, the game ends and shows your place.
  - **Survival**: no opponents. Name as many words as you can. The letter changes every 3 words and the clock keeps getting faster.
  - **Personal bests** are saved on your device: wins and best win streak per difficulty, survival best, longest word, and most words in one bot game.
- **Same room**: pass one phone or laptop around.
- **Online**: everyone plays from their own device. One person creates a game and shares the 4-letter code.

## Run it in GitHub Codespaces
1. Open the repo in a Codespace. The dev container starts the server automatically (`npm start`) on port 3000.
2. Open the **Ports** tab, right-click port 3000 and set **Port Visibility → Public**. Otherwise only you can open it.
3. Share the forwarded `https://...app.github.dev` address with your friends.

Run it anywhere else with Node 18 or newer:

```sh
npm start          # restarts itself whenever server.js changes (e.g. after git pull)
PORT=8080 npm start
```

No `npm install` needed. The server has no dependencies.

## Survival leaderboard
Survival has an online leaderboard (top 20 shown, top 50 kept). Turn on **Ranked run** (on by default), enter the name to show, and play. Your duck appears next to your score.

- **Refereed by the server.** In a ranked run, the server picks the letters, runs the clock and checks every word. The browser never reports a score, so nobody can post a fake one.
- **Same rules for everyone.** Ranked runs always use these rules:
  - 12 seconds to start, 0.4s faster per word, never below 2.5 seconds
  - a random start letter, then a random new letter after every word
  - Q, X and Z skipped
  - autocorrect on

  Custom-settings runs still work, but they don't count.
- **Saved to disk.** Scores are saved to `leaderboard.json` next to the server. It's git-ignored, and you can set `LEADERBOARD_FILE` to keep it elsewhere. It lasts as long as the Codespace does, so deleting the Codespace clears the board.
- **Owner moderation.** The owner (with the owner password saved) sees an × next to each score to remove it.
- **Limits.** Starting runs is rate-limited. A program that types dictionary words automatically could still play a run, which no web game can fully stop. Owner moderation is the backstop.

## Lava rising (online game mode)
The host can pick **Lava rising** in the lobby instead of **Classic**. It has fixed rules, so the other settings don't apply:
- Everyone types at the same time on one letter (no Q, X or Z).
- Every real word stacks bricks under your duck: 1 per letter, +2 for 7–9 letters, +5 for 10 or more. Long words pay off.
- The lava starts 20 bricks below everyone and rises about 1 brick a second, getting a little faster all the time. Standing still gets you caught in about 20 seconds.
- If the lava reaches your duck, you're out and the letter changes. Last duck standing wins. If the last ducks fall in together, the highest one wins.
- Words can't be repeated in the same game. Each duck shows how far it is above the lava, and the number turns red when the lava gets close.

## Online: ducks, the circle and lives
- **Ducks**: every online player is a duck. Pick a color and a hat (crown, cap, bow, party hat, top hat, flower, beanie) before joining, or change it in the lobby.
- **The circle**: during play, everyone's duck sits in a circle with their name above it, and you sit at the bottom. The letter sits in the middle with an arrow that swings to point at whoever's turn it is.
- **Join a game in progress**: games that are already playing show up in **Open games** with a **Watch** button. You can also enter their code. You join already out: your duck sits in the circle marked "watching", you see every letter, word and typed letter live, and you play from the next game.
- **Lives**: the host picks 1, 2, 3 or 5 lives each (default 3). Running out of time or pressing **I'm stuck** costs a life and ends the round, and a new letter starts. You're out when your last life is gone. Hearts under each duck show lives left.

## Owner password (sparkle duck + leaderboard moderation)
Whoever knows the owner password gets the special avatar (a coral duck with a sparkle burst) and can remove leaderboard scores.

**Set or change it** in your Codespace terminal:
```sh
npm run set-password
```
Type a password (12+ characters recommended) twice. Then commit and push `owner.json`, and restart the server. To turn it off, run `npm run set-password -- --remove`.

**Use it**: in the game, open **Online → Owner password**, type it and tap **Save**. The sparkle duck appears in your duck options, and an × appears next to leaderboard scores.

How it stays safe even though this repo is public:
- `owner.json` never contains the password, only a salted **scrypt hash**. The server can check a password against it, but the hash can't be turned back into the password. A long password is still important, since anyone can try guessing offline against the hash.
- Checks are timing-safe.
- Wrong guesses are rate-limited: 5 per device and 30 total per 10 minutes.
- Other players never see the password.
- The server refuses the special duck to anyone without it, even if they edit the page or call the API directly.
- The password is remembered in your browser, so tap **Forget password** on devices you don't own.

(Advanced: an `OWNER_KEY` environment variable also works as the password, if you'd rather not commit anything.)

## Watching other players
In online games everyone sees the current player's word appear live as they type. If the word breaks a rule (wrong first letter, not letters only, or already said) it turns red for everyone and **Go** stays locked. If they submit a word that isn't real, everyone sees it rejected, and the player has to try again before the clock runs out.

## Dictionary
Every mode (online, same room, single player and ranked runs) checks words with the same server-side function, so a word that works in one mode works in all of them. There's no swear filter for players: any real word counts.

1. **`words.txt`**: about 277,000 English words, checked instantly. It combines the [`word-list`](https://github.com/sindresorhus/word-list) package with the extra words from [SCOWL](http://wordlist.aspell.net/), plus any you add yourself.
2. If a word isn't in that list, the server asks two online dictionaries at the same time and counts the word if either knows it:
   - the [Free Dictionary API](https://dictionaryapi.dev/)
   - [Wiktionary](https://en.wiktionary.org/), which has lots of slang like "butthole" and "yeet". A word only counts if it has an English entry.

   Results are cached.

If both online dictionaries can't be reached, only `words.txt` counts. Set `DICT_API=off` to use only the list.

**Clock fairness:** if your time runs out while your word is still being checked, the game waits for the answer. A real word counts as normal. You only lose a life (or your run) if it turns out not to be a word.

**Bots stay clean:** single-player bots pick their words from `words.txt` minus everything in `bot-blocklist.txt` (swears and slurs). Edit that file to change what bots won't say; `fuck*` blocks every word starting with "fuck". Restart the server afterwards.

## Autocorrect
Autocorrect is deliberately small. It only fixes two common slips:
- two neighbouring letters swapped: "becuase" → "because"
- a double letter typed once or twice: "aple" → "apple", "bananna" → "banana"

It only fixes words of 4+ letters, never changes the first letter, and only when exactly one unused real word fits. Everything else has to be typed correctly. Everyone sees the correction. The host (or the same-room setup screen) can turn it off.

## Rules
1. Name a real English word that starts with the current letter.
2. No repeats: once a word is said, nobody can use it again for the rest of the game, even in a later round on the same letter.
3. Run out of time, or press **I'm stuck**, and you're out.
4. When someone is out, the next round starts on a new letter.
5. Last player standing wins.

Options:
- **Letters are random by default.** They're dealt like cards from a freshly shuffled deck each game: every letter comes up once before any letter repeats, and never the same letter twice in a row.
- **Start on letter**: **Random letter** (default) or any letter A–Z.
- **Go through letters in A–Z order**: the classic A, B, C… order instead of random.
- **Random new letter after every word**: every time someone says a word, the letter jumps to a random new one (never the same letter twice in a row). 
- Seconds per turn, a clock that speeds up every word, and skipping Q/X/Z. In same-room mode you can also choose **Say it** (say the word out loud and tap) and use **Challenge** to vote out a fake word.

The word list comes from the [`word-list`](https://github.com/sindresorhus/word-list) package (MIT license, see `WORDS-LICENSE.txt`) and [SCOWL](http://wordlist.aspell.net/) (see `SCOWL-LICENSE.txt`).
