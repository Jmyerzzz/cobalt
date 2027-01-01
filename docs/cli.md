# how to use cobalt from the command line
the cobalt api package includes a `cobalt` command, which downloads media straight to your machine. it doesn't need a running instance.

## install
requirements:
- node.js >= 22 (>= 24 for youtube)
- git
- pnpm

1. clone this repo and go to the api directory: `cd cobalt/api`.
2. install dependencies: `pnpm install`.
3. make the `cobalt` command available everywhere: `npm link`.

the command runs from the cloned folder, so don't delete it. to update, run `git pull` and `pnpm install` in it.
to uninstall, run `npm uninstall -g @imput/cobalt-api`.

## use
```sh
cobalt "https://soundcloud.com/author/song"
```

files are saved to your downloads folder (`~/Downloads`), and existing files are never overwritten.
links that contain `?` or `&` have to be wrapped in quotes, otherwise your shell will try to interpret them.

| option            | description                                                          | default        |
|:------------------|:---------------------------------------------------------------------|:---------------|
| `-f`, `--format`  | audio format: `best`, `mp3`, `ogg`, `wav`, `opus`                    | `best`         |
| `-b`, `--bitrate` | bitrate of converted audio: `320`, `256`, `128`, `96`, `64`, `8`     | `320`          |
| `-a`, `--audio`   | download only the audio of a video                                   |                |
| `-q`, `--quality` | video quality: `max`, `2160`, `1440`, `1080`, `720`, and so on       | `1080`         |
| `-o`, `--output`  | folder to save files to                                              | `~/Downloads`  |

`best` keeps the original audio when possible, so it's faster and better than converting to another format.

the command reads the same `.env` file in the `api` directory as the api does, so you can use it to set
things like `COOKIE_PATH`. [here's the list of variables](/docs/api-env-variables.md).
