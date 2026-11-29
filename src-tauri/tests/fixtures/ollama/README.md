# Ollama fixtures (synthetic)

Not a recording: no Ollama server was available when these were written.
The shape follows Ollama's documented `GET /api/tags` ("list local models")
response; the model names, sizes, dates and digests are made up for the test.
Replace with a recorded answer when one is made.

| File | Surface | Read by |
|---|---|---|
| `api-tags.json` | `GET /api/tags` on Ollama's loopback address: `models[]` with `name`, `model`, `modified_at`, `size`, `digest`, `details` | `connection::parse_ollama_tags` (only `models[].name`, else `models[].model`) |

First-run detection (`connection::detect`, #1319) reads only the model names.
It doesn't learn which models take tools from this answer; nothing here
claims it does.
