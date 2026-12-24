# Lectern web application

Upload slides, let the presenter prepare the talk, and give it from the browser. With accounts, live questions, a link for viewers, and narration in your own voice. Built with React, Node, Express and Postgres.

## Start it

You need Docker with Compose. Run these in this folder:

```sh
sh setup.sh                    # asks for your email address and makes .env
docker compose up -d --build   # starts Lectern and its database
```

If Docker says "permission denied", put `sudo` in front of the `docker` commands. Don't use `sudo` with `setup.sh`.

Then open <http://localhost:8080>. Use `localhost`, not `127.0.0.1`.

**Signing in before Gmail is set up:** ask for a code on the sign-in page, then read it with:

```sh
docker compose logs web --tail 5
```

This only works on `localhost`. Decks in `../prepared` show up by themselves and belong to the address you gave `setup.sh`.

## Upload a presentation

Press **New presentation**, choose a PDF or PowerPoint file, and add documents that Lectern should answer from. The presenter (see [Give a talk](#give-a-talk)) then does what `./prepare.sh` does, which takes several minutes. A talk always goes first: the preparation stops for it and later carries on where it was. Files can be up to 250 MB each, with up to 50 documents.

Adding or deleting a document prepares the presentation again. Only what changed is redone.

Every presentation has its own folder, in two places:

| Folder in the project | Where | Holds |
| --- | --- | --- |
| `data/users/<person>/<presentation>` | with the web app | The uploads, the slide pictures and the narration |
| `data/decks/<web app>/<person>/<presentation>` | with the presenter | The same, plus the search index and the scripts |

Deleting a presentation on its page deletes both.

Decks that you prepared with `./prepare.sh` still show up by themselves. Lectern only reads those, so change them where you made them.

## Your own voice

On **My voice** you read a short text aloud. The presenter makes a sample, and once you accept it, new presentations are narrated in your voice, and answer in it too. For presentations you already have, press **Use my voice**. The first narration is kept, so you can go back.

A voice belongs to one account and only that person's presentations can use it. Without one, the owner's presentations use the voice in `presenter/speech.py`, and everybody else's use a built-in voice.

The recordings are in the database. "Delete my voice" removes them there at once, and from the backups when newer ones have replaced those.

## Give a talk

The slides and narration come from the web app. The answers come from the Python presenter, which runs outside Docker so that it can use the GPU. In a second terminal, in this folder, run this and leave it open:

```sh
bash presenter.sh
```

Don't use `sudo` with it. Then open a presentation and press **Start the talk**. Opening that page loads the models, and **End the talk** unloads them. If you close the page instead, they unload after two minutes.

| Key | Does |
| --- | --- |
| Space (hold) | Ask a question, and let go to send it |
| P | Pause or play |
| Left, Right | Change slide |
| R | Go back to where the talk stopped |
| F | Full screen |

`presenter.sh` calls the web app, never the other way round, so no port has to be opened for it. Both sides get the same key from `.env`. `./present.sh` still works on its own, but don't run both at once: they share one GPU.

## Viewers

The title screen and the Questions panel of a talk have a link for viewers. It belongs to that talk and stops working when you end it. Viewers see and hear the talk in their own browser and can ask questions, one at a time. Others wait in line, and you can always cut in. Only you control the talk.

The title screen and the Questions panel list everybody who joined, and say who is still watching and when the others left. Only you see that list. It is not saved after the talk.

The Questions panel shows who is asking and keeps a log of who asked what, and when. **Guest** means that the person typed the name themselves. An email address means that they proved it is theirs.

**Signed-in viewers only** is off for every new talk. With it on, viewers prove an email address with Google or an emailed code. Any address works, not only invited ones, and it opens nothing except watching talks. While Google's consent screen is in "Testing", Google only lets in the test users you listed there.

To try it on this computer, open the link in a private window and mute one of the two. Other devices can't open a `localhost` link.

## On a server

The web app and its database run on the server. The models, the voice and the search stay on your laptop, which connects to the server, so nothing on the laptop is opened to the internet. nginx on the server handles https.

| Script in `deploy/` | Where | Does |
| --- | --- | --- |
| `check.sh` | server | Looks whether the server is ready. Changes nothing |
| `send.sh` | laptop | Copies the web app, or prepared decks, to `~/lectern` on the server |
| `nginx-first.conf`, `nginx.conf` | server | Lectern's own nginx site, before and after it has a certificate |
| `backup.sh`, `restore.sh` | server | Save the database, and put it back. Uploaded files are not in it: copy `data/users` for those |

On the server, `sh setup.sh talks.example.org` makes the settings for that address. On the laptop, run this once:

```sh
bash presenter.sh on
```

The first time, it asks for the address and for `PRESENTER_KEY` from the server's `.env`. It keeps them in `.env.online`, which only you can read.

From then on the laptop is connected whenever it is on, awake and logged in, and starting a talk on the page is enough. The models and LM Studio's server start when a talk opens and stop when it ends.

| Command | Does |
| --- | --- |
| `bash presenter.sh on` | Connects in the background, now and at every login. Also restarts it after an update of these files |
| `bash presenter.sh off` | Stops that, also for the next login |
| `bash presenter.sh status` | Says whether it is on, and what it is doing |
| `bash presenter.sh log` | Follows what it prints |
| `bash presenter.sh online` | Connects only while the terminal is open |

Only one of them connects at a time. If a talk or a preparation is running in a terminal, the page says that the laptop is busy. Turn the background one off before you use plain `bash presenter.sh`, and don't start `./present.sh` or `./prepare.sh` while a talk from the page is open.

It connects again by itself after the laptop slept or changed network. If there is no connection for ten minutes, it unloads the models.

If the presenter is away during a talk, the slides and the narration go on, and only questions wait. If the talk page itself loses its connection, viewers pause until it is back.

Uploads travel to the laptop and back by themselves. A deck that you prepared with `./prepare.sh` has to be on both: after preparing it again, send it again.

## Add the keys

Put them in `.env` in this folder, then run `docker compose up -d`. Never put them in chat or in git.

### Google sign-in

1. In the [Google Cloud console](https://console.cloud.google.com/auth/clients), make a project and set up its consent screen.
2. Create an OAuth client of the type **Web application**.
3. Add this exact **Authorised redirect URI**:

   ```
   http://localhost:8080/api/auth/google/callback
   ```

4. Copy the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

### Emailed codes

1. Turn on 2-step verification for the Gmail account that will send the codes.
2. Make an [app password](https://myaccount.google.com/apppasswords).
3. Put the address and the 16 letters into `GMAIL_ADDRESS` and `GMAIL_APP_PASSWORD`.

`docker compose logs web` says whether Gmail accepted them.

## Who can sign in

Only `OWNER_EMAIL` and the addresses in `INVITED_EMAILS`, separated by commas. Taking somebody off the list and running `docker compose up -d` also signs them out.

## Everyday commands

| To | Run |
| --- | --- |
| See what it is doing | `docker compose logs -f web` |
| Stop it, keeping everything | `docker compose down` |
| Start it again | `docker compose up -d` |
| Update after the code changes | `docker compose up -d --build` |
| Remove it with its database | `docker compose down --volumes --rmi local` |

Removing it never touches `../prepared`, `../sources` or the uploads in `../data`.

To use a port other than 8080, change both `PORT` and `PUBLIC_URL` in `.env`, and the redirect address at Google.

## If it doesn't start, or can't save uploads

Uploads need the folder `data/users` next to this one, and it has to be yours. `setup.sh` and `deploy/send.sh` make it. If it is missing, run `mkdir -p ../data/users`, without `sudo`.

## If your decks don't show up

Look for "permission denied" in `docker compose logs web`. Run `id -u` and `id -g`, put the two numbers in `.env` as `LECTERN_UID` and `LECTERN_GID`, then run `docker compose up -d`.

## Work on the code

- `server/`: Express. `src/accounts.js` is sign-in, `src/library.js` keeps the presentations, `src/files.js` their folders, `src/voices.js` the recorded voices, and `migrations/` holds the database tables.
- `client/`: the React pages. `src/talk/` runs a live talk in the browser.
- `presenter/link.py`: connects the web app to `present.py` and `prepare.py`. `transfer.py` moves uploads, and `voice.py` makes speech in a recorded voice. `server/src/talks.js` is the other end of it, and `server/src/room.js` decides which viewer may ask.

The server tests need a Postgres database that they may wipe:

```sh
npm install
docker run -d --name lectern-test-db -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:18-alpine
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres npm test
```
