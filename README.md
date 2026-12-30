# second-opinion

**English** | [한국어](./README.ko.md)

![License: MIT](https://img.shields.io/badge/license-MIT-green) ![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-blue) ![Version](https://img.shields.io/badge/version-0.9.32-informational)

Use **other AI vendors** (Codex/GPT, Antigravity/Gemini, Claude, Grok, Devin) from inside Claude Code in plain language. Cross-vendor reviews, task offloading, image generation, and audio/video inspection — one sentence each.

> "Have Codex review this auth logic." / "Ask Gemini to poke holes in this spec." / "Have Codex generate a logo concept."
> "I'm low on Claude quota — offload this translation to Gemini." — no slash commands to memorize (the host picks the skill).

---

## 1. What it does

Three main uses:

1. **Opinions** — cross-vendor reviews of code, specs, and docs to break shared blind spots.
2. **Capacity** — offload work to another vendor's quota when you choose (you always decide when).
3. **Capabilities** — vendor-native features:
   - **Image generation**: Codex, Antigravity (Nano Banana 3), and Grok generate images. Even a short request like "an authoritative mayor" gets composition and light chosen to match that mood, and you can turn it off when you do not want it. You can also set ratio, background, count, and reference images (see `--help` for flags and original-file rules).
   - **Audio/video inspection**: Available on Codex (needs a model that accepts audio input) and Antigravity. Codex takes audio directly; for video it inspects representative frames and extracted audio (`키프레임과 추출 오디오로 본 검수`; see `--help` for models and flags).

Switching vendors gives you a different axis of verification than adding more perspectives on the same model. When a call fails, the error summary tells you why (billing, quota, expired login, corrupt cache, missing output) and what to do next instead of leaving a bare exit code.

---

## 2. Install

### A. Plugin (recommended)

```
/plugin marketplace add stepbyjason-lab/second-opinion
/plugin install second-opinion@second-opinion
```

### B. CLI (headless / scripted)

```bash
claude -p "/plugin marketplace add stepbyjason-lab/second-opinion"
claude plugin install second-opinion@second-opinion
```

On non-Claude hosts, join the exact root alias and relative path from the host's available-skills catalog (repeated cache folder names are normal). On Windows PowerShell 5.1, verify paths directly with `Test-Path -LiteralPath`.

### C. Manual copy (skill text only)

```bash
git clone https://github.com/stepbyjason-lab/second-opinion
cp -r second-opinion/plugins/second-opinion/skills/second-opinion ~/.claude/skills/
```

This copies only the skill text, not the dispatcher (`plugins/second-opinion/scripts/dispatch.mjs`). Use A or B for a working install, or run the script directly from the clone.

### Vendor CLIs (install only what you use)

Each CLI works independently with its own login.

| CLI | Install and sign in | Note |
|---|---|---|
| **Claude Code** | Host install and login | Runs the skill |
| **Codex CLI** | `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 \| iex"` → `codex login` | Video inspection needs local `ffprobe`/`ffmpeg` |
| **Antigravity (`agy`)** | Windows `irm https://antigravity.google/cli/install.ps1 \| iex` (macOS/Linux `curl -fsSL https://antigravity.google/cli/install.sh \| bash`) → Google login | v1.0.15+ required (1.1.26+ for separate `--effort`) |
| **Grok CLI** | `irm https://x.ai/cli/install.ps1 \| iex` → `grok login` | SuperGrok OAuth |
| **Devin CLI** | Official installer → Devin OAuth login | Windows fallback `%LOCALAPPDATA%\devin\cli\bin\devin.exe` |

---

## 3. How to ask

```
Have Codex review this auth logic before I ship it.
Ask Gemini to review the spec I just wrote — focus on logical gaps.
This architecture decision is big — get opinions from both Codex and Antigravity, then compare.
Have Grok review this too.
Have Devin review this at max effort.
```

You can also combine severity order, file/line evidence, and no edits in one request:

```
Review my current changes with Codex. Do not edit files; list issues in order
of severity with file paths and line numbers.
```

For an independent second pass, keep the same request and target, switch vendors, and compare both answers.

When you do not name a vendor, the skill suggests one by task (the dispatcher itself never classifies tasks):

| Task | Suggested vendor |
|---|---|
| Code review, technical audit, "find what I missed" | **Antigravity** (Gemini) |
| Fast multi-angle checks, document review, high-volume calls | **Antigravity** (Gemini) |
| Decisions that really matter | **Antigravity + Codex in parallel**, then compared |

---

## 4. What each vendor supports

| Vendor | Text | `--mode plan\|review` | Image generation | Audio/video | Notes |
|---|---|---|---|---|---|
| **Codex** | Yes | `review` only (narrows no permissions) | Yes (`--background`, up to 5 `--input`) | Yes (`audio`-capable `--model`; video via keyframes + audio) | Keep `--image-out` inside `--cwd` |
| **Antigravity (`agy`)** | Yes | Yes (native plan + instructions, `--cwd` only) | Yes (Nano Banana 3, up to 3 `--input`) | Yes | Defaults to Gemini 4 Hydrogen (High) |
| **Claude** | Yes | Yes (drops Write/Edit; git/test shell open) | No | No | Requires `--model`, `--effort`, `--out`, `--err` |
| **Grok** | Yes | Yes (`plan` + shell-less read tools, 13 env flags) | Yes (omit `--mode`, up to 3 `--input`) | No | Baseline review `--effort medium`; single-input edit locks ratio |
| **Devin** | Yes | Yes (PreToolUse write block, `exec` open) | No | No | Explicit `--vendor devin`, no `--effort` (set via slug) |

- Five optional HTTP API providers (OpenRouter, NVIDIA NIM, Gemini, Mistral, Zhipu) serve `--request-json` only. Variable names and `provider-probe.mjs` are documented in [references/receipts-and-internals.md](./plugins/second-opinion/skills/second-opinion/references/receipts-and-internals.md) and [.env.local.sample](./.env.local.sample).

### Supported vendors and models

The table below lists supported models; call availability follows each vendor account's permissions. Devin has no catalog: pass `--vendor devin` and name the desired model slug explicitly (`devin models list` shows current slugs). `--list-models` separates the release snapshot from local execution sources without network access.

<!-- release-models:start -->
| Vendor | Model ID | Selection |
|---|---|---|
| agy | `claude-opus-5-5-high` | catalog |
| agy | `claude-opus-5-5-low` | catalog |
| agy | `claude-opus-5-5-medium` | catalog |
| agy | `claude-sonnet-5-5-high` | catalog |
| agy | `claude-sonnet-5-5-low` | catalog |
| agy | `claude-sonnet-5-5-medium` | catalog |
| agy | `gemini-4-carbon-high` | catalog |
| agy | `gemini-4-carbon-low` | catalog |
| agy | `gemini-4-carbon-medium` | catalog |
| agy | `gemini-4-hydrogen-high` | catalog |
| agy | `gemini-4-hydrogen-low` | catalog |
| agy | `gemini-4-hydrogen-medium` | catalog |
| agy | `gemini-4-hydrogen-xhigh` | catalog |
| agy | `gemini-4-neon-high` | catalog |
| agy | `gemini-4-neon-low` | catalog |
| agy | `gemini-4-neon-medium` | catalog |
| agy | `gemini-4-neon-xhigh` | catalog |
| agy | `gemini-helium-high` | catalog |
| agy | `gemini-helium-low` | catalog |
| agy | `gemini-helium-medium` | catalog |
| agy | `gemini-helium-xhigh` | catalog |
| agy | `gemini-pro-orchestrator` | catalog |
| agy | `gemini-pro-orchestrator-argon` | catalog |
| agy | `gemini-pro-orchestrator-neon` | catalog |
| claude | `claude-fable-5` | catalog |
| claude | `claude-fable-5-1` | catalog |
| claude | `claude-fable-5-2` | catalog |
| claude | `claude-haiku-4-5-20251001` | catalog |
| claude | `claude-haiku-5-5` | catalog |
| claude | `claude-opus-4-6` | catalog |
| claude | `claude-opus-4-7` | catalog |
| claude | `claude-opus-4-8` | catalog |
| claude | `claude-opus-5` | catalog |
| claude | `claude-opus-5-5` | catalog |
| claude | `claude-opus-5-6` | catalog |
| claude | `claude-sonnet-4-6` | catalog |
| claude | `claude-sonnet-5` | catalog |
| claude | `claude-sonnet-5-5` | catalog |
| claude | `claude-sonnet-5-6` | catalog |
| codex | `codex-auto-review` | catalog |
| codex | `gpt-5.5` | catalog |
| codex | `gpt-5.6-luna` | catalog |
| codex | `gpt-5.6-sol` | catalog |
| codex | `gpt-5.6-terra` | catalog |
| codex | `gpt-6-astra` | catalog |
| codex | `gpt-6-luna` | catalog |
| codex | `gpt-6-sol` | catalog |
| codex | `gpt-6.1-sol` | catalog |
| codex | `gpt-6.1-terra` | catalog |
| codex | `gpt-6.2-astra` | catalog |
| codex | `gpt-6.2-sol` | catalog |
| codex | `gpt-6.3-astra` | catalog |
| codex | `gpt-reserve` | catalog |
| grok | `grok-4.5` | catalog |
| grok | `grok-4.6` | catalog |
| grok | `grok-4.7` | catalog |
| grok | `grok-4.7-build-fast` | catalog |
<!-- release-models:end -->

---

## 5. Where your data goes

- Everything in the brief is sent verbatim to the external vendor you chose (OpenAI, Google, Anthropic, xAI, Cognition, or your `--request-json` provider).
- A `--dry-run` or any call that fails before spawning sends nothing.
- AGY plan/review, `image-generate` (default prompt wrapper and image options, which can include local absolute paths), and Codex video input add dispatcher control text to the brief. `text`, `image-analyze`, and `media-analyze` briefs are untouched by the image wrapper.
- Keeping secrets, credentials, and raw repo dumps out of the brief is your responsibility. File receipt sinks are off by default; keep raw receipts (`SECOND_OPINION_RECEIPT`) outside every repository because they store paths and redacted argv.

---

## 6. Limits

- Uses each vendor CLI's **local login state**. Expired logins fail openly and a named vendor is never swapped silently without your consent.
- Calls consume quota on your own vendor subscriptions.
- No session handoff or background-job orchestration — use [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (Apache-2.0) alongside if you need them.
- **Mode restrictions differ by vendor**: Codex `--mode review` narrows no permissions and inherits `sandbox_mode` from `~/.codex/config.toml` (`approval_policy="never"` is injected per call). Claude and Devin plan/review keep a shell (`exec`) open, so writes rely on the brief and post-call worktree observation. Grok and AGY explicit review cannot be expected to run `git diff`.
- "No issues found" is a weak signal ("didn't find problems ≠ no problems"). The default 3600s `--timeout` is a cost backstop, not a review deadline.
- Image generation and audio/video inspection are tested on Windows (Git Bash).

---

## 7. References

- **CLI contract (canonical)**: `node plugins/second-opinion/scripts/dispatch.mjs --help`
- **Receipt fields & bare-name rules (canonical)**: `plugins/second-opinion/skills/second-opinion/SKILL.md`, section 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」
- **Internals moved out of README (receipts, exit codes, retry math, isolation, gotchas, API providers, and linked Git worktree review rules: changed-file list and full unified diff)**: [references/receipts-and-internals.md](./plugins/second-opinion/skills/second-opinion/references/receipts-and-internals.md)
- **Unified text generation (`--request-json`)**: consumer-project schema, retry, and silence-timeout rules live in `--help` and [references/receipts-and-internals.md](./plugins/second-opinion/skills/second-opinion/references/receipts-and-internals.md)
- **Vendor adapters**: [Codex](./plugins/second-opinion/skills/second-opinion/references/adapter-codex.md) · [Antigravity](./plugins/second-opinion/skills/second-opinion/references/adapter-antigravity.md) · [Claude](./plugins/second-opinion/skills/second-opinion/references/adapter-claude.md) · [Grok](./plugins/second-opinion/skills/second-opinion/references/adapter-grok.md) · [Devin](./plugins/second-opinion/skills/second-opinion/references/adapter-devin.md) · [Caller enforcement](./plugins/second-opinion/skills/second-opinion/references/enforcement.md)
- **Changelog & license**: [CHANGELOG.md](./CHANGELOG.md) · [MIT](./LICENSE)
