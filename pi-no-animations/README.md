# no-animations

Pi extension that disables all animations, spinners, and throbbers.

Designed for Termux and other terminals where ANSI cursor-positioning animation frames cause constant screen flashing and waste bandwidth.

## What it does

| What                            | Before                    | After                |
| ------------------------------- | ------------------------- | -------------------- |
| **Streaming working indicator** | Spinning `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`     | Static `●`           |
| **Working loader row**          | Animated row with spinner | Hidden entirely      |
| **Extension dialog loaders**    | Spinning `BorderedLoader` | Static `●` indicator |
| **Footer status**               | Text descriptions         | Static `●` dot       |

## Installation

### Via CLI flag

```bash
pi --extension ~/.pi/extensions/no-animations
```

### Via config

Add to your `pi.json` or `pi.yaml`:

```json
{
  "extensions": ["~/.pi/extensions/no-animations"]
}
```

### Via mise

```bash
mise plugin install pi-exts/no-animations
```

## How it works

The extension applies three changes at session start:

1. **`ctx.ui.setWorkingIndicator({ frames: ["●"] })`** — replaces the animated spinner frames with a single static dot. This is the main fix for the flashing problem.

2. **`ctx.ui.setWorkingVisible(false)`** — hides the entire working loader row. The spinner row won't appear at all during streaming.

3. **BorderedLoader patch** — monkey-patches the `BorderedLoader` class constructor so that extension dialogs (which use `BorderedLoader` internally) also get a static indicator instead of spinning frames.

At session end, defaults are restored so the next session behaves normally.

## Dependencies

- `@earendil-works/pi-coding-agent` (the extension API)
- No runtime dependencies — pure TypeScript

## License

MIT
