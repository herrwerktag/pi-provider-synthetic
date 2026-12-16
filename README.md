# pi-provider-synthetic

A [pi](https://pi.dev) extension that adds [Synthetic](https://synthetic.new) as a model provider.

- Uses Synthetic's OpenAI-compatible API (`https://api.synthetic.new/openai/v1`) through pi's built-in `openai-completions` implementation, which handles streaming, tool calls, image input and usage accounting.
- Loads the model catalog live from the public `/openai/v1/models` endpoint. Context window, max output, pricing, image input and the supported reasoning efforts come from there. A bundled snapshot is used when the network is unavailable.
- `/thinking` offers only the reasoning levels each model accepts.
- `/synthetic-quota` shows your subscription usage (`/v2/quotas`).

## Install

```sh
pi install git:github.com/herrwerktag/pi-provider-synthetic
```

Or copy `index.ts` to `~/.pi/agent/extensions/synthetic/index.ts`.

## Authenticate

Either set the environment variable:

```sh
export SYNTHETIC_API_KEY=...
```

or run `/login` in pi and choose **Synthetic**. Synthetic models are hidden until a key is configured.

## Use

```sh
pi --list-models synthetic
pi --model synthetic/syn:large:text
```

Or pick a model with `/model`. The `syn:*` aliases follow Synthetic's current recommended models, so they don't break when pinned models rotate out. `infinite:*` models are free but slow and don't count toward rate limits.

## Not supported (yet)

- The `fast:` model prefix (2× speed, 2× rate-limit cost)
- Synthetic's Anthropic-compatible endpoint
