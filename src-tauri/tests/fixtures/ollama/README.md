# Ollama fixtures (synthetic)

Not a recording: no Ollama server was available when these were written.
The shapes follow Ollama's documented `GET /api/tags` ("list local models")
and `POST /api/show` ("show model details") responses; the model names,
sizes, dates, digests and texts are made up for the test.
Replace with a recorded answer when one is made.

| File | Surface | Read by |
|---|---|---|
| `api-tags.json` | `GET /api/tags` on Ollama's loopback address: `models[]` with `name`, `model`, `modified_at`, `size`, `digest`, `details` | `connection::parse_ollama_tags` (only `models[].name`, else `models[].model`) |
| `api-show.json` | `POST /api/show` with `{"model": …}` on the same address: `license`, `modelfile`, `parameters`, `template`, `details`, `model_info`, `capabilities`, `modified_at` | `connection::parse_ollama_tools` (only whether `capabilities` lists `tools`) |

First-run detection (`connection::detect`, #1319) reads only the model names
from `/api/tags`, and from each model's `/api/show` only whether its
`capabilities` lists `tools`. An answer without `capabilities` (an Ollama
from before them) leaves that model's tool support not known.
