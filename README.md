# xerox-drop: Print Counter

Customers scan a QR code at the counter, upload PDFs or photos from their phone, and the shop prints them.
With `npm run online` customers can use any network (mobile data); otherwise their phone must be on the shop's Wi-Fi.
No WhatsApp, no email, nothing left behind: each file is deleted as soon as it prints, or after
`--ttl` minutes (default 10) if nobody prints it. Restarting the server wipes everything too.

No dependencies. Needs Node 18+ and works on macOS, Linux and Windows. Printing to a real printer uses `lp` (macOS and
Linux); everywhere else, use the demo printer.

## Install

```bash
git clone https://github.com/isac-4/xerox-drop.git
cd xerox-drop
npm run setup
```

`npm run setup` downloads Cloudflare's official `cloudflared` into `bin/` for online mode. Skip it if you only need Wi-Fi.

## Run it

```bash
npm start
```

- Shop dashboard (this computer only): http://localhost:4848/shop
- Customers: scan the QR on the dashboard. The phone must be on the same Wi-Fi.

## Online mode: customers on any network

```bash
npm run online
```

The server starts a free Cloudflare quick tunnel (`bin/cloudflared`, no account needed) and the dashboard's QR switches
to its `https://….trycloudflare.com` address, marked "Customers can send from: Any network". Files still go straight to
this computer; nothing is stored at Cloudflare. If the tunnel can't start, the QR falls back to the Wi-Fi address and the
dashboard says why.

- **The address changes every time the server starts.** That's fine for a QR shown on the dashboard screen, but a
  printed QR sticker needs a fixed address: set up a named Cloudflare tunnel on your own domain, then start with
  `npm start -- --public-url=https://print.yourshop.com`.
- **The dashboard can't be reached through the public link.** It answers only to requests made on this computer to
  `localhost`, with no proxy headers; anything else gets a plain 404.
- **Limits for a public link:** 10 uploads per phone per 10 minutes, at most 40 jobs waiting and 300 MB of customer files
  at once, 4 uploads received at the same time.

Test without paper: `npm run test-mode` (simulated printer, files expire after 1 minute).

## No printer? Use the demo printer
The Printer menu always offers **Demo printer (Desktop › Print Tray)**, and it's picked automatically when the Mac
has no printer. Pressing Print saves the "printout" to `~/Desktop/Print Tray/` (named `code · copies · file`) and opens
it in Preview. That stands in for the paper. The uploaded copy in `uploads/` is still deleted as usual.

## Before the real demo
1. To use real paper, add your printer to macOS: System Settings → Printers & Scanners. Reload the dashboard and pick it.
2. If macOS asks whether to allow `node` to accept incoming connections, choose **Allow**, or the phone can't connect.

## 30-second demo script
1. **0–5 s** Mac on screen: the dashboard with its QR. "Customer files on this computer: 0 files".
2. **5–12 s** Phone: scan the QR, choose a PDF, tap **Send to shop**. You get a pickup code.
3. **12–18 s** Mac: the job lands with a chime. Tap the file name to preview it, then tap **Print**.
4. **18–25 s** The printer runs (or the printout pops up from the Print Tray). The card turns to "✓ Deleted · after printing" and the counter returns to 0.
5. **25–30 s** Phone: all three steps ticked. "Printed and erased… Nothing of yours is left on the shop computer."

To show the timer instead, run `npm start -- --ttl=0.5` and don't press Print.

## How it works
- `server.js`: plain Node HTTP server. Uploads are checked by their bytes (PDF/JPG/PNG only, up to 5 files, 25 MB),
  saved under `uploads/` with random names and `600` permissions, and printed with CUPS `lp`
  (copies, colour/mono, single/double-sided).
- The `/shop` pages and APIs answer only to `localhost` requests from this computer with no proxy headers, and writes
  must come from the dashboard's own origin. Everything else gets a 404.
- Phones get a random job ID, and the status page can read only that job's status.

## Limits
- Wi-Fi mode is plain HTTP on the local network. Online mode is HTTPS (Cloudflare's certificate).
- Deleting removes our copy. macOS CUPS can keep its own spool copy of a finished job for a while
  (`PreserveJobFiles` in `/etc/cups/cupsd.conf`).
- Jobs live in memory, so a restart clears the queue. That's on purpose.

## Options

| Flag | Environment variable | Default | What it does |
|---|---|---|---|
| `--online` | `ONLINE=1` | off | Start a Cloudflare quick tunnel so customers can use any network |
| `--public-url=URL` | `PUBLIC_URL` | none | Use your own fixed address instead of a quick tunnel |
| `--ttl=N` | `TTL_MIN` | 10 | Minutes before an unprinted file is deleted |
| `--port=N` | `PORT` | 4848 | Port to listen on |
| `--dry-run` | `DRY_RUN=1` | off | Simulate printing |

Pass flags after `--` with npm, for example `npm run online -- --ttl=5`.

## License

MIT. See [LICENSE](LICENSE).
