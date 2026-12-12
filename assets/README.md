# Assets

| Folder | What goes there | How it reaches people |
| --- | --- | --- |
| `public/` | Banner and host button images (PNG, JPEG, GIF) | Served at `https://ts.ghanizadev.com/assets/<file>` by the Caddy container |

Point `server-settings.yaml` at a file with its URL, for example
`image-url: "https://ts.ghanizadev.com/assets/banner.png"`. The TeamSpeak 6 banner fits best at 630x236.

Everything in `public/` is public. Never put anything else there.
