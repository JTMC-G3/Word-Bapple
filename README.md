# Word Bapple

A party word game. Go around the circle naming words that start with the letter in the bubble, starting with **A**. If you run out of time, you're out, and the letter moves on to **B**. Last player standing wins.

## Ways to play
- **Single player**
  - **Vs bots**: play 1–5 computer players on Easy, Medium or Hard. You can watch the bots type their words. Easy bots are slow, use short words and freeze often. Hard bots are fast, know long words and rarely freeze. If you're out, the game ends and shows your place.
  - **Survival**: no opponents. Name as many words as you can. The letter moves on every 3 words and the clock keeps getting faster.
  - **Personal bests** are saved on your device: wins and best win streak per difficulty, survival best, longest word, and most words in one bot game.
- **Same room**: pass one phone or laptop around.
- **Online**: everyone plays from their own device. One person creates a game and shares the 4-letter code.

## Run it in GitHub Codespaces
1. Open the repo in a Codespace. The dev container starts the server automatically (`npm start`) on port 3000.
2. Open the **Ports** tab, right-click port 3000 and set **Port Visibility → Public**. Otherwise only you can open it.
3. Share the forwarded `https://...app.github.dev` address with your friends.

Run it anywhere else with Node 18 or newer:

```sh
npm start          # or: node server.js
PORT=8080 npm start
```

No `npm install` needed. The server has no dependencies.

## Watching other players
In online games everyone sees the current player's word appear live as they type. If the word breaks a rule (wrong first letter, not letters only, or already said) it turns red for everyone and **Go** stays locked. If they submit a word that isn't real, everyone sees it rejected, and the player has to try again before the clock runs out.

## Dictionary
Words are checked on the server, so nobody can sneak in a made-up word:
1. First against `words.txt`, a bundled list of 274,000 English words. This is instant.
2. Words not on that list are looked up with the [Free Dictionary API](https://dictionaryapi.dev/), so newer or rarer words can still count. Results are cached.

If the API can't be reached, only words on the bundled list count. Set `DICT_API=off` to use only the list.

## Autocorrect
Autocorrect is deliberately small. It only fixes two common slips:
- two neighbouring letters swapped: "becuase" → "because"
- a double letter typed once or twice: "aple" → "apple", "bananna" → "banana"

It only fixes words of 4+ letters, never changes the first letter, and only when exactly one unused real word fits. Everything else has to be typed correctly. Everyone sees the correction. The host (or the same-room setup screen) can turn it off.

## Rules
1. Name a real English word that starts with the current letter.
2. No repeats: once a word is said, nobody can use it again for the rest of the game, even in a later round on the same letter.
3. Run out of time, or press **I'm stuck**, and you're out.
4. When someone is out, the next letter starts.
5. Last player standing wins.

Options:
- **Start on letter**: begin on any letter A–Z, or pick **Random letter**.
- **Random new letter after every word**: every time someone says a word, the letter jumps to a random new one (never the same letter twice in a row). New rounds after someone is out also get a random letter.
- Seconds per turn, a clock that speeds up every word, and skipping Q/X/Z. In same-room mode you can also choose **Say it** (say the word out loud and tap) and use **Challenge** to vote out a fake word.

The word list comes from the [`word-list`](https://github.com/sindresorhus/word-list) package (MIT license, see `WORDS-LICENSE.txt`).
